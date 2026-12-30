---
title: AI 协同研发工程治理实践：分层上下文地图、可执行硬规则与跨平台增量构建护栏
category: 技术沉淀
tags: [AI研发, 工程治理, Monorepo, Maven, Python, ADR]
date: 2026-12-31
updated: 2026-12-31
summary: 提炼多模块 Java Monorepo 落地 AI 协同研发的工程治理体系，拆解四层上下文地图与双轨规范同步、任务验收与常驻 DoD 双门禁、面向人机共用的跨平台零依赖增量构建护栏（JDK 探测、根 POM 过期检测、双模式依赖闭包、定向单测防爆闸门）及六类高频翻车避坑清单。
---

# AI 协同研发工程治理实践：分层上下文地图、可执行硬规则与跨平台增量构建护栏

在多模块 Spring Cloud Monorepo（十余个服务 + 公共父工程 + 契约父工程 + 异步 Worker）中引入 AI 编码助手后，团队很快会发现：**单点生成代码的速度变快了，但跨模块误改、静默编译假通过、重复造轮子与规范漂移的返工率反而上升了**。

实际协作中最常暴露五类工程痛点：

1. **大仓库上下文污染与规范失忆**：把所有架构说明、数据库规范、服务边界和构建命令塞进一份超长提示词文件，既挤占有效上下文窗口，又让模型在长会话后段遗忘关键硬约束。
2. **软约定约束不住生成行为**：口头写“请勿重复封装”“请补注释”“提交前编译”，缺少结构化硬规则、反例和常驻完成标准（Definition of Done），结果同一仓内出现多套 JSON 工具、手写 `ObjectMapper` 与无生产引用的死代码。
3. **跨平台构建链路碎片化**：macOS / Linux / Windows 并存时，系统默认 `mvn` 版本不一致、多套 JDK（8/17/21）混装、`~/.m2/settings.xml` 缺失直接硬报错、Windows 子进程默认代码页触发 `UnicodeDecodeError`。
4. **本地产物陈旧导致的“静默绿灯”**：单独编译某个下游服务时，`~/.m2` 里缓存的旧版公共 JAR 让编译顺利通过，运行时行为却是错的；或在测试命令中误带编译期的 `-DskipTests=true`，测试零执行却返回退出码 `0`。
5. **无边界测试触发真实环境副作用**：仓内混存单元测试与连接真实数据源的集成/探活测试（Live Test），直接执行全量 `mvn test` 可能拖慢流水线甚至污染外部环境。

本文提炼自多模块 Java 17 Monorepo 的研发基建实践，围绕**“分层上下文地图 + 双轨可执行规范 + 人机共用零依赖构建护栏”**拆解一套可直接落地的 AI 协同研发治理方案。文中所有目录、模块名、命令与配置均已去业务化抽象。

## 1. 设计目标与整体架构

### 1.1 核心设计目标

- **渐进式披露上下文**：高频全局硬约束保持精炼常驻，模块细节、工具速查与历史决策按需挂载，避免“一文件塞爆全仓”。
- **人机同一事实源**：开发规范、依赖边界与构建入口同时约束人类开发者与多类 AI 编码代理，消除“文档一套、脚本一套、代理提示词另一套”。
- **工具兜底而非记忆兜底**：把“先装根 POM”“先编父工程”“Windows 强制 UTF-8”“测试必带过滤”等易忘规则固化进跨平台脚本，而非依赖调用方自觉记住。
- **零外部依赖、开箱即用**：构建与环境探测脚本仅依赖 Python 标准库与仓库自带 Maven Wrapper，新成员克隆仓库即可运行。

### 1.2 四层治理全景

```text
+------------------------------------------------------------------------+
|  第 1 层：双轨常驻入口（精炼强约束，每次会话必加载）                       |
|  AGENTS.md  <==== 同步维护 ====>  CLAUDE.md                             |
|  模块分层 / 唯一构建入口 / 编码与 DB 硬规则 / 提交与测试红线               |
+------------------------------------------------------------------------+
                                 |
                                 v  按任务按需路由
+------------------------------------------------------------------------+
|  第 2 层：全局导航地图（CONTEXT-MAP.md）                                 |
|  服务/BFF/Worker 归属  |  API 契约清单  |  公共组件清单  |  ADR 索引      |
+------------------------------------------------------------------------+
                 |                               |
                 v                               v
+-----------------------------------+  +---------------------------------+
|  第 3 层：按需上下文文档            |  |  第 4 层：长期决策与常驻门禁      |
|  docs/context/modules/*.md        |  |  docs/adr/0001-*.md .. 000N-*.md|
|  docs/context/agents/*.md         |  |  .agents/references/            |
|  （单模块职责 / 排障工具 / DB 约束） |  |    definition-of-done.md        |
+-----------------------------------+  |    security / perf / testing    |
                                       +---------------------------------+
                                 |
                                 v  强制收口执行
+------------------------------------------------------------------------+
|  可执行工程护栏（仅依赖 Python stdlib + 仓库自带 mvnw / mvnw.cmd）         |
|  scripts/mvn_env.py（跨平台 JDK17 与 Wrapper 探测）                      |
|  scripts/build.py  （增量/only/all/test 四模式 + 拓扑序 + 防呆校验）      |
+------------------------------------------------------------------------+
```

