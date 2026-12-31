---
title: 无快照副本的分布式成员变更引擎设计：Redis 基线丢失自愈、延迟合并窗口、目标修订账本与有界游标对账
category: 技术沉淀
tags: [Redis, 分布式一致性, 延迟窗口, 对账自愈, 游标分页, SpringBoot]
date: 2026-12-31
updated: 2026-12-31
summary: 提炼多级分组与成员关系传播的通用工程架构，拆解不建 DB 成员快照副本的 Redis 基线丢失自愈协议（缓存可读与校准完成分离、三路候选并集与修订防回退）、固定延迟合并窗口与首尾抵消暴露复测、按 logId 分散的目标修订账本、FIFO 前缀收口，以及跨模块复用的有界单调游标对账与重放机制。
pinned: false
draft: false
---

# 无快照副本的分布式成员变更引擎设计：Redis 基线丢失自愈、延迟合并窗口、目标修订账本与有界游标对账

## 背景与痛点

在多级分组与资源关系管理服务（如 `relation-service`）中，业务配置频繁发生成员增删、子组迁移父组以及成员启停切换。这些变更最终要转化为多个下游计算节点（`target-worker`）的增量重算与缓存失效。如果只依赖站内此前讨论过的“运行时只读缓存双写”（保证查询侧最终读到最新映射）和“异步 Worker 队列”（保证已投递消息不丢失），在**关系变更传播与长期对账**这一层仍会暴露六类极难排查的工程故障：

1. **为了算 Diff 而维护第二份 DB 快照副本，成本翻倍且容易漂移**：如果在关系型数据库中再冗余一份全量成员快照表用于对比变更，写入路径翻倍；而一旦复用 Redis 运行时缓存作为比较基线，又面临 Redis 驱逐、重启或代际失配导致“基线丢失后误把全部现存成员算成新增、或漏撤回已被移出的旧派生结果”。
2. **把“缓存刷新成功”误判为“下游已校准”**：基线丢失后立刻重建 Redis 缓存只能让查询可读；如果不先持久化恢复请求并独立推进三路校准，覆盖后的旧关系永远无法再通过 Diff 发现，下游派生数据永久残留脏值。
3. **短时抖动与高频变更引发刷新风暴**：运维人员或规则任务在数分钟内连续移入、移出同一批成员或调整多个子组，若每次提交都立刻刷全量映射并扇出重算，多轮重建与下游批次会互相踩踏。
4. **窗口内“首尾抵消”掩盖已被暴露的中间态**：成员在窗口内经历了 `加入 -> 移除`（净差集为空），但如果在此期间并发执行了一次全量缓存重建或缓存已发生漂移，直接按 `noOp` 跳过会放任错误中间态长期滞留。
5. **同一成员跨窗口二次变更被历史阶段计数误吞**：下游采用单调阶段哈希（如 `accepted / visible`）追踪成员进度。若本轮变更不记录“本轮期望达到的目标修订号”，二次变更时极易在首次派发阶段被旧值判成“已发送”而跳过，或在核验阶段拿上一轮的可见结论提前误收口。
6. **无界全量对账拖死主库，单个坏组锁死整轮巡检**：对账任务一旦尝试一次性加载全部组或遇到损坏明细/空主键就盲目跳过或从头重来，要么引发长耗时扫表雪崩，要么让漏扫分组永远无法被追平。

本文提炼自生产级关系主数据服务与异步重算协同实践，总结一套**不另建全量 DB 成员快照副本**的分布式成员变更传播与自愈架构，所有模块名、实体名与标记协议均已去业务化抽象为通用工程模型。

---

## 设计目标与总体架构

### 核心设计目标

