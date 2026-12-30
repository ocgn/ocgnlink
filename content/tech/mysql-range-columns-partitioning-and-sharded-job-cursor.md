---
title: MySQL 原生年度分区与分布式扫表工程实践：字典序编码裁剪、下界回看 Δ、REORGANIZE 自动维护与游标重试闭环
category: 技术沉淀
tags: [MySQL, 分区表, XXL-Job, 分布式调度, 性能优化, SpringBoot]
date: 2026-12-31
updated: 2026-12-31
summary: 提炼高增长交易表族治理实践，拆解字典序等于时间序编码与同构 RANGE COLUMNS 年度分区契约、基于下界回看 Δ 的非单调事件列分区裁剪、三段式子表排序分页、REORGANIZE PARTITION 幂等自动维护与 p_max 告警，以及分片广播游标、失败 ZSET 重试与延迟消息双保险设计。
---

# MySQL 原生年度分区与分布式扫表工程实践：字典序编码裁剪、下界回看 Δ、REORGANIZE 自动维护与游标重试闭环

当交易核心服务的主表及十余张关联明细表持续以百万至千万级/年增长时，团队通常会同时撞上两组相互交织的工程难题：**存储与查询侧**如何做到零中间件侵入的年度分区裁剪与低成本归档，以及**异步调度侧**如何在海量历史数据上稳定运行超时关闭、状态轮询与补数任务而不拖垮数据库。

真实落地中，最容易踩中的五个坑是：

1. **按时间列分区导致子表被迫冗余时间字段**：若主表按 `created_at` 分区，所有关联子表都必须冗余 `created_at` 才能同构分区和联表裁剪，写路径与迁移成本成倍放大。
2. **异步事件列查询退化为全分区扫描**：前端按“完成时间”“更新时间”或“售后时间”筛选时，直接套用时间范围无法命中按创建维度划分的分区，查询横扫所有历史年份。
3. **自动建分区触发 `ERROR 1493` 或重名报错**：在包含 `p_max (MAXVALUE)` 兜底分区的表上执行 `ADD PARTITION` 会直接被 MySQL 拒绝；缺乏幂等检查还会撞上 `Duplicate partition name`。
4. **扫表任务发生饥饿、漏单与状态误关**：`LIMIT offset, N` 深分页拖慢主库；单纯推进游标会导致单条失败记录被永久跳过；仅依赖延迟队列又无法应对“单据延期”或消息丢失。
5. **查询与导出各自拼 SQL 导致口径漂移**：同一份时间条件在分页接口与异步导出接口中对边界 `00:00:00`、跨度校验、分区裁剪的翻译不一致，引发对账争议。

本文提炼自核心交易服务（抽象为 `demo-order-service`）的真实生产级架构设计，完整拆解一套**零分库分表中间件依赖的 MySQL 原生年度分区 + 字典序裁剪 + 自动分区维护 + 分片游标重试闭环**方案。所有表名、字段名、编码前缀、类名与配置键均已完成去业务化与脱敏处理。

## 1. 整体架构与数据流全景

