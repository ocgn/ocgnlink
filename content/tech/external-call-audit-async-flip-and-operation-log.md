---
title: 双轨审计日志架构设计：外部写调用轨迹隔离、异步失败 CAS 翻转、归一化聚类与管理端操作审计闭环
category: 技术沉淀
tags: [审计日志, 可观测性, ThreadLocal, CAS, 数据脱敏, SpringBoot]
date: 2026-12-31
updated: 2026-12-31
summary: 提炼微服务体系中“外向外部写调用审计”与“内向管理端操作审计”的双轨工程架构，拆解 ThreadLocal 原始报文轨迹与 withoutCapture 防污染作用域、upstreamCalled 与能力不支持异常语义隔离、同步写/异步查单 SUCCESS→SUCCESS_FAIL 单次 CAS 翻转与双事实事件、失败原因 SHA-256 归一化聚类、递归 JSON 脱敏与分批清理任务，以及基于 SpEL 异步捕获和最长前缀匹配的菜单/按钮级操作日志方案。
pinned: false
draft: false
---

# 双轨审计日志架构设计：外部写调用轨迹隔离、异步失败 CAS 翻转、归一化聚类与管理端操作审计闭环

## 背景与痛点

在多上游集成与多角色后台并存的微服务架构中，日志体系往往承担两类截然不同的审计职责：**外向的外部写调用审计**（回答“某笔交易向第三方发了什么真实报文、是否真的发出了请求、异步结果后来是否翻转失败、哪些失败属于同一根因”）与**内向的管理端操作审计**（回答“哪个后台用户在哪个菜单/按钮上触发了哪次变更”）。如果只是简单地打 `log.info(req, resp)` 或套用单一 AOP 切面，很快会撞上六类生产痛点：

1. **内部 DTO 冒充真实线上报文**：外层代码只打印入参对象，看不见底层 HTTP 客户端签名后实际发出的 URL、Headers、脱敏报文、超时阈值与原始 HTTP 状态码，导致对账扯皮时缺乏证据。
2. **辅助请求污染主调用轨迹，或连续调用串用旧响应**：在核心写操作前插入一次“预检查询”（或同一线程循环分页调用上游），如果不隔离作用域或重置响应字段，主调用失败日志里会赫然出现上一次请求的响应体。
3. **未发出请求却被计入上游故障率**：本地参数校验失败、配置缺失或预期内的“上游暂不支持该能力”抛出异常时，若统一写入失败日志并发送告警事实事件，会瞬间污染失败率大盘并触发误告警风暴。
4. **同步受理成功、异步回查失败的口径撕裂**：外部写接口常常同步返回“已受理（HTTP 200）”，数秒或数分钟后通过查单接口才知道真正失败。如果直接改写日志状态却不做 CAS 防并发，或者没有独立的异步翻转事实事件，风控统计会重复计次或永久漏记。
5. **长文本与敏感凭据裸奔、历史日志删不动**：签名、私钥、手机号及嵌套在字符串字段（如 `bizData`）中的 JSON 泄露到日志平台；或者单一 `DELETE FROM call_log WHERE call_time < ?` 引发长事务锁表与主从延迟。
6. **异步操作日志丢失请求上下文**：后台操作审计使用异步线程池落库时，`RequestContextHolder` 与认证 `ThreadLocal` 已清空，无法得知操作人与请求 URI；同时 URL 到菜单/按钮的映射如果无序匹配，通配符规则会抢占精确接口规则。

本文提炼自外部集成适配服务（`integration-adapter-service`）与后台聚合网关（`admin-bff`）的真实实践，拆解一套**双轨并行、语义严谨、可长期留存治理**的审计日志架构。所有服务名、字段名与异常类均已抽象为通用技术模型。

---

## 设计目标与双轨架构全景

### 核心设计原则