> [!NOTE]
> 与 CI/CD 侧的镜像打包、GitOps 发布和服务端增量变更扩散不同，本文聚焦**本地开发与 AI 代理协作层**的规范组织、防呆约束与人机共用构建入口。两者可共享“模块依赖图与拓扑排序”思路，但在基线对比与失败兜底策略上各有侧重。

## 2. 分层上下文地图与双轨规范设计

### 2.1 为什么采用“入口精炼 + 地图索引 + 细节下沉”

将多类协作工具的常驻规则文件（如 `AGENTS.md` 与 `CLAUDE.md`）控制在 **100～150 行**以内，只保留三类最高杠杆信息：

1. **变更前必须确认的边界**：部署形态（单库/多库）、模块职责归属（`app-common-*` 基建、`app-*-api` 契约、`app-*-service/worker` 独立部署）、跨进程通信方式（同进程事务直调 vs 跨进程 RPC/MQ）。
2. **最高频误用收口表**：明确禁止手搓的公共能力清单（例如统一 JSON 工具、分布式锁、ID 生成器、HTTP 门面、对象存储客户端、MQ 发送器、当前用户上下文等），直接给出类名指引。
3. **唯一可执行入口**：以表格列出常见场景对应的脚本命令，显式写明禁止事项（如禁止直接调系统 `mvn`、禁止无过滤跑全量测试）。

其余低频但详尽的内容下沉到 `docs/context/` 与 `docs/adr/`：

| 层级 | 典型文件 | 内容密度 | 加载时机 | 核心价值 |
| --- | --- | --- | --- | --- |
| 常驻入口层 | `AGENTS.md` / `CLAUDE.md` | 100～150 行硬约束 | 每次会话默认加载 | 稳定守住架构、构建、DB 与安全红线 |
| 全局导航层 | `CONTEXT-MAP.md` | 模块与文档索引表 | 任务跨模块时读取 | 快速定位归属服务、公共组件与现有 ADR |
| 模块/工具层 | `docs/context/modules/*.md`、`docs/context/agents/*.md` | 单模块结构、只读查询规范 | 修改该模块或排障时 | 避免扫全仓浪费上下文，防止越界改动 |
| 架构决策层 | `docs/adr/000N-*.md` | 背景、选型权衡、否决方案 | 涉及既有设计调整时 | 防止代理“好心重构”推翻已验证的架构取舍 |
| 常驻门禁层 | `.agents/references/definition-of-done.md` | 跨任务固定检查表 | 交付/提交/审查阶段 | 与任务级验收标准互补，防止跳过验证 |

### 2.2 面向 AI 协作的高杠杆规则写法

普通团队规范常写“代码要规范、注意性能”，这类表述对 AI 代理几乎没有约束力。真正可执行的高杠杆规则具备**“禁止动作 + 替代方案 + 判别条件”**三要素：

| 维度 | 低效写法（易被忽略） | 高杠杆可执行写法（易审计） |
| --- | --- | --- |
| 公共能力复用 | “尽量复用公共模块” | “禁手搓 JSON/锁/HTTP/存储；先查 `app-common-*` 清单（列出具体类名）” |
| 注释时效性 | “写清楚注释” | “注释写现状不写变更历史（迁移来源放 Commit Message）；禁引用仓外工单编号；多步骤用序号” |
| 数据库建模 | “合理设计表结构” | “金额固定 `DECIMAL(18,2)` 禁 `double/float`；嵌套配置用 `JSON` 类型且后缀 `_json`；无独立查询/聚合诉求的子项不拆子表” |
| 高并发 DDL | “注意锁表风险” | “末尾新增列用 `ALGORITHM=INSTANT`；加索引显式 `ALGORITHM=INPLACE, LOCK=NONE`；改类型/加主键走在线变更窗口” |
| 验证边界 | “测试通过即可” | “验证结论显式区分‘已覆盖’与‘未覆盖’；仓外未明确契约列待确认项，禁臆测实现” |
| 死代码治理 | “保持代码整洁” | “新增类/方法/常量必须在 `src/main` 有生产引用点；改口径须同步更新旧测试断言” |

