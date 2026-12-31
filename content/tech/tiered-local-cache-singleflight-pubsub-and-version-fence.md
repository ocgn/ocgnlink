---
title: 零依赖进程内一级缓存与混合失效架构：Singleflight 防击穿、Pub/Sub 精准广播、版本化保鲜与代际 Fail-Closed 守卫
category: 技术沉淀
tags: [本地缓存, Singleflight, PubSub, Redis, 缓存一致性, Fail-Closed, SpringBoot]
date: 2026-12-31
updated: 2026-12-31
summary: 提炼高吞吐计算集群在 Redis 只读缓存之上构建零依赖 L1 进程内缓存的工程实践，拆解 Singleflight 单飞回源与单调时钟防回绕、纯文本 Pub/Sub 精准广播与防风暴策略、三层差异化版本保鲜、多 Hash 代际清单 Fail-Closed 守卫以及按结果修订隔离的共享计算缓存。
pinned: false
draft: false
---

# 零依赖进程内一级缓存与混合失效架构：Singleflight 防击穿、Pub/Sub 精准广播、版本化保鲜与代际 Fail-Closed 守卫

在多实例异步计算集群中，Worker 节点每处理一个任务批次，往往需要高频读取配置快照、层级分组关系与策略规则。当远程 Redis 已承担“运行时只读快照”角色时，如果每个任务都直连 Redis 拉取相同的热点配置，网络 RTT 与带宽消耗会随并发度线性放大；然而，一旦在进程内叠加一层本地缓存（L1），一系列更隐蔽的一致性故障便会接踵而至。

与常规“读写 DB + Cache-Aside”站点不同，**摘要去重型计算管道**对 L1 旧值的容忍度极低：只要某个实例用过期配置快照算出与上一轮一致的输出摘要（`dataHash`），去重逻辑便会判定“无需落库”，导致错误结果被长期固化且不会自愈。

本文基于多实例计算引擎（`calc-worker`）的真实工程实践，抽象一套可直接复用的**零依赖 L1 本地缓存 + 混合失效与 Fail-Closed 读取架构**，覆盖进程内单飞容器、跨实例 Pub/Sub 精准广播、三层差异化版本保鲜、多 Hash 代际清单守卫，以及面向中间计算结果的修订隔离缓存。

---

## 一、背景与痛点

| 常见痛点 | 根因剖析 | 线上后果 |
| --- | --- | --- |
| **单播通知导致跨实例脑裂** | 变更通知队列通过原子弹出消费，只落在集群中的某一个实例上；仅失效本实例后，其余实例仍持有长达数分钟的旧快照 | 同一次规则变更后，不同节点产出新旧混杂的计算结果，且叠加摘要去重后错误结果不再自愈 |
| **空参数广播引发全实例缓存雪崩** | 失效消息承载文本标识时若缺失或为空，接收端盲目退化为 `invalidatePrefix(prefix)` 全量清空 | 单条畸形消息击穿整个集群的 L1 缓存，瞬间放大 Redis 回源流量 |
| **并发未命中击穿远程缓存** | 某热点配置刚失效或冷启动时，同一批次内数十个工作线程同时回源 Redis | Redis 短时毛刺与线程排队抖动，严重时拖慢整批任务吞吐 |
| **NTP 时钟跳变导致缓存永生或早亡** | 使用 `System.currentTimeMillis()` 计算 TTL 过期时刻，宿主机校时回拨时条目长时间不失效 | 脏缓存驻留远超预期 TTL，甚至触发监控误报 |
| **Pub/Sub 丢播与重连盲区** | Redis Pub/Sub 属于 fire-and-forget 模型，网络闪断或实例短暂卡顿期间丢失失效通知 | 仅依赖广播的节点在 TTL 到期前持续使用旧配置 |
| **降级读错放行（Fail-Open 灾难）** | 读取多 Hash 分组/禁用清单时，把“Redis 异常、清单缺失、代际撕裂、修订过旧”统一折叠为空集合返回 | 原本处于受限/禁用范围的目标节点被错误放行执行 |
| **共享中间缓存被旧重试污染** | 同一实体绑定多个下游目标时，把中间计算结果放入共享 Redis 缓存，却未按“执行修订号”隔离 | 晚到的旧重试写回旧快照/旧结果，覆盖新修订并被其他下游目标复用 |

