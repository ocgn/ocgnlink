---
title: 分布式多维配额准入控制：同槽 Lua 计数、策略双层校验、跨日目录对账与拒绝聚合落库
category: 技术沉淀
tags: [Redis, Lua, 限流准入, 分布式系统, 一致性, SpringBoot]
date: 2026-12-31
updated: 2026-12-31
summary: 提炼分布式入站配额准入控制实践，拆解 Redis Cluster 同槽哈希多维计数与服务端 TIME 对齐、LuaJ 进程内同源单测、策略下发内容级防伪核验与 Confirmed-ABSENT 哨兵、先计后判失败回滚与拒绝按秒单调最大值聚合落库设计。
---

# 分布式多维配额准入控制：同槽 Lua 计数、策略双层校验、跨日目录对账与拒绝聚合落库

在开放 API 与多租户平台中，入站限流往往不是“单机装个 Guava RateLimiter”就能解决的问题：平台既需要控制**每秒突发流量（QPS）**，又需要限制**自然日配额**，同时还要支持针对子资源（如特定资源 ID）的**滚动时间窗频次统计**、**动态策略热下发**以及**可审计的拒绝记录与去重告警**。

当这些能力落到多副本容器与 Redis Cluster 上时，朴素实现很容易连续撞上时钟漂移、跨槽报错、策略误确认、拒绝丢审计和热键写放大等结构性隐患。本文提炼自一套分布式配额与风控运行时模块（抽象为 `quota-service` 与边缘接入层 `edge-bff`）的工程实践，完整拆解一套可落地的**多维配额准入与拒绝聚合落库**设计。文中所有模块名、Key 前缀、错误码、枚举与字段均已完成去业务化与脱敏抽象。

---

## 1. 背景与痛点

多维配额准入体系在分布式环境下通常会集中踩中以下 6 类痛点：

- **应用节点时钟漂移与跨日割裂**：使用应用实例本地 `LocalDate.now()` 拼装日桶 Key，若不同 Pod 存在数秒钟偏移或时区配置不一致，零点附近会出现“同一秒同时计入昨天与今天”，造成配额双计或漏计。
- **Redis Cluster `CROSSSLOT` 与多命令非原子**：若把秒计数与日计数拆成两个独立 Key，不仅在 Cluster 环境下无法用单条 Lua 脚本原子更新，还会出现“秒维度已加一、日维度写入超时”的半更新状态。
- **策略“假下发”与空值语义混淆**：配置变更若仅凭秒级时间戳 `versionAt` 判定生效，同一秒内连续编辑两次会把旧配额误标为“已生效”；同时，“Redis 查不到策略 Key”混同了“租户确实无自定义策略（走默认额度）”与“策略尚未同步完成”两种截然不同的语义。
- **限流计数故障与审计失败的两难**：Redis 抖动时，盲目放行会把明确配额为 `0`（硬封禁）的租户放穿；而先计数后写拒绝日志时，若日志持久化失败却不回滚计数，就会产生“用户被拒但审计无痕、计数虚高”的裂脑现场。
- **单测与线上脚本两张皮**：单元测试里用 Mock 跳过 Lua 脚本逻辑，导致脚本中的日期计算、字段清理或边界返回类型错误直到上线才暴露。
- **拒绝风暴引发数据库写放大**：某个租户被每秒限流拒绝数千次时，如果每次拒绝都同步 `INSERT` 一条明细，数据库会在限流生效的瞬间反而被审计写入拖垮。

---

## 2. 设计目标与核心思路

围绕“原子准确、失败可控、低写放大、可同源验证”四个目标，整体架构将准入链路拆解为**同槽脚本层、策略解析层、准入回滚层、目录对账层与拒绝聚合层**：

