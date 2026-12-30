---
title: 异步导出平台架构设计：双模式执行器、流式 ZIP 管道、防重恢复与可重试通知
category: 技术沉淀
tags: [异步导出, 流式处理, MyBatis, Redis, 可靠性, SpringBoot]
date: 2026-12-30
updated: 2026-12-30
summary: 基于通用导出服务实践，拆解行式模板与制品式双模式异步执行器、MyBatis 动态 SQL 游标分页、PipedStream 边压边传、参数规范化防重、实例级并发闸门、轻量 Outbox 可重试结果通知及滞留恢复与分级清理机制。
---

# 异步导出平台架构设计：双模式执行器、流式 ZIP 管道、防重恢复与可重试通知

中后台系统中，“导出 Excel / CSV / ZIP”看似是最普通的 CRUD 延伸，却往往是线上 OOM、慢 SQL 雪崩与工单投诉的高发区：用户连续点击三次百万级明细导出，Tomcat 线程被拖死、数据库 CPU 飙满；服务滚动发布中断了异步任务，记录永远停在“生成中”；文件上传成功但元数据登记失败，页面显示“已完成”却点击报错。

本文提炼自独立导出微服务（`export-service`）的工程实践，系统拆解一套可复用的 **双模式异步导出架构**：涵盖模板驱动与制品直写双链路、动态 SQL 游标分页、流式 ZIP 上传管道、防重与并发闸门、轻量 Outbox 结果通知，以及滞留恢复和过期清理闭环。文中所有模块名、标识与示例字段均已去业务化抽象。

## 1. 背景与痛点

传统“Controller 同步查库 + 内存构造 Workbook + 直接写响应流”方案在规模增长后会暴露 6 类典型问题：

- **网关超时与堆内存暴涨**：大结果集一次查入内存并生成完整 Excel 对象，极易触发网关 `504` 超时或直接引发 JVM OOM。
- **深翻页 `OFFSET` 性能坍塌**：分包导出采用 `LIMIT 10000 OFFSET 400000` 时，数据库仍需扫描并丢弃前 40 万行，越靠后的分包耗时呈线性甚至平方级放大。
- **重复点击叠加资源雪崩**：用户未收到即时反馈时反复点击导出，同一份重查询在短时间内并发执行多次，拖垮从库甚至影响核心在线写入。
- **权限作用域在异步链路被伪造或丢失**：异步线程脱离了原始 HTTP 请求上下文，若盲目信任提交参数 JSON 中的租户/用户字段，极易产生跨租户越权导出。
- **终态一致性断裂**：对象存储上传成功但文件服务登记失败，若忽略错误仍标记 `DONE`，会产生“无法下载的假成功”；结果通知发 MQ 失败若无补发机制，用户永远收不到完成提醒。
- **任务滞留与对象残留**：应用发版强杀或线程池满导致 `PENDING` 任务失踪；过期导出文件长期堆积在对象存储中产生无效存储成本。

## 2. 设计目标与整体架构

### 2.1 双模式与核心原则

| 维度 | 行式模板模式（Row-based） | 制品式模式（Artifact-based） |
| --- | --- | --- |
| **适用场景** | 常规表格明细、可配置字段裁剪、多格式（XLSX/CSV/JSON）统一输出 | 多 Sheet 定制报表、自定义样式、多文件打包、非标准结构产物 |
| **数据读取** | `SqlTemplateExecutor` 动态 SQL 分批/游标查询（或 Handler 自定义查询） | Handler 自行控流并写入 `ArtifactWriter` 临时文件 |
| **列控制** | `ExportFieldSelector` 严格白名单校验与裁剪，保持模板顺序 | 由 Handler 完全控制输出结构与命名 |
| **无数据策略** | 默认生成仅含表头的空文件（特定模块可配置显式业务提示） | 产物条目列表为空时按业务提示显式失败 |
| **产物打包** | 单包直传；多包按 `PipedStream` 流式压缩为 ZIP 上传 | 单条目非 ZIP 任务直传；多条目或 `.zip` 契约任务打包上传 |

### 2.2 任务状态机与端到端执行架构

