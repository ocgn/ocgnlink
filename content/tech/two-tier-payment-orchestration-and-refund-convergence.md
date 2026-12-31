---
title: 双层解耦的统一支付与退款编排设计：业务/渠道双适配器、换人支付治理、异步收敛与独立事务退款闭环
category: 技术沉淀
tags: [支付架构, 适配器模式, 幂等性, 状态机, 分布式锁, SpringBoot]
date: 2026-12-31
updated: 2026-12-31
summary: 提炼多订单类型与多支付通道并存场景下的双层支付编排架构，拆解业务/渠道双适配器解耦、多主体商户双向配置解析、回调/查单/轮询统一收口、JSAPI 换人支付治理、REQUIRES_NEW 独立事务退款闭环、先查后关时序不变量及七条源码级避坑清单。
pinned: false
draft: false
---

# 双层解耦的统一支付与退款编排设计：业务/渠道双适配器、换人支付治理、异步收敛与独立事务退款闭环

## 背景与痛点

在中大型交易型微服务体系中，当“订单类型”（如主单 `MAIN`、附加费/子单 `FEE`、续费单等）与“支付通道”（如聚合网关 `AGG_GATEWAY`、直连移动钱包 `DIRECT_PAY`、内部账户池 `INTERNAL_POOL`）同步膨胀时，直连式实现很快会出现五类典型工程故障：

1. **N × M 耦合爆炸**：每新增一类订单或接入一个支付通道，都要复制下单、验签、回调、退款、查单全链路代码，状态推进逻辑分散在多处。
2. **多路径状态分裂**：异步回调、前端主动查单、定时退款轮询各自直接改表，并发到达时出现“回调先成功、查单后覆盖为失败”或“同一笔支付重复触发下游履约”。
3. **换人支付串单**：基于用户授权标识（如 `openId`）绑定预支付凭据（`prePayTn` / `prepay_id`）的通道，若用户将收银台链接转发给他人支付，复用旧预支付单会导致授权主体不匹配；若粗暴删单又可能吞掉原付款人稍后到达的成功回调。
4. **退款单随主事务回滚而失联**：外部退款调用发生网络超时时，若退款记录与外层业务变更处于同一本地事务，一旦异常抛出导致退款单回滚，上游其实已扣款/已退款，本地却毫无凭证可供轮询或人工排查。
5. **定时关单误关已支付单**：仅依赖本地过期时间直接关闭未支付单，若用户卡点付款且异步回调延迟或丢失，会造成“已扣款但业务单已关闭”。

本文提炼一套经过生产验证的**双层解耦统一支付与退款编排架构**，将业务域契约与支付渠道协议彻底隔离，并以单点收口和独立事务保障资金终态收敛。

---

## 设计目标与总体架构

### 核心设计目标

- **职责正交**：新增订单类型不改渠道协议层，新增支付通道不改业务订单层，将 `N × M` 复杂度降为 `N + M`。
- **单点收敛**：异步回调、主动查单、定时退款轮询全部转化为统一的已验签内部通知对象，收敛至同一个带排他锁与条件更新的状态机入口。
- **终态单调**：支付成功/退款成功不可被迟到的失败或超时事件回退；未知结果一律保持中间态交由轮询对账收敛。
- **故障隔离**：外部退款调用前以独立事务持久化凭证，渠道超时绝不丢失对账线索；下游履约失败不回滚已确认的支付事实。

### 双层架构全景

