---
title: 高并发热文档写入合并缓冲：时间窗 Coalescing、CAS 引用摘除、分片 Bulk Upsert 与多水位隔离
category: 技术沉淀
tags: [MongoDB, 高并发, 性能优化, 批量写入, 并发控制, SpringBoot]
date: 2026-12-30
updated: 2026-12-30
summary: 基于高并发 MongoDB 水位回写实践，拆解多水位字段定向 $set/$max 隔离、本地时间窗 Coalescing 缓冲、PendingAck 原地更新配合 CAS 引用摘除避免丢写、溢出阈值提前刷盘、无序 Bulk Upsert 分片、Composite ID 精确查询与停机兜底以及幂等 TTL 索引治理。
---

# 高并发热文档写入合并缓冲：时间窗 Coalescing、CAS 引用摘除、分片 Bulk Upsert 与多水位隔离

在数据同步与分发平台中，读请求往往伴随“更新最近拉取时间 / 同步水位”的副作用。当流量集中在少数热点租户或热点资源上时，每次请求都同步 `upsert` 同一个文档主键 `_id`，会迅速放大成严重的 MongoDB 热文档写锁排队——链路追踪中常见 `MixedBulkWriteOperation` 或单文档更新耗时成倍拉长，甚至反过来拖慢本应轻量只读的查询接口。

本文提炼自生产级同步服务（`sync-service`）的工程实践，系统拆解一套可复用的 **多水位字段隔离 + 本地时间窗 Coalescing 合并缓冲 + CAS 引用摘除 + 分片无序 Bulk Upsert + 停机兜底 + 幂等 TTL 索引** 优化模型。文中所有模型、集合名、配置前缀与代码标识均已完成去业务化与脱敏抽象。

## 1. 背景与痛点

高并发状态水位与元数据回写场景，通常会集中踩中以下 6 类瓶颈与故障：

- **同步写放大导致热文档写锁争用**：高 QPS 读接口每处理一次请求就同步执行一次 `upsert`，大量并发请求争抢同一 `_id` 文档的写锁，将原本毫秒级的读接口拖至数十乃至数百毫秒。
- **整体覆盖（`save`）引发水位回退与丢更新**：同一文档的多个时间戳水位（如数据产出时间、配置变更时间、最近拉取时间、最近通知时间）由不同服务入口并发推进；若使用整文档覆盖写，A 入口刚写入的新水位会被 B 入口读到的旧快照抹掉。
- **无界内存缓冲引发 OOM**：为了抗抖动直接把待写记录丢进内存队列或 Map，缺少容量阈值与溢出刷盘策略；在突发流量或下游短暂不可用时，待写条目持续堆积最终打爆堆内存。
- **并发摘除竞态造成“窗口内丢写”**：定时刷盘线程若采用“先读最新值、再 `remove(key)`”的错误顺序，读写间隙新来的更新会被直接丢弃；若合并时替换新对象，又会导致条件删除失效、记录永远滞留内存。
- **大维度全量查询放大延迟**：管理端分页查看某租户下少量资源的状态时，若按 `tenantId` 全量拉回上千条文档再在内存中过滤，查询耗时会随租户规模线性恶化。
- **双写端索引冲突阻断启动**：多个微服务共享同一 MongoDB 集合时，如果启动期 `ensureIndex` 遇到同名但 options 不同的索引异常且未做容错隔离，会直接导致服务启动失败进入 `CrashLoopBackOff`。

## 2. 设计目标与整体架构

### 2.1 核心设计准则

| 设计维度 | 核心目标 | 工程手段 |
| --- | --- | --- |
| **热写消峰** | 同一维度在一个合并窗口内严格最多落库 1 次 | `ConcurrentHashMap` 本地时间窗 Coalescing + 定时 1s 扫描到期项（默认窗口 5s） |
| **并发零丢写** | 窗口内多次并发更新保留最新时刻，摘除瞬时零竞态 | `PendingAck` 原地更新 `volatile latestTime` 返回 `this` + 先 CAS `remove(key, slot)` 再读值 |
| **有界安全与降级** | 防突发堆积 OOM，故障期可一键退回同步精确写 | `maxPending` 溢出提前整批刷出 + `intervalMs <= 0` 动态回退直写开关 |
| **多水位字段隔离** | 多入口并发更新同一文档互不覆盖、关键水位只前进 | 复合 `_id` + 定向 `$set` / `$max` 局部原子更新，禁止 `save()` 整体覆盖 |
| **高吞吐落库** | 将 N 次网络往返压扁为少数几条批量命令 | `BulkMode.UNORDERED` 分片 `upsert`（单批上限 `500`）+ 单批失败隔离 |
| **索引幂等与自愈** | 自动清理历史过期快照且不因索引异常阻断启动 | 写端幂等 `ensureIndex` + TTL `expire(0)` + 失败仅告警不抛阻断异常 |

