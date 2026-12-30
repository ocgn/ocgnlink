---
title: 跨服务分布式额度预占用（Hold/Reserve）设计：同槽 Lua 原语、读写锁协同、Fail-Closed 懒加载与异步对账校准
category: 技术沉淀
tags: [Redis, Lua, 分布式锁, 最终一致性, 高并发, SpringBoot]
date: 2026-12-31
updated: 2026-12-31
summary: 提炼高并发交易与账本分离架构中的预占用闭环设计，拆解 Redis Cluster 同槽三键契约、freeze/adjust/release 三段原子 Lua 原语、交易读锁与账务写锁的跨服务协同、SET NX 单飞 Fail-Closed 懒加载、提交后刷新与异步分片游标对账自愈，并给出源码级竞态与精度演进避坑清单。
---

# 跨服务分布式额度预占用（Hold/Reserve）设计：同槽 Lua 原语、读写锁协同、Fail-Closed 懒加载与异步对账校准

在微服务拆分后的交易与账本体系中，“**实时校验额度并预占（Hold/Reserve）**”与“**后台异步正式动账（Debit/Refund）**”往往被切分在两个独立服务里：`trade-service` 面向高并发入口承担请求受理与前置校验，`ledger-service` 负责强一致流水落库、余额重算与多维额度管理。

如果让 `trade-service` 每次受理都同步调用 `ledger-service` 并锁住数据库账户行，吞吐量会很快受制于 DB 行锁与跨服务 RTT；反过来，若只把余额简单缓存进 Redis 做 `DECR` 预扣，则很容易在并发峰值、缓存失效、重放重试与异步动账之间踩进一连串资损隐患：

1. **只存总计数无法实现单据级幂等**：网络重试引发两次冻结时，裸 `INCRBYFLOAT` 会把同一笔请求重复扣减两次；取消或超期释放时也无法确认该请求是否真的占过额度。
2. **Redis Cluster 跨槽报错**：明细 `Hash`、占用合计与可用额度基线分散在不同分片，单条 Lua 脚本无法原子读写多键，直接抛出 `CROSSSLOT`。
3. **可用基线变更与并发冻结竞态超放**：账本侧正在执行调额、扣款或授信失效（写 DB 尚未刷新 Redis 基线），交易侧仍拿着旧 `avail` 快照放行新请求，形成“超额透支窗口”。
4. **缓存冷启动或淘汰引发击穿与 Fail-Open**：`avail` 键因重启、淘汰或误删缺失时，若回源无单飞保护会瞬间打垮账本库；若异常降级放行（Fail-Open），更会直接放大资损。
5. **动账与释放顺序错乱**：在正式扣款尚未落库成功前就提前释放占用，新请求立刻抢占同一笔可用额度，引发“账面扣了两次、可用只够一次”的超扣。
6. **总计数与明细长期漂移、终态滞留冻结**：释放消息丢失或进程崩溃后，已失败/已取消的请求永远挂在占用 `Hash` 里吃光账户额度；浮点数累加也会产生 `0.0000000000001` 的精度毛刺。

本文提炼自一套生产级跨服务额度预占用与异步动账架构，抽象为完全通用的 **`trade-service`（实时预占）+ `ledger-service`（事务动账与对账）+ Redis Cluster 同槽三键契约** 设计模型。文中所有服务名、键前缀、字段与示例均已完成去业务化与脱敏处理。

> [!NOTE]
> 本文聚焦**交易前置实时预占用与跨服务异步动账协同**，与站内《多时间轴不可变账本与瀑布流扣减引擎设计》（聚焦关系型数据库账本内核与纯函数扣减）及《分布式多维配额准入控制》（聚焦 API QPS/日配额限流）互补。

---

## 1. 设计目标与整体架构

整套架构围绕五条硬性不变量设计：

- **同槽原子性**：同一账户的冻结明细、占用合计与可用基线落在 Redis Cluster 同一 Hash Slot，所有状态变迁均通过单次 Lua 脚本完成。
- **宁可短暂多占、绝不提前放行**：扣款必须落库成功后再释放占用；回源异常或基线缺失一律 **Fail-Closed** 拦截。
- **读并发最大化、读写严格互斥**：同账户多笔交易冻结之间只持共享读锁（靠 Lua 串行原子执行），账务侧动账/调额/对账持独占写锁，隔离基线重算窗口。
- **跨服务职责解耦**：`trade-service` 不直接写账本余额与流水；`ledger-service` 不在受理热路径上承接同步冻结请求。
- **漂移可收敛、终态必回收**：允许极小概率的异步滞留与缓存刷新失败，但通过独立定时对账任务按分片游标自动释放终态冻结并校准计数漂移。

