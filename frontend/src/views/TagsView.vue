<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { notesIndex } from 'virtual:notes-index';
import NoteListItem from '@/components/NoteListItem.vue';
import EmptyState from '@/components/EmptyState.vue';
import { buildTagStats, filterAndSearchNotes } from '@/lib/search';

const route = useRoute();
const router = useRouter();

const tags = computed(() => buildTagStats(notesIndex));

const activeTag = computed<string>({
  get: () => (typeof route.query.tag === 'string' ? route.query.tag : ''),
  set: (val: string) => {
    router.replace({ path: '/tags', query: val ? { tag: val } : {} });
  },
});

const matchedNotes = computed(() =>
  activeTag.value ? filterAndSearchNotes(notesIndex, { tag: activeTag.value }) : [],
);

const selectTag = (tag: string) => {
  activeTag.value = activeTag.value === tag ? '' : tag;
};
</script>

<template>
  <div class="mx-auto max-w-4xl px-4 py-7 sm:px-6 sm:py-9">
    <header class="mb-6 border-b border-line pb-5">
      <h1 class="text-2xl font-bold tracking-tight text-ink">标签索引</h1>
      <p class="mt-1 text-sm text-secondary">
        共整理
        <span class="font-mono tabular-nums text-ink">{{ tags.length }}</span>
        个主题标签，点击任意标签即可查看关联笔记。
      </p>
    </header>

    <section v-if="tags.length > 0" aria-label="全部标签" class="flex flex-wrap gap-2">
      <button
        v-for="item in tags"
        :key="item.name"
        type="button"
        :aria-pressed="activeTag === item.name"
        class="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm transition-colors"
        :class="
          activeTag === item.name
            ? 'border-accent bg-accent text-white dark:text-[#0b1615]'
            : 'border-line bg-surface text-secondary hover:border-accent hover:text-ink'
        "
        @click="selectTag(item.name)"
      >
        <span>#{{ item.name }}</span>
        <span class="font-mono text-xs tabular-nums opacity-75">{{ item.count }}</span>
      </button>
    </section>

    <EmptyState
      v-else
      title="暂无标签"
      description="在 Markdown Frontmatter 中添加 tags: [标签1, 标签2] 后将自动在此聚合。"
    />

    <!-- 选中标签后展开关联笔记列表 -->
    <section v-if="activeTag" class="mt-8 border-t border-line pt-6">
      <div class="mb-4 flex items-center justify-between">
        <h2 class="text-base font-semibold text-ink">
          标签「#{{ activeTag }}」下的笔记（{{ matchedNotes.length }}）
        </h2>
        <button
          type="button"
          class="text-xs text-muted hover:text-accent"
          @click="activeTag = ''"
        >
          取消选择
        </button>
      </div>

      <div v-if="matchedNotes.length > 0" class="space-y-3">
        <NoteListItem
          v-for="item in matchedNotes"
          :key="item.note.slug"
          :note="item.note"
          :snippet="item.snippet"
          :active-tag="activeTag"
          @select-category="$router.push({ path: '/', query: { category: $event } })"
          @select-tag="selectTag"
        />
      </div>

      <EmptyState
        v-else
        title="该标签下暂无笔记"
        description="请选择其他标签查看。"
        action-label="查看全部笔记"
        @action="$router.push('/')"
      />
    </section>
  </div>
</template>
