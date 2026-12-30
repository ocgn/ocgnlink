// Vite 虚拟模块类型声明（由 plugins/notes-plugin.ts 在编译期注入）
declare module 'virtual:notes-index' {
  import type { NoteSummary, SiteMeta } from '@/types/note';

  export const notesIndex: NoteSummary[];
  export const siteMeta: SiteMeta;
}

declare module 'virtual:notes-content' {
  import type { TocItem } from '@/types/note';

  export interface CompiledNoteBody {
    html: string;
    toc: TocItem[];
  }

  export const notesContentMap: Record<string, CompiledNoteBody>;
}