- **内外双轨分治**：外向调用审计追求**报文保真、故障语义精准、异步终态可翻转与可聚类统计**；内向操作审计追求**上下文无损异步传递、菜单/按钮级语义对齐与写失败不阻断业务**。
- **审计永不反噬主链路**：日志写库、远程持久化或错误码映射降级异常一律本地捕获留痕，绝不回滚已完成的外部写调用或后台业务操作。
- **失败口径严丝合缝**：严格区分“预期能力边界”“本地前置报错（未出网）”“同步上游失败”与“异步查单翻转失败”四种语义。
- **安全与容量内建**：写入前递归脱敏、定长截断保护字段上限、按时区分批清理控制表体积。

### 双轨架构全景

```text
【轨道 A：外向外部写调用审计（integration-adapter-service）】
  核心写操作入口
      │
      ▼
  ExternalCallLogWriter.executeWithMeta(cfg, ctx, observer, action)
      ├── WireCallTrace.start() ────────────► ThreadLocal<Snapshot>
      │     ├── 辅助预检调用 ──► withoutCapture(...) 暂存并恢复外层快照
      │     └── 真实 HTTP 客户端 ──► captureRequest (重置旧响应 + 递归脱敏)
      │                              captureResponse (status/headers/body/elapsed)
      ├── 捕获 CapabilityUnsupportedException ──► 直接透传，不落失败库、不发预警
      ├── 捕获 RuntimeException ──► 判定 upstreamCalled = hasUpstreamAttempt(trace)
      │     └── TieredCallLogger.logFailure (强制打印完整脱敏报文)
      └── 落库 call_audit_log (Snowflake ID + 截断 + SHA-256 聚类 hash + 6 列错误码)
            └── upstreamCalled == true ──► 发布 syncEventId 事实事件 (isAsyncFlip=false)

  异步查单 / 轮询链路
      │ (命中终态异步失败)
      ▼
  ExternalCallResultFlipService.flipIfAsyncFailed(...)
      └── 单次 CAS UPDATE (WHERE call_result = SUCCESS → SET SUCCESS_FAIL)
            └── updated > 0 ──► 发布 asyncFailEventId 事实事件 (isAsyncFlip=true)

  定时清理任务 CallLogPurgeJob
      └── 显式时区计算 cutoff = 今日 - (N-1)天 00:00 → 循环 DELETE ... LIMIT 5000

─────────────────────────────────────────────────────────────────────────────

【轨道 B：内向管理端操作审计（admin-bff）】
  @OperationLog 注解入口 (请求线程)
      │
      ▼
  SpEL #opReq_url() 在请求线程提前快照 "uri,userId,userName" 存入 logDTO.tag
      │
      ▼ (进入异步线程池，RequestContextHolder 已不可用)
  AdminOperationLogService.createLog(logDTO)
      ├── 解析 tag（缺省时回退同步采集；userId 哨兵值识别采集失败）
      ├── ApiPathMatcher (AntPathMatcher + 规则长度降序最长匹配) 解析菜单/按钮
      └── 远程写入日志存储（捕获全部异常，永不影响主流程返回）
```

### 双轨职责与设计权衡对比

| 维度 | 轨道 A：外向外部写调用审计 | 轨道 B：内向管理端操作审计 |
| --- | --- | --- |
| 触发入口 | 显式门面 `executeWithMeta` 包裹写调用 | 声明式注解 `@OperationLog` + SpEL |
| 上下文载体 | `ThreadLocal<Snapshot>` 捕获底层线协议报文 | SpEL 在请求线程序列化复合字符串写入 `tag` |
| 写入方式 | 同步短插入（强绑定 `callLogId` 供外层回传） | 异步解耦远程落库（不拖慢接口 RT） |
| 终态可变性 | 允许单次 CAS 翻转 `SUCCESS -> SUCCESS_FAIL` | 不可变追加（Append-Only） |
| 异常/缺失策略 | 能力不支持不记失败；未出网不发预警事实 | `userId` 命中哨兵跳过落库；远程写失败仅打 `ERROR` |
| 下游消费 | 错误码治理、失败率预警、根因聚类、排障取证 | 合规审计、操作溯源、按菜单/按钮检索 |

---

## 关键实现与设计拆解

