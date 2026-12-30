---
title: Spring Cloud Gateway 统一安全网关：多身份域鉴权、HMAC 防重放签名与可信上下文透传
category: 技术沉淀
tags: [Gateway, 安全鉴权, HMAC, WebFlux, Redis, 微服务]
date: 2026-12-30
updated: 2026-12-30
summary: 基于 Spring Cloud Gateway（WebFlux）实践，拆解多身份域统一入口鉴权、HMAC-SHA256 先验签后占 nonce 防重放、可信代理链客户端 IP 归一化、Fail-Closed/Fail-Open 分级容错以及跨服务上下文透传设计。
---

# Spring Cloud Gateway 统一安全网关：多身份域鉴权、HMAC 防重放签名与可信上下文透传

在微服务架构演进到“内部管理台 + 外部合作门户 + 开放 API”多端并存的阶段后，认证与安全逻辑很容易在各个 BFF 和服务中重复实现、口径漂移。一旦某个下游接口漏配校验或盲目信任客户端传入的 `X-User-Id`、`X-Forwarded-For` 请求头，就会立刻演变成越权或限流绕过漏洞。

本文提炼自生产级响应式网关（`app-gateway`）与公共安全模块（`app-common-auth`、`app-common-web`）的工程实践，系统拆解一套可直接复用的 **统一入口清洗 → 多身份域鉴权 → HMAC 防重放签名 → 可信客户端 IP 解析 → 跨服务用户上下文透传** 方案。文中所有模块名、路径、前缀与配置均已抽象脱敏。

## 1. 背景与痛点

微服务入口缺乏统一安全基线时，通常会出现以下 6 类结构性痛点：

- **身份头可被伪造**：若网关只做路由转发而未清洗外部传入的 `X-User-Id`、`X-Portal-Account-Id` 等内部头，攻击者可在匿名接口或漏校验路径上直接冒充任意身份。
- **多端用户域（Realm）相互耦合**：内部运营账号与外部合作方账号的 Token 密钥、受众（Audience）、会话有效期与禁用即时性要求完全不同，混用一套校验器容易引发跨端 Token 串用。
- **无状态 JWT 难以即时踢下线**：纯 JWT 校验无法在用户登出、密码重置、权限变更或账号停用后立刻让旧 Token 失效。
- **防重放与限流口径失真**：
  - 时间戳允许前后偏移但 `nonce` TTL 只留单窗口，导致未来时间戳请求在窗口尾端仍可重放；
  - 盲目读取 `X-Forwarded-For` 首段 IP，客户端伪造一个头即可绕过登录频控。
- **响应式链路误用阻塞操作或响应重复提交**：在 Netty EventLoop 上调用阻塞式 Redis 客户端会导致吞吐骤降；异常处理放在下游链之后，可能在下发部分响应后重复写入错误 JSON。
- **故障策略“一刀切”**：把“会话/签名校验”与“登录 IP 限流”统一设为降级放行（Fail-Open）或统一拒绝（Fail-Closed），要么留下安全敞口，要么因非核心组件抖动拖垮全站登录。

## 2. 设计目标与整体架构

### 2.1 核心设计目标

| 目标 | 工程准则 |
| --- | --- |
| **单一信任边界** | 所有外部流量在网关完成清洗与校验；下游服务不重复解析 JWT，只信任内网网关注入的头 |
| **多 Realm 强隔离** | 不同身份域使用独立的签发者（`issuer`）、密钥（`secret`）、受众（`audience`）与 Redis 状态前缀 |
| **全程非阻塞** | 网关侧 Redis 访问一律采用 `ReactiveStringRedisTemplate`，严禁在 EventLoop 阻塞等待 |
| **显式故障分级** | 验签、nonce、会话与账号状态校验采用 **Fail-Closed**；辅助性的 IP 登录限流采用 **Fail-Open** |
| **入口口径唯一** | 路径、方法与可信客户端 IP 只在入口解析一次，同时服务于下游透传与限流 key |

### 2.2 网关过滤器执行链

