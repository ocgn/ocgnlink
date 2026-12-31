---
title: 周期性批处理结单引擎设计：锁外取数、跨页流式聚合、五层闭环勾稽与热冷归档
category: 技术沉淀
tags: [批处理, 对账结单, 流式聚合, 数据一致性, 事务边界, 冷热归档, SpringBoot]
date: 2026-12-31
updated: 2026-12-31
summary: 提炼周期性批处理结单服务（batch-statement-service）的通用架构，拆解锁外上下文加载与实体写锁内重查、跨页流式消费与二级明细落盘、五层 Fail-Closed 闭环勾稽、REQUIRES_NEW 独立事务失败留痕与防回退守卫、多桶负向调账瀑布拆分，以及游标驱动的逐单热冷归档设计。
---

# 周期性批处理结单引擎设计：锁外取数、跨页流式聚合、五层闭环勾稽与热冷归档

在分布式微服务架构中，按周期（月度、季度或日终）对海量明细记录汇总并产出不可变结单，是一类非常典型且容错率极低的后端任务。与普通报表不同，结单数据一旦发布即会作为下游对账、核销和审计的基准：少算一条明细、重复计入一次冲正、并发重跑覆盖了已发布结果，或者单事务搬运历史明细导致数据库抖动，都会演变成高成本的数据事故。

本文基于一个多服务协作的周期结单模块实践，抽象出不绑定具体行业的通用 **批处理结单引擎（`batch-statement-service`）** 设计，完整拆解其并发事务边界、流式聚合内存模型、五层闭环勾稽防线、失败留痕与重试编排、调账瀑布拆分及热冷数据归档机制。

## 1. 背景与痛点

周期性批处理结单在数据规模和协作边界扩展后，通常集中暴露五类工程难题：

- **并发重跑与长事务竞争**：定时调度、失败重试与人工补跑可能同时作用于同一主体（`subjectId`）与同一周期（`period`）；若在获取分布式锁之前就开启大事务并远程拉取全量上下文，极易产生连接池耗尽、锁等待超时或重复覆盖。
- **跨页明细膨胀与内存溢出**：单个高活跃主体在单周期内可能产生数万至数十万条原始事件流水，同一业务单据的多条状态变更流水（如正向确认 + 负向冲正）还会分散在分页游标的不同页中；全量载入内存会导致堆压力剧增，纯逐页无状态写入又会产生重复汇总行。
- **部分成功与静默漏算风险**：上游投影未就绪、配置字段缺失、汇总口径与明细口径不一致或漏建某类分类汇总行时，如果系统采用默认值静默兜底，最终会产出“状态为成功、数字却错了”的毒结单。
- **主事务回滚吞掉失败现场**：结单校验失败触发 `@Transactional` 回滚后，常规数据库写入的失败状态和错误堆栈也会一并回滚；若人工重跑已成功结单发生异常，又可能把健康的已发布状态误降级为失败。
- **热表持续膨胀与归档长锁**：细粒度明细快照与来源流水随周期线性增长，若用单条大事务 `INSERT ... SELECT` + `DELETE` 搬移冷数据，会瞬间放大 MySQL Undo Log、造成主从延迟并阻塞在线查询。

## 2. 设计目标与整体架构

### 2.1 核心设计目标

1. **宁停勿错（Fail-Closed）**：从分页级字段合法性、参考快照交叉校验到主-明细恒等式勾稽，任一环不一致立即整单回滚并阻断发布。
2. **有界内存与可追溯性**：细粒度来源流水边拉边写不驻留内存，仅将按 `(recordNo, rowType)` 聚合后的记录与 `ruleId -> firstRecordNo` 校验索引保留在有界集合中。
3. **锁与事务清晰分层**：预处理查询在事务外完成；落库时先持实体级写锁再重查幂等态；失败留痕通过 `REQUIRES_NEW` 独立事务持久化且绝不覆盖已发布终态。
4. **重跑与归档全幂等**：重试任务按主体合并多条失败日志同步计数避免重试风暴；历史冷热搬移采用主键游标 + 逐单独立事务 + `INSERT IGNORE` 保证随时中断可重跑。

### 2.2 逻辑表分层抽象

为了兼顾追溯粒度、查询效率与归档隔离，结单数据采用“主头 + 多维汇总 + 明细快照 + 来源流水 + 引用/留痕”的通用表族：