### 1. `ThreadLocal` 线协议轨迹与防污染作用域

`WireCallTrace` 解决的核心问题是**“业务编排层不知道签名后的真实 HTTP 请求，而底层 HTTP 客户端不知道业务单号与审计上下文”**。通过进程内 `ThreadLocal<Snapshot>` 将两层解耦，同时堵住两个高频隐患：

1. **同线程连续调用串用旧响应**：每次调用 `captureRequest(...)` 时，显式把 `responseStatus / responseHeaders / responseParams / elapsedMs` 全部清为 `null`。否则分页循环或重试中第 2 次请求发生连接超时时，失败日志会错误带上第 1 次成功的响应体。
2. **辅助预检请求覆盖主调用报文**：例如核心提交前需要顺带调一次元数据/快照查询，将其包进 `withoutCapture(...)`——先摘除并暂存外层 `Snapshot`，在 `finally` 中原样放回，确保审计日志只保留主写操作的报文。

```java
/**
 * 进程内线协议调用轨迹暂存：记录真实 HTTP 请求/响应，并隔离辅助请求与连续调用状态。
 */
public final class WireCallTrace {

    private static final ThreadLocal<Snapshot> TRACE = new ThreadLocal<>();

    private WireCallTrace() {}

    public static void start() { TRACE.set(new Snapshot()); }
    public static Snapshot current() { return TRACE.get(); }
    public static void clear() { TRACE.remove(); }

    /**
     * 临时暂停轨迹捕获（如主调用前执行辅助查询），防止辅助报文覆盖主调用审计记录。
     */
    public static <T> T withoutCapture(Supplier<T> action) {
        Snapshot previous = TRACE.get();
        if (previous == null) {
            return action.get();
        }
        TRACE.remove();
        try {
            return action.get();
        } finally {
            TRACE.set(previous);
        }
    }

    public static void captureRequest(OperationType op, String url, String rawBody, Long timeoutMs) {
        Snapshot s = TRACE.get();
        if (s == null) return;
        s.operation = op;
        s.requestUrl = url;
        s.requestParams = maskForLog(rawBody); // 采集瞬间即脱敏，避免明文驻留内存与日志
        s.timeoutMs = timeoutMs;
        // 关键防御：连续多次调用时清空上一跳响应，杜绝超时日志串用旧响应
        s.responseStatus = null;
        s.responseHeaders = null;
        s.responseParams = null;
        s.elapsedMs = null;
    }

    /**
     * 递归脱敏 JSON（包括嵌套在字符串字段如 bizData/payload 中的 JSON 文本）。
     */
    public static String maskForLog(String body) {
        if (body == null || body.isBlank()) return body;
        try {
            JSONObject json = JSONUtil.parseObj(body);
            maskAccountField(json, "account");
            maskAccountField(json, "app_key");
            maskAccountField(json, "merchantCode");
            replaceIfPresent(json, "sign", "***");
            replaceIfPresent(json, "signMsg", "***");
            replaceIfPresent(json, "verifyInfo", "***");
            replaceIfPresent(json, "userInfo", "***");
            if (json.containsKey("mobile")) {
                json.set("mobile", maskMobile(json.getStr("mobile")));
            }
            if (json.containsKey("bizData")) {
                String nested = json.getStr("bizData");
                if (nested != null && !nested.isBlank()) {
                    json.set("bizData", maskForLog(nested));
                }
            }
            return json.toString();
        } catch (Exception ex) {
            // 非 JSON（如表单或纯文本错误页）安全降级原样返回，不中断主链路
            return body;
        }
    }
}
```

> [!TIP]
> 递归脱敏时要留意**非标准 JSON 表单**或**嵌套层级恶意过深**的边界：在真实生产网关中，建议增加最大递归深度保护（如 `depth <= 4`）并对 `application/x-www-form-urlencoded` 同步做正则键值脱敏，避免签名与密钥漏网。

### 2. 语义隔离的统一写审计门面与分级日志策略