```text
客户端请求
   │
   ▼
[order = HIGHEST_PRECEDENCE]      TraceIdResponseWebFilter
   │  └─ 从链路追踪上下文读取 TraceId，写入响应头 X-Trace-Id（排除 "N/A"）
   ▼
[order = HIGHEST_PRECEDENCE + 1]  CorsPreflightLogFilter
   │  └─ 独立记录预检请求，便于排查浏览器跨域异常
   ▼
[order = HIGHEST_PRECEDENCE + 10] GatewayAuthFilter（统一入口鉴权）
   │  1. 解析可信客户端 IP（ClientIpResolver，基于可信代理 CIDR 从右向左剥离）
   │  2. 清洗客户端伪造的身份头 + X-Forwarded-For / X-Real-IP，重写入可信 IP
   │  3. OPTIONS 预检请求直接放行（不进入签名 / Token 分支）
   │  4. 含 /internal/ 的内部路径直接返回 404（仅允许服务间内网直连）
   │  5. 命中登录路径 → LoginRateLimitGuard（Redis 异常时 Fail-Open）
   │  6. RequestSignVerifier（HMAC-SHA256 验签 + 时间窗 + 先验签后占 nonce）
   │  7. 按路径前缀分流身份域：
   │       ├─ /portal/**  → PortalTokenVerifier（JWT + 并行查账号状态/authVersion/会话）
   │       └─ 其他路径     → GatewayTokenVerifier（JWT + 查活跃会话）
   │  8. 校验阶段集中 onErrorResume（Fail-Closed）；全部通过后再进入下游链
   │  9. 注入可信身份头 → 路由转发 → doFinally 记录 routeId / targetUri / status / signal
   ▼
下游服务（app-common-web）
   │  ├─ UserContextFilter：解析 X-User-* 写入 ThreadLocal，finally 清理
   │  └─ UserHeaderFeignRequestInterceptor：服务间 RPC 自动透传 X-User-*
   ▼
业务服务（demo-service / admin-bff / partner-bff）
```

> [!IMPORTANT]
> **过滤器顺序严禁复用相同 `order` 值。** `GatewayOrderConstants` 中为链路追踪、预检日志与入口鉴权显式拉开间距（`+0`、`+1`、`+10`），确保 `X-Trace-Id` 在下游开始写响应前必定已就绪，同时预留中间扩展槽位。

## 3. 关键实现与配置拆解

### 3.1 入口清洗、阶段隔离与失败关闭

在 `GatewayAuthFilter` 中，有三个容易被忽略却极其关键的设计细节：

1. **统一剥离不可信请求头**：将所有身份域可能注入的头列成常量白名单（`IDENTITY_HEADERS`），连同 `X-Forwarded-For` 与 `X-Real-IP` 在入口第一步统一移除，再写入网关自行解析出的可信 `clientIp`。即使请求最终命中了匿名接口或 OPTIONS，伪造头也绝不会漏向下游。
2. **明确阻断 `/internal/` 路径**：微服务内部 RPC 端点往往跳过外部鉴权，仅依靠网络边界保护。网关入口对包含 `/internal/` 片段的请求直接短路返回 `404`（而非 `403`，避免暴露内部路径存在性）。
3. **校验阶段与下游调用阶段解耦**：`onErrorResume` 仅包裹 `verifyRequest(...)`，确保一旦下游已经开始刷出响应流，不会因异常处理二次调用 `response.writeWith(...)` 报错。