- **单一基线源，零全量快照冗余**：关系比较基线复用既有 Redis 正向关系缓存；恢复与对账仅在持久化日志中记录阶段、范围、纪元与单调游标，**绝不保存完整成员副本**。
- **职责独占，禁止跨服务直写派生模型**：主数据服务独占关系维护与增量事件规划，下游派生结果（如计算宽表与可见水位）由 `target-worker` 独占计算与落盘，上游仅投递失效指令与增量批次。
- **读/写状态机严格分层**：明确区分“缓存已可读（`CACHE_READY`）”“范围已展开（`EXPANDED`）”“校验中（`VERIFYING`）”“校准完成（`CALIBRATED`）”，并保证“恢复修订不能覆盖更高实时修订”。
- **延迟合并且宁保守不误放行**：通过固定定时合并窗口吸收短时抖动；遇到并发全量重建、拿锁超时或基线未就绪时，保守取消 `noOp` 跳过。
- **有界、可断点续跑、坏项隔离**：全部对账均走单调主键游标 + 时间预算 + 分布式互斥锁；读失败绝不伪装成空集合结束本轮。

### 端到端架构全景

```text
  关系变更写入 / 规则自动计算 / 启停切换
                 │
                 ▼ (与关联变更同事务落 DEFERRED:PENDING / 失败留痕)
┌─────────────────────────────────────────────────────────────────────────┐
│                    group_sync_log（统一轻量状态与游标承载表）              │
│  • 暂存差异行：DEFERRED:PENDING（待窗口合并）                              │
│  • 已派发行：status=0（保留净差集，待 FIFO 前缀核验收口）                   │
│  • 恢复登记行：RECOVERY:SCOPE:... / RECOVERY:GLOBAL:...（无成员副本）      │
│  • 对账游标与快照行：SWEEP:CURSOR / <DOMAIN>:SNAPSHOT（placeholder id=0）  │
└────────────┬──────────────────────┬──────────────────────┬──────────────┘
             │                      │                      │
             ▼                      ▼                      ▼
┌────────────────────────┐ ┌────────────────────┐ ┌───────────────────────┐
│ BaselineRecoveryGuard  │ │ DeferredFlushEngine│ │ MonotonicCursorSweep  │
│ • 先持久化恢复请求      │ │ • 自动组有界预扫    │ │ • Redisson 互斥锁     │
│ • 再重建 Redis 基线     │ │ • 只读 MVCC 快照    │ │ • ID 升序 + 时间预算  │
│ • 子范围挂靠全局恢复    │ │ • 首尾抵消暴露复测  │ │ • 坏项隔离 + 读错阻断 │
│ • 三路候选并集分页校准  │ │ • 单窗口一次刷缓存  │ │ • 重放优先 + 快照先行 │
│ • 修订 CAS 防覆盖新值   │ │ • 目标修订账本固化  │ └───────────────────────┘
└────────────┬───────────┘ └─────────┬──────────┘
             │                       │
             ▼                       ▼
     Redis 运行时映射缓存     Redis 目标修订账本 (按 logId 自然散列)
     (含基线状态与重建时间戳)   (P:/C:/B: 前缀 Hash + 30 天兜底 TTL)
                                     │
                                     ▼ (控速投递 + 缓存失效广播)
                           target-worker（独占派生结果与水位）
```

### 多类任务共用同一日志表的命名空间隔离契约

在无法轻易新增多张任务表的存量库中，复用既有 `group_sync_log` 承载暂存差异、基线恢复、游标与辅助域失败重放时，必须使用**强前缀协议 + 占位主键 `0`** 做硬隔离，防止旧重试器把异构控制行误当成普通分组成员重试：

