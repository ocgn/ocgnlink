---
title: 多身份域认证、数据权限与会话安全治理：Refresh Token 旋转、版本化 Scope 缓存、AES-GCM 凭据与客户端热注册
category: 技术沉淀
tags: [IAM, RBAC, 数据权限, 会话安全, AES-GCM, Redis]
date: 2026-12-31
updated: 2026-12-31
summary: 提炼多身份域认证中心实践，拆解双域会话模型与 Refresh Token SHA-256 摘要旋转、惰性滑动续期与 authVersion 全端吊销、反枚举登录锁与 TTL 孤儿键防御、基于全局版本号与物化路径的 DataScope 缓存、AES-256-GCM+AAD 凭据加密与 HMAC 指纹查重，以及版本化外部 IdP 客户端 AFTER_COMMIT 热驱逐设计。
---

# 多身份域认证、数据权限与会话安全治理：Refresh Token 旋转、版本化 Scope 缓存、AES-GCM 凭据与客户端热注册

在微服务体系里，边界网关解决了“请求进来后怎么清洗头、验签与透传身份”的问题（参见站内《统一安全网关》相关实践），但真正决定身份系统抗攻击能力与可维护性的，往往是后端认证授权中心（`iam-service`）的内核设计。当同一套平台同时承载“内部管理台”与“外部合作方门户”，并接入第三方 OAuth2 身份源（IdP）时，朴素实现很容易连续暴露六类隐患：

1. **Refresh Token 明文落库 / 可重放**：一旦 Redis 备份或只读副本泄漏，攻击者可直接用明文刷新令牌长期换取新凭证；刷新时未作废旧会话，又导致旧令牌并行有效。
2. **多端踢下线与滑动续期写放大**：外部账号改密或被冻结后无法即时吊销全部历史终端；如果每次 `/me` 或请求都盲目刷新 Redis TTL，高频轮询又会给缓存节点带来无谓写压力。
3. **账号枚举与异常 Redis 锁定键**：登录接口分别返回“账号不存在”与“密码错误”，给暴力猜解提供字典信号；`INCR` 与 `EXPIRE` 非原子执行，进程崩溃后会留下永不过期的计数键或无 TTL 锁定键。
4. **数据权限（DataScope）缓存失效风暴与组织同步滞后**：每次组织架构调整若用 `SCAN/DEL` 清理全量用户缓存容易抖动；若把“部门下的用户 ID 列表”一并缓存，新员工入职或调岗后其他管理员在 TTL 内看不到变更。
5. **外部凭据可逆明文存储与跨行替换**：三方应用的 `appSecret` 若只做裸 AES-ECB/CBC 加密，既无完整性校验，也无法防止攻击者把 A 租户密文复制到 B 租户记录上绕过查重或劫持调用。
6. **多租户外部客户端缓存脏读**：第三方 IdP 配置修改后，内存缓存的客户端实例仍持有旧密钥或旧版本号，甚至在数据库事务尚未提交时提前驱逐，被并发请求重新回填脏对象。

本文提炼自多模块 Spring Boot 认证授权中心（抽象为 `iam-service`、`app-common-auth`、`app-common-idp`）的工程实践，系统拆解一套可复用的**双域会话治理 + 反枚举防爆破 + 版本化 DataScope 缓存 + AES-GCM 凭据加密 + 版本化客户端热注册**设计，并附上源码审视中识别出的真实边界缺陷与改进建议。文中所有服务名、前缀、表名与示例标识均已去业务化并脱敏。

## 1. 设计目标与整体架构

### 1.1 核心设计目标

- **身份域物理隔离**：内部员工域与外部合作门户域各自拥有独立的会话前缀、锁策略、令牌签发器与账号状态快照，避免共享状态造成权限串域。
- **有状态即时吊销 + 低开销续期**：JWT 仅携带最小摘要与 `sessionId` / `authVersion`，不落库不入 Redis；真正有效性以 Redis 会话和账号版本快照为准，同时控制读流量下的续期写放大。
- **权限读多写少 O(1) 失效**：组织树与角色变更通过递增全局版本号逻辑失效缓存，且把“稳定的部门集合”与“易变的用户归属”分层隔离。
- **凭据最小暴露面**：刷新令牌只存单向摘要，第三方密钥使用带关联认证数据（AAD）的认证加密（AEAD），独立密钥 HMAC 指纹用于无解密查重。
- **配置变更与事务边界对齐**：内存态外部客户端按 `configId:configVersion` 版本化缓存，仅在数据库事务提交后（`AFTER_COMMIT`）触发驱逐。