| 抽象表名 | 粒度 | 职责 | 生命周期策略 |
| --- | --- | --- | --- |
| `t_period_statement` | `(subject_id, period)` 唯一 | 结单主头：状态机、核心汇总指标、期初/本期流入/期末余额、前序单 ID | 热表长期保留 |
| `t_summary_item` | `(statement_id, category)` | 分类结算汇总行，合计必须精确等于主头应收/应付总额 | 随主单保留 |
| `t_bucket_item` | `(statement_id, bucket_type)` | 分桶抵扣/返还汇总行（如预付桶 / 后结桶） | 随主单保留 |
| `t_statement_record` | `(statement_id, record_no, row_type)` | 整单聚合后的明细快照，避免跨页重复行 | 超保留期搬迁至 `t_statement_record_archive` |
| `t_statement_source_flow` | `(statement_id, source_flow_id)` | 原始细粒度来源流水，引用对应 `statement_record.id` | 需与明细快照同步规划归档 |
| `t_statement_rule_ref` | `(statement_id, rule_id)` | 关联规则/协议版本快照引用（参考快照 ∪ 明细引用去重） | 随主单保留 |
| `t_statement_gen_log` | 每次生成尝试一行 | 独立事务失败/重试日志与 `retry_count` 计数器 | 定期清理或转储 |
| `t_statement_batch_run` | 每次人工批跑一行 | 批次级统计（总数、成功、失败、跳过与耗时状态） | 长期审计留存 |

### 2.3 端到端生成与归档链路

```text
+-------------------------------------------------------------------------+
| 调度入口（定时任务 / 失败重试 Job / 人工批量接口 [cap: 1..1000]）          |
+------------------------------------+------------------------------------+
                                     |
                                     v
+-------------------------------------------------------------------------+
| [阶段 A：事务外编排 generate()]                                          |
|  1. 校验周期格式(yyyy-MM) 与主体 ID                                      |
|  2. 幂等预检：已生成且 !force 直接返回                                   |
|  3. 加载基础上下文 loadContext()：主体 + 期初结转 + 本期资金聚合 +        |
|     上游独立汇总接口 loadSummary()（用于后续 7 维一致性比对）             |
+------------------------------------+------------------------------------+
                                     | 构造流式页拉取器 pageSource
                                     v
+-------------------------------------------------------------------------+
| [阶段 B：单主体写事务 persist() + 事务感知分布式写锁]                     |
|  1. 获取写锁 lock(subjectId)（获取失败抛 InProgressException，不计失败）  |
|  2. 锁内重查：已生成且 !force 直接返回（消除并发竞争）                    |
|  3. 重试/force：物理清理旧子表（汇总/桶/明细/流水/规则引用）              |
|  4. 流式逐页拉取 streamRecords()：                                       |
|     - 分页级 Fail-Closed 校验                                            |
|     - 累计聚合统计 + present 标记 + ruleId->firstRecordNo 索引           |
|     - 跨页合并 recordMap[(recordNo, rowType)]                            |
|     - 来源流水 t_statement_source_flow 立即分批直写并释放页内存           |
|  5. 批量写入 t_statement_record（每批 500 行）                           |
|  6. 加载参考快照 loadSnapshot(ruleIds) -> 交叉校验 & 写规则引用          |
|  7. 执行五层闭环勾稽：不过立即抛异常整单回滚                              |
|  8. 落主头(GENERATING -> GENERATED) + 汇总行(每批 100 行)                |
+----------------+---------------------------------------+----------------+
                 | 成功                                   | 运行期异常回滚
                 v                                        v
      写成功审计日志 & 返回                    [阶段 C：REQUIRES_NEW 失败留痕]
                                               - 不存在：插入 FAILED 占位头
                                               - 未发布：降级为 FAILED
                                               - 已发布：绝不降级，仅记失败日志
```

## 3. 核心机制与关键实现

### 3.1 锁外上下文加载 + 单实体写锁 + 锁内重查

编排服务（`StatementGenerateService`）**本身不加 `@Transactional`**，而是把“参数校验、幂等预检、期初与资金预聚合”放在事务外，再委派给持有事务与分布式写锁的持久化服务（`StatementPersistService`）。

