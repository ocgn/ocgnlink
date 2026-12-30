<script setup lang="ts">
import { FileSearch } from 'lucide-vue-next';

defineProps<{
  /** 空状态标题 */
  title: string;
  /** 空状态补充说明 */
  description: string;
  /** 可选操作按钮文案 */
  actionLabel?: string;
}>();

const emit = defineEmits<{
  action: [];
}>();
</script>

<template>
  <div
    role="status"
    class="rounded-lg border border-dashed border-line bg-surface px-6 py-12 text-center"
  >
    <FileSearch class="mx-auto h-9 w-9 text-muted" aria-hidden="true" />
    <h3 class="mt-3 text-base font-semibold text-ink">{{ title }}</h3>
    <p class="mx-auto mt-1.5 max-w-md text-sm text-secondary">{{ description }}</p>
    <button
      v-if="actionLabel"
      type="button"
      class="mt-5 inline-flex items-center rounded-md border border-line bg-canvas px-3.5 py-1.5 text-sm font-medium text-ink transition-colors hover:border-accent hover:text-accent"
      @click="emit('action')"
    >
      {{ actionLabel }}
    </button>
  </div>
</template>
