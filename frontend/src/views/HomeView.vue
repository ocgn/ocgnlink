<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { FolderOpen, GitBranch, Hash } from 'lucide-vue-next';
import { notesIndex, siteMeta } from 'virtual:notes-index';
import SearchBar from '@/components/SearchBar.vue';
import FilterBar from '@/components/FilterBar.vue';
import NoteListItem from '@/components/NoteListItem.vue';
import EmptyState from '@/components/EmptyState.vue';
import { SITE_CONFIG } from '@/composables/useSiteConfig';
import {
  buildCategoryStats,
  buildTagStats,
  filterAndSearchNotes,
} from '@/lib/search';
import type { SortOption } from '@/types/note';

const route = useRoute();
const router = useRouter();
const searchBarRef = ref<InstanceType<typeof SearchBar> | null>(null);

const readQueryString = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return '';
};

const query = computed({
  get: () => readQueryString(route.query.q),
  set: (val: string) => updateRouteQuery({ q: val || undefined }),
});

const selectedCategory = computed({
  get: () => readQueryString(route.query.category),
  set: (val: string) => updateRouteQuery({ category: val || undefined }),
});

const selectedTag = computed({
  get: () => readQueryString(route.query.tag),
  set: (val: string) => updateRouteQuery({ tag: val || undefined }),
});

const sort = computed<SortOption>({
  get: () => {
    const raw = readQueryString(route.query.sort);
    return raw === 'created' || raw === 'title' ? raw : 'updated';
  },
  set: (val: SortOption) => updateRouteQuery({ sort: val === 'updated' ? undefined : val }),
});

/**
 * 将筛选条件同步至 URL 查询参数，支持刷新保留与链接分享
 */
function updateRouteQuery(patch: Record<string, string | undefined>) {
  const next: Record<string, string> = {};
  const merged = {
    q: query.value || undefined,
    category: selectedCategory.value || undefined,
    tag: selectedTag.value || undefined,
    sort: sort.value === 'updated' ? undefined : sort.value,
    ...patch,
  };

  for (const [key, val] of Object.entries(merged)) {
    if (val && val.trim()) {
      next[key] = val;
    }
  }

  router.replace({ path: '/', query: next });
}

const categories = computed(() => buildCategoryStats(notesIndex));
const tags = computed(() => buildTagStats(notesIndex));

const results = computed(() =>
  filterAndSearchNotes(notesIndex, {
    query: query.value,
    category: selectedCategory.value,
    tag: selectedTag.value,
    sort: sort.value,
  }),
);

const hasActiveFilter = computed(
  () =>
    Boolean(query.value.trim()) ||
    Boolean(selectedCategory.value) ||
    Boolean(selectedTag.value) ||
    sort.value !== 'updated',
);

const resetFilters = () => {
  router.replace({ path: '/' });
};

const toggleTag = (tag: string) => {
  selectedTag.value = selectedTag.value === tag ? '' : tag;
};

// 首页按 "/" 快速聚焦内联搜索框
const handleShortcut = (event: KeyboardEvent) => {
  if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  ) {
    return;
  }
  event.preventDefault();
  searchBarRef.value?.focusInput();
};

onMounted(() => {
  window.addEventListener('keydown', handleShortcut);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleShortcut);
});
</script>

