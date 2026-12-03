/**
 * 冒烟检查，两种模式：
 * - 缺省（本地）：进程内加载每个函数并调用一次探针事件，校验响应未 5xx、包络六字段齐全、安全响应头齐备；
 * - `--device`（线上）：对已部署环境跑完整设备链路，覆盖签名协议、网关透传、会话轮换与吊销。
 * 复用约定：本地模式加载复用 bundle.mjs、环境注入复用 env-inject、形态判定复用 function-config——
 * 与 dev / build 同一套口径；线上模式的流程实现落在 lib/device-flow.mjs。
 * 关键约束：本地模式只验证「服务可达且形状正确」（4xx 视为通过，5xx 与包络缺失才失败）；
 * 线上模式会创建一条临时设备并在末尾自行吊销，且只输出状态码与错误码，不打印任何令牌明文。
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFlag, readValue } from '../lib/args.mjs'
import { loadFunctionMain } from '../lib/bundle.mjs'
import { emit, functionsRoot, log, packageRoot } from '../lib/context.mjs'
import { runDeviceFlow } from '../lib/device-flow.mjs'
import { injectProjectEnv } from '../lib/env-inject.mjs'
import { CliError, EXIT } from '../lib/errors.mjs'
import { listFunctionNames } from '../lib/functions.mjs'

/** 必须存在的安全响应头（与运行时默认集合一致，比较时忽略大小写） */
const REQUIRED_HEADERS = [
    'x-content-type-options',
    'x-frame-options',
    'referrer-policy',
    'cache-control',
    'content-security-policy',
]

/** 六字段包络 */
const ENVELOPE_FIELDS = ['ok', 'requestId', 'action', 'data', 'error', 'meta']

/**
 * 构造探针事件：http 形态打到其挂载路径，event 形态走根路径。
 * @param {{ isWeb: boolean, routePath: string | null }} config 函数配置
 */
function buildProbeEvent(config) {
    return { httpMethod: 'GET', path: config.isWeb ? config.routePath : '/', headers: {} }
}

/**
 * 校验响应形状。
 * @param {unknown} response 函数返回的 HttpResponse
 * @returns {{ statusCode: number | null, problems: string[] }}
 */
function assessResponse(response) {
    if (response === null || typeof response !== 'object') {
        return { statusCode: null, problems: ['响应不是对象'] }
    }
    const problems = []
    const statusCode = typeof response.statusCode === 'number' ? response.statusCode : null
    if (statusCode === null) {
        problems.push('缺少 statusCode')
    } else if (statusCode >= 500) {
        problems.push(`状态码 ${String(statusCode)} 属于服务端错误`)
    }

    const headers = typeof response.headers === 'object' && response.headers !== null ? response.headers : {}
    const headerNames = Object.keys(headers).map((key) => key.toLowerCase())
    const missingHeaders = REQUIRED_HEADERS.filter((name) => !headerNames.includes(name))
    if (missingHeaders.length > 0) {
        problems.push(`缺少安全响应头：${missingHeaders.join('、')}`)
    }

    let payload = null
    try {
        payload = JSON.parse(response.body)
    } catch {
        problems.push('响应体不是合法 JSON')
    }
    if (payload !== null && typeof payload === 'object') {
        const missingFields = ENVELOPE_FIELDS.filter((field) => !(field in payload))
        if (missingFields.length > 0) {
            problems.push(`包络缺少字段：${missingFields.join('、')}`)
        }
    }
    return { statusCode, problems }
}

/**
 * 线上设备链路冒烟：签发配对码 → 配对 → 会话 → 列表 → 续期 → 宽限重试 → 吊销 → 失效校验。
 * @param {import('../lib/context.mjs').CliContext} ctx CLI 上下文
 * @param {Record<string, unknown>} flags 已解析的命令行参数
 */