> [!TIP]
> **为什么“双轨同步”条款不可或缺？** 团队内部可能同时使用多种 AI 编码工具，各自默认读取不同入口文件（如 `AGENTS.md` 与 `CLAUDE.md`）。在入口首段显式约定“修改项目约定时必须同步更新两份文件”，并在 Code Review 中将其作为检查项，可避免长期演进后规则分叉。

### 2.3 任务验收标准（AC）与常驻完成定义（DoD）双门禁

在 `.agents/references/definition-of-done.md` 中将交付标准拆分为两套正交清单：

- **Acceptance Criteria（任务级）**：随需求变化，回答“是否做对了这件事”（例如某字段支持边界值校验）。
- **Definition of Done（常驻级）**：跨任务固定复用，回答“是否达到团队上线基线”，分为五个维度：
  1. **Correctness**：不仅通过编译，还需运行时验证；新增行为配有“去掉改动即失败、加上改动即通过”的测试；异常与边界路径已覆盖。
  2. **Quality**：命名自解释、无重复逻辑、无死代码与调试残留、改动范围收敛于本任务、不做顺手无关重构。
  3. **Integration**：变更兼容既有契约、DDL/配置/特性开关已同步规划。
  4. **Documentation**：公开契约与用户可见行为已更新、关键取舍沉淀为 ADR、文档以永恒现态描述而非变更流水账。
  5. **Ship-readiness**：未信任输入/鉴权安全已审查、关键路径具备日志/指标/链路可观测性、高风险变更具备回滚路径。

同时明确三类典型“红旗信号”（Red Flags）：把“还没跑但我觉得没问题”当成完成、拿“单测绿了”替代文档与回归核查、在工期紧张时临时下调 DoD 基线。

## 3. 跨平台零依赖构建护栏设计

将规范文档落地到日常研发的最后一公里，是一个同时服务于人类与 AI 代理的统一构建入口：`scripts/build.py`（命令编排）+ `scripts/mvn_env.py`（环境探测模块）。

### 3.1 跨平台 JDK 版本与 Maven Wrapper 探测（`mvn_env.py`）

不要在脚本中写死 JDK 绝对路径，也不要仅凭 `java -version` 的正则去猜。直接解析 JDK 根目录下的 `release` 文件，跨平台且毫秒级完成：

```python
#!/usr/bin/env python3
"""跨平台 JDK 17 与 Maven Wrapper 探测模块（仅依赖标准库）。"""

from __future__ import annotations

import os
import platform
import re
import subprocess
from pathlib import Path


def is_target_java(home: Path, expected_major: str = "17") -> bool:
    """读取 JDK 目录下的 release 文件，校验主版本号（排除 1.8 等老格式）。"""
    release_file = home / "release"
    if not release_file.is_file():
        return False
    try:
        content = release_file.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return False

    match = re.search(r'JAVA_VERSION="([^"]+)"', content)
    if not match:
        return False
    # 兼容 "17.0.x"、"17+35" 与旧格式 "1.8.0_xxx"（旧格式主段为 1，会被自然排除）
    major = match.group(1).split("+")[0].split(".")[0]
    return major == expected_major


def _candidate_homes() -> list[Path]:
    """按操作系统收集常见的 JDK 安装候选目录。"""
    system = platform.system()
    candidates: list[Path] = []
    if system == "Darwin":
        try:
            proc = subprocess.run(
                ["/usr/libexec/java_home", "-v", "17"],
                capture_output=True, text=True, timeout=5,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                candidates.append(Path(proc.stdout.strip()))
        except (OSError, subprocess.SubprocessError):
            pass
        for base in (Path("/Library/Java/JavaVirtualMachines"),
                     Path.home() / "Library/Java/JavaVirtualMachines"):
            if base.is_dir():
                candidates.extend(sorted(base.glob("*/Contents/Home")))
    elif system == "Windows":
        program_files = Path(os.environ.get("ProgramFiles", r"C:\Program Files"))
        for pattern in (
            r"Java\jdk-17*", r"Eclipse Adoptium\jdk-17*",
            r"Microsoft\jdk-17*", r"Zulu\zulu-17*", r"Amazon Corretto\jdk-17*",
        ):
            target = program_files / pattern
            candidates.extend(sorted(target.parent.glob(target.name)))
    else:
        jvm_root = Path("/usr/lib/jvm")
        if jvm_root.is_dir():
            candidates.extend(sorted(jvm_root.glob("*")))
    return candidates


def resolve_mvn_env(repo_root: Path) -> dict[str, str]:
    """定位目标 JDK 与仓库自带 Maven Wrapper，避免误用系统全局 mvn。"""
    env_home = os.environ.get("JAVA_HOME")
    if env_home and is_target_java(Path(env_home)):
        java_home = Path(env_home)
    else:
        java_home = next((c for c in _candidate_homes() if is_target_java(c)), None)
        if java_home is None:
            raise RuntimeError("未找到 JDK 17，请安装并设置 JAVA_HOME 后重试。")

    wrapper = repo_root / ("mvnw.cmd" if platform.system() == "Windows" else "mvnw")
    return {"JAVA_HOME": str(java_home), "mvn": str(wrapper)}
```