### 1.2 分层架构图

```text
                        ┌────────────────────────────────────┐
                        │           app-gateway              │
                        │ (JWT 验签 + 会话/authVersion 快照校验)│
                        └──────────────────┬─────────────────┘
                                           │
               ┌───────────────────────────┴───────────────────────────┐
               ▼                                                       ▼
  ┌─────────────────────────┐                             ┌─────────────────────────┐
  │    内部员工身份域         │                             │    外部合作门户域         │
  │  AuthService            │                             │  PortalAuthService      │
  │  - LoginLock(剩余时长)   │                             │  - LoginLock(反枚举)     │
  │  - Session(RT SHA-256)  │                             │  - Session + 账号索引Set │
  │  - 单次旋转 Refresh      │                             │  - StateStore(v+status) │
  └────────────┬────────────┘                             └────────────┬────────────┘
               │                                                       │
               ▼                                                       ▼
  ┌─────────────────────────────────────────────────────────────────────────────────┐
  │                                  Redis 权威状态层                                │
  │  iam:auth:session:{sid}             portal:auth:session:{sid}                   │
  │  iam:auth:refresh:{sha256(rt)}      portal:auth:account-sessions:{aid} (Set)    │
  │  iam:auth:fail:{uid} / lock:{uid}   portal:account-state:{aid} ("status:ver")   │
  │  iam:datascope:version              iam:datascope:user:{ver}:{uid}              │
  │  iam:rbac:api-mappings              idp:token:{accountKey}                      │
  └─────────────────────────────────────────────────────────────────────────────────┘
               │                                                       │
               ▼                                                       ▼
  ┌─────────────────────────┐                             ┌─────────────────────────┐
  │   RBAC & DataScope      │                             │  凭据加密 & IdP 注册表    │
  │  - id_path 物化路径展开  │                             │  - AES-256-GCM + AAD    │
  │  - 菜单父链回溯 & 裁环    │                             │  - HMAC-SHA256 指纹     │
  │  - API Path 权限反查     │                             │  - id:version 客户端缓存 │
  └─────────────────────────┘                             └─────────────────────────┘
```

## 2. 双域会话模型与令牌生命周期设计

### 2.1 内部域：JWT 瘦身 + Refresh Token 摘要旋转

内部管理台采用 **“短时 Access JWT + 长时 Refresh Token（单次旋转）”** 模型，核心不变量如下：

1. **Access Token 原文不落库、不进 Redis**：JWT Payload 仅存放 `userId`、`sessionId`（`sid`）、`username`、`deptId`、`roleIds` 等摘要字段。网关和认证中心都以 Redis 中 `iam:auth:session:{sid}` 是否存在作为权威判定依据，因此注销或踢下线可以毫秒级生效。
2. **Refresh Token 仅保存 SHA-256 摘要**：使用 `SecureRandom` 生成 32 字节随机串并以 Base64URL（无填充）返回客户端；服务端写入 Redis 的反查键与会话字段均为 `SHA-256(refreshToken)` 摘要。即使缓存 snapshot 被拖库，攻击者也无法直接换取新令牌。
3. **单次旋转（Rotation）**：调用 `/refresh` 时，查出旧会话后立刻删除旧 `sessionId` 及其对应的 `refreshHash` 索引，再重新签发全新的 `sessionId`、`accessToken` 与 `refreshToken`。

