---
title: Spring Boot 动态多数据源 Starter 设计：启动期强校验、约定即路由与运行期护栏
category: 技术沉淀
tags: [SpringBoot, MyBatis, 多数据源, Starter, ThreadLocal, 架构设计]
date: 2026-12-30
updated: 2026-12-30
summary: 从公共 MyBatis Starter 实践出发，拆解基于包名约定的零注解动态多数据源设计：无侵入按需启用、启动期配置守卫与三集合等价校验、全入口 Executor 拦截、事务/只读运行期护栏以及可变栈 ThreadLocal 深拷贝传递。
---

# Spring Boot 动态多数据源 Starter 设计：启动期强校验、约定即路由与运行期护栏

当微服务逐步拆出独立库（如主写库 + 报表只读库 + 历史归档库）后，传统的 `@DS("slave")` 注解式多数据源方案往往很快暴露出治理隐患：**注解散落在上百个 Service 和 Mapper 上，漏加一个就静默打到主库；一旦在 `@Transactional` 中混调副库，连接池路由失效且极难排查；单库服务引用公共依赖时还可能被迫改动配置。**

本文提炼自多模块 Spring Boot 项目中公共 MyBatis Starter（`app-common-mybatis`）的真实设计，抽象一套 **零注解约定即路由 + 启动期双重强校验 + 三集合等价扫描 + 运行期事务/只读双护栏 + 可嵌套栈式上下文** 的通用多数据源方案。

## 1. 背景与痛点

动态多数据源在微服务中落地时，最常见以下 6 类工程事故：

- **默认静默回退打错库**：`AbstractRoutingDataSource` 默认 `lenientFallback=true`，当路由 key 拼错或不存在时，会悄悄回落到默认数据源，读写错库直到数据损坏才被发现。
- **配置半残导致运行期炸雷**：多数据源配置写了 `datasources` 却漏写 `primary`，或两个扫描根包互相包含（如 `com.example.mapper` 与 `com.example.mapper.sub`），同一 Mapper 被重复注册或覆盖。
- **MyBatis 扫描陷阱导致集合不一致**：Java 字节码中，**注解**、**成员内部接口**、**`package-info` 伪类**在 `ClassMetadata` 上都会带 `isInterface() == true` 标记。若启动校验集合与 `MapperScannerConfigurer` 注册集合口径不一致，容易误报或漏报。
- **遗留 `@MapperScan` 绕过治理**：项目渐进迁移期间，业务代码里残留的手动 `@MapperScan` 注册了未遵循包规范的 Mapper，运行期才爆出路由失败。
- **事务内切换数据源制造假象**：Spring 本地事务（`@Transactional`）在方法入口就会从默认数据源获取并绑定物理连接，方法体内再切换 ThreadLocal 路由 key 对该事务内连接**完全无效**。
- **父子线程共享可变上下文栈**：使用 `TransmittableThreadLocal<Deque<String>>` 支持嵌套路由时，如果未重写 `copy`/`childValue` 返回栈副本，子线程的 `push`/`poll` 会直接污染父线程的数据源上下文。

## 2. 设计目标与整体架构

### 2.1 核心原则

1. **按需无侵入启用**：仅当配置了非空白的 `app.datasource.primary` 时激活多数据源自动配置；单库服务引入该 Starter 后完全不受影响。
2. **约定即路由（零业务注解）**：规定 Mapper 接口必须位于扫描根包的**一级子包**下，一级子包名即数据源别名。例如根包 `com.example.app.mapper` 下的 `com.example.app.mapper.analytics.ReportMapper` 自动路由至 `analytics` 数据源。
3. **错误尽早暴露（Fail-Fast）**：宁可容器启动失败，也绝不带病运行或静默回退。
4. **运行期护栏兜底**：拦截所有 MyBatis `Executor` 入口，强制校验事务边界与只读语义。

### 2.2 全生命周期组件协作图

