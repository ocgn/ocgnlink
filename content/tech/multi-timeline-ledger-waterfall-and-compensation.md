---
title: 多时间轴不可变账本与瀑布流扣减引擎设计：恒等式校验、跨池幂等回执与读时零秒补偿
category: 技术沉淀
tags: [账本设计, 分布式一致性, 幂等, Redis, MySQL, SpringBoot]
date: 2026-12-31
updated: 2026-12-31
summary: 提炼通用资金与配额账本内核实践，拆解三时间轴四维余额建模、瀑布流扣减与冲抵纯函数不变量、前驱点查与单条 SQL 范围平移维护变动后余额、跨池事件回执防重与零元路由冻结，以及无锁探针配合 REQUIRES_NEW 穿透 RR 快照的读时零秒补偿机制。
---

# 多时间轴不可变账本与瀑布流扣减引擎设计：恒等式校验、跨池幂等回执与读时零秒补偿

在中台账本、预付款账户池、多级授信与资源配额核算系统中，单纯维护一张 `balance` 字段表并直接执行 `UPDATE account SET balance = balance - ?` 往往在上线初期就埋下难以排查的账实不符隐患。一旦进入多副本并发、异步回调乱序、延时结算、人工历史补录与跨池联动入账场景，常见故障会集中爆发：

1. **单一时间轴表达力不足**：业务既关心“已入账可用余额”，又关心“已扣除但尚未到期结算的在途占用”和“已到达结算时点的已结算余额”，同时还要隔离“独立冻结的押金/保证金”；单列余额无法在不扫全表的前提下准确回答历史任意时刻的口径。
2. **乱序事件破坏流水快照**：反向冲销（退款/回滚）可能早于原扣款到达结算时点；运维人工补录的历史调整单带有早于当前的生效时间。若仅在插入时读取账户当前余额写入 `balance_after`，整条流水时间线的期初与期末将立刻错位。
3. **跨池重放与零元事件路由丢失**：一次业务事件可能同时影响主池与内部往来池（双池入账），或本身为全零金额事件。若只靠单池唯一索引去重，可能出现“一池成功一池失败”或“全零事件无流水导致后续衍生费用找不到原池”。
4. **到期结算批扫滞后与事务快照读陷阱**：按到期时间推进结算的定时任务通常按分钟执行，若请求恰好在到期后数秒内读取余额，或外层事务处于 MySQL `REPEATABLE READ` 快照读与 MyBatis 一级缓存中，即便刚完成补偿推进仍会读到旧余额。

本文提炼自多模块微服务中通用账本引擎（`demo-ledger-service`）的真实工程实践，将其完全抽象为可复用的 **三时间轴四维余额账本内核 + 瀑布流纯函数扣减/冲抵 + 跨池事件回执守卫 + 读时零秒补偿** 架构模型。文中所有服务名、表名、枚举与代码均已去业务化与脱敏处理。

## 1. 设计目标与核心架构

### 1.1 设计目标

| 维度 | 核心目标 | 关键约束 |
| --- | --- | --- |
| 口径严密 | 任意时刻同时精确维护四维余额，可追溯任意历史时点 | 恒等式 `settled = available + pendingSettle` 永不破坏，押金完全隔离 |
| 乱序正确 | 支持反向冲销先于原单结算、人工补录历史生效时间 | 两条独立时间轴维护 `balance_after`，前驱点查 + 范围平移 |
| 并发与幂等 | 跨池多事件串行互斥，重复投递安全重放且防要素篡改 | 按稳定序多锁 + 整单回执 + 分项唯一键 + `version` CAS |
| 零秒可见 | 定时批扫兜底与读时即时推进相结合 | 无锁轻探针避免锁风暴，`REQUIRES_NEW` 穿透 RR 快照读 |
| 可测试性 | 核心数学与时间轴推进完全确定性 | 瀑布引擎纯函数化，账本与补偿服务支持注入可控 `Clock` |

### 1.2 整体架构总览

