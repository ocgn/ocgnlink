---
title: Redis ZSET 可靠异步 Worker 队列治理：处理中 Token、Cluster 同槽脏对、溢出熔断与结果修订防回退
category: 技术沉淀
tags: [Redis, Lua, 异步队列, 分布式一致性, MongoDB, SpringBoot]
date: 2026-12-31
updated: 2026-12-31
summary: 提炼高吞吐异步计算 Worker 的全链路可靠性治理设计：破坏性弹出后的处理中 Token 恢复、指数退避重试与防永续 TTL 观测计数、Redis Cluster 同槽脏对队列与全量兜底、原子 UNLINK 溢出熔断、逐池定制线程池反压隔离，以及基于修订号的 MongoDB 原子替换防回退。
---

# Redis ZSET 可靠异步 Worker 队列治理：处理中 Token、Cluster 同槽脏对、溢出熔断与结果修订防回退

在中后台批量计算与异步状态同步场景中，很多团队会选择用 Redis `ZSET` 搭建轻量级异步队列：天然去重、按时间戳排序、无需额外引入重型消息集群运维成本。然而一旦进入多副本容器部署、Redis Cluster 分片和并发重算阶段，这套看似简单的方案往往会连续撞上六个典型故障：

1. **破坏性弹出丢任务**：消费者通过 Lua “读取并删除”弹出任务后，在计算完成前 Pod 发生 OOM 或强杀，任务既不在队列也无任何落盘，静默漏算。
2. **重试风暴与多实例竞态**：失败任务直接塞回主队列头，下游抖动时立刻形成热点死循环；多实例同时扫描重试队列又会重复拉取同一条任务。
3. **Redis Cluster `CROSSSLOT` 报错**：尝试用一个 Lua 脚本同时操作主队列与处理中队列（或脏对队列与处理中队列），跨槽直接失败。
4. **热点键饥饿**：每次重复标记同一个待对账对象时无条件更新 `score`，导致高频变动的对象不断被挤到队尾、长期得不到对账修复。
5. **队列无限积压拖垮节点**：下游故障或消费开关关闭时，队列涨到百万级；人工或定时执行 `DEL` 同步回收大 Key，反而阻塞 Redis 主线程引发雪崩。
6. **并发乱序写回覆盖新结果**：更早发起的慢任务或重试任务晚于新任务完成落库，把已经更新的结果重新覆盖回旧快照。

本文提炼自多副本异步计算服务（抽象为 `task-worker` 与 `item-worker`）的真实工程实践，拆解一套可复用的 **五道可靠性防线 + 线程池反压隔离 + 结果修订防回退** 架构方案。文中所有模块名、Key 前缀、配置路径与代码标识均已完成去业务化与脱敏抽象。

---

## 设计目标与整体架构

围绕“**关键任务至少一次、可丢失辅助信号不拖垮主链路、极端积压可自我保护、落库结果单调不回退**”四个目标，整体架构按数据流向拆分为五道防线：

```mermaid
flowchart TD
    P["上游变更 / 批次触发"] --> MQ["主队列 ZSET (score=入队时间戳)"]
    MQ -->|"原子 popEarliest + 槽位限流"| C["多副本 Worker 消费者"]
    C -->|"1. 标记处理中 Token"| PQ["处理中队列 ZSET (member=instance:seq:raw)"]
    C -->|"2. 提交主计算池 (AbortPolicy)"| CE["计算主池 taskCalcExecutor"]
    CE -->|"批内拆分 (CallerRunsPolicy)"| FO["计算从池 taskFanOutExecutor"]
    FO -->|"分片写入 (AbortPolicy 本地回退)"| PE["持久化池 persistExecutor"]
    PE -->|"resultRevision 原子守卫"| DB[("MongoDB 批量替换")]
    CE -->|"可重试失败"| RQ["延迟重试队列 ZSET (score=到期时间戳)"]
    RQ -->|"Lua 原子 popDue"| C
    RJ["独立补偿任务 ProcessingQueueRequeueJob"] -->|"Lua popExpired 带原 score"| PQ
    RJ -->|"addAllIfAbsent 幂等回队"| MQ
    OG["独立溢出保护 QueueOverflowGuardJob"] -->|"Lua ZCARD 超限 + UNLINK"| MQ
    OG -.->|"超限抽样"| RQ
    OG -->|"异步冷却告警"| AL["单线程告警池 alertExecutor"]
```