```mermaid
flowchart LR
    subgraph Client["外部调用方"]
        REQ["请求受理 / 改额 / 取消"]
    end

    subgraph Trade["trade-service（实时预占）"]
        RESERVE["ReserveHoldService"]
        LOADER["AccountBalanceLoader\n(SET NX 单飞懒加载)"]
        RELEASER["AfterCommitReleaser\n(取消/失败本地释放)"]
    end

    subgraph Redis["Redis Cluster（同槽 {accountId}）"]
        AVAIL["avail:{id}\n可用基线"]
        TOTAL["reserve-total:{id}\n占用合计"]
        HASH["reserve:{id}\nHash(reqId → amount)"]
        LOCK["acct-lock:{id}\nRedisson RReadWriteLock"]
        STATUS["acct-status:{id}\n启用状态"]
    end

    subgraph Ledger["ledger-service（强一致账本）"]
        MOVE["LedgerMovementService\n(写锁 + 本地事务 + Outbox)"]
        CONSUMER["TradeEventConsumer\n(dedup_key 幂等入账)"]
        RECON["ReserveReconcileJob\n(分片游标对账自愈)"]
    end

    REQ --> RESERVE
    RESERVE -->|1. 校验状态| STATUS
    RESERVE -->|2. 持共享读锁| LOCK
    RESERVE -->|3. 执行 Lua 原语| HASH
    RESERVE -.->|基线缺失触发| LOADER
    LOADER -.->|回源查询| MOVE
    RESERVE -->|4. 上游失败/取消| RELEASER
    RELEASER -->|幂等 HDEL + 扣减| HASH
    Trade -->|5. 终态 Outbox/MQ 事件| CONSUMER
    CONSUMER --> MOVE
    MOVE -->|持独占写锁 + 事务提交后重算| AVAIL
    MOVE -->|落库成功后幂等释放| HASH
    RECON -->|写锁内重算 avail / 校准 total| Redis
    RECON -->|分批回查终态| Trade
```

---

## 2. Redis Cluster 同槽三键契约

### 2.1 数据结构拆分与职责

按账户 ID 构造同槽 Hash Tag `{accountId}`，将状态拆为“**热点读快照 + O(1) 聚合计数 + 单据级幂等明细**”三键，配合锁与账户状态键：

| Key 模板（脱敏） | Redis 类型 | 内容语义 | 同槽标签 | 核心用途 |
| --- | --- | --- | --- | --- |
| `app:ledger:avail:{accountId}` | String（纯数字文本） | 可用基线 = 预存余额 + 可用授信（不含占用） | `{accountId}` | 账本侧重算覆盖写入；交易侧只读对比 |
| `app:ledger:reserve-total:{accountId}` | String（纯数字文本） | 当前在途占用总额汇总 | `{accountId}` | 让 Lua 以 `O(1)` 完成额度判断，免扫 Hash |
| `app:ledger:reserve:{accountId}` | Hash | `requestId → amount` 逐单明细 | `{accountId}` | 幂等判定、精准差额调整、对账校准事实源 |
| `app:ledger:acct-status:{accountId}` | String | 账户启用状态（如 `0` 启用 / `1` 停用） | 非必需 | 受理前置快速拦停冻结账户 |
| `app:ledger:acct-lock:{accountId}` | Redisson RWLock | 账户级读写锁 | 非必需 | 隔离“写 DB + 刷基线”与“读基线 + 冻结”窗口 |

> [!TIP]
> **为什么既要 `reserve:{id}` 明细又要 `reserve-total:{id}` 合计？**
> 若只维护 Hash，每次冻结都需要 `HVALS` 全表求和，活跃单据达上千笔时会退化为 `O(N)` 阻塞 Redis 主线程；若只维护总计数，又丧失了单据级幂等与异常排查能力。双结构组合以每次 `HSET`/`HDEL` 多一条 `O(1)` 计数更新的极低代价，同时获得 **`O(1)` 判定**与**可校准事实源**。

### 2.2 键构造统一契约

两个服务必须共享同一份 `ReserveRedisKeys` 常量工具（通常放在公共 API 或契约模块中），严禁各自手写字符串拼接：