```mermaid
flowchart TD
    Caller["上游事件 / 人工调整 / 对账调整"] --> Guard["跨池事件守卫 (LedgerEventGuard)"]
    Guard --> Lock["事务感知有序多锁 (按稳定字典序获取)"]
    Lock --> Replay{"锁内重放与额度校验"}
    Replay -- "整单重放且要素一致" --> Noop["安全幂等返回 (不改版本/不发事件)"]
    Replay -- "首次入账" --> Ledger["三时间轴账本内核 (LedgerCoreService)"]

    subgraph Core ["单事务原子提交"]
        Ledger --> Precursor["前驱点查 balance_after"]
        Precursor --> InsertFlow["插入不可变流水 (uk_dedup 兜底)"]
        InsertFlow --> Shift["单条 SQL 范围 +delta 平移后继行"]
        Shift --> CasAcc["账户主表手动 version CAS 更新四维余额"]
        CasAcc --> Receipt["写入事件回执 (含全零事件路由冻结)"]
    end

    Receipt --> AfterCommit["事务 afterCommit 单池合并发轻量变更事件"]
    AfterCommit --> Downstream["下游预警重判 / 报表汇总"]

    ReadReq["读余额请求"] --> Probe["无锁 LIMIT 1 到期流水轻探针"]
    Probe -- "未命中" --> DirectRead["直接读取账户主表"]
    Probe -- "命中已到期未结算流水" --> Comp["REQUIRES_NEW 独立短事务推进并重载"]
    Comp --> Ledger
```

## 2. 三时间轴与四维余额建模

### 2.1 三时间轴语义分离

单笔流水同时维护三个显式时间戳（统一收敛到固定业务时区并截断至秒精度，与数据库列精度一致），并派生用于确定性排序的 `book_time`：

| 时间轴字段 | 语义定位 | 典型取值策略 | 主要用途 |
| --- | --- | --- | --- |
| `effective_time` | 业务生效时间 | 系统事件取主单/子单创建时间；人工流水取登记生效时间 | 财务期间归属、明细筛选、历史期初汇总 |
| `settle_time` | 结算到期时间 | 即时结算策略取入账时刻；延时结算策略取约定到期时刻；押金为 `NULL` | 判定非押金流水何时计入已结算余额 |
| `operate_time` | 操作/入池时间 | 系统流水取实际成功回调时间；人工流水取提交保存时间 | 历史回查判定“该时刻某笔流水是否已入池” |
| `book_time` | 派生入账排序轴 | 入池时冻结的确定性排序时间（配合主键 `id` 破平局） | 维护 `available_balance_after` 与 `deposit_balance_after` |

> [!IMPORTANT]
> **全链路秒级截断原则**：Java `LocalDateTime.now()` 默认携带纳秒，直接与 MySQL `DATETIME`（无小数秒）比较会导致“幂等重放判定时间不等”的隐蔽 Bug。在入口规范化阶段统一执行 `withNano(0)`，让内存校验对象与数据库持久化值严格处于同一精度平面。

### 2.2 四维余额与核心恒等式

在账户池主表同时维护四个独立余额列（`fund_type=1` 为主余额流水，`fund_type=2` 为独立押金流水）：

- **`available_balance`（可用余额）**：截至当前已入池全部非押金流水的带符号净额（流入为正，流出为负），允许为负。
- **`pending_settle_amount`（待结算占用）**：截至当前已入池、但 `settled_flag = 0`（未到达 `settle_time`）的非押金流水待结算净额，口径为 **待结算流出 − 待结算流入**（即累计 `-signed_amount`）。
- **`settled_balance`（已结算余额）**：截至当前已入池且 `settled_flag = 1` 的非押金流水净额，用于下游水位监控与对账期初。
- **`deposit_balance`（独立押金余额）**：仅累计押金类流水（`fund_type=2`），绝不参与主余额扣减与预警监控。

在任意已提交事务边界上，以下恒等式恒成立：

```text
settled_balance = available_balance + pending_settle_amount
```

用一笔典型生命周期推演验证其自洽性（初始四余额均为 `0`）：

| 步骤 | 动作与 `signed_amount` | `settled_flag` | `available` | `pending_settle` | `settled` | 恒等式校验 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 充值入账 `+1000` | `1`（即时） | `1000` | `0` | `1000` | `1000 == 1000 + 0` |
| 2 | 延时扣款 `-200`（未到期） | `0` | `800` | `+200` | `1000` | `1000 == 800 + 200` |
| 3 | 提前部分冲销 `+50`（即时） | `1` | `850` | `+200` | `1050` | `1050 == 850 + 200` |
| 4 | 步骤 2 到达 `settle_time` | `0 → 1` | `850` | `0` | `850` | `850 == 850 + 0` |