### 不同可靠性等级的队列分级策略

并非所有异步队列都值得付出同等的可靠性成本。在动手加机制之前，先把任务按**丢失代价**明确分级：

| 任务类别 | 典型特征 | 弹出与恢复策略 | 失败兜底 | 取舍依据 |
| --- | --- | --- | --- | --- |
| 关键计算主队列 | 丢失会导致状态长期不一致 | `popEarliest` + `ProcessingQueue` Token + 超时补偿回队 | 指数退避重试队列 + 超过上限丢弃告警 | 允许重复计算，不允许漏算 |
| 延迟重试队列 | 承接瞬时网络/依赖故障 | Lua 原子 `popDue` + 独立速率限制 | 达到 `maxRetry` 计入 `retryExhausted` 并留痕 | 避免与主队列争抢消费配额 |
| 异步对账脏对队列 | 幂等重算即可自愈 | Cluster 同槽 Hash Tag `{queue}` 原子 `dirty -> processing` | 失败/超时回 `dirty` + 周期性全量扫描兜底 | 即使脏对丢失，全量扫描仍可收敛 |
| 单调水位推进信号 | 只表达“某维度需推进到最新” | 直接 `popEarliest`，不挂处理中队列 | 投递失败暂存有界内存 `LinkedHashSet` 补投 | 丢一次最多晚一轮感知，内存自保护优先 |

---

## 关键实现拆解

### 1. 处理中队列（ProcessingQueue）与防误删 Token

直接将原 `member` 写入处理中 `ZSET` 是一个经典竞态陷阱：假设线程 A 弹出任务 `M` 并写入 `processing`，随后因 GC 停顿超时被补偿任务搬回主队列，线程 B 重新弹出 `M` 并覆盖 `processing` 中的 `M`；此时线程 A 恢复并执行完毕，按 `M` 调用 `ZREM`，**直接误删了线程 B 正在执行的记录**。如果线程 B 随后崩溃，任务彻底丢失。

解决方案是为每次认领生成全局唯一 Token：

```text
<instanceId>:<sequence>:<originalMember>
```

- `instanceId`：进程启动时生成的 UUID（不含冒号），既保证多实例唯一，也便于故障排查时定位卡死节点。
- `sequence`：实例内 `AtomicLong` 自增序号，保证同实例同毫秒不冲突。
- `originalMember`：位于第 2 个冒号之后的**全部子串**，即使原始业务编码本身包含冒号也能无损还原。

```java
// 抽象示例：单 Key Lua 原子操作，天然兼容 Redis Cluster
public class ProcessingQueue {

    private static final String TOKEN_SEPARATOR = ":";

    // 批量写入处理中记录（同批共享入队时间戳 score）
    private static final DefaultRedisScript<Long> MARK_ALL_SCRIPT = new DefaultRedisScript<>("""
            if #ARGV < 2 then
                return 0
            end
            local score = ARGV[1]
            for i = 2, #ARGV do
                redis.call('ZADD', KEYS[1], score, ARGV[i])
            end
            return #ARGV - 1
            """, Long.class);

    // 原子取出并删除超时记录，返回 [token1, score1, token2, score2, ...]
    private static final DefaultRedisScript<List> POP_EXPIRED_SCRIPT = new DefaultRedisScript<>("""
            local expired = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1],
                                       'WITHSCORES', 'LIMIT', 0, tonumber(ARGV[2]))
            if #expired > 0 then
                local tokens = {}
                for i = 1, #expired, 2 do
                    table.insert(tokens, expired[i])
                end
                redis.call('ZREM', KEYS[1], unpack(tokens))
            end
            return expired
            """, List.class);

    private final StringRedisTemplate redisTemplate;
    private final String instanceId = UUID.randomUUID().toString();
    private final AtomicLong sequence = new AtomicLong();

    /** 从第 2 个冒号后完整截取，兼容原 member 含冒号场景 */
    public static String originalOf(String token) {
        if (token == null) {
            return null;
        }
        int first = token.indexOf(TOKEN_SEPARATOR);
        int second = first < 0 ? -1 : token.indexOf(TOKEN_SEPARATOR, first + 1);
        return second < 0 ? null : token.substring(second + 1);
    }
}
```

