// Workers 运行时环境变量类型定义，后续接入 KV / D1 / R2 或第三方密钥时在此扩展
export interface WorkerEnv {
  /** 应用名称标识 */
  APP_NAME?: string;
  /** 运行环境（development / production） */
  APP_ENV?: string;
}