```mermaid
flowchart LR
    REQ["已验签入站请求"] --> POL["QuotaSnapshots 双层策略解析 (15s TTL / 5m 兜底)"]
    POL -->|"策略未知且超时 > 5m"| ERR503["Fail-Closed 返回 42953"]
    POL -->|"Confirmed-ABSENT"| DEFAULT["默认策略 (仅记日累计或默认阈值)"]
    POL -->|"已验证生效策略"| LUA["同槽 Lua: app:quota:counter:{tenantId:endpoint}"]
    LUA -->|"Redis TIME 对齐自然日 + 清理旧秒字段"| EVAL["QuotaDecisionRules 两维矩阵判定"]
    LUA -.->|"异步尽力登记"| IDX["请求日目录 app:quota:req-index:{day}"]
    LUA -.->|"可选子资源统计 (失败隔离)"| SUB["子资源哈希 app:quota:sub:{tenantId:resourceId}"]
    EVAL -->|"放行"| PASS["放行请求"]
    EVAL -->|"超限 (42901/42902/42903)"| JOURNAL["拒绝落库 / 按秒聚合 ZSET"]
    JOURNAL -->|"写入失败"| RB["执行 ROLLBACK Lua 回退本次计数"]
    RB --> ERR503
    JOURNAL -->|"写入成功 (异步解耦)"| NOTICE["通知意向日志 (冷却去重 + 1/2/4m 重试)"]
```

核心设计准则如下：

| 维度 | 核心策略 | 解决的问题 |
| --- | --- | --- |
| 原子计数 | 同一 `tenantId:endpoint` 使用 Hash Tag 落入单槽，单条 Lua 原子维护秒字段与日字段 | 规避 Cluster `CROSSSLOT` 与半更新 |
| 时钟基准 | 脚本内部调用 Redis `TIME` 并结合固定偏移量计算自然日 | 消除多 Pod 时钟漂移与跨日割裂 |
| 语义区分 | 区分 `null`（不限）、`0`（全禁、无 `retryAt`）、正数上限与 `ABSENT` 哨兵 | 杜绝误放行、误封禁与假生效 |
| 故障分级 | 计数故障时正数上限放行且不补数，`0` 上限仍拒绝；策略源超时 > `5m` 拒绝 | 在可用性与安全边界间取得精确平衡 |
| 审计一致性 | 先计后判，拒绝写入失败时执行补偿回滚 Lua 并返回 `42953` | 保证拒绝动作与审计事实一致 |
| 写入削峰 | 拒绝记录按秒聚合仅保留单调最大值，通过 `ZSET` 异步排空已封口秒 | 避免限流峰值反向打垮数据库 |
| 脚本单测 | 抽象 `QuotaCommands`，生产走 Cluster EVAL，单测用 LuaJ 跑**同一份脚本文本** | 消除“Mock 假绿灯” |

---

## 3. 关键实现与配置拆解

### 3.1 Redis Cluster 同槽布局与基于 `TIME` 的自包含日期计算

将所有与“单次准入原子判定”相关的维度收拢到同一个 Redis Hash，通过 `{...}` Hash Tag 强制路由至同一分片槽位。Key 规范统一收敛到共享契约模块（`QuotaKeys`），保证服务端与边缘节点逐字节一致：

| Key 模板 | 类型 | 字段 / 成员结构 | 用途说明 |
| --- | --- | --- | --- |
| `app:quota:policy:{<tenant>:<endpoint>}` | String | 编码后的策略文本或 `__ABSENT__` | 下发后的运行时策略快照 |
| `app:quota:counter:{<tenant>:<endpoint>}` | Hash | `s-field`、`s:<win>:<epoch>`、`d:<yyyy-MM-dd>` | 秒/日共享计数，单槽原子读写 |
| `app:quota:sub:{<tenant>:<resourceId>}` | Hash | `d:<yyyy-MM-dd>`、`w:<windowEpoch>` | 子资源当日与 10 分钟窗口统计 |
| `app:quota:sub-tenant:{<tenant>}` | Hash | `w:<windowEpoch>` | 租户级 10 分钟聚合统计 |
| `app:quota:req-index:{<yyyy-MM-dd>}` | Set | `a␟<tenant>␟<endpoint>` 或 `r␟<tenant>␟<res>` | 当日活跃计数键目录（辅助对账与清理） |
| `app:quota:reject-second:{<tenant>:<endpoint>}:<epoch>` | Hash | 拒绝明细字段 | 同秒拒绝单调最大值聚合桶 |
| `app:quota:reject-pending` | ZSet | `score=<epoch>`, `member=<tenant>␟<endpoint>␟<epoch>` | 全局待落库已封口秒队列 |