```java
/**
 * 内部域会话与 Refresh Token 摘要存储（仅保留 SHA-256 摘要，避免明文落库）。
 */
public class AuthSessionStore {

    private static final String SESSION_PREFIX = "app:iam:auth:session:";
    private static final String REFRESH_PREFIX = "app:iam:auth:refresh:";

    private final StringRedisTemplate redisTemplate;
    private final ObjectMapper objectMapper;

    public void save(AuthSession session, String rawRefreshToken, Duration ttl) {
        String refreshHash = sha256Base64Url(rawRefreshToken);
        session.setRefreshTokenHash(refreshHash);
        session.setExpireAt(Instant.now().plus(ttl).toEpochMilli());
        try {
            String json = objectMapper.writeValueAsString(session);
            redisTemplate.opsForValue().set(SESSION_PREFIX + session.getSessionId(), json, ttl);
            redisTemplate.opsForValue().set(REFRESH_PREFIX + refreshHash, session.getSessionId(), ttl);
        } catch (Exception ex) {
            throw new IllegalStateException("保存登录会话失败", ex);
        }
    }

    public AuthSession findByRefreshToken(String rawRefreshToken) {
        String refreshHash = sha256Base64Url(rawRefreshToken);
        String sessionId = redisTemplate.opsForValue().get(REFRESH_PREFIX + refreshHash);
        return findBySessionId(sessionId);
    }

    public void deleteBySessionId(String sessionId) {
        AuthSession session = findBySessionId(sessionId);
        redisTemplate.delete(SESSION_PREFIX + sessionId);
        if (session != null && session.getRefreshTokenHash() != null) {
            redisTemplate.delete(REFRESH_PREFIX + session.getRefreshTokenHash());
        }
    }

    private String sha256Base64Url(String value) {
        if (value == null || value.isBlank()) {
            throw new AuthException(ErrorCode.REFRESH_TOKEN_INVALID);
        }
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] hashed = digest.digest(value.getBytes(StandardCharsets.UTF_8));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(hashed);
        } catch (Exception ex) {
            throw new AuthException(ErrorCode.REFRESH_TOKEN_INVALID);
        }
    }
}
```

### 2.2 外部租户门户域：账号索引集合、惰性续期与 `authVersion` 吊销

外部门户面向合作伙伴，并发与多端登录更频繁，因此采用另一套更轻量的 **“单令牌 + 空闲超时 + `authVersion` 版本门禁”** 模型：

- **双键会话索引（支持一键全端踢下线）**：除了 `portal:auth:session:{sid}` 之外，额外维护 Redis `Set` 键 `portal:auth:account-sessions:{accountId}` 记录该账号当前活跃的所有 `sid`。当管理员禁用账号或用户改密时，直接读取集合逐个删除会话再清空索引。
- **状态/版本权威快照（`portal:account-state:{accountId}`）**：值编码为紧凑字符串 `"{status}:{authVersion}"`。网关每次鉴权只需一次极小的 `GET` 就能同时校验“账号仍启用”且“JWT 里的 `authVersion` 未过期”；**键缺失一律 Fail-Closed 视为失效**。
- **惰性滑动续期（`touchIfNeeded`）**：避免每次 `/me` 请求都对 Redis 执行 `EXPIRE` 写操作，先读剩余 TTL，仅当 `0 <= remainingSeconds < 600`（不足 10 分钟）时才把 TTL 重置为完整空闲窗口。

```java
/**
 * 惰性滑动续期：仅在剩余有效期低于阈值时写回 TTL，降低读多场景的 Redis 写压力。
 */
public void touchIfNeeded(String sessionId, Duration idleTtl) {
    if (sessionId == null || sessionId.isBlank()) {
        return;
    }
    String key = SESSION_PREFIX + sessionId;
    Long remainingSeconds = redisTemplate.getExpire(key, TimeUnit.SECONDS);
    if (remainingSeconds != null && remainingSeconds >= 0 && remainingSeconds < 600) {
        redisTemplate.expire(key, idleTtl);
    }
}
```

> [!IMPORTANT]
> **ORM 置空字段隐蔽坑**：改密流程通常需要同时把 `initial_password` 字段清空（`null`）并递增 `auth_version`。在 MyBatis-Plus 等 ORM 中，默认 `updateById(entity)` 会忽略值为 `null` 的字段，导致数据库里的初始密码永远清不掉。正确做法是使用显式 `LambdaUpdateWrapper.set(Entity::getInitialPassword, null)` 配合 `auth_version = auth_version + 1` 执行更新。

### 2.3 双域模型对比