```text
  编码层（单调字典序契约）
  REC + yyyyMMddHHmmss + 3位序列   ──►  字典序 == 时间序（前缀与格式不可变更）
                  │
                  ▼
  存储层（同构 RANGE COLUMNS 年度分区表族）
  ┌─────────────────────────────────────────────────────────────────────┐
  │ 分区表族（统一 PRIMARY KEY (id, record_no)）                         │
  │   record_main / record_detail / record_payment / record_event ...   │
  │   PARTITION BY RANGE COLUMNS(record_no):                            │
  │     p2026 < 'REC2027' | p2027 < 'REC2028' | p2028 < 'REC2029'       │
  │     p_max < MAXVALUE  (恒空兜底，行数 > 0 立即触发告警)                │
  ├─────────────────────────────────────────────────────────────────────┤
  │ 非分区表（体量小 / 无 record_no 维度 / 全局唯一性强依赖）              │
  │   *_def 内容去重快照表 | accumulation 累计表 | event_outbox | 偏好表  │
  └─────────────────────────────────────────────────────────────────────┘
                  │                                   │
         读侧统一归一化入口                    调度维护与异步推进
                  ▼                                   ▼
  ┌──────────────────────────────┐     ┌────────────────────────────────┐
  │ QueryNormalizer（单源真相）   │     │ PartitionMaintainJob（季度）     │
  │ - 列表与导出共用              │     │ - information_schema 探测最大年 │
  │ - 主时间列: 双侧精确裁剪      │     │ - REORGANIZE p_max 幂等预建    │
  │ - 事件列: 上界 + 回看 Δ 下界  │     │ - p_max TABLE_ROWS > 0 告警    │
  │ - 子表复用同一 record_no 范围 │     ├────────────────────────────────┤
  │ - 三段式子表时间排序分页      │     │ 分片扫表闭环（超时/轮询/状态同步）│
  └──────────────────────────────┘     │ - MOD(id, total) = index 广播  │
                                       │ - Redis 游标推进防饿死 + 回绕   │
                                       │ - ZSET 失败重试队列（本轮去重） │
                                       │ - MQ 绝对定时 + DB 终态重查双保 │
                                       └────────────────────────────────┘
```

## 2. 字典序编码与同构年度分区契约

### 2.1 让业务单号同时承担“分区键”与“关联键”

相比直接按 `DATETIME` 分区，选择 **“固定前缀 + 时间戳 + 定长流水”** 的业务单号作为 `RANGE COLUMNS(record_no)` 分区键具有三重收益：

1. **子表零时间字段冗余**：主表与十余张子表天然都拥有 `record_no` 关联列，所有子表可直接同构按年分区，不需要到处冗余 `created_at`。
2. **字典序严格等价于时间序**：如 `REC20261231235959001`（前缀 `REC` + `yyyyMMddHHmmss` + 定长数字序列），跨秒、跨月、跨年的字符串大小比较与时间顺序完全一致。
3. **运维边界可读**：分区定义形如 `VALUES LESS THAN ('REC2027')`，比 UNIX 时间戳或 `TO_DAYS(...)` 直观得多。

> [!IMPORTANT]
> 业务单号的前缀和时间戳段一旦投产即构成**硬性存储契约**，绝不允许在线上随意修改前缀或缩减补零位数（例如把 `3` 位流水改为不定长数字，会破坏同秒内的字典序稳定性）。

在使用 Redis 自增序列生成末尾流水号时，有一个容易忽视的**时钟偏差陷阱**：若时间戳段来自上游传入的 `record_time`（而非 Redis 写入瞬间），或者多台节点存在秒级时钟漂移，将计数值的 TTL 设为 1～2 秒可能导致同一秒内计数提前过期重置并引发重号。实践中应将计数键 TTL 放宽至 **1 小时级别**（`Duration.ofHours(1)`），以极小的内存开销彻底消灭跨秒/时钟回拨重号风险。

### 2.2 分区表与非分区表的清晰边界

并非服务内所有表都适合塞进年度分区。必须遵循明确的划分原则：

| 表类别 | 是否分区 | 主键 / 唯一键策略 | 典型原因 |
| :--- | :--- | :--- | :--- |
| 核心主表（如 `record_main`） | 是（按年） | `PRIMARY KEY (id, record_no)`，`UNIQUE KEY uk_record_no (record_no)` | 单表年增量大，强时间局部性，支持按年冷热归档 |
| 订单/单据族明细子表（`record_detail`、`record_payment`、`record_event` 等） | 是（同构按年） | `PRIMARY KEY (id, record_no)`；外部流水号写 `UNIQUE KEY uk_ext_no (ext_no, record_no)` | 与主表生命周期一致，按 `record_no` 联查可同步裁剪 |
| 规则/配置内容去重定义表（`*_def`） | 否 | `PRIMARY KEY (id)`，`UNIQUE KEY uk_content_hash (content_hash)` | 体量小、跨年高频复用、依赖全局唯一键去重 |
| 周期累计表、偏好配置表、导出模板表 | 否 | `PRIMARY KEY (id)` | 无 `record_no` 维度，行量有界 |
| 事务发件箱表（`event_outbox`） | 否 | `PRIMARY KEY (id)` | 生命周期短（投递完成后定期清理），需要全局按状态与 ID 扫描 |

