// Workers 通用接口响应结构定义
export interface ApiResponse<T> {
  /** 接口是否成功 */
  success: boolean;
  /** 业务返回数据 */
  data?: T;
  /** 失败时的错误提示 */
  error?: string;
}

export interface HealthPayload {
  /** 服务状态 */
  status: 'ok';
  /** 服务名称 */
  service: string;
  /** 服务端 ISO 时间戳 */
  timestamp: string;
}

export interface MetaPayload {
  /** 站点标识 */
  name: string;
  /** 服务定位说明 */
  description: string;
  /** 运行环境 */
  env: string;
  /** 已注册扩展模块列表 */
  modules: string[];
}
