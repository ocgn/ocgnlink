---
title: 国密 SM2/SM4 异构双协议通信信封与异步回调核实架构设计
category: 技术沉淀
tags: [国密, SM2, SM4, 安全通信, Webhook, 幂等状态机, SpringBoot]
date: 2026-12-31
updated: 2026-12-31
summary: 提炼外部高合规异构网关接入实践，拆解主动查询与被动回调的 SM2/SM4 异构双通道密钥与模式隔离、ASN.1 DER 与定长 64 字节原始签名互转、递归键序规范化摘要、三态 ACK 与延迟装配拒确认，以及“不信任回调直入账”的断点游标反查与 CAS 幂等核实状态机。
---

# 国密 SM2/SM4 异构双协议通信信封与异步回调核实架构设计

在对接外部对端直联、高合规网关或政企监管平台时，接入方往往会遇到一套令人头疼的“异构国密双协议”：主动发起的查询/交易接口与上游推送的异步回调通知，虽然都使用 **SM2 签名 + SM4 对称加密**，但两者的密钥组、密钥编码格式、分组工作模式、签名用户标识（User ID）乃至 JSON 规范化规则往往**完全不同**。

更关键的是，异步回调推送天然具备“乱序、重复、滞后与伪造风险”，一旦出现依赖尚未装配就错误返回 `200 OK`、或者仅凭回调报文直接修改核心账本，就会造成不可逆的丢单或错账。本文从真实网关适配层提炼出一套通用的 **国密双协议通信信封 + 权威反查幂等核实** 架构设计。

## 1. 背景与痛点

对接采用国密信封协议的外部网关时，工程上高频踩中以下 5 类陷阱：

- **双通道参数混用**：开发者误以为“一套密钥走天下”，将主动接口的 UTF-8 对称密钥、CBC 模式或规范化排序逻辑直接套用到异步回调上，导致解密乱码、验签恒失败，甚至引发跨通道密钥暴露面扩大。
- **SM2 签名编码与坐标截断不兼容**：主流密码库（如 BouncyCastle `SM2Signer`）默认产出 ASN.1 DER 变长签名，而外部协议普遍要求去掉 DER 头的定长 64 字节 `r || s` 裸签名；若直接用 `BigInteger.toByteArray()` 拼接，遇到最高位为 1 的 33 字节正数或前导零缺失的 31 字节坐标时，会出现“偶发验签失败”。
- **嵌套 JSON 双形态与原文空格敏感**：外部推送的外层解密后，内部业务载荷可能是转义后的 JSON 字符串，联调工具里又可能是直传 JSON 对象；且若响应/回调验签时误用 `ObjectMapper` 重新序列化，字段顺序或小数位变化会立即破坏签名原文。
- **回调应答（ACK）语义模糊**：启动预热期间核心依赖尚未就绪时若误吞异常返回成功，上游不再重推导致丢单；反之若对非目标通知类型或不可恢复业务拒绝返回失败，上游会触发退避重试风暴打满接入层。
- **直信回调引发并发状态回退**：把回调当作权威入账依据，不仅无法防御伪造与金额不一致，而且当同一流水被重复推送引发并发反查时，先发后至的旧失败结果可能覆盖已经成功入账的终态。

## 2. 设计目标与整体架构

### 2.1 核心设计目标

1. **双通道物理隔离**：主动查询通道与被动回调通道各自持有独立的密钥组、编解码器与配置就绪校验（`ready()` / `notifyReady()`），源码零默认密钥。
2. **协议边界严格收口**：所有 ASN.1 DER ↔ 64B 裸签名互转、公钥解析、SM4 模式加解密与 JSON 递归排序收口在包级私有的密码原语层，上层服务只感知领域对象。
3. **不信任通知直入账**：回调仅作为“变更触发信号”，必须通过主动直连通道按游标断点反查权威流水并唯一匹配账户后，才进入入账端口。
4. **明确三态 ACK + 终态不可回退**：严格区分“可忽略快确认”、“临时故障拒确认重推”与“已核实/已拒绝终态幂等确认”，数据库层通过条件 CAS 防止并发状态倒退。