```text
                       ┌────────────────────────────────────────────────────┐
                       │           客户端 / 收银台 / 调度任务                │
                       │  cashier / query / payCreate / payConfig / Jobs    │
                       └──────────────────────────┬─────────────────────────┘
                                                  │
                                                  ▼
┌───────────────────────────────────────────────────────────────────────────────────┐
│                      order-service（业务支付编排层）                               │
│                                                                                   │
│  OrderPaymentService ──► OrderPaymentAdapterFactory (EnumMap<OrderType, Adapter>) │
│     • 预下单短锁防重          ├── MainOrderPaymentAdapter (MAIN)                   │
│     • 同付款人幂等复用        └── AddonFeePaymentAdapter  (FEE)                    │
│     • 主动查单刷新                                                                 │
│                                                                                   │
│  PaymentNotifyService（唯一状态机收口入口：主单排他锁 + 事务 + 条件 CAS 更新）     │
│     ▲        ▲        ▲                                                           │
│     │        │        └── RefundPollJob（查无结果→同退款单号幂等重试）              │
│     │        └─────────── TimeoutCloseJob（先查上游未支付→再关本地单）              │
│     │                                                                             │
│  PaymentRefundPersistService (REQUIRES_NEW 独立事务落库/标记处理中/失败)           │
└─────┼───────────────────────────────────────────┬─────────────────────────────────┘
      │ 已验签标准化通知 (PaymentNotifyRequest)     │ 内部 RPC (prepay/query/refund)
      │                                           ▼
┌─────┼─────────────────────────────────────────────────────────────────────────────┐
│     │                  payment-gateway（支付渠道网关层）                           │
│                                                                                   │
│  PaymentNotifyGateway ◄── 外部通道原始回调 (rawBody + params)                      │
│     └── PaymentNotifyAdapterFactory ──► AggGatewayNotifyAdapter                   │
│           • 验签密钥解析 • 签名校验 • 报文标准化 • 通道格式 ACK                     │
│                                                                                   │
│  PaymentChannelService ──► PaymentAdapterFactory (EnumMap<PayType, Adapter>)      │
│     ├── AggGatewayPaymentAdapter   (聚合网关：签名/预下单/查单/退款/退款查询)      │
│     ├── DirectPayPaymentAdapter    (直连钱包：授权换取 OpenId / JS-SDK 签名)       │
│     └── InternalPoolPaymentAdapter (内部账户池：同步扣减/退回)                     │
│                                                                                   │
│  ChannelConfigResolver（启动期 Binder 绑定多商户密钥表 + 双向匹配）                 │
└───────────────────────────────────────────────────────────────────────────────────┘
```

### 跨服务职责边界矩阵

| 维度 | `order-service`（业务编排层） | `payment-gateway`（渠道网关层） |
| --- | --- | --- |
| 核心抽象 | `OrderPaymentAdapter`（按订单类型扩展） | `PaymentAdapter`、`PaymentNotifyAdapter`（按渠道扩展） |
| 商户路由 | 只传递业务归属解析出的 `merchantKey` | 维护 `merchantKey -> (channelCode, channelKey, appId, appSecret)` |
| 回调职责 | 不碰原始报文与签名算法，只处理验签后状态机 | 原始报文留痕、验签、字段与金额归一化、返回通道 ACK |
| 持久化表 | `payment_record`（统一收退流水）、业务主单/子单 | 仅维护无状态协议转换或通道凭据缓存（Token/Ticket） |
| 锁粒度 | 业务订单级短锁（防重复创单）+ 主单排他锁（状态机串行） | 通道级短期锁（如 Token/Ticket 刷新防击穿） |
| 失败语义 | 回调返回非成功触发上游重试；履约异常局部吞并保支付终态 | 验签/参数异常直接返回通道失败 ACK |

> [!IMPORTANT]
> **切勿将业务订单状态与支付流水状态混用**：一张业务子单可能对应多笔 `payment_record`（例如切换支付方式或换人支付产生的旧单与新单）。`payment_record` 只表达“某一次向渠道发起的收款或退款尝试”，业务子单只表达“这笔应收/应退最终是否结清”。

---

## 关键实现与设计拆解

### 1. 双层适配器与启动期唯一注册

两侧均使用 `EnumMap` + `@PostConstruct` 自动收集 Spring Bean，启动期即拦截重复注册，避免运行期按字符串 `if/else` 分发遗漏分支：

```java
/**
 * 业务订单支付适配器契约（位于 order-service）
 */
public interface OrderPaymentAdapter {

    /** 声明负责的订单类型（如 MAIN / FEE） */
    OrderTypeEnum type();

    /** 仅加载信息用于收银台回显，不校验当前是否允许支付（已支付/已过期也需展示状态） */
    PaymentOrderInfo load(String orderNo);

    /** 加载并强校验可支付条件（状态、过期时间、金额 > 0） */
    PaymentOrderInfo loadAndValidate(String orderNo);

    /** 支付成功后的业务推进钩子 */
    default void onPaid(PaymentPaidInfo paidInfo) {}

    /** 创建退款单并发起退款（可选能力） */
    default void createRefundOrder(PaymentRefundInfo refundInfo) {}

    /** 退款成功终态回写 */
    default void onRefundSuccess(PaymentRefundInfo refundInfo) {}

    /** 退款失败回写（允许业务侧重置状态以支持再次发起退款） */
    default void onRefundFailed(PaymentRefundInfo refundInfo) {}
}
```

