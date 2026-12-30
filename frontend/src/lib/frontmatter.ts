// 轻量级 YAML Frontmatter 解析器（零外部依赖，兼容常见字符串、布尔值与单行/多行数组）

export interface RawFrontmatter {
  title?: string;
  category?: string;
  tags?: string[];
  date?: string;
  updated?: string;
  summary?: string;
  pinned?: boolean;
  draft?: boolean;
}

export interface FrontmatterParseResult {
  /** 解析出的元数据字段 */
  data: RawFrontmatter;
  /** 去除 Frontmatter 后的 Markdown 正文 */
  body: string;
}

/**
 * 去除字符串首尾成对单引号或双引号
 */
function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * 解析形如 [Git, "CI/CD", 效率] 的行内数组
 */
function parseInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(/[,，]/)
    .map((item) => unquote(item))
    .filter(Boolean);
}

/**
 * 解析 Markdown 文档顶部的 YAML Frontmatter
 */
export function parseFrontmatter(raw: string): FrontmatterParseResult {
  // 统一换行符并移除 UTF-8 BOM
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) {
    return { data: {}, body: normalized };
  }

  const yamlBlock = match[1];
  const body = normalized.slice(match[0].length);
  const data: RawFrontmatter = {};
  const lines = yamlBlock.split('\n');

  let activeListKey: 'tags' | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    // 处理多行 YAML 列表项，例如 "  - Git"
    if (activeListKey && /^\s*-\s+/.test(rawLine)) {
      const item = unquote(rawLine.replace(/^\s*-\s+/, ''));
      if (item) {
        data.tags = [...(data.tags ?? []), item];
      }
      continue;
    }

    activeListKey = null;

    const colonIndex = rawLine.indexOf(':');
    if (colonIndex <= 0) {
      continue;
    }

    const key = rawLine.slice(0, colonIndex).trim().toLowerCase();
    const rawValue = rawLine.slice(colonIndex + 1).trim();

    if (key === 'tags') {
      if (!rawValue) {
        // 后续行可能是多行 YAML 列表
        activeListKey = 'tags';
        data.tags = [];
      } else if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
        data.tags = parseInlineArray(rawValue);
      } else {
        data.tags = rawValue
          .split(/[,，]/)
          .map((item) => unquote(item))
          .filter(Boolean);
      }
      continue;
    }

    if (key === 'pinned' || key === 'draft') {
      const lower = unquote(rawValue).toLowerCase();
      if (lower === 'true' || lower === 'yes' || lower === '1') {
        data[key] = true;
      } else if (lower === 'false' || lower === 'no' || lower === '0') {
        data[key] = false;
      }
      continue;
    }

    const textValue = unquote(rawValue);
    if (!textValue) continue;

    if (key === 'title') data.title = textValue;
    else if (key === 'category') data.category = textValue;
    else if (key === 'date' || key === 'created') data.date = textValue;
    else if (key === 'updated') data.updated = textValue;
    else if (key === 'summary' || key === 'description') data.summary = textValue;
  }

  // 标签去重并保持原有顺序
  if (data.tags) {
    data.tags = Array.from(new Set(data.tags));
  }

  return { data, body };
}
