---
title: 告警规则预编译与可靠通知编排：紧凑位图倒排索引、原子槽位动态共享与 Fencing Token Outbox 闭环
category: 技术沉淀
tags: [告警引擎, 位图索引, Outbox, FencingToken, 并发控制, SpringBoot]
date: 2026-12-31
updated: 2026-12-31
summary: 提炼通用监控告警服务实践，拆解多维范围拓扑预编译与零堆分配 long[] 位图倒排索引、分片多值批插与异常独立事务隔离、固定加锁序原子占槽与读时动态共享双模式、单调递增 claim_version Fencing Token 持久化 Outbox、以及带预算并发回执追平与条件 CAS 回写设计。
---

# 告警规则预编译与可靠通知编排：紧凑位图倒排索引、原子槽位动态共享与 Fencing Token Outbox 闭环

在大规模多维度监控与风险告警平台中，真正的工程难点往往不在阈值公式本身，而在“**高速匹配**”与“**不丢、不重、不刷屏、不互相覆盖**”的通知编排闭环。随着规则方案数、分组映射量与监控资源规模增长到数万级，朴素实现通常会依次暴露五类生产故障：

1. **规则判定 CPU/GC 尖峰**：每来一条事件就遍历全量分组关系列表 `mappings`，5 万级关系乘以数十个启用方案，瞬间拖高消费延迟并制造大量临时 `HashSet` 垃圾。
2. **故障风暴压垮数据库**：下游大面积抖动时，单条开启事务写告警主表、日志表与通知任务表会迅速打满连接池；而整批大事务一旦混入 1 条 `dedup_key` 冲突或超长字段，又会导致整批好记录全部回滚。
3. **同维度告警重复刷屏与状态分裂**：同一资源挂载多个指标产品或子任务时，短时间内会产生多条独立告警批次；若直接把告警数据合并又会丢失明细排查粒度，若落库时静态拷贝首条通知状态，异步回执回来后必然出现状态分裂。
4. **Outbox 超时接管引发晚回写覆盖**：消费者 A 领取通知任务后遭遇长 GC 或网络卡顿，超过租约被消费者 B 接管并发送完毕；随后 A 醒来把自己的旧失败结果覆盖回主表，制造“明明送达却显示失败”的幽灵状态。
5. **回执查询拖死管理台与跨渠道互相覆盖**：列表页逐行同步调用远端通知平台拉取异步回执，只要下游抖动就会让整个页面超时；短信与即时消息两个通道并发更新同一行记录时，极易把对方刚回写的成功状态冲回旧值。

本文提炼自生产级告警服务（`alert-service`）的工程架构，系统拆解一套可复用的通用方案：**预编译位图拓扑 + 分片原子批插与逐条隔离 + 原子槽位动态共享 + Fencing Token 持久化 Outbox + 有界预算并发回执追平**。文中所有服务名、表名、通道名与代码均已去业务化与脱敏处理。

## 1. 整体架构与数据流

```mermaid
flowchart TD
    Meta["元数据服务 (只读快照)"] -->|拓扑 revision 递增| Topo["预编译只读拓扑 (CompiledScopeTopology)"]
    Topo --> BitIdx["紧凑位图倒排索引 (long[] 掩码)"]
    BitIdx --> Plan["预编译规则方案 (CompiledAlertRule)"]

    Event["异常事件 / 巡检任务"] --> Match["O(1) 零堆分配匹配"]
    Plan --> Match
    Match --> Batch["分片多值批插 (100 条/片 REQUIRES_NEW)"]

    subgraph Tx ["同事务原子提交 (主表 + 日志 + 占槽 + Outbox)"]
        Batch --> Slot{"共享通知策略"}
        Slot -- "实体 × 半日槽 × 通道" --> ClaimSlot["INSERT IGNORE 按固定序占槽"]
        Slot -- "按日汇总 × 通道" --> DigestSlot["占槽 + 写同批成员绑定表"]
        ClaimSlot --> Outbox["写入分渠道 Outbox (claim_version = 0)"]
        DigestSlot --> Outbox
    end

    Outbox --> Claim["原子领取并递增 Fencing Token (claim_version + 1)"]
    Claim --> Send["单通道发送 (SMS / IM)"]
    Send --> Complete["同事务先 markDone(claim_version) 再更新单渠道主表列"]

    Recovery["XXL-Job + 30s @Scheduled 补偿"] --> Claim
    PageQuery["列表/详情查询"] --> Sync["并发回执追平 (1200ms 全局预算 + 条件 CAS)"]
    Sync --> Join["按槽位 / 成员表读时动态关联 master_record_id"]
```

