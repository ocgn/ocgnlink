import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { resolve } from 'path';
import { notesPlugin } from './plugins/notes-plugin';

export default defineConfig({
  plugins: [
    vue(),
    // 构建与开发期扫描仓库根目录 content/**/*.md 生成索引和 HTML
    notesPlugin({
      contentDir: resolve(__dirname, '../content'),
    }),
  ],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  server: {
    fs: {
      // 允许开发服务器读取上层仓库根目录的 content 文件夹
      allow: [resolve(__dirname, '..')],
    },
    proxy: {
      // 保留扩展 API 代理配置，方便本地联调 workers/api
      '/api': {
        target: 'http://localhost:8787',
        changeOrigin: true,
      },
    },
  },
});