> [!WARNING]
> **MySQL 原生分区的硬性约束**：表上每一个 `UNIQUE KEY`（含 `PRIMARY KEY`）**必须包含分区键的全部列**。因此，类似外部支付流水号 `pay_serial_no` 只能建复合唯一索引 `(pay_serial_no, record_no)`，它**只能防止同一单据内重复，无法跨年防止两张不同单据撞号**。全局唯一性必须在应用层通过“写前等值校验 + 分布式幂等锁”或独立的轻量级全局唯一索引表兜底。

## 3. 查询归一化与分区裁剪核心设计

### 3.1 单源归一化器：防止列表与导出“口径漂移”

将查询条件翻译逻辑下沉至独立的 API 共享工具类（如 `RecordQueryNormalizer`），同时服务后台分页列表、多维度统计指标与异步导出任务，集中收口 4 条规则：

1. **默认窗口兜底**：用户未传起止时间时，自动回落至最近 `defaultRangeDays`（如 30 天），禁止无界扫全库。
2. **日期边界智能扩展**：前端仅选择日期时，结束时间通常落在 `00:00:00`；若不处理，当天产生的数据会被全部漏掉。归一化器保留用户显式挑选的时分秒，**仅当结束时间恰为 `00:00:00.000` 时扩展至当天 `23:59:59`**。
3. **跨度硬上限与精确单号豁免**：非精确单号查询强制校验 `ChronoUnit.DAYS.between(start, end) + 1 <= maxRangeDays`（如 90 天）；按精确 `record_no` 查询时豁免跨度拦截，兼顾安全与客服排障。
4. **时间范围翻译为 `record_no` 半开区间**：将 `[start, end]` 翻译为 `[prefix + format(start), prefix + format(end + 1s))`，驱动 MySQL 优化器直接完成原生分区裁剪（Partition Pruning）。

### 3.2 主时间列 vs 非单调事件列：下界回看 `Δ` 近似双侧裁剪

这是字典序单号分区最精妙的设计点。对于不同时间口径，订单创建时刻（编码在 `record_no` 中）与查询目标列的偏序关系不同：

- **主创建口径（`CREATED`）**：`record_no` 时间与 `created_time` 一致，天然支持**双侧精确裁剪**：
  `record_no >= 'REC' + start` 且 `record_no < 'REC' + (end + 1s)`。
- **异步事件口径（如 `FINISHED` / `SCHEDULED` / `AFTER_SALE`）**：事件发生时间一定 **不早于** 单据创建时间（`event_time >= created_time`），因此：
  - **上界严格成立**：`record_no < 'REC' + (end + 1s)`，未来创建的单据绝不可能产生早于 `end` 的事件；
  - **直接加下界会漏单**：某笔 2 个月前创建的单据可能今天才发生售后或履约；
  - **解法——硬上限下界回看 `Δ`**：利用业务硬约束（例如创建到履约最长不超过 `Δ_finish = 1天`、最长提前期不超过 `Δ_window = 90天`、最大售后窗口不超过 `Δ_after = 30天`），补出安全下界 `start - Δ`，实现**不漏数据的近似双侧裁剪**。

