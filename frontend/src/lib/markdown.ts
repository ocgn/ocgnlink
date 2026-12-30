import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js';
import { parseFrontmatter } from './frontmatter';
import type { NoteDetail, TocItem } from '../types/note';

// 默认顶层目录名到中文分类名的映射（未在映射表中的自定义目录将直接使用原目录名）
const FOLDER_CATEGORY_MAP: Record<string, string> = {
  work: '工作经验',
  tools: '工具使用',
  notes: '日常备忘',
  tech: '技术沉淀',
  reading: '阅读笔记',
};

// GitHub 风格提示框类型定义与中文标签映射
const CALLOUT_LABELS: Record<string, { type: string; label: string }> = {
  NOTE: { type: 'note', label: '说明' },
  TIP: { type: 'tip', label: '提示' },
  IMPORTANT: { type: 'important', label: '重要' },
  WARNING: { type: 'warning', label: '注意' },
  CAUTION: { type: 'caution', label: '警告' },
};

/**
 * 转义 HTML 特殊字符，防止拼接标签时引入注入风险
 */
function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 生成支持中文的标题锚点 ID，并处理重复标题的序号去重
 */
export function createSlugger() {
  const seen = new Map<string, number>();

  return (headingText: string): string => {
    const base = headingText
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'section';

    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}-${count + 1}`;
  };
}

/**
 * 将相对路径转换为规范化 URL slug（去掉 .md 后缀并统一斜杠）
 */
export function normalizeNoteSlug(relativePath: string): string {
  return relativePath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\.md$/i, '');
}

/**
 * 推导笔记所属顶层目录名与展示分类名
 */
export function resolveCategory(relativePath: string, explicitCategory?: string): {
  folder: string;
  category: string;
} {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalized.split('/');
  const folder = segments.length > 1 ? segments[0] : 'root';

  if (explicitCategory && explicitCategory.trim()) {
    return { folder, category: explicitCategory.trim() };
  }

  if (folder === 'root') {
    return { folder, category: '未分类' };
  }

  const mapped = FOLDER_CATEGORY_MAP[folder.toLowerCase()];
  return { folder, category: mapped ?? folder };
}

/**
 * 规范化日期字符串为 YYYY-MM-DD，无效时回退至默认日期
 */
export function normalizeDate(rawDate: string | undefined, fallbackDate: string): string {
  if (!rawDate) return fallbackDate;
  const trimmed = rawDate.trim();
  const isoMatch = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (!isoMatch) return fallbackDate;
  const [, year, month, day] = isoMatch;
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/**
 * 从 Markdown 正文提取第一个一级标题，并可选地移除该首行避免与文章页眉重复渲染
 */
function extractAndStripLeadingH1(body: string): {
  h1Title?: string;
  contentWithoutH1: string;
} {
  const trimmedStart = body.replace(/^\s+/, '');
  const match = trimmedStart.match(/^#\s+(.+?)\s*(?:\n+|$)/);
  if (!match) {
    return { contentWithoutH1: body };
  }
  return {
    h1Title: match[1].replace(/\s+#*$/, '').trim(),
    contentWithoutH1: trimmedStart.slice(match[0].length),
  };
}

/**
 * 清洗 Markdown 语法得到纯文本，用于全文检索索引与自动摘要生成
 */
export function extractPlainText(markdown: string): string {
  return markdown
    // 保留代码块内的命令/关键词以便全文检索命中，仅去掉围栏标记
    .replace(/```[^\n]*\n([\s\S]*?)```/g, ' $1 ')
    // 移除图片语法，保留 alt 文本
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, ' $1 ')
    // 移除链接语法，保留可读文本
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // 移除 GitHub 提示框标记
    .replace(/\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/gi, ' ')
    // 去除标题、引用、列表、表格分隔线及强调符号
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, '')
    .replace(/^\s*[-*+>|]\s*/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 统计中文字数与英文词数并估算阅读时长（分钟）
 */
export function calculateReadingStats(plainText: string): {
  wordCount: number;
  readingMinutes: number;
} {
  const cjkMatches = plainText.match(/[\u4e00-\u9fff]/g) ?? [];
  const latinMatches = plainText.replace(/[\u4e00-\u9fff]/g, ' ').match(/[a-zA-Z0-9_-]+/g) ?? [];
  const wordCount = cjkMatches.length + latinMatches.length;
  // 按中文约 350 字/分钟、英文约 200 词/分钟估算
  const minutes = Math.ceil(cjkMatches.length / 350 + latinMatches.length / 200);
  return {
    wordCount,
    readingMinutes: Math.max(1, minutes),
  };
}

/**
 * 生成文章摘要：优先取 Frontmatter 摘要，否则取正文前 130 个字符
 */
function buildSummary(explicitSummary: string | undefined, plainText: string): string {
  if (explicitSummary && explicitSummary.trim()) {
    return explicitSummary.trim();
  }
  if (!plainText) {
    return '暂无摘要内容。';
  }
  return plainText.length > 130 ? `${plainText.slice(0, 130).trim()}…` : plainText;
}

/**
 * 将 Markdown 渲染为安全 HTML，同时提取目录大纲（TOC）
 */
export function renderMarkdown(markdown: string): {
  html: string;
  toc: TocItem[];
} {
  const toc: TocItem[] = [];
  const slugify = createSlugger();

  const md = new MarkdownIt({
    // 禁用原始 HTML 解析，防止文档中混入不受信任脚本
    html: false,
    linkify: true,
    typographer: false,
    breaks: false,
  });

  // 1. 重写围栏代码块：使用 highlight.js 预高亮并包裹语言栏与复制按钮
  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    const rawInfo = token.info.trim();
    const langToken = rawInfo.split(/\s+/)[0]?.toLowerCase() ?? '';
    const code = token.content;

    let highlighted: string;
    let displayLang = langToken || 'text';

    if (langToken && hljs.getLanguage(langToken)) {
      highlighted = hljs.highlight(code, { language: langToken, ignoreIllegals: true }).value;
    } else {
      highlighted = escapeHtml(code);
      if (!langToken) displayLang = 'text';
    }

    const safeLang = escapeHtml(displayLang);
    return [
      `<div class="code-block">`,
      `<div class="code-block-header">`,
      `<span class="code-lang">${safeLang}</span>`,
      `<button type="button" class="code-copy-btn" data-code-copy aria-label="复制 ${safeLang} 代码">复制</button>`,
      `</div>`,
      `<pre><code class="hljs language-${safeLang}">${highlighted}</code></pre>`,
      `</div>`,
    ].join('');
  };

  // 2. 表格外包滚动容器，防止移动端窄屏撑破布局
  md.renderer.rules.table_open = () => '<div class="table-wrap"><table>';
  md.renderer.rules.table_close = () => '</table></div>';

  // 3. 外部链接自动在新窗口打开并附带安全属性
  const defaultLinkOpen =
    md.renderer.rules.link_open ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const href = tokens[idx].attrGet('href') ?? '';
    if (/^https?:\/\//i.test(href)) {
      tokens[idx].attrSet('target', '_blank');
      tokens[idx].attrSet('rel', 'noopener noreferrer');
    }
    return defaultLinkOpen(tokens, idx, options, env, self);
  };

  // 4. 在核心 token 流中处理标题锚点/TOC、任务清单和 GitHub 提示框
  md.core.ruler.push('ocgn_enhance', (state) => {
    const tokens = state.tokens;

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];

      // 4.1 标题锚点与目录大纲采集（收录 h2 ~ h4）
      if (token.type === 'heading_open') {
        const level = Number(token.tag.slice(1));
        const inlineToken = tokens[i + 1];
        const headingText = inlineToken?.type === 'inline' ? inlineToken.content.trim() : '';
        const id = slugify(headingText);
        token.attrSet('id', id);

        if (headingText && (level === 2 || level === 3 || level === 4)) {
          toc.push({ id, text: headingText, level });
        }
      }

      // 4.2 任务清单语法转换：[ ] / [x]
      if (
        token.type === 'list_item_open' &&
        tokens[i + 1]?.type === 'paragraph_open' &&
        tokens[i + 2]?.type === 'inline'
      ) {
        const inlineToken = tokens[i + 2];
        const taskMatch = inlineToken.content.match(/^\[([ xX])\]\s+(.*)$/);
        if (taskMatch && inlineToken.children && inlineToken.children.length > 0) {
          const checked = taskMatch[1].toLowerCase() === 'x';
          token.attrJoin('class', 'task-item');
          const firstChild = inlineToken.children[0];
          if (firstChild.type === 'text') {
            firstChild.content = firstChild.content.replace(/^\[[ xX]\]\s+/, '');
          }
          const boxToken = new state.Token('html_inline', '', 0);
          boxToken.content = `<span class="task-box" data-checked="${checked}" aria-hidden="true">${checked ? '✓' : ''}</span>`;
          inlineToken.children.unshift(boxToken);
        }
      }

      // 4.3 GitHub 风格 Callout（> [!TIP] 等）识别与样式标记
      if (
        token.type === 'blockquote_open' &&
        tokens[i + 1]?.type === 'paragraph_open' &&
        tokens[i + 2]?.type === 'inline'
      ) {
        const inlineToken = tokens[i + 2];
        const calloutMatch = inlineToken.content.match(
          /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s*\n?|\s+|$)/i,
        );
        if (calloutMatch && inlineToken.children && inlineToken.children.length > 0) {
          const key = calloutMatch[1].toUpperCase();
          const meta = CALLOUT_LABELS[key];
          if (meta) {
            token.attrJoin('class', `callout callout-${meta.type}`);
            token.attrSet('data-callout', meta.type);

            const firstChild = inlineToken.children[0];
            if (firstChild.type === 'text') {
              firstChild.content = firstChild.content.replace(
                /^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i,
                '',
              );
            }
            // 移除紧随 [!TIP] 后的首行软换行，避免标题与正文间出现多余空行
            if (inlineToken.children[1]?.type === 'softbreak' && !firstChild.content) {
              inlineToken.children.splice(1, 1);
            }

            const titleToken = new state.Token('html_inline', '', 0);
            titleToken.content = `<span class="callout-title">${meta.label}</span>`;
            inlineToken.children.unshift(titleToken);
          }
        }
      }
    }
  });

  const html = md.render(markdown);
  return { html, toc };
}

/**
 * 解析单篇 Markdown 文档为结构化笔记对象；若标记 draft: true 则返回 null
 */
export function parseMarkdownDocument(
  raw: string,
  relativePath: string,
  fallbackDate: string,
): NoteDetail | null {
  const { data, body } = parseFrontmatter(raw);
  if (data.draft) {
    return null;
  }

  const slug = normalizeNoteSlug(relativePath);
  const { folder, category } = resolveCategory(relativePath, data.category);
  const { h1Title, contentWithoutH1 } = extractAndStripLeadingH1(body);

  // 文件名兜底作为标题（去除路径和后缀）
  const fallbackFileTitle = slug.split('/').pop() ?? '未命名笔记';
  const title = (data.title || h1Title || fallbackFileTitle).trim();

  const date = normalizeDate(data.date, fallbackDate);
  const updated = normalizeDate(data.updated, date);

  const { html, toc } = renderMarkdown(contentWithoutH1);
  const plainText = extractPlainText(contentWithoutH1);
  const { wordCount, readingMinutes } = calculateReadingStats(plainText);
  const summary = buildSummary(data.summary, plainText);

  return {
    slug,
    title,
    category,
    folder,
    tags: data.tags ?? [],
    date,
    updated,
    summary,
    pinned: Boolean(data.pinned),
    wordCount,
    readingMinutes,
    sourcePath: `content/${relativePath.replace(/\\/g, '/').replace(/^\/+/, '')}`,
    plainText,
    headings: toc.map((item) => item.text),
    html,
    toc,
  };
}
