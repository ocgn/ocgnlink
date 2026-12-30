<script setup lang="ts">
import { ExternalLink } from 'lucide-vue-next';
import { SITE_CONFIG } from '@/composables/useSiteConfig';
import type { SiteMeta } from '@/types/note';

defineProps<{
  siteMeta: SiteMeta;
}>();
</script>

<template>
  <footer class="mt-16 border-t border-line bg-canvas">
    <div
      class="mx-auto flex max-w-5xl flex-col gap-2 px-4 py-6 text-xs text-muted sm:flex-row sm:items-center sm:justify-between sm:px-6"
    >
      <p>
        {{ SITE_CONFIG.brand }} · 共收录
        <span class="font-mono tabular-nums text-secondary">{{ siteMeta.totalNotes }}</span>
        篇 Markdown 笔记
        <template v-if="siteMeta.latestUpdated">
          · 最近更新
          <time :datetime="siteMeta.latestUpdated" class="font-mono tabular-nums text-secondary">
            {{ siteMeta.latestUpdated }}
          </time>
        </template>
      </p>

      <a
        :href="SITE_CONFIG.githubRepoUrl"
        target="_blank"
        rel="noopener noreferrer"
        class="inline-flex items-center gap-1 text-secondary transition-colors hover:text-accent"
      >
        <span>GitHub 仓库</span>
        <ExternalLink class="h-3 w-3" aria-hidden="true" />
      </a>
    </div>
  </footer>
</template>