```java
public final class ReserveRedisKeys {

    private static final String PREFIX_LOCK = "app:ledger:acct-lock:";
    private static final String PREFIX_AVAIL = "app:ledger:avail:";
    private static final String PREFIX_RESERVE_TOTAL = "app:ledger:reserve-total:";
    private static final String PREFIX_RESERVE = "app:ledger:reserve:";
    private static final String PREFIX_STATUS = "app:ledger:acct-status:";

    private ReserveRedisKeys() {
    }

    private static String hashTag(Long accountId) {
        return "{" + accountId + "}";
    }

    public static String avail(Long accountId) {
        return PREFIX_AVAIL + hashTag(accountId);
    }

    public static String reserveTotal(Long accountId) {
        return PREFIX_RESERVE_TOTAL + hashTag(accountId);
    }

    public static String reserveMap(Long accountId) {
        return PREFIX_RESERVE + hashTag(accountId);
    }

    public static String accountLock(Long accountId) {
        return PREFIX_LOCK + accountId;
    }

    public static String accountStatus(Long accountId) {
        return PREFIX_STATUS + accountId;
    }
}
```

> [!WARNING]
> 若账务侧在 Lua 中使用 `INCRBYFLOAT`，`avail` 与 `reserve-total` 必须是**纯数字字符串**（使用 `BigDecimal.toPlainString()` 写入，避免 `1E+5` 科学计数法或 JSON 双引号包裹），否则 Redis 会返回 `value is not a valid float` 错误。

---

## 3. 三段原子 Lua 原语设计

核心预占用操作抽象为 **冻结（`freezeIfEnough`）**、**差额调整（`adjustIfPresent`）**、**释放（`release`）** 三个原语，通过精确的整数返回码表达业务语义与异常边界：

| 返回码 | `freezeIfEnough` 语义 | `adjustIfPresent` 语义 | 调用方处理策略 |
| --- | --- | --- | --- |
| `1` | 首次冻结成功 | 调整成功（含归零删除）或目标值未变 | 放行后续流程，记录观测日志 |
| `0` | 该 `requestId` 已冻结（幂等命中） | 请求当前未冻结（拒绝“死灰复燃”） | 幂等成功，不重复累计 |
| `-1` | `avail` 基线缺失（Fail-Closed） | 调增时 `avail` 基线缺失 | 触发单飞懒加载后重试一次，仍缺失则拒单 |
| `-2` | 可用额度不足 | 调增差额超出剩余可用额度 | 直接返回业务拒单（不重试） |
| `-3` | `reserve-total` 缺失但明细 Hash 非空 | 调增时 `reserve-total` 缺失 | 视为数据异常立即拒单并告警，交由对账修复 |

### 3.1 原子冻结：`freezeIfEnough`

```lua
-- KEYS[1]: reserve:{accountId}       (Hash: requestId -> amount)
-- KEYS[2]: reserve-total:{accountId} (String: total reserved)
-- KEYS[3]: avail:{accountId}         (String: available baseline)
-- ARGV[1]: requestId
-- ARGV[2]: amount (plain decimal string, >= 0)

-- 1. 单据级幂等：已冻结直接返回 0，绝不重复叠加总计数
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then
    return 0
end

-- 2. 基线缺失：Fail-Closed，交由上层触发单飞懒加载
local avail = redis.call('GET', KEYS[3])
if not avail then
    return -1
end

-- 3. 异常保护：总计数丢失但明细非空时，禁止当作 0 继续放行！
local occupied = redis.call('GET', KEYS[2])
if not occupied then
    if redis.call('HLEN', KEYS[1]) > 0 then
        return -3
    end
    occupied = '0'
end

-- 4. 额度判定与原子写入
if tonumber(avail) - tonumber(occupied) < tonumber(ARGV[2]) then
    return -2
end

redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
redis.call('INCRBYFLOAT', KEYS[2], ARGV[2])
return 1
```

这里最容易被忽视的是第 3 步的**“反空值误判守卫”**：如果 `reserve-total` 因故障或人工误删丢失，但 `reserve` Hash 里仍躺着 50 笔未结单据，若盲目将 `occupied` 当作 `0`，会瞬间让全部已占额度失效并放行双倍透支。通过 `HLEN > 0` 返回 `-3` 强制 Fail-Closed，是高可靠设计的点睛之笔。

### 3.2 原子差额调整：`adjustIfPresent`