#### 独立补偿任务与“带原 score 回写”兜底

补偿任务 `ProcessingQueueRequeueJob` 必须遵循三条设计纪律：

1. **独立于消费熔断开关**：当消费总开关关闭进行人工熔断时，消费者停跑，但崩溃前遗留的处理中记录仍须由补偿任务搬回主队列；开关关闭 `processing-queue.enabled` 时，仍执行只读 `countExpired` 上报指标，防止开关掩盖真实故障。
2. **携带原 `score` 返回**：`POP_EXPIRED_SCRIPT` 使用 `WITHSCORES` 返回原入队时间；若后续 `addAllIfAbsent` 回写主队列失败，则按**原 `score`** 写回处理中队列，避免“已从处理中删除又未回主队列”导致彻底丢失，也不会因重置为当前时间而推迟下一轮恢复。
3. **跨实例安全**：取出并删除在同一单 Key Lua 中完成，同一 `token` 只会被一个副本取走；回写主队列使用 `addAllIfAbsent` 保持幂等。

> [!NOTE]
> 由于主队列与处理中队列未强制绑定同一 Hash Tag，弹出与 `markAll` 分两步完成。该设计以极短的“微秒级内存窗口”换取 Redis Cluster 下的分片均衡（热点主队列与处理中队列可分散在不同槽位）；若追求绝对零窗口且队列 QPS 可接受单分片上限，可将二者统一到 `{queue}` 同槽并用跨 Key Lua 原子迁移（见下文脏对队列实现）。

---

### 2. 指数退避延迟重试队列与防永续观测计数

#### 2.1 用 ZSET Score 表达重试到期时刻

把延迟时间直接编码进 Redis 数据结构（`score = nowMillis + delayMillis`），彻底解耦进程内 `ScheduledExecutorService` 或 `DelayQueue`——容器重启后已到期的重试任务依然会被立即消费：

```java
// 抽象示例：防止位移溢出并原子弹出到期重试成员
public class TaskRetryQueue {

    /** 倍增指数上限，避免配置异常触发 1L << n 溢出为负数 */
    private static final int MAX_DOUBLING_EXPONENT = 30;

    private static final DefaultRedisScript<List> POP_DUE_SCRIPT = new DefaultRedisScript<>("""
            local members = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
            if #members > 0 then
                redis.call('ZREM', KEYS[1], unpack(members))
            end
            return members
            """, List.class);

    private final long baseDelaySeconds;

    /** 第 attempt 次（从 1 起）等待时长：base * 2^(attempt - 1) */
    public Duration delayFor(int attempt) {
        int exponent = Math.min(Math.max(attempt, 1) - 1, MAX_DOUBLING_EXPONENT);
        return Duration.ofSeconds(baseDelaySeconds * (1L << exponent));
    }
}
```

#### 2.2 跨实例重试观测计数的两个隐蔽坑

多副本环境下，重试量、确定性失败量、耗尽丢弃量不能记在 JVM 本地，否则每个 Pod 只能看到局部视角。改用 Redis 计数时有两个真实踩坑点：

- **坑点一：Redisson 默认编解码器与 `getScript().eval()` 冲突**。若客户端未显式指定脚本编解码器，直接用 `ReturnType.VALUE` 可能触发 Kryo 反序列化异常，用 `ReturnType.INTEGER` 在脚本返回 `nil` 时也会抛命令异常。改用原生的 `RAtomicLong.incrementAndGet()` 可完全规避。
- **坑点二：每次计数都 `expire` 会把告警key永远续活**。若故障已恢复，仅因零星抖动不断刷新 TTL，监控端将无法判断“持续失败是否已停止”。正确做法是**仅在自增返回值等于 `1`（新周期首次写入）时设置 TTL**：

```java
// 仅在周期首次写入时设置 TTL，避免故障恢复后仍无限续期；观测失败绝不反噬主流程
public void count(String metric) {
    if (metric == null) {
        return;
    }
    try {
        RAtomicLong counter = redissonClient.getAtomicLong(KEY_PREFIX + metric);
        long value = counter.incrementAndGet();
        if (value == 1L) {
            counter.expire(Duration.ofDays(7));
        }
    } catch (RuntimeException ex) {
        log.warn("retry counter failed, metric={}", metric, ex);
    }
}
```

---

### 3. Redis Cluster 同槽脏对队列与惰性迁移

