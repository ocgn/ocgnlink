---
title: 运行时只读缓存设计：事务后写穿、乐观版本、集群代际清单与重试对账
category: 技术沉淀
tags: [Redis, 缓存一致性, Redisson, 分布式锁, SpringBoot, 性能优化]
date: 2026-12-30
updated: 2026-12-30
summary: 基于高并发只读缓存实践，拆解事务提交后写穿、Per-Key 分布式锁与乐观版本守卫、双 ObjectMapper 序列化隔离、Redis Cluster 多 Hash 代际清单发布、ZSET 延迟重试与全量 SCAN 对账方案。
---

# 运行时只读缓存设计：事务后写穿、乐观版本、集群代际清单与重试对账

在读写特征高度分离的微服务系统中，后台配置写入频次低但约束复杂，而前端/Worker 计算节点则需要以毫秒级延迟高频读取“已生效、已过审”的只读快照。若直接沿用常见的 Cache-Aside（查询 miss 回源 DB）模式，冷启动或并发抖动时极易击穿数据库；若简单在事务内双写 Redis，又会在事务回滚、并发乱序和滚动发布中持续制造脏数据。

本文提炼自生产级运行期只读缓存实践，抽象一套完全通用的 **事务后写穿 + Per-Key 短锁 + `putIfNewer` 版本控制 + 序列化隔离 + 集群安全多 Hash 发布 + 延迟重试与全量对账** 架构模型。文中所有模型、Key 与类命名均已去业务化抽象。

## 1. 背景与痛点

高并发只读缓存落地中，最常遭遇以下 6 类结构性问题：

- **事务内双写产生脏读**：本地 DB 事务尚未提交就写入 Redis，一旦后续步骤回滚，未提交或草稿态数据便永久驻留缓存。
- **并发写穿乱序覆盖**：线程 A 先读到 DB 旧快照 `v1`，线程 B 提交并写入 `v2`，随后 A 迟到执行 `SET` 把 `v2` 覆盖回 `v1`。
- **强依赖缓存拖垮主写路径**：若要求 DB 与 Redis 强一致（缓存写失败即回滚 DB 事务），Redis 一次短时网络抖动就会直接拒掉所有正常后台写入。
- **跨服务序列化耦合**：沿用 Jackson `DefaultTyping` 把 Java 类名写进 Redis 值（如 `["com.example.Foo", {...}]`），导致读侧与写侧强绑定包路径，类重构或滚动发布期间新旧版本互相反序列化失败。
- **Redis Cluster 跨槽原子发布受限**：聚合映射关系常拆成多份 Hash（正向/反向/子集），但 Cluster 模式下无法把跨 Slot 的多个 Key 放入同一个 `MULTI/EXEC` 事务，读方可能看到新旧混杂的撕裂快照。
- **高频刷新引发无效下游风暴**：底层累计值变化频繁，但真正影响计算结果的有效档位并未跃迁；或者浮点比较失真，导致每次对账都重复重写并广播下游失效。

## 2. 设计目标与整体架构

### 2.1 核心原则

1. **DB 是唯一真相，查询侧 miss 不回源**：Redis 仅承载符合准入门槛的运行时读模型；后台编辑/草稿/审批仍直查 DB。读侧 miss 返回空，不回源数据库、不混入未过审数据。
2. **写穿不堵请求、失败不回滚业务**：所有写穿统一挂载在 `afterCommit`，同步仅更新聚合主 Key，大批量关联明细异步扇出；抢锁超时或 Redis 异常转入延迟重试队列。
3. **写穿、重试、对账共用同一入口**：三条路径全部收敛到同一个 `refreshXxx(id)` 与准入门槛判断，杜绝“写穿拦住了草稿、定时对账却把它灌进缓存”的逻辑分裂。
4. **最终一致三道防线**：`afterCommit` 实时写穿 → 30 秒延迟 `ZSET` 失败重试 → 5 分钟全量 `SCAN` 对账与多余 Key 清理。

### 2.2 读写分离与双写闭环架构