三个易忽略的工程细节：

- **显式注入子进程 `PATH`**：不仅要传 `JAVA_HOME`，还要把 `JAVA_HOME/bin` 前置到子进程 `PATH`，防止 Maven 插件内部直接调 `java` 时落回系统默认版本。
- **可选 `settings.xml` 容错**：Maven 对不存在的 `-s=<path>` 会直接硬报错退出；脚本先检测 `~/.m2/settings.xml` 是否存在，不存在时自动省略 `-s`，保障新克隆环境零配置可运行。
- **Windows 子进程强制 UTF-8**：所有 `git` / `mvn` 子进程统一指定 `encoding="utf-8", errors="replace"`，彻底消除 Windows 默认本地编码（如 GBK）读取中文路径或构建日志时的 `UnicodeDecodeError`。

### 3.2 根聚合 POM 过期预检（破除新环境 `relativePath` 坑）

多模块仓库将子模块 `install` 到本地 `~/.m2` 仓库后，已安装 POM 中的 `<relativePath>../pom.xml</relativePath>` 相对 `~/.m2` 目录并不存在。如果新环境从未安装过根聚合 POM，下游解析父 POM 会直接失败。

因此构建前固定先做一次非递归（`-N`）根 POM 检查与安装：

```python
def _root_pom_stale(repo_pom: Path, local_m2_artifact_dir: Path) -> bool:
    """本地仓库缺少根 POM 或仓库内文件修改时间更新时才触发重装。"""
    installed_poms = sorted(local_m2_artifact_dir.glob("*/*.pom"))
    if not installed_poms:
        return True
    return repo_pom.stat().st_mtime > installed_poms[-1].stat().st_mtime


def ensure_root_pom_installed(repo_root: Path, m2_repo: Path, mvn_cmd: list[str]) -> bool:
    """非递归安装根聚合 POM，避免子模块在本地仓库解析 parent 失败。"""
    root_pom = repo_root / "pom.xml"
    if not _root_pom_stale(root_pom, m2_repo / "demo-monorepo"):
        return True
    cmd = [*mvn_cmd, "-N", "install", "-f", "pom.xml", "-DskipTests=true"]
    return run_subprocess(cmd, cwd=repo_root).returncode == 0
```

> [!WARNING]
> **mtime 判据的已知边界**：`st_mtime` 对比在单分支日常迭代中非常快，但在“切换历史分支后 `pom.xml` 被 git 回写为新 mtime”或“仓库存在多个大版本目录导致 `sorted(...)[-1]` 未按语义版本排序”时会产生轻微误差（前一种多装一次无害，后一种建议按具体 `<version>` 定位已安装 POM 或改为内容 SHA-256 校验）。

### 3.3 双模式依赖闭包解析：`auto` 增量 vs `only` 显式验证

统一构建脚本内置四种命令模式，重点在于区分“**自动增量**”与“**显式指定（only）**”两种截然不同的传播语义：