| 维度 | 内部员工身份域 | 外部合作门户域 |
| :--- | :--- | :--- |
| 令牌结构 | Access JWT（短时）+ Refresh Token（长时随机串） | 单 JWT（携带 `sid` + `authVersion`） |
| 令牌存储安全 | Access 原文不存；Refresh 仅存 SHA-256 摘要 | 会话存 Redis；账号状态仅存 `status:authVersion` |
| 续期策略 | 显式 `/refresh` 单次旋转（销毁旧会话） | 剩余 TTL < 10 分钟时惰性 `EXPIRE` |
| 全端即时吊销 | 可扩展账号会话索引；当前按 `sid` / `rt` 注销 | `authVersion + 1` 覆盖快照 + `deleteAllForAccount` |
| 登录锁定提示 | 精确展示剩余“分/秒”（面向内部员工排障） | 统一模糊错误提示（防外部账号枚举） |
| 外部绑定越权防护 | 绑定接口强制取 `CurrentUserHolder.getUserId()` | 仅允许管理员/本租户作用域内管理 |

## 3. 登录防爆破锁定与 Redis 边界防御

### 3.1 无 TTL 孤儿锁定键防御

使用 `getExpire(key, TimeUnit.MILLISECONDS)` 判断锁定剩余时间时，Redis 对两种异常状态都返回负数：

- `-2`：key 不存在（未锁定）；
- `-1`：key 存在但没有设置过期时间（例如异常恢复、人工误操作 `SET` 未带 `EX/PX`）。

如果代码简单写成 `return ttl == null ? 0L : Math.max(0L, ttl)`，那么一旦出现无 TTL 的锁定键，会被误判为“未锁定”从而永久放行。更稳妥的写法是区分 `ttl >= 0` 与 `ttl < 0` 后补做一次 `hasKey` 检查，确认存在则按最大锁定窗口兜底：

```java
private long remainingLockMillis(Long userId) {
    String key = LOCK_KEY_PREFIX + userId;
    Long ttl = redisTemplate.getExpire(key, TimeUnit.MILLISECONDS);
    if (ttl == null) {
        return 0L;
    }
    if (ttl >= 0L) {
        return ttl;
    }
    // ttl == -1 表示 key 存在但缺少过期时间；保守按完整锁定时长兜底，避免锁静默失效
    Boolean exists = redisTemplate.hasKey(key);
    return Boolean.TRUE.equals(exists) ? LOCK_TTL.toMillis() : 0L;
}
```

### 3.2 原子失败计数升级方案（消除 `INCR` + `EXPIRE` 竞态）

朴素实现常见两步调用：

```java
Long count = redisTemplate.opsForValue().increment(failureKey);
redisTemplate.expire(failureKey, FAILURE_TTL);
```

这不仅存在“两步之间进程崩溃留下永续计数键”的风险，还会让每次新失败都滑动延长整个计数窗口（攻击者低频探测也可持续叠高，或反过来在边界上出现窗口语义不清）。生产级推荐改为单条 Redis Lua 脚本，实现**原子自增 + 仅首次设 TTL**：

```lua
-- KEYS[1] = 失败计数 key；ARGV[1] = TTL（秒）
local current = redis.call('INCR', KEYS[1])
if current == 1 then
    redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return current
```

> [!TIP]
> **反账号枚举原则**：对面向公网的门户登录入口，无论“账号不存在”、“账号已停用”、“账号已删除”还是“密码错误”，都应统一记录失败计数并返回完全相同的错误码与提示文案；同时将登录名统一 `trim().toLowerCase(Locale.ROOT)` 归一化，防止通过大小写或首尾空格绕过锁定键。

## 4. RBAC 菜单树裁环与版本化 DataScope 缓存

### 4.1 全局版本号 + 实时用户层分离

数据权限（DataScope）支持多角色并集语义：`ALL`（全部数据） > `DEPT`（所属部门及全部子部门） ∪ `CUSTOM`（自定义部门集合及其子树）。如果按 `userId` 单独维护缓存，每次部门树调整或角色权限修改都必须遍历清理受影响用户，极易引发大规模 `SCAN/DEL` 抖动。

实践中的解法是 **两层拆分 + 单键版本号逻辑失效**：

1. **只缓存稳定维度，不缓存易变归属**：缓存值 `DataScopeCache` 仅保存 `(allData, deptIds)`。每次查询可见用户列表 `getUserIds(userId)` 时，拿到 `deptIds` 后再**实时查库** `SELECT id FROM iam_user WHERE dept_id IN (...)`。这样新员工入职、调岗或离职无需失效任何其他用户的缓存即可立即生效。
2. **全局版本号键实现 O(1) 批量失效**：缓存键设计为 `app:iam:datascope:user:{version}:{userId}`。角色或部门结构变更时只需执行一次 `INCR app:iam:datascope:version`，所有旧版本键自动不再命中，等待 5 分钟 TTL 自然回收。
3. **Redis 故障平滑降级**：读写缓存均包裹异常处理，Redis 抖动时回退至实时查库，不阻塞业务请求；读取版本号失败时按 `0` 处理。