## 2. 双维度拓扑预编译与零堆分配位图倒排索引

### 2.1 编译态只读快照设计

告警方案的匹配范围通常包含多个维度（例如“节点/接口集合 + 分组模式/显式资源集合 + 多等级阈值规则”）。在快照刷新时，一次性将元数据构建为完全不可变的 `CompiledScopeTopology`：

- 赋予单调递增的 **`revision`** 与单调时钟 `loadedAtNanos`（TTL 用 `System.nanoTime()` 判断，避免 NTP 校时影响）；
- 构建 `nodeById`、`nodeIdsByGroupId`、`groupNamesByNodeId` 等 O(1) 索引，并在 `revision` 变化时触发依赖方案的预编译视图重建；
- 将最重的一/二级分组关系（如 5 万+ 条 `(level2Id, resourceCode)` 映射）编译为 **`CompiledGroupBitIndex`**。

### 2.2 `long[]` 位图掩码与 O(1) 零分配匹配

核心技巧是将所有有效二级分组编号为稠密位槽 `0..M-1`，每个资源维护一个固定字长 `wordCount = (M + 63) >>> 6` 的 `long[]` 位图。即使存在 1024 个二级分组，单个资源的位图也仅占 `16` 个 `long`（128 字节）。

```java
/**
 * 分组拓扑预编译位图倒排索引（不可变，线程安全）。
 */
public final class CompiledGroupBitIndex {

    public static final long[] EMPTY_MASK = new long[0];

    private final Map<Long, List<Long>> level2IdsByLevel1;
    private final Map<Long, Integer> level2SlotById;
    private final Map<Long, Set<String>> resourcesByLevel2;
    private final Map<String, long[]> resourceBitMasks;
    private final int wordCount;

    /**
     * 将方案配置的一/二级混合分组 ID 列表预编译为紧凑位图掩码。
     */
    public long[] compileGroupMask(Collection<Long> groupIds) {
        if (wordCount == 0 || groupIds == null || groupIds.isEmpty()) {
            return EMPTY_MASK;
        }
        long[] mask = null;
        for (Long groupId : groupIds) {
            if (groupId == null) {
                continue;
            }
            // 支持直接选二级分组，也支持选一级分组自动展开全部下属二级分组
            Integer directSlot = level2SlotById.get(groupId);
            if (directSlot != null) {
                if (mask == null) mask = new long[wordCount];
                mask[directSlot >>> 6] |= (1L << (directSlot & 63));
            }
            List<Long> children = level2IdsByLevel1.get(groupId);
            if (children != null) {
                for (Long childId : children) {
                    Integer childSlot = level2SlotById.get(childId);
                    if (childSlot != null) {
                        if (mask == null) mask = new long[wordCount];
                        mask[childSlot >>> 6] |= (1L << (childSlot & 63));
                    }
                }
            }
        }
        return mask == null ? EMPTY_MASK : mask;
    }

    /**
     * O(wordCount) 零堆分配判定资源是否命中方案分组掩码。
     */
    public boolean matchesMask(String resourceCode, long[] groupMask) {
        if (resourceCode == null || groupMask == null || groupMask.length == 0) {
            return false;
        }
        long[] bits = resourceBitMasks.get(resourceCode);
        if (bits == null) {
            return false;
        }
        int len = Math.min(bits.length, groupMask.length);
        for (int i = 0; i < len; i++) {
            if ((bits[i] & groupMask[i]) != 0L) {
                return true;
            }
        }
        return false;
    }
}
```

对于不同范围模式，预编译规则 `CompiledAlertRule` 进一步把统计与判定都压到极低复杂度：

