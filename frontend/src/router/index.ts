import { createRouter, createWebHistory } from 'vue-router';
import HomeView from '@/views/HomeView.vue';
import { SITE_CONFIG } from '@/composables/useSiteConfig';

const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      path: '/',
      name: 'home',
      component: HomeView,
      meta: { title: SITE_CONFIG.title },
    },
    {
      // 支持任意层级目录的 Markdown 路径，例如 /note/work/code-review-checklist
      path: '/note/:slug+',
      name: 'note',
      component: () => import('@/views/NoteView.vue'),
      meta: { title: SITE_CONFIG.title },
    },
    {
      path: '/archive',
      name: 'archive',
      component: () => import('@/views/ArchiveView.vue'),
      meta: { title: `归档 - ${SITE_CONFIG.title}` },
    },
    {
      path: '/tags',
      name: 'tags',
      component: () => import('@/views/TagsView.vue'),
      meta: { title: `标签 - ${SITE_CONFIG.title}` },
    },
    {
      path: '/:pathMatch(.*)*',
      name: 'not-found',
      component: () => import('@/views/NotFoundView.vue'),
      meta: { title: `页面不存在 - ${SITE_CONFIG.title}` },
    },
  ],
  scrollBehavior(to, _from, savedPosition) {
    if (savedPosition) return savedPosition;
    if (to.hash) {
      return { el: to.hash, behavior: 'smooth' };
    }
    return { top: 0 };
  },
});

router.afterEach((to) => {
  if (typeof to.meta.title === 'string' && to.name !== 'note') {
    document.title = to.meta.title;
  }
});

export default router;