工厂注册同时暴露 `supportedTypes()` 用于前端动态渲染可用选项，渠道侧工厂进一步通过 `adapter.supported()` 过滤尚未真正上线的占位适配器：

```java
@Component
@RequiredArgsConstructor
public class PaymentAdapterFactory {

    private final List<PaymentAdapter> adapters;
    private final Map<PayTypeEnum, PaymentAdapter> adapterMap = new EnumMap<>(PayTypeEnum.class);

    @PostConstruct
    public void init() {
        for (PaymentAdapter adapter : adapters) {
            PaymentAdapter previous = adapterMap.put(adapter.payType(), adapter);
            if (previous != null) {
                throw new IllegalStateException("检测到重复的支付渠道适配器: " + adapter.payType());
            }
        }
    }

    public List<PayTypeEnum> supportedTypes() {
        return adapterMap.entrySet().stream()
                .filter(entry -> entry.getValue().supported())
                .map(Map.Entry::getKey)
                .sorted()
                .toList();
    }
}
```

### 2. 多主体商户映射与回调双向校验

在多签约主体（集团子公司/多商户号）架构中，订单侧只保存业务归属标识，运行时通过映射链路解析出 `merchantKey`；所有密钥（`channelCode`、`channelKey`、`appSecret`）均收敛在 `payment-gateway` 配置中心，订单侧零密钥存储。

```text
channelId ──► 渠道缓存(companyCode) ──► 主体枚举(merchantKey) ──► RPC 参数透传
                                                                       │
                                                                       ▼
                                   payment-gateway: pay.channels[<MERCHANT_KEY>]
                                     • channelCode: <CHANNEL_CODE>
                                     • channelKey:  <SIGN_KEY>
```

回调验签时存在两个常见边界：部分通道报文携带 `merchantKey`，另一些旧回调只携带 `channelCode`。因此解析器采用“优先按 `merchantKey`、缺失时回退按 `channelCode` 反查”，并**强制校验双字段一致性**防止跨商户串签：

```java
/**
 * 回调验签配置解析与跨主体一致性校验
 */
public ChannelConfig requireForNotify(String merchantKey, String callbackChannelCode) {
    ChannelConfig config = findByMerchantKeyOrCode(merchantKey);
    if (config == null && StringUtils.hasText(callbackChannelCode)) {
        config = channels.values().stream()
                .filter(item -> callbackChannelCode.equals(item.channelCode()))
                .findFirst()
                .orElse(null);
    }
    if (config == null) {
        throw new BizException("回调验签失败：无法匹配商户配置");
    }
    // 防止攻击者用商户 A 的报文拼装商户 B 的 channelCode 进行混签欺骗
    if (StringUtils.hasText(callbackChannelCode)
            && !callbackChannelCode.equals(config.channelCode())) {
        throw new BizException("回调验签失败：channelCode 与商户配置不匹配");
    }
    return config;
}
```

此外，针对不同通道五花八门的字段命名（如 `orderId`/`out_trade_no`、`uniqueOrderNo`/`transaction_id`、元/分混用），渠道回调适配器统一按优先级归一化为 `PaymentNotifyRequest`，并且**仅在确认属于退款通知时才允许用通用 `status` 字段兜底 `refundStatus`**，避免支付回调被误判为退款回调：

```java
String refundStatus = pick(params, json, "refundStatus", "refund_status");
boolean looksLikeRefund = StringUtils.hasText(outRefundNo)
        || (notifyType != null && notifyType.toLowerCase().contains("refund"));
if (!StringUtils.hasText(refundStatus) && looksLikeRefund) {
    refundStatus = pick(params, json, "status", "result_code", "resp_code");
}
```

### 3. 三大路径统一收口与主单排他锁

无论是渠道异步回调、收银台主动查单刷新，还是退款轮询 Job 查回终态，全部构造统一的 `PaymentNotifyRequest` 并投递到 `PaymentNotifyService.handle(request)`：