```text
                       [Spring Boot 容器启动阶段]
  ┌─────────────────────────────────────────────────────────────────┐
  │ 1. AppDataSourceConfigGuard（独立配置守卫）                      │
  │    └─ 即便未配 primary（如只配了一半参数），启动即校验阻断       │
  │                                                                 │
  │ 2. AppDataSourceEnabledCondition                                │
  │    └─ 仅当 app.datasource.primary 非空白时激活下列装配           │
  │                                                                 │
  │ 3. AppMapperScanRegistrar（ImportBeanDefinitionRegistrar）       │
  │    ├─ Binder 手动绑定配置（早于 @ConfigurationProperties Bean）  │
  │    ├─ MapperInterfaceScanner：扫描顶层独立非注解接口             │
  │    ├─ 启动期逐个解析别名（未知别名/根包重叠/直放根包 → 阻断）    │
  │    └─ 为每个根包注册 MapperScannerConfigurer + 排除过滤器        │
  │                                                                 │
  │ 4. AppRoutingDataSource（@Primary，lenientFallback=false）       │
  │    └─ 为每个别名创建独立 HikariDataSource（poolName = alias）     │
  │                                                                 │
  │ 5. AppMapperRegistrationValidator（SmartInitializingSingleton）  │
  │    └─ 遍历 MapperRegistry 全部已注册顶层接口，兜底抓遗留扫描     │
  └─────────────────────────────────────────────────────────────────┘
                                  │
                                  ▼
                       [运行期 Mapper 调用阶段]
  ┌─────────────────────────────────────────────────────────────────┐
  │ MyBatis Executor.intercept（覆盖 query 4/6参、queryCursor、update）│
  │  1. 从 MappedStatement.id 截取类名 → 缓存解析 alias              │
  │  2. 确认数据源属性存在（防缺失时静默跳过只读护栏）               │
  │  3. 事务护栏：非 primary 且当前存在活跃事务 → 抛出异常           │
  │  4. 只读护栏：readOnly=true 且为 INSERT/UPDATE/DELETE → 抛异常   │
  │  5. ContextHolder.push(alias)                                   │
  │  6. try { proceed() } finally { ContextHolder.poll() }          │
  └─────────────────────────────────────────────────────────────────┘
                                  │
                                  ▼
       AppRoutingDataSource.determineCurrentLookupKey() → peek()
```

## 3. 关键实现与配置拆解

### 3.1 独立配置守卫与全量校验规则

为什么除了 `AutoConfiguration` 之外，还要单独注册一个不带 `@Conditional` 的 `AppDataSourceConfigGuard`？

因为如果运维把 `app.datasource.datasources.*` 配上了却漏配了 `primary`，依赖 `primary` 存在才生效的 `AppDataSourceEnabledCondition` 会**整个跳过自动配置**，导致配置错误被完全吞没！独立守卫正好补上这个盲区：

```java
@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties(AppDataSourceProperties.class)
public class AppDataSourceConfigGuard {

    public AppDataSourceConfigGuard(AppDataSourceProperties properties) {
        AppDataSourceValidator.validate(properties);
    }
}
```

`AppDataSourceValidator` 执行的校验清单如下：

| 校验项 | 规则说明 | 防止的线上隐患 |
| --- | --- | --- |
| **未启用豁免** | `primary`、`datasources`、`mapperScanPackages` 全为空时放行 | 单库服务无感引入 Starter |
| **半残配置拦截** | 配了 `datasources` 或 `mapperScanPackages` 但缺 `primary` 时报错 | 配置漏项导致自动配置静默失效 |
| **别名规范** | 必须匹配 `^[a-z][a-z0-9_]*$` | 确保别名可合法作为 Java 包路径片段与监控标签 |
| **必填连接项** | `url` 与 `username` 必填（允许空密码兼容本地/测试库） | 避免连接池延迟到首条 SQL 才报错 |
| **扫描根包互不重叠** | 去重后两两校验 `left.startsWith(right + ".") \|\| right.startsWith(left + ".")` | 防止同一 Mapper 被两个扫描器重复注册 |

> [!NOTE]
> 校验顺序刻意采用“先全量校验所有别名 → 再全量校验所有 `url` → 再全量校验所有 `username`”，并注意前缀比较时必须带上点号 `"."`（避免 `com.example.order` 误判包含 `com.example.orderitem`）。

### 3.2 启动期三集合严格等价：扫描 = 注册 = 注册后校验

动态多数据源最隐蔽的一类故障，是启动扫描器、MyBatis 注册器、注册后校验器三者对“什么算一个 Mapper 接口”理解不一致。因此必须统一排除 3 类 Java 字节码陷阱：

1. **注解类型**（`@interface`）：编译后 `isInterface()` 返回 `true`，必须排除 `!metadata.isAnnotation()`；
2. **成员内部接口**：隐式为 `static`，导致 Spring 的 `metadata.isIndependent()` 依然返回 `true`，必须额外判断 `!metadata.hasEnclosingClass()`；
3. **`package-info` 伪类**：某些编译环境下带接口特征，必须按 `.package-info` 后缀排除。

