---
title: 分布式协调与标识基建：事务感知多锁、Redis 租约 Snowflake 与可校准序列号
category: 技术沉淀
tags: [Redis, Redisson, 分布式锁, Snowflake, 分布式ID, SpringBoot]
date: 2026-12-30
updated: 2026-12-30
summary: 提炼公共 Redis 基础设施的三大核心组件：基于 Spring 事务同步回调与自然序加锁的事务感知 Redisson 多锁管理器、带心跳续租与主机名降级的 Snowflake WorkerId 分配器，以及按时间分桶并支持冷启动校准的分布式序列号生成器。
---

# 分布式协调与标识基建：事务感知多锁、Redis 租约 Snowflake 与可校准序列号

在多副本微服务环境中，Redis 往往同时承担“缓存之外”的另一类关键职责：**分布式互斥协调与全局唯一标识生成**。然而工程实践中，业务代码直接调用 `RLock.tryLock()`、手写 `workerId` 环境变量或用裸 `INCR` 拼单号，很容易在并发峰值、事务回滚、Pod 扩缩容或 Redis 内存淘汰时演变成脏写、死锁与主键冲突。

本文提炼自多模块 Spring Boot 公共基础设施（`app-common-redis`）的真实实践，拆解一套可直接复用的三件套设计：**事务感知多锁管理器 + Redis 租约 Snowflake 分配器 + 时间分桶可校准序列号生成器**，并重点剖析其并发边界与演进避坑点。文中所有包名、Key 前缀与示例标识均已去业务化抽象。

## 1. 背景与痛点

缺乏统一分布式协调与发号基建时，通常会反复踩中以下 6 类结构性陷阱：

- **事务未提交即提前释放锁**：在 `@Transactional` 方法体内部使用 `try { lock(); ... } finally { unlock(); }`，锁会在方法返回、Spring 提交数据库事务**之前**释放；并发线程随即进入临界区并读到尚未提交的旧快照，引发丢失更新或额度超扣。
- **多资源乱序加锁导致死锁**：线程 A 先锁资源 `K1` 再锁 `K2`，线程 B 先锁 `K2` 再锁 `K1`，高并发下发生分布式 AB-BA 死锁，最终全部超时退避拖垮调用链。
- **静态 `workerId` 无法适配容器弹性扩缩**：传统 Snowflake 依赖配置文件或环境变量指定 `(datacenterId, workerId)`，在 Kubernetes Deployment 滚动发布与自动扩容场景下无法保证每副本唯一，极易产生跨 Pod 重复 ID。
- **启动期强依赖协调组件**：若服务启动时强制连接 Redis 申请节点 ID，一次短时网络抖动就会导致整批 Pod 启动失败进入 `CrashLoopBackOff`；而不发号的服务也白白占用稀缺槽位。
- **按日/按秒自增键缺少过期策略**：用 Redis `INCR` 生成可读单号时忘记设置 TTL，长期运行后历史计数桶无限堆积，逐步侵占内存。
- **缓存淘汰或冷启动导致序列号回退**：Redis 主从切换丢数据、Key 被误删或提前过期后，`INCR` 会从 `1` 重新开始计数，导致生成与持久化存储中历史记录重复的业务编码。

## 2. 设计目标与整体架构

### 2.1 核心设计准则

| 组件 | 核心目标 | 工程手段 |
| --- | --- | --- |
| **事务感知多锁管理器** | 锁生命周期与数据库事务严格对齐，消除死锁与漏释放 | 自然升序去重加锁 + 强制活跃事务检查 + `TransactionSynchronization.afterCompletion` 逆序释放 |
| **Redis 租约 Snowflake** | 零人工配置动态分配 `(datacenterId, workerId)`，启动不阻塞 | 惰性双重检查初始化 + `SET NX EX` 抢占 + Lua 心跳续租/释放 + 主机名哈希降级 |
| **可校准业务序列号** | 可读、按时间自然翻篇、防内存累积、支持冷启动自愈 | 不可变规则对象 + 时间分桶 `INCR` + 首增补 TTL + `persistedMaxSequence` 校准 |

### 2.2 三类组件的协作与生命周期