```java
/**
 * 将业务时间口径翻译为 record_no 半开区间，驱动 MySQL 原生分区裁剪。
 *
 * - CREATED 口径：双侧精确裁剪
 * - 异步事件口径：严格上界 + 硬上限回看 Δ 补下界（近似双侧裁剪）
 */
public static RecordNoRange toRecordNoRange(
        TimeDimension dim, LocalDateTime start, LocalDateTime end,
        String prefix, LookbackConfig lookback) {
    if (!StringUtils.hasText(prefix)) {
        return RecordNoRange.none();
    }
    String from = null;
    String to = (end != null) ? prefix + formatTimestamp(end.plusSeconds(1)) : null;

    if (dim == TimeDimension.CREATED) {
        if (start != null) {
            from = prefix + formatTimestamp(start);
        }
    } else {
        long deltaSeconds = resolveLookbackSeconds(dim, lookback);
        if (start != null && deltaSeconds > 0) {
            // Δ 必须是业务可保证的硬上限；若某场景无法给出上限则置 0，仅保留上界
            from = prefix + formatTimestamp(start.minus(Duration.ofSeconds(deltaSeconds)));
        }
    }
    return new RecordNoRange(from, to);
}

private static long resolveLookbackSeconds(TimeDimension dim, LookbackConfig cfg) {
    if (cfg == null) {
        return 0L;
    }
    return switch (dim) {
        case FINISHED -> cfg.getFinishMaxSeconds();     // 如 86400s
        case SCHEDULED -> cfg.getAdvanceMaxSeconds();  // 如 90d
        case AFTER_SALE -> cfg.getAfterSaleMaxSeconds(); // 如 30d
        default -> 0L;
    };
}
```

> [!CAUTION]
> **回看 `Δ` 的生死线**：`Δ` 必须是系统规则层面强制守住的**硬上限**（例如超时窗口配置或售后窗口天数上限）。一旦允许人工无上限绕过窗口创建超期记录，回看裁剪就会静默漏掉历史记录。对于允许任意长跨度的外部对账口径，应提供显式开关关闭下界裁剪（仅保留上界）。

### 3.3 子表同步裁剪、交集下推与三段式排序分页

当查询包含多张关联子表过滤（例如同时按支付平台、结算主体、售后状态筛选）时，直接 `LEFT JOIN` 多张年度分区表极易让优化器选错驱动表并炸开笛卡尔积。更稳妥的工程模式是：

1. **子表查询同步携带 `record_no` 上下界**：将归一化后的 `[orderNoFrom, orderNoTo)` 透传给每一个子表查询，确保子表扫描也只落入目标年份分区。
2. **关联集合交集下推 + 空集合短路**：各高级过滤条件分别查出轻量 `Set<String> recordNos` 后在内存执行 `retainAll` 求交集；若任意一组交集为空，**立刻短路返回**或下推恒假条件（如 `record_no = '-1'`），禁止生成空 `IN ()` 语法错误或无效全扫。
3. **按子表时间排序采用“三段式分页”**：主表无法直接按子表事件列做 `ORDER BY` 分页时，拆成三步：
   - 第一步：用主表及非排序条件先解析出命中单据号集合 `hitRecordNos`；
   - 第二步：在子表上带 `record_no IN (hitRecordNos)` 与当前生效标志 `is_current = 1` 按事件列倒序执行 SQL 分页，拿到本页 `pageRecordNos`；
   - 第三步：按 `pageRecordNos` 批量回查主表并在内存中按页序重新对齐还原。

> [!TIP]
> 在按多状态页签输出分组统计（`statusCount`）时，查询某个维度（如“取消原因分布”）前必须临时屏蔽其他状态维度的筛选条件并在 `finally` 中恢复原请求对象，避免用户勾选某个主状态后导致其他页签计数互相污染为 0。

## 4. `REORGANIZE PARTITION` 幂等自动维护与 `p_max` 守卫

建表时通常会预建「当前年 ~ 当前年 + N」（例如 N=2，即覆盖未来两年）再加上一个兜底分区 `p_max VALUES LESS THAN (MAXVALUE)`。后续每年如何安全追加分区，直接决定系统能否平稳跨年。