### 2.2 写入合并与多入口水位隔离架构

```text
  [数据生产端]           [配置变更端]           [高并发拉取端 / 开放读端]
       │                      │                            │
  $set dataUpdatedAt     $max configUpdatedAt      WatermarkAckBuffer.ack()
  $set lastNotifiedAt    (仅推进配置水位)                   │ (请求线程仅做一次 Map 合并，零 IO 等待)
       │                      │                            ▼
       │                      │          +-----------------------------------+
       │                      │          | ConcurrentHashMap<AckKey, Slot>   |
       │                      │          |  - key = (tenantId, resourceCode) |
       │                      │          |  - 首次入队固定 dueAt = t0 + 5s    |
       │                      │          |  - 重复更新原地 max(latestTime)    |
       │                      │          +-----------------------------------+
       │                      │                            │
       │                      │         [1s 定时 Flush Job / 溢出触发 / @PreDestroy]
       │                      │                            │  1. pending.remove(key, slot) (引用 CAS)
       │                      │                            │  2. 读取 slot.latestTime
       │                      │                            ▼
       │                      │                   分片 Bulk Upsert (500/批, UNORDERED)
       │                      │                   $set lastPulledAt & lastNotifiedAt
       ▼                      ▼                            ▼
  +------------------------------------------------------------------------+
  |  MongoDB 集合: sync_watermark                                          |
  |  _id = "<resourceCode>|<tenantId>" (CompositeIdCodec, 精确 O(logN) 定位) |
  |  字段: tenantId | resourceCode | dataUpdatedAt | configUpdatedAt | ...  |
  +------------------------------------------------------------------------+
```

## 3. 关键实现与并发不变量拆解

### 3.1 多水位字段语义与复合主键设计

将“一个租户 × 一个资源分片”的状态收敛为唯一文档，并把主键 `_id` 设为确定性拼接字符串 `<resourceCode>|<tenantId>`（由公共编解码器 `CompositeIdCodec` 统一构造）。不同写入口严格只操作自己负责的字段，互不干扰：

| 写入入口 | 操作的字段 | Mongo 原子操作符 | 语义说明 |
| --- | --- | --- | --- |
| **数据输出推进** | `dataUpdatedAt`、`lastNotifiedAt` | `$set` | 记录最新数据产出时间（调用方先按现有水位过滤只前进） |
| **配置变更推进** | `configUpdatedAt` | `$max` | **数据库原子级只前进不回退**，绝不触碰其他三个水位字段 |
| **拉取/读接口回写** | `lastPulledAt`、`lastNotifiedAt` | `$set` | 拉取即视为已同步输出，避免下游通知链路误判重复提醒 |
| **推送通知回写** | `lastNotifiedAt` | `$set` | 仅推进已通知时间，不影响产出与拉取水位 |

> [!NOTE]
> **为什么配置变更单独使用 `$max` 而非先查后写？**
> 配置变更往往由多实例并发触发且存在消息乱序到达的可能；在数据库侧使用 `$max("configUpdatedAt", ts)` 不仅省去一次读往返，还能利用 MongoDB 单文档原子性保证即便旧时间戳晚到也不会把水位回退。

### 3.2 本地时间窗 Coalescing 的两大并发不变量

`WatermarkAckBuffer` 是整套设计中最精妙的部分，核心代码不到 150 行，却包含两条一旦写错就会导致丢写或内存泄漏的并发不变量：

1. **不变量一：`PendingAck.merge()` 必须原地修改 `volatile` 字段并返回 `this`**
   刷盘线程 `drain()` 使用 `pending.remove(entry.getKey(), slot)` 做原子摘除。`ConcurrentHashMap.remove(key, value)` 默认比较对象的引用/相等性（此处 `PendingAck` 未重写 `equals`）；如果 `merge()` 图省事写成 `return new PendingAck(...)`，那么每次并发更新都会让 `slot` 引用发生变化，导致刷盘线程的 CAS 摘除持续失败，记录在热点期间永远刷不出去！