```text
+-----------------------------------------------------------------------------+
| 1. 事务感知多锁（TransactionalRedissonLockManager）                           |
|    @Transactional 入口                                                       |
|      ├─ normalize(keys): 去空 -> 去重 -> 自然升序排序（消除 AB-BA 死锁）       |
|      ├─ 强校验: 存在活跃本地事务 & 同步器已激活 & 本事务未重复注册               |
|      ├─ 逐键 tryLock（支持普通互斥锁 / ReadWriteLock 写锁）                   |
|      │    └─ 任一失败/中断 -> 立即逆序释放已获取锁并恢复中断标记                 |
|      └─ 注册 TransactionSynchronization.afterCompletion                      |
|           └─ DB 事务 COMMIT / ROLLBACK 结束后 -> 逆序 unlock（异常隔离）       |
+-----------------------------------------------------------------------------+

+-----------------------------------------------------------------------------+
| 2. Redis 租约 Snowflake（SnowflakeIdGenerator）                               |
|    首次 nextId() 惰性 DCL 触发                                                |
|      ├─ RedisSnowflakeWorkerProvider: 扫描 (0..31, 0..31) 共 1024 槽位       |
|      │    └─ SET NX EX app:snowflake:worker:<dc>-<w> <hostname> <lease>      |
|      │    └─ Redis 异常 -> 降级 HostnameSnowflakeWorkerProvider (FNV-1a 10b) |
|      ├─ 启动单线程守护心跳（interval = lease / 2）                            |
|      │    └─ Lua compareAndExpire 校验 holderName 一致后原子续期              |
|      └─ close() 停心跳 -> Lua compareAndDelete 原子释放槽位                  |
+-----------------------------------------------------------------------------+

+-----------------------------------------------------------------------------+
| 3. 时间分桶可校准序列号（BizCodeGenerator）                                   |
|    key = app:common:bizCode:<PREFIX>:<dateSegment>                           |
|      ├─ INCR key -> sequence                                                 |
|      ├─ 若 sequence <= persistedMax: SET key persistedMax TTL -> 再 INCR      |
|      ├─ 若 sequence == 1: EXPIRE key TTL（防历史桶无限堆积）                   |
|      └─ 校验未超位宽上限 -> 拼接 [可选前缀] + 日期段 + 零填充流水号             |
+-----------------------------------------------------------------------------+
```

## 3. 关键实现与配置拆解

### 3.1 事务感知多锁管理器

`TransactionalRedissonLockManager` 的关键价值不在于“封装了 `tryLock`”，而在于把**同线程事务边界、全局加锁顺序、一次性申请约束与安全释放**固化为不可绕过的代码契约。

