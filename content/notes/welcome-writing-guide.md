---
title: 写作与收录指南：如何往知识库添加新笔记
category: 日常备忘
tags: [指南, Markdown, 工作流]
date: 2026-12-30
updated: 2026-12-30
summary: 说明仓库内容目录规范、Frontmatter 可选字段、自动分类规则以及推上 GitHub 即可聚合展示的写作流程。
pinned: true
---

# 写作与收录指南

这是一个以 GitHub 仓库内 **Markdown 文件**为唯一数据源的个人知识库。平时无需打开后台管理系统，只要在 `content/` 目录下新增或修改 `.md` 文件并推送到 `master`，网站就会在构建时自动完成解析、索引与聚合展示。

## 目录与自动分类规则

在 `content/` 下按主题分目录存放笔记，构建器会自动识别文件夹名称并映射为分类：

| 目录路径 | 默认分类名 | 适用内容 |
| --- | --- | --- |
| `content/work/` | 工作经验 | 架构设计、项目复盘、故障排查、协作沉淀 |
| `content/tools/` | 工具使用 | CLI 速查、IDE/效率工具、脚本配置技巧 |
| `content/notes/` | 日常备忘 | 常用命令片段、临时思路、模板清单 |
| `content/<自定义目录>/` | 直接使用目录名 | 随时按需新增主题目录，无需改代码 |

> [!TIP]
> 即使完全不写 Frontmatter 头部元数据，系统也会自动提取文章第一个 `# 一级标题`（或文件名）作为标题、取所在目录作为分类、取文件修改时间作为日期。

## 推荐 Frontmatter 模板

为了让聚合首页的检索、标签筛选与摘要更清晰，建议在文首保留简洁的 YAML 元数据：

```markdown
---
title: 你的笔记标题
category: 工具使用
tags: [Git, CLI, 效率]
date: 2026-12-30
updated: 2026-12-30
summary: 用一两句话概括这篇笔记解决什么问题，方便在列表页快速扫读。
pinned: false
draft: false
---
```

- `pinned: true`：将重要速查或置顶笔记固定在首页列表顶部。
- `draft: true`：标记为草稿，构建时自动过滤，不会在公开网页展示。

## 日常更新流程

1. 在本地新建或修改 `content/` 下的 `.md` 文件。
2. 需要预览时运行 `npm run dev`，修改 Markdown 后浏览器会即时热更新。
3. 确认无误后推送到 GitHub：

```bash
git add content/
git commit -m "docs: 新增一篇工具使用记录"
git push origin master
```

## 支持的 Markdown 能力

- [x] GFM 表格、删除线、任务清单与自动链接
- [x] 多语言代码高亮与右上角一键复制
- [x] 右侧自动生成多级目录大纲（随滚动高亮当前章节）
- [x] 首页中文全文搜索（快捷键 `/` 或 `Ctrl+K` / `⌘K`）
- [x] GitHub 风格提示框（`NOTE` / `TIP` / `WARNING` / `CAUTION`）

> [!NOTE]
> 仓库保留了 `workers/` 目录与 `wrangler-api.toml` 骨架配置，后续如需扩展访问统计、外部内容聚合等动态能力，可直接在该目录下新增 Hono 路由。
