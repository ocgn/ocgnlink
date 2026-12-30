<script setup lang="ts">
import { computed } from 'vue';
import { notesIndex } from 'virtual:notes-index';
import { groupNotesByYearMonth } from '@/lib/search';
import EmptyState from '@/components/EmptyState.vue';

const groups = computed(() => groupNotesByYearMonth(notesIndex));
</script>

<template>
  <div class="mx-auto max-w-3xl px-4 py-7 sm:px-6 sm:py-9">
    <header class="mb-8 border-b border-line pb-5">
      <h1 class="text-2xl font-bold tracking-tight text-ink">时间归档</h1>
      <p class="mt-1 text-sm text-secondary">
        按记录时间倒序浏览全部
        <span class="font-mono tabular-nums text-ink">{{ notesIndex.length }}</span>
        篇笔记。
      </p>
    </header>

    <div v-if="groups.length > 0" class="space-y-8">
      <section v-for="group in groups" :key="group.monthKey">
        <div class="mb-3 flex items-baseline justify-between">
          <h2 class="text-base font-semibold text-ink">{{ group.label }}</h2>
          <span class="font-mono text-xs tabular-nums text-muted">{{ group.notes.length }} 篇</span>
        </div>

        <ul class="divide-y divide-line rounded-lg border border-line bg-surface">
          <li v-for="note in group.notes" :key="note.slug">
            <RouterLink
              :to="`/note/${note.slug}`"
              class="flex flex-col gap-1.5 px-4 py-3 transition-colors hover:bg-subtle/60 sm:flex-row sm:items-center sm:justify-between"
            >
              <div class="flex min-w-0 items-center gap-2.5">
                <time
                  :datetime="note.date"
                  class="shrink-0 font-mono text-xs tabular-nums text-muted"
                >
                  {{ note.date.slice(5) }}
                </time>
                <span class="truncate text-sm font-medium text-ink">
                  {{ note.title }}
                </span>
              </div>
              <span class="w-fit shrink-0 rounded bg-subtle px-2 py-0.5 text-xs text-secondary">
                {{ note.category }}
              </span>
            </RouterLink>
          </li>
        </ul>
      </section>
    </div>

    <EmptyState
      v-else
      title="还没有任何笔记"
      description="在仓库 content/ 目录下新建 Markdown 文件并推送，即可自动出现在时间归档中。"
    />
  </div>
</template>
