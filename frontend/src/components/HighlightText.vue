<script setup lang="ts">
import { computed } from 'vue';
import { splitHighlightSegments } from '@/lib/search';

const props = defineProps<{
  /** 需要渲染的原始纯文本 */
  text: string;
  /** 当前搜索关键词（为空时直接展示原文） */
  query?: string;
}>();

const segments = computed(() => splitHighlightSegments(props.text, props.query ?? ''));
</script>

<template>
  <span>
    <template v-for="(seg, idx) in segments" :key="idx">
      <mark
        v-if="seg.hit"
        class="rounded-sm bg-pin/20 px-0.5 text-ink dark:bg-pin/30"
      >{{ seg.text }}</mark>
      <template v-else>{{ seg.text }}</template>
    </template>
  </span>
</template>