> [!TIP]
> 目录成员使用 ASCII 单元分隔符 `\u001f` 而非冒号 `:`，可安全避免 `resourceId` 或标识字符串本身包含冒号导致 `split` 错位。

在 Lua 脚本中，为避免应用端传时间引发漂移，统一读取 `redis.call('TIME')`，再用整数历法公式（Howard Hinnant 算法）直接把偏移后的 Epoch 天数换算成 `YYYY-MM-DD`，且顺手用 `s-field` 指针惰性清理上一秒的旧字段，防止秒级字段无限膨胀：

```lua
-- 共享常量脚本：一次 EVAL 同时推进滚动秒与自然日（只操作 KEYS[1]）
-- ARGV[1]=windowId, ARGV[2]=countSecond('1'/'0'), ARGV[3]=countDay('1'/'0'), ARGV[4]=tzOffsetSeconds
local time = redis.call('TIME')
local epoch = tonumber(time[1])
local offset = tonumber(ARGV[4]) or 0
-- 纯整数历法转换：避免依赖操作系统时区库，确保所有分片输出一致
local days = math.floor((epoch + offset) / 86400)
local z = days + 719468
local era = math.floor(z / 146097)
local doe = z - era * 146097
local yoe = math.floor((doe - math.floor(doe / 1460) + math.floor(doe / 36524) - math.floor(doe / 146096)) / 365)
local y = yoe + era * 400
local doy = doe - (365 * yoe + math.floor(yoe / 4) - math.floor(yoe / 100))
local mp = math.floor((5 * doy + 2) / 153)
local d = doy - math.floor((153 * mp + 2) / 5) + 1
local m = mp + (mp < 10 and 3 or -9)
if m <= 2 then y = y + 1 end
local date = string.format('%04d-%02d-%02d', y, m, d)

local key = KEYS[1]
local second = 0
local day = 0
if ARGV[2] == '1' then
  local field = 's:' .. ARGV[1] .. ':' .. epoch
  local prev = redis.call('HGET', key, 's-field')
  -- 切换至新秒或新窗口时顺手删掉旧秒字段，避免 Hash 长期残留秒键
  if prev and prev ~= field then
    redis.call('HDEL', key, prev)
  end
  redis.call('HSET', key, 's-field', field)
  second = redis.call('HINCRBY', key, field, 1)
end
if ARGV[3] == '1' then
  local field = 'd:' .. date
  day = redis.call('HINCRBY', key, field, 1)
end
return {epoch, second, day, date}
```

与之配对的 `ROLLBACK` 脚本按本次实际计入的维度执行 `-1`，**归零或为负时立即 `HDEL`**，避免残留 `0` 或负值污染 Hash：

```lua
local key = KEYS[1]
if ARGV[4] == '1' then
  local field = 's:' .. ARGV[3] .. ':' .. ARGV[1]
  local left = redis.call('HINCRBY', key, field, -1)
  if left <= 0 then redis.call('HDEL', key, field) end
end
if ARGV[5] == '1' then
  local field = 'd:' .. ARGV[2]
  local left = redis.call('HINCRBY', key, field, -1)
  if left <= 0 then redis.call('HDEL', key, field) end
end
return {1}
```

> [!NOTE]
> `s-field` 只记录“最近一次写入的秒字段”，如果某个秒窗口正好被并发跨秒覆盖，旧秒字段已不再被读到，但滚动日字段 `d:<date>` **绝不在零点自动删除**——它必须等待次日对账入库完成后，通过“比较值未变化再删除（CAS `deleteDayIfUnchanged`）”安全清理，确保跨日统计零丢失。

