---
title: 工作流引擎架构设计：声明式 JSON DSL 编译 BPMN、投影自愈与 Outbox 可靠终态
category: 技术沉淀
tags: [工作流, Flowable, BPMN, Outbox, 分布式锁, SpringBoot]
date: 2026-12-30
updated: 2026-12-30
summary: 提炼通用工作流服务实践，拆解声明式 JSON DSL 到 BPMN 的双模式校验与编译器设计、JUEL 白名单防注入、不可变发布版本与引用资源排序加锁、双写业务投影幂等及独立事务自愈修复，以及 Transactional Outbox 可靠终态事件发布机制。
---

# 工作流引擎架构设计：声明式 JSON DSL 编译 BPMN、投影自愈与 Outbox 可靠终态

在企业级中后台系统中，直接把 Flowable / Activiti 等 BPMN 引擎暴露给业务方和前端设计器，往往很快就会演变成维护灾难：BPMN XML 过于晦涩、引擎内建表难以支撑复杂列表查询、组织架构变更引发历史单据显示失真、流程终态与外部系统通知之间经常丢失或重复触发。

本文提炼自独立工作流微服务（`workflow-service`）的工程实践，抽象出一套可复用的 **声明式 JSON DSL → BPMN 编译发布 → 不可变版本快照 → 双写投影幂等 → Outbox 可靠终态 → 独立事务自愈** 架构模型。文中所有服务名、包名、表名、前缀与代码示例均已完成去业务化与脱敏抽象。

## 1. 背景与痛点

基于原生 BPMN 引擎落地通用流程服务时，常见 6 类结构性痛点：

- **设计态复杂度失控**：前端可视化画布难以直接编辑和校验原始 BPMN 2.0 XML，一旦允许用户随意连线或自定义表达式，极易产生环路、悬空分支、非法节点 ID 与 JUEL 注入风险。
- **草稿态与运行态相互污染**：如果运行时直接读取可变配置或最新草稿，一次流程修改就会影响正在流转的在途实例，导致节点快照缺失或待办人错乱。
- **跨服务引用存在竞态**：流程模板引用了外部身份目录（`org-directory-service`）中的用户、部门等资源，保存/发布流程与停用/删除组织资源并发执行时，容易产生悬空引用或死锁。
- **引擎表与业务投影双写漂移**：列表分页、我的待办、抄送已读等查询往往依赖业务投影表（`workflow_instance` / `workflow_task` / `workflow_copy_record`）；一旦引擎回调重入或异常中断，容易出现“引擎已结束但业务态仍停留在处理中”或出现孤立 `PENDING` 任务。
- **终态通知不可靠**：流程结束后直接同步发送 MQ 或调用下游 HTTP 接口，会在数据库事务回滚时产生“幽灵消息”，或在进程崩溃时造成永久漏通知。
- **批量操作与修复任务缺乏事务隔离**：批处理单据或扫描修复异常实例时，若全部包在一个大事务里，单条脏数据失败就会导致整批回滚。

## 2. 设计目标与整体架构

### 2.1 核心设计准则

| 设计维度 | 核心目标 | 工程实现手段 |
| --- | --- | --- |
| **模型与引擎解耦** | 前端只面向简单树形 JSON DSL，引擎细节完全隐藏在后端编译器 | `strict` / `draft` 双模式校验 + `SimpleModelConverter` 单向编译为 BPMN XML |
| **表达式安全** | 避免非法 JUEL 语法与任意代码执行风险 | 整体单包裹 `${...}` + 括号优先级保护 + 白名单谓词 Spring Bean |
| **版本不可变** | 在途实例严格按发起时的发布版本流转，草稿编辑零干扰 | `flowVersionId` 绑定规范化 `modelJson` 与 `bpmnSha256` 摘要 |
| **引用并发一致** | 防止流程保存/发布与组织资源变更产生竞态或 AB-BA 死锁 | 收集新旧模型引用并集，`TreeSet` 排序后一次性获取事务感知多锁 |
| **投影强幂等与自愈** | 允许引擎监听回调重试，并兜底修复异常滞留状态 | 唯一键 + `DuplicateKeyException` 复核 + `REQUIRES_NEW` 投影修复执行器 |
| **终态事件可靠投递** | 业务终态与结果事件原子落库，至少一次投递且防并发双发 | `Propagation.MANDATORY` 同事务写 Outbox + `AFTER_COMMIT` 直推 + 抢占租约重试 Job |

