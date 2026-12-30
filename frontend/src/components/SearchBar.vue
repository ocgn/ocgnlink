<script setup lang="ts">
import { ref } from 'vue';
import { Search, X } from 'lucide-vue-next';

const props = defineProps<{
  modelValue: string;
  /** 当前命中篇数 */
  resultCount: number;
  /** 全部笔记总数 */
  totalCount: number;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: string];
}>();

const inputRef = ref<HTMLInputElement | null>(null);

const focusInput = () => {
  inputRef.value?.focus();
};

const clear = () => {
  emit('update:modelValue', '');
  inputRef.value?.focus();
};

defineExpose({ focusInput });
</script>

<template>
  <div class="relative">
    <label for="home-note-search" class="sr-only">搜索笔记标题、标签或正文内容</label>
    <Search
      class="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
      aria-hidden="true"
    />
    <input
      id="home-note-search"
      ref="inputRef"
      type="search"
      :value="props.modelValue"
      placeholder="全文搜索标题、正文、命令或标签…"
      autocomplete="off"
      class="w-full rounded-lg border border-line bg-surface py-2.5 pl-10 pr-20 text-sm text-ink placeholder:text-muted transition-colors focus:border-accent focus:outline-none"
      @input="emit('update:modelValue', ($event.target as HTMLInputElement).value)"
      @keydown.esc="props.modelValue && clear()"
    />
    <div class="absolute right-2.5 top-1/2 flex -translate-y-1/2 items-center gap-1.5">
      <span
        v-if="props.modelValue.trim()"
        class="font-mono text-xs tabular-nums text-muted"
        aria-live="polite"
      >
        {{ resultCount }}/{{ totalCount }}
      </span>
      <button
        v-if="props.modelValue"
        type="button"
        aria-label="清空搜索词"
        class="inline-flex h-6 w-6 items-center justify-center rounded text-muted transition-colors hover:bg-subtle hover:text-ink"
        @click="clear"
      >
        <X class="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <kbd
        v-else
        class="hidden rounded border border-line bg-subtle px-1.5 py-0.5 font-mono text-[11px] text-muted sm:inline"
      >
        /
      </kbd>
    </div>
  </div>
</template>