| 记录类型 | `level1_id / level2_id` | `notified_modules` 标记前缀 | 是否允许普通成员重试 | 关键约束 |
| --- | --- | --- | --- | --- |
| 普通暂存变更 | 真实分组 ID | `DEFERRED:PENDING` | 否（仅窗口合并消费） | 同组按时间顺序合并首尾净差集 |
| 启停状态变更 | 占位 `0` / 真实主体 | `AVAIL:...` | 否（窗口统一合并） | 不改分组映射，仅驱动失效与重算 |
| 全局基线恢复 | `0 / 0`（满足非空约束） | `RECOVERY:GLOBAL:<REASON>:PHASE:...` | 否（跳过成员重试） | 固定写 `REV:NEW`，禁止当成旧修订 |
| 单组范围恢复 | `0 / level2Id` | `RECOVERY:SCOPE:<KIND>:<ID>:...` | 否（跳过成员重试） | 子范围遇全局恢复自动标记 `ATTACHED` |
| 辅助域失败重放 | `0 / 0` | `AUX_GROUP:<groupId>` | 否（由专属对账器消费） | `level2Id=0` 防旧重试把辅助 ID 误作主 ID |
| 辅助域确认快照 | `0 / 0` | `AUX_GROUP:<groupId>:SNAPSHOT` | 否（`status=1`） | 与失败标记分离，避免被重放器扫描 |
| 单调对账游标 | `0 / 0` | `AUX_GROUP:SWEEP:CURSOR:<id>` | 否（`status=1`） | 与失败标记同列时解析器必须显式跳过 |

> [!IMPORTANT]
> 复用一张日志表虽降低 DDL 与运维成本，但要求所有消费者入口统一经过守卫函数 `skipsMemberRetry(notifiedModules)`。任何新增前缀若未登记到跳过列表，都会在升级窗口被旧逻辑误解析为普通分组成员变更。

---

## 关键实现与设计拆解

### 1. 无 DB 快照副本的 Redis 基线丢失自愈协议

#### 1.1 四态基线分类与恢复前置不变量

并不是所有“缓存里没查到成员”都要触发恢复。必须精确区分四类基线状态：

- `READY`：代际匹配且存在正向关系数据，正常计算增量 Diff。
- `LEGITIMATE_EMPTY`：代际匹配且该组确实是合法空集合（例如刚新建或已清空），**不触发恢复**。
- `MISSING`：基线键缺失（驱逐、过期、重启或首次初始化），**必须触发恢复**。
- `GENERATION_MISMATCH`：全局代际版本与当前缓存条目代际不一致（中途重建中断或半写），**必须触发恢复**。

基线异常时的核心铁律是**“先登记恢复任务，再允许发布新基线”**——即使新基线已经写回 Redis 并可读，任务也只能推进到 `CACHE_READY`，**绝不能**因为缓存刷新成功或当前成员无差集就提前结束恢复：

```java
/**
 * 基线恢复请求编解码与防重复登记模型（不包含完整成员快照，claimsMemberSnapshot 恒为 false）。
 */
public final class BaselineRecoveryRequest {

    public enum Kind { LEVEL2, PARENT, GLOBAL, AUX_GROUP }

    public enum Phase {
        OPEN,         // 恢复请求已落库，基线尚未重建
        CACHE_READY,  // 新基线已写入 Redis 且可读，但派生结果仍未校准
        EXPANDED,     // 三路候选已分页展开，等待下游目标修订与水位推进
        VERIFYING,    // 首轮扫完但事件水位未闭合，游标归零追加校验轮次
        CALIBRATED    // 撤回、清理与下游水位全部闭环
    }

    public record Scope(Kind kind, long targetId) {}

    public record Task(Scope scope, long epoch, BaselineState reason, Phase phase,
                       long cursor, long startingRevision,
                       int planned, int completed, int failed,
                       boolean attached, boolean merged, boolean fullScan) {
        public boolean calibrated() { return phase == Phase.CALIBRATED; }
        public boolean claimsMemberSnapshot() { return false; }
    }

    /**
     * 登记恢复请求：
     * 1. 未完成任务查询失败时严禁传空列表（直接 fail-fast 抛异常，避免重复开全量扫描）；
     * 2. 已有未完成全局恢复时，子范围直接 ATTACHED 挂靠，不再另开全量扫描；
     * 3. 同一范围重复故障直接合并沿用旧纪元。
     */
    public static Task open(Scope scope, BaselineState reason, long epoch,
                            long startingRevision, Long globalEpoch, List<Task> openTasks) {
        if (reason != BaselineState.MISSING && reason != BaselineState.GENERATION_MISMATCH) {
            throw new IllegalArgumentException("合法空集合或就绪状态无需恢复");
        }
        Objects.requireNonNull(openTasks, "未完成任务读取失败，禁止当成无任务重开扫描");

        if (globalEpoch != null && scope.kind() != Kind.GLOBAL) {
            return new Task(scope, globalEpoch, reason, Phase.OPEN, 0L, startingRevision,
                    0, 0, 0, true, false, false);
        }
        for (Task existing : openTasks) {
            if (existing != null && !existing.calibrated()
                    && existing.scope().kind() == scope.kind()
                    && existing.scope().targetId() == scope.targetId()) {
                return existing.markMerged();
            }
        }
        return new Task(scope, epoch, reason, Phase.OPEN, 0L, startingRevision,
                0, 0, 0, false, false, scope.kind() == Kind.GLOBAL);
    }
}
```