- **`ALL` 模式**：`count = availableResources.size()`，匹配仅需校验资源处于有效全集；
- **`SPECIFIED` / `EXCLUDE` 模式**：预清洗显式集合，`EXCLUDE` 模式计数只需 `availableSize - excludedValidCount`，复杂度 `O(|excluded|)`；
- **`GROUP` 模式**：匹配仅执行数条 CPU 按位与指令，完全消除运行期集合展开与临时对象分配。

> [!TIP]
> 在编译分组 ID 字符串列表时，对单条脏数据（如历史遗留的非数字 ID）采取宽容跳过策略，避免因单条配置脏值中断整套热路径拓扑快照刷新。

## 3. 分片多值批插与异常独立事务隔离

面对故障风暴时，把单条写入改为“批内去重 + 分片查重 + 分片原子多值 `INSERT` + 失败分片降级逐项独立事务隔离”，可以同时兼得 **吞吐量** 与 **坏数据隔离度**：

1. **批内前置去重**：使用 `HashSet<String>` 扫描候选集，同批重复 `dedup_key` 直接标记为 `duplicate`，防止单条多值 `INSERT` 自己撞自己触发唯一键异常。
2. **分片批量查重**：按每片 `100` 条查询数据库中已存在的 `dedup_key` 集合，前置剔除常规重投记录，消除异常驱动控制流（Exception as Control Flow）。
3. **分片独立事务原子批插**：每片 `100` 条（兼顾 SQL 吞吐与 `max_allowed_packet` 安全边界）在 `PROPAGATION_REQUIRES_NEW` 事务内执行主表、自动处理日志、占槽与 Outbox 的多值 `INSERT`。
4. **整片回滚 + 脏主键重置 + 逐条隔离**：一旦某分片出现并发唯一键冲突或单条字段超长异常，整个分片事务彻底回滚（主表零残留），清空本次已回填的脏自增主键 `resetGeneratedIds(...)`，随后在事务外逐条开启新的 `REQUIRES_NEW` 事务写入，精准隔离坏记录，绝不拖垮同批其余 99 条正常告警。

> [!WARNING]
> **切勿在批插事务内部 `try-catch` 吞掉附属表（日志或 Outbox）写入异常**：一旦吞异常，外层事务会继续提交并留下“只有主表记录、永久没有 Outbox 通知”的孤立幽灵告警。异常必须穿透出 `TransactionTemplate` 边界以触发完整回滚。

## 4. 原子槽位占坑与读时动态共享双模式

为解决“明细粒度要保留、通知不能刷屏、状态必须实时一致”的矛盾，设计上将**数据落库粒度**与**通知发送粒度**彻底解耦，并针对两类告警语义抽象出两种原子槽位共享模式：

| 对比维度 | 模式 A：实体 × 固定时间窗 × 通道共享 | 模式 B：按日汇总 × 通道共享 + 成员表 |
| --- | --- | --- |
| 适用场景 | 高频明细告警（如单资源挂载多个数据源产品，各自产生独立批次） | 定时巡检整批汇总告警（每天汇总发送一次，后续可能手动补跑） |
| 唯一槽位键 | `(resource_code, biz_date, half_day_slot, channel_type)` | `(biz_date, channel_type)` |
| 占槽语义 | 首个启用并提交的批次成为 `master_record_id` 发送通知，同窗其余批次静默复用 | 仅首次占槽成功时触发汇总发送，并写入显式成员表绑定本次全部记录 |
| 读时关联边界 | 同一槽位内**全部**记录读时动态关联 `master_record_id` | **仅成员表中登记过（实际纳入当次汇总）**的记录动态关联 `master_record_id` |
| 后续新增记录处理 | 自动复用本半日主发记录最新结果与回执 | 独立落库但不重发，也**不误挂**此前未包含自身的汇总发送状态 |

### 4.1 `INSERT IGNORE` 原子占槽与字典序防死锁

