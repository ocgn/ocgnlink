// 站点基础元信息配置（集中维护，避免仓库地址与站点标题散落硬编码）
export const SITE_CONFIG = {
  /** 顶部品牌短名 */
  brand: 'OCGN·Notes',
  /** 浏览器标题后缀 */
  title: 'OCGN · 个人知识库',
  /** 首页简短定位描述 */
  subtitle: '记录工作经验、工具使用与日常技术沉淀，基于 GitHub Markdown 自动聚合。',
  /** GitHub 仓库地址（用于文章页跳转查看或编辑源文件） */
  githubRepoUrl: 'https://github.com/ocgn/ocgnlink',
  /** 默认主分支 */
  githubBranch: 'master',
} as const;

/**
 * 生成单篇笔记在 GitHub 上的源文件链接
 */
export function buildGithubFileUrl(sourcePath: string): string {
  const cleanPath = sourcePath.replace(/^\/+/, '');
  return `${SITE_CONFIG.githubRepoUrl}/blob/${SITE_CONFIG.githubBranch}/${cleanPath}`;
}