### 3.2 `QuotaCommands` 抽象与 LuaJ 进程内同源单测

为了保证生产脚本与单测执行的是**同一份字节文本**，将底层执行收敛为极简接口 `QuotaCommands`（仅含 `align`、`setKeys`、`eval` 三个方法），分别提供两套实现：

1. **生产实现（`RedisClusterQuotaCommands`）**：
   - `align` 为空操作，时间完全以集群 `TIME` 为准；
   - `eval` 强制 `numKeys = 1`，把返回结果统一解码为 `List<String>`；
   - `setKeys` 通过 `template.getConnectionFactory().getConnection()` 直接获取底层连接（**避开 `RedisTemplate` 连接代理隐藏 `RedisClusterConnection` 接口的坑**），在集群模式下逐个遍历 `node.isMaster()` 执行 `SCAN(count=500)`，并用 `LinkedHashSet` 去重游标重复项。
2. **进程内实现（`InProcessLuaQuotaCommands`）**：
   - 借助轻量级 JVM Lua 引擎（如 LuaJ）加载同一份脚本常量，将 `redis.call(...)` 映射到并发安全的内存 `Hash`/`Set`/`String` 结构，并通过 `align(epochSecond)` 将脚本内 `TIME` 对齐到测试传入的确定性时刻。

这一设计的最大工程收益是：**跨日闰年边界、回滚归零删字段、去重键过期释放、十进制字符串解析等所有 Lua 逻辑都可以毫秒级跑在 CI 单测中，彻底告别“线上才能测 Lua”。**

### 3.3 策略双层解析、Confirmed-ABSENT 哨兵与内容级核验

在多副本读取限流策略时，如果每次准入都直查数据库会产生巨大压力；如果直接无 TTL 缓存在本地，策略变更又无法生效。工程上采用 **“正缓存 + 过期兜底 + 哨兵语义 + 内容核验”** 四层组合：

```java
// 抽象示例：带有限容错窗口的本地策略快照解析器
public class QuotaSnapshots {

    // 已验证快照最长容错沿用 5 分钟；超过后返回 null 触发 fail-closed
    public static final Duration MAX_AGE = Duration.ofMinutes(5);
    private static final Duration DEFAULT_POSITIVE_TTL = Duration.ofSeconds(15);

    private final ConcurrentHashMap<String, Snapshot> snapshots = new ConcurrentHashMap<>();

    public QuotaPolicy resolve(long tenantId, EndpointEnum endpoint, Instant now, QuotaSource source) {
        String key = tenantId + "|" + endpoint;
        Snapshot cached = snapshots.get(key);
        if (cached != null && !now.isAfter(cached.verifiedAt().plus(DEFAULT_POSITIVE_TTL))) {
            return cached.policy();
        }
        try {
            QuotaPolicy loaded = source.load(tenantId, endpoint, now);
            if (loaded == null || loaded.isKnownAbsent()) {
                // 确认无自定义方案时立即移除旧快照，避免残留旧限额误杀
                snapshots.remove(key);
                return QuotaPolicy.absent();
            }
            snapshots.put(key, new Snapshot(loaded, now));
            return loaded;
        } catch (RuntimeException ex) {
            if (cached != null && !now.isAfter(cached.verifiedAt().plus(MAX_AGE))) {
                return cached.policy();
            }
            // 超出容错窗口严禁降级为“不限额”，交由上层返回 42953
            return null;
        }
    }
}
```

在策略存储（`RedisRateLimitPolicyStore`）与核验环节中，有三个极易忽略却至关重要的细节：