---

## 二、设计目标与核心思路

围绕“**零重型依赖、热路径低开销、丢播不致错、故障不放行、旧重试不串味**”五个目标，整套架构由五道协同机制构成：

1. **零依赖 L1 容器（`LocalCacheStore`）**：面向千级基数、短 TTL（10s~10min）的配置型快照，直接使用 `ConcurrentHashMap` + 单调时钟 `System.nanoTime()` + 哨兵负缓存 + `CompletableFuture` 单飞回源（Singleflight），规避额外缓存库的淘汰复杂度与隐式线程开销。
2. **纯文本跨实例 Pub/Sub 广播（`CacheInvalidationBroadcaster`）**：弃用耦合业务编解码器（如 Kryo）的通用 RPC Topic，选用 `StringRedisTemplate` + `RedisMessageListenerContainer` 传递极简 `TYPE|PAYLOAD` 文本；支持逗号分隔批量编码与“空载荷严禁清前缀”防护，订阅端只执行本地失效不二次广播。
3. **三层差异化版本保鲜（`TieredRuntimeCache`）**：按实体变更特征与基数拆分三种保鲜策略——高频单点维度在批次开算前**按单 Key 精准失效**；全局集合维度使用 **`AtomicReference` CAS 比对单调版本号**；单实体依赖全局子策略的维度使用 **`ConcurrentHashMap.compute` 桶锁比对复合版本号**。
4. **多 Hash 代际清单 Fail-Closed 守卫（`ScopedManifestGuard`）**：对关系安全与准入判断类缓存（如受限/禁用范围），读取端强制校验清单完整性、数字修订覆盖度与三份 Hash 的代际一致性；任何未就绪或异常一律抛出显式 `UnreadException`，绝不折算为空集合。
5. **修订隔离的共享计算缓存（`SharedEvalResultCache`）**：将跨下游目标可复用的中间计算结果以 `{scope}_{entityId}` Hash Tag 隔离存储，Key 内嵌入 `globalVersion:batchNo:resultRevision` 三维命名空间，实现 `INCR` 级 O(1) 逻辑清缓存与旧重试零污染。

```mermaid
flowchart TB
    subgraph Producer["变更与通知源"]
        CFG["配置中心 (config-service)<br/>事务提交后写穿 Redis 并递增版本号"]
        MQ["单播变更队列 (ZSET / MQ)<br/>原子弹出落入单个 Worker"]
    end

    subgraph Cluster["calc-worker 计算集群"]
        subgraph W1["Worker 实例 A (命中通知)"]
            BC["Pub/Sub 发布器<br/>TYPE|id1,id2"]
            L1A["LocalCacheStore (L1)<br/>Singleflight + nanoTime + 负缓存"]
        end

        subgraph W2["Worker 实例 B (其他节点)"]
            SUB["纯文本订阅容器<br/>只失效不重播"]
            SYNC["批次开算前版本保鲜<br/>单 Key / CAS 单调版本 / compute 复合版本"]
            L1B["LocalCacheStore (L1)"]
        end
    end

    subgraph Redis["Redis Cluster (L2 只读快照 & 控制面)"]
        PUB["Pub/Sub Channel<br/>app:cache:invalidate"]
        VER["单调版本键<br/>GROUP_VER / POLICY_VER / PLAN_GLOBAL_VER"]
        MAN["代际清单 + 多 Hash<br/>manifest + level1 + level2 + reverse"]
        SH["共享中间结果缓存<br/>ver:batch:rev:{kind_entity}:item"]
    end

    CFG --> VER
    CFG --> MAN
    MQ --> W1
    W1 -->|"1. 先失效本地"| L1A
    W1 -->|"2. PUBLISH 提示"| BC --> PUB --> SUB -->|"仅本地失效"| L1B
    W2 -->|"3. 批次前按需保鲜"| SYNC --> VER
    SYNC --> L1B
    L1B -->|"未命中单飞回源"| MAN
    W1 -.->|"同修订内多目标复用"| SH
    W2 -.->|"跨实例复用"| SH
```