`ExternalCallLogWriter` 通过泛型包装 `executeWithMeta` 同时返回 `(value, callLogId, upstreamCalled)`，并支持传入 `AtomicBoolean upstreamCalledObserver`——这样即便内部抛出 `RuntimeException` 向上传播，调用方依然能精确得知**请求到底有没有发出过本机**：

```java
public record LoggedExecution<T>(T value, Long callLogId, boolean upstreamCalled) {}

public <T> LoggedExecution<T> executeWithMeta(ProviderConfig cfg, CallContext ctx,
        AtomicBoolean upstreamCalledObserver, Supplier<T> action) {
    LocalDateTime callTime = LocalDateTime.now(clock);
    long startedAt = System.currentTimeMillis();
    OperationType op = resolveOperation(ctx.getCallType());
    WireCallTrace.start();
    try {
        T response = action.get();
        WireCallTrace.Snapshot trace = WireCallTrace.current();
        if (upstreamCalledObserver != null) {
            upstreamCalledObserver.set(true);
        }
        // 分级策略：核心写操作与查单成功也输出完整脱敏报文；普通读同步仅失败输出
        TieredCallLogger.logSuccessIfRequired(cfg, op, ctx.getBizKey(),
                ctx.getRequestPayload(), trace, response, System.currentTimeMillis() - startedAt);
        Long logId = writeAndPublish(ctx, callTime, CallResult.SUCCESS, trace, response, null, true);
        return new LoggedExecution<>(response, logId, true);
    } catch (CapabilityUnsupportedException unsupported) {
        // 预期内的能力边界：严禁写报错表、严禁计入失败率与预警事件
        throw unsupported;
    } catch (RuntimeException ex) {
        WireCallTrace.Snapshot trace = WireCallTrace.current();
        TieredCallLogger.logFailure(cfg, op, ctx.getBizKey(),
                ctx.getRequestPayload(), trace, ex, System.currentTimeMillis() - startedAt);
        boolean upstreamCalled = trace != null
                && (hasText(trace.getRequestUrl()) || hasText(trace.getResponseParams()));
        if (upstreamCalledObserver != null) {
            upstreamCalledObserver.set(upstreamCalled);
        }
        writeAndPublish(ctx, callTime, CallResult.FAILED, trace, null, ex, upstreamCalled);
        throw ex;
    } finally {
        WireCallTrace.clear();
    }
}
```

#### 分级日志输出策略与“无轨迹兜底”

为了同时兼顾排障取证与磁盘/采集成本，日志输出器采用分层矩阵：

| 调用类型 | 成功时 | 失败 / 异常时 | 额外保护 |
| --- | --- | --- | --- |
| 核心写操作（创建/确认/取消/冲正） | 强制输出完整脱敏请求与响应 | 强制输出完整脱敏请求与响应 | 区分“已映射标准码”与“原始上游码”双列输出 |
| 状态查询 / 被动回调 | 强制输出完整脱敏请求与响应 | 强制输出完整脱敏请求与响应 | 携带 `elapsedMs` 与 `timeoutMs` |
| 常规高频只读同步 | 静默（仅聚合指标） | 强制输出完整脱敏请求与响应 | — |
| 绕过门面直调底层客户端 | — | `logDirectFailureIfUntraced()` 兜底 | 仅当 `WireCallTrace.current() == null` 时触发，防重复刷屏 |

此外，在落库时统一对字段长度进行硬截断防护（`requestUrl <= 512`、`requestParams <= 20_000`、`responseParams <= 20_000`、`failReason <= 1_024`），防止单条超大响应撑爆 MySQL 行大小或引发事务回滚丢审计。

### 3. 同步写与异步查单的单次 CAS 翻转及双事实事件

很多第三方写接口是异步终态模型：同步返回 `200 OK / ACCEPTED`，审计表先记为 `SUCCESS`；后续主动查单或轮询发现其实处理失败。此时严禁覆盖成普通 `FAILED`（会丢失“它曾经同步返回成功”的排障线索），而应引入独立终态枚举 `SUCCESS_FAIL` 并通过**单次 CAS 更新**收敛：