### 2.2 异构双协议隔离架构

```text
+------------------------------------------------------------------------+
|                        外部合作方网关 (<EXT_GATEWAY_URL>)               |
+--------------------+----------------------------------+----------------+
                     | 1. 主动查询请求/响应               | 2. 被动 Webhook 推送
                     v (x-www-form-urlencoded)          v (JSON: tenantCode, cipherPayload)
+-----------------------------------+  +---------------------------------+
| 通道 A：主动业务信封（Outbound）    |  | 通道 B：异步回调信封（Inbound）  |
| - ClientCipher                    |  | - NotifyCipher + NotifyDecoder  |
| - SM4/CBC/PKCS7Padding            |  | - SM4/CTR/NoPadding             |
| - 16B UTF-8 明文对称密钥           |  | - 32 位 Hex 编码对称密钥         |
| - clientId 派生 userId / IV       |  | - 固定 <DEFAULT_SM2_USER_ID>    |
| - 请求递归键序排序后 SM2 签名       |  | - 原文不重排 + 占位符替换验签    |
| - 独立公钥/私钥/对称密钥组          |  | - 独立通知公钥/通知对称密钥组    |
| - RedirectPolicy.NEVER            |  | - 双形态兼容: 字符串/对象载荷    |
+--------------------+--------------+  +----------------+----------------+
                     ^                                  |
                     | 断点游标反查权威记录               v
+--------------------+----------------------------------+----------------+
| 统一入口与核实编排层（CallbackEndpoint -> CallbackVerifier）             |
|  1. 非目标通知类型 / 低于阈值小额过滤 -> 直接 ACK（防重推风暴）          |
|  2. 延迟依赖未装配 (ObjectProvider == null) -> 抛异常拒 ACK（防丢单）    |
|  3. 插入/查询核实记录 t_callback_verify (unique: source + ext_flow_no)  |
|     - 已是终态 (POSTED/REJECTED/UNMATCHED) -> 直接 ACK                 |
|     - PENDING -> 反查上游 -> 唯一账户匹配 -> 幂等入账 -> CAS 更新终态    |
|     - 技术异常 -> keepPending() + 返回 false 触发上游退避重推           |
+------------------------------------------------------------------------+
```

### 2.3 双通道协议特征对比

| 维度 | 通道 A（主动查询接口） | 通道 B（被动回调通知） |
| --- | --- | --- |
| 传输格式 | 表单 `ALG=SM&DATA=<urlEncoded>&FUNCODE=...&UID=...` | JSON `{"tenantCode":"...","cipherPayload":"..."}` |
| SM4 工作模式 | `SM4/CBC/PKCS7Padding` | `SM4/CTR/NoPadding` |
| 对称密钥编码 | 16 字节原始 UTF-8 字符串 | 32 位十六进制字符串（解码为 16 字节） |
| SM2 `userId` | `<API_CLIENT_ID>` 右补 `0` 至 16 字节 | 协议固定 16 字节 `<DEFAULT_SM2_USER_ID>` |
| IV 派生来源 | `<API_CLIENT_ID>` 右补 `0` 至 16 字节 | 报文 `tenantCode` 右补 `0` 至 16 字节 |
| 签名原文规则 | 请求端递归按键名排序去空白；响应端原文替换占位符 | 原文不重排序，仅替换签名字段回占位符 |
| 密钥归属 | 客户私钥 + 通道业务公钥 + 业务对称密钥 | 通知专属对端公钥 + 通知专属对称密钥 |

## 3. 核心机制与关键实现

### 3.1 独立配置与 Fail-Fast 就绪守卫

两套通道的凭据集中在强类型 `@ConfigurationProperties` 中，但校验语义严格拆开，避免只接入单一通道时互相阻塞，也避免缺失密钥时发出无效网络请求：