async function runDeviceSmoke(ctx, flags) {
    const injectedKeys = await injectProjectEnv(ctx)
    const base = readValue(flags, 'base') ?? process.env['CLOUDBASE_GATEWAY_BASE'] ?? null
    if (base === null || base.trim() === '') {
        throw new CliError(
            '缺少网关基址：用 --base 指定，或在 .env 配置 CLOUDBASE_GATEWAY_BASE（形如 https://<envId>-<appid>.<region>.app.tcloudbase.com）',
            EXIT.USAGE,
            'E_USAGE',
        )
    }
    const apiKey = process.env['CLOUDBASE_APIKEY'] ?? ''
    if (apiKey.trim() === '') {
        throw new CliError('缺少 CLOUDBASE_APIKEY，无法签发配对码', EXIT.CONFIG, 'E_CONFIG')
    }
    const group = readValue(flags, 'group') ?? `e2e-${Date.now().toString(36)}`
    log(ctx, `[smoke] .env 已注入 ${String(injectedKeys)} 个键，开始设备链路探测（group=${group}）`)

    const result = await runDeviceFlow({ base, apiKey, group })
    for (const step of result.steps) {
        log(ctx, `  ${step.isOk ? '✔' : '✖'} ${step.name} — ${step.detail}`)
    }
    if (!result.isAllPassed) {
        const failed = result.steps.filter((step) => !step.isOk).length
        throw new CliError(`设备链路探测失败：${String(failed)} 步未通过`, EXIT.FAILURE, 'E_SMOKE', {
            steps: result.steps,
            failed,
        })
    }
    emit(ctx, { command: 'smoke', mode: 'device', ok: true, exitCode: EXIT.OK, data: { steps: result.steps } })
    log(ctx, `[smoke] 设备链路 ${String(result.steps.length)} 步全部通过`)
    return EXIT.OK
}

/** 冒烟：缺省本地进程内，`--device` 走线上设备链路 */
export const smoke = {
    summary: '冒烟：缺省进程内校验各函数形态，--device 跑线上设备链路端到端',
    async run(ctx, { flags }) {
        if (readFlag(flags, 'device')) {
            return runDeviceSmoke(ctx, flags)
        }
        const only = readValue(flags, 'only')
        const { loadFunctionConfig } = await import(
            pathToFileURL(path.join(packageRoot, 'scripts', 'build', 'lib', 'function-config.mjs')).href
        )
        const injectedKeys = await injectProjectEnv(ctx)
        const names = listFunctionNames(packageRoot, only)
        if (names.length === 0) {
            throw new CliError(
                only === null ? 'cloudfunctions/ 下没有可冒烟的函数' : `函数不存在：${only}`,
                EXIT.CONFIG,
                'E_CONFIG',
            )
        }
        log(ctx, `[smoke] .env 已注入 ${String(injectedKeys)} 个键，开始冒烟 ${String(names.length)} 个函数`)

        const outDir = path.join(ctx.root, '.cbf', 'smoke')
        const results = []
        for (const name of names) {
            const functionDir = path.join(functionsRoot, name)
            const config = loadFunctionConfig(functionDir, name)
            const module = await loadFunctionMain(ctx, { functionDir, name, outDir })
            if (typeof module.main !== 'function') {
                throw new CliError(`${name}/index.ts 未导出 main 函数`, EXIT.CONFIG, 'E_CONFIG')
            }
            const event = buildProbeEvent(config)
            const base = { name, kind: config.isWeb ? 'http' : 'event', probePath: event.path }
            try {
                const response = await module.main(event)
                const { statusCode, problems } = assessResponse(response)
                results.push({ ...base, statusCode, passed: problems.length === 0, problems })
            } catch (error) {
                results.push({
                    ...base,
                    statusCode: null,
                    passed: false,
                    problems: [`调用抛错：${error instanceof Error ? error.message : String(error)}`],
                })
            }
        }

        for (const item of results) {
            const mark = item.passed ? '✔' : '✖'
            log(
                ctx,
                `  ${mark} ${item.name.padEnd(10)} ${item.kind.padEnd(5)} GET ${item.probePath} → ${String(item.statusCode ?? '-')}`,
            )
            for (const problem of item.problems) {
                log(ctx, `      - ${problem}`)
            }
        }

        const failed = results.filter((item) => !item.passed).length
        if (failed > 0) {
            throw new CliError(
                `冒烟失败：${String(failed)} 个函数未通过`,
                EXIT.FAILURE,
                'E_SMOKE',
                { functions: results, failed },
            )
        }
        emit(ctx, {
            command: 'smoke',
            ok: true,
            exitCode: EXIT.OK,
            data: { functions: results, failed },
        })
        log(ctx, `[smoke] ${String(results.length)} 个函数全部通过`)
        return EXIT.OK
    },
}
