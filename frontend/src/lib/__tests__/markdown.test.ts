import { describe, expect, it } from 'vitest';
import { parseMarkdownDocument } from '../markdown';

describe('parseMarkdownDocument', () => {
  it('应完成无 Frontmatter 的目录自动分类、H1 标题提取与去重渲染', () => {
    const raw = `# MySQL 慢查询排查

## 1. 查看执行计划

使用 \`EXPLAIN\` 分析索引命中情况。

## 1. 查看执行计划

同名章节应生成不冲突锚点。`;

    const note = parseMarkdownDocument(raw, 'work/mysql-slow-query.md', '2026-12-30');
    expect(note).not.toBeNull();
    expect(note!.slug).toBe('work/mysql-slow-query');
    expect(note!.title).toBe('MySQL 慢查询排查');
    expect(note!.category).toBe('工作经验');
    expect(note!.date).toBe('2026-12-30');
    // 顶部 H1 已被提取至文章头部，正文 HTML 不应重复出现 h1
    expect(note!.html).not.toContain('<h1');
    expect(note!.toc).toHaveLength(2);
    expect(note!.toc[0].id).not.toBe(note!.toc[1].id);
  });

  it('应保留自定义子目录名作为分类并过滤 draft 草稿', () => {
    const customNote = parseMarkdownDocument('# 随手记\n\n内容', 'devops/k8s.md', '2026-12-30');
    expect(customNote?.category).toBe('devops');

    const draftNote = parseMarkdownDocument(
      '---\ntitle: 未完成草稿\ndraft: true\n---\n内容',
      'notes/draft.md',
      '2026-12-30',
    );
    expect(draftNote).toBeNull();
  });

  it('应渲染代码块复制按钮、表格滚动容器、提示框、任务清单并转义原始脚本', () => {
    const raw = `---
title: 能力测试
category: 工具使用
tags: [Markdown]
---

> [!TIP]
> 这是一条提示信息。

- [x] 已完成任务
- [ ] 待办任务

| 列1 | 列2 |
| --- | --- |
| A | B |

\`\`\`bash
echo "hello"
\`\`\`

<script>alert("xss")</script>`;

    const note = parseMarkdownDocument(raw, 'tools/demo.md', '2026-12-30');
    expect(note).not.toBeNull();
    expect(note!.html).toContain('callout callout-tip');
    expect(note!.html).toContain('data-checked="true"');
    expect(note!.html).toContain('class="table-wrap"');
    expect(note!.html).toContain('data-code-copy');
    expect(note!.html).not.toContain('<script>alert');
    expect(note!.html).toContain('&lt;script&gt;');
  });
});