### 2.2 分层架构与核心链路

```text
+-----------------------------------------------------------------------------+
| 1. 设计与发布链路（Design & Publish）                                        |
|    前端 JSON DSL                                                             |
|      ├─ draft 保存: validateDraft -> 排序加锁(新旧引用并集) -> 回源规范化      |
|      │              -> draftRevision 乐观锁更新 -> 刷新草稿引用索引            |
|      └─ publish:    幂等号+摘要校验 -> 锁定(当前发布+草稿引用并集) -> strict校验 |
|                     -> Canonical JSON + SHA-256 -> SimpleModelConverter      |
|                     -> Flowable RepositoryService 部署 -> 写不可变版本表       |
+-----------------------------------------------------------------------------+

+-----------------------------------------------------------------------------+
| 2. 运行与投影链路（Runtime & Projection）                                    |
|    流程启动 (绑定 flowVersionId + 不可变 modelJson)                           |
|      ├─ TaskProjectionListener (create) -> 查重 + 唯一键幂等写 workflow_task  |
|      │     └─ 实时拉取用户展示信息，IAM 抖动时优雅降级为发布快照                 |
|      ├─ CopyDispatchDelegate (ServiceTask) -> 过滤启用态 -> 幂等写抄送记录     |
|      └─ ProcessEndListener (end) -> SELECT ... FOR UPDATE 锁实例             |
|            └─ TerminalService (MANDATORY): CAS 改终态 + 同事务插 Outbox       |
+-----------------------------------------------------------------------------+

+-----------------------------------------------------------------------------+
| 3. 事件投递与状态自愈链路（Outbox & Repair）                                  |
|    事务提交后 (AFTER_COMMIT, @Async 独立线程池) -> 即时尝试发布                 |
|    定时补偿 Job -> 回收过期 PROCESSING 租约 + 拉取 PENDING -> claimPending    |
|      └─ UUID claimOwner 栅栏令牌 -> 同步发 MQ -> markSent / 指数退避重试      |
|    投影修复 Job -> REQUIRES_NEW 逐实例核对 RuntimeService / HistoryService    |
|      └─ 运行态消失且历史态已结束 -> CAS 修复实例 + 补 Outbox + 清理孤立任务    |
+-----------------------------------------------------------------------------+
```

## 3. 声明式 JSON DSL 到 BPMN 编译器拆解

### 3.1 双模式结构校验（Draft vs Strict）

草稿保存允许“未配完就暂存”，而正式发布和运行期加载必须保证模型 100% 可执行。把两种语义收敛到同一校验器（通过 `strict` 布尔参数区分），可以避免草稿与发布校验规则漂移：

- **拓扑约束**：根节点必须为 `START`，全局必须且仅有一个 `START`、`END`、`INITIATOR` 与受控的 `CONDITION` 结构；`END` 节点禁止挂载后续子节点。
- **环路与对象重用防护**：使用基于对象引用同一性的 `Collections.newSetFromMap(new IdentityHashMap<>())` 记录已访问节点，而非依赖 `equals/hashCode`，防止恶意或异常构造的循环引用引发 `StackOverflowError`。
- **规模与资源上限**：限制总节点数（如 `<= 100`）、单节点审批/抄送人数（`<= 100`）、全局去重用户数（`<= 500`）、显式条件分支数（`<= 5`）、条件组数（`<= 5`）、单组条件项数（`<= 10`）以及序列化后 JSON 字节上限（`256KB`），防止超大流程定义拖垮解析器与数据库字段。
- **节点标识规范与保留前缀**：约束 `nodeKey` 仅允许 `[A-Za-z_][A-Za-z0-9_.-]{0,63}`，并显式禁止 `flowable_`、`sys_` 等引擎保留前缀，避免编译期与内部生成元素 ID 冲突。