> [!WARNING]
> **超时告警不等于任务完成**：若恢复任务超过阈值（如 `600s`）仍未进入 `CALIBRATED`，`alertDue()` 只触发运维告警，**严禁**按超时自动关闭恢复行；同时 `unchangedWhenDiffEmpty()` 保证“即使重建后的前后成员对比差集为空，也不能把恢复任务标为完成”。

#### 1.2 三路候选并集、身份门禁与修订防回退校准

只扫描“当前 DB 应有成员”会漏掉**已经被移出但仍残留在下游的旧派生结果**。因此校准分页必须取三路候选的有序并集（**不按业务成员去重**，避免丢掉来源标记）：

1. `CURRENT_SCOPE`：当前配置与关系算出的应有范围；
2. `DERIVED_RESULT`：下游已经写下的派生结果记录；
3. `UNFINISHED_IMPACT`：尚未闭环的历史事件所涉及的影响范围。

在执行分页前与校准中同时施加三道防线：

- **身份异常整页暂停**：若本页中任何候选缺少 `memberId` 或 `memberCode`，或同一 `memberCode` 对应多个不同的 `memberId`（重复编码），整页立即返回 `paused = true` 且**保持游标不动**，绝不“先提交前面几行、跳过坏行继续推进”。
- **未持久化不推进游标**：若本页动作尚未成功落库（`!persisted`）或起始修订未绑定（`startingRevision <= 0`），返回空动作列表且游标原地不动。
- **修订防回退与闭环校验轮次**：每条候选先经 `ResultRevisionGuard.canReplace(storedRevision, recoveryRevision)` 检查；若实时链路已经写入更高修订，输出 `BLOCKED_BY_NEWER_REVISION`，恢复任务绝不把旧数据盖回去。整页扫完（`exhausted`）后的阶段迁移如下：

```java
// 校准一页候选后的动作分类与阶段推进核心逻辑
public static List<Effect> apply(List<Candidate> accepted, long recoveryRevision, Set<Long> currentIds) {
    if (recoveryRevision <= 0) {
        return List.of(); // 修订未绑定时禁止用 0 覆盖有效结果
    }
    List<Effect> effects = new ArrayList<>();
    for (Candidate row : accepted) {
        if (!ResultRevisionGuard.canReplace(row.storedRevision(), recoveryRevision)) {
            effects.add(new Effect(EffectKind.BLOCKED_BY_NEWER_REVISION, row.stableId()));
            continue;
        }
        if (row.configInvalid()) {
            effects.add(new Effect(EffectKind.CLEAN_INVALID_CONFIG, row.stableId()));
            continue;
        }
        boolean stillInScope = row.memberId() != null && currentIds.contains(row.memberId());
        if (row.origin() == Origin.DERIVED_RESULT && (!stillInScope || !row.sourcePresent())) {
            // 不再属于当前范围，或源数据已消失 -> 强制撤回旧派生结果
            effects.add(new Effect(EffectKind.WITHDRAW_DERIVED, row.stableId()));
            continue;
        }
        effects.add(new Effect(EffectKind.REGISTER_TARGET, row.stableId()));
    }
    return List.copyOf(effects);
}

private static Phase phaseAfterExhausted(boolean targetsReached, boolean workerWatermarkDone,
                                         boolean eventWatermarkClosed) {
    if (!eventWatermarkClosed) {
        // 事件水位尚未闭合：进入 VERIFYING 并将游标重置为 0，强制再校验一轮
        return Phase.VERIFYING;
    }
    if (!targetsReached || !workerWatermarkDone) {
        return Phase.EXPANDED;
    }
    return Phase.CALIBRATED;
}
```