1. **区分“未下发（`null`）”与“已确认无方案（`ABSENT`）”**：无自定义方案的租户写入显式哨兵值 `__ABSENT__`，边缘节点看到哨兵即可直接走默认额度，无需反复穿透回源；同时写入 `ABSENT` 前要二次回读，防止刚下发的新方案被缓存里的旧默认结论覆盖。
2. **内容级发布核验（防同秒修改误确认）**：秒级精度的 `versionAt` 在同秒两次编辑时会发生碰撞，因此确认策略生效时必须同时比对完整内容：

```java
// 抽象示例：不仅核对 planId 与 versionAt，还逐字段核对内容一致性
private boolean matchesPublishedPolicy(PlanResp plan, EndpointLimit limit, PublishedPolicy published) {
    return published != null
            && published.planId() == plan.getId()
            && plan.getVersionAt() != null
            && plan.getVersionAt().equals(published.versionAt())
            && Objects.equals(windowString(plan.getSecondWindowAt()), published.window())
            && Objects.equals(limit.getPerSecond(), published.perSecond())
            && Objects.equals(limit.getPerDay(), published.perDay())
            && limit.isNotifyEnabled() == published.notifyEnabled();
}
```

3. **过期清理使用单键 CAS Lua 删除**：扫描策略全量快照与实际执行清理之间存在时间窗，如果直接 `DEL key`，会把窗口期内刚写入的新方案误删。因此清理脚本必须先比对原值：

```lua
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
```

此外，**存在“待生效（未来时间启动）”方案时不能把当前策略键清理成无方案**；而“生效方案未给当前接口配置上限”时必须视作“不受该方案限制”，不能因缺少策略 Key 误判为 `42953`。

### 3.4 先计后判、判定矩阵与审计回滚闭环

限流判定规则严格分离四种输入语义（`null` / `0` / 正数上限 / 计数不可用）：

| `perSecond` | `perDay` | 计数状态 | 判定结果 | `retryAt` 返回规则 |
| --- | --- | --- | --- | --- |
| `null` | `null` | 任意 | 放行（不限） | `null` |
| `0` | 任意 | 正常或**故障** | 拒绝（硬封禁） | **`null`（不给出重试时刻）** |
| 正数 | 正数 | **故障** | 放行且不补数（告警） | `null` |
| 正数 | `null` | 超秒上限 | 拒绝 `42901` | 下一秒整点（`epoch + 1`） |
| `null` | 正数 | 超日上限 | 拒绝 `42902` | 次日零点（按目标时区） |
| 正数 | 正数 | 同时超限 | 拒绝 `42903` | 取较晚者（次日零点） |

准入流程还包含三条隔离边界：

1. **拒绝记录写入失败必须回滚计数**：如果 `journal.append(row)` 抛出异常，立即依次回滚主计数 `counter.rollback(tick)` 与可选的子资源计数 `subCounter.rollback(subTick)`，对外抛出 `42953`（系统不可用）。
2. **边缘节点拒绝回调幂等去重**：当准入判定在 `edge-bff` 本地完成并异步回调 `quota-service` 落库时，先执行 `REJECT_DEDUP` Lua（`SETNX` + `EXPIRE 300s`），重复回调直接返回成功；**若落库抛错，则立刻执行 `DEL` 释放去重键**，允许上游重试落库。
3. **只计数不限流接口严禁误入准入链路**：如创建终态订单等接口只调用 `record(...)` 推进当日累计，不套用默认限额，且计数故障仅返回 `false` 绝不阻断主请求。
4. **副维度统计与通知绝对不反噬主判定**：子资源 10 分钟窗口统计失败仅记内部告警；通知入队失败也不回滚已经作出的拒绝结论。同时，拒绝明细上的“命中维度、当时请求数、当时阈值”在**触发瞬间冻结落盘**，防止后续修改策略口径时历史记录跟着漂移。

### 3.5 拒绝按秒单调最大值聚合落库与通知解耦

在高并发触发限流时，同一秒可能出现数千条相同 `(tenantId, endpoint)` 的拒绝事件。直接逐条写库会产生严重的写入风暴。因此采用 **“按秒单调最大值 Hash + 全局待落库已封口秒 ZSet”** 模型：