当上游在受理后动态变更数量或价格（如确认最终计费额）时，直接“先释放再冻结”会制造中间态并发漏洞（被其他请求抢走额度）。更稳妥的方式是**只计算并增减差额 `diff = target - current`**：

```lua
-- KEYS[1]: reserve:{accountId}
-- KEYS[2]: reserve-total:{accountId}
-- KEYS[3]: avail:{accountId}
-- ARGV[1]: requestId
-- ARGV[2]: targetAmount

local current = redis.call('HGET', KEYS[1], ARGV[1])
if not current then
    -- 仅对已存在冻结记录生效，避免已释放请求被并发延迟指令重新冻结
    return 0
end

local target = tonumber(ARGV[2])
local diff = target - tonumber(current)
if diff == 0 then
    return 1
end

-- 调增才校验可用额度；调减无需校验（允许账面已接近上限时正常降额）
if diff > 0 then
    local avail = redis.call('GET', KEYS[3])
    if not avail then
        return -1
    end
    local occupied = redis.call('GET', KEYS[2])
    if not occupied then
        return -3
    end
    if tonumber(avail) - tonumber(occupied) < diff then
        return -2
    end
end

if target <= 0 then
    redis.call('HDEL', KEYS[1], ARGV[1])
else
    redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
end
redis.call('INCRBYFLOAT', KEYS[2], tostring(diff))
return 1
```

注意两个细节：
- `target <= 0` 时直接 `HDEL`，防止 Hash 中残留值为 `0` 的僵尸条目。
- 调减分支不校验 `avail`，否则当账户恰好因调额进入负可用态时，正常的“减少占用”反而会被拒掉，导致越错越死。

### 3.3 原子幂等释放：`release`

```lua
-- KEYS[1]: reserve:{accountId}
-- KEYS[2]: reserve-total:{accountId}
-- ARGV[1]: requestId

local amt = redis.call('HGET', KEYS[1], ARGV[1])
if amt and redis.call('HDEL', KEYS[1], ARGV[1]) == 1 then
    redis.call('INCRBYFLOAT', KEYS[2], '-' .. amt)
end
return 1
```

只有 `HGET` 取到金额且 `HDEL` 真实删除了 `1` 条记录时才扣减总计数，保证任意次数的并发/重复释放都严格幂等。

> [!CAUTION]
> **精度漂移与 `INCRBYFLOAT` 的取舍**：Redis `INCRBYFLOAT` 内部使用双精度（或 `long double`）浮点运算，经过数百万次增减后会出现如 `0.00000000000014` 或 `-1.1e-13` 的微小尾差，可能导致 `avail - occupied < amount` 在刚好相等时误拒。新项目落地时**强烈建议将金额统一乘以 100（按分存储）改用整数 `INCRBY`**，彻底消除浮点尾差；若历史契约已采用十进制字符串，则需在 Lua 中增加极小容差（如 `1e-6`）或依赖周期对账覆盖重写 `reserve-total`。

---

## 4. 跨服务并发协同：共享读锁 + 独占写锁

很多人会疑惑：“既然 Lua 已经原子了，为什么还需要 Redisson 读写锁？”

答案在于**跨数据库与 Redis 的复合操作窗口**。试想没有读写锁时发生如下时序：

```mermaid
sequenceDiagram
    autonumber
    participant L as ledger-service (动账)
    participant DB as MySQL (账本库)
    participant R as Redis
    participant T as trade-service (新请求)

    L->>DB: 1. 扣款 100 元（avail 从 100 变为 0）
    DB-->>L: 2. 事务已提交，正准备刷 Redis
    Note over L,R: 此时 DB=0，Redis avail 仍=100！
    T->>R: 3. 并发冻结 80 元，Lua 读取 avail=100 通过
    L->>R: 4. SET avail = 0
    Note over R: 结果：账户真实可用=0，却放行了 80 元新冻结！
```

引入按账户粒度的 `RReadWriteLock` 后，读写两侧形成清晰的并发分层：