当上游写入批次失败、需要异步对账聚合统计时，若周期性扫描 MongoDB 全量 `updatedAt` 分片，查询开销会随数据规模线性增长。引入 **脏对（Dirty Pair）队列** 可把扫描范围收敛为“仅处理真正失败或待重算的 `(partitionKey, itemId)`”：

```text
app:worker:stat:{queue}:dirty
app:worker:stat:{queue}:processing
```

四个关键工程细节：

1. **Hash Tag `{queue}` 强制同槽**：让 `dirty` 与 `processing` 始终落在 Redis Cluster 同一 Hash Slot，`POP_SCRIPT`（`dirty -> processing`）、`REQUEUE_SCRIPT`（`processing -> dirty`）与 `RECOVER_STALE_SCRIPT`（超时 `processing -> dirty`）全部可以在单次 Lua 内原子完成，彻底消灭“弹出后未标记”的崩溃窗口。
2. **`ZADD NX` 语义防热点饥饿**：高频变更的对象反复入队时，如果直接 `ZADD` 覆盖 `score`，它会不断被刷新到队尾，永远轮不到处理。Lua 内先判 `ZSCORE` 不存在再写入：

```lua
-- 批量标记脏对：仅在成员不存在时写入首次入队时间，防止热键被反复挤到队尾
local now = ARGV[1]
local added = 0
for i = 2, #ARGV do
  if not redis.call('ZSCORE', KEYS[1], ARGV[i]) then
    redis.call('ZADD', KEYS[1], now, ARGV[i])
    added = added + 1
  end
end
return added
```

3. **先认领移出 `dirty` 再处理**：认领时原子移动到 `processing`；处理期间如果同一对象再次产生变更，会作为新成员重新进入 `dirty`，**不会被本次成功的 `ack` 误删**（因为 `ack` 只删 `processing`）。
4. **旧无 Tag Key 惰性迁移 + TTL 防常驻 + 全量兜底**：
   - 历史版本升级增加 `{queue}` 后，通过 `AtomicBoolean` 保证进程首次访问时仅尝试一次读取旧 Key 并写入新 Key 后删除；迁移异常只记日志不阻塞主链路。
   - 每次写入刷新较长 TTL（如 7 天），避免对账 Job 长期关闭导致 Redis 内存泄漏；过期或极端丢失由**独立的低频全量扫描锁**（`FULL_SCAN_LOCK_KEY`）兜底——即使脏对处理开启了多实例并行模式，全量兜底依然只允许单个实例抢锁执行。

---

### 4. 原子溢出熔断保护（`UNLINK` 降级）

队列保护任务 `QueueOverflowGuardJob` 的定位是**极端故障下的自我断臂**：宁可丢弃失控积压的通知，也不能让 Redis OOM 拖垮整个集群。核心实现是一个单 Key 原子 Lua 脚本：

```java
// 原子判断「严格大于」阈值 -> 抽样最新成员 -> UNLINK 异步回收（低版本退回 DEL）
private static final DefaultRedisScript<List> CLEAR_OVERFLOW_SCRIPT = new DefaultRedisScript<>("""
        local len = redis.call('ZCARD', KEYS[1])
        local threshold = tonumber(ARGV[1])
        if not threshold then
            return redis.error_reply('invalid threshold: ' .. ARGV[1])
        end
        if len <= threshold then
            return {'0'}
        end
        local sampleSize = tonumber(ARGV[2])
        if not sampleSize or sampleSize <= 0 then
            sampleSize = 1
        end
        local samples = redis.call('ZREVRANGE', KEYS[1], 0, sampleSize - 1)
        -- UNLINK 将大 ZSET 的内存释放交给 Redis 后台线程，防止阻塞主线程
        local unlinked = pcall(redis.call, 'UNLINK', KEYS[1])
        if not unlinked then
            redis.call('DEL', KEYS[1])
        end
        table.insert(samples, tostring(len))
        return samples
        """, List.class);
```

这套设计中有四个易被忽略却非常关键的细节：