```java
// 1. 查询目标记录：取最近一条处于 SUCCESS 或 SUCCESS_FAIL 的对应写调用
CallAuditLog target = findFlipTarget(bizKey, providerId, CALL_TYPE_SUBMIT);
if (target == null || !CallResult.SUCCESS.equalsCode(target.getCallResult())) {
    return; // 已翻转或不存在，幂等返回
}

// 2. 匹配标准错误码快照（规则缓存或匹配器异常时降级 NONE，不阻断结果翻转）
CallErrorMeta errorMeta = matchAsyncError(driver, failCode, failMessage);
String failReasonHash = FailReasonHash.of(rawFailReason);
LocalDateTime asyncFailTime = LocalDateTime.now(clock);

// 3. 单次 CAS：仅允许 SUCCESS -> SUCCESS_FAIL，杜绝并发查单重复翻转与重复发预警
int updated = callLogMapper.update(null, new LambdaUpdateWrapper<CallAuditLog>()
        .eq(CallAuditLog::getId, target.getId())
        .eq(CallAuditLog::getBizKey, bizKey)
        .eq(CallAuditLog::getProviderId, providerId)
        .eq(CallAuditLog::getCallType, CALL_TYPE_SUBMIT)
        .eq(CallAuditLog::getCallResult, CallResult.SUCCESS.getCode())
        .set(CallAuditLog::getCallResult, CallResult.SUCCESS_FAIL.getCode())
        .set(CallAuditLog::getFailReason, truncate(rawFailReason, 1024))
        .set(CallAuditLog::getFailReasonHash, failReasonHash)
        .set(CallAuditLog::getOriginalErrorCode, errorMeta.originalErrorCode())
        .set(CallAuditLog::getMappedStandardCode, errorMeta.mappedStandardCode())
        .set(CallAuditLog::getMatchedRuleId, errorMeta.matchedRuleId())
        .set(CallAuditLog::getMappingSource, errorMeta.mappingSource())
        .set(CallAuditLog::getUpdatedAt, asyncFailTime));

// 4. 仅 CAS 抢占成功者发送异步翻转事实事件（使用与同步事件正交的 eventId）
if (updated > 0) {
    factPublisher.publish(CallFactEventFactory.fromAsyncFlip(
            target, storedFailReason, failReasonHash, asyncFailTime, errorMeta));
}
```

这里的两个精妙设计值得单独强调：

- **双命名空间幂等 `eventId`**：同步落库事件用 `syncEventId(callLogId)`（`isAsyncFlip=false`），异步翻转事件用 `asyncFailEventId(callLogId)`（`isAsyncFlip=true`），两者对应同一条 `callLogId` 却不会在下游消费去重时互相吞噬，同时又能准确统计“同步成功率”与“最终出结果成功率”。
- **6 列标准错误码快照与 `NONE` 严格边界**：仅当匹配来源属于有效规则（`CODE_RULE`、`KEYWORD_RULE`、`FALLBACK`）时才记录映射后的标准码与 `matchedRuleId`；其余情况统一降级为 `SOURCE_NONE` 且保留截断后的 `originalErrorCode`（最多 64 字符），绝不把未映射噪音写入标准码维度。

### 4. 失败原因归一化聚类 Hash

在排障大盘按“失败原因 Top N”聚合时，若直接对 `fail_reason` 原文做 `GROUP BY`，长文本索引昂贵，且首尾空白、换行或连续空格差异会拆出重复分组。同时，空白/缺失原因若直接哈希空串，容易与其他异常口径混淆：

```java
/**
 * 失败原因归一化 SHA-256 摘要：仅用于聚类分组，空原因统一收口为固定占位文案。
 */
public final class FailReasonHash {

    public static final String UNKNOWN_REASON = "未返回失败原因";

    public static String of(String reason) {
        String normalized = (reason == null || reason.isBlank())
                ? UNKNOWN_REASON
                : reason.trim().replaceAll("\\s+", " ");
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] bytes = digest.digest(normalized.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(bytes.length * 2);
            for (byte b : bytes) {
                hex.append(String.format("%02x", b));
            }
            return hex.toString(); // 固定 64 位小写十六进制，便于建索引与精确分组
        } catch (NoSuchAlgorithmException ex) {
            throw new IllegalStateException("SHA-256 不可用", ex);
        }
    }
}
```

