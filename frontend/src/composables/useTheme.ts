import { ref } from 'vue';

export type ThemeMode = 'light' | 'dark';

const STORAGE_KEY = 'ocgn-theme';

/**
 * 读取当前 DOM 已激活的主题状态，与 index.html 首屏防闪烁脚本保持一致
 */
function detectInitialTheme(): ThemeMode {
  if (typeof document !== 'undefined' && document.documentElement.classList.contains('dark')) {
    return 'dark';
  }
  return 'light';
}

const theme = ref<ThemeMode>(detectInitialTheme());

/**
 * 同步明暗主题到根节点 class 与本地持久化存储
 */
function applyTheme(next: ThemeMode) {
  theme.value = next;
  if (typeof document !== 'undefined') {
    document.documentElement.classList.toggle('dark', next === 'dark');
  }
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // 隐私模式禁用 storage 时忽略写入异常
  }
}

export function useTheme() {
  const toggleTheme = () => {
    applyTheme(theme.value === 'dark' ? 'light' : 'dark');
  };

  return {
    theme,
    toggleTheme,
  };
}