```java
// 关键片段：严格/草稿双模式校验与环路防护
private void validateNode(WorkflowModelNode node, ValidationState state, boolean root, boolean strict) {
    if (node == null) {
        return;
    }
    // 使用 IdentityHashMap 按对象引用判重，避免重写 equals 导致的误判或无限递归
    if (!state.visitedObjects.add(node)) {
        throw new BizException("流程模型不能存在环路或重复节点引用");
    }
    if (++state.nodeCount > 100) {
        throw new BizException("流程模型节点数超过上限(100)");
    }
    validateNodeKey(node.getNodeKey(), state.nodeKeys);

    switch (NodeType.fromCode(node.getType())) {
        case START -> {
            state.startCount++;
            if (!root) throw new BizException("开始节点只能作为根节点");
        }
        case END -> {
            state.endCount++;
            if (node.getChildNode() != null) throw new BizException("结束节点不能有后续节点");
        }
        case APPROVER -> validateApprover(node, state, strict);
        case COPY -> validateUsers(node.getCopyRecipients(), "抄送人", state, strict);
        case CONDITION -> validateCondition(node, state, strict);
        default -> throw new BizException("不支持的节点类型");
    }
    validateNode(node.getChildNode(), state, false, strict);
}
```

### 3.2 对称排他网关与节点键 Hex 编码

在 `SimpleModelConverter` 递归编译树形 DSL 为 `BpmnModel` 时，有 4 个非常值得复用的工程细节：

1. **节点键十六进制编码**：BPMN XML 对元素 `id` 有严格字符与 NCName 校验（例如 `.`、`-` 或特定字符在某些解析器下行为不一）。将 `nodeKey` UTF-8 字节编码为 Hex 字符串（`HexFormat.of().formatHex(...)`）并拼接类型前缀（如 `wf_split_<hex>`、`wf_merge_<hex>`、`wf_node_<hex>`），既保证全局唯一又彻底规避非法字符。
2. **条件分支对称 `split/merge` 网关**：每个条件节点成对生成一个分流 `ExclusiveGateway` 与一个汇聚 `ExclusiveGateway`。显式分支严格按 `priority` 排序依次挂载，默认分支通过 `split.setDefaultFlow(defaultFlowId)` 注册为无条件兜底流。当某分支下没有子节点时，直接连向 `merge` 网关形成合法“直通旁路”。
3. **单人直派 vs 多人并行多实例**：
   - 单处理人直接设置 `task.setAssignee(userId)`，省去多实例执行表开销。
   - 多处理人挂载并行 `MultiInstanceLoopCharacteristics`（`sequential=false`），通过运行变量列表动态驱动，会签（全部通过）完成条件为 `${nrOfCompletedInstances == nrOfInstances}`，或签（任一通过）完成条件为 `${nrOfCompletedInstances > 0}`。
4. **监听器委托表达式解耦**：所有任务创建（`create`）、流程结束（`end`）和抄送服务任务（`ServiceTask`）均通过 `delegateExpression` 绑定 Spring Bean（如 `${taskProjectionListener}`、`${processEndListener}`、`${copyDispatchDelegate}`），避免把 Java 类全路径硬编码进 BPMN XML，后续包重构不会破坏历史在途实例。

### 3.3 JUEL 表达式单包裹与白名单谓词

条件表达式是 BPMN 编译器最容易踩坑的地方，核心防御策略有两条：