| 操作方与场景 | 锁模式 | 并发特性 | 持锁范围 |
| --- | --- | --- | --- |
| `trade-service` 冻结 / 差额调整 | **共享读锁**（`readLock`） | 同账户多笔交易**可并行**，靠单槽 Lua 串行原子执行 | 覆盖 Lua 执行 + 必要的懒加载重试 |
| `ledger-service` 扣款 / 入账 / 调额 / 授信生效失效 | **独占写锁**（`writeLock`） | 与同账户所有冻结、调整及其他写操作**互斥** | 覆盖整个数据库事务提交 + `avail` 刷新 |
| `ledger-service` 对账任务校准 `avail` / `reserve-total` | **独占写锁**（`writeLock`） | 与交易侧冻结/调整互斥，避免覆盖在途变更 | 仅覆盖读 DB 重算 + 读 Hash 求和 + 写回 Redis |
| 取消 / 失败 / 扣款后 `release` | **无锁**（仅依赖 Lua 幂等） | 释放只增不减可用额度，即使略晚生效也是保守方向 | 单次 Lua 原子调用 |

### 4.1 事务感知写锁与回调注册顺序陷阱

`ledger-service` 在 `@Transactional` 方法内应通过事务感知锁管理器获取写锁（事务提交/回滚后自动释放，避免锁先于 DB 提交释放）：

```java
@Transactional(rollbackFor = Exception.class)
public Long debit(MovementCommand command) {
    // 1. 先注册事务同步锁（必须在业务同步回调之前明确释放顺序！）
    txLockManager.acquireWrite(
            List.of(ReserveRedisKeys.accountLock(command.getAccountId())),
            Duration.ofSeconds(lockWaitSeconds));

    // 2. 持写锁执行纯函数扣减与流水落库（dedup_key 唯一索引防重）
    Long flowId = appendDebitFlowAndUpdateBalances(command);
    if (flowId != null) {
        // 3. 注意：若此处再注册 afterCommit 刷新 avail，务必确保其在解锁之前执行！
        refreshAvailAfterCommit(command.getAccountId(), command.getNewBalance());
    }
    return flowId;
}
```

> [!CAUTION]
> **源码级隐蔽竞态：Spring `TransactionSynchronization` 回调顺序！**
> Spring 按 `Ordered`（默认 `LOWEST_PRECEDENCE`）以及**注册先后顺序**触发 `afterCommit()` / `afterCompletion()`。如果 `txLockManager.acquireWrite(...)` 在 `afterCompletion` 中解锁，而 `refreshAvailAfterCommit(...)` 在 `afterCommit` 中刷新 Redis，由于 Spring 总是**先执行完所有 `afterCommit`，再执行 `afterCompletion`**，顺序是安全的；
> **但如果两者都挂在 `afterCompletion` 或 `afterCommit` 且未显式指定 `getOrder()`**，先注册的解锁逻辑极可能**早于** `SET avail` 执行，重新撕开超放窗口！最佳实践是：显式让 `refreshAvail` 的 `Ordered` 值小于解锁回调（例如 `refreshAvail` 放 `afterCommit`，解锁放 `afterCompletion` 且设最低优先级），并做好写失败兜底日志与指标告警。

### 4.2 读锁包裹下的 `avail` 异常与懒加载流程

`trade-service` 执行冻结的完整编排：

```java
public Long freeze(Long accountId, String requestId, BigDecimal amount) {
    if (accountId == null) {
        return null; // 未开通额度池的调用方直接跳过
    }
    // 1. 快速前置状态校验（停用账户直接拦停）
    statusReader.requireEnabled(accountId);
    BigDecimal normalized = amount.setScale(2, RoundingMode.HALF_UP);

    // 2. 持账户共享读锁，允许多笔并发请求进入，由 Lua 串行原子执行
    return lockService.withAccountReadLock(accountId, () -> {
        Long result = executeFreezeLua(accountId, requestId, normalized);
        if (result == ReserveHoldRedis.AVAIL_MISSING) {
            // 3. 单飞懒加载回源 ledger-service，并仅重试一次
            statusReader.loadAvailable(accountId);
            result = executeFreezeLua(accountId, requestId, normalized);
        }
        if (result == null) {
            throw new BizException("额度预占用执行失败，请重试");
        }
        if (result == ReserveHoldRedis.AVAIL_MISSING) {
            throw new BizException("账户可用额度暂不可用，请稍后重试");
        }
        if (result == ReserveHoldRedis.INSUFFICIENT) {
            throw new BizException("可用额度不足，无法受理");
        }
        if (result == ReserveHoldRedis.TOTAL_MISSING) {
            throw new BizException("账户占用汇总异常，已拦截等待校准");
        }
        if (result != ReserveHoldRedis.OK && result != ReserveHoldRedis.ALREADY_FROZEN) {
            throw new BizException("额度预占用失败，请重试");
        }
        return accountId;
    });
}
```