三个阶段共享完全一致的判定语义：

- **扫描阶段（`MapperInterfaceScanner`）**：使用 `PathMatchingResourcePatternResolver` + `SimpleMetadataReaderFactory` 仅读取 `.class` 元数据（**不触发类加载**），筛选出顶层独立非注解接口。
- **注册阶段（`AppMapperScanRegistrar`）**：实现 `ImportBeanDefinitionRegistrar` + `EnvironmentAware`。因为该回调执行早于 `@ConfigurationProperties` Bean 创建，必须通过 `Binder.get(environment).bind(...)` 手动绑定配置；随后为每个扫描根包注册 `MapperScannerConfigurer`，并挂载自定义的 `MapperTypeExcludeFilter` 与统一的动态 `sqlSessionTemplateBeanName`：

```java
private void registerMapperScanner(BeanDefinitionRegistry registry, String scanRoot) {
    BeanDefinitionBuilder builder =
            BeanDefinitionBuilder.genericBeanDefinition(MapperScannerConfigurer.class);
    builder.addPropertyValue("basePackage", scanRoot);
    builder.addPropertyValue("sqlSessionTemplateBeanName", "sqlSessionTemplate");
    // 与启动期扫描保持同一规则，排除注解、成员接口与 package-info
    builder.addPropertyValue("excludeFilters", List.of(new MapperTypeExcludeFilter()));
    builder.setRole(BeanDefinition.ROLE_INFRASTRUCTURE);
    registry.registerBeanDefinition(
            scanRoot + "MapperScannerConfigurer", builder.getBeanDefinition());
}
```

- **注册后校验阶段（`AppMapperRegistrationValidator`）**：实现 `SmartInitializingSingleton`，在所有单例 Bean 实例化完成后，遍历 `sqlSessionFactory.getConfiguration().getMapperRegistry().getMappers()` 中所有顶层非注解接口，逐一调用 `resolver.resolve(mapper.getName())`。**这一步专门用来兜底捕获项目里遗留的手动 `@MapperScan` 注册的“黑户 Mapper”**，让问题在启动时直接现形。

同时在启动汇总日志中按别名统计 Mapper 数量（`alias -> count`），对数量为 `0` 的别名打印 `WARN` 提示（且日志严禁输出 JDBC URL 与账号密码）。

### 3.3 禁用静默回退与连接池优雅关闭

```java
public class AppRoutingDataSource extends AbstractRoutingDataSource implements DisposableBean {

    private final Map<String, DataSource> dataSources;

    public AppRoutingDataSource(Map<String, DataSource> dataSources, String primary) {
        if (dataSources == null || dataSources.isEmpty()) {
            throw new AppDataSourceException("datasources 不能为空");
        }
        if (primary == null || !dataSources.containsKey(primary)) {
            throw new AppDataSourceException("primary 未在 datasources 中定义: " + primary);
        }
        this.dataSources = new LinkedHashMap<>(dataSources);
        setTargetDataSources(new LinkedHashMap<Object, Object>(dataSources));
        setDefaultTargetDataSource(dataSources.get(primary));
        // 关键：禁止未知路由 key 静默回落到 primary，宁可抛错也不打错库
        setLenientFallback(false);
        // 构造期即完成目标映射解析，尽早暴露配置异常
        afterPropertiesSet();
    }

    @Override
    protected Object determineCurrentLookupKey() {
        return AppDataSourceContextHolder.peek();
    }

    @Override
    public void destroy() {
        dataSources.forEach((alias, ds) -> {
            if (ds instanceof HikariDataSource hikari) {
                hikari.close();
            }
        });
    }
}
```

连接池工厂中将 `HikariConfig.setPoolName(alias)` 设为数据源别名，这样 Micrometer/Prometheus 暴露的 `hikaricp_connections_active{pool="analytics"}` 可以直接与数据源别名一一对应，方便在 Grafana 按库维度监控连接池水位。

### 3.4 全入口 MyBatis 拦截器与双运行期护栏

很多开源示例写 MyBatis 动态路由插件时只拦截 `Executor.query` 的 4 参方法，结果漏掉了**二级缓存/分页插件重入走的 6 参重载**以及**大结果集流式导出的 `queryCursor`**。完整的拦截签名必须覆盖全部 4 个方法：

