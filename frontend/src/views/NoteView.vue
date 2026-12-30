<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import {
  ArrowLeft,
  ArrowRight,
  Calendar,
  Clock,
  ExternalLink,
  FileText,
  Pin,
} from 'lucide-vue-next';
import { notesIndex } from 'virtual:notes-index';
import type { CompiledNoteBody } from 'virtual:notes-content';
import NoteToc from '@/components/NoteToc.vue';
import EmptyState from '@/components/EmptyState.vue';
import { buildGithubFileUrl, SITE_CONFIG } from '@/composables/useSiteConfig';
import { findAdjacentNotes, findRelatedNotes } from '@/lib/search';

const route = useRoute();
const proseRef = ref<HTMLElement | null>(null);
const activeHeadingId = ref('');
const contentMap = ref<Record<string, CompiledNoteBody> | null>(null);
const loadingBody = ref(true);

let headingObserver: IntersectionObserver | null = null;

// 解析多级路由参数，如 /note/work/code-review-checklist
const slug = computed(() => {
  const param = route.params.slug;
  if (Array.isArray(param)) return param.join('/');
  return typeof param === 'string' ? param : '';
});

const summary = computed(() => notesIndex.find((item) => item.slug === slug.value) ?? null);
const compiledBody = computed(() => (contentMap.value ? contentMap.value[slug.value] ?? null : null));
const adjacent = computed(() => findAdjacentNotes(slug.value, notesIndex));
const relatedNotes = computed(() =>
  summary.value ? findRelatedNotes(summary.value, notesIndex, 3) : [],
);
const githubFileUrl = computed(() =>
  summary.value ? buildGithubFileUrl(summary.value.sourcePath) : SITE_CONFIG.githubRepoUrl,
);

/**
 * 懒加载编译后的正文 HTML 分包，保持首屏包体积轻量
 */
async function ensureContentLoaded() {
  if (contentMap.value) {
    loadingBody.value = false;
    return;
  }
  loadingBody.value = true;
  try {
    const mod = await import('virtual:notes-content');
    contentMap.value = mod.notesContentMap;
  } finally {
    loadingBody.value = false;
  }
}

/**
 * 绑定正文标题滚动监听，高亮当前阅读章节
 */
function setupHeadingObserver() {
  headingObserver?.disconnect();
  headingObserver = null;

  const container = proseRef.value;
  const tocItems = compiledBody.value?.toc ?? [];
  if (!container || tocItems.length === 0) {
    activeHeadingId.value = '';
    return;
  }

  activeHeadingId.value = tocItems[0].id;

  headingObserver = new IntersectionObserver(
    (entries) => {
      const visible = entries
        .filter((entry) => entry.isIntersecting)
        .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
      if (visible[0]?.target.id) {
        activeHeadingId.value = visible[0].target.id;
      }
    },
    {
      rootMargin: '-72px 0px -70% 0px',
      threshold: 0,
    },
  );

  for (const item of tocItems) {
    const el = document.getElementById(item.id);
    if (el) headingObserver.observe(el);
  }
}

/**
 * 处理代码块右上角一键复制按钮点击事件（支持剪贴板 API 与降级复制）
 */
async function handleProseClick(event: MouseEvent) {
  const target = event.target as HTMLElement | null;
  const copyBtn = target?.closest<HTMLButtonElement>('[data-code-copy]');
  if (!copyBtn) return;

  const codeEl = copyBtn.closest('.code-block')?.querySelector('pre code');
  const codeText = codeEl?.textContent ?? '';
  if (!codeText) return;

  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(codeText);
    } else {
      const textarea = document.createElement('textarea');
      textarea.value = codeText;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }

    copyBtn.textContent = '已复制';
    copyBtn.setAttribute('data-copied', 'true');
    window.setTimeout(() => {
      copyBtn.textContent = '复制';
      copyBtn.removeAttribute('data-copied');
    }, 1800);
  } catch {
    copyBtn.textContent = '复制失败';
    window.setTimeout(() => {
      copyBtn.textContent = '复制';
    }, 1800);
  }
}