---

## 5. Fail-Closed 单飞懒加载设计

当 `avail:{accountId}` 因冷启动、节点主从切换或内存淘汰而缺失时，如果放任上百个并发请求同时打向 `ledger-service` 的 DB 接口，极易触发缓存击穿雪崩。标准做法是 **短 TTL 单飞互斥锁 + Double-Check + 短退避轮询**：

```java
public BigDecimal loadAvailable(Long accountId) {
    String cached = readAvail(accountId);
    if (cached != null) {
        return parseDecimal(cached);
    }

    String lockKey = "app:trade:avail-load:" + accountId;
    String ownerToken = UUID.randomUUID().toString();
    boolean acquired = Boolean.TRUE.equals(
            stringRedisTemplate.opsForValue().setIfAbsent(lockKey, ownerToken, Duration.ofSeconds(5)));

    if (!acquired) {
        // 其他线程/实例正在回源：短暂等待其回填（如最多 5 次 × 50ms），超时则 Fail-Closed
        return waitForAvailable(accountId, 5, 50L);
    }

    try {
        // Double-Check：持锁后再次确认，避免刚被前一个持锁者填好又重复回源
        cached = readAvail(accountId);
        if (cached != null) {
            return parseDecimal(cached);
        }
        AccountStatusView row = queryLedgerBatchStatus(accountId);
        if (!ENABLED.equals(row.status())) {
            writeStatus(accountId, row.status());
            throw new BizException("账户已停用，无法受理");
        }
        if (row.availableAmount() == null) {
            throw new BizException("账户可用额度暂不可用");
        }
        writeAvail(accountId, row.availableAmount());
        writeStatus(accountId, row.status());
        return row.availableAmount();
    } finally {
        // 生产改进：使用 Lua 校验 ownerToken 后再 DEL，防止长 GC 后误删他人加载锁
        releaseLoadLockSafely(lockKey, ownerToken);
    }
}
```

> [!WARNING]
> **两个极易踩中的小陷阱**：
> 1. **误删加载锁**：若 `finally` 中直接调用无条件的 `stringRedisTemplate.delete(lockKey)`，一旦持锁实例因 Full GC 停顿超过 `5s` TTL，锁会自动过期并被 B 获取，A 恢复后 `delete` 就会把 B 的锁误删。必须用 `ownerToken` + Lua 比较删除。
> 2. **读锁内的无界等待风险**：懒加载是在**共享读锁**内部触发的，如果回源 RPC 没有严格短超时（建议 `connect=500ms / read=1500ms`），会拖住该账户的独占写锁等待者，甚至超过写锁的 `waitSeconds` 导致动账失败。因此回源接口应为极轻量的批量主键点查，并配置严格超时。

---

## 6. 全链路生命周期与异常解耦边界

整个额度生命周期横跨同步入口与异步事件，必须遵守严格的先后顺序：

```mermaid
stateDiagram-v2
    [*] --> Frozen: 前置冻结 (freezeIfEnough=1)
    Frozen --> Frozen: 重复请求 (幂等=0) / 差额调整 (adjustIfPresent)
    Frozen --> ReleasedLocal: 上游失败 / 建单失败 / 用户取消\n(事务提交后本地幂等释放)
    Frozen --> PendingDebit: 业务成功，写 Outbox 投递 MQ
    PendingDebit --> Debited: ledger-service 独立事务落流水\n(dedup_key 唯一索引防重)
    Debited --> ReleasedAfterDebit: 扣款落库成功后释放占用\n(若失败则交由对账任务释放)
    PendingDebit --> ReconciledRelease: 事件滞留或丢失\n对账回查已终态后释放
    ReleasedLocal --> [*]
    ReleasedAfterDebit --> [*]
    ReconciledRelease --> [*]
```

关键边界规则：