```java
@Intercepts({
        @Signature(type = Executor.class, method = "query",
                args = {MappedStatement.class, Object.class, RowBounds.class, ResultHandler.class}),
        @Signature(type = Executor.class, method = "query",
                args = {MappedStatement.class, Object.class, RowBounds.class, ResultHandler.class,
                        CacheKey.class, BoundSql.class}),
        @Signature(type = Executor.class, method = "queryCursor",
                args = {MappedStatement.class, Object.class, RowBounds.class}),
        @Signature(type = Executor.class, method = "update",
                args = {MappedStatement.class, Object.class})
})
public class AppDataSourceInterceptor implements Interceptor {

    private static final Set<SqlCommandType> WRITE_COMMANDS =
            EnumSet.of(SqlCommandType.INSERT, SqlCommandType.UPDATE, SqlCommandType.DELETE);

    @Override
    public Object intercept(Invocation invocation) throws Throwable {
        MappedStatement statement = (MappedStatement) invocation.getArgs()[0];
        String alias = resolveAlias(statement.getId());
        // 先确认数据源属性存在，避免配置缺失导致只读护栏被静默跳过
        AppDataSourceProperty property = resolveProperty(alias);

        // 事务护栏：非 primary 数据源不允许在活跃本地事务中执行
        if (!alias.equals(properties.getPrimary())
                && TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new AppDataSourceException(
                    "跨库 Mapper [" + alias + "] 不能在 @Transactional 中执行，请移出事务边界");
        }
        // 只读护栏：在应用层提前阻断写 SQL（与 Hikari setReadOnly(true) 形成双保险）
        if (property.isReadOnly() && WRITE_COMMANDS.contains(statement.getSqlCommandType())) {
            throw new AppDataSourceException(
                    "数据源 [" + alias + "] 为只读，禁止执行写 SQL: " + statement.getId());
        }

        AppDataSourceContextHolder.push(alias);
        try {
            return invocation.proceed();
        } finally {
            AppDataSourceContextHolder.poll();
        }
    }
}
```

> [!TIP]
> `MapperPackageAliasResolver` 内部使用 `ConcurrentHashMap<String, String>` 缓存 `Mapper 类名 → 数据源别名` 的解析结果，运行期只有一次 O(1) 哈希查找，几乎无额外 CPU 开销。

### 3.5 可嵌套、防污染的 `TransmittableThreadLocal` 栈

当一个 Service 方法先查 A 库 Mapper，在回调或结果处理器中又触发 B 库 Mapper 时，简单的 `ThreadLocal<String>` 在内层 `remove()` 后会把外层上下文一并清空。采用 `Deque<String>` 栈结构可天然支持嵌套切换，同时配合 `TransmittableThreadLocal` 必须注意**传值深拷贝**：

```java
public final class AppDataSourceContextHolder {

    private static final TransmittableThreadLocal<Deque<String>> CONTEXT =
            new TransmittableThreadLocal<>() {
                @Override
                protected Deque<String> childValue(Deque<String> parentValue) {
                    return copyAliases(parentValue);
                }

                @Override
                public Deque<String> copy(Deque<String> parentValue) {
                    return copyAliases(parentValue);
                }
            };

    private static Deque<String> copyAliases(Deque<String> parentValue) {
        // Deque 可变，共享同一实例会导致子线程 push/poll 污染父线程
        return parentValue == null ? null : new LinkedList<>(parentValue);
    }

    public static void push(String alias) {
        Deque<String> stack = CONTEXT.get();
        if (stack == null) {
            stack = new LinkedList<>();
            CONTEXT.set(stack);
        }
        stack.addFirst(alias);
    }

    public static void poll() {
        Deque<String> stack = CONTEXT.get();
        if (stack == null) {
            return;
        }
        stack.pollFirst();
        if (stack.isEmpty()) {
            // 栈空立即 remove，杜绝线程池复用残留与内存泄漏
            CONTEXT.remove();
        }
    }

    public static String peek() {
        Deque<String> stack = CONTEXT.get();
        return stack == null ? null : stack.peekFirst();
    }
}
```

### 3.6 脱敏配置示例