```text
+-------------------------------------------------------------------------+
| 写侧服务 (config-service)                                                |
|                                                                         |
|  业务写方法 (@Transactional 写 DB)                                       |
|        |  本地事务提交后                                                  |
|        v                                                                |
|  TransactionHooks.afterCommit (无事务时立即执行，便于单测)                |
|        |                                                                |
|        v                                                                |
|  RuntimeCacheHooks (同步刷主 Key, 关联明细交有界线程池扇出)                |
|        |                                                                |
|        v                                                                |
|  RuntimeCacheRefreshService.refresh(type, id, loader)                   |
|        |-- 1) Redisson Per-Key 短锁 (wait=2s / lease=15s)                |
|        |-- 2) 锁内按准入门槛重读 DB 快照                                   |
|        |-- 3) 不满足门槛 -> DEL; 满足 -> putIfNewer (版本 + 精确 JSON)     |
|        v                                                                |
|   成功: 广播本地缓存失效 / 推进增量水位队列                                 |
|   失败/抢锁超时: 入 ZSET 延迟队列 (score = now + 30s, 最多 5 次)           |
+-----------------------------------+-------------------------------------+
                                    |
        +---------------------------+---------------------------+
        |                                                       |
        v                                                       v
+---------------------------------+   +-----------------------------------+
| 兜底定时任务 (分布式调度)        |   | Redis 集群 (app:runtimeCache:*)    |
| - 30s: 弹出到期 retry 项再执行   |   | - DATA:  纯 JSON 信封 (无类名)     |
| - 5m : 全量重建 + SCAN 清孤儿   |   | - LOCK:  独立前缀防 SCAN 误删      |
+---------------------------------+   | - HASH:  单 Hash 事务 + 代际清单   |
                                      | - ZSET:  延迟重试队列 & 变更水位   |
                                      +-----------------+-----------------+
                                                        |
                                                        v 直读 Redis
                                      +-----------------------------------+
                                      | 高频只读节点 (compute-worker)      |
                                      | - 按 ID 命中直接返 payload         |
                                      | - miss 返回 null，不回源 DB        |
                                      | - 多 Hash 读前校验 #generation     |
                                      +-----------------------------------+
```

## 3. 关键实现与配置拆解

### 3.1 事务后钩子与异步扇出边界

通过封装 `TransactionHooks.afterCommit`，确保只有在存在真实活动事务时才注册同步器；单元测试无事务时则当场同步执行，兼顾生产安全性与单测可观测性。

```java
public final class TransactionHooks {

    private TransactionHooks() {}

    public static void afterCommit(Runnable action) {
        if (action == null) {
            return;
        }
        if (TransactionSynchronizationManager.isSynchronizationActive()
                && TransactionSynchronizationManager.isActualTransactionActive()) {
            TransactionSynchronizationManager.registerSynchronization(
                new TransactionSynchronization() {
                    @Override
                    public void afterCommit() {
                        action.run();
                    }
                });
        } else {
            action.run();
        }
    }
}
```

对于“1 个聚合组引用 N 条明细项”的场景（如 `POLICY_GROUP` 与 `POLICY_ITEM`），在写穿门面中刻意拆开同步与异步边界：

- **请求线程同步执行**：刷新主 Key `POLICY_GROUP:<id>`（并推进版本号）以及本次**新启用**的少数关键明细，避免下游拿到精准通知时首次读 miss。
- **异步线程池执行**：其余关联明细交给有界线程池（如 `core=2 / max=8 / queue=500 / CallerRunsPolicy`）扇出刷新，单条失败入 `POLICY_ITEM` 重试队列。
- **重试路径全同步**：若主 Key 刷新失败入重试队列，后台重试任务则同步刷“组 + 全部受影响明细”，以收敛最终一致性。
- **高频噪声抑制**：对于随业务流水高频刷新的复合规则缓存，刷新前后分别计算“有效参数签名”（只包含影响结果的关键字段与当前命中阶梯档位）；未跨档位时签名不变，**跳过下游失效广播**，防止每笔请求触发全量拉取。

### 3.2 分层超时策略的 Per-Key 分布式锁

不同粒度的缓存Key，锁争用模型截然不同，不应共用同一个硬编码超时：

- **普通单 Key 刷新**：运行在用户请求提交路径上，采用快速失败策略（`wait=2s / lease=15s`），抢不到锁直接抛异常交由 `Hooks` 转入重试队列，避免拖垮接口 P99。
- **全局映射重建锁**：仅在后台全量对账与长窗口合并任务间争用，单次全量重建耗时可能超过 2 秒，因此放宽至 `wait=15s / lease=30s`，防止后台任务撞车误超时中断整轮执行。
- **Key 前缀物理隔离**：数据 Key 为 `app:runtimeCache:{TYPE}:{id}`，锁 Key 为 `app:runtimeCache:lock:{TYPE}:{id}`，确保全量对账 `SCAN dataPrefix` 时绝对不会扫描或误删锁 Key。