```java
package com.example.common.redis.lock;

import java.time.Duration;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.redisson.api.RLock;
import org.redisson.api.RedissonClient;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.util.StringUtils;

/**
 * 事务感知分布式多锁管理器：按自然升序获取去重后的锁，
 * 并绑定到当前 Spring 本地事务完成阶段后逆序释放。
 */
public class TransactionalRedissonLockManager {

    private static final Logger LOGGER = LoggerFactory.getLogger(TransactionalRedissonLockManager.class);
    private final RedissonClient redissonClient;

    public TransactionalRedissonLockManager(RedissonClient redissonClient) {
        this.redissonClient = redissonClient;
    }

    /** 获取互斥锁集合，事务结束后逆序释放。 */
    public void acquire(Collection<String> lockKeys, Duration waitTime) {
        acquire(lockKeys, waitTime, false);
    }

    /**
     * 获取读写锁中的写锁：与同键读锁/写锁互斥，允许多个只读/共享分支并发持有读锁。
     */
    public void acquireWrite(Collection<String> lockKeys, Duration waitTime) {
        acquire(lockKeys, waitTime, true);
    }

    private void acquire(Collection<String> lockKeys, Duration waitTime, boolean write) {
        List<String> normalizedKeys = normalize(lockKeys);
        if (normalizedKeys.isEmpty()) {
            return;
        }
        // 1. 强约束：必须在有效 Spring 本地事务内调用，防止脱离事务后提前或永不释放
        if (!TransactionSynchronizationManager.isActualTransactionActive()
                || !TransactionSynchronizationManager.isSynchronizationActive()) {
            throw new IllegalStateException("必须在有效事务中获取分布式锁");
        }
        // 2. 强约束：同一事务必须一次性传入全部所需锁键，杜绝分段加锁破坏全序性
        if (hasRegisteredSynchronization()) {
            throw new IllegalStateException("同一事务必须一次性获取全部分布式锁");
        }

        List<RLock> acquiredLocks = new ArrayList<>(normalizedKeys.size());
        try {
            for (String lockKey : normalizedKeys) {
                RLock lock = write
                        ? redissonClient.getReadWriteLock(lockKey).writeLock()
                        : redissonClient.getLock(lockKey);
                if (!lock.tryLock(waitTime.toMillis(), TimeUnit.MILLISECONDS)) {
                    throw new TransactionalLockAcquisitionException("获取分布式锁超时");
                }
                acquiredLocks.add(lock);
            }
            TransactionSynchronizationManager.registerSynchronization(
                    new LockReleaseSynchronization(this, List.copyOf(acquiredLocks)));
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            releaseReverse(acquiredLocks);
            throw new TransactionalLockAcquisitionException("获取分布式锁被中断", ex);
        } catch (RuntimeException ex) {
            // 中途任一锁超时或发生异常，立即逆序回收已持有锁
            releaseReverse(acquiredLocks);
            throw ex;
        }
    }

    private static List<String> normalize(Collection<String> lockKeys) {
        if (lockKeys == null || lockKeys.isEmpty()) {
            return Collections.emptyList();
        }
        return lockKeys.stream()
                .filter(StringUtils::hasText)
                .distinct()
                .sorted()
                .toList();
    }

    private boolean hasRegisteredSynchronization() {
        return TransactionSynchronizationManager.getSynchronizations().stream()
                .filter(LockReleaseSynchronization.class::isInstance)
                .map(LockReleaseSynchronization.class::cast)
                .anyMatch(sync -> sync.belongsTo(this));
    }

    /** 逆序释放并隔离单锁异常，确保前序锁不会被遗漏。 */
    private static void releaseReverse(List<RLock> locks) {
        for (int i = locks.size() - 1; i >= 0; i--) {
            RLock lock = locks.get(i);
            boolean heldByCurrentThread;
            try {
                heldByCurrentThread = lock.isHeldByCurrentThread();
            } catch (RuntimeException ex) {
                LOGGER.warn("检查锁持有状态失败，异常类型: {}", ex.getClass().getSimpleName());
                continue;
            }
            if (!heldByCurrentThread) {
                continue;
            }
            try {
                lock.unlock();
            } catch (RuntimeException ex) {
                LOGGER.warn("释放事务分布式锁失败，异常类型: {}", ex.getClass().getSimpleName());
            }
        }
    }

    private static final class LockReleaseSynchronization implements TransactionSynchronization {
        private final TransactionalRedissonLockManager manager;
        private final List<RLock> acquiredLocks;

        private LockReleaseSynchronization(TransactionalRedissonLockManager manager, List<RLock> acquiredLocks) {
            this.manager = manager;
            this.acquiredLocks = acquiredLocks;
        }

        private boolean belongsTo(TransactionalRedissonLockManager candidate) {
            return manager == candidate;
        }

        @Override
        public void afterCompletion(int status) {
            releaseReverse(acquiredLocks);
        }
    }
}
```

这里有三个极易被低估的细节：

1. **禁止“分段多次调用 `acquire`”**：哪怕每次调用内部都做了排序，先调用 `acquire([K2])` 再调用 `acquire([K1])` 依然会破坏全局锁序。通过检查 `TransactionSynchronizationManager.getSynchronizations()` 中是否已存在属于当前管理器的同步器，可在第一时间拦截这种误用。
2. **不传固定 `leaseTime` 以保留 WatchDog 自动续期**：调用两参 `tryLock(waitTime, TimeUnit)`（而非三参带 `leaseTime`），使 Redisson 在持有期间默认启动 WatchDog 续租，避免复杂事务执行慢于固定 TTL 导致锁意外失效。
3. **逆序释放与异常隔离**：不仅遵循加锁/解锁对称原则，且对每把锁独立包裹 `isHeldByCurrentThread()` 与 `unlock()` 的 `try/catch`——哪怕某把锁因 Redis 瞬断释放失败，其余锁仍能继续回收。

> [!IMPORTANT]
> **线程亲和性边界**：`RLock` 的持有校验绑定于加锁线程。该组件仅适用于 Spring 本地同线程事务（含 `afterCompletion` 在同线程回调的场景），**严禁**用于 JTA 跨线程提交回调或将数据库操作甩给异步线程池后提前结束原事务。