watch(
  slug,
  async () => {
    await ensureContentLoaded();
    if (summary.value) {
      document.title = `${summary.value.title} - ${SITE_CONFIG.title}`;
    } else {
      document.title = `笔记不存在 - ${SITE_CONFIG.title}`;
    }
    await nextTick();
    setupHeadingObserver();
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  headingObserver?.disconnect();
});
</script>

<template>
  <div class="mx-auto max-w-5xl px-4 py-7 sm:px-6 sm:py-9">
    <!-- 未找到对应笔记时的清晰兜底提示 -->
    <div v-if="!summary">
      <EmptyState
        title="未找到这篇笔记"
        description="该文档可能已被重命名、移动目录或标记为草稿。"
        action-label="返回知识库首页"
        @action="$router.push('/')"
      />
    </div>

    <div v-else>
      <!-- 面包屑导航 -->
      <nav aria-label="面包屑导航" class="mb-5 flex flex-wrap items-center gap-1.5 text-xs text-muted">
        <RouterLink to="/" class="inline-flex items-center gap-1 transition-colors hover:text-accent">
          <ArrowLeft class="h-3.5 w-3.5" aria-hidden="true" />
          <span>全部笔记</span>
        </RouterLink>
        <span aria-hidden="true">/</span>
        <RouterLink
          :to="{ path: '/', query: { category: summary.category } }"
          class="transition-colors hover:text-accent"
        >
          {{ summary.category }}
        </RouterLink>
        <span aria-hidden="true">/</span>
        <span class="truncate text-secondary">{{ summary.title }}</span>
      </nav>

      <!-- 文章正文与右侧目录双栏 -->
      <div class="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_224px]">
        <article class="min-w-0">
          <!-- 文章头部元信息区 -->
          <header class="border-b border-line pb-6">
            <div class="flex flex-wrap items-center gap-2 text-xs text-muted">
              <span
                v-if="summary.pinned"
                class="inline-flex items-center gap-1 rounded bg-pin/12 px-2 py-0.5 font-medium text-pin"
              >
                <Pin class="h-3 w-3" aria-hidden="true" />
                <span>置顶</span>
              </span>
              <RouterLink
                :to="{ path: '/', query: { category: summary.category } }"
                class="rounded bg-subtle px-2 py-0.5 font-medium text-secondary hover:text-accent"
              >
                {{ summary.category }}
              </RouterLink>
            </div>

            <h1 class="mt-3 text-2xl font-bold leading-tight tracking-tight text-ink sm:text-3xl">
              {{ summary.title }}
            </h1>

            <p v-if="summary.summary" class="mt-3 text-sm leading-relaxed text-secondary">
              {{ summary.summary }}
            </p>

            <div class="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted">
              <span class="inline-flex items-center gap-1 font-mono tabular-nums">
                <Calendar class="h-3.5 w-3.5" aria-hidden="true" />
                <span>创建 {{ summary.date }}</span>
              </span>
              <span
                v-if="summary.updated !== summary.date"
                class="inline-flex items-center gap-1 font-mono tabular-nums"
              >
                <span>更新 {{ summary.updated }}</span>
              </span>
              <span class="inline-flex items-center gap-1 font-mono tabular-nums">
                <Clock class="h-3.5 w-3.5" aria-hidden="true" />
                <span>约 {{ summary.readingMinutes }} 分钟</span>
              </span>
              <span class="inline-flex items-center gap-1 font-mono tabular-nums">
                <FileText class="h-3.5 w-3.5" aria-hidden="true" />
                <span>{{ summary.wordCount }} 字</span>
              </span>
            </div>

            <div v-if="summary.tags.length > 0" class="mt-4 flex flex-wrap gap-1.5">
              <RouterLink
                v-for="tag in summary.tags"
                :key="tag"
                :to="{ path: '/', query: { tag } }"
                class="rounded bg-subtle px-2 py-0.5 text-xs text-secondary transition-colors hover:bg-accent/12 hover:text-accent"
              >
                #{{ tag }}
              </RouterLink>
            </div>
          </header>

          <!-- 移动端折叠目录 -->
          <div class="mt-6 lg:hidden">
            <NoteToc :items="compiledBody?.toc ?? []" :active-id="activeHeadingId" />
          </div>

          <!-- 正文骨架加载态 -->
          <div
            v-if="loadingBody"
            role="status"
            aria-busy="true"
            aria-label="正在加载正文"
            class="mt-6 space-y-3"
          >
            <div class="h-4 w-3/4 animate-pulse rounded bg-subtle" />
            <div class="h-4 w-full animate-pulse rounded bg-subtle" />
            <div class="h-4 w-5/6 animate-pulse rounded bg-subtle" />
          </div>

          <!-- 编译后的 Markdown 安全 HTML 正文 -->
          <div
            v-else-if="compiledBody"
            ref="proseRef"
            class="prose-note mt-6"
            @click="handleProseClick"
            v-html="compiledBody.html"
          />

          <!-- 文末元信息与 GitHub 源文件直达 -->
          <div
            class="mt-10 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-5 text-xs text-muted"
          >
            <span class="font-mono">{{ summary.sourcePath }}</span>
            <a
              :href="githubFileUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex items-center gap-1 font-medium text-secondary transition-colors hover:text-accent"
            >
              <span>在 GitHub 查看 / 编辑源文件</span>
              <ExternalLink class="h-3.5 w-3.5" aria-hidden="true" />
            </a>
          </div>

          <!-- 上一篇 / 下一篇切换 -->
          <nav
            v-if="adjacent.prev || adjacent.next"
            aria-label="相邻笔记导航"
            class="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2"
          >
            <RouterLink
              v-if="adjacent.prev"
              :to="`/note/${adjacent.prev.slug}`"
              class="group rounded-lg border border-line bg-surface p-3.5 transition-colors hover:border-accent"
            >
              <span class="inline-flex items-center gap-1 text-xs text-muted">
                <ArrowLeft class="h-3 w-3" aria-hidden="true" />
                <span>上一篇</span>
              </span>
              <p class="mt-1 truncate text-sm font-medium text-ink group-hover:text-accent">
                {{ adjacent.prev.title }}
              </p>
            </RouterLink>
            <div v-else class="hidden sm:block" />

            <RouterLink
              v-if="adjacent.next"
              :to="`/note/${adjacent.next.slug}`"
              class="group rounded-lg border border-line bg-surface p-3.5 text-right transition-colors hover:border-accent"
            >
              <span class="inline-flex items-center justify-end gap-1 text-xs text-muted">
                <span>下一篇</span>
                <ArrowRight class="h-3 w-3" aria-hidden="true" />
              </span>
              <p class="mt-1 truncate text-sm font-medium text-ink group-hover:text-accent">
                {{ adjacent.next.title }}
              </p>
            </RouterLink>
          </nav>

          <!-- 相关笔记推荐 -->
          <section v-if="relatedNotes.length > 0" class="mt-8 border-t border-line pt-6">
            <h2 class="text-sm font-semibold text-ink">相关笔记</h2>
            <ul class="mt-3 space-y-2">
              <li v-for="item in relatedNotes" :key="item.slug">
                <RouterLink
                  :to="`/note/${item.slug}`"
                  class="flex items-center justify-between gap-3 rounded-md border border-line bg-surface px-3.5 py-2.5 text-sm transition-colors hover:border-accent"
                >
                  <span class="truncate font-medium text-ink">{{ item.title }}</span>
                  <span class="shrink-0 font-mono text-xs tabular-nums text-muted">
                    {{ item.updated }}
                  </span>
                </RouterLink>
              </li>
            </ul>
          </section>
        </article>

        <!-- 桌面端吸顶目录 -->
        <NoteToc
          class="hidden lg:block"
          :items="compiledBody?.toc ?? []"
          :active-id="activeHeadingId"
        />
      </div>
    </div>
  </div>
</template>