- **整串仅包裹一次 `${...}`**：在 JUEL 语法中，`${a} && ${b}` 属于非法表达式，必须生成 `${a && b}`；且当某个条件组内包含多个子项时必须加括号 `(x || y)`，避免组间 `AND` 与组内 `OR` 的运算符优先级被破坏。
- **白名单谓词 Bean**：对于部门、角色、岗位与集合 `IN/NOT_IN` 判断，不直接拼接复杂反射方法或脚本，而是统一路由到受控 Spring Bean（如 `@Component("conditionGuard")`）的纯函数谓词（`containsDept`、`hasAnyRole`、`containsAny`），并提前对条件值做排序与空值安全防御。

```java
// 关键片段：单包裹 JUEL 表达式与条件组优先级保护
private String buildConditionExpression(ConditionGroupSet condition) {
    List<ConditionGroup> groups = condition.getGroups() == null ? List.of() : condition.getGroups();
    if (groups.isEmpty()) {
        return "${false}";
    }
    String groupJoiner = condition.getGroupLogic() == LogicOp.OR ? " || " : " && ";
    // 关键约束：整条分支条件仅外层包裹一次 ${...}
    return "${" + groups.stream()
            .map(this::buildGroupExpression)
            .collect(Collectors.joining(groupJoiner)) + "}";
}

private String buildGroupExpression(ConditionGroup group) {
    List<ConditionItem> items = group.getConditions() == null ? List.of() : group.getConditions();
    if (items.isEmpty()) {
        return "false";
    }
    String itemJoiner = group.getLogic() == LogicOp.OR ? " || " : " && ";
    String joined = items.stream()
            .map(this::buildItemExpression)
            .collect(Collectors.joining(itemJoiner));
    // 组内超过 1 个条件项时强制加括号，防止与相邻组组合时优先级错乱
    return items.size() > 1 ? "(" + joined + ")" : joined;
}
```

### 3.4 规范化 JSON 序列化与发布摘要

发布版本前，通过独立拷贝的 `ObjectMapper` 开启 `MapperFeature.SORT_PROPERTIES_ALPHABETICALLY` 与 `SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS` 输出确定性的 Canonical JSON，同时计算生成 BPMN XML 的 `SHA-256` 摘要存入版本表。这样既能支持版本内容比对与篡改审计，也保证同一语义模型在不同节点、不同时间点序列化产物完全一致。

## 4. 不可变版本发布与跨服务引用并发治理

### 4.1 乐观并发 + 幂等发布请求号

发布接口天然面临前端双击与网关超时重试风险，同时还要避免多人协作编辑草稿时相互覆盖：

1. **草稿修订号乐观锁**：`saveDraft` 与 `publish` 均先用 `selectByIdForUpdate` 锁定流程定义行，校验请求携带的 `expectedRevision` 与当前 `draftRevision` 一致，再通过 `WHERE id = ? AND draft_revision = ?` 原子递增修订号。
2. **发布幂等键与摘要防重**：客户端携带 `publishRequestId`，服务端基于 `flowId + expectedRevision` 生成 `publishRequestDigest`。当唯一键命中已发布版本时：
   - 若 `flowId`、`draftRevision`、`publishRequestDigest` 完全匹配，视为安全重试直接幂等返回既有版本响应；
   - 否则视为请求号冲突或被复用篡改，立即拒绝。
3. **版本隔离**：流程实例创建时记录不可变的 `flowVersionId`，运行期任务监听与抄送委托一律通过 `PublishedModelLoader.load(instanceId)` 按该版本反序列化并再次执行 `strict` 校验，确保已发布模型与后续草稿演进彻底解耦。

### 4.2 引用资源并集排序加锁与快照策略

流程定义保存或发布时，若用户/部门正在被身份目录服务停用或删除，单纯的“先查后写”无法消除竞态窗口。工程上采用 **“并集收集 + 自然序多锁 + 规范化回源 + 降级快照”** 四步闭环：