```java
@ConfigurationProperties(prefix = "partner.gateway")
public class PartnerGatewayProperties {
    private String url;
    private String clientId;
    private String clientPrivateKeyB64;   // 客户 SM2 私钥（Base64）
    private String apiPublicKeyB64;       // 通道 A 验签公钥（Base64）
    private String apiSymKeyUtf8;         // 通道 A 对称密钥（16B UTF-8）

    private String notifySymKeyHex;       // 通道 B 对称密钥（32 位 Hex）
    private String notifyPublicKeyB64;    // 通道 B 验签公钥（Base64）

    public boolean apiReady() {
        return notBlank(url) && notBlank(clientId) && notBlank(clientPrivateKeyB64)
                && notBlank(apiPublicKeyB64) && notBlank(apiSymKeyUtf8);
    }

    public boolean notifyReady() {
        return notBlank(notifySymKeyHex) && notBlank(notifyPublicKeyB64);
    }
}
```

### 3.2 SM2/SM4 原语封装与 DER ↔ 64 字节裸签名互转

SM2 签名的数学结果是一对大整数 `(r, s)`，每个分量固定占 32 字节。由于 `SM2Signer` 默认使用 ASN.1 `DERSequence` 编码，而外部协议要求 `Base64(r[32] || s[32])`，原语层必须在签名后剥离 DER、验签前重建 DER，并严格处理 `BigInteger.toByteArray()` 的符号位与前导零：

```java
final class SmEnvelopeCrypto {
    private static final int COORD_LEN = 32;

    static {
        if (Security.getProvider(BouncyCastleProvider.PROVIDER_NAME) == null) {
            Security.addProvider(new BouncyCastleProvider());
        }
    }

    static String signRaw(byte[] userId, byte[] privateKey, byte[] message) {
        SM2Signer signer = new SM2Signer();
        signer.init(true, new ParametersWithID(toPrivateKey(privateKey), userId));
        signer.update(message, 0, message.length);
        return Base64.getEncoder().encodeToString(derToRaw64(signer.generateSignature()));
    }

    static boolean verifyRaw(byte[] userId, byte[] publicKey, byte[] message, String sigB64) {
        byte[] raw = Base64.getDecoder().decode(sigB64);
        SM2Signer signer = new SM2Signer();
        signer.init(false, new ParametersWithID(toUncompressedPublicKey(publicKey), userId));
        signer.update(message, 0, message.length);
        return signer.verifySignature(raw64ToDer(raw));
    }

    /** 将 DER 签名转换为固定 64 字节 r || s（无符号定长） */
    private static byte[] derToRaw64(byte[] der) throws IOException {
        try (ASN1InputStream in = new ASN1InputStream(new ByteArrayInputStream(der))) {
            ASN1Sequence seq = (ASN1Sequence) in.readObject();
            byte[] r = fixLength(ASN1Integer.getInstance(seq.getObjectAt(0)).getValue());
            byte[] s = fixLength(ASN1Integer.getInstance(seq.getObjectAt(1)).getValue());
            byte[] out = new byte[COORD_LEN * 2];
            System.arraycopy(r, 0, out, 0, COORD_LEN);
            System.arraycopy(s, 0, out, COORD_LEN, COORD_LEN);
            return out;
        }
    }

    /** BigInteger.toByteArray() 可能为 33B（含 0x00 符号位）或 <32B，收敛为定长 32B */
    private static byte[] fixLength(BigInteger value) {
        byte[] raw = value.toByteArray();
        if (raw.length == COORD_LEN) {
            return raw;
        }
        byte[] fixed = new byte[COORD_LEN];
        if (raw.length > COORD_LEN) {
            System.arraycopy(raw, raw.length - COORD_LEN, fixed, 0, COORD_LEN);
        } else {
            System.arraycopy(raw, 0, fixed, COORD_LEN - raw.length, raw.length);
        }
        return fixed;
    }

    /** 验签前将定长 64B 裸签名重新包装为 ASN.1 DER（强制按正整数解析） */
    private static byte[] raw64ToDer(byte[] raw) throws IOException {
        if (raw.length != COORD_LEN * 2) {
            throw new GatewayProtocolException("invalid SM2 signature length");
        }
        byte[] r = new byte[COORD_LEN];
        byte[] s = new byte[COORD_LEN];
        System.arraycopy(raw, 0, r, 0, COORD_LEN);
        System.arraycopy(raw, COORD_LEN, s, 0, COORD_LEN);
        ASN1EncodableVector v = new ASN1EncodableVector();
        v.add(new ASN1Integer(new BigInteger(1, r)));
        v.add(new ASN1Integer(new BigInteger(1, s)));
        return new DERSequence(v).getEncoded();
    }
}
```