```text
[1] 外部异步回调 ─(验签/归一化)─┐
[2] 收银台/接口主动查单刷新 ─────┼──► PaymentNotifyService.handle(request)
[3] 退款结果轮询 Job ────────────┘            │
                                              ▼
                                 1) resolveLockNo()：子单/退款单归一到主单号
                                 2) orderLockService.withOrderLock(lockNo, ...)
                                 3) TransactionTemplate 开启本地事务
                                 4) 条件 CAS 更新 payment_record (pay_status != SUCCESS)
                                 5) 仅更新成功(rows == 1)的唯一线程推进适配器钩子
```

这里有两个极关键的并发设计细节：

1. **锁键归一**：附加费子单（`FEE`）的支付与退款回调在加锁时**不能只锁子单号**，而必须反查并归一到关联的**主业务单号**，与主单关闭/退款流程共用同一把分布式排他锁，消除“主单关闭正在退附加费，同时迟到支付回调正在触发上游履行”的跨单竞态。
2. **先拿锁再开事务，且条件更新抢占执行权**：分布式锁必须在 `TransactionTemplate` 外层获取与释放（确保事务提交完成后锁才释放，防止后一个线程读到未提交快照）。进入事务后用 `WHERE id = ? AND pay_status != SUCCESS` 做数据库级条件更新，返回受影响行数 `0` 时直接幂等返回。

```java
public void handle(PaymentNotifyRequest request) {
    String lockNo = resolveLockNo(request); // 子单/退款单均归一到主业务单号
    orderLockService.withOrderLock(lockNo, () -> {
        transactionTemplate.executeWithoutResult(status -> {
            if (isRefundNotify(request)) {
                handleRefund(request);
                return;
            }
            handlePayment(request);
        });
        return null;
    });
}
```

> [!WARNING]
> **切忌在外层提前把业务子单置为“已支付”**：在通用回调处理器里更新完 `payment_record` 后，若顺手提前把业务子单 `addon_order.pay_status` 也写成已支付，随后调用 `AddonFeePaymentAdapter.onPaid(...)` 时，适配器自身的幂等检查会误判为“已处理”而直接 return，导致扣款流水和后续履约动作永远不会执行。正确做法是**按业务类型隔离责任**：`payment_record` 的状态推进由 `PaymentNotifyService` 负责，业务子单状态、流水与下游动作统一交由对应适配器负责。

### 4. 预下单幂等复用与“换人支付”状态治理

在收银台反复刷新或移动端弱网连点场景下，预下单遵循“短锁防重 + 金额与付款人一致则复用原码 + 换人则旧单作废新建单”的策略：

| 场景判定 | 本地动作 | 上游调用 | 后续迟到回调策略 |
| --- | --- | --- | --- |
| 存在待支付单且未过期、金额一致、非 JSAPI 或 `oldOpenId == newOpenId` | 直接返回原 `payNo` 与 `prePayTn` | 不重复下单 | 正常推进 |
| 存在待支付单但金额已变更 | 不复用，直接新建支付单 | 发起新预下单 | 按各自 `payNo` 独立核对 |
| 存在待支付单但本地已过期 | 置旧单为超时(`4`)，新建支付单 | 发起新预下单 | 若旧单实际已扣款仍受理 |
| `oldOpenId != newOpenId`（**换人支付**） | 条件更新旧单为失败(`3`)，清空 `pay_info` 并备注“已被其他人支付” | **必须新建支付单** | 见下方双付告警机制 |

换人支付时，若渠道侧未提供主动关单接口，旧 `prepay_id` 在有效期内仍可能被原付款人完成支付。因此：

- 主动作废旧单时**只改本地状态且不调用上游关单**；
- `handlePayment` 校验到“业务子单已处于已支付/已退回终态，却收到另一笔 `payNo` 的支付成功回调”时，**仍然把这笔重复的 `payment_record` 标记为成功**（保证对账数据真实反映资金已入账），同时记录 `ERROR` 级别告警日志转人工/自动原路退款，绝不重复触发下游履约！

### 5. `REQUIRES_NEW` 独立事务退款与异步轮询自愈

第三方退款大多是异步接口（受理时返回 `PROCESSING`），如果直接把创建退款单写在外层业务事务里，一旦远程调用超时或抛出运行时异常，本地退款凭证随之回滚，就会出现“外部已退款、内部无单据”的幽灵资金问题。