### 2. 固定延迟合并窗口与首尾抵消暴露复测

将“实时每次提交都刷缓存与扇出”改为“定时任务触发即合并当前全部 `DEFERRED:PENDING` 暂存差异”（周期由调度器统一控制，且与 5 分钟全量重建任务错峰，避免叠加应用内二次等待窗口），单轮窗口按严格顺序执行：

1. **前置互斥与预扫**：先抢分布式锁（如租约 10 分钟、等待 1 秒）防止多实例窗口叠加；依次重试上次未入队的次级目标、以独立游标与时间预算（3 分钟）预扫动态规则组并落 `DEFERRED:PENDING`（单步偶发失败仅记日志，不阻断已暂存手动差异合并）。
2. **单一只读 MVCC 快照读**：把“读取全部未完成日志 + 二级组元数据 + 成员关系 + 启停归属”包进**同一个只读事务快照**，彻底消除“先读日志、中途有新保存提交、后读新成员表”导致的跨快照错位。
3. **只读事务退出后执行合并与规划**：
   - 全窗口仅查一次“上次全量对账时间戳”，以及最多一次“启用下游组合”；
   - 仅预加载**真正发生增删的差集成员**，而非整组 `before ∪ after`；
   - 规划阶段纯读 DB 生成下游工作集；单组业务数据异常（如损坏明细、父组移动链断裂）就地置终态 `status=2` 并记录原因跳过，**绝不阻塞同窗口其他健康组**；而 DB/Redis 等基础设施故障直接抛出保留暂存状态。
4. **单窗口一次刷新与物理删除兜底**：
   - 有成员/结构变化时，仅按实际变动字段执行一次局部 `patch` 映射缓存（若存在物理删除的移除成员拿不到编码执行局部 `HDEL`，或基线非 `READY`/超阈值，安全回退为全量刷新清孤儿）；
   - 仅当一级父组的子组集合发生变动（父组移动、新建或删除子组）时，才重刷直接引用该一级组的规则缓存，并精确返回受影响的下游组集合，避免误清无关本地缓存；
   - 全窗口合并发布一次变更差集事件和一次批量下游本地缓存失效广播。

#### 关键难点：首尾抵消（`noOp`）的并发暴露复测

当某组在窗口内出现 `加入成员 X → 移除成员 X` 或 `父组 A → 父组 B → 父组 A`，净差集为空时，**不能直接跳过**。必须按三层判定执行 `reconcileExposedCancellations`：

```text
存在首尾抵消成员或中间经过父组？
   ├── 否 ──► 正常合并
   └── 是 ──► 初查 lastFullReconcileAt >= earliestPendingTs - 5s（时钟偏移余量）？
                 ├── 是 ──► 期间已发生全量重建 → 取消 noOp，强制展开为等效净差集纠偏
                 └── 否 ──► 申请映射发布互斥锁 (PUBLISH_LOCK, wait=15s, lease=5s)
                              ├── 拿锁失败/中断/异常 ──► 保守视为不确定，取消 noOp 纠偏
                              └── 锁内重读 timestamps + 正向缓存快照
                                    ├── 刚刚完成全量重建 ──► 取消 noOp 纠偏
                                    ├── 缓存基线未就绪 (empty) ──► 取消 noOp 纠偏
                                    └── 缓存 READY ──► 逐个比对抖动成员与 DB
                                                         ├── 存在漂移 ──► 仅展开漂移成员纠偏
                                                         └── 全部一致 ──► 安全放行 noOp 并关日志
```

锁内复测关闭了最隐蔽的竞态窗口：**全量重建任务已经读走了含中间态的旧 DB 快照，但尚未落盘并更新 `lastFullReconcileAt`**。获取发布互斥锁会自然等它写完，并在锁内立刻看到新时间戳或漂移后的缓存快照。

