import { describe, expect, it } from 'vitest';
import { parseFrontmatter } from '../frontmatter';

describe('parseFrontmatter', () => {
  it('应正确解析标准 YAML Frontmatter（含行内数组、布尔值与中文）', () => {
    const raw = `---
title: "Git 救急速查"
category: 工具使用
tags: [Git, "CLI", 效率, Git]
date: 2026-12-30
updated: 2026-12-31
summary: 常用回滚命令汇总
pinned: true
draft: false
---

# Git 救急速查

正文内容`;

    const result = parseFrontmatter(raw);
    expect(result.data.title).toBe('Git 救急速查');
    expect(result.data.category).toBe('工具使用');
    expect(result.data.tags).toEqual(['Git', 'CLI', '效率']);
    expect(result.data.date).toBe('2026-12-30');
    expect(result.data.updated).toBe('2026-12-31');
    expect(result.data.summary).toBe('常用回滚命令汇总');
    expect(result.data.pinned).toBe(true);
    expect(result.data.draft).toBe(false);
    expect(result.body.trim().startsWith('# Git 救急速查')).toBe(true);
  });

  it('应支持多行 YAML 标签列表与 Windows CRLF 换行', () => {
    const raw = '\uFEFF---\r\ntitle: 多行标签测试\r\ntags:\r\n  - Docker\r\n  - 运维\r\n---\r\n正文';
    const result = parseFrontmatter(raw);
    expect(result.data.title).toBe('多行标签测试');
    expect(result.data.tags).toEqual(['Docker', '运维']);
    expect(result.body).toBe('正文');
  });

  it('无 Frontmatter 时应原样返回正文与空元数据', () => {
    const raw = '# 无头部文档\n\n直接写内容即可。';
    const result = parseFrontmatter(raw);
    expect(result.data).toEqual({});
    expect(result.body).toBe(raw);
  });
});