注意步骤 3 与步骤 4：**反向冲销（退还）先于原扣款到期结算**，在步骤 3 时 `settled` 临时变为 `1050`，但一旦步骤 4 推进结算，最终结果准确收敛回 `850`，且 `available` 全程未被重复扣减！

## 3. 瀑布流扣减与冲抵纯函数引擎

当账户池同时叠加“预存余额 + 多种类型授信额度（一次性额度、周期授信）+ 无记录超额欠款”时，若把扣减与回退逻辑散落在多个服务方法中，极易产生顺序漂移与正负号错乱。将规则抽离为 **无 IO、无副作用的纯函数瀑布引擎** 是降低复杂度的最优解。

### 3.1 统一符号恒等式与防反向守卫

为避免“扣减时 `prepay + credit = amount`，退还时又反过来”导致的心智负担，全系统统一定义一条带符号恒等式：

```text
prepayChange = signedAmount + creditChange
```

- **流出（扣款，取负 `signedAmount = -amount`）**：优先扣预存（`prepayChange ≤ 0`），不足部分动用授信（`creditChange ≥ 0`），若授信耗尽仍不足则产生“无记录超额欠款”（只体现在 `creditChange` 中，不生成明细条目 `CreditUse`）。
- **流入（退还/冲抵，取正 `signedAmount = +amount`）**：优先冲抵无记录超额欠款，再冲抵授信明细欠款（`creditChange ≤ 0`），最后剩余部分才回流预存余额（`prepayChange ≥ 0`）。
- **豁免类型显式声明**：如“授信额度发放 / 授信到期失效”这类不动账流水，通过 `LedgerInvariantChecker.isExempt(tradeType)` 显式豁免恒等式检查。

```java
/**
 * 通用资金/配额瀑布流纯函数引擎（无 IO、无副作用）。
 * 统一恒等式：prepayChange = signedAmount + creditChange
 */
public final class LedgerWaterfallEngine {

    private static final BigDecimal ZERO = BigDecimal.ZERO.setScale(2, RoundingMode.HALF_UP);

    private LedgerWaterfallEngine() { }

    /**
     * 流出瀑布：先扣预存余额，不足部分按「一次性额度 → 周期额度 → 先到期 → ID 升序」扣减。
     */
    public static DebitResult debit(BigDecimal amount, BigDecimal prepayBalance, List<CreditLine> activeCredits) {
        BigDecimal total = requirePositive(amount);
        BigDecimal prepayUse = total.min(scale(prepayBalance));
        BigDecimal remaining = total.subtract(prepayUse);

        List<CreditUse> uses = new ArrayList<>();
        for (CreditLine credit : sortDeterministic(activeCredits)) {
            if (remaining.signum() <= 0) {
                break;
            }
            BigDecimal use = availableOf(credit).min(remaining);
            if (use.signum() > 0) {
                uses.add(new CreditUse(credit.id(), credit.type(), use));
                remaining = remaining.subtract(use);
            }
        }
        // remaining > 0 时形成无记录超额欠款，仅体现在 creditChange，不伪造授信使用明细
        return new DebitResult(prepayUse.negate(), total.subtract(prepayUse), uses);
    }

    /**
     * 流入冲抵瀑布：先冲无记录超额欠款，再冲全部（生效+已过期）授信欠款，剩余进预存余额。
     */
    public static InflowResult inflow(BigDecimal amount, BigDecimal totalCreditUsed,
                                      List<CreditLine> activeCredits, List<CreditLine> expiredCredits) {
        BigDecimal total = requirePositive(amount);
        BigDecimal remaining = total;
        List<CreditOffset> offsets = new ArrayList<>();

        // 1) 无记录超额 = 账户总已用授信 - 全部授信记录未还欠款之和（clamp >= 0）
        BigDecimal unrecordedDebt = scale(totalCreditUsed)
                .subtract(sumOutstanding(activeCredits))
                .subtract(sumOutstanding(expiredCredits))
                .max(ZERO)
                .min(remaining);
        if (unrecordedDebt.signum() > 0) {
            offsets.add(new CreditOffset(null, null, unrecordedDebt, true));
            remaining = remaining.subtract(unrecordedDebt);
        }

        // 2) 生效与已过期授信一并参与欠款冲抵（已过期仅表示不可新借，不代表免还或标记为超额）
        List<CreditLine> all = new ArrayList<>(nonNull(activeCredits));
        all.addAll(nonNull(expiredCredits));
        for (CreditLine credit : sortDeterministic(all)) {
            if (remaining.signum() <= 0) {
                break;
            }
            BigDecimal offset = scale(credit.outstandingAmount()).min(remaining);
            if (offset.signum() > 0) {
                offsets.add(new CreditOffset(credit.id(), credit.type(), offset, false));
                remaining = remaining.subtract(offset);
            }
        }

        BigDecimal offsetSum = total.subtract(remaining);
        return new InflowResult(remaining, offsetSum.negate(), offsets);
    }

    /**
     * 金额必须严格大于 0：否则恒等式虽在形式上成立，却会导致余额朝反方向被抽干。
     */
    private static BigDecimal requirePositive(BigDecimal amount) {
        if (amount == null || amount.signum() <= 0) {
            throw new IllegalArgumentException("动账金额必须大于 0");
        }
        return scale(amount);
    }

    private static List<CreditLine> sortDeterministic(List<CreditLine> credits) {
        List<CreditLine> copy = new ArrayList<>(nonNull(credits));
        copy.sort(Comparator
                .comparingInt((CreditLine c) -> c.type() == CreditType.ONE_TIME ? 0 : 1)
                .thenComparing(CreditLine::endDate, Comparator.nullsLast(Comparator.naturalOrder()))
                .thenComparing(CreditLine::id, Comparator.nullsLast(Comparator.naturalOrder())));
        return copy;
    }

    // availableOf / sumOutstanding / nonNull / scale 省略
}
```

