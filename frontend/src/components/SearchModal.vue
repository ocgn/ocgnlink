<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { CornerDownLeft, Search, X } from 'lucide-vue-next';
import HighlightText from './HighlightText.vue';
import { filterAndSearchNotes } from '@/lib/search';
import type { NoteSummary } from '@/types/note';

const props = defineProps<{
  open: boolean;
  notes: NoteSummary[];
}>();

const emit = defineEmits<{
  close: [];
}>();

const router = useRouter();
const query = ref('');
const activeIndex = ref(0);
const inputRef = ref<HTMLInputElement | null>(null);

const results = computed(() =>
  filterAndSearchNotes(props.notes, { query: query.value }).slice(0, 8),
);

watch(
  () => props.open,
  async (isOpen) => {
    if (isOpen) {
      query.value = '';
      activeIndex.value = 0;
      await nextTick();
      inputRef.value?.focus();
    }
  },
);

watch(query, () => {
  activeIndex.value = 0;
});

const openNote = (slug: string) => {
  emit('close');
  router.push(`/note/${slug}`);
};

const onKeydown = (event: KeyboardEvent) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    emit('close');
    return;
  }
  if (results.value.length === 0) return;

  if (event.key === 'ArrowDown') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value + 1) % results.value.length;
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value - 1 + results.value.length) % results.value.length;
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const target = results.value[activeIndex.value];
    if (target) openNote(target.note.slug);
  }
};
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="fixed inset-0 z-50 flex items-start justify-center bg-black/45 px-4 pt-16 backdrop-blur-[2px] sm:pt-24"
      role="dialog"
      aria-modal="true"
      aria-label="全局快速搜索笔记"
      @click.self="emit('close')"
      @keydown="onKeydown"
    >
      <div class="w-full max-w-xl overflow-hidden rounded-lg border border-line bg-surface shadow-xl">
        <!-- 顶部输入栏 -->
        <div class="flex items-center gap-2.5 border-b border-line px-4 py-3">
          <Search class="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
          <label for="modal-note-search" class="sr-only">输入关键词搜索笔记</label>
          <input
            id="modal-note-search"
            ref="inputRef"
            v-model="query"
            type="search"
            placeholder="输入标题、工具名、命令或正文关键词…"
            autocomplete="off"
            class="w-full bg-transparent text-sm text-ink placeholder:text-muted focus:outline-none"
          />
          <button
            type="button"
            aria-label="关闭搜索弹窗"
            class="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted hover:bg-subtle hover:text-ink"
            @click="emit('close')"
          >
            <X class="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <!-- 匹配结果列表 -->
        <ul v-if="results.length > 0" role="listbox" class="max-h-96 divide-y divide-line overflow-y-auto">
          <li
            v-for="(item, idx) in results"
            :key="item.note.slug"
            role="option"
            :aria-selected="idx === activeIndex"
          >
            <button
              type="button"
              class="flex w-full items-start justify-between gap-3 px-4 py-3 text-left transition-colors"
              :class="idx === activeIndex ? 'bg-subtle' : 'hover:bg-subtle/60'"
              @mouseenter="activeIndex = idx"
              @click="openNote(item.note.slug)"
            >
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2">
                  <span class="rounded bg-canvas px-1.5 py-0.5 text-[11px] font-medium text-secondary">
                    {{ item.note.category }}
                  </span>
                  <span class="truncate text-sm font-medium text-ink">
                    <HighlightText :text="item.note.title" :query="query" />
                  </span>
                </div>
                <p class="mt-1 line-clamp-1 text-xs text-muted">
                  <HighlightText :text="item.snippet" :query="query" />
                </p>
              </div>
              <CornerDownLeft
                v-if="idx === activeIndex"
                class="mt-1 h-3.5 w-3.5 shrink-0 text-accent"
                aria-hidden="true"
              />
            </button>
          </li>
        </ul>

        <!-- 空匹配状态 -->
        <div v-else class="px-4 py-10 text-center text-sm text-muted">
          未找到与「{{ query }}」匹配的笔记，换个关键词试试。
        </div>

        <!-- 键盘快捷键提示底栏 -->
        <div class="flex items-center justify-between border-t border-line bg-subtle/60 px-4 py-2 text-[11px] text-muted">
          <span>↑ ↓ 选择 · Enter 打开 · Esc 关闭</span>
          <span class="font-mono tabular-nums">{{ results.length }} 条结果</span>
        </div>
      </div>
    </div>
  </Teleport>
</template>
