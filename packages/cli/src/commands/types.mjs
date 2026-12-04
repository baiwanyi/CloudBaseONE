/**
 * 契约导出：从各函数的 `function.config.ts` 派生端点清单与类型声明。
 * 复用约定：收集逻辑复用 `scripts/build/lib/function-contract.mjs`，与 `cbf check` 的漂移校验同源；
 * 输出不含时间戳，保证重复执行结果一致（可入 CI 比对）。
 * 关键约束：包络类型直接 re-export runtime 的定义，禁止另写一份（会漂移）；
 * 生成物用于消费方（前端 / CLI）引用，改配置后须重跑本命令。
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { emit, log, packageRoot } from '../lib/context.mjs'
import { CliError, EXIT } from '../lib/errors.mjs'

/**
 * 生成类型声明文本。
 * @param {readonly Record<string, unknown>[]} functions 函数契约
 * @param {string} declarationPath 声明文件绝对路径，用于计算 envelope 的相对引用
 * @returns {string}
 */
function renderDeclaration(functions, declarationPath) {
    const nameUnion = functions.map((item) => JSON.stringify(String(item.name))).join(' | ')
    const routes = functions.filter((item) => item.route !== null).map((item) => JSON.stringify(String(item.route)))
    const routeUnion = routes.length > 0 ? routes.join(' | ') : 'never'
    const envelopePath = path.relative(
        path.dirname(declarationPath),
        path.join(packageRoot, 'packages', 'runtime', 'src', 'shared', 'envelope'),
    ).split(path.sep).join('/')
    return `/**
 * 自动生成，勿手改：由 \`cbf types\` 从各函数的 function.config.ts 派生。
 * 重新生成：pnpm --dir cloudbase run types
 */

/** 已部署的函数名 */
export type FunctionName = ${nameUnion}

/** 对外 HTTP 挂载路径（event 形态不占用路径） */
export type HttpRoute = ${routeUnion}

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
export type { Envelope, EnvelopeError } from '${envelopePath.startsWith('.') ? envelopePath : `./${envelopePath}`}'
`
}

/** 端点契约导出 */
export const types = {
    summary: '生成端点契约（types/endpoints.json + endpoints.d.ts）',
    async run(ctx) {
        const contractUrl = pathToFileURL(
            path.join(packageRoot, 'scripts', 'build', 'lib', 'function-contract.mjs'),
        ).href
        const { collectFunctionContracts } = await import(contractUrl)
        const functions = collectFunctionContracts(packageRoot)
        if (functions.length === 0) {
            throw new CliError('cloudfunctions/ 下没有可导出的函数', EXIT.CONFIG, 'E_CONFIG')
        }
        const outDir = path.join(ctx.root, 'types')
        mkdirSync(outDir, { recursive: true })
        const jsonPath = path.join(outDir, 'endpoints.json')
        const declarationPath = path.join(outDir, 'endpoints.d.ts')
        const jsonTemp = `${jsonPath}.${process.pid}.tmp`
        const declarationTemp = `${declarationPath}.${process.pid}.tmp`
        writeFileSync(jsonTemp, `${JSON.stringify({ functions }, null, 4)}\n`, 'utf8')
        writeFileSync(declarationTemp, renderDeclaration(functions, declarationPath), 'utf8')
        renameSync(jsonTemp, jsonPath)
        renameSync(declarationTemp, declarationPath)
        log(ctx, `[types] 已生成 ${functions.length} 个函数契约：types/endpoints.json、types/endpoints.d.ts`)
        emit(ctx, { command: 'types', ok: true, exitCode: EXIT.OK, data: { count: functions.length } })
        return EXIT.OK
    },
}