> [!TIP]
> 注意 `requirePositive` 的价值：若允许传入 `-100` 到 `inflow()`，虽然 `prepayChange = -100 + 0` 仍满足恒等式，却会绕过流出校验反向抽干预存余额。**数学恒等式之外必须叠加方向性前置断言。**

## 4. 乱序时间轴的变动后余额维护：前驱点查 + 范围平移

为了支撑明细页毫秒级展示每行流水的“变动后可用余额 / 变动后已结算余额 / 变动后押金余额”，同时正确应对乱序到达与历史补录，内核不依赖全表重算，而是在**池级写锁**保护下对三条独立排序轴采用“**查前驱 + 单条 SQL 范围 `+delta` 平移**”：

| 持久化快照列 | 适用流水 | 全序坐标（严格全序） | 插入/推进动作 |
| --- | --- | --- | --- |
| `available_balance_after` | `fund_type=1` 且已入池 | `(book_time ASC, id ASC)` | 查前驱值 + `signedAmount`，平移严格晚于本行的后继 |
| `deposit_balance_after` | `fund_type=2` 且已入池 | `(book_time ASC, id ASC)` | 查前驱值 + `signedAmount`，平移严格晚于本行的后继 |
| `settled_balance_after` | `fund_type=1` 且 `settled_flag=1` | `(settle_time ASC, book_time ASC, id ASC)` | 查前驱值 + `signedAmount`，平移严格晚于本行的后继 |

以最复杂的 `settled_balance_after` 三元组全序为例，SQL 谓词必须严格对称（避免出现既不算前驱也不算后继的漏算行，或自身被平移两次）：

