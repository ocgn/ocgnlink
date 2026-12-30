<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { notesIndex, siteMeta } from 'virtual:notes-index';
import SiteHeader from '@/components/SiteHeader.vue';
import SiteFooter from '@/components/SiteFooter.vue';
import SearchModal from '@/components/SearchModal.vue';

const searchOpen = ref(false);

// 全局支持 Ctrl+K / Cmd+K 唤起快速搜索弹窗
const handleGlobalKeydown = (event: KeyboardEvent) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    searchOpen.value = !searchOpen.value;
  }
};

onMounted(() => {
  window.addEventListener('keydown', handleGlobalKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleGlobalKeydown);
});
</script>

<template>
  <div class="flex min-h-screen flex-col bg-canvas text-ink">
    <!-- 键盘辅助跳转链接（符合 WCAG 无障碍规范） -->
    <a
      href="#main-content"
      class="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-accent focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-white"
    >
      跳至正文内容
    </a>

    <SiteHeader :total-notes="siteMeta.totalNotes" @open-search="searchOpen = true" />

    <main id="main-content" class="flex-1">
      <RouterView />
    </main>

    <SiteFooter :site-meta="siteMeta" />

    <SearchModal :open="searchOpen" :notes="notesIndex" @close="searchOpen = false" />
  </div>
</template>