```java
/**
 * 网关统一入口鉴权过滤器（抽象示例）。
 * 固定执行顺序：清洗身份头 -> OPTIONS 放行 -> 内部路径拦截 -> 登录限流 -> 验签 -> 分域鉴权 -> 注入可信头。
 */
@Component
@RequiredArgsConstructor
public class GatewayAuthFilter implements GlobalFilter, Ordered {

    private static final List<String> IDENTITY_HEADERS = List.of(
            InternalUserHeaders.USER_ID, InternalUserHeaders.USERNAME, InternalUserHeaders.SESSION_ID,
            PortalHeaders.ACCOUNT_ID, PortalHeaders.USERNAME,
            PortalHeaders.TENANT_ID, PortalHeaders.ROLE, PortalHeaders.SESSION_ID);

    private final RequestSignVerifier signVerifier;
    private final GatewayTokenVerifier tokenVerifier;
    private final PortalTokenVerifier portalTokenVerifier;
    private final ClientIpResolver clientIpResolver;
    private final LoginRateLimitGuard loginRateLimitGuard;
    private final GatewayResponseWriter responseWriter;

    @Override
    public Mono<Void> filter(ServerWebExchange exchange, GatewayFilterChain chain) {
        ServerHttpRequest request = exchange.getRequest();
        String path = request.getPath().pathWithinApplication().value();
        String clientIp = clientIpResolver.resolve(request);
        ServerWebExchange sanitized = sanitize(exchange, clientIp);

        if (HttpMethod.OPTIONS.equals(request.getMethod())) {
            return chain.filter(sanitized);
        }
        if (path.contains(GatewayConstants.INTERNAL_PATH_SEGMENT)) {
            sanitized.getResponse().setStatusCode(HttpStatus.NOT_FOUND);
            return sanitized.getResponse().setComplete();
        }
        Mono<Boolean> rateLimit = GatewayConstants.LOGIN_PATH.equals(path)
                ? loginRateLimitGuard.allow(clientIp)
                : Mono.just(true);
        return rateLimit.flatMap(allowed -> {
            if (!Boolean.TRUE.equals(allowed)) {
                return responseWriter.write(sanitized, ResponseCode.LOGIN_RATE_LIMITED);
            }
            return authenticate(sanitized, chain, path, clientIp);
        });
    }

    private Mono<Void> authenticate(ServerWebExchange exchange, GatewayFilterChain chain,
                                    String path, String clientIp) {
        // 异常兜底仅覆盖校验阶段，避免下游响应已提交后重复写响应体
        return verifyRequest(exchange.getRequest(), path)
                .onErrorResume(ex -> Mono.just(AuthResult.reject(ResponseCode.SYSTEM_ERROR)))
                .flatMap(result -> result.allowed()
                        ? proceed(exchange, chain, path, clientIp, result)
                        : responseWriter.write(exchange, result.code(), result.message()));
    }

    private ServerWebExchange sanitize(ServerWebExchange exchange, String clientIp) {
        ServerHttpRequest mutated = exchange.getRequest().mutate()
                .headers(headers -> {
                    IDENTITY_HEADERS.forEach(headers::remove);
                    headers.remove(GatewayConstants.FORWARDED_FOR_HEADER);
                    headers.remove(GatewayConstants.REAL_IP_HEADER);
                    headers.set(GatewayConstants.FORWARDED_FOR_HEADER, clientIp);
                })
                .build();
        return exchange.mutate().request(mutated).build();
    }

    @Override
    public int getOrder() {
        return GatewayOrderConstants.AUTH;
    }
}
```

### 3.2 HMAC-SHA256 请求防重放签名

需要明确一个安全边界：**请求签名只证明“请求来自受控调用方且未被篡改/重放”，不能替代用户登录态 Token。** 因此网关将签名校验置于 Token 校验之前，形成纵深防御。

签名校验器中有 5 个核心工程约束：

1. **规范化待签串（Canonical String）**：包含 `appId`、`timestamp`、`nonce`、`method`、`rawPath` 与按 key/value 字典序排列后的 `query` 参数，保证前端 JS/TS 与后端 Java 计算口径完全一致；`rawPath` 使用网关收到的原始路径，避免解码差异。
2. **长度与输入防护**：限制 `nonce` 最大长度（如 `128`），防止恶意客户端用超大请求头打爆 Redis 内存。
3. **常量时间比较**：使用 `MessageDigest.isEqual(...)` 对比期望签名与传入签名，消除字符串 `equals` 逐字节提前返回带来的时序侧信道风险。
4. **先验签、后占用 `nonce`**：如果先写 Redis 再验签，攻击者可以用随机伪造签名提前污染或消耗合法调用方的 `nonce`。
5. **`nonce` TTL 必须取时钟偏移窗口的 2 倍**：假设允许客户端与服务端时钟偏差 `±Δ`（例如 `300s`），则携带未来时间戳 `now + Δ` 的请求在 `2Δ` 后才真正脱离有效窗口。如果 `nonce` TTL 只设 `Δ`，攻击者就能在过期瞬间重放同一请求。