- **判断与清空必须原子**：如果先在 Java 侧调 `ZCARD` 再调 `UNLINK`，多副本同时越线时会重复清空、重复告警。放进 Lua 后，只有一个节点返回真实清空条数，其余节点读到 `{'0'}`。
- **单元素 `{'0'}` 返回值约定**：将清空条数固定放在返回数组**最后一位**、前面放抽样成员；未触发时返回 `{'0'}`，避免 `RedisTemplate` 对空数组或裸整数产生反序列化歧义。
- **独立于消费开关**：保护任务绝不读取消费熔断开关——消费被人为停掉期间，恰恰是队列最容易爆满的时期。
- **告警异步 + Fail-Open 冷却**：通过 `SET NX EX` 实现跨实例冷却期（如按 `<ALERT_COOLDOWN_SECONDS>` 去重）；若冷却判断本身因 Redis 抖动失败，选择**照常发送告警**（Fail-Open，宁可重复提示也不漏报溢出）。真正的 HTTP 告警发送投递到独立的单线程 `alertExecutor`，抽样文本按长度截断（如 300 字符），且发送失败不影响清空结果。

---

### 5. 单调水位投递的轻量化与有界内存补偿

某些派生任务只需要“通知下游某个维度已推进到新水位”，其**业务幂等键不含时间戳**。此类任务跑在计算线程的临界区时必须足够轻——只做内存聚合去重 + 一次 Redis `addAllIfAbsent`，绝不在临界区查库或远程调用。

但一旦 Redis 瞬间抖动导致投递失败，若仅打日志返回，而库里的 `updatedAt` 已经推进，下一轮哈希对比会判定“无变化”，导致这条水位变更永久丢失。解法是**有界内存补偿队列**：

- 使用 `LinkedHashSet` 扣留投递失败的去重成员，由消费者周期调用 `flushCompensation()` 补投。
- 设置硬上限（如 `MAX_COMPENSATE_SIZE = 10_000`）：若 Redis 长时间宕机导致积压超过上限，宁可全量丢弃并输出 `ERROR` 指标报警，优先守住 Worker 进程不 OOM。

---

### 6. 线程池隔离、动态热更新与消费端反压

在基于 `@Scheduled` 驱动消费的 Worker 中，调度线程池通常只有 8~16 个线程。把重计算、IO 落库和外部告警全部放在调度线程或同一个共用池里，会迅速引发互相拖死。工程上应集中声明、**逐池定制拒绝策略**：

| 线程池 | 负载类型 | 默认规模策略 | 拒绝策略 | 为何如此选择 | 优雅停机 |
| --- | --- | --- | --- | --- | --- |
| `taskCalcExecutor`（主池） | CPU 密集（批次级） | `core=max=N+1`，队列 300 | `AbortPolicy` | 绝不让 `CallerRunsPolicy` 拖死 `@Scheduled` 线程；捕获拒绝后整批回队并触发暂停窗口 | 等待任务完成（可配上限） |
| `taskFanOutExecutor`（从池） | CPU 密集（条目级） | `core=max=N+1`，队列 300 | `CallerRunsPolicy` | 与主池一主一从防止自锁死；提交方即持有批次的计算线程，本地算完避免整批失败 | 等待任务完成 |
| `persistExecutor` | IO 密集（分片落库） | `core=2N, max=4N`，队列 100 | `AbortPolicy` | 调用方捕获拒绝后在当前线程**显式同步执行**，避免 `CallerRunsPolicy` 在关闭时静默丢任务 | 等待任务完成 |
| `alertExecutor` | 外部 HTTP 告警 | `core=max=1`，队列 16 | `AbortPolicy` | 队列清空已完成，少一条告警不影响降级，池满直接丢弃留痕 | **不等待**（快速下线） |

同时在消费端实现两层轻量级自愈反压：

1. **直接读取实时池状态进入暂停窗口**：当 `activeCount >= maxPoolSize` 且队列剩余容量为 0 时，更新共享 `AtomicLong pauseUntilMillis`（主队列与重试队列共用同一个计算池，因此共用暂停窗口），窗口内直接跳过不弹 Redis，无需再额外维护一套与 `maxPoolSize` 同步的第二份阈值配置。
2. **弹出量受可用槽位约束**：`batchSize = Math.min(popLimit, Math.max(1, availableSubmitSlots()))`，执行器吃得下多少才弹多少，避免频繁“弹出即拒绝回队”空转。
3. **动态配置必须注入 `@RefreshScope` 代理**：热开关、暂停时长、弹出上限和最大重试次数需经由 `<CONFIG_CENTER_ADDR>` 动态刷新代理读取，而非静态 `@ConfigurationProperties` Bean。