并发多个批次争抢同一槽位唯一键时，直接使用普通 `INSERT` 会抛出唯一键异常并污染外层批插事务。采用 `INSERT IGNORE` 让 InnoDB 唯一索引锁串行化仲裁：返回 `1` 表示抢占成功（成为主发批次并落盘 Outbox），返回 `0` 表示已有主发批次（跳过 Outbox）。

**极易忽视的死锁陷阱**：当单批事务同时为多个资源占槽，且每个资源同时争抢 `SMS` 与 `IM` 两个通道时，若并发事务 A/B 以相反顺序插入，极易触发 InnoDB 唯一索引锁环路死锁。解决方案是在事务内执行**双重确定性排序**：

1. 批插跨资源时，先按 **`slotKey`（`resourceCode|bizDate|halfDaySlot`）字典序** 排序；
2. 同一记录内争抢多个通道时，固定按 **`channelType` 字典序（`IM` → `SMS`）** 排序执行 `tryClaimSlot`。

### 4.2 抑制记录的状态修正与读时批量关联

未抢到槽位的记录因为不会写入 Outbox，若保留默认的 `sync_done = 0`，后续按页异步回执追平器会误以为它是“刚入库待发送任务”。因此需要在占槽返回 `0` 的**同一事务内**将本记录对应通道的 `*_sync_done` 修正为 `1`，而在列表、详情、失败详情弹窗查询时，按去重后的槽位集合（命中联合唯一索引最左前缀）或成员表 ID 集合**一次批量查询**主发记录，彻底消除 N+1 查询，并保证异步回执追平后同组所有记录实时同步转态。

## 5. Fencing Token 持久化 Outbox 状态机

普通持久化 Outbox 常因“租约超时后前任醒来晚回写”破坏最终一致性。在 Outbox 表引入**单调递增、永不复用的所有权令牌 `claim_version`（Fencing Token）**，可从数据库原子条件上彻底封堵脑裂覆写。

### 5.1 状态与令牌演进

```mermaid
stateDiagram-v2
    [*] --> PENDING: 同事务写入 (status=0, attempt=0, claim_version=0)
    PENDING --> CLAIMED: claimImmediate / claimForDispatch (attempt+1, claim_version+1)
    CLAIMED --> CLAIMED: 租约超时被后任接管 (attempt+1, claim_version+1)
    CLAIMED --> DONE: markDone(id, expectedClaimVersion) 同事务回写主表单通道
    CLAIMED --> PENDING: markRetry(id, expectedClaimVersion, nextRetryAt)
    CLAIMED --> DEAD: 超龄或耗尽重试 markDead(id, expectedStatus, expectedAttempt, expectedClaimVersion)
    DEAD --> PENDING: 运维人工重放 requeue (attempt=0, claim_version+1)
```

核心 SQL 契约设计（每一条状态推进都强绑定 `expectedClaimVersion`）：

```sql
-- 1) 原子领取（即时发送或补偿扫描超时接管）
UPDATE alert_notice_outbox
SET task_status = 1,
    claimed_at = #{now},
    attempt_count = attempt_count + 1,
    claim_version = claim_version + 1,
    updated_at = #{now}
WHERE id = #{id}
  AND attempt_count = #{expectedAttempt}
  AND claim_version = #{expectedClaimVersion}
  AND attempt_count < #{maxAttempts}
  AND (
      (task_status = 0 AND next_retry_at <= #{now})
      OR (task_status = 1 AND claimed_at IS NOT NULL AND claimed_at <= #{staleClaimBefore})
  );

-- 2) 完结任务：须与主表对应通道更新同事务，且先验证影响行数 == 1
UPDATE alert_notice_outbox
SET task_status = 2,
    last_error = NULL,
    updated_at = #{now}
WHERE id = #{id}
  AND task_status = 1
  AND claim_version = #{expectedClaimVersion};

-- 3) 人工重放死信：重置重试预算的同时，必须继续递增 claim_version！
UPDATE alert_notice_outbox
SET task_status = 0,
    attempt_count = 0,
    claim_version = claim_version + 1,
    claimed_at = NULL,
    next_retry_at = #{now},
    created_at = #{now},
    last_error = NULL,
    updated_at = #{now}
WHERE id = #{id}
  AND task_status = 3;
```