```java
public Mono<VerifyResult> verify(ServerHttpRequest request) {
    if (skip(request)) {
        return Mono.just(VerifyResult.allow());
    }
    String appId = header(request, SignHeaders.APP_ID);
    String timestampText = header(request, SignHeaders.TIMESTAMP);
    String nonce = header(request, SignHeaders.NONCE);
    String sign = header(request, SignHeaders.SIGN);
    if (!StringUtils.hasText(appId) || !StringUtils.hasText(timestampText)
            || !StringUtils.hasText(nonce) || !StringUtils.hasText(sign)) {
        return Mono.just(VerifyResult.reject(ResponseCode.SIGN_MISSING));
    }
    if (nonce.length() > MAX_NONCE_LENGTH) {
        return Mono.just(VerifyResult.reject(ResponseCode.SIGN_INVALID));
    }
    String secret = properties.getApps().get(appId);
    if (!StringUtils.hasText(secret)) {
        return Mono.just(VerifyResult.reject(ResponseCode.SIGN_APP_INVALID));
    }
    long timestamp;
    try {
        timestamp = Long.parseLong(timestampText);
    } catch (NumberFormatException ex) {
        return Mono.just(VerifyResult.reject(ResponseCode.SIGN_INVALID));
    }
    long allowedMillis = Math.max(1L, properties.getAllowedClockSkewSeconds()) * 1000L;
    if (Math.abs(clock.millis() - timestamp) > allowedMillis) {
        return Mono.just(VerifyResult.reject(ResponseCode.SIGN_EXPIRED));
    }
    String expected = hmacSha256Hex(secret, canonical(appId, timestamp, nonce, request));
    // 常量时间比对，避免时序侧信道
    if (!MessageDigest.isEqual(
            expected.getBytes(StandardCharsets.UTF_8),
            sign.getBytes(StandardCharsets.UTF_8))) {
        return Mono.just(VerifyResult.reject(ResponseCode.SIGN_INVALID));
    }
    // 允许前后各偏移一个窗口，nonce 必须保留两个窗口
    return reserveNonce(appId, nonce, allowedMillis * 2);
}

private Mono<VerifyResult> reserveNonce(String appId, String nonce, long ttlMillis) {
    if (redisTemplate == null) {
        // 无法确认唯一性时必须失败关闭
        return Mono.just(VerifyResult.reject(ResponseCode.SYSTEM_ERROR));
    }
    String key = "app:gateway:sign:nonce:" + appId + ':' + nonce;
    return redisTemplate.opsForValue()
            .setIfAbsent(key, "1", Duration.ofMillis(ttlMillis))
            .map(reserved -> Boolean.TRUE.equals(reserved)
                    ? VerifyResult.allow()
                    : VerifyResult.reject(ResponseCode.SIGN_NONCE_REUSED))
            .onErrorResume(ex -> Mono.just(VerifyResult.reject(ResponseCode.SYSTEM_ERROR)));
}

static String canonical(String appId, long timestamp, String nonce, ServerHttpRequest request) {
    String query = request.getQueryParams().entrySet().stream()
            .sorted(Map.Entry.comparingByKey())
            .flatMap(entry -> entry.getValue().stream()
                    .filter(StringUtils::hasLength)
                    .sorted(Comparator.naturalOrder())
                    .map(value -> entry.getKey() + "=" + value))
            .reduce((l, r) -> l + "&" + r)
            .orElse("");
    return "appId=" + appId + '\n'
            + "timestamp=" + timestamp + '\n'
            + "nonce=" + nonce + '\n'
            + "method=" + request.getMethod().name() + '\n'
            + "path=" + request.getURI().getRawPath() + '\n'
            + "query=" + query;
}
```

### 3.3 多身份域 JWT + Redis 状态即时吊销

