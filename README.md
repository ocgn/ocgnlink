# OCGN · 个人知识库

一个基于 **GitHub Markdown + Vue 3 静态聚合站** 的个人知识库与数字花园，用于沉淀工作经验、工具使用技巧与日常备忘；同时保留 `workers/` 多层 monorepo 结构，便于日后按需扩展动态接口。

## 核心特性

- **Markdown 即数据源**：只需往 `content/` 目录写入 `.md` 文件并推送至 `master`，构建时自动完成解析、分类、代码高亮与索引生成。
- **聚合首页体验**：支持中文全文搜索（快捷键 `/` 与 `Ctrl+K` / `⌘K`）、按分类与标签筛选、置顶优先与多种排序、搜索命中上下文摘录高亮。
- **舒适阅读体验**：自动生成右侧吸顶多级目录大纲（移动端支持折叠抽屉）、GFM 表格、任务清单、GitHub 风格提示框、代码高亮与一键复制、浅色/暗色双主题。
- **时间归档与标签索引**：独立 `/archive` 按年月聚合、`/tags` 按主题标签聚合，并支持直接跳转 GitHub 查看或编辑源文件。
- **可扩展架构**：保留 `frontend/` + `workers/` 双工作区与 Cloudflare 兼容配置（`frontend/pages.toml`、`frontend/public/_redirects`、`wrangler-api.toml`）。

## 目录结构

```text
ocgnlink/
├── content/                 # Markdown 笔记内容源（日常写作入口）
│   ├── work/                # 工作经验
│   ├── tools/               # 工具使用
│   └── notes/               # 日常备忘与写作指南
├── frontend/                # Vue 3 + Vite + TailwindCSS 静态知识库前端
│   ├── plugins/             # 编译期 Markdown 解析与热更新 Vite 插件
│   ├── public/              # 静态资源与 Cloudflare Pages SPA _redirects
│   ├── src/
│   │   ├── components/      # 头部、搜索、筛选、目录、弹窗等 UI 组件
│   │   ├── composables/     # 主题与站点配置
│   │   ├── lib/             # Frontmatter、Markdown 编译与全文检索纯函数引擎
│   │   ├── router/          # 页面路由
│   │   ├── styles/          # 语义化主题变量与中文排版样式
│   │   └── views/           # 首页、文章阅读页、归档页、标签页、404
│   └── pages.toml           # Cloudflare Pages 构建配置
├── workers/                 # Cloudflare Workers (Hono) 扩展骨架
│   ├── api/                 # API 主入口（/api/health、/api/meta）
│   ├── shared/              # 共享类型与 CORS 工具
│   └── tests/               # Workers 路由单元测试
├── wrangler-api.toml        # Workers API 部署配置（预留扩展）
└── package.json             # 根 monorepo 工作区与统一脚本
```

## 写作规范

在 `content/` 下新建或修改 `.md` 文件即可：

- `content/work/` → 默认归类为 **工作经验**
- `content/tools/` → 默认归类为 **工具使用**
- `content/notes/` → 默认归类为 **日常备忘**
- 其他任意子目录（如 `content/mysql/xxx.md`）→ 直接使用文件夹名作为分类

Frontmatter 完全可选（省略时自动取首个 `# 标题` 或文件名、目录名与文件时间）：

```markdown
---
title: 文章标题
category: 工具使用
tags: [Git, 效率]
date: 2026-12-30
updated: 2026-12-30
summary: 一句话摘要，方便首页快速扫读
pinned: false
draft: false
---
```

## 本地开发与校验

```bash
# 安装依赖（仓库根目录）
npm install

# 启动知识库前端开发预览（修改 content/*.md 自动热更新）
npm run dev

# 启动预留的 Workers API 骨架服务（可选）
npm run dev:api

# 运行前后端类型检查
npm run typecheck

# 运行单元测试（Frontmatter / Markdown / 全文搜索 / Workers API）
npm run test

# 构建前端静态产物（输出至 frontend/dist）
npm run build
```

## 部署说明

- **前端静态站**：指向 `frontend` 目录构建（`npx vite build`，输出 `dist`），已内置 `frontend/public/_redirects` 支持 SPA 刷新不 404，可直接对接 Cloudflare Pages 或其他静态托管。
- **扩展 API（按需）**：后续在 `workers/api/routes/` 新增 Hono 路由并挂载后，可通过 `npm run deploy:api` 部署至 Cloudflare Workers。