### 3. 目标修订账本与严格提交序

多轮变更共享同一个下游 Redis 阶段键时，若某成员上一轮已达到 `accepted=5, visible=5`，新一轮窗口合并再次命中该成员时，必须为本条日志显式登记“本轮目标修订 = `currentAccepted + 1 = 6`”，否则首次派发会被误判“已发送”、核验会被旧可见状态提前收口。

**目标修订账本（`DispatchTargetStore`）的四个工程要点**：

1. **按 `logId` 自然散列，不绑固定 Hash Tag**：键名为 `app:group:notify:target:<logId>`，避免单槽位热点倾斜；单个 Redis Hash 内用前缀区分多类下游（`P:<member>` / `C:<member>` / `B:<member>`）。
2. **先删再写 + 分块 `HSET` + 兜底 TTL**：每批最多写入 `500` 个 field 防阻塞；重写前先 `DEL` 旧键，防止“写账本成功但后续改 DB 失败重跑”时残留上一轮已经被抵消的过期成员；设置 30 天兜底 TTL，并在日志收口时主动清理（清理偶发失败仅告警，不回滚已完成的业务收口）。
3. **读取失败直接抛出，严禁降级为空账本**：空账本仅用于兼容升级前的历史老日志；若 Redis 抖动被吞掉并降级为空账本，会把“目标修订未达到”误判为“无限制”，导致提前误收口。
4. **严格的写盘顺序不变量**：

```text
1. 刷完 Redis 运行时映射与规则缓存
2. 持久化次级目标待发队列 (stagePendingSecondary)
3. 失效相关匹配缓存并投递关联任务
4. 保存每条日志的 Redis 目标修订账本 (DispatchTargetStore.save)
   ─── 以上任一步失败直接抛异常，DB 同步日志继续停留在 DEFERRED:PENDING 下轮重算 ───
5. 固化 DB 同步日志脱离 DEFERRED:PENDING（吸收同组被合并旧行）
6. 按配额控速投递下游批次（携带 windowTargets 目标修订）
```

#### FIFO 前缀收口与逆序快照还原

同一分组如果上一轮已派发日志 A 尚未下游可见，本轮又产生了新日志 B：

- 即使 B 自身没有下游影响（`groupDone=true`），也**禁止**立刻把 B 置 `status=1`，而要暂留 `status=0`（放入 `deferredDirectCloseByLevel2`），防止未来核验 A 时需要按时间逆序扣除“A 之后的变更链”出现断链。
- 核验已派发列表时严格执行 **FIFO 前缀收口**：维护 `earlierAllClosed = true`，仅当 `visible && earlierAllClosed` 时才关闭当前日志；一旦某条未可见或发生临时基础设施异常，立即置 `earlierAllClosed = false`；而单条损坏/数据异常日志直接置终态 `status=2`（`skippedCount++`），避免单条毒丸死锁同组后续健康日志。若本轮把 A 等更早日志全部收口，顺次立即关闭暂缓的 B。

### 4. 可复用的有界单调游标对账与重放模型

主分组对账与辅助分组对账共同复用同一个纯函数游标状态机 `MonotonicCursorSweep`，把所有边界条件锁死在无 I/O 的核心算法中：