```text
提交导出请求
  │  1. DedupService: 参数/字段归一化 + SHA-256 + Redis SET NX (30s 防重)
  │  2. 写入导出任务表 (status = PENDING, 保存归属作用域字段)
  │  3. 投递异步线程池 (@Async("exportExecutor"))
  ▼
[PENDING] ◄── 滞留 > 2min 由 ExportPendingRecoverJob 自动重提（最多 3 次，超限置 FAILED）
  │
  │  4. 重资源模块先抢实例级 Semaphore 并发闸门（未获许可快速失败）
  │  5. 从任务表回读租户/操作人作用域，强制覆盖请求 JSON 中的同名字段
  ▼
[GENERATING]
  │  6. 加载模板快照 + 参数规则引擎预处理 + Handler.preprocess
  ├─ 分支 A：ArtifactExportHandler（制品式）
  │    └─ TempFileArtifactWriter 写隔离临时目录 -> 单文件直传 / 多文件打 ZIP
  │    └─ try-with-resources close() 递归清理临时目录
  └─ 分支 B：行式模板导出
       ├─ ExportFieldSelector 白名单校验并裁剪列
       ├─ 分批/游标查询（QUERY_CHUNK_SIZE=10000 或 Handler 小批次）
       ├─ preload 批量预取 -> 配置驱动行转换 -> Handler.transformRow 覆盖
       └─ 单包直接上传 / 多包 PipedOutputStream 边压边流式上传 ZIP
  │
  │  7. 在基础文件服务登记元数据（返回 fileId；失败必须显式抛出，防假成功）
  │  8. 落库 ExportTaskFile 记录（保留下载统计载体）
  ▼
终态 [DONE] / [FAILED]
  │  9. 轻量 Outbox：落库前 prepare(notify_status=PENDING, attemptNo=retry+1)
  │  10. 落库后尽力 publish MQ -> 成功则条件更新 notify_status=SENT
  │       └─ MQ 抖动保持 PENDING，由 ExportResultNotifyJob 定时补发
  ▼
[EXPIRED]（ExportFileCleanupJob：expire_time 优先，历史 finish_time+N 天兜底）
  └─ 删除对象存储实体与基础文件记录，保留 task_file 供历史下载次数展示
```

## 3. 关键实现与配置拆解

### 3.1 参数规范化防重与作用域保护

防重锁不仅要对查询条件做哈希，还必须处理 **Map 遍历顺序差异** 与 **导出字段选择差异**，并通过归属命名空间隔离不同用户/租户：

```java
public boolean checkAndMark(String ownerKey, String moduleKey,
                            Map<String, Object> params, List<String> fields) {
    String key = "app:export:dedup:" + ownerKey + ":" + moduleKey
            + ":" + hashParamsWithFields(params, fields);
    Boolean ok = redis.opsForValue().setIfAbsent(key, "1", Duration.ofSeconds(30));
    return Boolean.TRUE.equals(ok);
}

private String hashParamsWithFields(Map<String, Object> params, List<String> fields) {
    // 使用 TreeMap 对参数键排序，消除 JSON 字段顺序不同造成的伪新请求
    TreeMap<String, Object> sorted = new TreeMap<>(
            params == null ? Collections.emptyMap() : params);
    StringBuilder sb = new StringBuilder();
    for (Map.Entry<String, Object> e : sorted.entrySet()) {
        sb.append(e.getKey()).append('=').append(e.getValue()).append('&');
    }
    if (fields != null && !fields.isEmpty()) {
        List<String> sortedFields = fields.stream().sorted().toList();
        sb.append("fields=").append(String.join(",", sortedFields));
    }
    return sha256(sb.toString());
}
```

而在异步执行线程中，必须将任务表中的可信归属信息**反向覆盖**进参数字典，防止请求体伪造跨租户参数：

```java
if (isExternalPortalTask(task)) {
    params.put("tenantId", task.getTenantId());
    params.put("scopeType", task.getScopeType());
    params.put("accountId", task.getAccountId());
    params.put("createUserId", 0L);
    params.put("createUserName", task.getCreateUserName());
} else {
    params.put("createUserId", task.getCreateUserId());
    params.put("createUserName", task.getCreateUserName());
}
```

### 3.2 动态 SQL 模板与游标分页（消除深翻页）

`SqlTemplateExecutor` 复用 MyBatis 原生的 `XMLLanguageDriver` 解析 `<script>` 动态 SQL 模板，使配置化模板天然具备 `<if>`、`<foreach>` 与参数绑定防注入能力。同时原生支持 `OFFSET` 与 **Keyset 游标分页**双模式：