> [!NOTE]
> 如果上游返回原因中夹带动态订单号、时间戳或流水号（如 `request 202612310001 timeout`），单纯折叠空白仍会导致基数爆炸；实际按需可在聚类哈希前增加可选的“动态 ID 占位替换”，同时保持 `fail_reason` 原文列完整可查。

### 5. 显式时区分批留存清理任务

外部调用审计表体量增长最快（每笔请求动辄数 KB 报文）。清理任务采用**滚动保留期 + 显式时区边界 + 有界批删循环**：

```java
private static final ZoneId DEFAULT_ZONE = ZoneId.of("Asia/Shanghai");
private static final int RETENTION_DAYS = 30;
private static final int BATCH_SIZE = 5000;

@ScheduledJob("callLogPurge")
public void purge() {
    // 保留最近 30 个自然日（含当日）：cutoff 取今日减去 (30 - 1) 天零点
    LocalDateTime cutoff = LocalDate.now(DEFAULT_ZONE)
            .minusDays(RETENTION_DAYS - 1L)
            .atStartOfDay();
    long deleted = 0L;
    int rows;
    do {
        // SQL: DELETE FROM call_audit_log WHERE call_time < #{cutoff} ORDER BY id LIMIT #{limit}
        rows = callLogMapper.deleteBefore(cutoff, BATCH_SIZE);
        deleted += rows;
    } while (rows >= BATCH_SIZE);
    log.info("调用日志清理完成 cutoff={} deleted={}", cutoff, deleted);
}
```

采用 `do ... while (rows >= BATCH_SIZE)` 搭配 `call_time` 索引，每次删除 5000 行立即提交短事务，避免一次性删除百万行导致 undo log 膨胀、锁升级与主从复制尖峰。

### 6. 管理端操作审计：异步上下文快照与最长前缀匹配

内向管理端日志采用注解驱动异步落库（`IOperationLogGetService` 风格），重点解决两个容易踩坑的细节：

1. **在请求线程完成上下文快照，避免异步线程丢 `ThreadLocal`**：通过自定义 SpEL 函数（如 `#opReq_url()`）在主线程拦截注解参数时，立即把 `requestURI,userId,userName` 拼为复合字符串存入 `logDTO.tag`；异步消费者优先解析 `tag`（兼容旧格式才回退同步读取），并用哨兵值（如 `USER_ID_SENTINEL = "0"`）显式区分“未能获取用户 ID”（直接跳过并打 `WARN`）。
2. **URL 到菜单/按钮映射使用“模式长度降序”**：避免宽泛规则（如 `/admin/config/**`）比精确规则（如 `/admin/config/export`）先命中而张冠李戴：

```java
public final class ApiPathMatcher {

    private static final AntPathMatcher MATCHER = new AntPathMatcher();

    public static Optional<ApiMatchResult> match(Collection<ApiMapping> mappings, String requestUrl) {
        if (mappings == null || requestUrl == null || requestUrl.isBlank()) {
            return Optional.empty();
        }
        int queryIdx = requestUrl.indexOf('?');
        String path = (queryIdx >= 0 ? requestUrl.substring(0, queryIdx) : requestUrl).trim();
        return mappings.stream()
                .filter(m -> m != null && m.getApiPath() != null && !m.getApiPath().isBlank())
                .filter(m -> MATCHER.match(m.getApiPath().trim(), path))
                // 按模式文本长度降序，优先命中更具体的接口定义
                .sorted(Comparator.comparingInt(m -> -m.getApiPath().trim().length()))
                .map(ApiMatchResult::new)
                .findFirst();
    }
}
```