> [!NOTE]
> `new BigInteger(1, r)` 中的正号参数 `1` 至关重要：若省略符号位直接用 `new BigInteger(r)`，当 `r` 首字节最高位为 `1`（约 50% 概率）时会被错误识别为负数，导致 DER 编码非法和随机验签失败。

### 3.3 业务信封与回调信封编解码

主动查询请求在加密前必须执行 **递归键名排序且无多余空白** 的规范化序列化（注意：仅用于出站请求签名，不用于响应或通知验签）：

```java
// 递归按键名字典序排序，确保 JSON 字符串结构在双方机器上逐字节一致
static String writeCanonical(JsonNode node) throws JsonProcessingException {
    if (node.isObject()) {
        List<String> names = new ArrayList<>();
        node.fieldNames().forEachRemaining(names::add);
        Collections.sort(names);
        StringBuilder sb = new StringBuilder("{");
        for (int i = 0; i < names.size(); i++) {
            if (i > 0) sb.append(',');
            String name = names.get(i);
            sb.append(JSON.writeValueAsString(name))
              .append(':')
              .append(writeCanonical(node.get(name)));
        }
        return sb.append('}').toString();
    }
    if (node.isArray()) {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < node.size(); i++) {
            if (i > 0) sb.append(',');
            sb.append(writeCanonical(node.get(i)));
        }
        return sb.append(']').toString();
    }
    return node.isTextual() ? JSON.writeValueAsString(node.asText())
            : (node.isNull() ? "null" : node.toString());
}
```

回调解码器（`NotifyDecoder`）则重点处理两项工程兼容：

- **非目标事件提前分流**：同一回调 URL 常混推多种事件类型；解密验证签名后若 `eventType != "EVT_LEDGER_CHANGE"`，仅返回事件类型并将载荷置空，交由入口直接 ACK。
- **嵌套载荷双形态兼容**：规范定义解密后的 `eventData` 是 JSON 字符串，但联调环境可能直接传 JSON 对象；同时支持 `payload.isTextual()` 与 `payload.isObject()`，避免因格式微差卡死集成验证。

### 3.4 入口三态 ACK 语义与依赖未装配拒确认

在微服务模块化装配时，回调控制器/解密器可能先于下游存储/核实组件初始化（例如通过 `@ConditionalOnBean` 条件装配）。使用 `ObjectProvider<CallbackVerifier>` 延迟获取并显式保护启动竞态：

```java
public boolean receive(String body) {
    DecodedNotice decoded = decoder.decode(body);
    // 1. 非目标通知类型：验签已过，直接 ACK 避免上游反复推送
    if (decoded.targetPayload() == null) {
        return true;
    }
    // 2. 经签名校验的金额低于业务阈值：在创建核实记录与反查上游前直接跳过并 ACK
    if (decoded.targetPayload().shouldSkipBelowThreshold()) {
        return true;
    }
    // 3. 核心保护：核实组件尚未装配时绝不能返回成功，强制抛错使上游稍后重推
    CallbackVerifier verifier = verifierProvider.getIfAvailable();
    if (verifier == null) {
        throw new GatewayProtocolException("callback verifier not ready yet");
    }
    // 返回 true=ACK 确认，false=要求上游退避重推
    return verifier.handle(decoded.targetPayload());
}
```

### 3.5 异步通知 → 断点游标反查 → 幂等核实 CAS 状态机

通知报文中的金额、对方账号等字段**不直接作为入账依据**，仅使用 `accountNo + tradeDate + extFlowNo` 发起主动直连分页反查：