### 3.2 Redis 租约 Snowflake 分配器

#### (1) 原子所有权 Lua 脚本

续期与释放都必须验证“当前值仍等于本节点标识”，防止节点 GC 停顿丢租约后误续或误删其他 Pod 已抢占的槽位：

```java
// 仅当 value 与当前持有者一致时刷新过期时间（毫秒）
private static final RedisScript<Long> COMPARE_AND_EXPIRE_SCRIPT = new DefaultRedisScript<>(
        "if redis.call('get', KEYS[1]) == ARGV[1] then " +
        "  return redis.call('pexpire', KEYS[1], ARGV[2]) " +
        "else return 0 end",
        Long.class);

// 仅当 value 与当前持有者一致时删除 key
private static final RedisScript<Long> COMPARE_AND_DELETE_SCRIPT = new DefaultRedisScript<>(
        "if redis.call('get', KEYS[1]) == ARGV[1] then " +
        "  return redis.call('del', KEYS[1]) " +
        "else return 0 end",
        Long.class);
```

#### (2) 惰性初始化与心跳续租生成器

```java
public final class SnowflakeIdGenerator implements AutoCloseable {

    private final SnowflakeWorkerProvider provider;
    private final long renewIntervalMillis;
    private volatile Snowflake snowflake;
    private volatile ScheduledExecutorService heartbeat;
    private volatile boolean closed;

    public SnowflakeIdGenerator(SnowflakeWorkerProvider provider, Duration leaseDuration) {
        this.provider = Objects.requireNonNull(provider, "provider");
        Objects.requireNonNull(leaseDuration, "leaseDuration");
        // 续期间隔取租约时长的一半，预留至少一次重试窗口
        this.renewIntervalMillis = Math.max(1, leaseDuration.toMillis() / 2);
    }

    public long nextId() {
        return snowflake().nextId();
    }

    public String nextIdStr() {
        return snowflake().nextIdStr();
    }

    private Snowflake snowflake() {
        Snowflake current = snowflake;
        if (current != null) {
            return current;
        }
        synchronized (this) {
            if (closed) {
                throw new IllegalStateException("SnowflakeIdGenerator is closed");
            }
            if (snowflake == null) {
                WorkerIdentity identity = provider.acquire();
                if (identity == null) {
                    throw new IllegalStateException("snowflake worker identity must not be null");
                }
                snowflake = new Snowflake(identity.workerId(), identity.datacenterId());
                if (renewIntervalMillis > 0) {
                    startHeartbeat();
                }
            }
            return snowflake;
        }
    }

    private void startHeartbeat() {
        ScheduledExecutorService executor = Executors.newSingleThreadScheduledExecutor(runnable -> {
            Thread thread = new Thread(runnable, "snowflake-worker-renew");
            thread.setDaemon(true);
            return thread;
        });
        heartbeat = executor;
        executor.scheduleWithFixedDelay(provider::renew,
                renewIntervalMillis, renewIntervalMillis, TimeUnit.MILLISECONDS);
    }

    @Override
    public synchronized void close() {
        if (closed) {
            return;
        }
        closed = true;
        if (heartbeat != null) {
            heartbeat.shutdownNow();
        }
        if (provider != null && snowflake != null) {
            provider.release();
        }
    }
}
```

#### (3) Redis 抢占与主机名哈希降级

```java
// 槽位空间：5-bit datacenterId (0..31) x 5-bit workerId (0..31) = 1024
public WorkerIdentity acquire() {
    String hostname = HostnameSnowflakeWorkerProvider.resolveHostname();
    try {
        for (int dc = 0; dc <= 31; dc++) {
            for (int worker = 0; worker <= 31; worker++) {
                String key = "app:snowflake:worker:" + dc + "-" + worker;
                if (Boolean.TRUE.equals(redisUtils.setIfAbsent(key, hostname, leaseDuration))) {
                    heldKey = key;
                    holderName = hostname;
                    return new WorkerIdentity(dc, worker);
                }
            }
        }
    } catch (RuntimeException ex) {
        // Redis 异常时降级至主机名哈希，保证发号器不阻塞业务启动
        heldKey = null;
        holderName = null;
        return fallback.acquire();
    }
    throw new IllegalStateException("Redis snowflake worker slots exhausted");
}
```