```sql
-- 1) 查询严格早于当前三元组 (settle_time, book_time, id) 的最近一条前驱
SELECT settled_balance_after
FROM ledger_flow
WHERE pool_id = #{poolId}
  AND fund_type = 1
  AND settled_flag = 1
  AND settle_time IS NOT NULL
  AND book_time IS NOT NULL
  AND deleted = 0
  AND (
      settle_time < #{settleTime}
      OR (settle_time = #{settleTime} AND book_time < #{bookTime})
      OR (settle_time = #{settleTime} AND book_time = #{bookTime} AND id < #{id})
  )
ORDER BY settle_time DESC, book_time DESC, id DESC
LIMIT 1;

-- 2) 单条 SQL 将严格晚于当前三元组的历史/乱序记录整体平移 signedAmount
UPDATE ledger_flow
SET settled_balance_after = settled_balance_after + #{delta}
WHERE pool_id = #{poolId}
  AND fund_type = 1
  AND settled_flag = 1
  AND settle_time IS NOT NULL
  AND book_time IS NOT NULL
  AND deleted = 0
  AND id <> #{id}
  AND (
      settle_time > #{settleTime}
      OR (settle_time = #{settleTime} AND book_time > #{bookTime})
      OR (settle_time = #{settleTime} AND book_time = #{bookTime} AND id > #{id})
  );
```

在定时或读时推进到期结算（`settled_flag: 0 → 1`）时，同样复用该原语，但有一个关键防重细节：

```sql
UPDATE ledger_flow
SET settled_flag = 1,
    settled_balance_after = #{settledBalanceAfter},
    update_time = #{updateTime}
WHERE id = #{id}
  AND settled_flag = 0
  AND deleted = 0;
```

**必须检查影响行数 `marked == 1` 后才执行后续平移**。若返回 `0`（例如并发任务已推进该流水），立刻 `continue`，绝不可重复平移后继余额。同时，在推进结算时账户主表的变更增量满足：

- `deltaAvailable = 0`（可用余额在入池当时已变更，绝不重复扣减）；
- `deltaSettled += signedAmount`；
- `deltaPendingSettle += signedAmount`（例如一笔 `-200` 的扣款到期后，`pendingSettle` 加上 `-200` 从 `+200` 归零，恒等式无缝衔接）。

> [!NOTE]
> 配套索引设计建议：在 `(pool_id, fund_type, book_time, id)` 与 `(pool_id, fund_type, settled_flag, settle_time, book_time, id)` 上建立联合索引，让前驱点查成为一次反向索引 `LIMIT 1` Seek，同时让到期轻探针 `existsDuePendingSettle` 直接走索引覆盖。

## 5. 跨池事件守卫、零元回执与双域幂等

实际系统中，一次业务动作常常需要同时写入 1 个外部结算池与 1 个内部往来池（双池联动），并且存在“主事件金额全零，但后续衍生手续费仍需沿原池扣款”的边缘场景。若把防重下沉到单条流水的 `uk_dedup`，会出现如下漏洞：

- 只在其中一池写入成功时，重放消息可能只补插缺失分项而掩盖上游篡改；
- 全零事件没有任何流水行，后续子事件（退款/手续费）找不到原扣款路由池；
- MySQL 默认大小写不敏感 collation（如 `utf8mb4_0900_ai_ci`）下，`"AB123"` 与 `"ab123"` 可能互相匹配到对方的历史流水，绕过业务锁。

为此引入独立值对象 **`LedgerEventGuard`** 与整单回执表 **`ledger_event_receipt`**：

### 5.1 有序跨池多锁与两阶段核对

1. **锁集合一次性排序获取**：收集 `bizLock(bizNo)` + 可选 `subLock(subBizNo)` + 所有目标 `poolLock(poolId)`，交由事务感知多锁管理器按自然字典序一次性加锁（事务提交/回滚后自动释放），杜绝交叉锁死锁。
2. **双域独立幂等键**：主事件按 `bizNo` 幂等，子事件（冲销/退款）按 `subBizNo` 幂等，两个编号域互不干扰；同时在读出历史记录后执行 **Java 严格大小写 `equals` 二次核对**，拦截 collation 拼写绕过。
3. **双池分项对称性校验**：同一事件涉及最多 2 个池时，除主事件因结算策略不同允许 `settle_time` 存在差异外，其余分项类型、金额、`effective_time` 与 `operate_time` 必须严格一致。
4. **零元主事件路由冻结**：即使所有池均为零动账，也在 `ledger_event_receipt` 插入一条记录并标注 `zero_amount = true`、`pool_id_1`、`pool_id_2` 及冻结开关快照。后续子事件到达时，若原主单流水为空且无合法零元回执，直接拒绝并等待主单入账。
5. **先判整单重放、再算剩余可退**：拿锁后首读历史流水与回执。若已存在匹配回执（或历史分项）：比对本次请求要素与已落库事实是否完全相等，相等则视为安全重放直接跳过（**即使该主单额度已全部退完，相同消息重试仍能幂等成功**）；不等则立刻抛冲突拒绝。确认非重放后，再按 `(poolId, tradeType)` 逐项校验剩余可退额度（手续费流出不占用可退额度）。