```lua
-- 仅在计数严格变大或键首次创建时覆盖字段，保证同一秒最终落库的是峰值快照
local newSecond = ARGV[2] == '' and -1 or (tonumber(ARGV[2]) or -1)
local newDay = ARGV[4] == '' and -1 or (tonumber(ARGV[4]) or -1)
local curSecond = tonumber(redis.call('HGET', KEYS[1], 'second_count') or '-1') or -1
local curDay = tonumber(redis.call('HGET', KEYS[1], 'day_count') or '-1') or -1
local exists = redis.call('EXISTS', KEYS[1])
if exists == 0 or newSecond > curSecond or newDay > curDay then
  redis.call('HSET', KEYS[1],
    'status_code', ARGV[1], 'second_count', ARGV[2], 'second_limit', ARGV[3],
    'day_count', ARGV[4], 'day_limit', ARGV[5], 'action', ARGV[6],
    'plan_name', ARGV[7], 'tenant_name', ARGV[8], 'limit_dimension', ARGV[9],
    'request_amount', ARGV[10], 'limit_threshold', ARGV[11])
end
redis.call('EXPIRE', KEYS[1], ARGV[12]) -- 例如 600s，留足失败重试时间
return 1
```

写入聚合 Hash 后，同步向 `app:quota:reject-pending` 执行 `ZADD score=epoch, member=tenant␟endpoint␟epoch`。后台定时任务每轮只拉取**已走完的秒**（`closedUntil = nowEpoch - 1`）：

1. 先执行 `ZREMRANGEBYSCORE` 清理超过保留期（例如 `900s`）仍未落库的陈旧成员，防止异常期队列无限膨胀；
2. 分页读取 `ZRANGEBYSCORE` 到期的聚合键并落库；
3. 聚合 Hash 若已过期或缺少必需的 `status_code` 字段，则直接出队丢弃，避免反序列化空指针或死循环重试；
4. 落库成功后原子删除聚合 Hash 并从 `pending` 集合移除成员。

> [!WARNING]
> **Java `Map<byte[], byte[]>` 查找陷阱**：Spring Data Redis 的 `hGetAll` 返回 `Map<byte[], byte[]>`。由于 Java 中 `byte[]` 使用引用相等而非内容相等，**严禁直接构造新的 `new byte[]` 去 `fields.get(...)` 查找字段**。必须先遍历 `entrySet()` 过滤空键并统一解码为 `Map<String, String>`，同时保持写入空串 ↔ 读取还原 `null` 的对称编码。

在告警通知侧，采用独立“通知意向日志（`NoticeIntentJournal`）”解耦发送与拒绝主流程：

- 按 `(tenantId, planId, endpoint, 命中维度位掩码)` 每天每种维度只通知一次（同次同时命中秒与日时合并通知并分别占额）；
- **入队失败不开始冷却**，确保下次触发仍可补记意向；
- 每条待投递意向最多重试 3 次，退避间隔为 `1、2、4 分钟`；
- 多通道通知交接时先**冻结并按固定顺序对齐目标列表**（如个人账号在前、群机器人带 `group:` 前缀在后），若上游回执数量与冻结列表长度不一致则按整单失败逐目标登记，杜绝错位标记。

---

## 4. 方案权衡与线上避坑

### 4.1 关键架构权衡