---

## 三、关键实现与配置拆解

### 3.1 零依赖 L1 容器：单调时钟、Singleflight 与容量兜底

当缓存基数稳定在千级、TTL 处于 10 秒至 10 分钟量级时，LRU/LFU 双向链表与分段定时驱逐反而增加了锁竞争和认知负担。通过 `ConcurrentHashMap` 配合惰性过期与容量硬上限，可以在约 200 行代码内获得确定性极高的内存容器：

```java
public final class LocalCacheStore {

    /** 容量硬上限：常态远低于此值，仅在异常基数爆炸时触发保护。 */
    private static final int MAX_ENTRIES = 10_000;

    /** 负缓存占位哨兵：区分“回源确认不存在”与“尚未加载”。 */
    private static final Object NEGATIVE = new Object();

    private final Map<String, Entry> store = new ConcurrentHashMap<>();
    private final Map<String, CompletableFuture<Object>> inFlight = new ConcurrentHashMap<>();

    @SuppressWarnings("unchecked")
    public <T> T getOrNegative(String key, Duration ttl, Duration negativeTtl, Supplier<T> loader) {
        Entry cached = store.get(key);
        if (cached != null && !cached.expired()) {
            return cached.value == NEGATIVE ? null : (T) cached.value;
        }
        if (cached != null) {
            // 双参 remove 防止误删另一线程刚刚写入的新条目
            store.remove(key, cached);
        }

        // Singleflight：同 key 并发未命中时只允许首个线程回源，其余线程等待同一 Future
        CompletableFuture<Object> mine = new CompletableFuture<>();
        CompletableFuture<Object> running = inFlight.putIfAbsent(key, mine);
        if (running != null) {
            return await(running);
        }
        try {
            T loaded = loader.get();
            if (loaded != null) {
                put(key, loaded, ttl);
            } else if (negativeTtl != null) {
                put(key, NEGATIVE, negativeTtl);
            }
            mine.complete(loaded);
            return loaded;
        } catch (RuntimeException | Error ex) {
            // 异常不入缓存，并原样透传给所有等待线程
            mine.completeExceptionally(ex);
            throw ex;
        } finally {
            // 精确摘除自身占位 Future，避免清理并发后续请求
            inFlight.remove(key, mine);
        }
    }

    /** 只读观测窗口：不回源、不触发惰性删除、不刷新 TTL。 */
    public Object peek(String key) {
        Entry cached = store.get(key);
        if (cached == null || cached.expired() || cached.value == NEGATIVE) {
            return null;
        }
        return cached.value;
    }

    private void put(String key, Object value, Duration ttl) {
        if (store.size() >= MAX_ENTRIES) {
            store.entrySet().removeIf(entry -> entry.getValue().expired());
            if (store.size() >= MAX_ENTRIES) {
                // 清理过期项后仍超限，说明发生键基数爆炸，“清空重来”优于 OOM
                store.clear();
            }
        }
        store.put(key, new Entry(value, System.nanoTime() + ttl.toNanos()));
    }

    private static final class Entry {
        private final Object value;
        private final long expireAtNanos;
        /** 记录墙钟写入时刻（epoch millis），供“配置变更时间戳比对”按需失效。 */
        private final long loadedAtMillis;

        private Entry(Object value, long expireAtNanos) {
            this.value = value;
            this.expireAtNanos = expireAtNanos;
            this.loadedAtMillis = System.currentTimeMillis();
        }

        private boolean expired() {
            // 使用差值而非直接 < 比较，规避 nanoTime 符号位回绕缺陷
            return System.nanoTime() - expireAtNanos >= 0;
        }
    }
}
```