### 5.2 锁超时重入兜底：`DuplicateKeyException` 当前读辨析

在极端 Redis 锁续租异常或 GC STW 下，两笔相同请求可能同时穿透锁进入插入阶段，此时由数据库唯一索引 `uk_dedup (pool_id, trade_type, direction, dedup_key)` 提供最终防线。但捕获 `DuplicateKeyException` 时**严禁直接吞异常当成幂等跳过**：

```java
private boolean insertFlowWithDuplicateFallback(LedgerFlow flow) {
    try {
        flowMapper.insert(flow);
        return true;
    } catch (DuplicateKeyException duplicate) {
        // 必须执行 FOR UPDATE 当前读，避免 RR 快照看不到并发刚提交的记录；
        // 若按业务唯一键查不到，说明是主键碰撞或其他约束异常，必须原样上抛！
        if (flowMapper.selectDuplicateForUpdate(flow) == null) {
            throw duplicate;
        }
        return false;
    }
}
```

此外，**在整单预检阶段已判定非重放后**，如果在写入某个分项时意外命中了唯一键跳过（`skippedCount != 0`），说明发生了非预期的并发插单，整批事务必须抛异常回滚，绝不接受部分成功。而在单池人工补录场景中，前置先在池写锁内执行无异常 `selectIdByDedupKey` 判重，避免直接触发唯一键异常污染底层 JDBC 事务状态。

## 6. 定时批扫 + 读时零秒补偿

对于存在 `settle_time` 延时结算的流水，仅依赖分钟级定时批扫会带来最多 60 秒的余额口径滞后窗口。将“定时兜底”与“读时即时补偿”结合时，最容易踩中 **MySQL `REPEATABLE READ` 快照读 + MyBatis 一级缓存** 的坑。

```java
public Optional<LedgerPoolAccount> compensateAndLoadIfDue(Long poolId) {
    LocalDateTime now = LocalDateTime.now(clock);
    // 1) 无锁 LIMIT 1 覆盖索引轻探针：未命中直接零锁开销返回
    if (!flowMapper.existsDuePendingSettleByPool(poolId, now)) {
        return Optional.empty();
    }
    // 2) 命中已到期未结算流水：
    //    若外层已有活跃事务，必须在 REQUIRES_NEW 独立短事务内推进并重载主表快照，
    //    彻底穿透外层事务的 MyBatis L1 缓存与 MySQL RR ReadView
    if (TransactionSynchronizationManager.isActualTransactionActive()) {
        LedgerPoolAccount refreshed = requiresNewTxTemplate.execute(status -> {
            ledgerCoreService.settleDueFlowsForPool(poolId, now);
            return accountMapper.selectActiveById(poolId);
        });
        return Optional.ofNullable(refreshed);
    }
    ledgerCoreService.settleDueFlowsForPool(poolId, now);
    return Optional.ofNullable(accountMapper.selectActiveById(poolId));
}
```

这里有两个极易忽略的细节：

1. **即使推进条数 `count == 0` 也要重载主表**：并发定时任务可能在当前线程“探针命中”与“抢到池写锁”之间抢先完成了结算推进。如果因 `count == 0` 提前返回空，外层仍会继续持有旧的余额快照造成 Stale Read。
2. **定时批扫采用游标分页 + 单池故障隔离**：批扫任务按 `(poolId > cursor)` 每批拉取 200 个存在到期流水的池，对每个池独立 `try-catch` 调用 `settleDueFlowsForPool`。某个池因锁竞争瞬时失败时只记错误计数并留给下一周期或读时补偿自愈，绝不中断其余池的推进。
3. **入口另开 `REQUIRES_NEW` 隔断预查快照**：跨池事件编排在锁外往往会先做路由预查；真正的 `recordEvent` 入口必须标注 `Propagation.REQUIRES_NEW`，保证拿齐全部写锁后的首次读账来自全新的数据库快照。