```java
/**
 * 版本化数据权限缓存：变更组织/角色时只需递增全局版本号，旧键依赖 TTL 自然回收。
 */
public DataScopeDeptResponse getDeptIds(Long userId) {
    DataScopeCache cache = resolveCached(userId);
    return new DataScopeDeptResponse(cache.isAllData(),
            cache.isAllData() ? List.of() : new ArrayList<>(cache.getDeptIds()));
}

public DataScopeUserResponse getUserIds(Long userId) {
    DataScopeCache cache = resolveCached(userId);
    if (cache.isAllData()) {
        return DataScopeUserResponse.all();
    }
    if (cache.getDeptIds().isEmpty()) {
        return DataScopeUserResponse.empty();
    }
    // 用户归属始终实时查询，避免入职/调岗/离职引发跨用户缓存陈旧
    List<Long> visibleUserIds = userRepository.findUserIdsByDeptIds(cache.getDeptIds());
    return DataScopeUserResponse.of(visibleUserIds);
}

public void invalidateAll() {
    try {
        redisTemplate.opsForValue().increment(SCOPE_VERSION_KEY);
    } catch (Exception ex) {
        log.warn("递增 DataScope 缓存版本失败，依赖 TTL 兜底: {}", ex.getMessage());
    }
}
```

### 4.2 物化路径 `id_path` 批量子树展开与成环兜底

传统递归查询部门子树容易产生 N+1 SQL；改为在部门表冗余物化路径 `id_path`（如 `1/10/108`）后，展开多个根部门及其所有后代仅需 **2 次查询**：

1. 一次 `selectBatchIds(deptRootIds)` 拿到所有根部门的 `id_path`；
2. 拼装一条 `WHERE id_path IN (:exactPaths) OR id_path LIKE 'p1/%' OR id_path LIKE 'p2/%'` 批量拉取全部子树 ID（注意前缀必须附带斜杠 `/`，防止 `1/10` 误匹配到 `1/100`）；
3. **保守降级**：历史记录若缺失 `id_path`，只加入该部门自身 ID，**绝不扩大可见范围**。

同时，在构建前端菜单权限树及 API 路径反查面包屑时，脏数据（如 `A.parent = B, B.parent = A`）会导致无限递归与 `StackOverflowError`。因此：

- 向上回溯父节点链时维护 `Set<Long> visited`，遇重立刻终止返回；
- 构建完树结构后，再执行一次带当前 DFS 路径集 `path` 的 `trimCycles`（入栈 `add`、回溯 `remove`），发现回路立即截断子节点。

## 5. 双模凭据加密与版本化外部 IdP 客户端热注册

### 5.1 AES-256-GCM + AAD + 独立 HMAC 指纹

对于需要服务端后续解密调用第三方 OpenAPI 的凭据（如 `appSecret`、`oauthClientSecret`），推荐使用 **AEAD 认证加密 + 密钥版本 + 独立 HMAC 指纹** 三元组方案：

- **每次加密生成随机 12 字节 IV**，输出拼接为 `Base64(IV || Ciphertext || 128-bit GCM Tag)`；
- **强制绑定 AAD（Additional Authenticated Data）**（例如 `tenantId + ":" + configId + ":" + fieldName`）：AAD 不占密文空间，但解密时必须传入完全一致的上下文，否则 GCM Tag 校验失败，彻底阻断“密文跨租户/跨字段复制替换”攻击；
- **记录 `alg` 与 `keyVersion`**：便于后续平滑引入多密钥解密与周期轮换；
- **独立 HMAC 密钥计算指纹**：业务侧判断“新提交的密钥是否与旧密钥相同”或做唯一性校验时，无需解密明文，直接比对 `HMAC-SHA256(hmacKey, plaintext)` 即可。