降级实现 `HostnameSnowflakeWorkerProvider` 读取容器的 `HOSTNAME`（Kubernetes Pod 中默认唯一），使用 **FNV-1a 32-bit 哈希**映射到 10-bit 空间：

```java
static WorkerIdentity derive(String hostname) {
    int hash = 0x811c9dc5;
    for (int i = 0; i < hostname.length(); i++) {
        hash ^= hostname.charAt(i);
        hash *= 0x01000193;
    }
    return new WorkerIdentity(hash & 0x1F, (hash >>> 5) & 0x1F);
}
```

> [!TIP]
> 在 Spring Boot 中将该生成器注册为带 `destroyMethod = "close"` 的 Bean，配合 K8s 优雅停机（`SIGTERM`），Pod 销毁前即可主动归还槽位，避免滚动发布期间短期槽位堆积。

### 3.3 时间分桶可校准序列号生成器

某些外部可见的单号（如文档编号、批次号）要求具备可读前缀、时间段与定长流水号。此时不应滥用 Snowflake，而适合采用**不可变规则定义 + Redis 时间分桶计数 + 持久化最大值校准**：

```java
public final class BizCodeRule {
    private final String prefix;         // 构造时 trim 并统一转大写，防大小写分裂两套序列
    private final boolean includePrefix; // 是否将前缀拼入最终输出（部分外部对接仅需日期+流水）
    private final String datePattern;    // 例如 yyyyMMdd、yyyyMMddHHmm、yyyyMMddHHmmss
    private final int sequenceLength;    // 流水号位宽（> 0）
    private final Duration ttl;          // 计数桶过期时间
    private final String description;    // 用途说明，不参与计算
}
```

生成与冷启动校准核心逻辑：

```java
private String generateAt(BizCodeRule rule, String dateSegment, long persistedMaxSequence) {
    String key = "app:common:bizCode:" + rule.getPrefix() + ":" + dateSegment;

    long sequence = redisUtils.increment(key);
    long persistedMax = Math.max(0L, persistedMaxSequence);
    if (sequence <= persistedMax) {
        // Redis 冷启动/被清理/主从丢失：按持久化最大流水抬升水位后重新递增
        redisUtils.set(key, persistedMax, rule.getTtl());
        sequence = redisUtils.increment(key);
    } else if (sequence == 1) {
        // 首次自增时设置 TTL，避免历史日期桶永久堆积
        redisUtils.expire(key, rule.getTtl());
    }

    long limit = (long) Math.pow(10, rule.getSequenceLength()) - 1;
    if (sequence > limit) {
        throw new BizException("编码规则「" + rule.getPrefix() + "」当前时间桶流水号已用尽");
    }

    String sequenceText = String.format("%0" + rule.getSequenceLength() + "d", sequence);
    return (rule.isIncludePrefix() ? rule.getPrefix() : "") + dateSegment + sequenceText;
}
```

**一个非常关键的 TTL 契约经验**：当 `dateSegment` 由调用方传入历史/业务发生时刻（而非 `Clock.systemDefaultZone()` 当前时刻）时，TTL **不能**简单按“日期精度 + 1 秒”设置。例如秒级日期桶若遇到时钟偏差或异步延迟重放，必须将 TTL 放大至足以覆盖整个写入窗口（如 `1 小时`），否则旧桶过期重置后会立刻造成重号。

## 4. 方案权衡与线上避坑

### 4.1 常见分布式标识方案对比

| 方案 | 可读性 | 趋势递增 | 依赖组件 | 典型适用场景 | 核心风险 |
| --- | --- | --- | --- | --- | --- |
| **Redis 租约 Snowflake** | 差（18~19 位数字） | 是 | Redis（异常可降级） | 主键 ID、事件 ID、高频内部追踪号 | 时钟回拨、租约丢失脑裂、JS 精度溢出 |
| **时间分桶 Redis 序列号** | 优（前缀+时间+定长） | 桶内严格递增 | Redis + DB 校准兜底 | 人工沟通单号、按日期/前缀分区的表键 | 单桶位宽耗尽、Redis 丢数据需校准、热键 |
| **DB 号段表（Leaf-Segment）** | 中（纯数字） | 全局递增 | 关系型数据库 | 对绝对无重号要求极高的核心账本 | DB 依赖强、突发扩容需双 Buffer 调优 |
| **UUID v4 / v7** | 差 | v4 否 / v7 是 | 无 | 幂等键、临时追踪标识 | 索引页分裂（v4）、存储空间翻倍（36 字节） |