- **新旧模型引用并集加锁**：保存草稿时锁定 `oldDraft ∪ newDraft` 的所有用户与部门键，发布时锁定 `currentPublishedModel ∪ draft`；使用 `TreeSet<String>` 自动去重并按字典序升序排列，交由事务感知分布式多锁管理器一次性加锁，彻底消除跨事务 AB-BA 死锁（详细锁实现见同系列分布式协调设计文档）。
- **环路安全的引用遍历**：同样使用 `IdentityHashMap` 避免重复节点导致死循环。
- **规范化剥离不可信展示冗余**：提交的草稿 JSON 中可能携带前端缓存的头像、姓名、部门名等过期字段。服务端在 `normalize()` 中先深拷贝模型，再批量回源 `org-directory-service` 校验存在性与状态，清空非必要的冗余展示字段，并对已停用用户产出结构化告警列表返回给设计者提示。
- **运行期优雅降级与历史不可变解析**：
  - 在任务创建监听器中，尝试拉取最新用户姓名/头像提升展示体验；若外部目录服务短时不可用，记录告警并回退至发布快照字段，避免阻断流程流转。
  - 在历史参与人解析中，按 **发起人快照 → 最新任务快照 → 最新抄送快照** 的确定优先级读取，不依赖外部目录实时查询，保证人员离职或改名后历史单据审计轨迹依然完整。

## 5. 双写投影幂等、Outbox 可靠终态与独立事务自愈

### 5.1 引擎回调与业务投影双写幂等

`TaskListener` 与 `JavaDelegate` 在 Flowable 同事务或异常重试场景下可能被触发多次，因此投影写入遵循统一模板：

1. 先按引擎唯一标识（如 `flowableTaskId` 或 `(instanceId, nodeKey, recipientId)`）执行查询判重，命中直接返回；
2. 未命中则插入业务投影记录，并依赖数据库唯一索引作为最后防线；
3. 捕获 `DuplicateKeyException` 后执行一次 `SELECT ... FOR UPDATE` 二次确认：确实已落库则幂等放行，否则将异常原样抛出（避免掩盖其他约束冲突）。

### 5.2 Transactional Outbox 与栅栏令牌（Fencing Token）

流程到达终态（通过 / 驳回 / 撤回）时，如果直接发 MQ，无法与本地 DB 事务原子绑定。系统采用 **强制事务传播 + 同事务 Outbox + 提交后异步直推 + 定时补偿** 组合：

```text
流程终态状态转换（Propagation.MANDATORY）
   ├── 1. 校验实例处于非终态，执行 CAS UPDATE: WHERE id=? AND status=<expected>
   ├── 2. 构造终态事件，INSERT workflow_event_outbox（instance_id 唯一键防重）
   └── 3. 发布 Spring 内部事件 OutboxCreatedEvent
             │
             ▼ (仅当数据库事务 COMMIT 成功后触发)
   @Async("outboxExecutor") @TransactionalEventListener(AFTER_COMMIT)
             │
             ▼
   OutboxPublisher.publish(outboxId)
      ├── 1. 生成 UUID claimOwner 作为本次抢占的栅栏令牌
      ├── 2. 原子抢占: UPDATE status=PROCESSING, claim_owner=uuid WHERE status IN (PENDING, RETRY)
      ├── 3. 回读复核 claimOwner 一致性（防止并发抢占失效）
      ├── 4. syncSend 发送消息至 Broker（tag=flowCode, key=eventId）
      │      ├── 成功 -> markSent(id, claimOwner)（带 owner 校验）
      │      │           └─ 若 markSent 落库失败：保持 PROCESSING 并打 ERROR 告警，等待复核防双发
      │      └── 失败 -> retryCount++；超限 markFailed，否则按 {1, 5, 30, 120, 600} 分钟退避 markRetry
      └── 5. 定时补偿 Job 兜底：
             ├─ 优先重置超过 claimTimeout 的僵尸 PROCESSING 记录（同样纳入本轮批次）
             └─ 再按 remaining = batchSize - expiredCount 拉取到期 PENDING 记录，批量隔离发布
```

