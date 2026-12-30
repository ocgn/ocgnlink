<script setup lang="ts">
import EmptyState from '@/components/EmptyState.vue';
</script>

<template>
  <div class="mx-auto max-w-2xl px-4 py-16 sm:px-6">
    <EmptyState
      title="404 · 页面不存在"
      description="你访问的路径没有对应页面，可能是链接拼写有误或文档路径已变更。"
      action-label="返回知识库首页"
      @action="$router.push('/')"
    />
  </div>
</template>