```java
/**
 * 有界单调 ID 游标对账状态机（纯函数控制流，可被多种分组域复用）。
 */
public final class MonotonicCursorSweep {

    public static final int PAGE_SIZE = 50;
    public static final long BUDGET_MS = 180_000L;          // 常规五分钟任务时间预算
    public static final long CATCH_UP_BUDGET_MS = 900_000L; // 低频追赶入口时间预算

    public interface Actions {
        /** 仅返回 > cursor 且按 ID 升序的一页；读失败必须抛异常或传 null，禁止伪装空列表。 */
        List<Long> loadAfter(long cursor, int pageSize);
        void attempt(long groupId);
        /** 游标提交失败必须抛出，立即中止后续分组。 */
        void commit(long cursor);
        boolean budgetExhausted();
    }

    public static Page page(List<Long> idsAfterCursor, long cursor, int pageSize) {
        if (idsAfterCursor == null) {
            throw new IllegalArgumentException("读取失败，严禁把空结果当成一轮结束");
        }
        List<Long> ids = new ArrayList<>();
        long previous = cursor;
        for (Long id : idsAfterCursor) {
            if (ids.size() == pageSize) {
                return new Page(List.copyOf(ids), false, false);
            }
            if (id == null || id <= previous) {
                // 遇空主键、重复或倒序 ID：先处理前面合法项，但标记 blocked，绝不跨过坏行结束本轮
                return new Page(List.copyOf(ids), false, true);
            }
            ids.add(id);
            previous = id;
        }
        return new Page(List.copyOf(ids), ids.size() < pageSize, false);
    }

    public static Result run(long startCursor, int pageSize, Actions actions) {
        long cursor = startCursor;
        int attempted = 0;
        while (true) {
            if (actions.budgetExhausted()) {
                return new Result(cursor, false, false, true, attempted);
            }
            Page page = page(actions.loadAfter(cursor, pageSize), cursor, pageSize);
            if (page.groupIds().isEmpty()) {
                if (page.blocked()) {
                    return new Result(cursor, false, true, false, attempted);
                }
                actions.commit(0L); // 仅非 blocked 空页/短页才归零开启下一轮
                return new Result(0L, true, false, false, attempted);
            }
            long cursorBeforePage = cursor;
            for (int i = 0; i < page.groupIds().size(); i++) {
                if (actions.budgetExhausted()) {
                    return new Result(cursor, false, false, true, attempted);
                }
                try {
                    actions.attempt(page.groupIds().get(i));
                } catch (RuntimeException ignored) {
                    // 单组比较失败：映射事务回滚保留原状，跨过避免坏组饿死后续分组，下轮绕回再试
                }
                attempted++;
                boolean last = (i == page.groupIds().size() - 1);
                cursor = (last && page.roundComplete() && !page.blocked())
                        ? 0L
                        : page.groupIds().get(i);
                actions.commit(cursor); // 提交失败直接抛异常终止
                if (last && page.blocked()) {
                    return new Result(cursor, false, true, false, attempted);
                }
                if (last && page.roundComplete()) {
                    return new Result(cursor, true, false, false, attempted);
                }
            }
            if (cursor <= cursorBeforePage) {
                throw new IllegalStateException("游标未前进，阻断死循环");
            }
        }
    }
}
```

#### 辅助分组重放与确认扫描的五条铁律

在辅助分组对账器（`MemberAttemptReconciler`）中，基于上述游标引擎叠加了“先重放失败、再核对已确认快照”的两段式流程：

1. **锁租约必须大于预算**：例如时间预算 `3 分钟`，分布式锁租约设为 `预算 + 5 分钟 = 8 分钟`，覆盖最后一组可能偏慢的比较，避免锁提前过期叠加第二条扫描。
2. **先重放未完成失败，且同组只重放最新一条**：按 `logId` 倒序取失败行；若某组存在比旧失败更新的成功日志，直接把旧失败标成功（`superseded`）；若同组更新的失败仍未完成，暂不重放更早的差集，防止旧成员覆盖新关联。
3. **重放时“先还原变更前集合，再走与保存相同的 Diff 函数”**：`(current - added) ∪ removed` 还原 `before` 后统一比较；明细含非数字等损坏直接返回 `corrupt=true` 保留失败，**不猜测重放**。
4. **先写快照，再标失败日志成功**：如果顺序反过来，中间崩溃会导致快照缺失、下一轮不敢发事件或误判差集。
5. **缺快照不等于全量新增，待重放组跳过确认扫描但游标照常跨过**：首次见到没有快照的组只登记当前快照、不发成员事件；仍挂着未完成失败的组跳过确认扫描避免与重放重复记账，但**游标必须跨过**。

---

## 方案权衡与线上避坑