### 4.1 为什么必须用 `REORGANIZE` 而非 `ADD PARTITION`

在 MySQL 中，只要表末尾已经存在 `VALUES LESS THAN (MAXVALUE)`，直接执行：

```sql
ALTER TABLE record_main ADD PARTITION (PARTITION p2029 VALUES LESS THAN ('REC2030'));
```

会立刻触发 **`ERROR 1493 (HY000): VALUES LESS THAN value must be strictly increasing for each partition`**。正确的做法是利用 `REORGANIZE PARTITION p_max INTO (...)` **原子拆分兜底分区**，同时一次性补齐所有缺失年份并重新挂回 `p_max`。

### 4.2 幂等维护 Job 核心实现

```java
/**
 * 分区维护定时任务（建议低峰期每季度执行一次，幂等可重入）。
 */
@XxlJob("recordPartitionMaintain")
public void run() {
    int prebuildYears = properties.getPartition().getPrebuildYears();
    String prefix = properties.getRecordNoPrefix();
    long alertRows = properties.getPartition().getMaxvalueAlertRows();
    int targetYear = Year.now().getValue() + prebuildYears;

    int maintained = 0;
    for (String table : PARTITIONED_TABLES) {
        Integer maxYear = findMaxYearPartition(table);
        if (maxYear == null || maxYear >= targetYear) {
            continue; // 非分区表或已覆盖目标年份，幂等跳过
        }
        // 从 maxYear + 1 开始拆分，规避 Duplicate partition name 错误
        reorganizeFromMax(table, prefix, maxYear + 1, targetYear);
        maintained++;
        log.info("分区已补齐: table={}, fromYear={}, toYear={}", table, maxYear + 1, targetYear);

        long pMaxRows = queryPMaxRows(table);
        if (pMaxRows > alertRows) {
            log.warn("p_max 非空告警: table={}, estimatedRows={}, threshold={}",
                    table, pMaxRows, alertRows);
            // 接入告警通道通知值班人员：跑量用尽或维护任务长期失效的唯一信号
        }
    }
    XxlJobHelper.log("分区维护完成: maintained={}, targetYear={}", maintained, targetYear);
}

private Integer findMaxYearPartition(String table) {
    List<Map<String, Object>> rows = jdbcTemplate.queryForList(
            "SELECT PARTITION_NAME FROM information_schema.PARTITIONS "
                    + "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?",
            table);
    Integer maxYear = null;
    for (Map<String, Object> row : rows) {
        String name = String.valueOf(row.get("PARTITION_NAME"));
        if ("p_max".equals(name) || !name.matches("p\\d+")) {
            continue;
        }
        int year = Integer.parseInt(name.substring(1));
        if (maxYear == null || year > maxYear) {
            maxYear = year;
        }
    }
    return maxYear;
}

private void reorganizeFromMax(String table, String prefix, int fromYear, int toYear) {
    // table 名仅来自内部白名单常量，禁止拼入外部输入
    StringBuilder ddl = new StringBuilder("ALTER TABLE ")
            .append(table)
            .append(" REORGANIZE PARTITION p_max INTO (");
    for (int year = fromYear; year <= toYear; year++) {
        ddl.append("PARTITION p").append(year)
                .append(" VALUES LESS THAN ('").append(prefix).append(year + 1).append("'), ");
    }
    ddl.append("PARTITION p_max VALUES LESS THAN (MAXVALUE))");
    jdbcTemplate.execute(ddl.toString());
}
```

### 4.3 `p_max` 恒空不变量与估算行数告警

维护 `p_max` **恒空**是 `REORGANIZE` 能够瞬时完成（毫秒级元数据变更）的前提。一旦由于任务暂停或时钟异常导致新数据落入 `p_max`：