为兼顾 JWT 的自包含扩展性与“登出/改密/停用立即生效”的强管控要求，采用 **“无状态签名校验 + 轻量 Redis 状态校验”** 的混合模型：

- **内部管理域（`GatewayTokenVerifier`）**：校验 JWT 签名/签发者/过期时间后，执行 `redisTemplate.hasKey("app:auth:session:" + sessionId)`。登出或 refresh 轮换时删除该 key，旧 Token 立刻失效。同时区分“强制登录路径”与“可匿名路径（但带了 Token 仍解析透传）”。
- **外部合作门户域（`PortalTokenVerifier`）**：除了会话 key 外，还需要感知账号停用与权限版本变更（`authVersion`）。通过 `Mono.zip` **并行查询**账号状态与会话存在性，仅消耗 1 次 Redis RTT：

```java
// 账号状态（status:authVersion）与会话状态相互独立，并行读取减少一次网络往返
return Mono.zip(
        loadAccountState(payload.getAccountId()).defaultIfEmpty(INACTIVE_STATE),
        isSessionActive(payload.getSessionId()).defaultIfEmpty(false))
        .map(tuple -> evaluate(path, payload, tuple.getT1(), tuple.getT2()));
```

判定顺序遵循严格收缩：

1. `state.status() != ACTIVE_STATUS`（含 key 缺失、格式损坏、读取异常、账号被停用）→ 拒绝；
2. `!payload.getAuthVersion().equals(state.authVersion())`（密码重置、角色收权时递增版本号）→ 拒绝，实现**全端旧 Token 一键失效**；
3. `!sessionActive`（单会话登出或踢线）→ 拒绝。

> [!WARNING]
> **切勿在鉴权失败日志中打印原始 Token 或 `AccessTokenException` 堆栈**（某些 JWT 解析库异常消息可能携带凭据片段）。只记录脱敏后的 `path`、`accountId`/`sessionId`、`reason` 与业务错误码即可。

### 3.4 可信代理链客户端 IP 归一化

很多团队写限流或风控日志时直接取 `X-Forwarded-For.split(",")[0]`，这是经典漏洞：客户端只需自带请求头 `X-Forwarded-For: 192.0.2.10`，就能每次伪造不同来源 IP 绕过限流。

正确算法（`ClientIpResolver`）遵循两条铁律：

1. **只有当 TCP 直连对端 IP 命中可信代理白名单（支持精确 IP 与 IPv4 CIDR）时，才信任 `X-Forwarded-For`**；默认配置为空，即不信任任何代理，直接使用 TCP 对端 IP。
2. **从右往左逆序扫描代理链**，取**第一个不在可信代理列表内**的 IP 作为真实客户端 IP（因为越靠右的 hop 越晚由己方负载均衡/Ingress 追加，客户端无法伪造）。

同时在进入限流 key 之前必须完成地址归一化，避免同一 IP 变出多种字符串形态绕过计数：

- 剥离 IPv6 方括号（`[2001:db8::1]`）与 Zone ID（`fe80::1%eth0`）；
- 剥离 IPv4 映射前缀（`::ffff:192.0.2.1` → `192.0.2.1`）；
- 剥离 IPv4 附带端口（`192.0.2.1:54321` → `192.0.2.1`）；
- 全部转小写，非法或缺失统一兜底返回 `"unknown"`，避免限流 key 拼出 `null`。

### 3.5 响应输出安全与响应式 Redis 装配坑

- **统一 JSON 输出（`GatewayResponseWriter`）**：拒绝响应统一交由 `ObjectMapper` 序列化，严禁字符串拼接 `message`（避免特殊字符破坏 JSON 或触发注入）。序列化彻底失败时，回退至**不包含任何请求输入**的静态常量 JSON 字符串。
- **响应式 Redis Bean 装配坑**：若公共 Redis Starter 声明的 `@Bean` 返回类型是通用的 `RedisConnectionFactory`，Spring Boot 的响应式自动配置可能无法识别其实际实现类同时实现了 `ReactiveRedisConnectionFactory`，从而跳过创建 `ReactiveStringRedisTemplate`。网关侧需要显式桥接并做 fail-fast 类型断言：

