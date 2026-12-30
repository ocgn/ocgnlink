import fs from 'fs';
import path from 'path';
import type { Plugin, ViteDevServer } from 'vite';
import { parseMarkdownDocument } from '../src/lib/markdown';
import type { NoteDetail, NoteSummary, SiteMeta, TocItem } from '../src/types/note';

const VIRTUAL_INDEX_ID = 'virtual:notes-index';
const RESOLVED_INDEX_ID = `\0${VIRTUAL_INDEX_ID}`;

const VIRTUAL_CONTENT_ID = 'virtual:notes-content';
const RESOLVED_CONTENT_ID = `\0${VIRTUAL_CONTENT_ID}`;

export interface NotesPluginOptions {
  /** Markdown 内容根目录绝对路径 */
  contentDir: string;
}

/**
 * 递归收集目录下所有可见 .md 文件路径
 */
function collectMarkdownFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }

  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    // 跳过以点或下划线开头的隐藏/辅助文件
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) {
      continue;
    }

    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMarkdownFiles(fullPath));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      results.push(fullPath);
    }
  }

  return results;
}

/**
 * 将 Date 对象格式化为 YYYY-MM-DD（用于无 frontmatter 日期时的文件时间兜底）
 */
function formatDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * 扫描并编译 content/ 目录下所有已发布的 Markdown 笔记
 */
function loadCompiledNotes(contentDir: string): {
  summaries: NoteSummary[];
  contentMap: Record<string, { html: string; toc: TocItem[] }>;
  siteMeta: SiteMeta;
} {
  const files = collectMarkdownFiles(contentDir);
  const parsed: NoteDetail[] = [];

  for (const filePath of files) {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const stat = fs.statSync(filePath);
    const relativePath = path.relative(contentDir, filePath);
    const fallbackDate = formatDate(stat.mtime);

    const note = parseMarkdownDocument(raw, relativePath, fallbackDate);
    if (note) {
      parsed.push(note);
    }
  }

  // 默认按置顶优先 + 最近更新倒序 + 标题稳定排序
  parsed.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const updatedDiff = b.updated.localeCompare(a.updated);
    if (updatedDiff !== 0) return updatedDiff;
    const dateDiff = b.date.localeCompare(a.date);
    if (dateDiff !== 0) return dateDiff;
    return a.title.localeCompare(b.title, 'zh-CN');
  });

  const summaries: NoteSummary[] = [];
  const contentMap: Record<string, { html: string; toc: TocItem[] }> = {};
  const categorySet = new Set<string>();
  const tagSet = new Set<string>();
  let latestUpdated = '';

  for (const detail of parsed) {
    const { html, toc, ...summary } = detail;
    summaries.push(summary);
    contentMap[summary.slug] = { html, toc };
    categorySet.add(summary.category);
    summary.tags.forEach((tag) => tagSet.add(tag));
    if (summary.updated > latestUpdated) {
      latestUpdated = summary.updated;
    }
  }

  const siteMeta: SiteMeta = {
    totalNotes: summaries.length,
    totalCategories: categorySet.size,
    totalTags: tagSet.size,
    latestUpdated,
  };

  return { summaries, contentMap, siteMeta };
}

/**
 * Vite 知识库插件：在编译期扫描 content 目录下的 Markdown 文件，打包为索引模块与正文模块并在开发期热更新
 */
export function notesPlugin(options: NotesPluginOptions): Plugin {
  const normalizedContentDir = path.resolve(options.contentDir);

  const invalidateVirtualModules = (server: ViteDevServer) => {
    for (const id of [RESOLVED_INDEX_ID, RESOLVED_CONTENT_ID]) {
      const mod = server.moduleGraph.getModuleById(id);
      if (mod) {
        server.moduleGraph.invalidateModule(mod);
      }
    }
    server.ws.send({ type: 'full-reload' });
  };

  return {
    name: 'vite-plugin-ocgn-notes',

    resolveId(id) {
      if (id === VIRTUAL_INDEX_ID) return RESOLVED_INDEX_ID;
      if (id === VIRTUAL_CONTENT_ID) return RESOLVED_CONTENT_ID;
      return null;
    },

    load(id) {
      if (id === RESOLVED_INDEX_ID) {
        const { summaries, siteMeta } = loadCompiledNotes(normalizedContentDir);
        return [
          `export const notesIndex = ${JSON.stringify(summaries)};`,
          `export const siteMeta = ${JSON.stringify(siteMeta)};`,
        ].join('\n');
      }

      if (id === RESOLVED_CONTENT_ID) {
        const { contentMap } = loadCompiledNotes(normalizedContentDir);
        return `export const notesContentMap = ${JSON.stringify(contentMap)};`;
      }

      return null;
    },

    configureServer(server) {
      // 监听仓库根目录 content/ 下 Markdown 文件的增删改，实时刷新预览
      server.watcher.add(normalizedContentDir);
      const onFsEvent = (changedFile: string) => {
        const resolvedFile = path.resolve(changedFile);
        if (
          resolvedFile.startsWith(normalizedContentDir) &&
          resolvedFile.toLowerCase().endsWith('.md')
        ) {
          invalidateVirtualModules(server);
        }
      };

      server.watcher.on('add', onFsEvent);
      server.watcher.on('change', onFsEvent);
      server.watcher.on('unlink', onFsEvent);
    },
  };
}
