/**
 * AI 预检命令：ai check，经 TCB 管理 API 检查环境模型分组与目标模型是否启用。
 * 复用约定：凭据与环境配置来自项目根 .env（与 build/env 同源解析），预检逻辑复用 packages/ai；
 * TS 模块经 lib/bundle 打包加载，不在 CLI 内重复实现管理 API 签名。
 * 关键约束：只读预检，不自动启用模型；缺少 CLOUDBASE_ENV_ID 或管理面凭据时以配置错误退出；
 * 模型不可用以门禁失败（退出码 4）结束并携带结构化结果；不输出任何密钥取值。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readValue } from '../lib/args.mjs'
import { loadTsModule } from '../lib/bundle.mjs'
import { emit, log, packageRoot } from '../lib/context.mjs'
import { CliError, EXIT } from '../lib/errors.mjs'

/** 可用性结论的中文说明 */
const REASON_LABELS = {
    available: '已启用',
    'group-not-enabled': '模型分组未启用',
    'model-not-enabled': '模型未在环境中启用',
    'model-not-managed': '该模型不在平台托管清单中',
}

/** 读取 .env 取值：文件缺失按配置错误处理 */
async function readEnvValues(root) {
    const envPath = path.join(root, '.env')
    if (!existsSync(envPath)) {
        throw new CliError('.env 不存在：请从 .env.example 复制或先执行 cbf build', EXIT.CONFIG, 'E_CONFIG')
    }
    const { loadEnvFile } = await import(
        pathToFileURL(path.join(packageRoot, 'scripts', 'build', 'lib', 'env-config.mjs')).href
    )
    return loadEnvFile(envPath)
}

/** 读取必填环境配置：为空时以配置错误退出 */
function requireEnv(values, key) {
    const raw = values[key]
    if (typeof raw !== 'string' || raw.trim().length === 0) {
        throw new CliError(`缺少环境配置：${key}（AI 预检需要环境 ID 与管理面凭据）`, EXIT.CONFIG, 'E_CONFIG')
    }
    return raw.trim()
}

/** 读取可选环境配置：为空返回 null */
function optionalEnv(values, key) {
    const raw = values[key]
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null
}

/** AI 模型可用性预检 */
export const aiCommand = {
    summary: 'AI 模型可用性预检（DescribeAIModels / DescribeManagedAIModelList）',
    async run(ctx, { positionals, flags }) {
        const action = positionals[0]
        if (action !== 'check') {
            throw new CliError(`不支持的 ai 子命令：${action ?? '（空）'}（当前仅支持 check）`, EXIT.USAGE, 'E_USAGE')
        }
        const values = await readEnvValues(ctx.root)
        const config = {
            envId: requireEnv(values, 'CLOUDBASE_ENV_ID'),
            region: optionalEnv(values, 'CLOUDBASE_REGION'),
            secretId: requireEnv(values, 'CLOUDBASE_SECRET_ID'),
            secretKey: requireEnv(values, 'CLOUDBASE_SECRET_KEY'),
            secretToken: optionalEnv(values, 'CLOUDBASE_SECRET_TOKEN'),
        }
        const provider = readValue(flags, 'provider')
        const model = readValue(flags, 'model')
        const module = await loadTsModule(ctx, {
            entry: path.join(packageRoot, 'packages', 'ai', 'src', 'preflight.ts'),
            outfile: path.join(ctx.root, '.cbf', 'ai', 'preflight.cjs'),
        })
        const check = module['checkAiModelAvailability']
        if (typeof check !== 'function') {
            throw new CliError('AI 预检模块缺少 checkAiModelAvailability', EXIT.FAILURE, 'E_INTERNAL')
        }
        let result
        try {
            result = await check({
                config,
                ...(provider === null ? {} : { provider }),
                ...(model === null ? {} : { model }),
            })
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            throw new CliError(`AI 预检失败：${detail}`, EXIT.NETWORK, 'E_NETWORK')
        }
        log(ctx, `AI 模型可用性：${result.provider} / ${result.model}`)
        log(ctx, `是否可用：${result.isAvailable ? '是' : '否'}（${REASON_LABELS[result.reason] ?? result.reason}）`)
        log(ctx, `已启用模型：${result.enabledModels.length > 0 ? result.enabledModels.join('、') : '无'}`)
        log(ctx, `平台托管：${result.isManaged ? '是' : '否'}`)
        if (!result.isAvailable) {
            throw new CliError(
                `AI 模型不可用：${result.provider} / ${result.model}（${REASON_LABELS[result.reason] ?? result.reason}）`,
                EXIT.CHECK,
                'E_AI_UNAVAILABLE',
                result,
            )
        }
        emit(ctx, { command: 'ai check', ok: true, exitCode: EXIT.OK, data: result })
        return EXIT.OK
    },
}