2. **不变量二：必须先 `pending.remove(key, slot)` 摘除成功，再读取 `slot.latestTime`**
   - 如果一个请求线程在摘除**之前**完成 `merge()`：它写进的就是这个 `slot` 对象，`remove()` 之后建立 happens-before 语义再读 `volatile latestTime`，一定能读到这次最新时刻；
   - 如果一个请求线程在摘除**之后**才进入 `compute()`：`entry` 已不存在，它会创建一个全新的 `PendingAck` 对象进入下一轮合并窗口，绝不会发生“新写入被顺手删掉”。

```java
package com.example.sync.watermark;

import jakarta.annotation.PreDestroy;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 热点水位回写本地合并缓冲：同一 (tenantId, resourceCode) 在时间窗口内合并为一次 Bulk Upsert。
 */
public class WatermarkAckBuffer {

    private final WatermarkRepository repository;
    private final SyncProperties properties;
    private final SyncClock clock;
    private final ConcurrentHashMap<AckKey, PendingAck> pending = new ConcurrentHashMap<>();

    public WatermarkAckBuffer(WatermarkRepository repository, SyncProperties properties, SyncClock clock) {
        this.repository = repository;
        this.properties = properties;
        this.clock = clock;
    }

    /**
     * 登记一次拉取水位回写；窗口内只更新内存中的最近时刻。
     */
    public void ack(Long tenantId, String resourceCode, LocalDateTime ackTime) {
        if (tenantId == null || resourceCode == null || ackTime == null) {
            return;
        }
        long intervalMs = properties.getAckIntervalMs();
        if (intervalMs <= 0) {
            // 排障快速降级开关：关闭合并后退回请求级同步直写
            repository.ackPull(tenantId, resourceCode, ackTime);
            return;
        }
        // dueAt 在窗口起点固定，保证同一维度每窗口严格最多落库一次（避免持续续期饿死）
        LocalDateTime dueAt = ackTime.plusNanos(intervalMs * 1_000_000L);
        pending.compute(new AckKey(tenantId, resourceCode), (key, existing) -> {
            if (existing == null) {
                return new PendingAck(ackTime, dueAt);
            }
            return existing.merge(ackTime);
        });
    }

    /**
     * 刷出已到期记录；待写维度达到阈值时忽略窗口提前全量刷出（防突发堆积）。
     */
    public int flushDue() {
        int maxPending = properties.getAckMaxPending();
        if (maxPending > 0 && pending.size() >= maxPending) {
            return writeInChunks(drain(clock.now(), true));
        }
        return writeInChunks(drain(clock.now(), false));
    }

    @PreDestroy
    public void onShutdown() {
        // 应用优雅停机时尽力刷完窗口内未到期数据
        writeInChunks(drain(clock.now(), true));
    }

    private List<WatermarkRepository.PullAck> drain(LocalDateTime now, boolean force) {
        List<WatermarkRepository.PullAck> due = new ArrayList<>();
        for (Map.Entry<AckKey, PendingAck> entry : pending.entrySet()) {
            PendingAck slot = entry.getValue();
            if (!force && slot.dueAt.isAfter(now)) {
                continue;
            }
            // 不变量 2：必须先 CAS 摘除成功，再读 volatile latestTime，防止摘除间隙丢写
            if (!pending.remove(entry.getKey(), slot)) {
                continue;
            }
            due.add(new WatermarkRepository.PullAck(
                    entry.getKey().tenantId(), entry.getKey().resourceCode(), slot.latestTime));
        }
        return due;
    }

    private int writeInChunks(List<WatermarkRepository.PullAck> acks) {
        if (acks.isEmpty()) {
            return 0;
        }
        int batchSize = Math.max(1, properties.getAckBatchSize());
        for (int start = 0; start < acks.size(); start += batchSize) {
            int end = Math.min(start + batchSize, acks.size());
            List<WatermarkRepository.PullAck> batch = acks.subList(start, end);
            try {
                repository.ackPulls(batch);
            } catch (RuntimeException ex) {
                // 水位属于弱一致展示型状态：单批失败仅记错误与指标，不重试放大，也不阻塞其余批次
                logBatchError(batch.size(), ex);
            }
        }
        return acks.size();
    }

    private record AckKey(Long tenantId, String resourceCode) {
    }

    private static final class PendingAck {
        private final LocalDateTime dueAt;
        private volatile LocalDateTime latestTime;

        private PendingAck(LocalDateTime latestTime, LocalDateTime dueAt) {
            this.latestTime = latestTime;
            this.dueAt = dueAt;
        }

        /**
         * 不变量 1：原地更新 volatile 字段并返回自身引用，确保 remove(key, slot) CAS 匹配成功。
         */
        private PendingAck merge(LocalDateTime ackTime) {
            if (ackTime.isAfter(latestTime)) {
                latestTime = ackTime;
            }
            return this;
        }
    }
}
```