```java
// 关键片段：强约束事务边界 + 唯一键防重 + 提交后直推触发
@Override
@Transactional(propagation = Propagation.MANDATORY, rollbackFor = Exception.class)
public void transition(WorkflowInstance locked, InstanceStatus terminalStatus, String reason) {
    LocalDateTime endTime = LocalDateTime.now();
    // 1. 基于当前状态的乐观条件更新，防止并发终态覆写
    int updated = instanceMapper.update(null, new UpdateWrapper<WorkflowInstance>()
            .set("status", terminalStatus.getCode())
            .set("end_time", endTime)
            .set("result_reason", reason)
            .eq("id", locked.getId())
            .eq("status", locked.getStatus()));
    if (updated != 1) {
        throw new BizException("流程状态已发生变化，请刷新后重试");
    }

    // 2. 同事务写入 Outbox，instance_id 唯一键确保每个实例仅生成一条终态事件
    WorkflowEventOutbox outbox = buildOutbox(locked, terminalStatus, reason, endTime);
    try {
        outboxMapper.insert(outbox);
    } catch (DuplicateKeyException ex) {
        WorkflowEventOutbox existing = outboxMapper.selectByInstanceId(locked.getId());
        if (existing == null || existing.getEventType() != outbox.getEventType()) {
            throw ex;
        }
        return;
    }
    // 3. 仅在本地事务提交成功后触发异步直推，降低终态通知延迟
    eventPublisher.publishEvent(new OutboxCreatedEvent(outbox.getId()));
}
```

> [!IMPORTANT]
> **为什么 `markSent` 失败时不能直接把状态回退为 `PENDING`？**
> 此时 MQ 消息很可能已经成功投递到 Broker；如果把记录立刻退回 `PENDING`，下一秒定时任务就会无条件重发。保持 `PROCESSING` 并输出包含 `outboxId` 与 `claimOwner` 的高优先级告警，交由过期回收窗口（配合消费端按 `eventId` 幂等）兜底，是在“零丢失”与“少重复”之间更稳妥的工程取舍。

### 5.3 单条隔离：批量执行器与投影自愈任务

两类容易发生“一粒老鼠屎坏一锅汤”的场景，均拆分为独立的 Spring Bean 方法并标注 `@Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)`（避免同类内部 `this.method()` 自调用绕过 Spring AOP 代理）：

1. **批量审批项执行器**：循环调用独立 Bean 的 `approve/reject`，单条任务状态冲突或校验失败仅回滚自身，不影响其余选中任务的正常提交。
2. **投影修复执行器（`ProjectionRepairExecutor`）**：定时扫描长期处于 `PROCESSING` 的异常实例，逐条在新事务中执行 5 步收敛检查：
   - 核查 `RuntimeService`：若流程实例仍在运行，直接跳过；
   - 核查 `HistoryService`：仅当历史记录存在且 `endTime != null`（确认引擎确已终结但业务回调遗漏）时才进入修复；
   - CAS 将业务实例推进为兜底终态（如 `REJECTED` 并附带系统修复原因）；
   - 补写一条 Outbox 记录（依赖 `instance_id` 唯一键防重）；
   - 扫描该实例下 `PENDING` 的业务任务，对已在引擎运行时消失的孤立任务 CAS 标记为 `CANCELED`。

## 6. 方案权衡与线上避坑清单

### 6.1 关键方案权衡