```java
public List<Map<String, Object>> queryPageByCursor(DataSource ds, String sqlTemplate,
                                                   Map<String, Object> params,
                                                   Object cursor, int limit) {
    Map<String, Object> effective = params == null ? new HashMap<>() : new HashMap<>(params);
    effective.put("cursor", cursor);
    BoundSql boundSql = parse(sqlTemplate, effective);
    // 模板自身声明: <if test="cursor != null">AND id &lt; #{cursor}</if> ORDER BY id DESC
    String pageSql = boundSql.getSql() + " LIMIT " + limit;
    try (Connection conn = ds.getConnection();
         PreparedStatement stmt = conn.prepareStatement(pageSql)) {
        bindParameters(stmt, boundSql, effective);
        try (ResultSet rs = stmt.executeQuery()) {
            return readRows(rs);
        }
    } catch (SQLException e) {
        throw new RuntimeException("执行导出游标分页 SQL 失败: " + e.getMessage(), e);
    }
}
```

在执行器的分批循环中，游标保存在 `ExportContext` 中**跨批次、跨分包保留**；同时显式校验每批末条记录的游标列非空，避免游标为 `null` 时重复扫第一页引发死循环：

```java
if (cursorMode) {
    Object nextCursor = rows.get(rows.size() - 1).get(template.getCursorField());
    if (nextCursor == null) {
        throw new BizException("导出游标字段为空：" + template.getCursorField());
    }
    ctx.setCursor(nextCursor);
}
```

### 3.3 流式 ZIP 管道与制品隔离写入

#### (1) 行式多包：边压缩边上传对象存储

当总行数超过单文件上限 `maxRowsPerFile`（如 50 万行）时，通过 `PipedOutputStream` + `PipedInputStream` 将 Zip 压缩线程与对象存储上传线程解耦为生产者-消费者管道，避免在本地磁盘或内存中同时留存完整多包副本与完整 ZIP 字节流：

```java
PipedOutputStream pos = new PipedOutputStream();
PipedInputStream pis = new PipedInputStream(pos, 8192);
CountingOutputStream counting = new CountingOutputStream(pos);

CompletableFuture<Void> uploadFuture = CompletableFuture.runAsync(() ->
        storageClient.putObject(pis, zipKey, "application/zip", true));

try (ZipOutputStream zos = new ZipOutputStream(counting)) {
    for (int i = 0; i < totalPackages; i++) {
        List<Map<String, Object>> subRows = queryChunked(...);
        if (subRows.isEmpty()) {
            continue; // 避免行展开边界偏差产出仅有表头的空条目
        }
        FileBuilder.BuiltFile built = fileBuilder.build(snap, subRows);
        zos.putNextEntry(new ZipEntry(nameBody + "-" + (i + 1) + "." + fileSuffix));
        built.input().transferTo(zos);
        zos.closeEntry();
    }
    zos.finish();
}
uploadFuture.get();
long zipSize = counting.getCount();
```

#### (2) 制品式：`TempFileArtifactWriter` 安全隔离

制品式导出允许 Handler 写入任意复杂格式的多个文件，关键安全设计是**临时落盘名与逻辑产物名彻底解耦**，杜绝文件名携带 `../` 或路径分隔符导致的路径穿越漏洞：

```java
public final class TempFileArtifactWriter implements ArtifactWriter, AutoCloseable {
    private final Path dir;
    private final List<ArtifactEntry> entries = new ArrayList<>();

    public TempFileArtifactWriter() throws IOException {
        this.dir = Files.createTempDirectory("export-artifact-");
    }

    @Override
    public OutputStream newEntry(String fileName, String contentType) throws IOException {
        // 物理文件名由系统随机生成，原始 fileName 仅保存在元数据用于上传/ZIP 条目名
        Path path = Files.createTempFile(dir, "entry-", ".tmp");
        entries.add(new ArtifactEntry(fileName, contentType, path));
        return Files.newOutputStream(path);
    }

    @Override
    public void close() {
        try (Stream<Path> paths = Files.walk(dir)) {
            paths.sorted(Comparator.reverseOrder()).forEach(path -> {
                try {
                    Files.deleteIfExists(path);
                } catch (IOException e) {
                    log.warn("删除临时文件失败 path={}", path, e);
                }
            });
        } catch (IOException e) {
            log.warn("清理临时目录失败 dir={}", dir, e);
        }
    }
}
```

此外，ZIP 打包环节还固化了两个契约细节：
- **条目重名去重**：`uniqueZipEntryName` 在同名时自动追加 `-1`、`-2` 后缀，避免因重复文件名称触发 `ZipException: duplicate entry`。
- **后缀契约一致**：模板声明 `fileSuffix = "zip"` 时，即使只有一个条目也必须打包为 ZIP，防止出现“文件名叫 `.zip`、内容却是 `.xlsx`”。

### 3.4 轻量级并发闸门与字段白名单裁剪