### 3.3 固定窗口起点与调度周期解耦

这里特意把 `dueAt` 固定在**窗口首次入队时刻**（`t0 + intervalMs`），而不是每次更新都向后顺延：

- 若顺延 `dueAt`（防抖 Debounce 模式），一个 24 小时不断流的热点维度将永远无法落库，导致状态彻底饿死；
- 固定 `dueAt`（节流 Throttle / Tumbling Window 模式），无论请求多密集，每 5 秒必然刷盘一次；
- 定时任务调度周期设为 `1000ms`（`fixedDelayString`），远小于合并窗口 `5000ms`，把到期后的额外等待延迟控制在 1 秒内，同时包裹最外层 `try/catch` 防止未预期异常终止 `Scheduled` 调度线程。

```yaml
app:
  sync:
    ack-interval-ms: 5000     # 合并窗口（<= 0 时关闭合并，退回同步直写）
    ack-batch-size: 500       # 单次 Bulk Upsert 批量上限
    ack-max-pending: 10000    # 溢出强制刷盘阈值，防止突发维度膨胀 OOM
    job:
      ack-flush:
        interval-ms: 1000     # 扫描到期槽位的调度间隔，需明显小于 ack-interval-ms
```

### 3.4 分片无序 Bulk Upsert、精确查询与幂等 TTL 索引

#### 1) 无序分片 Bulk Upsert

在 `WatermarkRepository.ackPulls()` 中，将同轮到期项按 `BULK_CHUNK_SIZE = 500` 分片执行 `BulkOperations.BulkMode.UNORDERED`：

- 因为每个维度对应唯一的复合 `_id`，同批内不存在写顺序依赖，`UNORDERED` 模式允许 MongoDB 驱动与服务端最大化并行执行，并在单条出错时不中断同批其他有效记录；
- 分片上限 `500` 防止单次 bulk 命令体积过大、长时间占用连接与内存，也避开单批次 BSON 文档大小限制（16MB）。

#### 2) 分页精确查询与增量发现

- **管理端分页状态查询**：不按 `tenantId` 全量拉取，而是拼出当前页 `10~50` 个复合 `_id`，使用 `Criteria.where("_id").in(ids)` 精确命中主键索引，并仅投影 `resourceCode / lastPulledAt / lastNotifiedAt / dataUpdatedAt` 四个字段。
- **变更增量发现**：执行 `findDistinct(..., "resourceCode")` 查询 `dataUpdatedAt > lastPullTime OR configUpdatedAt > lastPullTime` 的集合，配合 `(tenantId, dataUpdatedAt)` 与 `(tenantId, configUpdatedAt)` 复合索引避免全集合扫描。

#### 3) 写端幂等索引与过期 TTL 治理

对于带有生命周期的辅助记录集合（如过期变更记录 `expiration_record`），遵循“**只维护本服务为写端的集合索引**”原则，在 `@PostConstruct` 中幂等执行 `ensureIndex`：

```java
// 关键片段：TTL 索引 expire(0) 依赖文档 expiresAt 字段精确定时过期，异常不阻断启动
private void ensureIndexes(IndexOperations ops) {
    ensureSafely(ops, new Index()
            .on("expiresAt", Sort.Direction.ASC)
            .named("idx_expiration_record_expires_ttl")
            .expire(0));
    ensureSafely(ops, new Index()
            .on("tenantId", Sort.Direction.ASC)
            .on("resourceCode", Sort.Direction.ASC)
            .named("idx_expiration_record_tenant_resource"));
}

private void ensureSafely(IndexOperations ops, Index index) {
    try {
        ops.ensureIndex(index);
    } catch (Exception ex) {
        // 同名不同 options 或权限受限时仅告警不阻断启动，避免全局不可用大于索引退化
        log.error("MongoDB 索引初始化失败，已跳过 keys={}", index.getIndexKeys(), ex);
    }
}
```

## 4. 方案权衡与线上避坑清单

### 4.1 关键方案权衡

