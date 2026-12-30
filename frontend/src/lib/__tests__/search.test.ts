import { describe, expect, it } from 'vitest';
import {
  buildCategoryStats,
  buildTagStats,
  filterAndSearchNotes,
  findRelatedNotes,
  groupNotesByYearMonth,
  splitHighlightSegments,
} from '../search';
import type { NoteSummary } from '../../types/note';

const sampleNotes: NoteSummary[] = [
  {
    slug: 'notes/guide',
    title: '写作指南',
    category: '日常备忘',
    folder: 'notes',
    tags: ['指南', 'Markdown'],
    date: '2026-12-30',
    updated: '2026-12-30',
    summary: '如何往仓库写笔记',
    pinned: true,
    wordCount: 300,
    readingMinutes: 1,
    sourcePath: 'content/notes/guide.md',
    plainText: '把 markdown 放到 content 目录并 push 到 github 即可聚合展示',
    headings: ['目录规则', '更新流程'],
  },
  {
    slug: 'tools/git',
    title: 'Git 回滚命令速查',
    category: '工具使用',
    folder: 'tools',
    tags: ['Git', 'CLI'],
    date: '2026-12-26',
    updated: '2026-12-29',
    summary: '整理常用撤销与 reflog 找回方案',
    pinned: false,
    wordCount: 520,
    readingMinutes: 2,
    sourcePath: 'content/tools/git.md',
    plainText: '使用 git revert 撤销已推送提交，使用 git reflog 找回误删分支',
    headings: ['撤销与回滚', 'reflog 找回'],
  },
  {
    slug: 'tools/docker',
    title: 'Docker Compose 排障命令',
    category: '工具使用',
    folder: 'tools',
    tags: ['Docker', 'CLI'],
    date: '2026-11-18',
    updated: '2026-12-24',
    summary: '日志追踪与磁盘清理速查',
    pinned: false,
    wordCount: 410,
    readingMinutes: 2,
    sourcePath: 'content/tools/docker.md',
    plainText: 'docker compose logs 查看容器日志，docker system df 查看磁盘空间占用',
    headings: ['日志排查', '磁盘清理'],
  },
];

describe('search & aggregation engine', () => {
  it('未输入搜索词时应保持置顶文章排在最前并支持分类/标签筛选', () => {
    const all = filterAndSearchNotes(sampleNotes);
    expect(all[0].note.slug).toBe('notes/guide');

    const byCategory = filterAndSearchNotes(sampleNotes, { category: '工具使用' });
    expect(byCategory).toHaveLength(2);
    expect(byCategory[0].note.slug).toBe('tools/git');

    const byTag = filterAndSearchNotes(sampleNotes, { tag: 'Docker' });
    expect(byTag).toHaveLength(1);
    expect(byTag[0].note.slug).toBe('tools/docker');
  });

  it('应支持中英文多关键词全文搜索并生成上下文摘录', () => {
    const results = filterAndSearchNotes(sampleNotes, { query: 'docker 磁盘' });
    expect(results).toHaveLength(1);
    expect(results[0].note.slug).toBe('tools/docker');
    expect(results[0].snippet).toContain('磁盘');
  });

  it('splitHighlightSegments 应安全切分命中高亮片段', () => {
    const segments = splitHighlightSegments('使用 Git reflog 找回分支', 'git 找回');
    expect(segments.filter((s) => s.hit).map((s) => s.text)).toEqual(['Git', '找回']);
  });

  it('应正确聚合分类、标签、年月归档与相关笔记推荐', () => {
    expect(buildCategoryStats(sampleNotes)).toEqual([
      { name: '工具使用', count: 2 },
      { name: '日常备忘', count: 1 },
    ]);

    expect(buildTagStats(sampleNotes)[0]).toEqual({ name: 'CLI', count: 2 });

    const archive = groupNotesByYearMonth(sampleNotes);
    expect(archive.map((g) => g.monthKey)).toEqual(['2026-12', '2026-11']);

    const related = findRelatedNotes(sampleNotes[1], sampleNotes, 3);
    expect(related[0].slug).toBe('tools/docker');
  });
});