解法是将退款单的生命周期拆为**独立事务三原语**（`Propagation.REQUIRES_NEW`）：

```text
主流程发起退款
  │
  ├── 1) persistService.insert(refund)              [REQUIRES_NEW：独立事务立即提交，状态=REFUNDING]
  │
  ├── 2) 判断通道类型：
  │       ├── 内部账户池 (INTERNAL_POOL) ──► 同步退回账户 ──► onRefundSuccess()
  │       └── 外部支付网关 (AGG_GATEWAY) ──► RPC paymentClient.refund()
  │              ├── 抛出网络/超时异常 ──► markProcessing() [保留退款中，不抛错回滚]
  │              ├── 明确返回失败 ───────► markFailed()     [独立事务落失败原因，再抛异常]
  │              ├── 同步返回 SUCCESS ──► markProcessing() + onRefundSuccess()
  │              └── 返回 PROCESSING ───► markProcessing() [等待异步回调或定时轮询]
  │
  ▼
异步收敛双保险
  ├── 路径 A：渠道退款回调 ──► PaymentNotifyService.handle()
  └── 路径 B：RefundPollJob 扫描 trade_type=REFUND & status=REFUNDING
                ├── 查到 SUCCESS/FAILED ──► 构造统一通知走 PaymentNotifyService.handle()
                ├── 查到 PROCESSING ──────► 跳过，等下一轮
                └── 查无此单(可能未到达) ──► 用同一 refundNo 幂等重发 refund()
```

其中退款状态机遵循**两项刚性守卫**：

1. **已退款终态防回退**：`onRefundFailed` 入口必须先判业务单是否已为 `REFUNDED`；若已是退款成功终态，迟到的失败回调直接忽略，绝不允许将已退回的业务单回退为“已支付”。
2. **退款失败可重入**：异步退款确实失败时，将业务子单状态回退为“已支付”并清空“退款申请时间”，以便运维或重试任务再次发起退款；审计日志以 `REFUND_FAIL:<parentOrderNo>:<refundOrderNo>` 作为幂等键，避免同一笔失败重复写日志。
3. **查无订单的幂等保障**：退款轮询中若查询接口返回无结果，说明首次退款请求可能在网络途中丢失；此时直接使用**同一个 `refundOrderNo`** 重新发起申请（依赖上游以退款请求号做幂等），即使上游其实已经受理也不会重复退款。

### 6. 超时关单“先查后关”与“先判超时再写已支付”时序不变量

交易过期与迟到支付是一对永恒的并发竞态，必须用两条时序不变量封死漏洞：

- **关单侧（`TimeoutCloseJob`）——先查上游确认未支付再关本地单**：
  - 扫描过期未支付子单时，若关联有 `payment_record`，必须先向渠道发起查单；
  - 若无 `payment_record` 才允许直接关闭；
  - 若存在 `payment_record` 但缺少可查单字段（如 `payType`/`payNo` 为空）或查单接口报错/超时，**一律跳过不关（Fail-Closed）**；
  - 若查单发现渠道其实已支付成功（回调丢失），立即触发一次主动查单同步补齐状态并返回跳过关单。
- **回调侧（`AddonFeePaymentAdapter.onPaid`）——先判超时再回写已支付**：
  - 收到支付成功回调时，在将 `addon_order` 更新为已支付**之前**，先采样判定 `isTimeoutOrClosed`（订单状态已是超时/关闭，或 `expireTime < now`，或关联主流程已完结）；
  - 随后仍须落库已支付状态与收款流水（如实记录“钱已收到”）；
  - 最后根据先前的采样标志决定分支：未超时则推进下游履约；已超时或已关单则**绝不再触发下游履约**，直接转入“关闭流程 + 自动发起退款”补偿路径。

---

## 方案权衡与源码级避坑清单

以下 7 条均提炼自真实代码评审与线上排查经验，落地时务必逐项核对：