1. **完整断点续传契约**：若上游分页查询返回 `hasMore = true`，下一页必须**原样回传上一页全部断点集合 `breakpoints`**（不能只截留最后一条序号）；且若 `hasMore == true && !nextCursor.canContinue()`，立即抛出协议异常保持 `PENDING` 等待重推，严防静默漏查。
2. **不可变外部流水号 + 唯一键防并发建档**：`t_callback_verify` 对 `(source, ext_flow_no)` 建唯一索引；插入撞 `DuplicateKeyException` 时立即回查并复用已有记录。`ext_flow_no` 在记录创建后永不修改。
3. **条件 CAS 与终态防覆盖**：状态转移统一限定 `WHERE id = ? AND status = 'PENDING'`；若更新影响行数为 `0`，立即重查当前行处理并发竞态：

```java
if (mapper.update(null, casPendingUpdate) == 1) {
    return;
}
VerifyRow current = mapper.selectById(verify.id());
if (current == null) {
    throw new IllegalStateException("verify record missing");
}
if (VerifyStatus.POSTED.matches(current.getStatus())) {
    // 另一并发线程已完成权威入账；旧查询的 REJECTED/UNMATCHED 绝不允许覆盖 POSTED
    if (verify.status() != VerifyStatus.POSTED) {
        return;
    }
    // 双线程均报告 POSTED 时强校三元组一致性，不一致立即告警阻断
    if (!Objects.equals(current.getAccountId(), verify.accountId())
            || !Objects.equals(current.getFlowId(), verify.flowId())
            || current.getAmount() == null || verify.amount() == null
            || current.getAmount().compareTo(verify.amount()) != 0) {
        throw new IllegalStateException("posted verification result mismatch");
    }
    return;
}
if (!Objects.equals(current.getStatus(), verify.status().code())
        || verify.status() == VerifyStatus.PENDING) {
    throw new IllegalStateException("concurrent state conflict, manual check required");
}
```

| 核实结果 | 数据库状态转移 | 回调应答（ACK） | 后续动作 |
| --- | --- | --- | --- |
| 非目标通知 / 低于阈值 | 不建档 | `true`（200 OK） | 仅记录脱敏摘要日志 |
| 历史记录已处于终态 | 不变 | `true`（200 OK） | 幂等跳过，不再反查 |
| 直连查无对应入账流水 | `PENDING -> REJECTED` | `true`（200 OK） | 异步上报异常通知待人工排查 |
| 账号无法唯一匹配主体 | `PENDING -> UNMATCHED` | `true`（200 OK） | 异步上报异常通知 |
| 反查核实通过且入账成功 | `PENDING -> POSTED` | `true`（200 OK） | 回写 `accountId / amount / flowId`（幂等复用亦同） |
| 网关超时 / HTTP 非 200 / 入账暂时失败 | 保持 `PENDING`（更新 `fail_reason`） | `false`（触发重推） | 依赖上游退避重推或定时补偿 |

### 3.6 出站传输层防线

主动查询 HTTP 传输复用统一出站门面并叠加三道约束：

- **禁止修改全局 SSL TrustStore**：不绕过 TLS 证书校验，独立管理连接与读取超时。
- **强制 `RedirectPolicy.NEVER`**：杜绝外部 302 跳转将带密文与认证参数的表单转发到非预期地址。
- **校验协议层错误前缀**：部分老式网关在鉴权拒绝或参数异常时仍返回 HTTP `200 OK`，正文却以 `GW_REJECT:` 等纯文本开头；传输层需显式拦截并转为 `GatewayProtocolException`，防止误送入解密层产生迷惑报错。

## 4. 方案权衡与源码级安全避坑清单

### 4.1 关键架构权衡