对于耗时重查询模块，在执行器入口通过实例内 `Semaphore` 做快速失败保护（多副本全局上限为 `maxConcurrent × 副本数`，需集群级硬上限时可平滑替换为 Redisson 信号量）：

```java
public boolean tryAcquire() {
    long timeoutSeconds = properties.getAcquireTimeoutSeconds();
    if (timeoutSeconds <= 0L) {
        return semaphore.tryAcquire();
    }
    try {
        return semaphore.tryAcquire(timeoutSeconds, TimeUnit.SECONDS);
    } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        return false;
    }
}
```

字段裁剪器 `ExportFieldSelector` 采用**严格白名单**策略：任一传入字段键不在模板定义中立即抛业务异常（拒绝静默丢列），命中列则严格按模板预设顺序输出。

### 3.5 可靠性闭环：轻量 Outbox、滞留恢复与分级清理

#### (1) 结果通知可重试发布（轻量 Outbox）

在将任务状态更新为 `DONE` / `FAILED` **之前**，先在内存实体中打上待发标记与幂等版本号；落库后尽力发送 MQ，成功则采用**条件更新**置为已发，避免并发重复覆盖：

```java
// 1. 落终态前准备（随任务主状态同一次 UPDATE 原子落盘）
public void prepare(ExportTask task) {
    if (!requiresSiteNotice(task)) {
        // 无站内通知的外部任务直接标记已处理，避免补发 Job 反复空扫
        task.setNotifyStatus(NOTIFY_SENT);
        return;
    }
    task.setNotifyStatus(NOTIFY_PENDING);
    task.setNotifyAttempt(attemptNo(task)); // retryCount + 1
}

// 2. 落终态后尽力发布（eventId 含 taskId + attemptNo，消费端据此幂等）
event.setEventId("export-result:" + task.getId() + ":" + attemptNo);
mqSender.syncSend(TOPIC_EXPORT_RESULT, event);

// 3. 成功后条件更新
taskMapper.update(null, new UpdateWrapper<ExportTask>()
        .eq("id", taskId)
        .eq("notify_status", NOTIFY_PENDING)
        .set("notify_status", NOTIFY_SENT)
        .set("notify_attempt", attemptNo));
```

当 MQ 短时不可用时，任务保持 `notify_status = 0`，由定时任务 `ExportResultNotifyJob`（`LIMIT 200` 按 `id ASC`）扫描补发，实现“终态更新成功 ⇒ 通知最终必达”。

#### (2) 滞留恢复与分级过期清理

| 运维任务 | 触发策略 | 核心逻辑与安全约束 |
| --- | --- | --- |
| **PENDING 恢复任务** | 定时扫描 `status=PENDING` 且 `create_time < now - 2min` | `retryCount < 3` 时递增计数并重新提交执行；达上限则显式置 `FAILED` 并触发结果通知（封口，防止无限重试） |
| **过期清理任务** | 优先扫 `expire_time <= now`，余量回退扫 `expire_time IS NULL AND finish_time < now - retentionDays` | 逐个删除基础文件记录与底层对象存储文件后置任务为 `EXPIRED`；**保留 `task_file` 元数据行**，保证下载中心仍可展示历史下载次数 |

> [!IMPORTANT]
> **登记失败必须显式失败**：异步上传对象存储完成后，需向文件元数据服务换取可下载的 `fileId`。若该 RPC 失败或返回空，必须抛出异常把任务置为 `FAILED`，**严禁**吞掉异常把任务置为 `DONE`，避免前端出现“已生成却永远 404”的假成功。

## 4. 方案权衡与线上避坑

### 4.1 关键设计权衡对比

| 权衡点 | 轻量方案（当前常见实现） | 强化方案（大规模/高吞吐演进） | 选型建议 |
| --- | --- | --- | --- |
| **分页策略** | `LIMIT + OFFSET`（实现简单，适合总行数 < 5 万） | Keyset 游标分页（恒定索引扫描，适合 10 万~千万级） | 有唯一递增/递减排序键的大表导出优先切游标 |
| **文件缓冲** | `ByteArrayOutputStream` 内存转 `byte[]`（无磁盘 IO） | `SXSSFWorkbook` / `TempFileArtifactWriter` 落盘流式写 | 单文件超过 5~10 万行时优先落盘，消除堆内存尖峰 |
| **并发闸门** | 实例内 `Semaphore`（零外部依赖，适合单服务少量副本） | Redisson `RSemaphore` / 独立导出队列（严格全局并发上限） | 多副本扩容至 5+ 实例且 DB 负载敏感时升级全局闸门 |
| **任务调度** | `@Async` + 定时扫 `PENDING` 恢复 | RocketMQ / Kafka 任务队列 + 租约心跳续期 | 对崩溃即时恢复与削峰要求更高时引入消息队列分发 |