| 风险点 | 常见写法 / 隐患 | 推荐修复方案 |
| --- | --- | --- |
| **1. 预下单锁未校验持有者 Token** | `setIfAbsent(lockKey, "1", 10s)` 并在 `finally` 中直接 `delete(lockKey)`；若 RPC 耗时超过 10s 锁已自动过期，线程 A 会误删线程 B 的锁 | 写入 UUID/雪花值作为锁 Value，释放时执行 Lua `if get == ARGV[1] then del` 原子脚本，或直接复用带看门狗续租的 Redisson 锁 |
| **2. 跨层状态码字典错位** | 订单子单中 `2` 代表“支付中”，而支付流水表与渠道响应中 `2` 代表“支付成功”；两套裸整型常量散布在各处极易写反 | 禁止裸写魔法数字，统一使用语义化枚举（如 `PaymentAttemptStatus` 与 `AddonFeeStatus`）并在边界层显式转换 |
| **3. 超时关单仅查最新一笔支付单** | `orderByDesc(id) LIMIT 1` 只检查最新 `payment_record`；若用户发生过**换人支付**，原付款人支付了旧单而新单未支付，关单任务会误判“未支付”直接关单 | 关单前核查该子单下**所有未终态及近期被替换（superseded）的支付单**，任一单查出成功即触发补单而非关单 |
| **4. 金额元/分转换与 `intValue()` 溢出** | 内部 `BigDecimal` 金额经 `.movePointRight(2).intValue()` 转分，超 2,147 万元直接静默溢出，且若带三位小数会截断丢分 | 全链路统一使用 `long` 表示最小货币单位（分）或 `BigDecimal` 配合 `setScale(2, RoundingMode.UNNECESSARY)` / `intValueExact()` 强校验 |
| **5. 回调入口明文打印完整载荷** | 接收回调即 `log.info("rawBody={}, params={}", ...)`，易将用户手机号、`openId`、签名串乃至商户扩展字段写入日志采集平台 | 仅打印脱敏后的路由摘要（`payType`、`outTradeNo`、`outRefundNo`、`status`、金额、错误码），原始报文按需加密落库或短周期受控留存 |
| **6. 无显式时区的时间比较漂移** | 预下单过期校验使用 `LocalDateTime.now(BEIJING)`，而入账时间与适配器超时判断混用无参 `LocalDateTime.now()`；容器跨时区部署时过期判断偏移数小时 | 注入统一的 `Clock` 或固定工具类 `AppTime.now()`（显式绑定统一业务时区），并纳入单测时间冻结校验 |
| **7. 同步退款返回前未防重复回调竞态** | 外部退款接口已受理成功并立即触发异步回调，同时主线程刚要执行 `markProcessing`；若 `markProcessing` 的 `UPDATE` 不带 `WHERE pay_status != SUCCESS`，会把回调刚写入的 `SUCCESS` 回退回 `REFUNDING` | `markProcessing` 必须附带 `.notIn("pay_status", SUCCESS, FAILED)` 条件保护，保证状态转移严格单调 |

> [!TIP]
> **关于单测与本地兜底**：退款状态归一化（`normalizeRefundStatus`）应当对**未知状态值**保持谨慎。把除 `SUCCESS` 和已知中间态外的所有未知码一律视为 `FAILED` 虽然能让任务尽快结束，但在上游新增中间态枚举（如 `BANKS_PROCESSING`）时可能误触发二次退款。资金敏感链路建议对未知状态维持 `PROCESSING` 并打 `ERROR` 告警交由人工确认。

---

## 落地自查清单

- [ ] 新增订单类型只需新增一个 `OrderPaymentAdapter` 实现 Bean，不改动支付编排与渠道网关代码。
- [ ] 新增支付渠道只需在网关层新增 `PaymentAdapter` 与 `PaymentNotifyAdapter`，密钥与签名算法零泄漏至业务服务。
- [ ] 所有支付/退款终态推进（异步回调、主动查单、退款轮询）均收口至统一带锁 + 事务 + 条件更新入口。
- [ ] 子单锁键已归一到主业务单号，分布式锁采用先加锁、后开事务、提交后释放且带持有者 Token 校验。
- [ ] JSAPI 等绑定付款人的支付方式支持 `samePayer` 检测与换人新建单，旧单迟到成功回调会落库并告警但不重复履约。
- [ ] 外部退款前已通过 `REQUIRES_NEW` 独立事务落盘退款单；`markProcessing` 附带非终态前置条件防止覆盖回调结果。
- [ ] 超时关单执行“先查上游、不确定跳过、覆盖所有换人旧单”；回调执行“先判超时、再落收款、超时转自动退款”。
- [ ] 回调日志已脱敏，金额转换使用精确校验且全链路统一显式时区 `Clock`。