### 4.2 源码级边界剖析与进阶优化

| 隐患场景 | 现象与根因 | 改进建议 |
| --- | --- | --- |
| **Snowflake 线性扫 1024 槽位** | 从 `(0, 0)` 顺序探测，集群达到数百副本时新 Pod 可能触发数百次串行 `SET NX` 网络往返 | 以 `hash(hostname) % 1024` 作为随机/哈希起始偏移环状探测，并将未命中延迟压至 O(1) 期望 |
| **租约丢失后继续发号** | 心跳 `compareAndExpire` 返回 `false` 后若仅清空 `heldKey` 并打 WARN，原实例内存中的 `Snowflake` 仍持有旧 ID 继续生成 | 记录高优先级告警指标（`snowflake.lease.lost`），按一致性要求决定“立即重抢并重建实例”还是“摘流停服” |
| **Hostname 哈希降级碰撞** | 依据生日悖论，1024 槽位在约 **38 个**实例时哈希碰撞概率即达到 ~50% | `HostnameSnowflakeWorkerProvider` 仅作为 Redis 瞬断时的应急降级；常态必须依赖 Redis 租约并监控降级发生次数 |
| **序列号校准的非原子窗口** | `INCR -> set(persistedMax) -> INCR` 三步非原子，若未在外层持分布式锁，并发线程可能互相覆盖抬升后的水位或丢失 TTL | 将逻辑收敛为单条 Redis Lua 脚本（仅在 `current < persistedMax` 时 `SET` 并 `INCR`，且对新建桶原子 `EXPIRE`） |
| **首次 `INCR == 1` 后进程崩溃** | `INCR` 成功但紧随其后的 `EXPIRE` 因网络闪断失败，该键变成永久 Key | 同样可通过 Lua 脚本合并 `INCR` 与 `TTL == -1` 补齐 `EXPIRE`，消除永久 Key 漏洞 |
| **多锁与 DB 行锁交叉死锁** | 即使分布式锁已排序，若事务内先拿 DB 行锁再调 `acquire()`，仍可能与另一条先拿分布式锁再更新 DB 的路径死锁 | 严格约定**分布式锁永远先于 DB 行锁获取**（尽量置于事务内第一条 IO 语句前），或统一在同一锁管理器中覆盖所有关联资源 |
| **前端 JS 丢失 Snowflake 精度** | 64-bit `long` 超过 JS `Number.MAX_SAFE_INTEGER`（`2^53 - 1`），末位被四舍五入 | 对外 JSON 统一序列化为 `String`（或使用全局 `Long -> String` 序列化器） |

> [!WARNING]
> **切勿在工具类里无条件暴露 `redisTemplate.keys(pattern)`**：生产 Redis 单线程模型下 `KEYS` 会阻塞整个实例。批量排查或对账务必使用基于游标的 `SCAN`（如每次 `count=200~500`）并严格控制前缀隔离。

## 5. 落地检查清单

- [ ] 所有涉及多资源互斥的 `@Transactional` 方法，均已将锁键去重排序后在**事务首部一次性**调用 `acquire()` / `acquireWrite()`。
- [ ] 已确认事务内无跨线程异步提交回调（不把 `RLock` 生命周期跨越线程边界）。
- [ ] `SnowflakeIdGenerator` Bean 已配置 `destroyMethod = "close"`，且 JSON 序列化层对 `Long` ID 做好字符串防精度丢失处理。
- [ ] 已对 Redis 租约丢失、降级到主机名哈希以及槽位耗尽建立监控指标与告警。
- [ ] `BizCodeGenerator` 调用方若需冷启动自愈，已在分布式锁或原子 Lua 脚本保护下传入 `persistedMaxSequence`。
- [ ] 所有由调用方传入历史时间桶的编码规则，均已核实 `TTL` 大于最大时钟偏差与补录重试跨度。
- [ ] 针对按序列号前缀/日期分区的数据库表，已将规则定义集中固化为不可变常量并写入单元测试锁死格式契约。
