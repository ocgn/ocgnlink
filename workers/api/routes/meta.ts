import { Hono } from 'hono';
import type { WorkerEnv } from '../../shared/config';
import type { ApiResponse, MetaPayload } from '../../shared/types';

// 站点与 API 元信息路由，作为后续挂载动态接口的示例模板
export const metaRouter = new Hono<{ Bindings: WorkerEnv }>();

metaRouter.get('/', (c) => {
  const payload: ApiResponse<MetaPayload> = {
    success: true,
    data: {
      name: c.env?.APP_NAME || 'ocgnlink-api',
      description: '个人知识库扩展 API 骨架服务',
      env: c.env?.APP_ENV || 'development',
      modules: ['health', 'meta'],
    },
  };
  return c.json(payload);
});