#### 统一线程池热更新后置处理器的两个隐藏 Bug 警示

通过 `ThreadPoolRegistry` + `EnvironmentChangeEvent` 扫描 `<prefix>.thread.<beanName>.<param>` 热更新 `corePoolSize` / `maxPoolSize` 时，要特别注意两个常见陷阱：

- **同时扩缩容时的参数应用顺序问题**：若将 `core/max` 从 `(8, 16)` 同时扩到 `(32, 64)`，直接遍历 `HashMap` 可能先执行 `setCorePoolSize(32)`，触发 `32 > currentMax(16)` 校验而被静默忽略！缩容 `(32, 64) -> (8, 16)` 同理（先调小 `max` 会撞上 `16 < currentCore(32)`）。**正确顺序是：扩容先调 `max` 再调 `core`，缩容先调 `core` 再调 `max`。**
- **日志旧值覆盖**：先调用 `executor.setCorePoolSize(value)` 再打印 `executor.getCorePoolSize()`，会导致日志永远显示 `updated: 32 -> 32`。务必在赋值前先用局部变量保存 `oldValue`。

---

### 7. 结果修订守卫与 MongoDB 原子整文档替换

前文为了追求吞吐和容错，引入了超时回队、失败重试和多实例并行，它们共同带来一个必然副作用：**“至少一次”投递 + 乱序执行**。如果不加写入守卫，更早开始的慢任务完成落库时就会把新结果静默覆盖成旧数据。

解决方案是**单调结果修订号（`resultRevision`）+ 条件写入同命令原子完成**：

```mermaid
sequenceDiagram
    participant W1 as 慢任务 (rev=101)
    participant W2 as 新任务 (rev=102)
    participant DB as MongoDB 文档

    Note over W1,W2: W1 与 W2 均通过 ResultRevisionScope 领取单调递增修订号
    W2->>DB: replaceOne({_id, $or:[no rev, rev<=102]}, doc{rev:102}, upsert=true)
    DB-->>W2: matched/upserted = 1 (写入成功)
    W1->>DB: replaceOne({_id, $or:[no rev, rev<=101]}, doc{rev:101}, upsert=true)
    Note over DB: 过滤条件不命中 -> upsert 尝试插入同 _id -> 触发 11000 唯一键冲突
    DB-->>W1: MongoBulkWriteException (code=11000)
    Note over W1: 禁止当作成功，也禁止重领新号覆盖；抛出冲突异常交上层回读/重算
```

核心实现分为三部分：

1. **嵌套可重入的 `ThreadLocal` 作用域（`ResultRevisionScope`）**：外层入口通过 `open(LongSupplier)` 领号并负责在 `finally` 中 `close()`；内部嵌套调用检测到已有修订号时直接复用且返回 `false`（不负责关闭），确保同一次执行链路中的主结果、统计和状态清理共享同一个 `resultRevision`，互不覆盖。
2. **统一的查询条件守卫（`ResultRevisionGuard`）**：
   - 兼容无修订号的历史文档：`$or: [{ resultRevision: { $exists: false } }, { resultRevision: { $lte: incoming } }]`。
   - 相等允许覆盖（`<= incoming`）：支持同一次执行的幂等重试。
   - 摘要未变时若库里修订号落后，仍需通过 `needsStamp` 把 `resultRevision` 抬升到 `incoming`，避免更旧的写入命中“无修订号”分支。
3. **整文档替换与修订号同命令原子写入（`RevisionedReplace`）**：

```java
// 替换体与 resultRevision 写入同一 ReplaceOneModel，杜绝“先替换再补修订”的竞态窗口
List<ReplaceOneModel<Document>> models = new ArrayList<>(byId.size());
for (Map.Entry<String, T> entry : byId.entrySet()) {
    Document body = new Document();
    converter.write(entry.getValue(), body);
    body.put(ResultRevisionGuard.FIELD, revision);

    Bson filter = Filters.and(
            Filters.eq("_id", entry.getKey()),
            Filters.eq("tenantCode", tenantGetter.apply(entry.getValue())),
            Filters.or(
                    Filters.exists(ResultRevisionGuard.FIELD, false),
                    Filters.lte(ResultRevisionGuard.FIELD, revision)));
    models.add(new ReplaceOneModel<>(filter, body, new ReplaceOptions().upsert(true)));
}

var result = mongoTemplate.getCollection(collectionName)
        .bulkWrite(models, new BulkWriteOptions().ordered(false));
// 严格核验回执确认数，未全部 matched/upserted 视为异常
if (!result.wasAcknowledged()
        || result.getMatchedCount() + result.getUpserts().size() != models.size()) {
    throw new IllegalStateException("revisioned replace not fully acknowledged, rev=" + revision);
}
```