```java
/**
 * 凭据认证加密组件：AES-256-GCM（随机 12B IV + AAD）配合独立密钥 HMAC-SHA256 指纹。
 */
public final class CredentialCipher {

    private static final String AES_TRANSFORMATION = "AES/GCM/NoPadding";
    private static final String HMAC_ALGORITHM = "HmacSHA256";
    private static final int GCM_IV_BYTES = 12;
    private static final int GCM_TAG_BITS = 128;

    private final String keyVersion;
    private final SecretKeySpec aesKey;
    private final SecretKeySpec hmacKey;
    private final SecureRandom secureRandom = new SecureRandom();

    public EncryptResult encrypt(String plaintext, String aad) {
        try {
            byte[] iv = new byte[GCM_IV_BYTES];
            secureRandom.nextBytes(iv);
            Cipher cipher = Cipher.getInstance(AES_TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, aesKey, new GCMParameterSpec(GCM_TAG_BITS, iv));
            // 显式指定 UTF-8，避免容器默认 Locale 差异导致跨节点解密乱码
            cipher.updateAAD(aad.getBytes(StandardCharsets.UTF_8));
            byte[] encrypted = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));

            byte[] payload = new byte[iv.length + encrypted.length];
            System.arraycopy(iv, 0, payload, 0, iv.length);
            System.arraycopy(encrypted, 0, payload, iv.length, encrypted.length);
            return new EncryptResult("A256GCM", keyVersion, Base64.getEncoder().encodeToString(payload));
        } catch (Exception ex) {
            throw new IllegalStateException("凭据加密失败", ex);
        }
    }

    public String fingerprint(String plaintext) {
        try {
            Mac mac = Mac.getInstance(HMAC_ALGORITHM);
            mac.init(hmacKey);
            byte[] hash = mac.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(hash);
        } catch (Exception ex) {
            throw new IllegalStateException("凭据指纹计算失败", ex);
        }
    }

    public record EncryptResult(String alg, String keyVersion, String ciphertext) {}
}
```

对于另一类“仅用于一次性展示或前端等价加密传输、服务端绝不还原明文”的密码字段，应坚持**只暴露 `encrypt()` 不暴露 `decrypt()`**，并在 `@PostConstruct` 启动阶段执行一次自检加密（如加密常量 `"0"`），确保密钥格式错误在服务启动期即快速失败，而不是推迟到首个用户请求才炸裂。

### 5.2 版本化外部客户端注册表与 `AFTER_COMMIT` 驱逐

当系统对接多个第三方身份源（多企业/多租户各自一份配置）时，客户端实例应按 **`configId:configVersion`** 复合键缓存在 `ConcurrentHashMap` 中：

- 配置更新时数据库递增 `config_version`，并发布领域事件；
- 注册表通过 `@TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT, fallbackExecution = true)` 接收事件后，按 `configId + ":"` 前缀精准驱逐旧版本实例，**绝不在事务未提交前驱逐**，防止并发请求读到未提交前的旧快照并重新回填缓存；
- 内部客户端调用外部 HTTP 接口记录异常日志时，必须通过 `safeUrl(url)` 截断 `?` 之后的查询参数，防止 `?access_token=...` 等敏感令牌泄漏进日志平台。

```java
@TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT, fallbackExecution = true)
public void onConfigChanged(IdpConfigChangedEvent event) {
    if (event.configId() != null) {
        String prefix = event.configId() + ":";
        clients.keySet().removeIf(key -> key.startsWith(prefix));
    }
}
```

## 6. 方案权衡与源码审视避坑清单

### 6.1 关键设计权衡

| 决策点 | 本方案选择 | 放弃方案 | 原因与代价 |
| :--- | :--- | :--- | :--- |
| 会话吊销 | JWT 摘要 + Redis 权威会话 / `authVersion` | 纯无状态长时 JWT | 多一次毫秒级 Redis GET，但换取改密、禁用、注销即时生效 |
| 门户续期 | 剩余 TTL < 10 分钟惰性 `EXPIRE` | 每次请求无条件 `EXPIRE` | 显著降低高频轮询写压力；代价是会话过期时间存在最多 10 分钟窗口误差（偏保守） |
| DataScope 缓存 | 仅缓存部门集合 + 全局版本号 | 缓存用户列表或按 `userId` 扫键删除 | O(1) 逻辑失效且人员调动实时准确；代价是需维护 `dept_id` 索引 |
| 凭据查询/比对 | 独立 HMAC-SHA256 指纹 | 解密明文后比对 / 无盐 SHA-256 | 零明文暴露且抗彩虹表；代价是多存一列指纹与一把独立 HMAC 密钥 |