| 决策点 | 方案 A | 方案 B | 本文选择与理由 |
| --- | --- | --- | --- |
| 回调处理时机 | 同步线程内反查并核实 | 落盘 MQ 后立即 ACK 异步消费 | **低频高价值选同步反查**（直接复用上游退避重推，省去自建补偿队列）；若回调 QPS 较高或上游超时 `< 3s`，须切换为 Outbox/MQ 异步化 |
| 回调数据信任度 | 验签后直接按回调金额入账 | 仅作触发信号，直连反查核实 | **强制反查权威流水**，彻底免疫金额字段差异、部分撤单与伪造风险 |
| 响应/通知验签 | 反序列化后重新序列化排序 | 在原始明文上定位并替换签名值 | **原文验签**，避免 JSON 数字精度/空格/键序变化导致验签误失败 |

### 4.2 源码审查提炼的 7 个安全加固与避坑点

1. **慎用 `plaintext.replace(signature, PLACEHOLDER)`**：直接全字符串替换在绝大多数情况下可用，但存在理论误替换风险（若报文其他字段意外包含相同子串）。加固方案是按 JSON AST 或精确正则仅替换顶层/指定路径 `"signature":"<sig>"` 的值区间。
2. **未压缩公钥校验过宽**：若仅判断 `publicKey.length < 65` 而未同时校验 `publicKey.length == 65 && publicKey[0] == 0x04`，可能把压缩公钥或携带尾随脏字节的输入放进椭圆曲线点构造。建议收紧为精确长度 + 首字节 `0x04` 校验，并验证曲线点合法性。
3. **固定 IV 与 CTR 模式重用警示**：部分历史外部规范规定使用 `clientId` / `tenantCode` 右补 `0` 派生固定 16 字节 IV，这属于兼容外部协议的无奈妥协。**若设计自研通信协议，严禁复用固定 IV**——尤其在 `SM4/CTR` 流密码模式下，相同 `Key + IV` 加密两条不同明文会直接暴露两段明文的异或值！
4. **表单编码只做一次 URL Encode**：组装 `ALG=SM&DATA=<enc>&...` 时仅对 Base64 密文 `DATA` 做一次 `URLEncoder.encode`，切忌把整串再交给会自动编码的表单构造器，否则 `+`、`=`、`%` 会被二次编码引发对端解码失败。
5. **防重放时间窗与请求号**：协议本身虽有签名时间戳 `sigtim` 与 `reqid`，但回调入口仍需依赖“核实表唯一键 + 终态跳过 +（可选）时间戳容忍窗口”共同抵御旧密文重放。
6. **日志敏感数据脱敏**：回调入口排障时若直接打印完整解码后的 `notice` 对象，会将对方账号、户名、摘要与交易金额落入日志系统。生产环境应仅输出脱敏摘要、`eventType` 与 `extFlowNo`。
7. **外部数值字段严格清洗**：外部网关/监管报文常在固定宽度字符串尾部补空格（如 `"100.00   "`）；进入 `BigDecimal` 解析前必须 `trim()` 并判空，数值比较统一使用 `compareTo`。

## 5. 落地检查清单

- [ ] 主动业务通道与异步回调通道的公钥、对称密钥、SM4 模式及 `userId` 配置完全隔离，源码零默认测试密钥。
- [ ] SM2 裸签名转换强制使用 `new BigInteger(1, bytes)` 正整数构造与固定 32 字节坐标对齐，公钥校验 `length == 65 && [0] == 0x04`。
- [ ] 回调解码器兼容非目标通知快 ACK、延迟依赖未装配拒确认（抛错触发重推）与 `eventData` 字符串/对象双形态。
- [ ] 回调处理不直接信任通知金额入账，而是通过直连分页游标（全量回传断点集合）反查权威记录。
- [ ] 核实表具备 `(source, ext_flow_no)` 唯一约束，状态更新采用 `WHERE id=? AND status=PENDING` CAS，且终态 `POSTED` 绝不被旧查询覆盖。
- [ ] 出站 HTTP 禁用重定向（`RedirectPolicy.NEVER`），不修改全局 SSL 信任库，显式拦截 HTTP 200 错误文本前缀。
- [ ] 日志仅输出流水号与通知类型等非敏感定位字段，不落盘完整密文解密明文与账户隐私。
