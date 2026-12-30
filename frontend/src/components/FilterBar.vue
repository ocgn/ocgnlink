<script setup lang="ts">
import { ArrowUpDown, RotateCcw } from 'lucide-vue-next';
import type { CategoryStat, SortOption } from '@/types/note';

defineProps<{
  categories: CategoryStat[];
  selectedCategory: string;
  selectedTag: string;
  sort: SortOption;
  totalNotes: number;
  hasActiveFilter: boolean;
}>();

const emit = defineEmits<{
  'update:selectedCategory': [value: string];
  'update:selectedTag': [value: string];
  'update:sort': [value: SortOption];
  reset: [];
}>();
</script>

<template>
  <div class="flex flex-col gap-3 border-b border-line pb-4 sm:flex-row sm:items-center sm:justify-between">
    <!-- 分类切换标签栏 -->
    <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="按分类筛选">
      <button
        type="button"
        :aria-pressed="selectedCategory === ''"
        class="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors"
        :class="
          selectedCategory === ''
            ? 'border-accent bg-accent text-white dark:text-[#0b1615]'
            : 'border-line bg-surface text-secondary hover:border-accent/60 hover:text-ink'
        "
        @click="emit('update:selectedCategory', '')"
      >
        <span>全部</span>
        <span class="font-mono text-[11px] tabular-nums opacity-80">{{ totalNotes }}</span>
      </button>

      <button
        v-for="cat in categories"
        :key="cat.name"
        type="button"
        :aria-pressed="selectedCategory === cat.name"
        class="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors"
        :class="
          selectedCategory === cat.name
            ? 'border-accent bg-accent text-white dark:text-[#0b1615]'
            : 'border-line bg-surface text-secondary hover:border-accent/60 hover:text-ink'
        "
        @click="emit('update:selectedCategory', selectedCategory === cat.name ? '' : cat.name)"
      >
        <span>{{ cat.name }}</span>
        <span class="font-mono text-[11px] tabular-nums opacity-80">{{ cat.count }}</span>
      </button>
    </div>

    <!-- 右侧当前标签提示、排序选择器与一键重置 -->
    <div class="flex flex-wrap items-center gap-2">
      <button
        v-if="selectedTag"
        type="button"
        class="inline-flex items-center gap-1 rounded-md border border-accent/40 bg-accent/10 px-2 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent/15"
        :aria-label="`取消标签 ${selectedTag} 筛选`"
        @click="emit('update:selectedTag', '')"
      >
        <span>#{{ selectedTag }}</span>
        <span aria-hidden="true">×</span>
      </button>

      <div class="inline-flex items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-1 text-xs text-secondary">
        <ArrowUpDown class="h-3.5 w-3.5 text-muted" aria-hidden="true" />
        <label for="note-sort-select" class="sr-only">排序方式</label>
        <select
          id="note-sort-select"
          :value="sort"
          class="bg-transparent text-xs font-medium text-ink focus:outline-none"
          @change="emit('update:sort', ($event.target as HTMLSelectElement).value as SortOption)"
        >
          <option value="updated" class="bg-surface text-ink">最近更新</option>
          <option value="created" class="bg-surface text-ink">创建时间</option>
          <option value="title" class="bg-surface text-ink">标题排序</option>
        </select>
      </div>

      <button
        v-if="hasActiveFilter"
        type="button"
        class="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted transition-colors hover:bg-subtle hover:text-ink"
        @click="emit('reset')"
      >
        <RotateCcw class="h-3 w-3" aria-hidden="true" />
        <span>重置</span>
      </button>
    </div>
  </div>
</template>