```java
// 编排层：无事务边界，统一把业务异常转换为结构化结果，锁冲突单独标记 SKIPPED
public GenerateResult generate(GenerateCommand command) {
    String period = validatePeriod(command.getPeriod());
    Long subjectId = requireSubjectId(command.getSubjectId());
    try {
        PeriodStatement existing = selectBySubjectAndPeriod(subjectId, period);
        if (isGenerated(existing) && !command.isForce()) {
            return GenerateResult.success(subjectId, period, existing.getId());
        }
        GenerationSource context = sourceService.loadContext(subjectId, period);
        RecordPageSource pageSource = consumer ->
                sourceService.streamRecords(context.getSubject(), period, consumer);
        GenerateResult result = persistService.persist(context, pageSource, command);
        auditLogger.recordSuccess(result.getStatementId(), subjectId, period, command);
        return result;
    } catch (GenerationInProgressException ex) {
        // 并发抢锁失败不视为业务失败，不写失败日志、不扣重试预算
        return GenerateResult.skipped(subjectId, period, "task in progress");
    } catch (RuntimeException ex) {
        return handleFailure(command, ex);
    }
}
```

持久化层进入 `@Transactional(rollbackFor = Exception.class)` 后，第一步通过事务感知分布式锁管理器申请主体级写锁（该锁在事务提交/回滚完成后才释放，避免锁提前释放引发未提交读竞态），随后**必须在锁内二次查询**：

```java
@Transactional(rollbackFor = Exception.class)
public GenerateResult persist(GenerationSource context,
                              RecordPageSource pageSource,
                              GenerateCommand command) {
    Long subjectId = context.getSubject().getId();
    try {
        lockManager.acquireWrite(List.of(statementLockKey(subjectId)),
                Duration.ofSeconds(lockWaitSeconds));
    } catch (TransactionalLockAcquisitionException ex) {
        throw new GenerationInProgressException("concurrent generation", ex);
    }

    // Double-Check：并发请求 A 提交并释放锁后，后到的请求 B 直接幂等复用
    PeriodStatement existing = selectBySubjectAndPeriod(subjectId, command.getPeriod());
    if (isGenerated(existing) && !command.isForce()) {
        return GenerateResult.success(subjectId, command.getPeriod(), existing.getId());
    }

    Long statementId = (existing == null) ? idGenerator.nextId() : existing.getId();
    if (existing != null) {
        // 重试或强制覆盖前按主单 ID 清理旧明细（保持主单 ID 不变，利于外键与审计连续性）
        deleteChildRows(statementId);
    }
    // 后续执行流式消费、快照加载、五层勾稽与落库...
}
```

> [!TIP]
> **为什么重试/覆盖优先复用 `statementId` 而不是删主单重建？** 主单表通常存在 `(subject_id, period)` 唯一索引且被审计日志、下游确认流程引用；保留原 `statementId` 并先清空子表再重写，可以避免唯一键间隙锁冲突，同时保持外部追踪 ID 稳定。

### 3.2 跨页流式消费、二级明细落盘与常量级校验索引

远程分页游标拉取必须显式校验契约不变量，防止服务端 bug 导致死循环：

```java
do {
    ProjectionPage page = requireData(
            projectionClient.page(buildRequest(subject, period, PAGE_SIZE, cursor)),
            Errors.SOURCE_NOT_READY);
    List<ProjectionRow> rows = page.getRows();
    if (rows != null && !rows.isEmpty()) {
        pageConsumer.accept(rows);
    }
    hasMore = Boolean.TRUE.equals(page.getHasMore());
    cursor = page.getNextCursor();
    if (hasMore && cursor == null) {
        // 明确 Fail-Closed，阻断无进展无限翻页
        throw new BizException(Errors.SOURCE_NOT_READY);
    }
} while (hasMore);
```

在消费回调内，数据被刻意拆成三个不同内存生命周期的层级：

1. **即消费即落盘层（`t_statement_source_flow`）**：每拉回一页（如 500 行），立即按 `batchSize = 100` 批量写入来源流水表，引用由聚合层分配的 `record.getId()`；该页原始 DTO 在回调返回后立即可被 GC 回收。
2. **跨页聚合层（`Map<String, StatementRecord>`）**：按 `(recordNo, rowType)` 合并同一业务单据的多条流水，保证即便正向与附加调整流水跨页出现，也只生成一行最终快照记录；全部页拉取结束后再以 `batchSize = 500` 批量写入。
3. **规则级校验索引（`Map<Long, String>`）**：需要交叉验证参考快照的规则字段（如“存在某类附加费则关联协议必须标记为特定计费模式”）只保存 `ruleId -> firstRecordNo`，空间复杂度为 `O(规则数)` 而非 `O(明细行数)`。