> [!TIP]
> **为什么同时保存 `expireAtNanos` 与 `loadedAtMillis`？**
> 过期判定必须依赖单调递增时钟 `System.nanoTime()`（且用差值比较防回绕），免疫 NTP 回拨；而与外部事件 `configUpdateTime` 比较新旧时必须依赖墙钟 `System.currentTimeMillis()`，两者职责严格分离。

另外，`await(running)` 捕获 `CompletionException` 后必须拆包还原原始 `RuntimeException` 或 `Error`，否则上层基于异常类型的重试或降级逻辑（如 `UnreadException`）会被误识别为未知异常。

---

### 3.2 纯文本 Pub/Sub 广播与防雪崩契约

跨实例广播要解决的核心问题只有一个：**把“其他实例使用过期快照”的窗口从最长 TTL（如 10 分钟）压缩到毫秒级广播延迟**。因此在选型上应坚持最小攻击面：

| 设计点 | 常见做法（高风险） | 推荐实践 |
| --- | --- | --- |
| **消息通道** | 复用通用框架的 `RTopic`（如带 Kryo 默认编解码） | 独立 `StringRedisTemplate` + `RedisMessageListenerContainer`，仅传纯 UTF-8 字符串，消除反序列化类路径耦合 |
| **载荷格式** | JSON 对象或序列化 DTO | 极简两段式 `TYPE\|payload`（如 `GROUP_SCOPE\|N001,N002`），零反射解析开销 |
| **批量通知** | 循环逐条 `PUBLISH` | 同类型文本标识以逗号合并为单条消息发送，显著降低 Redis 广播放大 |
| **空载荷语义** | `payload` 为空时兜底执行 `invalidatePrefix()` | **严格忽略空载荷，绝不触发前缀清空**，防止畸形消息误杀全集群缓存 |
| **回环控制** | 发布端与订阅端共用同一 `broadcastInvalidate()` | 发布端“先本地失效 → 再异步提示广播”；订阅端**仅调用 `invalidateXxxLocal()`**，绝不二次广播 |
| **广播失败策略** | 抛异常阻断主流程或引入复杂 ACK | **纯提示（fire-and-forget）**：捕获异常记录告警，本实例已失效，其余节点由 TTL 与批次前版本保鲜兜底 |

订阅侧处理单条消息时同样需要包裹 `try/catch (RuntimeException)`，确保某条异常格式的消息不会终止监听器线程，避免后续合法广播整体失聪。

```java
public static void apply(String message, TieredRuntimeCache cache) {
    if (message == null || message.isBlank()) {
        return;
    }
    // 使用 limit = -1 保留空尾段，避免 "TYPE|" 被 split 吃掉后误判格式
    String[] parts = message.split("\\|", -1);
    if (parts.length != 2) {
        return;
    }
    InvalidationType type = InvalidationType.valueOf(parts[0]);
    if (type == InvalidationType.ENTITY_GROUP) {
        String payload = parts[1].trim();
        if (payload.isEmpty()) {
            // 空编码绝不按前缀全清
            return;
        }
        for (String token : payload.split(",")) {
            String code = token.trim();
            if (!code.isEmpty()) {
                cache.invalidateEntityGroupLocal(code);
            }
        }
        return;
    }
    Long id = parts[1].isBlank() ? null : Long.valueOf(parts[1].trim());
    // 订阅侧仅执行本地失效，杜绝二次广播死循环
    cache.invalidateLocalOnly(type, id);
}
```

---

### 3.3 集中式前缀表与三层差异化版本保鲜

#### 1) 集中前缀白名单，严禁 `invalidatePrefix("")`