**为什么必须“先 `markDone`、后更新主表”且校验 `expectedClaimVersion > 0`？**

```java
@Transactional(rollbackFor = Exception.class)
public boolean completeOutboxAndUpdateChannelNotice(
        Long outboxId, long expectedClaimVersion, String channelType, AlertRecord record, LocalDateTime now) {
    if (outboxId == null || expectedClaimVersion <= 0L || record == null || record.getId() == null) {
        // 防呆：缺少有效不可复用领取令牌时直接拒绝，严禁回查当前行借用新领取者令牌
        return false;
    }
    if (outboxMapper.markDone(outboxId, expectedClaimVersion, now) != 1) {
        // 令牌已失效（已被后任接管、人工重放或已终态），严禁触碰主表！
        return false;
    }
    int updated = switch (channelType) {
        case CHANNEL_SMS -> recordMapper.updateSmsNoticeState(record, now);
        case CHANNEL_IM -> recordMapper.updateImNoticeState(record, now);
        default -> throw new IllegalArgumentException("未知通道: " + channelType);
    };
    if (updated <= 0) {
        throw new IllegalStateException("回写单通道通知状态未命中记录, recordId=" + record.getId());
    }
    return true;
}
```

如果把顺序写反（先改主表再 `markDone`），即使并发后任已经接管并更新了结果，前任在 `markDone` 回滚之前也可能短暂暴露或触发行锁交错；而先抢占 `markDone` 行锁且校验唯一令牌，前任失权后会立刻安全退出，对主表零副作用。

在调度层，采用 **分布式定时任务（XXL-Job）+ 进程内 `@Scheduled(fixedDelay = 30_000L)` 双轨补偿**，即使外部调度中心短暂失联，服务仍可依靠数据库原子领取保证 30 秒级自动恢复；对超过最大重试次数或超过补偿时间窗（如 60 分钟）的死信任务，则由 `markDead` 原子收口并同步冻结主表对应通道为失败终态，避免页面永久卡在“待发送”。

## 6. 有界预算并发回执追平与跨实例意图日志

### 6.1 按页并发回执追平的四个防线

对于包含“已受理、等待运营商二次异步回执”的通知渠道，后台往往在列表/详情查询时按需拉取最新回执并追平本地表。实践中必须叠加四道防线：

1. **有界并发 + 全局等待预算**：仅对当前页 `sync_done == 0` 的待终态记录提交有界线程池并发查询，主线程 `CompletableFuture.allOf(...).get(1200, MILLISECONDS)`。超时直接先返回已刷新快照，剩余任务继续在后台完成回写，杜绝下游抖动拖死管理后台。
2. **冷启动守卫**：若记录刚同事务落库待异步发送（未超 7 天窗口，且 `result == null`、`eventId` 为空、`pendingReceivers` 为空），**严禁被回执追平误判为“无待同步对象”提前置 `sync_done = 1`**。
3. **预存快照 + 按通道独立条件 CAS**：在修改内存对象状态之前记录 `eventIdBefore` 与 `receiversBefore`，仅对发生变化的通道调用 `updateChannelReceiptIfPending(..., expectedEventId, expectedReceivers)`，既避免晚到旧回执回退新终态，又绝不触碰另一通道列。
4. **超 7 天窗口非对称收口**：超过最大追平窗口直接置 `sync_done = 1`。对于“未确认受理”的即时消息渠道，补记“超过 7 天未获取到终态结果”；对于可能已包含“运营商已受理待二次回调”的短信渠道，若同批已存在同步冻结失败记录，则**不连坐**把待回执对象批量误标为失败。

### 6.2 限流通知的跨实例意图日志

针对高频限流/配额拒绝引发的告警通知，另设轻量的跨实例意图日志（`alert_notice_intent`）：

- **Fail-Loud 持久化**：写入意图记录失败直接抛异常，绝不静默假装已经入队；
- **细粒度看门狗锁**：分布式锁粒度下沉到 `alert:notice:daily:{planId}:{tenantId}:{endpoint}`（无方案时退化为 `tenant:{tenantId}:{endpoint}`），并使用看门狗自动续租（`leaseTime = -1`），避免同一方案下不同租户互相串额或阻塞；
- **固定业务时区自然日窗口**：拿锁后查询 `[dayStart, dayStart + 1d)` 内的持久化意向，确保多实例扩容后任意实例发出的成功通知立刻对全集群生效，守住每日告警额度。

