<script setup lang="ts">
import { Clock, Pin } from 'lucide-vue-next';
import HighlightText from './HighlightText.vue';
import type { NoteSummary } from '@/types/note';

defineProps<{
  note: NoteSummary;
  /** 列表展示摘要或搜索命中摘录 */
  snippet: string;
  /** 当前搜索词（用于安全高亮） */
  query?: string;
  /** 当前已选标签 */
  activeTag?: string;
}>();

const emit = defineEmits<{
  selectCategory: [category: string];
  selectTag: [tag: string];
}>();
</script>

<template>
  <article
    class="group rounded-lg border border-line bg-surface p-4 transition-colors hover:border-accent/60 sm:p-5"
  >
    <!-- 顶部元信息行：置顶标记、分类、日期与阅读时长 -->
    <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted">
      <span
        v-if="note.pinned"
        class="inline-flex items-center gap-1 rounded bg-pin/12 px-1.5 py-0.5 font-medium text-pin"
      >
        <Pin class="h-3 w-3" aria-hidden="true" />
        <span>置顶</span>
      </span>

      <button
        type="button"
        class="rounded bg-subtle px-2 py-0.5 font-medium text-secondary transition-colors hover:text-accent"
        @click="emit('selectCategory', note.category)"
      >
        {{ note.category }}
      </button>

      <time :datetime="note.updated" class="font-mono tabular-nums">
        {{ note.updated }}
      </time>

      <span aria-hidden="true">·</span>

      <span class="inline-flex items-center gap-1 font-mono tabular-nums">
        <Clock class="h-3 w-3" aria-hidden="true" />
        <span>{{ note.readingMinutes }} 分钟</span>
      </span>
    </div>

    <!-- 标题链接 -->
    <h2 class="mt-2 text-base font-semibold leading-snug text-ink sm:text-lg">
      <RouterLink
        :to="`/note/${note.slug}`"
        class="transition-colors group-hover:text-accent focus:outline-none"
      >
        <HighlightText :text="note.title" :query="query" />
      </RouterLink>
    </h2>

    <!-- 摘要或命中上下文摘录 -->
    <p class="mt-2 line-clamp-2 text-sm leading-relaxed text-secondary">
      <HighlightText :text="snippet" :query="query" />
    </p>

    <!-- 底部标签行 -->
    <div v-if="note.tags.length > 0" class="mt-3 flex flex-wrap items-center gap-1.5">
      <button
        v-for="tag in note.tags"
        :key="tag"
        type="button"
        class="rounded px-2 py-0.5 text-xs transition-colors"
        :class="
          activeTag === tag
            ? 'bg-accent/15 font-medium text-accent'
            : 'bg-subtle/80 text-muted hover:bg-subtle hover:text-ink'
        "
        @click="emit('selectTag', tag)"
      >
        #<HighlightText :text="tag" :query="query" />
      </button>
    </div>
  </article>
</template>