| 维度 | 逐请求同步写 | Redis 缓冲 + 异步消费 | 本地时间窗 Coalescing（本文） |
| --- | --- | --- | --- |
| **写放大压缩率** | `1:1`（无压缩） | 高（但多一次 Redis RTT） | 极高（单实例单维度每窗口 ≤ 1 次，多实例上限为实例数） |
| **架构与运维复杂度** | 低 | 中高（需维护队列、积压告警、序列化） | 极低（纯 JDK `ConcurrentHashMap`，零额外中间件） |
| **数据强一致 / 零丢失** | 高 | 中高 | **弱一致**（`kill -9` 可能丢掉最近 ≤ 5s 窗口内水位） |
| **适用数据类别** | 资金、账务、库存、订单状态 | 需跨重启可靠的异步事件 | 展示型水位、心跳时间、访问统计、非关键审计时间戳 |

> [!WARNING]
> **适用边界红线**：本地 Coalescing 缓冲只适用于**可容忍秒级延迟、且进程意外硬崩溃（`kill -9`）后可由后续请求自然覆盖或弱一致接受**的展示型/水位型数据。对于交易状态、扣费记录或唯一性业务流水，严禁使用内存缓冲丢弃失败重试。

### 4.2 多实例放大与容量估算

由于合并窗口是**进程实例内**维护、多副本间不做分布式协调，极端热点下同一维度的数据库写入上限为：

```text
Max Writes/s = Replica Count / (ackIntervalMs / 1000)
```

例如 6 个副本、窗口 `5s` 时，无论入口 QPS 是 `1,000` 还是 `50,000`，同一热点 `_id` 的写入速率都被严格压制在 `<= 1.2 次/秒`，相比逐请求写降低 3~4 个数量级。

### 4.3 线上高频避坑清单

- [ ] **在 `merge()` 中返回 `new PendingAck(...)` 导致静默漏刷**：这是最隐蔽的并发 bug，单测如果不并发构造高频合并很容易漏过；务必返回 `this` 并配合单测覆盖“合并后仍能被 `flushDue()` 成功摘除”。
- [ ] **误用“先读后删”导致丢写**：必须在 `drain()` 中先判断 `pending.remove(key, slot) == true`，再读取 `slot.latestTime` 加入待写批次。
- [ ] **把 `ackTime` 传入 `dueAt` 后每次更新不断顺延**：务必只在首次入队时计算 `dueAt`，否则热点维度会被永久饿死、管理端状态长期不刷新。
- [ ] **忽略时钟源不一致与乱序**：`PendingAck.merge()` 使用 `if (ackTime.isAfter(latestTime))` 抵御并发乱序，但若 `ack()` 传入的是上游业务时钟而 `drain()` 读取的是本地 `clock.now()`，跨节点 NTP 偏差可能导致延迟或早刷；建议在 `PendingAck` 内统一用单调/本机时钟或统一注入 `Clock` 便于单测确定性推进时间。
- [ ] **忽视 `ack-max-pending` 溢出的连锁效应**：当全量扫描或爬虫触发海量一次性维度时，`pending.size()` 触达阈值会忽略窗口整批刷出；应配套监控 `watermarkAck.enqueued`、`watermarkAck.merged`、`watermarkAck.overflowFlush`、`watermarkAck.written`、`watermarkAck.failed` 五个低基数计数器，及时识别维度爆炸。
- [ ] **对失败批次做无限重试**：弱一致水位在 Mongo 短时抖动时如果回塞队列重试，反而会在恢复瞬间放大写入风暴；直接记日志与错误指标、等待下一轮请求自然入队才是更安全的背压策略。
- [ ] **混淆 TTL `expire(0)` 语义与后台清理周期**：`expire(0)` 表示文档在 `expiresAt` 时刻**之后**被标记过期，但 MongoDB 后台 TTL 线程默认约每 `60s` 运行一次，过期文档可能额外停留数十秒；若查询要求严格屏蔽过期数据，查询条件仍应显式附加 `expiresAt > now`。
- [ ] **忽略同名索引 options 变更**：修改 TTL 秒数或索引字段后直接调用 `ensureIndex` 会报错 `IndexOptionsConflict`；需要按“告警 → 运维窗口评估 `collMod` 或新建索引切换”的规范推进，不可盲目删建生产大集合索引。
- [ ] **复合主键分隔符冲突**：拼接 `<resourceCode>|<tenantId>` 时必须确保 `resourceCode` 不含分隔符 `|`（或在 `CompositeIdCodec` 中做长度校验/转义），避免极罕见的键碰撞。

> [!TIP]
> 压测或排查线上水位延迟问题时，可以通过动态配置临时将 `ack-interval-ms` 调为 `0`（退回请求级同步直写），对比 `MixedBulkWriteOperation` 耗时曲线与合并率 `merged / (enqueued + merged)`，几分钟内即可量化验证热文档消峰收益。
