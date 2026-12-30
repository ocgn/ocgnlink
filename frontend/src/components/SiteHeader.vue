<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { BookMarked, Moon, Search, Sun } from 'lucide-vue-next';
import { useTheme } from '@/composables/useTheme';
import { SITE_CONFIG } from '@/composables/useSiteConfig';

defineProps<{
  /** 已收录笔记总数 */
  totalNotes: number;
}>();

const emit = defineEmits<{
  openSearch: [];
}>();

const route = useRoute();
const { theme, toggleTheme } = useTheme();

const navItems = [
  { label: '笔记', to: '/' },
  { label: '归档', to: '/archive' },
  { label: '标签', to: '/tags' },
] as const;

const isNavActive = (path: string) => {
  if (path === '/') {
    return route.path === '/' || route.path.startsWith('/note/');
  }
  return route.path === path;
};

const themeLabel = computed(() => (theme.value === 'dark' ? '切换为浅色主题' : '切换为暗色主题'));
</script>

<template>
  <header
    class="sticky top-0 z-30 border-b border-line bg-canvas/90 backdrop-blur-md"
  >
    <div class="mx-auto flex h-14 max-w-5xl items-center justify-between gap-2 px-3 sm:gap-3 sm:px-6">
      <!-- 左侧品牌标识与文章数 -->
      <RouterLink
        to="/"
        class="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-ink transition-colors hover:text-accent sm:gap-2"
      >
        <span
          class="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-accent text-white dark:text-[#0b1615]"
          aria-hidden="true"
        >
          <BookMarked class="h-4 w-4" />
        </span>
        <span class="text-sm font-semibold tracking-tight sm:text-base">
          {{ SITE_CONFIG.brand }}
        </span>
        <span
          class="hidden rounded border border-line bg-subtle px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-muted sm:inline-block"
        >
          {{ totalNotes }} 篇
        </span>
      </RouterLink>

      <!-- 中部与右侧导航与快捷操作 -->
      <div class="flex shrink-0 items-center gap-1 sm:gap-2">
        <nav aria-label="主导航" class="flex items-center gap-0.5 sm:gap-1">
          <RouterLink
            v-for="item in navItems"
            :key="item.to"
            :to="item.to"
            :aria-current="isNavActive(item.to) ? 'page' : undefined"
            class="whitespace-nowrap rounded-md px-2 py-1.5 text-xs font-medium transition-colors sm:px-2.5 sm:text-sm"
            :class="
              isNavActive(item.to)
                ? 'bg-subtle text-ink'
                : 'text-secondary hover:bg-subtle/60 hover:text-ink'
            "
          >
            {{ item.label }}
          </RouterLink>
        </nav>

        <!-- 全局快速搜索触发按钮 -->
        <button
          type="button"
          class="ml-0.5 inline-flex h-8 items-center justify-center gap-2 rounded-md border border-line bg-surface px-2 text-xs text-secondary transition-colors hover:border-accent hover:text-ink sm:ml-1 sm:px-2.5"
          aria-label="打开全局搜索弹窗（快捷键 Ctrl+K）"
          @click="emit('openSearch')"
        >
          <Search class="h-3.5 w-3.5" aria-hidden="true" />
          <span class="hidden whitespace-nowrap sm:inline">搜索</span>
          <kbd
            class="hidden rounded border border-line bg-subtle px-1 py-0.5 font-mono text-[10px] text-muted md:inline"
          >
            Ctrl K
          </kbd>
        </button>

        <!-- 明暗主题切换按钮 -->
        <button
          type="button"
          class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-line bg-surface text-secondary transition-colors hover:border-accent hover:text-ink"
          :aria-label="themeLabel"
          :title="themeLabel"
          @click="toggleTheme"
        >
          <Sun v-if="theme === 'dark'" class="h-4 w-4" aria-hidden="true" />
          <Moon v-else class="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  </header>
</template>