<template>
  <div class="mx-auto max-w-5xl px-4 py-7 sm:px-6 sm:py-9">
    <!-- 紧凑内容优先页头 -->
    <section class="mb-6">
      <div class="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 class="text-2xl font-bold tracking-tight text-ink sm:text-[1.75rem]">
            个人知识库
          </h1>
          <p class="mt-1 text-sm text-secondary">
            {{ SITE_CONFIG.subtitle }}
          </p>
        </div>
        <div class="flex items-center gap-3 font-mono text-xs tabular-nums text-muted">
          <span>{{ siteMeta.totalNotes }} 篇笔记</span>
          <span aria-hidden="true">·</span>
          <span>{{ siteMeta.totalCategories }} 个分类</span>
          <span aria-hidden="true">·</span>
          <span>{{ siteMeta.totalTags }} 个标签</span>
        </div>
      </div>

      <div class="mt-5">
        <SearchBar
          ref="searchBarRef"
          v-model="query"
          :result-count="results.length"
          :total-count="notesIndex.length"
        />
      </div>
    </section>

    <!-- 主内容与侧边栏双列布局 -->
    <div class="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_248px]">
      <section aria-label="笔记聚合列表">
        <FilterBar
          v-model:selected-category="selectedCategory"
          v-model:selected-tag="selectedTag"
          v-model:sort="sort"
          :categories="categories"
          :total-notes="notesIndex.length"
          :has-active-filter="hasActiveFilter"
          @reset="resetFilters"
        />

        <div v-if="results.length > 0" class="mt-4 space-y-3">
          <NoteListItem
            v-for="item in results"
            :key="item.note.slug"
            :note="item.note"
            :snippet="item.snippet"
            :query="query"
            :active-tag="selectedTag"
            @select-category="selectedCategory = $event"
            @select-tag="toggleTag"
          />
        </div>

        <div v-else class="mt-5">
          <EmptyState
            title="没有找到匹配的笔记"
            description="尝试调整搜索关键词、切换分类或清空当前筛选条件。"
            action-label="清空全部筛选"
            @action="resetFilters"
          />
        </div>
      </section>

      <!-- 桌面右侧聚合概览侧边栏 -->
      <aside class="space-y-5" aria-label="知识库概览">
        <!-- 分类目录卡 -->
        <section class="rounded-lg border border-line bg-surface p-4">
          <h2 class="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted">
            <FolderOpen class="h-3.5 w-3.5" aria-hidden="true" />
            <span>分类目录</span>
          </h2>
          <ul class="mt-3 space-y-1 text-sm">
            <li v-for="cat in categories" :key="cat.name">
              <button
                type="button"
                class="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left transition-colors"
                :class="
                  selectedCategory === cat.name
                    ? 'bg-accent/10 font-medium text-accent'
                    : 'text-secondary hover:bg-subtle hover:text-ink'
                "
                @click="selectedCategory = selectedCategory === cat.name ? '' : cat.name"
              >
                <span class="truncate">{{ cat.name }}</span>
                <span class="font-mono text-xs tabular-nums text-muted">{{ cat.count }}</span>
              </button>
            </li>
          </ul>
        </section>

        <!-- 热门标签卡 -->
        <section v-if="tags.length > 0" class="rounded-lg border border-line bg-surface p-4">
          <div class="flex items-center justify-between">
            <h2 class="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted">
              <Hash class="h-3.5 w-3.5" aria-hidden="true" />
              <span>常用标签</span>
            </h2>
            <RouterLink to="/tags" class="text-xs text-muted hover:text-accent">
              全部
            </RouterLink>
          </div>
          <div class="mt-3 flex flex-wrap gap-1.5">
            <button
              v-for="tagItem in tags.slice(0, 16)"
              :key="tagItem.name"
              type="button"
              class="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs transition-colors"
              :class="
                selectedTag === tagItem.name
                  ? 'bg-accent text-white dark:text-[#0b1615]'
                  : 'bg-subtle text-secondary hover:text-ink'
              "
              @click="toggleTag(tagItem.name)"
            >
              <span>#{{ tagItem.name }}</span>
              <span class="font-mono text-[10px] tabular-nums opacity-75">{{ tagItem.count }}</span>
            </button>
          </div>
        </section>

        <!-- Git 写作入口速览 -->
        <section class="rounded-lg border border-line bg-subtle/50 p-4 text-xs leading-relaxed text-secondary">
          <h2 class="flex items-center gap-1.5 font-semibold text-ink">
            <GitBranch class="h-3.5 w-3.5 text-accent" aria-hidden="true" />
            <span>新增笔记方式</span>
          </h2>
          <p class="mt-2">
            在仓库
            <code class="rounded border border-line bg-surface px-1 py-0.5 font-mono text-[11px] text-ink">
              content/
            </code>
            对应分类目录新增
            <code class="rounded border border-line bg-surface px-1 py-0.5 font-mono text-[11px] text-ink">
              .md
            </code>
            文件并推送至
            <code class="rounded border border-line bg-surface px-1 py-0.5 font-mono text-[11px] text-ink">
              master
            </code>
            ，构建后即自动收录聚合。
          </p>
        </section>
      </aside>
    </div>
  </div>
</template>