进程级 `LocalCacheStore` 往往被多个服务组件共享。提供给运维排障的 `invalidateAll()` 入口若偷懒调用 `invalidatePrefix("")`，会连带清空同进程内其他模块的无关缓存。必须将本组件拥有的全部前缀收敛到一个静态清单 `ALL_CACHE_PREFIXES`，新增缓存类型时只需同步追加该清单即可。

#### 2) 零时间冷却猜测：三层差异化批次前保鲜

Pub/Sub 只能缩短常态不一致窗口，**无法根除丢播风险**。如果按固定时间间隔（例如“每 5 秒强清一次”）做冷却，既会在短批次高频执行时反复击穿 Redis，又会在长批次内留下盲区。更优解是在每个任务批次开算前执行 `ensureBatchMemberCachesFresh(entityCode, policyGroupId)`，按三类缓存的变更特性采用**最小粒度保鲜策略**：

| 缓存维度 | 本地 TTL | 保鲜策略 | 并发控制与降级行为 |
| --- | --- | --- | --- |
| **高频节点分组映射** (`entity_group:{code}`) | 30s（正/负同量级） | 批次开算前直接**精确失效当前单 Key**（不读版本键、不清前缀） | 仅影响当前批次涉及的单一节点，零额外 Redis RTT，彻底免疫丢播导致的 hash 跳写固化 |
| **上游池/分组集合** (`upstream_pool:*`) | 10s | 比对单一全局单调版本号 `UPSTREAM_POOL_VER` | `AtomicReference.compareAndSet` 原子跃迁，**仅胜出线程执行一次前缀失效**；版本键缺失或读异常时保守退回前缀失效 |
| **策略组及其子方案** (`policy_group:{id}`) | 10min | 一次 `MGET` 读取复合版本号 `groupVer\|globalPlanVer` | `ConcurrentHashMap.compute(id, ...)` 桶锁内原子比对并失效单组，**并发多批绝不重复清空**；版本缺失或读异常时保守退回单组失效 |
| **低频附加规则** (`extra_rule:{id}`) | 30s | 纯短 TTL + 按时间戳按需失效 | 配合外部变更时间 `configUpdateTime` 做条件刷新，避免数千节点集中全量同步时集体打穿 Redis |

关键实现如下：

```java
public void ensureBatchMemberCachesFresh(String entityCode, Long policyGroupId) {
    // 1. 节点分组：精准失效当前单 Key，零前缀放大
    invalidateEntityGroupLocal(entityCode);

    // 2. 上游分组：CAS 单调版本跃迁，仅唯一胜出线程清前缀一次
    String latestPoolVer = readPoolVersionSafely();
    if (latestPoolVer != null) {
        if (tryAdvanceVersion(syncedPoolVersion, latestPoolVer)) {
            localCache.invalidatePrefix(UPSTREAM_POOL_PREFIX);
        }
    } else {
        // 升级过渡期版本键未初始化或 Redis 读异常：保守退回失效，绝不读脏缓存
        localCache.invalidatePrefix(UPSTREAM_POOL_PREFIX);
    }

    // 3. 策略组：compute 桶锁原子比对复合版本（组版本 | 全局子方案版本）
    if (policyGroupId != null) {
        String latestPolicyVer = readPolicyCompositeVersionSafely(policyGroupId);
        if (latestPolicyVer != null) {
            syncedPolicyVersions.compute(policyGroupId, (id, previous) -> {
                if (Objects.equals(previous, latestPolicyVer)) {
                    return previous;
                }
                localCache.invalidate(POLICY_GROUP_PREFIX + id);
                return latestPolicyVer;
            });
        } else {
            localCache.invalidate(POLICY_GROUP_PREFIX + policyGroupId);
        }
    }
}
```

此外，**收到 Pub/Sub 广播后同步推进本地已对齐版本**（例如 `invalidatePolicyGroup` 时在 `compute` 桶锁内失效并记录 `latest`），可以避免广播刚失效完、紧随其后的下一批次因本地版本尚未推进而再做一次多余清空。

