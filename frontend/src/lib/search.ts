import type {
  CategoryStat,
  HighlightSegment,
  NoteSummary,
  SearchResultItem,
  SortOption,
  TagStat,
} from '../types/note';

export interface FilterNotesOptions {
  /** 搜索关键词（支持空格分隔多词与中英文检索） */
  query?: string;
  /** 分类过滤 */
  category?: string;
  /** 标签过滤 */
  tag?: string;
  /** 排序方式 */
  sort?: SortOption;
}

export interface ArchiveGroup {
  /** 年月键，如 2026-12 */
  monthKey: string;
  /** 展示标题，如 2026 年 12 月 */
  label: string;
  notes: NoteSummary[];
}

/**
 * 将搜索词拆分为去重小写词项，便于中英文多关键词组合检索
 */
export function tokenizeQuery(query: string): string[] {
  return Array.from(
    new Set(
      query
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean),
    ),
  );
}

/**
 * 转义正则表达式特殊字符
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 在正文中定位关键词首次命中位置并截取上下文摘录
 */
export function extractSearchSnippet(note: NoteSummary, tokens: string[]): string {
  if (tokens.length === 0) {
    return note.summary;
  }

  const lowerSummary = note.summary.toLowerCase();
  if (tokens.some((token) => lowerSummary.includes(token))) {
    return note.summary;
  }

  const text = note.plainText;
  const lowerText = text.toLowerCase();

  let firstIndex = -1;
  for (const token of tokens) {
    const idx = lowerText.indexOf(token);
    if (idx !== -1 && (firstIndex === -1 || idx < firstIndex)) {
      firstIndex = idx;
    }
  }

  if (firstIndex === -1) {
    return note.summary;
  }

  const start = Math.max(0, firstIndex - 32);
  const end = Math.min(text.length, firstIndex + 96);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end).trim()}${suffix}`;
}

/**
 * 将文本切分为普通片段与高亮命中片段，避免使用 v-html 引发 XSS
 */
export function splitHighlightSegments(text: string, query: string): HighlightSegment[] {
  const tokens = tokenizeQuery(query);
  if (!text || tokens.length === 0) {
    return [{ text, hit: false }];
  }

  // 优先匹配更长词项，防止短词截断长词高亮
  const sortedTokens = [...tokens].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(${sortedTokens.map(escapeRegExp).join('|')})`, 'gi');
  const parts = text.split(pattern).filter((part) => part.length > 0);

  return parts.map((part) => ({
    text: part,
    hit: sortedTokens.includes(part.toLowerCase()),
  }));
}

/**
 * 计算单篇笔记对搜索词项的相关性得分（所有词项均需至少在一处命中）
 */
function scoreNoteForTokens(note: NoteSummary, tokens: string[]): number {
  const titleLower = note.title.toLowerCase();
  const categoryLower = note.category.toLowerCase();
  const tagsLower = note.tags.map((t) => t.toLowerCase());
  const headingsLower = note.headings.map((h) => h.toLowerCase());
  const summaryLower = note.summary.toLowerCase();
  const plainLower = note.plainText.toLowerCase();

  let totalScore = 0;

  for (const token of tokens) {
    let tokenScore = 0;

    if (titleLower === token) tokenScore += 120;
    else if (titleLower.includes(token)) tokenScore += 60;

    if (tagsLower.some((tag) => tag === token)) tokenScore += 45;
    else if (tagsLower.some((tag) => tag.includes(token))) tokenScore += 28;

    if (categoryLower.includes(token)) tokenScore += 24;
    if (headingsLower.some((heading) => heading.includes(token))) tokenScore += 22;
    if (summaryLower.includes(token)) tokenScore += 16;
    if (plainLower.includes(token)) tokenScore += 8;

    // 多词检索采用 AND 语义，任一词项完全未命中则排除
    if (tokenScore === 0) {
      return 0;
    }

    totalScore += tokenScore;
  }

  if (note.pinned) {
    totalScore += 3;
  }

  return totalScore;
}

/**
 * 按指定排序规则比较两篇笔记（未检索时置顶文章始终排前）
 */