- 数据不会丢失，但未来某一天补建年份分区时，`REORGANIZE p_max` 必须**扫描并搬迁 `p_max` 中的全部存量行**，演变为耗时数分钟甚至锁表的灾难性 DDL。
- 因此，`information_schema.PARTITIONS.TABLE_ROWS`（虽是估算值，但判断是否为 `> 0` 足以作为早期信号）必须接入定期巡检与告警，同时确保 `prebuildYears >= 2`，给故障修复留出充足的缓冲时间。

## 5. 分布式扫表分片、游标推进与延迟消息双保险

高并发交易系统的后端通常同时跑着多类周期性扫表任务（待支付超时关单、执行中状态轮询、超时强关、历史字段回填等）。如果全部用 `SELECT ... WHERE status = ? LIMIT 100`，一旦前 100 条遇到下游异常连续失败，后面的数万条正常单据会被永久饿死。

### 5.1 分片广播 + Redis 游标 + 失败 ZSET 三件套

```text
  单轮调度（XXL-Job 分片广播：shardIndex / shardTotal）
     │
     ├─► 1. 弹出失败重试 ZSET（score=入队时间戳，按 FIFO 优先重试）
     │      └─ 记录本轮已处理的 retryIds；仍失败者重新 add 回 ZSET
     │
     ├─► 2. 按条件扫描（强制带时间下界 + id > cursor + MOD(id, total)=index）
     │      ├─ 查空且 cursor > 0 ──► 游标归零，从 0 再补拉一轮防止漏尾
     │      ├─ 结果 < BATCH_SIZE ──► 重置游标至 0（本轮扫完一圈）
     │      └─ 结果 == BATCH_SIZE ─► 保存本批最后一条 id 为新 cursor
     │
     └─► 3. 遍历主批次（跳过已出现在 retryIds 中的记录，防同轮双处理）
            └─ 单条处理失败 ──► 写入失败 ZSET，不阻断游标推进
```

三个核心组件职责极其正交：

1. **`JobSharding`（水平分片）**：仅在 `shardTotal > 1 && shardIndex >= 0 && shardIndex < shardTotal` 时追加 `MOD(id, shardTotal) = shardIndex`，单实例或本地无调度上下文时自动退化为不加条件，保持行为兼容。
2. **`JobCursor`（无饥饿推进）**：以 `app:job:cursor:{jobName}:{shardIndex}` 按分片隔离存储上一批最大主键 ID。遇到批次尾端查空且 `cursor > 0` 时立即复位从头回绕，防止处于游标前半段的刚超时新记录要等到下一调度周期才被处理。
3. **`JobRetryQueue`（异常兜底隔离）**：游标正常往前推，失败单据 ID 按 `System.currentTimeMillis()` 写入 Redis ZSET；下一轮先弹出重试并记录 `retryIds` 防止与主批次撞车。遇到非数字脏历史值直接静默丢弃，避免阻塞重试队头。

### 5.2 MQ 绝对定时消息与 DB 真相源双保险

仅靠轮询 Job 会存在“秒级延迟 + 无谓空扫”，仅靠延迟队列又容易在“网络抖动丢消息”或“单据截止时间被业务延期”时失守。最佳实践是**“MQ 精准触发为主 + 扫表 Job 兜底为辅”**：

- **绝对投递时间**：使用支持任意时间戳的定时消息（如 RocketMQ 5.x `syncSendDeliverTimeMills`），摆脱固定延迟等级的限制；且发消息动作异步旁路执行，失败仅打错误日志，不阻塞创建主事务。
- **始终以 DB 状态与时间为唯一真相**：延迟消息Payload 中携带的预期关闭时间仅用于排查；消费端加单据分布式锁后必须重新查库：
  - 已达终态 → 直接幂等忽略；
  - `db.estimatedCloseTime > now`（说明单据已延期）→ 按新时间重新投递，且严格限制 `maxReschedule` 次数（超限后退回 Job 兜底，避免死循环重投风暴）；
  - 确实到期 → 走统一的超时处理器。