```java
public <T> T execute(String lockKey, Supplier<T> body) {
    if (GLOBAL_MAPPING_LOCK.equals(lockKey)) {
        // 全局重建任务允许适度排队，覆盖全表扫表与原子替换耗时
        return lockClient.execute(lockKey, Duration.ofSeconds(15), Duration.ofSeconds(30), body);
    }
    // 单 Key 保持快速失败，抢锁失败由 afterCommit 捕获后降级入 ZSET 重试
    return lockClient.execute(lockKey, Duration.ofSeconds(2), Duration.ofSeconds(15), body);
}
```

### 3.3 `putIfNewer` 乐观版本、精确 JSON 比对与智能续期

即便有短锁保护，网络抖动导致锁租约过期后，仍可能出现旧写入晚到。因此每个 data key 都包裹统一信封 `{"version": <epochMillis>, "payload": {...}}`，写入前执行四重判定：

1. **原文快路径**：序列化一次 `next`，若字符串与当前 `current` 完全相等，跳过反序列化与写入。
2. **版本单调守卫**：若 `version < existing.version`，直接丢弃旧快照；**允许相等版本覆盖**（用于应对同一毫秒内两次更新或关联表变化但主表 `updateTime` 未变的场景）。
3. **无浮点误差的结构比较**：当 `version == existing.version` 时，启用 `USE_BIG_DECIMAL_FOR_FLOATS` 解析 JSON 树再做 `equals`，防止 `10.00` 与 `10.0001` 等精细数值被 double 转换吞掉；同时兼容旧数据损坏时的修复写入。
4. **TTL 阈值续期与竞态兜底**：对于带 TTL 的缓存（如 6 小时），仅在剩余有效期小于阈值（如 2 小时）时才执行 `EXPIRE`，避免每 5 分钟对账白刷过期时间；显式处理 Redis `TTL` 返回值：`-1`（缺失 TTL）补齐过期，`-2`（`GET` 后自然过期）立即重建写入。

```java
public boolean putIfNewer(String key, Object payload, long version, Duration ttl) {
    String current = stringRedisTemplate.opsForValue().get(key);
    String next = serialize(key, new CacheEnvelope(version, payload));

    if (!next.equals(current)) {
        Optional<CacheEnvelope> existing = parseEnvelope(key, current);
        if (existing.isPresent() && version < existing.get().getVersion()) {
            return false;
        }
        if (existing.isEmpty() || version != existing.get().getVersion() || !sameJson(current, next)) {
            writeJson(key, next, ttl);
            return true;
        }
    }
    if (ttl == null) {
        return false;
    }
    Long remaining = stringRedisTemplate.getExpire(key, TimeUnit.SECONDS);
    if (remaining == null) {
        throw new IllegalStateException("读取缓存 TTL 失败 key=" + key);
    }
    if (remaining > RENEW_THRESHOLD_SECONDS) {
        return false;
    }
    if (remaining != -2 && Boolean.TRUE.equals(stringRedisTemplate.expire(key, ttl))) {
        return false;
    }
    // GET 与 EXPIRE 之间恰好自然过期，直接用最新快照恢复
    writeJson(key, next, ttl);
    return true;
}

private static boolean sameJson(String current, String next) {
    try {
        var reader = CacheJsonFactory.plain().reader()
                .with(DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS);
        return reader.readTree(current).equals(reader.readTree(next));
    } catch (JsonProcessingException ex) {
        return false; // 旧数据不可读时走修复覆盖
    }
}
```

### 3.4 双 `ObjectMapper` 序列化隔离与无感迁移

为了在不破坏历史代码（依赖 `RedisTemplate<String, Object>` 回读 `instanceof`）的前提下消除运行时缓存的类名耦合，统一维护两套隔离的 `ObjectMapper`：

| 序列化器 | 配置特征 | 适用客户端与场景 | 样例输出 |
| :--- | :--- | :--- | :--- |
| `plain()` | **无 `DefaultTyping`**、`JavaTimeModule`、禁用时间戳与未知字段报错 | `StringRedisTemplate`、运行时读缓存、组合 `ZSET` | `{"version":1767091200000,"payload":{"id":101,"codes":["A1"]}}` |
| `typedMapper()` | 启用 `DefaultTyping.NON_FINAL`、`Visibility.ANY`、禁用未知字段报错 | 存量 `RedisTemplate<String,Object>`（依赖 `instanceof` 回读） | `["com.example.Obj", {"id":101}]` |