同时，流式累加器必须显式维护 `present` 布尔标记（如 `reversalPresent`、`prepaidBucketPresent`、`postpaidBucketPresent`）。这样即使某一分桶汇总净额恰好为 `0`（例如正向与负向完全抵消），下游生成分类汇总行时依然知道“该类事件真实发生过”，不会漏建 `0` 金额汇总行，从而避免后续分类展示缺失。

### 3.3 五层 Fail-Closed 闭环勾稽矩阵

在主头状态从 `GENERATING` 切为 `GENERATED` 之前，引擎串联五道“不过不发布”的勾稽防线：

| 层级 | 执行时机 | 校验内容 | 典型拦截场景 |
| --- | --- | --- | --- |
| L1 分页级规则校验 | 每页消费前 | 枚举值合法性、主体类型与分桶类型兼容性、附加费必带 `ruleId` | 脏数据漏配结算桶或非法类型混入 |
| L2 快照交叉校验 | 流式完成后 | `ruleId -> firstRecordNo` 中的每条规则均存在于参考快照且计费标记一致 | 上游主数据变更或快照版本缺失 |
| L3 源端汇总 7 维比对 | 流式完成后 | 独立 `summary()` 接口 vs 流式累计：正向单数/数量/金额、冲正单数/数量/金额、`maxFlowTime` | 分页游标并发漂移导致漏页、重复页或口径不一 |
| L4 二级汇总完备性 | 金额计算后 | `SUM(t_summary_item.amount) == header.amountReceivable` | 新增费用科目却遗漏构造汇总行 |
| L5 恒等式闭环勾稽 | 发布前终检 | 主头指标 == 明细合计；`应收 = 本金 + 服务费 + 违约费 + 调整`；`期末 = 期初 + 本期流入 - 应收` | 精度截断、符号反转或空值误算 |

核心纯函数勾稽器示例（不依赖 Spring 或数据库，便于高覆盖率单元测试）：

```java
public final class StatementReconciliationChecker {

    public static CheckResult check(HeaderAmounts header, RecordSums sums) {
        CheckResult err;
        if ((err = eqCount("item_count", header.itemCount(), sums.itemCount())) != null) return err;
        if ((err = eqAmount("principal_amount", header.principalAmount(), sums.principalAmount())) != null) return err;
        if ((err = eqAmount("service_fee", header.serviceFee(), sums.serviceFee())) != null) return err;
        if ((err = eqAmount("cancel_fee", header.cancelFee(), sums.cancelFee())) != null) return err;
        if ((err = eqAmount("bucket_prepaid_fee", header.bucketPrepaidFee(), sums.bucketPrepaidFee())) != null) return err;
        if ((err = eqAmount("bucket_postpaid_fee", header.bucketPostpaidFee(), sums.bucketPostpaidFee())) != null) return err;

        BigDecimal expectedReceivable = nz(header.principalAmount())
                .add(nz(header.serviceFee()))
                .add(nz(header.cancelFee()))
                .add(nz(header.adjustAmount()));
        if (nz(header.amountReceivable()).compareTo(expectedReceivable) != 0) {
            return CheckResult.fail("amount_receivable mismatch: expected="
                    + expectedReceivable.toPlainString()
                    + ", actual=" + nz(header.amountReceivable()).toPlainString());
        }

        BigDecimal expectedFinal = nz(header.initialBalance())
                .add(nz(header.periodInflow()))
                .subtract(nz(header.amountReceivable()));
        if (nz(header.finalBalance()).compareTo(expectedFinal) != 0) {
            return CheckResult.fail("final_balance mismatch: expected="
                    + expectedFinal.toPlainString()
                    + ", actual=" + nz(header.finalBalance()).toPlainString());
        }
        return CheckResult.pass();
    }

    private static CheckResult eqAmount(String field, BigDecimal expected, BigDecimal actual) {
        // 使用 compareTo 而非 equals，避免 100.0 与 100.00 因 scale 不同误判
        if (nz(expected).compareTo(nz(actual)) == 0) {
            return null;
        }
        return CheckResult.fail(field + " mismatch: expected="
                + nz(expected).toPlainString() + ", actual=" + nz(actual).toPlainString());
    }
}
```

### 3.4 独立事务失败留痕与防回退守卫