#### 3) 按配置变更时间戳惰性按需失效

当某个主维度配置变更触发其下属数千个节点集中执行全量重拉时，若每条任务都无条件清空本地主维度缓存，第一秒内会把 Redis 打成热点。借助 L1 条目记录的 `loadedAtMillis`，只需设定阈值 `threshold = configUpdateTime + 1s`（预留 1 秒时钟与写入抖动余量）：

- 若本地缓存 `loadedAtMillis < threshold`：说明确实早于此次变更，执行失效；
- 首个线程回源刷新后，`loadedAtMillis >= threshold`，其余数千个任务直接命中新鲜的本地快照。

---

### 3.4 多 Hash 代际清单的 Fail-Closed 只读守卫

不是所有缓存未命中都能“返回空列表继续跑”。对于**准入控制、受限名单、禁用范围**等安全边界类数据，跨服务（例如网关服务与计算 Worker）必须共用同一份只读判定组件，强制执行 Fail-Closed 契约：

```mermaid
flowchart LR
    A["读取范围请求<br/>(scopeMode, groupIds, requiredRev)"] --> B{"是否依赖分组?"}
    B -- 否 --> OK0["返回 Evidence.NO_PROCESSING"]
    B -- 是 --> C["读取 manifest 原文"]
    C --> D{"manifest 可解析<br/>且 publishedRev >= requiredRev?"}
    D -- 否 --> ERR["抛出 UnreadException<br/>(严禁折算为空范围)"]
    D -- 是 --> E["逐个校验三份 Hash<br/>(reverse / level1 / level2)"]
    E --> F{"present 标志与<br/>_gen 代际字段完全一致?"}
    F -- 否 --> ERR
    F -- 是 --> G["严格解析字段 ID 与逗号列表<br/>(空字符串=合法无成员; 空段=损坏)"]
    G --> H{"解析完全无损?"}
    H -- 否 --> ERR
    H -- 是 --> OK1["返回 Evidence.READABLE(gen, sortedCodes)"]
```

这个守卫有三处极容易被忽略的细节：

1. **反向校验“声明不存在”的 Hash**：当清单明确记录 `reversePresent = false` 时，如果 Redis 中对应 Hash 仍残留 `_gen` 或任意字段，依然视为“代际撕裂”抛出 `UnreadException`——严禁假定“清单说没有就一定没有”。
2. **区分“合法空值”与“数据损坏”**：Hash 中的字段值为空字符串 `""` 表示该一级组当前没有子组（合法空成员，不应误当二级组继续查）；但 `"101,,102"` 中出现空白逗号段，或 ID 非数字，则明确视为字段损坏抛出 `UnreadException`。
3. **显式数字修订号覆盖比较**：版本号必须按 `Long.parseLong()` 数值比较（`publishedNumber >= requiredNumber`），杜绝字符串字典序导致 `"9" > "10"` 的经典 Bug；同时任一侧无法解析为数字时一律返回 `false`（Fail-Closed）。

---

### 3.5 按结果修订隔离的共享中间计算缓存

在“一对多扇出计算”中，某些昂贵的中间结果（如多上游聚合结果或标准化结构解析）只依赖 `(sourceKind, entityId, itemCode)`，与下游目标租户无关。为了避免同一个实体绑定 N 个目标时重复计算 N 次，可以将中间结果存入多实例共享 Redis 缓存，但必须加上**三重 Key 隔离**：

```text
app:eval:shared:{kind}:{globalVersion}:{batchNo}:{resultRevision}:{{kind}_{entityId}}:{itemCode}
```