- **交叉态防御红线**：在轮询任务中必须明确区分“前置等待态”与“已提交下游执行态”。例如对于“正在上游执行中（`PROCESSING`）”的单据，**即使本地锁/前置状态记录失败或缺失，也严禁直接本地关单**，必须先反查上游真实结果或等待超时流程查单裁决，杜绝“上游已成功履约、本地却释放关单”的状态不一致事故。

## 6. 方案权衡与线上避坑清单

### 6.1 数据规模扩展方案权衡

| 维度 | MySQL 原生 `RANGE COLUMNS` 年度分区 | 分库分表中间件（如 ShardingSphere） | 定期归档脚本（冷热双表） |
| :--- | :--- | :--- | :--- |
| 业务与 SQL 改造成本 | 低（复用单库事务与原生 SQL） | 高（跨片事务、JOIN/排序受限） | 中（历史查询需双表路由） |
| 关联子表同构裁剪 | 极佳（共享 `record_no` 分区键） | 需配置绑定表，维护复杂 | 归档一致性编排复杂 |
| 跨年数据清理/归档 | 极快（`DROP/EXCHANGE PARTITION`） | 按分片路由清理 | 批量 `DELETE` 易产生大事务与碎片 |
| 单库写入吞吐天花板 | 受单主库 IOPS/CPU 限制 | 可水平扩展多主库 | 受单主库限制 |
| 适用规模 | 单表年增百万～数千万、总亿级内 | 单库写入饱和或十亿级以上 | 历史读极少且查询口径固定 |

### 6.2 线上高频避坑清单

- [ ] **动态拼 SQL 注入隐患**：构造 `EXISTS` 子查询筛选子表字段时，严禁通过 `replace("'", "")` 等土办法手工拼接关键词字符串（如 `LIKE '%kw%'`）；必须使用 MyBatis / QueryWrapper 提供的参数化占位符（如 `{0}`）或独立 Mapper XML 绑定。
- [ ] **单表 `MOD(id, total)` 的隐藏扫描成本**：`MOD(id, shardTotal) = shardIndex` 无法使用 `id` 主键的范围索引，必须依赖前导的高选择度索引（如 `(status, close_time)` 或时间下界 `created_time >= now - 40d`）先把候选集收敛，再在内存中过滤余数；同时注意游标条件 `id > cursor` 与过滤条件的联合索引设计。
- [ ] **`IN (id1, id2, ...)` 导致分区裁剪失效**：虽然主键 `id` 是全局雪花 ID，但数据库优化器只认分区键 `record_no`。批量导出勾选 ID 时若只传 `id IN (...)` 不带 `record_no` 范围，查询仍会扫遍所有年份分区。
- [ ] **兼容 `OR` 分支破坏索引**：查询入口若将 `record_no = ? OR ext_no = ? OR id = ? OR EXISTS(...)` 写在一个 `WHERE` 块里，会退化为低效全扫描；高流量场景应拆为前缀特征路由或先查轻量索引表定位 `record_no`。
- [ ] **重试 ZSET 缺乏并发防抖与上限**：单条单据若因永久数据损坏每次处理都抛异常并被无限 `add` 回 `JobRetryQueue`，会逐渐把队列塞成毒消息堆积池。生产中应增加重试次数计数、指数退避 `score`（`now + backoff`）和超限死信告警。
- [ ] **忘记核验 `p_max` 非空状态**：千万不要等到跨年报警才发现维护 Job 早就停跑了；把 `p_max` 的 `TABLE_ROWS > 0` 纳入常规监控告警，并给维护任务预留至少 2 年提前量。
- [ ] **子表 `record_no` 范围与主表口径不一致**：在主表按事件列加回看 `Δ` 裁剪时，若子表忘记同步追加相同的 `[from, to)`，子表仍会退化为全历史扫描，成为整个联查链路的短板。