结单校验或落库抛出异常时，主事务整体回滚。外层编排器捕获后调用 `recordFailure()`，通过 `Propagation.REQUIRES_NEW` 在新事务中留存失败状态和原因日志，并且外层用 `try/catch` 包裹留痕调用，防止日志表故障覆盖原始失败原因：

```java
@Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
public void recordFailure(GenerateCommand command, String failCode, String failReason) {
    PeriodStatement existing = selectBySubjectAndPeriod(command.getSubjectId(), command.getPeriod());
    if (existing == null) {
        insertMinimalFailedHeader(command);
    } else if (!isGenerated(existing)) {
        // 关键防回退守卫：已发布终态（GENERATED）绝不被重跑失败降级为 FAILED
        markStatusFailed(existing.getId(), command.getRunId());
    }
    insertFailureLog(command, failCode, truncate(failReason, 1024));
}
```

对应的定时重试任务（每 10 分钟扫描上一周期 `status = FAILED AND retry_count < maxRetry`）还有一个非常容易踩坑的并发细节：同一 `(subjectId, period)` 可能在多轮重跑后累积了多条失败日志。如果每轮只更新其中一条日志的 `retry_count`，旧日志会持续命中查询条件导致无限重试。因此重试器必须：

1. **按主体分组聚合**：每轮对同一个 `(subjectId, period)` 仅调用一次 `generate()`；
2. **同步递增组内全部失败日志**：无论本轮重试产生多少条旧日志，均将组内每条日志的 `retry_count + 1`；
3. **锁冲突不扣预算**：若返回 `SKIPPED`（表示其他实例正在处理），直接跳过不递增 `retry_count`；
4. **达到上限立即告警**：若 `nextRetry >= maxRetry` 仍失败，触发告警通知人工介入。

### 3.5 负向调账瀑布拆分与多桶非负不变量

结单发布后若需人工补差或冲减费用（特别是涉及“预付扣减桶 `POOL`”与“后结挂账桶 `POST`”两类结算方式时），直接均分或只扣单一桶会导致预付桶被扣成负数、破坏资金不变量。因此将拆分逻辑收口为纯函数瀑布算法：

- **正向调账（增加）**：优先落入已存在的 `POST` 桶；无 `POST` 则落 `POOL` 桶；两桶均不存在时按主体类型取默认落点。
- **负向调账（冲减）**：按 **“先 `POST`（可挂账） → 再 `POOL`（最多扣至 0，永不变负） → 仍不足时剩余部分回冲 `POST`”** 的顺序拆分，返回固定序的 1~2 条非零拆分行。

```java
// 仅展示两桶同时存在时的负向瀑布核心公式
BigDecimal abs = signedAmount.abs();
BigDecimal postOffset = postAmount.max(BigDecimal.ZERO).min(abs);
BigDecimal poolOffset = poolAmount.max(BigDecimal.ZERO).min(abs.subtract(postOffset));
// 剩余不足部分统一回冲到后结桶：后结桶最终承担 abs - poolOffset
BigDecimal postPart = abs.subtract(poolOffset);
```

该纯函数保证了两个数学不变量：`poolPart + postPart == signedAmount`，且在初始 `poolAmount >= 0` 时调整后 `poolAmount` 永远不会跌破 `0`。

### 3.6 游标驱动的逐单独立事务热冷归档

对超过保留期（如 24 个月）的明细快照，归档任务摒弃 `OFFSET` 深分页与单一大事务，采用 **ID 游标 + 仅扫描热表仍有数据的主单 + 逐主单独立事务**：

```java
String cutoff = YearMonth.now().minusMonths(RETAIN_MONTHS).toString();
Long cursorId = null;
while (true) {
    // SQL 使用 EXISTS 仅返回热表仍存在明细行的超期主单 ID，按 id 升序 LIMIT 50
    List<Long> statementIds = queryMapper.selectArchiveCandidateIds(cutoff, cursorId, BATCH_SIZE);
    if (statementIds.isEmpty()) {
        break;
    }
    for (Long id : statementIds) {
        // 逐主单独立事务：先 INSERT IGNORE 写冷表，再 DELETE 热表行
        archiveOneInTransaction(id);
    }
    if (statementIds.size() < BATCH_SIZE) {
        break;
    }
    cursorId = statementIds.get(statementIds.size() - 1);
}
```

即使任务在某主单搬移一半或网络中断时崩溃，未提交单据自动回滚；已复制未删除的极端场景在下次重跑时由 `INSERT IGNORE` 自动幂等跳过并完成热表清理。