## 7. 方案权衡与线上避坑清单

### 7.1 关键设计权衡

| 决策点 | 本文方案 | 常见备选方案 | 权衡结论 |
| --- | --- | --- | --- |
| 分组范围匹配 | `long[]` 稠密位图倒排索引 | 运行期遍历 `mappings` / 引入 RoaringBitmap | 二级分组数在数百至数千规模时，原生 `long[]` 零依赖、零堆分配、缓存行极其友好；若分组超十万且高度稀疏再切换 RoaringBitmap。 |
| 告警降噪方式 | 独立占槽表 + 读时动态关联主发记录 | 落库时静态拷贝首条状态 / 合并告警主表维度 | 保留细粒度排查明细，消除异步回执并发导致的“状态分裂”；代价是查询层增加一次批量关联。 |
| Outbox 防并发 | 数据库单调 `claim_version` Fencing Token | 仅靠分布式锁或 `status = 0 -> 1` CAS | 仅靠 `status` 切换无法识别“超时重领后的前任晚回写”和“人工死信重放后的旧线程”，`claim_version` 从根本上保证令牌不可复用。 |
| 异步回执追平 | 查询时 1200ms 预算并发追平 + 7 天封顶 | 纯后台全量轮询定时任务 | 绝大多数历史无人查看的记录无需耗费远端 API 配额；热点翻页通过预算上限与条件 CAS 兼具实时性与隔离性。 |

### 7.2 线上避坑速查

1. **不要在 `claimForDispatch` 中复用外层批扫描缓存的 `now`**：逐条领取时必须现取当前时间，防止大批扫描耗时数秒后导致 `next_retry_at` 或 `claimed_at` 语义失真。
2. **占槽顺序与批插顺序缺一不可**：仅按通道排序（`IM → SMS`）不够，跨资源分片批插还必须按 `slotKey` 字典序排列，否则两条批处理分别以 `(R1, R2)` 和 `(R2, R1)` 争抢同样两个槽位仍会触发死锁。
3. **死信人工重放必须同时重置 `created_at` 或窗口基准**：若只把 `attempt_count` 归零而保留两天前的 `created_at`，任务会在下一次扫描中被 60 分钟自动补偿窗口规则立刻重新判定为超龄死信！
4. **注意 `claim_version` 为 `null` 或 `0` 时的防呆**：完结与重试接口显式校验 `expectedClaimVersion > 0L`，严禁在缺少令牌时“回查数据库当前行借用最新 `claim_version`”，否则等于自毁 Fencing Token。
5. **共享主发记录若曾因关闭通知而落库为 `sync_done = 1`**：当按日汇总场景由新批次触发启用并借用该旧记录作为 `master_record_id` 时，必须同事务把其对应通道的 `sync_done` 复位为 `0`，否则本次派发与回执追平会被跳过。
6. **并发回执更新严禁使用 MyBatis-Plus 整实体 `updateById`**：更新通知状态与回执时必须使用显式单通道列更新 SQL，否则并发进行中的人工处置字段、备注或另一通道状态都会被静默覆盖。

## 8. 总结

高可靠的告警系统并非堆砌更多中间件，而是把**内存计算**与**数据库原子原语**各自用到极致：

- 在热路径上，用 **不可变拓扑快照 + `long[]` 位图倒排索引** 把数万级关系匹配降到纳秒级零堆分配；
- 在写入侧，用 **分片原子批插 + 异常回滚逐条隔离 + 固定加锁序 `INSERT IGNORE` 占槽** 兼顾吞吐、防死锁与降噪；
- 在投递与查询侧，用 **单调 `claim_version` Fencing Token Outbox + 1200ms 预算并发回执追平 + 单通道条件 CAS** 构筑起端到端不丢、不重、不覆写的最终一致性闭环。