| 子命令 | 模块推导来源 | 是否反向依赖扩散 | 父工程处理 | 适用场景 |
| --- | --- | --- | --- | --- |
| `build.py`（无参数） | `merge-base(HEAD, origin/*)...HEAD` + `git status --porcelain` | **是**（固定点迭代扩散至所有上游调用方） | 按需包含（`common` 变更则全量重编） | 提交/推送前的完整影响面编译门禁 |
| `build.py only m1,m2` | 显式传入模块名（严格校验未知模块名） | **否**（仅求上游依赖闭包，不扩散下游） | **无条件前置** `common-parent → api-parent` | 改完单个模块快速验证，可控且防旧 jar |
| `build.py all` | 自动扫描根目录与两个 parent 的 `<modules>` | 全量覆盖 | 按 `common → api → 拓扑序业务模块` 串行 | 依赖基线升级或远端基线不可用兜底 |
| `build.py test <pom> <filter>` | 显式指定模块 POM 与测试类过滤条件 | 不触发其他模块编译 | 先确保根 POM 已安装 | 定向跑单测，严禁全量跑 Live 测试 |

关键实现骨架（模块依赖图解析与 `only` 上游闭包）：

```python
def resolve_explicit_modules(
    requested: list[str],
    common_parent: str,
    api_parent: str,
    other_modules: list[str],
    module_deps: dict[str, list[str]],
    known_modules: set[str],
) -> list[str]:
    """only 模式：只编指定模块及其上游依赖闭包，不做反向扩散，但强制前置父工程。"""
    unknown = [m for m in requested if m not in known_modules]
    if unknown:
        raise SystemExit(f"错误：存在未知模块 {', '.join(unknown)}")

    # 1. DFS 求上游依赖闭包，保证前置服务/契约模块先于目标模块 install
    needed = set(requested)
    stack = list(requested)
    while stack:
        for dep in module_deps.get(stack.pop(), []):
            if dep not in needed:
                needed.add(dep)
                stack.append(dep)

    # 2. 固定顺序前置两个 parent，杜绝 ~/.m2 中的旧公共 JAR 造成静默误编
    ordered = [common_parent, api_parent]
    other_needed = [m for m in other_modules if m in needed]
    if other_needed:
        ordered.extend(topological_sort(other_needed, module_deps))
    return ordered
```

几个极易踩坑却非常关键的细节：

1. **解析 `git status --porcelain` 的 rename 与删除**：跳过已暂存删除项（`status == "D "`，文件已删除无需编译），遇到重命名记录 `R  old -> new` 时取 `->` 右侧新路径映射模块。
2. **检测不到远端基线时安全退化**：依次探测 `origin/main`、`origin/master`、`origin/develop` 计算 `merge-base`；若均失败（如离线克隆或无远端），**返回 `None` 退化为全量编译**，而不是误判为“无变更直接跳过”。
3. **Kahn 拓扑排序显式报错检测环依赖**：队列每次 `sort()` 确保跨平台输出顺序确定性；若输出长度小于输入模块数，直接打印成环模块清单并退出非零状态码。
4. **串行 `clean install` 模块级 reactor + 内部 `-T 1C` 并行**：每个顶层模块内部按 CPU 核数并行编译子模块，顶层模块间按拓扑顺序串行 `install`，既加速又确保下游立刻拿到新鲜产物；同时统一追加 `-Dskip.deploy=true` 严防本地误推送私服。

### 3.4 定向单测参数隔离（杜绝“静默绿灯”与 Live 测试误触）

这是最容易被忽略、却危害最大的工程防呆点。务必将 Maven 参数拆分为两组：

```python
# 公共参数：绝对不能包含 skipTests / maven.test.skip
MVN_COMMON_ARGS = [
    "-Djansi.passthrough=true",
    "-Dstyle.color=always",
    "-Dskip.deploy=true",
    "-T", "1C",
    *settings_arg,
    f"-Dmaven.repo.local={m2_repo}",
]

# 仅编译模式追加跳过测试参数
MVN_COMPILE_ARGS = [*MVN_COMMON_ARGS, "-DskipTests=true", "-Dmaven.test.skip=true"]


def build_test_command(pom: Path, test_filter: str) -> list[str]:
    """定向测试入口：强制要求 -Dtest 过滤，并使用不含 skipTests 的公共参数。"""
    if not test_filter or not test_filter.strip():
        raise SystemExit("错误：test 子命令必须指定 -Dtest 过滤条件，禁止全量运行。")
    return [mvn_bin, "test", "-f", str(pom), f"-Dtest={test_filter.strip()}", *MVN_COMMON_ARGS]
```

> [!CAUTION]
> 只要 `test` 子命令误复用了带 `-DskipTests=true` 的参数列表，Surefire 插件就会**静默跳过全部用例并返回 exit code `0`**。对于依赖自动化反馈闭环的 AI 代理来说，一次“假绿灯”会直接导致缺陷漏进主干。强烈建议为 `build.py` 本身补齐 `test_build.py` 单元测试，直接断言生成的 `test` 命令参数中绝不包含 `skipTests` 或 `maven.test.skip`，并校验空过滤串必抛出异常。