| 决策点 | 备选方案 A | 本文采用方案 | 权衡依据 |
| --- | --- | --- | --- |
| **前端流程建模** | 直接编辑 BPMN 2.0 XML | 受限树形 JSON DSL + 后端编译 | 牺牲任意图拓扑自由度，换取可校验、无环路、前端开发成本极低 |
| **终态事件通知** | 事务后直接发 MQ / 分布式事务 | Transactional Outbox + 异步直推 | 实现简单、无强耦合 XA 开销；正常链路毫秒级触达，故障时退化为定时补偿 |
| **多人审批模式** | 自建计数表实现会签/或签 | 复用 BPMN 并行多实例 + 完成条件 | 引擎原生维护实例计数与中止语义，业务投影表仅负责查询展示 |
| **异常实例修复** | 单事务批量修复 | 独立 Bean `REQUIRES_NEW` 逐条修复 | 牺牲少量事务开启开销，换取故障隔离与单条可追溯审计 |
| **历史参与人展示** | 列表实时 Feign 查组织目录 | 创建时写入不可变快照 | 避免列表 N+1 与离职/删人后历史记录缺名，牺牲后续改名自动同步 |

### 6.2 线上高频避坑清单

- [ ] **JUEL 复合表达式误写为 `${a} && ${b}`**：务必只在最外层包裹一次 `${...}`，并在条件组内存在多条叶子条件时显式加括号，防止 `AND/OR` 优先级错误导致路由走偏。
- [ ] **使用 `HashSet` 做模型树环路检测**：如果模型 DTO 使用 Lombok `@Data` 生成了 `equals/hashCode`，嵌套自引用会直接触发 `StackOverflowError`，相等节点也会误报环路；必须改用 `IdentityHashMap`。
- [ ] **JSON 序列化异常被静默吞成 `"{}"`**：在修复器或 Outbox 构建中，`writePayload()` 若捕获 `JsonProcessingException` 后返回 `"{}"` 兜底，会导致消费端收到空载荷毒消息且难以定位。建议直接抛出异常阻断当前 `REQUIRES_NEW` 修复事务并告警，避免脏事件入库。
- [ ] **`@Transactional(REQUIRES_NEW)` 自调用失效**：批量操作或逐条修复必须抽到独立的 Spring Bean（注意如有双向引用配合 `@Lazy`），切忌在同一个 `@Service` 类内用 `this.repair(...)` 调用。
- [ ] **发布接口混用乐观锁与非锁读取**：`saveAndPublish` 场景若仅用普通 `activeFlow()` 读取而不加 `FOR UPDATE` 行锁，高并发下虽然有 `WHERE draft_revision = ?` 兜底避免覆盖草稿，但 BPMN `repositoryService.deploy()` 发生在条件更新与版本表插入之间时应特别注意事务回滚行为，确保与业务库共享同一数据源事务管理器或定期清理孤儿部署。
- [ ] **Outbox 补偿任务漏掉“过期 `PROCESSING`”回收**：仅扫描 `PENDING` 状态会导致 Pod 在 `syncSend` 期间 `OOMKilled` 的记录永久卡死；必须先按 `claimTimeout` 重置超时租约，并限定 `batchSize` 预算避免回收积压挤占全部调度周期。
- [ ] **未给幂等键建立真实数据库唯一索引**：代码里的 `DuplicateKeyException` 兜底依赖表级 `UNIQUE KEY`（如 `uk_flow_version_publish_req`、`uk_outbox_instance_id`、`uk_task_engine_id`）；上线前务必通过迁移脚本校验索引存在，避免并发窗口产生双份任务或重复事件。
- [ ] **退避重试与消费端幂等脱节**：Outbox 保证的是 **At-Least-Once**（至少一次）语义，下游消费者必须按 `eventId` 或 `(instanceId, eventType)` 做幂等消费，切忌假设消息只会到达一次。

> [!TIP]
> 在演进多分支或更复杂条件类型时，建议在单元测试中固化一组“**JSON DSL → BPMN XML → 内存引擎实跑**”的契约测试矩阵（覆盖单人/会签/或签、默认分支兜底、空分支直通、重复回调幂等、Outbox 租约过期回收），远比单纯 mock Mapper 的单测更能拦截真实的引擎语义回归。
