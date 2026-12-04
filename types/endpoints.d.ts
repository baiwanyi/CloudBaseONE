/**
 * 自动生成，勿手改：由 `cbf types` 从各函数的 function.config.ts 派生。
 * 重新生成：pnpm --dir cloudbase run types
 */

/** 已部署的函数名 */
export type FunctionName = "cloudbase" | "health" | "wechat"

/** 对外 HTTP 挂载路径（event 形态不占用路径） */
export type HttpRoute = "/cloudbase" | "/health" | "/wechat"

/** 单个函数的对外契约 */
export interface FunctionDescriptor {
    readonly name: FunctionName
    readonly kind: 'http' | 'event'
    readonly route: HttpRoute | null
    readonly timeout: number
    readonly memorySize: number
    readonly runtime: string
    readonly envKeys: readonly string[]
    readonly optionalEnvKeys: readonly string[]
}

/** 全部函数契约（与 endpoints.json 同源） */
export declare const FUNCTIONS: readonly FunctionDescriptor[]

/** 六字段响应包络：直接复用运行时定义，避免两份契约漂移 */
export type { Envelope, EnvelopeError } from '../packages/runtime/src/shared/envelope'