1. **建单前置冻结，失败补偿解冻**：`生成 requestId → 冻结 → 调用外部上游/落单`。只要外部步骤或落库失败，必须在编排层补偿调用 `release`（且保证在 DB 事务提交或确认失败后再执行，防止回滚后仍占用或提前释放）。
2. **消费端“先入账、后释放”，不包跨流水大事务**：一笔请求可能产生主费用、附加费等多条流水，每条流水在 `ledger-service` 内部单独开启事务并以 `(account_id, trade_type, direction, dedup_key)` 唯一约束幂等防重；**所有扣款落库成功后才执行 `release`**。即使最后释放 Redis 时网络超时，也只是短暂多占，不会造成重复扣款或可用额度虚增。
3. **取消/失败双路径兜底**：请求取消或上游处理失败时由 `trade-service` 在事务提交后（`afterCommit`）本地触发 `release`；不再强依赖消费端订阅另一条独立取消队列，极端失败场景统一交给周期对账 Job 收敛。
4. **“先释放后重试”的语义保护**：由于释放是异步发生的，当 `trade-service` 已经收到终态成功但 `ledger-service` 尚未消费扣款事件时，若对账任务过早回查到 `SUCCEEDED` 就立即释放占用，会造成**“动账尚未落地、占用已经归还”**的短暂透支窗口！下文避坑清单中会给出防误释的修复策略。

---

## 7. 异步分片游标对账与自愈闭环

再严密的在线路径也无法百分之百避免崩溃与网络抖动。`ledger-service` 通过一个低频定时任务（如每 1~5 分钟执行一次）执行两阶段对账校准：

### 7.1 分片游标扫描（禁止 `OFFSET` 深分页）

```java
public void reconcileAll(int shardIndex, int shardTotal) {
    int total = Math.max(1, shardTotal);
    Long lastId = null;
    while (true) {
        List<AccountEntity> accounts = accountMapper.selectList(
                new LambdaQueryWrapper<AccountEntity>()
                        .gt(lastId != null, AccountEntity::getId, lastId)
                        .apply(total > 1, "MOD(id, {0}) = {1}", total, shardIndex)
                        .orderByAsc(AccountEntity::getId)
                        .last("LIMIT " + BATCH_SIZE));
        for (AccountEntity account : accounts) {
            reconcileAccount(account.getId());
        }
        if (accounts.size() < BATCH_SIZE) {
            return;
        }
        lastId = accounts.get(accounts.size() - 1).getId();
    }
}
```

利用主键游标 `id > lastId` + 调度器分片取模 `MOD(id, shardTotal) = shardIndex`，可水平扩展到任意多实例，单批 `500` 条、内存恒定且无深分页退化。

### 7.2 单账户两步校准

1. **终态滞留冻结回收（批查，异常保守保持）**：
   - 读取 `HGETALL reserve:{accountId}` 取出在途 `requestId` 列表。
   - 按 `200` 条分批 RPC 回查 `trade-service` 的单据状态；**若 RPC 超时或失败，立即保留冻结、绝不误释放**。
   - 对已确认处于终态（`FAILED` / `CANCELED` / `SUCCEEDED`）的条目调用幂等 `release`。
   - 对本轮实际成功释放的特定失败单据，异步分批回调上游触发告警/后续动作，**回调异常仅打日志与指标，绝不阻断对账主流程**。
2. **独占写锁内重算基线与总计数校准**：
   - 获取账户独占写锁，重读 DB 余额与生效中的授信记录，重新计算并 `SET avail:{accountId}`。
   - 重新读取 `HGETALL reserve:{accountId}` 并精确求和 `BigDecimal actual`，与 `GET reserve-total:{accountId}` 对比；若存在差异（包括 `reserve-total` 缺失、`INCRBYFLOAT` 浮点尾差或偶发异常漂移），记录 `WARN` 日志并覆盖写回 `actual`，同时上报校准漂移指标 `reserve_total_drift_count`。

---

## 8. 方案权衡对比

| 方案维度 | DB 行锁实时扣减 | 纯 Redis 总计数 `DECR` | 同槽三键 Lua + 读写锁 + 对账（本文） |
| --- | --- | --- | --- |
| 冻结路径延迟 | 高（跨服务 RPC + DB 行锁） | 低（单次 Redis 命令） | 低（本地读锁 + 单次 Lua，约 1~3ms） |
| 单据级幂等与差额调整 | 强（唯一索引） | 无（易重扣/无法改额） | 强（Hash 明细逐单精确维护） |
| Redis Cluster 兼容性 | 不涉及 | 单 Key 天然兼容 | 强（`{accountId}` Hash Tag 保证同槽） |
| 账实一致性窗口 | 强一致 | 弱（动账与缓存无互斥，易超放） | 高可靠（写锁覆盖提交，Fail-Closed） |
| 漂移自愈能力 | 无需 | 无事实源难以校准 | 强（Hash 明细重建总计 + 分片对账） |
| 运维与实现复杂度 | 低 | 低 | 中（需统一 Key 契约与定期观测指标） |