## 4. 方案权衡与线上避坑

### 4.1 关键工程选型对比

| 决策维度 | 备选方案 | 推荐方案 | 取舍说明 |
| --- | --- | --- | --- |
| 规范组织方式 | 单份千行 `RULES.md` | 精炼入口（100～150 行）+ `CONTEXT-MAP` + 按需上下文 + `ADR` | 显著降低上下文噪音与跨会话遗忘率；代价是修改架构时需维护索引链接 |
| `only` 模式是否编 parent | 跳过 parent，假设本地已装 | 无条件前置 `common → api` | 多耗时数秒，但彻底消灭“旧公共 JAR 引发隐蔽运行时错配”的排查灾难 |
| 变更基线检测失败策略 | 视为空变更跳过 | 退化为全量编译 | 宁可多花构建时间，绝不放过漏编模块 |
| 脚本实现语言 | Bash + PowerShell 双套脚本 | 单份 Python 3 标准库脚本 | 消除跨平台双份维护与 Shell 转义差异，且可用 `unittest` 覆盖核心算法 |
| 依赖图构建方式 | 维护手工模块映射表 | 动态解析 `pom.xml` 的 `<modules>` 与 `<dependencies>` | 新增子模块零手工同步；需过滤由 parent 统一继承的 `common-*` 基建依赖以免依赖图过度稠密 |

### 4.2 AI 协同研发六大高频翻车点与防呆清单

1. **假绿灯（Silent Pass）**：在脚本中混用编译与测试参数导致 `-DskipTests=true` 渗透进测试命令；防呆措施是常量物理隔离 + 对构建脚本自身写断言单测。
2. **旧产物误导（Stale Artifact）**：只对下游单模块执行 `mvn compile`，依赖了 `~/.m2` 中数天前的 `api` / `common` 快照；防呆措施是 `only` 模式强制前置双 parent 并按上游闭包 `clean install`。
3. **跨平台编码与路径崩溃**：Windows 默认 GBK 读取 UTF-8 日志抛出异常，或反斜杠路径导致模块名匹配失效；防呆措施是统一 `encoding="utf-8", errors="replace"` 与 `pathlib.Path.parts` 拆分。
4. **文档双轨漂移**：只更新 `AGENTS.md` 忘了同步 `CLAUDE.md`，或只改代码未同步 ADR；防呆措施是在规范首段写明双轨同步责任，并在 PR/DoD 清单中核对。
5. **臆测未声明契约**：AI 代理遇到仓外需求文档缺失字段时自行编造枚举或接口行为；防呆措施是硬性规定“仓外未覆盖契约必须显式标注待确认项，不得猜写”。
6. **无生产引用死代码与遗留断言**：重构后残留未删除的工具方法或被注释掉的旧逻辑，或改了业务口径却没同步旧测试；防呆措施是将“新增符号必须有生产引用点”与“改口径同步改断言”纳入常驻硬规则。

## 5. 落地检查清单

- [ ] 根目录建立精炼常驻入口文件（控制在 100～150 行），多工具并存时明确双轨同步义务。
- [ ] 建立全局 `CONTEXT-MAP.md`，按服务/契约/公共组件/ADR 分类索引，低频细节下沉至 `docs/context/`。
- [ ] 每条高频编码与数据库约束均包含“禁止项 + 推荐替代 + 判别条件”，摒弃模糊形容词。
- [ ] 固化任务级 AC 与常驻 DoD 双门禁，明确禁止把未运行的校验或无过滤跳过测试宣称为“已完成”。
- [ ] 收口唯一跨平台 Python 零依赖构建脚本（`build.py` + `mvn_env.py`），强制使用仓库自带 Maven Wrapper 与目标 JDK。
- [ ] 构建脚本覆盖四类防呆：根 POM 过期安装、远端基线缺失退化全量、依赖环 Kahn 报错、`-DskipTests` 与 `test` 命令物理隔离。
- [ ] 为 `build.py` 与 `mvn_env.py` 配套纯函数单元测试（覆盖 JDK 版本匹配、路径映射、反向扩散、拓扑成环检测与 `test` 参数断言）。
- [ ] 默认追加 `-Dskip.deploy=true`，防止本地或自动化代理误执行 `mvn deploy` 污染私服。