迁移期间，读侧通过 `unwrapDefaultTyping()` 逐层剥离历史 `[className, actualValue]` 数组包装再 `convertValue` 为目标 DTO，实现零停机渐进切换。两套 mapper 均关闭 `FAIL_ON_UNKNOWN_PROPERTIES`，保证滚动发布新旧版本共存、或缓存 DTO 新增派生 getter 时不至于整条缓存反序列化失败。

### 3.5 Redis Cluster 多 Hash 原子发布与代际清单

在覆盖整张映射关系 Hash 时，**禁止使用“先 DEL 后 PUTALL”**（读方会命中空窗期），也**不推荐“临时 Key + RENAME”**（固定临时 Key 名在并发交错时会被误删、异常时留下无 TTL 孤儿 Key，且 `RENAME` 会把临时 Key 的 TTL 误带到语义为永久的目标 Key 上）。

单份 Hash 的安全替换方式是在单 Key `MULTI/EXEC` 事务内连续执行 `DEL + HSET + PERSIST`：

```java
public void atomicReplaceHash(String key, Map<String, String> fields) {
    if (fields == null || fields.isEmpty()) {
        stringRedisTemplate.delete(key);
        return;
    }
    stringRedisTemplate.execute(new SessionCallback<Void>() {
        @SuppressWarnings({"unchecked", "rawtypes"})
        @Override
        public Void execute(RedisOperations ops) {
            ops.multi();
            ops.delete(key);
            ops.opsForHash().putAll(key, fields);
            ops.persist(key); // 显式兜底清除任何残留 TTL
            ops.exec();
            return null;
        }
    });
}
```

当存在**三份相互关联的映射 Hash**（例如反向索引 Hash、一级→二级子集 Hash、二级→成员集合 Hash）时，Redis Cluster 不允许跨 Slot 执行同一个 `MULTI/EXEC`。解决方案是引入**代际字段 `#generation` + 独立 Manifest 清单**：

1. 全量发布时，先为三份非空 Hash 各自写入同一个 `#generation = <version>` 字段并分别做单 Key `MULTI/EXEC` 替换。
2. **最后**写入清单 Key `MANIFEST = {version, presentFlags}`。
3. 读侧校验三态基线：`MISSING`（清单缺失或损坏）/ `GENERATION_MISMATCH`（任一 Hash 代际与清单不符，视作发布中未就绪，禁止当作空集合放行！）/ `LEGITIMATE_EMPTY`（清单合法且三表全空）/ `READY`。
4. **增量局部修补（Patch）**：先核对基线确为 `READY`，再对每份 Hash 在单 Key `MULTI/EXEC` 中执行差集 `HDEL + HSET` 并把 `#generation` 推进至新版本，最后更新清单；若某次删除导致 Hash 内仅剩 `#generation` 一个字段（`size <= 1`），立即删除整个 Key 并将清单对应 `present` 置为 `false`。
5. **跨槽通知待办标记**：数据 Key 与变更版本号 Key 可能落在不同 Slot。在真实写入或删除前先置位 `<dataKey>:pending = 1`，仅当下游通知版本号递增成功后才清除该标记，即使进程在两步之间崩溃，下次刷新也能自动识别并补发通知。

### 3.6 延迟重试队列与全量 `SCAN` 对账

```java
// ZSET member = "TYPE|id|retryCount", score = 下次可执行毫秒时间戳
public List<RetryItem> dueItems(int limit) {
    Set<ZSetOperations.TypedTuple<Object>> tuples = redisTemplate.opsForZSet()
            .rangeByScoreWithScores(RETRY_ZSET, 0, System.currentTimeMillis(), 0, limit);
    if (tuples == null || tuples.isEmpty()) {
        return List.of();
    }
    List<RetryItem> items = new ArrayList<>();
    for (ZSetOperations.TypedTuple<Object> tuple : tuples) {
        Object value = tuple.getValue();
        // 先 ZREM 再解码/执行：既防多节点重复消费，也避免脏格式 member 永远卡在队头
        redisTemplate.opsForZSet().remove(RETRY_ZSET, value);
        RetryItem parsed = decode(value);
        if (parsed != null) {
            items.add(parsed);
        }
    }
    return items;
}
```

