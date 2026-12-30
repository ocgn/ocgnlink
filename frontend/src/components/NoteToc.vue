<script setup lang="ts">
import { ref } from 'vue';
import { ChevronDown, ListTree } from 'lucide-vue-next';
import type { TocItem } from '@/types/note';

defineProps<{
  items: TocItem[];
  activeId: string;
}>();

const mobileOpen = ref(false);

const scrollToHeading = (id: string) => {
  const el = document.getElementById(id);
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    history.replaceState(null, '', `#${id}`);
  }
  mobileOpen.value = false;
};
</script>

<template>
  <div v-if="items.length > 0" class="lg:h-full">
    <!-- 移动端折叠目录抽屉 -->
    <div class="mb-6 rounded-lg border border-line bg-surface lg:hidden">
      <button
        type="button"
        class="flex w-full items-center justify-between px-4 py-2.5 text-sm font-medium text-ink"
        :aria-expanded="mobileOpen"
        @click="mobileOpen = !mobileOpen"
      >
        <span class="inline-flex items-center gap-2">
          <ListTree class="h-4 w-4 text-muted" aria-hidden="true" />
          <span>目录大纲（{{ items.length }}）</span>
        </span>
        <ChevronDown
          class="h-4 w-4 text-muted transition-transform"
          :class="{ 'rotate-180': mobileOpen }"
          aria-hidden="true"
        />
      </button>

      <nav v-if="mobileOpen" aria-label="文章目录" class="border-t border-line px-3 py-2.5">
        <ul class="space-y-1 text-sm">
          <li v-for="item in items" :key="item.id">
            <a
              :href="`#${item.id}`"
              class="block rounded px-2 py-1 transition-colors"
              :class="[
                item.level === 3 ? 'pl-5' : item.level === 4 ? 'pl-8' : '',
                activeId === item.id
                  ? 'bg-accent/10 font-medium text-accent'
                  : 'text-secondary hover:text-ink',
              ]"
              @click.prevent="scrollToHeading(item.id)"
            >
              {{ item.text }}
            </a>
          </li>
        </ul>
      </nav>
    </div>

    <!-- 桌面端吸顶右侧目录（父容器在 Grid 内自动等高，sticky 直接生效于整篇正文滚动区间） -->
    <aside
      class="hidden lg:sticky lg:top-20 lg:block lg:max-h-[calc(100vh-6rem)] lg:overflow-y-auto lg:pl-2"
      aria-label="文章目录"
    >
      <div class="mb-2.5 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted">
        <ListTree class="h-3.5 w-3.5" aria-hidden="true" />
        <span>目录大纲</span>
      </div>
      <ul class="space-y-1 border-l border-line text-xs leading-relaxed">
        <li v-for="item in items" :key="item.id">
          <a
            :href="`#${item.id}`"
            class="-ml-px block border-l-2 py-1 pr-2 transition-colors"
            :class="[
              item.level === 2 ? 'pl-3' : item.level === 3 ? 'pl-6' : 'pl-8',
              activeId === item.id
                ? 'border-accent font-medium text-accent'
                : 'border-transparent text-muted hover:border-line hover:text-ink',
            ]"
            @click.prevent="scrollToHeading(item.id)"
          >
            {{ item.text }}
          </a>
        </li>
      </ul>
    </aside>
  </div>
</template>