### 6.2 源码审视发现的真实隐患与改进建议

在抽象提炼实际工程代码的过程中，有 5 类极易被忽略的边界缺陷值得所有 IAM 团队对照自检：

1. **内部域登录提示语存在账号枚举面**：外部域已做到统一 `LOGIN_FAILED`，但内部域若分别抛出“账号不存在”与“密码错误”，在开放内网/VPN 弱边界时仍会被枚举有效用户名；且改密登录路径（`changePasswordLogin`）应同步接入失败锁定校验并在改密后销毁旧会话。
2. **认证加密缺少显式编码与多版本密钥映射**：`aad.getBytes()`、`plaintext.getBytes()` 依赖 JVM 默认字符集，跨环境部署应显式传入 `StandardCharsets.UTF_8`；`decrypt()` 应按存储的 `keyVersion` 从 `Map<String, SecretKeySpec>` 取密钥，并把“解密失败”记录受控告警（而非静默吞异常返回 `null`）。
3. **账号会话索引 `Set` 缺少惰性清理**：当单个浏览器会话因超时在 Redis 自动过期时，其 `sessionId` 仍会留在 `account-sessions:{aid}` 集合里；虽然每次登录会刷新集合 TTL，但长期活跃账号仍可能累积失效 ID。可在 `listAccountSessions` 或登出时顺带剔除已失效成员，或改用 `ZSET` 以过期时间为 `score` 并 `ZREMRANGEBYSCORE` 清理。
4. **长事务包裹外部递归 HTTP 调用**：组织架构同步若在单个 `@Transactional` 方法里递归遍历第三方部门树并拉取全量成员，网络抖动期间会长时间占用数据库连接与行锁。推荐改为 **“先分页拉取外部快照到内存/暂存表 → 再短事务分段 upsert 落库”**；同时将同步任务日志的写入保持在 `REQUIRES_NEW` 独立事务中，确保外层失败回滚时仍保留失败轨迹。
5. **默认 JWT 密钥占位风险**：在 `@Value("${app.auth.jwt.secret:<DEFAULT>}")` 中内置硬编码默认值虽然方便本地单测启动，却可能让漏配环境的测试/生产实例共享公开密钥。建议在非 `local/test` Profile 下对占位值或短于 32 字节的密钥直接触发启动失败（Fail-Fast）。

> [!WARNING]
> **切勿将 `safeUrl` 仅应用于日志字符串**：如果第三方 OpenAPI 强制要求在 Query String 传 `access_token`，除了日志脱敏外，还应确保网关/HTTP 客户端的 Metrics 标签、Tracing Span 属性与异常栈均不包含原始完整 URL，以免指标库与链路追踪成为新的令牌泄漏渠道。

## 7. 落地检查清单

- [ ] 内部与外部身份域的 Redis Key 前缀、签名密钥、锁定策略与会话 TTL 是否完全隔离？
- [ ] Refresh Token 是否仅存储单向摘要（SHA-256），且每次刷新是否立即作废旧 `sessionId` 与旧摘要？
- [ ] 登录锁是否采用单条 Lua 实现原子 `INCR` + 首次 `EXPIRE`，并正确处理 `ttl == -1` 异常键？
- [ ] 外部登录入口是否统一错误文案防止账号枚举，并做登录名 `trim + lowerCase` 归一化？
- [ ] 改密/禁用账号时是否显式递增 `authVersion`、清理 `initial_password` 并踢出全部活跃会话？
- [ ] DataScope 是否做到只缓存部门集合 + 全局版本号 O(1) 失效 + 人员归属实时查库 + `id_path` 缺失保守降级？
- [ ] 凭据加密是否使用 `AES/GCM/NoPadding` + 随机 12B IV + 显式 UTF-8 + 上下文 AAD + 独立 HMAC 指纹？
- [ ] 客户端缓存驱逐是否挂载在 `AFTER_COMMIT` 阶段，且按 `id:version` 隔离实例生命周期？
- [ ] 组织架构全量同步是否已剥离事务外 HTTP 拉取，并保留 `REQUIRES_NEW` 失败审计日志？