- **重试上限防毒消息**：`retryCount >= 5`（间隔约 30 秒）即停止入队，避免单个异常 ID 持续打满重试队列；最终状态交给 5 分钟全量对账兜底拉齐。
- **集群安全扫描清理孤儿 Key**：全量对账先按应存在 ID 列表逐个 `refreshXxx`，再通过 Redisson `getKeysByPattern(dataPrefix + "*", 256)` 迭代所有 Cluster 分片（**严禁使用阻塞单线程的 `KEYS *`**），解析 ID 后删除不在 `keep` 集合内的残留 Key。
- **禁止对全量集合做单条扣减**：诸如“所有生效组合集合”这类多对多派生 `ZSET`，某个组合可能同时被多条记录引用，删除单条记录时切勿直接 `ZREM`，而是重算新全量集合做差集推送新增通知后整体替换。

## 4. 方案权衡与线上避坑

### 4.1 关键设计权衡

| 决策维度 | 备选方案 | 本文采纳方案 | 权衡理由 |
| :--- | :--- | :--- | :--- |
| **写穿 vs 仅删 Key** | 提交后仅 `DEL`，由读方回源预热 | `afterCommit` 写穿 + 读 miss 不回源 | 隔离 DB 压力，避免重启/批量发布瞬间回源打垮主库 |
| **重试队列载体** | 本地数据库 Outbox 表 | Redis `ZSET` + 5 分钟全量对账 | 缓存刷新不是强可靠跨系统投递，避免引入重型 Outbox 表与清表成本 |
| **同步失败策略** | 抛异常回滚本地 DB 事务 | 吞掉并降级入重试队列 | 保护主写路径可用性，不让 Redis 抖动否决正常审批/配置操作 |
| **聚合组与明细存储** | 把所有明细内嵌进组 Key JSON | 分 Key 独立存储，读侧拼接 | 明细可能被多组复用且体量大，分 Key 减少重复写放大并支持精确刷新 |
| **单 Hash 全量替换** | 临时 Key + `RENAME` | 单 Key `MULTI/EXEC` (`DEL+HSET+PERSIST`) | 避免并发孤儿临时 Key 与 TTL 误迁移，且天然适配 Redis Cluster |
| **跨槽多 Hash 一致性** | 忽略中间态或改用 Lua | `#generation` 代际字段 + 尾写 `MANIFEST` | 零跨槽报错，读侧显式识别发布中间态而非误判为空数据 |

### 4.2 线上常见避坑清单

- **漏配分布式定时任务导致隐性漂移**：代码中提供 `runtimeCacheRetry` 与 `runtimeCacheRebuild` handler 却忘记在调度中心启用时，无 TTL 普通 Key 的漏删会长期滞留 Redis，直到人工介入。上线清单必须核对两项任务均已启停正确并配置告警。
- **空删除污染待办队列**：对本来就不存在的 Key 执行 `delete` 时若也无条件置位 `:pending` 通知标记，会制造大量无意义版本推进。应先 `hasKey` 判定存在后再登记待办并删除。
- **锁 Key 与数据 Key 混用前缀**：如果把锁 Key 放进 `dataPrefix` 下，全量对账 `SCAN` 会把正在持有中的分布式锁当作孤儿 Key 删除，引发严重并发写错乱。
- **遗漏 `retry` 类型区分造成 ID 串台**：按子实体 ID 扇出刷新父分组时（如 `ENDPOINT_BY_ENDPOINT`），重试队列必须使用独立枚举类型标识该 ID 是子实体主键而非父分组主键，防止重试时把子 ID 当作父 ID 刷错 Key。
- **浮点精度欺骗 JSON 对比**：直接用默认 Jackson `readTree` 比较两段 JSON 文本，不同小数精度或大数字会被转成 `double` 误判相等。务必显式启用 `DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS`。
- **增量修补删空 Hash 遗留 `#generation`**：局部修补仅执行 `HDEL` 后，Hash 里可能只剩下元信息字段 `#generation`，若不检查 `size <= 1` 并主动删 Key，会导致清单状态与真实存在状态永久失配。
- **高成本聚合缓存缺失 TTL 续期保护**：每次对账都直接 `SET ... EX` 会无端触发写入与下游通知；通过 `remaining > RENEW_THRESHOLD` 跳过未临期 Key，既减少无效网络 IO 又规避抖动。
- **跨表版本漏取最大值**：主表 `updateTime` 未变但关联关系表发生了增删（如分组映射仅新增了映射行），若版本号只取主表时间就会被 `putIfNewer` 当成同版本或旧版本跳过。版本号应取所有参与构建字段的最大时间（`max(main.updateTime, relation.max(createTime))`）。