当 `BulkWrite` 捕获到 `MongoBulkWriteException` 且错误码全部为 `11000`（DuplicateKey）且无 `WriteConcernError` 时，这恰恰说明**过滤器因库里存在更大 `resultRevision` 未命中，随后 `upsert: true` 撞上了主键索引**。此时绝不能把冲突吞掉视为成功，也不能用旧快照重新领一个更大的修订号覆盖现值，而应升级抛出异常交由上层重新读取最新数据或重算。

---

## 方案权衡与线上避坑清单

### 核心架构选型对比

| 决策维度 | 选用方案 | 备选方案 | 取舍原因 |
| --- | --- | --- | --- |
| 异步队列载体 | Redis ZSET + Lua | Kafka / RocketMQ | 轻量去重与时间序天然匹配“状态合流/批次触发”场景；但需自建处理中、重试、溢出保护三件套 |
| 主队列与处理中配合 | 单 Key 两步操作 + Token | 同槽跨 Key Lua 原子迁移 | 主队列吞吐优先时避免槽位热点；低频高可靠脏对队列则选 `{queue}` 同槽单次原子迁移 |
| 积压熔断手段 | Lua `UNLINK` 整队清空 | 仅限流 / 仅告警 | 内存耗尽会拖垮共享 Redis，主动断臂并告警比全站不可用代价更低；`UNLINK` 避免阻塞主线程 |
| 并发防旧覆盖 | `resultRevision` 条件原子替换 | 全局分布式锁串行化 | 读写分离与批量并发度更高，不把吞吐瓶颈锁在单个远端互斥锁上 |
| 异常观测计数 | `RAtomicLong` + 首次 `expire` | Lua `EVAL` + 每次续期 | 规避客户端默认 Kryo 编解码坑，同时避免故障恢复后 Key 永驻 |

### 线上避坑速查清单

- [ ] **处理中 Token 截取方向**：`originalOf` 必须从前向后找前两个冒号，再截取剩余全部，绝不能用 `split(":")` 取 `[2]`，否则原成员带冒号时会被截断。
- [ ] **`CallerRunsPolicy` 在容器关闭时的陷阱**：当线程池进入 `SHUTDOWN` 状态，JDK 的 `CallerRunsPolicy` 会**静默丢弃任务而不抛异常**。关键落库池应使用 `AbortPolicy`，由调用方 `catch (RejectedExecutionException)` 后显式决定同步执行或回队。
- [ ] **溢出阈值边界语义**：明确文档与 Lua 一致采用“严格大于”（`len <= threshold` 不清空），防止把阈值配成 `0` 或临界值时发生预期外抖动；同时对 `tonumber(ARGV[1])` 做空值报错守卫。
- [ ] **监控指标先于告警**：哪怕关闭了 `processing-queue.enabled` 自动搬迁，也应继续上报 `countExpired` 指标，避免“临时止血开关”变成长期隐瞒故障的黑洞。
- [ ] **Redis 异常时的差异化降级**：对“防止重复外部动作”的锁走 Fail-Closed（放弃执行）；对“队列溢出告警冷却”这类辅助信号走 Fail-Open（继续告警）。
- [ ] **批量 `upsert` 不可只看无异常**：始终校验 `wasAcknowledged()` 与 `matchedCount + upserts.size() == models.size()`，并将 `11000` 冲突明确视为“修订竞争”而非“写入成功”。
- [ ] **脏对 TTL 与全量兜底绑定**：所有依赖周期对账的 Redis 集合都要设 TTL，避免任务长期停摆撑爆 Redis；同时确保“全量兜底扫描”拥有独立于并发脏对处理的单实例锁。
- [ ] **动态线程池同时改 `core/max`**：确保后置处理器根据增减方向排序应用（扩先 `max`，缩先 `core`），并先记录旧值再赋值打印日志。