function compareNotes(a: NoteSummary, b: NoteSummary, sort: SortOption): number {
  if (a.pinned !== b.pinned) {
    return a.pinned ? -1 : 1;
  }

  if (sort === 'created') {
    const diff = b.date.localeCompare(a.date);
    if (diff !== 0) return diff;
  } else if (sort === 'title') {
    return a.title.localeCompare(b.title, 'zh-CN');
  } else {
    const updatedDiff = b.updated.localeCompare(a.updated);
    if (updatedDiff !== 0) return updatedDiff;
    const dateDiff = b.date.localeCompare(a.date);
    if (dateDiff !== 0) return dateDiff;
  }

  return a.title.localeCompare(b.title, 'zh-CN');
}

/**
 * 综合过滤、全文搜索与排序
 */
export function filterAndSearchNotes(
  notes: NoteSummary[],
  options: FilterNotesOptions = {},
): SearchResultItem[] {
  const { query = '', category = '', tag = '', sort = 'updated' } = options;
  const tokens = tokenizeQuery(query);

  const filtered = notes.filter((note) => {
    if (category && note.category !== category) return false;
    if (tag && !note.tags.includes(tag)) return false;
    return true;
  });

  if (tokens.length === 0) {
    return [...filtered]
      .sort((a, b) => compareNotes(a, b, sort))
      .map((note) => ({
        note,
        score: 0,
        snippet: note.summary,
      }));
  }

  const matched: SearchResultItem[] = [];
  for (const note of filtered) {
    const score = scoreNoteForTokens(note, tokens);
    if (score > 0) {
      matched.push({
        note,
        score,
        snippet: extractSearchSnippet(note, tokens),
      });
    }
  }

  return matched.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return compareNotes(a.note, b.note, sort);
  });
}

/**
 * 聚合统计各分类下的笔记数量（按数量降序、中文名称升序）
 */
export function buildCategoryStats(notes: NoteSummary[]): CategoryStat[] {
  const counts = new Map<string, number>();
  for (const note of notes) {
    counts.set(note.category, (counts.get(note.category) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
}

/**
 * 聚合统计各标签下的笔记数量（按数量降序、中文名称升序）
 */
export function buildTagStats(notes: NoteSummary[]): TagStat[] {
  const counts = new Map<string, number>();
  for (const note of notes) {
    for (const tag of note.tags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
}

/**
 * 按创建日期倒序生成年月归档分组
 */
export function groupNotesByYearMonth(notes: NoteSummary[]): ArchiveGroup[] {
  const sorted = [...notes].sort(
    (a, b) => b.date.localeCompare(a.date) || b.updated.localeCompare(a.updated),
  );
  const groupMap = new Map<string, NoteSummary[]>();

  for (const note of sorted) {
    const monthKey = note.date.slice(0, 7);
    const list = groupMap.get(monthKey) ?? [];
    list.push(note);
    groupMap.set(monthKey, list);
  }

  return Array.from(groupMap.entries()).map(([monthKey, groupNotes]) => {
    const [year, month] = monthKey.split('-');
    return {
      monthKey,
      label: year && month ? `${year} 年 ${Number(month)} 月` : monthKey,
      notes: groupNotes,
    };
  });
}

/**
 * 根据共同标签与同分类推荐相关笔记
 */
export function findRelatedNotes(
  current: NoteSummary,
  allNotes: NoteSummary[],
  limit = 3,
): NoteSummary[] {
  const tagSet = new Set(current.tags);

  return allNotes
    .filter((item) => item.slug !== current.slug)
    .map((item) => {
      let weight = 0;
      if (item.category === current.category) weight += 2;
      for (const tag of item.tags) {
        if (tagSet.has(tag)) weight += 3;
      }
      return { item, weight };
    })
    .filter((entry) => entry.weight > 0)
    .sort(
      (a, b) =>
        b.weight - a.weight || b.item.updated.localeCompare(a.item.updated),
    )
    .slice(0, limit)
    .map((entry) => entry.item);
}

/**
 * 获取当前笔记在默认时间流中的上一篇与下一篇
 */
export function findAdjacentNotes(
  currentSlug: string,
  allNotes: NoteSummary[],
): { prev: NoteSummary | null; next: NoteSummary | null } {
  const ordered = [...allNotes].sort((a, b) => compareNotes(a, b, 'updated'));
  const index = ordered.findIndex((item) => item.slug === currentSlug);
  if (index === -1) {
    return { prev: null, next: null };
  }
  return {
    prev: index > 0 ? ordered[index - 1] : null,
    next: index < ordered.length - 1 ? ordered[index + 1] : null,
  };
}