## 4. 方案权衡与源码级避坑清单

### 4.1 流式聚合架构权衡对比

| 方案 | 内存占用 | 实现复杂度 | 事务时长 | 适用规模 |
| --- | --- | --- | --- | --- |
| 全量拉入内存再落库 | 高（`O(流水行数)`） | 低 | 短 | 小规模（单主体 `< 5k` 行） |
| **逐页直写流水 + 跨页聚合 Map（本文方案）** | 中（`O(唯一单据数 + 规则数)`） | 中 | 中（含分页 RPC） | 中大规模（单主体 `1w~30w` 行） |
| 阶段化中间表 + 分批任务编排 | 低（`O(页大小)`） | 高（多阶段状态机） | 极短 | 超大规模（百万行以上/跨库 JOIN） |

### 4.2 真实工程演进中的 6 个高频避坑点

1. **副流水表遗漏归档**：明细快照表（`t_statement_record`）做了 24 个月热冷搬移，但更容易膨胀的细粒度来源流水表（`t_statement_source_flow`）若未同步纳入归档任务，热库存储仍会持续增长；架构评审时必须将主从明细表族作为一个归档单元统一设计。
2. **期初兜底逻辑静默归零**：期初余额取数优先级为“紧邻上月已生成结单期末 → 期初日前最后一笔账户流水余额 → 新建主体为 0”。切忌为了联调方便注释掉“存量主体无流水则阻断失败”的校验而静默返回 `0`，否则历史异常主体会被悄悄抹平差额。
3. **单事务内含远程 RPC 调用的权衡**：流式分页 `streamRecords()` 与快照加载 `loadSnapshot()` 放在 `@Transactional` 写锁内，虽然保证了数据校验到落库的原子性窗口，但当单主体页数极多或上游变慢时，会拉长数据库连接占用与 Undo Log 持有时间。应对策略是配置独立的 RPC 超时、单主体批上限与慢事务监控，规模继续增长时再下沉为“阶段化拉取落 Staging 表 → 本地事务校验发布”。
4. **跨期自动确认的副作用位置**：若在 `loadContext()` 之前就执行 `autoConfirmPrevious()`（自动确认该主体更早周期的待确认结单），当随后远程取数或校验失败时，更早周期的确认状态已提交无法回滚。建议将其下移到 `persist()` 事务成功发布前的最后一步，确保只有新周期就绪才触发前序结单自动确认。
5. **人工批量接口缺少限流与开关护栏**：人工触发接口支持按周期枚举全部主体并允许 `force` 覆盖，必须同时配备三道保护开关：总开关（`manual-generate.enabled`）、强制覆盖独立开关（`force-enabled`）以及默认 200 / 硬上限 1000 的枚举钳位（`Math.min(Math.max(limit, 1), MAX_LIMIT)`），防止误操作打爆下游和锁资源。
6. **金额比较与 `COUNT(DISTINCT)` 口径漂移**：勾稽校验必须用 `BigDecimal.compareTo` 忽略标度差异（`scale`）；当同一单据可能产生多条冲正流水时，流式聚合必须维护去重集合统计 `DISTINCT recordNo`，确保与上游汇总 SQL 的 `COUNT(DISTINCT record_no)` 完全一致。

## 5. 落地检查清单

- [ ] 编排层无事务，持久化层在 `@Transactional` 内先持主体级事务感知写锁，再做幂等 Double-Check。
- [ ] 分页游标强制校验 `hasMore && nextCursor == null` 时 Fail-Closed 抛错，杜绝死循环。
- [ ] 细粒度流水逐页直写释放内存，聚合快照与规则校验索引保持有界，显式维护 `present` 标记防漏建 0 额汇总行。
- [ ] 至少落地“分页校验 + 快照交叉 + 上游汇总比对 + 二级汇总求和 + 恒等式闭环”五层勾稽，不过不发布。
- [ ] 失败留痕采用 `REQUIRES_NEW` 独立事务，且严禁把已发布终态（`GENERATED`）降级为失败。
- [ ] 重试任务按主体分组同步递增全部历史失败日志的 `retry_count`，锁冲突返回 `SKIPPED` 不耗重试预算。
- [ ] 热冷归档覆盖完整明细表族（快照 + 来源流水），使用 ID 游标 + 逐单独立事务 + `INSERT IGNORE` 实现幂等可重跑。