```java
@Configuration
public class GatewayRedisConfiguration {

    @Bean
    @ConditionalOnMissingBean
    public ReactiveStringRedisTemplate reactiveStringRedisTemplate(
            RedisConnectionFactory connectionFactory) {
        if (!(connectionFactory instanceof ReactiveRedisConnectionFactory reactiveFactory)) {
            throw new IllegalStateException("Redis 连接工厂不支持响应式操作，无法启用网关校验");
        }
        return new ReactiveStringRedisTemplate(reactiveFactory);
    }
}
```

### 3.6 下游上下文还原与 Feign 跨服务透传

网关完成校验后，所有下游服务只需依赖 `app-common-web` 即可获得零侵入的身份上下文能力：

1. **入口 Filter（`UserContextFilter extends OncePerRequestFilter`）**：读取网关写入的 `X-User-Id`、`X-Username`、`X-Session-Id`，写入 `CurrentUserHolder`（ThreadLocal），并在 **`finally` 块无条件调用 `clear()`**，防止 Servlet 线程池复用引发跨请求身份串用。
2. **Feign 拦截器（`UserHeaderFeignRequestInterceptor`）**：BFF 调领域服务、或领域服务再调下游服务时，自动从当前 `HttpServletRequest`（优先）或 `CurrentUserHolder`（异步线程/无 RequestAttributes 时兜底）读取用户头并**先 remove 再 header** 覆盖写入下游请求模板。

> [!TIP]
> 在异步线程或定时任务中发起 Feign 调用时，`RequestContextHolder.getRequestAttributes()` 为 `null`；通过优先读请求头、兜底读 `CurrentUserHolder` 的双源取值，可确保上下文在同步与已传播的线程场景下都不会丢失。

### 3.7 脱敏配置示例

```yaml
app:
  gateway:
    # 默认为空（不信任任何代理，直接取 TCP 对端 IP）；上线 Ingress/SLB 后填入真实代理网段
    client-ip:
      trusted-proxies: ${GATEWAY_TRUSTED_PROXIES:<TRUSTED_PROXY_CIDR>}
    sign:
      enabled: ${GATEWAY_SIGN_ENABLED:true}
      # 生产环境严禁开启
      allow-local-debug: false
      allowed-clock-skew-seconds: 300
      apps:
        admin-web: ${GATEWAY_SIGN_ADMIN_SECRET:<APP_SECRET_ADMIN>}
        portal-web: ${GATEWAY_SIGN_PORTAL_SECRET:<APP_SECRET_PORTAL>}
      whitelist-patterns:
        - /actuator/**
        - /swagger-ui/**
        - /open/**
    token:
      enabled: true
      issuer: ${AUTH_JWT_ISSUER:app-iam}
      secret: ${AUTH_JWT_SECRET:<JWT_SECRET_INTERNAL>}
      token-required-patterns:
        - /admin/**
        - /iam/**
      anonymous-patterns:
        - /admin/v1/auth/login
        - /admin/v1/auth/refresh
    portal-token:
      enabled: true
      issuer: ${PORTAL_JWT_ISSUER:app-portal}
      secret: ${PORTAL_JWT_SECRET:<JWT_SECRET_PORTAL>}
      audience: portal-web
      type: portal_access
      session-prefix: "app:portal:auth:session:"
      state-prefix: "app:portal:account-state:"
      token-required-patterns:
        - /portal/**
      anonymous-patterns:
        - /portal/v1/auth/login
```

## 4. 方案权衡与线上避坑

### 4.1 关键设计权衡对比

