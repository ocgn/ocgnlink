import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { WorkerEnv } from '../shared/config';
import type { ApiResponse, HealthPayload } from '../shared/types';
import { metaRouter } from './routes/meta';

// Cloudflare Workers API 主入口（预留给后续动态功能扩展）
const app = new Hono<{ Bindings: WorkerEnv }>();

// 1. 启用公开跨域访问，方便前端静态站按需调用扩展接口
app.use(
  '*',
  cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'OPTIONS'],
  }),
);

// 2. 基础健康检查接口
app.get('/api/health', (c) => {
  const payload: ApiResponse<HealthPayload> = {
    success: true,
    data: {
      status: 'ok',
      service: c.env?.APP_NAME || 'ocgnlink-api',
      timestamp: new Date().toISOString(),
    },
  };
  return c.json(payload);
});

// 3. 挂载业务扩展子路由（后续新增模块在此统一注册）
app.route('/api/meta', metaRouter);

// 4. 兜底 404 与全局异常处理
app.notFound((c) => c.json({ success: false, error: '接口不存在' }, 404));

app.onError((err, c) => {
  console.error('Worker 未捕获异常:', err);
  return c.json({ success: false, error: err.message || '服务内部错误' }, 500);
});

export default app;