### 4.2 源码级实战避坑清单

1. **`PipedOutputStream` / `PipedInputStream` 的异常死锁陷阱**：
   - 若消费线程（`uploadFuture`）提前抛错退出但未关闭 `pis`，生产线程写满 `8192` 字节缓冲区后将**永久阻塞**；反之亦然。
   - **修复实践**：确保 `uploadFuture` 在 `finally` 中关闭 `pis`，且生产线程异常时关闭 `pos` 后再调用 `uploadFuture.whenComplete(...)` 或带超时的 `uploadFuture.get(timeout)`；同时可根据吞吐需求将管道缓冲扩大至 `64KB~256KB` 以减少线程上下文切换。
2. **`EasyExcel` 对 `java.sql.*` 时间类型的精确匹配陷阱**：
   - EasyExcel 内置转换器按声明类精确匹配，`java.sql.Date`、`java.sql.Timestamp`、`java.sql.Time` 并不会自动命中 `java.util.Date` 转换器，直接写入会报错。
   - 必须在构建层统一归一化：`java.sql.Date -> LocalDate`、`Timestamp -> LocalDateTime`、`Time -> String`。
3. **CSV 时间格式化与公式注入防护**：
   - 直接调用 `LocalDateTime.toString()` 会输出带 `T` 的 ISO 字符串，建议显式格式化为 `yyyy-MM-dd HH:mm:ss`；按 RFC 4180 转义逗号、双引号与换行。
   - 若导出内容包含用户自由输入文本，以 `=`、`+`、`-`、`@` 开头的单元格在电子表格软件中可能触发公式注入，面向外部用户的报表建议按策略前置单引号或制表符转义。
4. **滞留恢复任务的多副本重复执行**：
   - 若定时恢复任务在多个副本上并发扫描同一个 `PENDING` 列表，可能重复提交同一 `taskId`。调度层应配置单机串行路由，并在领任务前使用条件更新（`UPDATE ... SET status='GENERATING', retry_count=retry_count+1 WHERE id=? AND status='PENDING'`）做抢占式 CAS。
5. **复杂动态 SQL 的 `SELECT COUNT(*)` 放大**：
   - `SELECT COUNT(*) FROM (<原 SQL>) AS total` 在含多表关联或聚合的 SQL 上会完整执行一遍查询计划。对于百万级导出，可允许模板配置独立的轻量计数 SQL 或改用“不预估总条数、直接游标分批直至空批”的流式模式。
6. **防重哈希的边界碰撞**：
   - 直接拼接 `k=v&` 在极少数情况下（如值中自带 `&` 或 `=`）存在键边界歧义，改进方案是对规范排序后的 `Map` 使用确定性 JSON 序列化（如 Jackson `ORDER_MAP_ENTRIES_BY_KEYS`）再做 SHA-256。

> [!WARNING]
> **注意 `GENERATING` 状态失联场景**：仅靠扫描 `PENDING` 无法恢复“已进入 `GENERATING` 后容器被 OOMKilled”的僵尸任务。线上建议补充 `heartbeat_time` 或按 `update_time < now - maxJobDuration` 的超时巡检，将长期卡死的 `GENERATING` 任务回收或显式置为失败并告警。

## 5. 落地检查清单

- [ ] 导出入口已接入参数 + 字段集合规范化 SHA-256 的 Redis 防重窗口。
- [ ] 异步执行前已从任务表回读归属租户/操作人作用域，覆盖请求 JSON 中的同名字段。
- [ ] 重查询模块已配置并发闸门与独立有界线程池，避免挤占核心 Web 请求线程。
- [ ] 十万级以上数据导出模板已启用游标分页（并验证游标字段有索引且非空），或已切换至临时文件制品模式。
- [ ] 多包流式压缩已补齐 `PipedStream` 双向关闭与 `uploadFuture.get(timeout)` 保护，杜绝线程永久卡死。
- [ ] 文件元数据登记失败会显式将任务置为 `FAILED`；`.zip` 契约任务即使单条目也按 ZIP 打包且条目名去重。
- [ ] 终态通知已实现“先落 `notify_status=PENDING`、发后条件置 `SENT`、定时 Job 补发”的闭环。
- [ ] 过期清理任务已验证只删除存储对象与文件元数据记录，保留下载统计表记录不破坏历史视图。