3. **写入解耦与姓名延迟关联**：操作日志写入时只持久化 `operatorId` 与 `operatorName`，真实姓名等易变展示信息在查询时按 `userId` 批量关联 IAM 服务；远程写入日志存储失败仅打印 `ERROR` 日志并返回，**绝不阻断或回滚业务主流程**。

---

## 方案权衡与线上避坑

### 关键设计权衡

| 决策点 | 常见简化做法 | 本文方案 | 收益与代价 |
| --- | --- | --- | --- |
| 报文采集位置 | 拦截器/AOP 打印业务 DTO | `ThreadLocal<Snapshot>` 下沉至 HTTP 层 | 能拿到真实签名报文与状态码；需警惕线程复用清理与辅助调用隔离 |
| 异步失败回写 | 直接把 `SUCCESS` 覆盖成 `FAILED` | 独立 `SUCCESS_FAIL` + 单次 CAS | 保留同步受理事实且防重复告警；需下游识别三态结果 |
| 失败聚类字段 | 对原文 `GROUP BY` | SHA-256 归一化摘要列 | 定长 64 位索引稳定高效；动态参数仍需额外掩码规则 |
| 后台操作日志人员姓名 | 写入时冗余快照真实姓名 | 仅存 ID/账号，查询时关联 IAM | 改名后展示一致；查询多一次轻量批量 RPC |
| 历史日志清理 | 每日一次无界 `DELETE` | 显式时区 + `LIMIT 5000` 循环短事务 | 平滑控制主从延迟与锁开销；单表极大时需结合分区 `DROP PARTITION` 演进 |

### 线上高频避坑清单

- [x] **坑 1：忘记在 `finally` 中调用 `WireCallTrace.clear()`**。Tomcat/Netty 复用工作线程后，下一个请求会串读上一请求的 `Snapshot`，甚至造成跨租户报文泄露。
- [x] **坑 2：同线程多跳 HTTP 调用未重置上一跳响应**。第 1 次成功、第 2 次建连超时，若未在 `captureRequest` 清空 `response*`，超时日志里会误记录第 1 次的 HTTP 200 响应。
- [x] **坑 3：主调用前插入预检查询未包 `withoutCapture`**。导致审计日志里的 `request_url` 与 `request_params` 记录成辅助查询接口，关键写操作证据丢失。
- [x] **坑 4：把本地前置校验或“能力未实现”异常写进失败率预警**。必须显式跳过 `CapabilityUnsupportedException`，并依据 `hasUpstreamAttempt(trace)` 输出 `upstreamCalled` 标记，防止未出网报错拉低上游 SLA。
- [x] **坑 5：异步查单翻转未带 `eq(call_result, SUCCESS)` CAS 条件**。并发定时任务重复查单会反复触发 `SUCCESS_FAIL` 翻转并连发多条重复告警事件。
- [x] **坑 6：SpEL 拼接复合上下文遇到 `userName` 或 `uri` 含逗号**。使用 `split(",", 3)` 至少保护了最后一段不被截断，但更稳妥的做法是改用结构化 JSON 或不会出现在路径中的分隔符（如 `\u001F`），并显式校验空值哨兵与真实合法 ID 的边界。
- [x] **坑 7：清理任务依赖容器默认 UTC 时区**。凌晨 0 点跑批时若容器是 UTC，会误删或少删整整 8 小时的数据；务必显式绑定业务时区（如 `ZoneId.of("Asia/Shanghai")`）。

---

## 落地自检清单

1. 外向写调用是否同时记录了“真实线协议报文（已脱敏）”与“是否真正出网（`upstreamCalled`）”？
2. 是否对所有预期内的能力边界异常做了失败率与预警隔离？
3. 异步终态翻转是否使用了带前置状态条件的单次 CAS 更新，且只在 `updated > 0` 时发送独立 `eventId` 事实事件？
4. 所有 `ThreadLocal` 轨迹是否在 `finally` 中严格清理，辅助查询是否通过 `withoutCapture` 隔离？
5. 历史审计表是否具备显式时区 + 有界批删（或按月分区淘汰）的自动化留存闭环？