| 组成部分 | 工程作用 |
| --- | --- |
| `globalVersion` | 全局版本号键；运维全量清缓存时只需执行一次 `INCR`，旧版本数据自然失效等待 TTL 过期，**彻底消除全库 `SCAN` 与阻塞风险** |
| `batchNo` | 批次号；隔离跨时间窗口的批量计算 |
| `resultRevision` | **单次执行结果修订号**（通过线程作用域绑定）；原批次触发重试后会领取更高修订号，旧执行即便延迟写回，也只会落在旧修订 Key 中，**绝不会覆盖新修订结果** |
| `{{kind}_{entityId}}` | Redis Cluster Hash Tag；保证同源同实体的所有条目落在同一 Slot，同时分散不同实体的热点压力 |

若确实存在需要物理清理历史前缀的场景，必须采用 **`SCAN` 游标分批收集 + Pipeline 逐 Key `UNLINK`**（Cluster 模式下跨 Slot 的多 Key `UNLINK` 会触发 `CROSSSLOT` 报错，逐 Key Pipeline 发送既异步释放内存又完全兼容 Cluster）。

---

## 四、方案权衡与线上避坑清单

### 4.1 方案权衡对比

| 维度 | 零依赖 `ConcurrentHashMap` + 单飞 | Caffeine / Guava Cache |
| --- | --- | --- |
| **适用基数与 TTL** | 千级以内、短 TTL（10s~10min）配置快照 | 十万级以上、长周期热点与复杂权重淘汰 |
| **依赖与排障面** | 零第三方依赖、行为完全透明、约 200 行可读完 | 功能完备但引入外部库与驱逐窗口调参成本 |
| **容量控制** | 过期清理 + 满额兜底清空（异常时有瞬时回源尖峰） | W-TinyLFU 平滑淘汰，无整表清空抖动 |
| **推荐选择** | 内部计算 Worker 配置快照优先采用 | 面向公网请求的高基数内容缓存优先采用 |

### 4.2 源码级线上避坑清单

1. **禁止“缓存未命中即全清”或用空串调 `invalidatePrefix("")`**：进程级缓存可能被多个模块共用，清理必须收敛到显式白名单前缀表 `ALL_CACHE_PREFIXES`。
2. **`ConcurrentHashMap` 的 `evictExpired` + `put` 非强原子**：极端并发下容量可能短暂略超 `MAX_ENTRIES`（例如 10,050 条），这在兜底保护场景完全可接受；但若将“整表 `clear()`”置于高 QPS 场景，务必配套指标告警，防止键基数爆炸时出现周期性全量回源震荡。
3. **复合版本读失败必须保守退回失效，但不要吞掉告警**：版本键 `MGET` 抛异常时回退到单 Key/前缀失效可以保住正确性，但如果 Redis 持续故障，会导致每次批次都打穿透；建议按固定窗口限流告警日志并暴露降级计数指标。
4. **不要缓存生命周期绑定单批次的动态集合**：例如“当前已启用的全部 `(source, group)` 组合清单”随新增事件动态变化，必须每次任务批次现取，严禁塞入 L1 缓存导致新增组合迟迟不参与调度。
5. **Redis 模板序列化隔离**：`StringRedisTemplate` 存纯 JSON 字符串给共享缓存和 Pub/Sub，避免与默认启用 `@class` 类型包装的 `RedisTemplate<String, Object>` 混用，防止跨服务类重构或不同包名读取时反序列化崩溃。
6. **区分 `peek()` 与 `get()` 的观测语义**：内部运维查看接口（如 `/internal/v1/cache/peek`）必须调用纯只读的 `peek()`，不能触发惰性删除或回源加载，否则一次排障请求就会改变现场状态，掩盖原本的缓存命中或脏值问题。
7. **批次重试必须绑定新 `resultRevision`**：只要计算管道中存在任何“可被多消费者共享的中间结果缓存”，就必须强制 `Objects.requireNonNull(RevisionScope.current())`——宁可显式快速失败，也不能在缺失修订号时悄悄退回无版本 Key，否则一次抖动重试就可能让旧结果污染后续所有目标。
