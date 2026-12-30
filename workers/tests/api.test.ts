import { describe, expect, it } from 'vitest';
import app from '../api/index';

describe('Workers API 骨架路由', () => {
  it('GET /api/health 应返回服务健康状态', async () => {
    const res = await app.request('/api/health', undefined, {
      APP_NAME: 'ocgnlink-api',
      APP_ENV: 'test',
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: { status: string; service: string; timestamp: string };
    };
    expect(body.success).toBe(true);
    expect(body.data.status).toBe('ok');
    expect(body.data.service).toBe('ocgnlink-api');
    expect(body.data.timestamp).toBeTruthy();
  });

  it('GET /api/meta 应返回扩展模块元信息', async () => {
    const res = await app.request('/api/meta', undefined, {
      APP_NAME: 'ocgnlink-api',
      APP_ENV: 'production',
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: { name: string; env: string; modules: string[] };
    };
    expect(body.success).toBe(true);
    expect(body.data.name).toBe('ocgnlink-api');
    expect(body.data.env).toBe('production');
    expect(body.data.modules).toContain('health');
    expect(body.data.modules).toContain('meta');
  });

  it('访问未定义路由应返回统一 404 JSON', async () => {
    const res = await app.request('/api/not-exists');
    expect(res.status).toBe(404);
    const body = (await res.json()) as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toBe('接口不存在');
  });
});