## 7. 方案权衡与线上避坑清单

### 7.1 关键设计权衡

| 决策点 | 本文方案 | 常见备选方案 | 权衡结论 |
| --- | --- | --- | --- |
| 历史变动后余额 | 前驱点查 + 单条 SQL 范围 `+delta` 平移 | 查询时全量累加 / 仅存账户余额不存流水快照 | 正常时间序下平移 0 行几乎零成本；乱序补录极低频，换取明细页 O(1) 分页读。**风险边界**：若单池历史流水达百万级且频繁补录数年前数据，应改用按月期初锚点表 + 段内平移。 |
| 并发控制策略 | 池级 Redisson 事务锁 + 主表手动 `version` CAS | 纯数据库 `SELECT ... FOR UPDATE` 悲观锁 | 分布式锁避免跨池并发与无行可锁的插入死锁，并保护前置幂等与路由校验；手动 `version` CAS 提供脱离锁后的最后一致性防线。 |
| 到期结算时效 | 分钟级游标批扫 + 读时无锁探针 `REQUIRES_NEW` 补偿 | 纯定时批扫 / 每笔事件发延时 MQ | 相比延时 MQ 省去百万级定时消息取消与变更同步复杂度；读时探针未命中零锁开销，命中即零秒准确。 |
| 变更事件广播 | 事务 `afterCommit` 按单池合并发 1 条轻量事件 | 每插入一条流水发 1 条事件 | 同一池一次批量推进 500 笔到期流水时，下游预警仅收到 1 条重判通知，显著削峰。 |

### 7.2 线上避坑速查

1. **禁止“手工入口”成为绕过校验的后门**：单池通用 `recordFlows` 入口若检测到命令属于系统自动模式（`genMode == SYSTEM`），必须强制路由回 `LedgerEventGuard` 全校验链路，防止调用方误用入口跳过原池归属与分项额度检查。
2. **人工操作单号重放须校验“未显式指定生效时间”的边界**：首次人工补录指定了历史生效时间 `T0`，重试时若请求未传生效时间（默认取当前时刻 `now`），必须比对原流水 `effectiveTime != operateTime` 并拒绝静默复用，否则掩盖了参数缺失。
3. **对账调整与常规交易累计列隔离**：人工或对账生成的校正流水更新 `available` 与 `settled` 余额，但应明确是否计入“累计充值 / 累计主项扣款”统计列，并在代码注释与文档中固定口径，防止报表对账时出现恒差。
4. **不要把 `BigDecimal.equals` 用于金额比对**：`10.0` 与 `10.00` 的 `equals` 为 `false`，入核对与幂等比对前统一 `scale2()`，并优先使用 `compareTo() == 0`（但在不可变 `record` 字段里统一规范两位小数后，`equals` 也可安全成立）。
5. **在核心账本与补偿服务中注入 `java.time.Clock`**：不要在类内部直接硬编码 `LocalDateTime.now()`，否则跨日边界、刚好到达 `settle_time` 零秒补偿与乱序重放只能在单测里 `Thread.sleep` 等待，既慢又脆弱。
6. **幂等预查与真实异常分离**：`DuplicateKeyException` 在 MySQL 事务中可能仅回滚单条语句，但在部分驱动/连接池或批量事务中会导致后续 SQL 异常；**锁内先查后插，唯一键仅作兜底**是最稳妥的双保险。

## 8. 总结

一套真正经得起并发、乱序与审计拷问的通用账本引擎，本质上是用明确的不变量把复杂度关进内核：

- **三时间轴与四维余额** 让“可用 / 在途 / 已结算 / 押金”各司其职，恒等式随时可验；
- **纯函数瀑布引擎** 把多层次扣减与冲抵变成可穷举单测的确定性数学变换；
- **前驱点查 + 范围平移** 在不牺牲明细查询性能的前提下原生包容乱序与历史补录；
- **跨池守卫 + 零元回执 + `REQUIRES_NEW` 零秒补偿** 则彻底封堵了并发重放、大小写绕过、事务旧快照读这三类最隐蔽的线上资金 Bug。