### 架构方案对比

| 维度 | DB 全量成员快照副本 | 实时写穿直发下游 | 本文方案：Redis 基线 + 延迟窗口 + 游标对账 |
| --- | --- | --- | --- |
| 存储与写放大 | 高（每组双写两份关系表） | 低 | 低（仅存轻量日志、范围标记与目标修订账本） |
| Redis 丢失恢复 | 可直接对比副本 | 无基线，需人工全量重刷 | 自动登记恢复任务，三路并集分片校准且不覆盖新修订 |
| 高频变更抖动 | 仍会产生大量冗余通知 | 极易触发重算雪崩 | 定时窗口吸收合并，首尾抵消带锁复测防漂移 |
| 对账安全性 | 全量扫表易引发慢查询 | 易漏发且难以收口 | 有界时间预算 + 单调游标续跑 + 坏项隔离 |
| 实现复杂度 | 中 | 低 | 较高（需严格维护标记协议、写入序与 FIFO 收口） |

### 线上高频避坑清单

- [x] **坑 1：把 Redis `EMPTY` 当成基线丢失，或把 `MISSING` 当成合法空集合**。必须显式建模四态 `READY / LEGITIMATE_EMPTY / MISSING / GENERATION_MISMATCH`；前者不恢复，后者必须登记恢复。
- [x] **坑 2：只因“Redis 缓存刷新成功”或“本轮成员无差集”就结束恢复**。派生结果尚未校准前，恢复状态只能推进到 `CACHE_READY` 或 `VERIFYING`，必须等目标修订与事件水位全部闭合才允许进入 `CALIBRATED`。
- [x] **坑 3：首尾抵消检测忘记加发布互斥锁**。仅查时间戳无法覆盖“并发全量重建已读旧快照但未写回时间戳”的缝隙；必须在 `PUBLISH_LOCK` 内重读时间戳与正向缓存，且拿锁失败一律保守取消 `noOp`。
- [x] **坑 4：先改 DB 同步日志状态、后写 Redis 目标修订账本**。一旦写账本瞬间抖动，日志已脱离 `DEFERRED:PENDING`，次轮会永久丢失目标修订。务必严格遵守“先写账本与待发队列，再固化 DB 日志状态”。
- [x] **坑 5：读库异常返回 `emptyList()` 被游标器误判为本轮结束**。`loadAfter` 读失败必须抛异常或返回 `null`，否则游标会被误重置为 `0`，跳过本轮后半段尚未核对的分组。
- [x] **坑 6：日志表中存在空主键或重复业务编码仍继续翻页**。分页器看不见 `NULL` 主键，盲目跳过会把漏扫记录标成已走完；必须立即进入 `paused` 或 `blocked` 停住游标等待人工修正。
- [x] **坑 7：毒丸日志未设终态导致 FIFO 队列永久阻塞**。必须区分“单条数据损坏/格式非法（直接置 `status=2` 跳过并留痕）”与“DB/Redis 网络抖动（保留 `status=0` 并阻止后续日志超车收口）”。
- [x] **坑 8：辅助域快照写入与成功标记顺序颠倒**。重放失败日志时必须先 `rememberSnapshot()` 再 `markSucceeded()`，并保证“无快照时只初始化基线，不把现存关联当成全量新增事件风暴”。

---

## 落地自检清单

在你的微服务体系中复用本架构时，建议逐项核对：

1. 是否明确区分了“查询缓存基线”与“业务校准完成”两个独立状态？
2. 任何读取失败（未完成任务、关联列表、快照、目标修订账本）是否全部 `fail-loud` 而非静默回退空集合？
3. 窗口化合并时，是否在同一个只读事务快照内读取日志与最新关系，且在写入账本成功后才脱离暂存态？
4. 所有批处理游标是否都配备了 `分布式互斥锁（租约 > 预算） + ID 单调递增校验 + 预算中止续跑 + 坏行阻断`？
5. 是否为复用控制表的每类标记建立了独立前缀与单元测试，断言旧重试器不会误扫控制行？