```yaml
app:
  datasource:
    primary: main
    mapper-scan-packages:
      - com.example.app.mapper
    datasources:
      main:
        driver-class-name: com.mysql.cj.jdbc.Driver
        url: jdbc:mysql://<PRIMARY_DB_HOST>:<DB_PORT>/<PRIMARY_DB_NAME>?useUnicode=true&characterEncoding=utf8
        username: ${PRIMARY_DB_USER:<DB_USER>}
        password: ${PRIMARY_DB_PASSWORD:<DB_PASSWORD>}
        read-only: false
        maximum-pool-size: 20
        minimum-idle: 5
        connection-timeout: 5000
      analytics:
        driver-class-name: com.mysql.cj.jdbc.Driver
        url: jdbc:mysql://<REPLICA_DB_HOST>:<DB_PORT>/<ANALYTICS_DB_NAME>?useUnicode=true&characterEncoding=utf8
        username: ${ANALYTICS_DB_USER:<DB_USER>}
        password: ${ANALYTICS_DB_PASSWORD:<DB_PASSWORD>}
        read-only: true
        maximum-pool-size: 10
        minimum-idle: 2
        connection-timeout: 5000
```

包结构约定：

```text
com.example.app.mapper
├── main/         # 一级子包名 main -> 路由到 primary 数据源
│   └── SampleRecordMapper.java
└── analytics/    # 一级子包名 analytics -> 路由到只读数据源
    └── SummaryQueryMapper.java
```

## 4. 方案权衡与线上避坑

### 4.1 方案横向对比

| 维度 | 本文方案（约定即路由 Starter） | `@DS` 注解式动态路由 | 多 `SqlSessionFactory` 物理隔离 |
| --- | --- | --- | --- |
| **侵入性与心智负担** | 零注解，按包归档即可 | 注解分散在 Service/Mapper | 每个库需单独写一套 Configuration |
| **漏配/误用防护** | 启动期三集合强校验 + 事务/只读双护栏 | 运行期易漏标或误标 | 编译/注入期隔离强，但样板代码多 |
| **跨库本地事务** | 明确禁止在 `@Transactional` 中调用副库 | 需额外集成分布式事务框架 | 天然需要各自独立的 `TransactionManager` |
| **适用场景** | 以单主库写入为主、附带若干只读/扩展库查询 | 复杂读写分离与动态租户切换 | 需要副库独立事务提交或异构数据库方言 |

### 4.2 线上常见避坑清单

- **切勿在未包装的线程池里假设上下文自动传递**：`TransmittableThreadLocal` 仅在新建线程或经 `TtlExecutors`/Agent 包装的线程池中自动传递上下文；对于普通未包装池线程，会安全回退为 `null`（即 `primary`），但这可能引发跨库子任务查错库。异步查询建议直接调用对应包下的 Mapper（拦截器会按包重新 `push` 别名，不依赖父线程上下文）。
- **`@Transactional(readOnly = true)` 不会自动路由到只读库**：本方案的路由依据是“Mapper 所在一级子包”，而不是事务的 `readOnly` 属性；若需要在非 `primary` 副库上开启独立事务（例如副库批量写入），必须单独配置独立的 `TransactionManager`，而不能强行绕过事务护栏。
- **注意与 MyBatis-Plus `PaginationInnerInterceptor` 的插件顺序**：如果多数据源连接的数据库方言不同（如 MySQL + PostgreSQL），固定 `DbType.MYSQL` 的分页插件会导致方言生成错误；跨方言场景应改用多 `SqlSessionFactory` 或动态方言策略。
- **数据库账号权限仍需最小化**：应用层只读护栏与 Hikari `setReadOnly(true)` 可以挡住绝大多数误写（包括 XML 里误写 `<update>`/`<delete>`），但生产环境只读库仍必须授予仅 `SELECT` 权限的 DB 账号，形成纵深防御。
- **配置错误排查体验（Fail-Fast 顺序）**：目前校验器遇到首个错误即抛异常；在多环境 CI 自检中，也可考虑将别名、URL、用户名与根包冲突错误收集为列表一次性输出，减少重复重启排查次数。

## 5. 落地检查清单

- [ ] 单库服务引入 Starter 且不配置 `app.datasource.primary` 时启动与单测完全正常
- [ ] 配置了 `datasources` 但漏配 `primary` 时，`ConfigGuard` 能正确阻断启动
- [ ] 所有数据源别名匹配 `^[a-z][a-z0-9_]*$`，且扫描根包两两互不包含
- [ ] 每个 Mapper 接口均位于扫描根包的一级子包下，仓库中不存在绕过治理的遗留 `@MapperScan`
- [ ] 只读数据源同时开启了配置级 `read-only: true` 与数据库账号最小权限（仅 `SELECT`）
- [ ] 非 `primary` 数据源调用均位于 `@Transactional` 事务边界之外，并具备对应单元测试
- [ ] Grafana 已通过 `hikaricp_connections_active{pool="<alias>"}` 按库拆分监控连接池水位
