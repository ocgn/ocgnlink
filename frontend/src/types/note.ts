// 笔记目录、正文与检索相关的核心领域类型定义

/** 文章多级目录大纲项 */
export interface TocItem {
  /** 标题锚点 ID */
  id: string;
  /** 标题展示文本 */
  text: string;
  /** 标题级别（仅收录 h2 ~ h4） */
  level: 2 | 3 | 4;
}

/** 笔记元数据与索引条目（供聚合首页、搜索、归档与标签页使用） */
export interface NoteSummary {
  /** 唯一路由标识，例如 work/code-review-checklist */
  slug: string;
  /** 笔记标题 */
  title: string;
  /** 所属分类名称 */
  category: string;
  /** 所在顶层目录键名（用于默认分类映射与路径展示） */
  folder: string;
  /** 标签列表 */
  tags: string[];
  /** 创建日期（YYYY-MM-DD） */
  date: string;
  /** 最近更新日期（YYYY-MM-DD） */
  updated: string;
  /** 列表展示摘要 */
  summary: string;
  /** 是否在首页置顶 */
  pinned: boolean;
  /** 预估字数（中文字 + 英文词） */
  wordCount: number;
  /** 预计阅读分钟数 */
  readingMinutes: number;
  /** 仓库内相对路径，如 content/tools/git-daily-recipes.md */
  sourcePath: string;
  /** 去除 Markdown 标记后的纯文本，用于前端全文中文检索 */
  plainText: string;
  /** 章节标题纯文本列表，提升检索命中权重 */
  headings: string[];
}

/** 单篇笔记完整详情（包含编译后的 HTML 与目录大纲） */
export interface NoteDetail extends NoteSummary {
  /** 编译后的安全正文 HTML */
  html: string;
  /** 章节目录大纲 */
  toc: TocItem[];
}

/** 站点内容聚合统计 */
export interface SiteMeta {
  /** 已发布笔记总数 */
  totalNotes: number;
  /** 分类总数 */
  totalCategories: number;
  /** 标签总数 */
  totalTags: number;
  /** 最近更新日期 */
  latestUpdated: string;
}

/** 分类聚合统计项 */
export interface CategoryStat {
  name: string;
  count: number;
}

/** 标签聚合统计项 */
export interface TagStat {
  name: string;
  count: number;
}

/** 列表排序维度 */
export type SortOption = 'updated' | 'created' | 'title';

/** 搜索匹配结果条目 */
export interface SearchResultItem {
  note: NoteSummary;
  score: number;
  /** 命中关键词时的上下文摘录 */
  snippet: string;
}

/** 高亮分段结构，用于安全渲染搜索词高亮 */
export interface HighlightSegment {
  text: string;
  hit: boolean;
}