| 设计维度 | 本文方案 | 备选方案 | 权衡结论 |
| --- | --- | --- | --- |
| **Redis 故障策略** | 验签/会话 **Fail-Closed**；IP 登录限流 **Fail-Open** | 全部 Fail-Open 或全部 Fail-Closed | 认证失效宁可短时拒绝也不能越权放行；IP 限流有账号级锁定兜底，放行优先保可用 |
| **是否将 Request Body 纳入签名** | 仅签 `method + rawPath + sortedQuery` | 连同 Body 哈希一并签名 | WebFlux 读 Body 需缓存缓冲并重写 Decorator，内存放大且冲突文件上传；按接口安全等级选配，管理端配合 HTTPS+登录态性价比更高 |
| **网关与下游身份模型** | 网关集中验签+验 JWT，下游只信内部头 | 每个下游服务各自解析 JWT | 减少重复计算与密钥分发面，但**必须配合内网隔离/NetworkPolicy** 禁止外部直连下游 Pod |
| **JWT 吊销机制** | JWT + Redis 会话/账号版本号（`Mono.zip` 并行读） | 纯无状态短 TTL JWT | 仅多出 1 次 ~0.5ms 的并行 Redis RTT，却换来登出、停用、改密毫秒级生效 |

### 4.2 线上常见避坑清单

- **本地调试豁免严禁信任 HTTP `Host` 头**：若为方便本地 Swagger 联调提供 `allow-local-debug` 开关，切记不要仅凭 `Host: localhost` 放行（该头可被任意伪造），应仅校验 TCP `remoteAddress.getAddress().isLoopbackAddress()`，并在生产配置通过检查脚本强锁 `false`。
- **`INCR` 与 `EXPIRE` 非原子导致永不过期 key**：简单的两步限流（`if (count == 1) expire(...)`）在第一步成功、第二步网络闪断时，会产生一个没有 TTL 的永久计数 key，导致该 IP 被永久限流。更高标准应使用 Redis Lua 脚本或 `SET ... NX EX` 合并成单次原子操作。
- **配置 `trusted-proxies` 过宽等于关闭防伪造**：千万不要把 `0.0.0.0/0` 或公网段配进可信代理列表，否则 `ClientIpResolver` 会一路信任客户端自带的 `X-Forwarded-For`；应仅配置 Ingress Controller / LB 所在的精确内网 CIDR（如 `10.x.x.x/16`）。
- **下游服务暴露 NodePort 或公网 Ingress 旁路**：既然下游服务信任网关注入的 `X-User-*` 头，就必须在 Kubernetes 中通过 NetworkPolicy 或独立网段保证业务 Pod 只接受网关与内网服务流量，杜绝绕过网关直连伪造身份头。
- **网关拒绝响应返回 HTTP 200 还是 401/403**：本文示例按统一包装契约 `R.failed(code, message)` 返回 HTTP 200（前端拦截器按 `R.code` 处理）。若对外对接标准 API 网关或监控平台依赖 HTTP 状态码区分鉴权失败，建议在外部开放路径按标准返回 `401`/`403`/`429`，并同步更新告警规则。
- **多实例时钟同步（NTP）**：开启签名时间窗校验后，必须确认容器宿主机与前端/调用方服务器均已启用 NTP 校时，避免单节点时钟漂移引发偶发 `SIGN_EXPIRED`。

## 5. 落地检查清单

- [ ] 入口已清洗全部身份域请求头及 `X-Forwarded-For` / `X-Real-IP`
- [ ] `/internal/` 路径已在网关短路返回 `404`，且集群层已限制下游 Pod 仅内网可达
- [ ] 签名校验采用常量时间比对、先验签后占 `nonce`，且 `nonce` TTL ≥ `2 × allowedClockSkew`
- [ ] 多身份域使用独立 `issuer`、`secret`、`audience` 与 Redis 前缀，杜绝跨端 Token 串用
- [ ] 验签/会话 Redis 异常执行 Fail-Closed，IP 限流 Redis 异常执行 Fail-Open 并有账号级锁定兜底
- [ ] `allow-local-debug` 在生产环境强制为 `false`，且所有密钥均通过 Secret/配置中心注入
- [ ] `TraceIdResponseWebFilter` 处于最高优先级，且错误日志不记录原始 Token、Secret 与堆栈凭据
- [ ] 下游 `UserContextFilter` 在 `finally` 中严格执行 `ThreadLocal.clear()`，Feign 调用已挂载透传拦截器