| 决策点 | 备选方案 | 本文方案 | 取舍说明 |
| --- | --- | --- | --- |
| 计数精度 vs 写开销 | 滑动窗口日志（ZSET 存每次请求时间戳） | 固定自然秒 Hash + `s-field` 指针 | O(1) 内存与时间复杂度，代价是整秒边界理论上允许最高 2 倍瞬时突发 |
| 拒绝落库模型 | 每拒必 `INSERT` / 内存聚合 | Redis 按秒单调最大值聚合 + `pending ZSET` | 削峰显著且多副本结果一致，延迟 1 秒落库（只处理已封口秒） |
| 策略源故障处理 | 全量 Fail-Open / 无缓存直查 | `15s` 正缓存 + `5m` 容错沿用 + 超时 Fail-Closed | 防止短暂抖动雪崩，也杜绝长期失联后以“无限制”裸奔 |
| 计数缓存故障处理 | 全部拒绝 / 全部放行 | 正数上限 Fail-Open 不补数，`0` 上限仍拒绝 | 兼顾可用性与硬封禁红线；不补数避免故障恢复瞬间翻倍误拒 |
| 脚本测试策略 | Mock Redis 返回值 | `QuotaCommands` + LuaJ 同源执行 | 零外部依赖验证真实 Lua 语法与边界；上线前仍需一次真实 Cluster 冒烟 |

### 4.2 线上高频避坑清单

- **避坑 1：目录写入失败不要回滚主计数**。`app:quota:req-index:{day}` 与计数 Hash 不在同一个槽，强行追求双槽原子既违背 Cluster 约束又降低吞吐。目录仅服务于统计与清理，写入失败静默忽略，下次请求会自动补登。
- **避坑 2：不要把“无缓存”当成 `0` 去回填数据库**。读取 `readDay` 时区分 `OptionalInt.empty()`（键不存在/读取失败）与实际值 `0`；否则 Redis 驱逐或重启后，对账任务会把真实有流量的租户覆盖成 `0`。
- **避坑 3：跨节点 `SCAN` 必须绕过代理并去重**。使用 `RedisTemplate` 时先拿到原生连接判断是否属于 `RedisClusterConnection`，再逐主节点扫描并用 `Set` 去重；扫描异常必须向上抛出，防止把“扫不到”误认为“没有过期数据”。
- **避坑 4：严禁在 `SUB_WINDOW_PURGE` 等清理 Lua 中删除日字段或秒字段**。不同粒度的字段生命周期不同：10 分钟窗口字段 `w:*` 按截止时间戳清理，日字段 `d:*` 必须等次日封存对账后 CAS 删除，二者各走各的清理入口。
- **避坑 5：区分“单次超限只记录命中维度”**。即使每次准入同时递增了秒与日两个字段，若仅命中秒超限，拒绝明细中也只填写 `secondCount / secondLimit`，避免报表把正常范围内的日累计误展示为超限原因。

---

## 5. 落地检查清单

- [ ] 所有单次准入相关键是否共享 `{tenantId:endpoint}` Hash Tag，且 Lua 只操作 `KEYS[1]`。
- [ ] Lua 内部是否使用 `redis.call('TIME')` 而非客户端时间戳，且包含 `ROLLBACK` 归零 `HDEL`。
- [ ] 策略存储是否区分 `null`（未同步）与 `__ABSENT__`（确认无策略），清理是否采用比较后删除 Lua。
- [ ] 策略生效确认是否校验完整字段集合而非仅比对秒级 `versionAt`。
- [ ] 计数故障是否保证正数上限放行不补数、`0` 上限继续拒绝；审计写入失败是否触发计数回滚。
- [ ] `reject-pending` ZSet 是否具备保留期裁剪与损坏成员出队保护，且 `hGetAll` 已解码为字符串键 `Map`。
- [ ] 同一份 Lua 脚本文本是否已在 CI 单测中通过跨日、回滚、并发覆盖与边界零值验证。

---

## 小结

一套真正耐用的分布式配额准入系统，难点从来不在 `INCR + EXPIRE` 的三行脚本，而在于**分片约束下的原子建模、故障时的分级语义边界、策略发布的防伪一致性，以及限流风暴下的反压审计落库**。通过同槽 Lua + `TIME` 基准 + `QuotaCommands` 同源单测 + 双层策略哨兵 + 按秒单调最大值聚合这一组轻量而正交的机制，即可在不引入额外重型网关集群的前提下，构建出高准确、可观测、易演进的分布式配额控制底座。