---

## 9. 源码审视与线上避坑清单

在真实工程演进与代码审计中，以下 6 个边界问题最值得提前规避：

1. **终态 `SUCCEEDED` 提前释放窗口**：若 `trade-service` 已将单据置为成功，但异步扣款 MQ 消息尚未被 `ledger-service` 消费入账，此时对账任务回查到 `SUCCEEDED` 就立即 `release`，会引发**“钱未入账、额已释放”**的短期透支漏洞。**修复建议**：对账释放 `SUCCEEDED` 前，先核验 `ledger-service` 本地流水表是否已存在该 `dedup_key` 扣款记录，或仅对“已终态且超过一定保护宽限期（如 `updatedAt < now - 2min`）”且已确认无在途动账事件的条目执行释放；对 `FAILED`/`CANCELED` 则可立即回收。
2. **浮点精度尾差与 `reserve-total` 负值风险**：使用 `INCRBYFLOAT` 长期累加会产生微小负值（如 `-0.00000001`）或正尾差；若释放操作在极端故障重建期间与写入交错出现负值，应在上层监控并依靠周期校准清零，长期建议**迁移至整数分（`×100`）+ `INCRBY`**。
3. **无 `release` 写锁时的“读-算-写”并发**：对账步骤 ② 在独占写锁内求和并覆盖 `reserve-total`，但异步 `release` 并未持读锁——如果在 `HGETALL` 之后、覆盖 `reserve-total` 之前恰好有一笔 `release` 删除了某条 Hash 明细，覆盖写入的 `actual` 会短暂偏大（偏向保守、不会超放），下一轮对账会自动收敛。如果要求零回跳，可让 `release` 也通过极短 Lua 在删除前检查版本号或直接接受保守自愈。
4. **单账户 `reserve:{id}` 大 Key 边界**：当单个超级账户的瞬时在途未结单据达到数万级时，`HGETALL` 会阻塞 Redis 主线程。应监控 `HLEN reserve:{id}` 分位数，超过阈值（如 `2,000`）时改用 `HSCAN` 分批拉取并设置活跃单据上限或缩短超时自动关闭周期。
5. **共享加载锁未校验 `ownerToken`**：单飞回源锁的释放逻辑必须使用 Lua `if GET == token then DEL`，防止慢 GC 导致误删并发线程刚拿到手的锁。
6. **核心可观测性指标建议**：
   - `reserve_lua_result_total{op, result}`：按 `OK`/`ALREADY`/`AVAIL_MISSING`/`INSUFFICIENT`/`TOTAL_MISSING` 分维度计数，`TOTAL_MISSING` 必须配置 `P1` 立即告警。
   - `reserve_avail_lazyload_total{outcome}`：高频触发懒加载通常意味着 Redis 淘汰策略误配（如将无 TTL 的 `avail` 键驱逐）或主从故障切换。
   - `reserve_reconcile_released_total{status}` 与 `reserve_total_drift_count`：持续非零说明在线释放或 MQ 链路存在静默异常。
   - `reserve_lock_timeout_total{mode}`：监控读锁/写锁等待超时，防止某账户热写拖垮受理延迟。

---

## 10. 落地检查清单

- [ ] 两个服务共用同一份 `ReserveRedisKeys`，所有协同 Lua 操作的 Key 均包含 `{accountId}` Hash Tag。
- [ ] `avail` 与 `reserve-total` 统一使用纯数字字符串（或放大 100 倍的整数分）写入，严禁 JSON 引号或科学计数法。
- [ ] `freezeIfEnough` 与 `adjustIfPresent` 均覆盖 `avail` 缺失（`-1`）与 `total` 缺失且明细非空（`-3`）的 Fail-Closed 保护。
- [ ] 账务侧写锁包住 DB 事务提交并严格保证 `SET avail` 先于解锁完成。
- [ ] 懒加载使用短 TTL `SET NX` + Double-Check + `ownerToken` Lua 释放，回源 RPC 设严格短超时。
- [ ] 消费端遵循“先流水落库（唯一 `dedup_key` 防重）、后释放占用”，对账 `SUCCEEDED` 释放前校验已入账或宽限期。
- [ ] 对账任务采用主键游标 + 分片取模扫表，批查异常保持冻结，异步通知失败不阻断主循环。
