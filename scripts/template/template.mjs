/**
 * 云函数模板管理：注册表读写、结构校验与脚手架生成。
 * 复用约定：只依赖 Node 内置模块，与 build/verify/standards 同置 scripts/；
 * 模板本体放在 cloudbaseone-skill/templates/<模板 id>/，元数据登记在 cloudbaseone-skill/templates/registry.json，
 * 本脚本是二者之间唯一的读写入口，避免「注册表说有、磁盘上没有」的漂移。
 * 关键约束：scaffold 只在 cloudfunctions/ 下新建目录，不覆盖已存在的函数；
 * validate 必须能在 CI 中独立运行，任何不一致都以非零码退出。
 */
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const registryPath = path.join(projectRoot, 'cloudbaseone-skill', 'templates', 'registry.json')
const templatesRoot = path.join(projectRoot, 'cloudbaseone-skill', 'templates')
const functionsRoot = path.join(projectRoot, 'cloudfunctions')

/** 模板 id 规范：kebab-case，与目录名一致 */
const TEMPLATE_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u

/** 函数名规范：小写字母开头，允许字母数字与连字符 */
const FUNCTION_NAME_PATTERN = /^[a-z][a-z0-9-]*$/u

/** 模板元数据必填字段：缺一即视为注册不完整 */
const REQUIRED_FIELDS = [
    'id',
    'title',
    'description',
    'source',
    'entry',
    'files',
    'trigger',
    'params',
    'returns',
    'dependencies',
    'errorHandling',
    'logging',
    'example',
]

/** 读取注册表：解析失败直接抛错，由调用方决定退出码 */
function loadRegistry() {
    if (!existsSync(registryPath)) {
        throw new Error(`模板注册表不存在：${path.relative(projectRoot, registryPath)}`)
    }
    let parsed
    try {
        parsed = JSON.parse(readFileSync(registryPath, 'utf8'))
    } catch (error) {
        throw new Error(`模板注册表不是合法 JSON：${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    if (!Array.isArray(parsed.templates)) {
        throw new Error('模板注册表缺少 templates 数组')
    }
    return parsed
}

/** 按 id 取模板：找不到时报出可用 id，便于纠正拼写 */
function findTemplate(registry, id) {
    const found = registry.templates.find((template) => template.id === id)
    if (found === undefined) {
        const available = registry.templates.map((template) => template.id).join('、')
        throw new Error(`未找到模板 ${id}（可用：${available}）`)
    }
    return found
}

/**
 * 校验注册表与磁盘的一致性，返回问题列表（空数组表示通过）。
 * 覆盖：必填字段、id 规范与唯一、source 目录存在、files 声明齐全、入口文件存在、
 * trigger/params/returns 的结构完整性。
 */
export function validateTemplates() {
    const problems = []
    let registry
    try {
        registry = loadRegistry()
    } catch (error) {
        return [error instanceof Error ? error.message : String(error)]
    }

    const seen = new Set()
    for (const template of registry.templates) {
        const id = typeof template.id === 'string' ? template.id : '(缺少 id)'
        const missing = REQUIRED_FIELDS.filter((field) => template[field] === undefined)
        if (missing.length > 0) {
            problems.push(`${id}：缺少字段 ${missing.join('、')}`)
        }
        if (typeof template.id !== 'string' || !TEMPLATE_ID_PATTERN.test(template.id)) {
            problems.push(`${id}：id 须为 kebab-case（小写字母、数字与连字符）`)
        }
        if (seen.has(id)) {
            problems.push(`${id}：id 重复`)
        }
        seen.add(id)

        if (typeof template.source !== 'string') {
            continue
        }
        const sourceDir = path.join(projectRoot, template.source)
        if (!existsSync(sourceDir)) {
            problems.push(`${id}：source 目录不存在（${template.source}）`)
            continue
        }
        for (const file of Array.isArray(template.files) ? template.files : []) {
            if (!existsSync(path.join(sourceDir, file))) {
                problems.push(`${id}：source 缺少声明文件 ${file}`)
            }
        }
        if (typeof template.entry === 'string' && !existsSync(path.join(sourceDir, template.entry))) {
            problems.push(`${id}：entry 文件不存在（${template.entry}）`)
        }

        if (template.trigger === null || typeof template.trigger !== 'object') {
            problems.push(`${id}：trigger 必须是对象且含 type`)
        } else if (typeof template.trigger.type !== 'string') {
            problems.push(`${id}：trigger.type 缺失`)
        }
        if (!Array.isArray(template.params)) {
            problems.push(`${id}：params 必须是数组`)
        } else {
            for (const param of template.params) {
                if (typeof param.name !== 'string' || typeof param.description !== 'string') {
                    problems.push(`${id}：params 条目需含 name 与 description`)
                    break
                }
            }
        }
        if (template.returns === null || typeof template.returns !== 'object' || !Array.isArray(template.returns.fields)) {
            problems.push(`${id}：returns 必须含 fields 数组`)
        }
        if (template.dependencies === null || typeof template.dependencies !== 'object') {
            problems.push(`${id}：dependencies 必须是对象`)
        }
        if (template.errorHandling === null || typeof template.errorHandling !== 'object') {
            problems.push(`${id}：errorHandling 必须是对象`)
        }
        if (template.logging === null || typeof template.logging !== 'object') {
            problems.push(`${id}：logging 必须是对象`)
        }
        if (template.example === null || typeof template.example !== 'object') {
            problems.push(`${id}：example 必须是对象`)
        }
    }

    // 反向检查：磁盘上有模板目录但未登记，说明注册表漏项
    if (existsSync(templatesRoot)) {
        for (const entry of readdirSync(templatesRoot, { withFileTypes: true })) {
            if (!entry.isDirectory() || seen.has(entry.name)) {
                continue
            }
            problems.push(`${entry.name}：模板目录未在 registry.json 登记`)
        }
    }
    return problems
}

/** 按模板在 cloudfunctions/ 下生成新函数目录并改名 */
function scaffold(name, templateId) {
    if (!FUNCTION_NAME_PATTERN.test(name)) {
        throw new Error(`函数名 ${name} 不合规：须小写字母开头，仅含字母数字与连字符`)
    }
    const target = path.join(functionsRoot, name)
    if (existsSync(target)) {
        throw new Error(`目标目录已存在，拒绝覆盖：cloudfunctions/${name}`)
    }
    const registry = loadRegistry()
    const template = findTemplate(registry, templateId)
    const sourceDir = path.join(projectRoot, template.source)

    cpSync(sourceDir, target, {
        recursive: true,
        filter: (source) => {
            const base = path.basename(source)
            return base !== 'node_modules' && base !== '.git'
        },
    })

    const manifestPath = path.join(target, 'package.json')
    if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
        manifest.name = name
        manifest.main = 'index.ts'
        writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 4)}\n`, 'utf8')
    }

    // 模板与生成目标的目录深度不同（模板在 cloudbaseone-skill/templates/<id>，生成到 cloudfunctions/<name>），
    // 按实际层级差重写相对导入与 tsconfig 的 extends/rootDir——模板目录再挪动也不需改脚手架。
    // 必须先于所有重写计算：下方 function.config.ts / index.ts / tsconfig 都依赖这些前缀。
    const sourceDepth = path.relative(projectRoot, sourceDir).split(path.sep).length
    const targetDepth = path.relative(projectRoot, target).split(path.sep).length
    const sourcePrefix = `'${'../'.repeat(sourceDepth)}`
    const targetPrefix = `'${'../'.repeat(targetDepth)}`
    const sourceQuoteDepth = `"${'../'.repeat(sourceDepth)}`
    const targetQuoteDepth = `"${'../'.repeat(targetDepth)}`
    // rootDir 写成 `"../../.."`（无尾斜杠），与 extends 的前缀形式不同，需单独构造
    const sourceRootDir = `"${Array.from({ length: sourceDepth }, () => '..').join('/')}"`
    const targetRootDir = `"${Array.from({ length: targetDepth }, () => '..').join('/')}"`

    // 配置里的 name 必须与目录名一致，http 触发的 path 也随函数名调整；
    // 对 cli 类型模块的相对 import 需要按新目录深度重写
    const functionConfigPath = path.join(target, 'function.config.ts')
    if (existsSync(functionConfigPath)) {
        const rewritten = readFileSync(functionConfigPath, 'utf8')
            .split(sourcePrefix)
            .join(targetPrefix)
            .replace(/name: '[^']*'/u, `name: '${name}'`)
            .replace(/path: '\/[^']*'/u, `path: '/${name}'`)
        writeFileSync(functionConfigPath, rewritten, 'utf8')
    }

    const entryPath = path.join(target, template.entry)
    if (existsSync(entryPath)) {
        const rewritten = readFileSync(entryPath, 'utf8')
            .split(sourcePrefix)
            .join(targetPrefix)
            .replace(/const PATH_PREFIX = '[^']*'/u, `const PATH_PREFIX = '/${name}'`)
            .replace(/createConsoleRequestLogger\('[^']*'\)/u, `createConsoleRequestLogger('${name}')`)
        writeFileSync(entryPath, rewritten, 'utf8')
    }
    const templateTsconfig = path.join(target, 'tsconfig.json')
    if (existsSync(templateTsconfig)) {
        const rewritten = readFileSync(templateTsconfig, 'utf8')
            .replace(`${sourceQuoteDepth}tsconfig.json"`, `${targetQuoteDepth}tsconfig.json"`)
            .replace(sourceRootDir, targetRootDir)
        writeFileSync(templateTsconfig, rewritten, 'utf8')
    }
    return { target: path.relative(projectRoot, target), templateId: template.id }
}

/** 注册新模板：校验来源目录与 id 后写入注册表 */
function addTemplate(id, fromDirectory) {
    if (!TEMPLATE_ID_PATTERN.test(id)) {
        throw new Error(`模板 id ${id} 不合规：须为 kebab-case`)
    }
    const registry = loadRegistry()
    if (registry.templates.some((template) => template.id === id)) {
        throw new Error(`模板 ${id} 已注册，更新请直接编辑 cloudbaseone-skill/templates/registry.json`)
    }
    const sourceDirectory = fromDirectory === undefined ? path.join(templatesRoot, id) : path.resolve(projectRoot, fromDirectory)
    if (!existsSync(sourceDirectory)) {
        throw new Error(`模板来源目录不存在：${path.relative(projectRoot, sourceDirectory)}`)
    }
    if (!existsSync(path.join(sourceDirectory, 'index.ts'))) {
        throw new Error('模板来源目录缺少 index.ts')
    }
    const relativeSource = path.relative(projectRoot, sourceDirectory).split(path.sep).join('/')
    registry.templates.push({
        id,
        title: id,
        description: '待补充：说明该模板的适用场景',
        source: relativeSource,
        entry: 'index.ts',
        files: readdirSync(sourceDirectory).filter((file) => file !== 'node_modules'),
        trigger: { type: 'event', invoke: [], detect: '待补充' },
        params: [],
        returns: { shape: '待补充', fields: ['ok', 'requestId', 'action', 'data', 'error', 'meta'], statusCodes: [200, 500] },
        dependencies: { runtime: [], sourceModules: [], envVariables: [] },
        errorHandling: { normalizer: 'createEnvelopeNormalizer' },
        logging: { impl: "createConsoleRequestLogger('<scope>')" },
        example: {},
    })
    writeFileSync(registryPath, `${JSON.stringify(registry, null, 4)}\n`, 'utf8')
    return relativeSource
}

/** 取消注册：默认只改注册表，--delete-files 才删除模板目录 */
function removeTemplate(id, deleteFiles) {
    const registry = loadRegistry()
    const template = findTemplate(registry, id)
    registry.templates = registry.templates.filter((item) => item.id !== id)
    writeFileSync(registryPath, `${JSON.stringify(registry, null, 4)}\n`, 'utf8')
    if (deleteFiles && typeof template.source === 'string') {
        const sourceDir = path.join(projectRoot, template.source)
        if (existsSync(sourceDir)) {
            rmSync(sourceDir, { recursive: true, force: true })
            return { deleted: true }
        }
    }
    return { deleted: false }
}

/** 输出模板摘要表 */
function printList(registry) {
    console.log('模板 id'.padEnd(18) + '触发方式'.padEnd(12) + '来源目录')
    for (const template of registry.templates) {
        const trigger = template.trigger === undefined ? '-' : String(template.trigger.type)
        console.log(String(template.id).padEnd(18) + trigger.padEnd(12) + String(template.source))
    }
}

/** CLI 入口：参数不足时打印用法并返回非零 */
function main(argv) {
    const [command, ...rest] = argv
    const json = rest.includes('--json')
    const positional = rest.filter((item) => !item.startsWith('--'))

    if (command === 'list') {
        const registry = loadRegistry()
        if (json) {
            console.log(JSON.stringify(registry.templates.map((template) => ({ id: template.id, title: template.title, trigger: template.trigger?.type, source: template.source })), null, 4))
        } else {
            printList(registry)
        }
        return 0
    }

    if (command === 'show') {
        const registry = loadRegistry()
        const template = findTemplate(registry, positional[0] ?? '')
        console.log(JSON.stringify(template, null, 4))
        return 0
    }

    if (command === 'validate') {
        const problems = validateTemplates()
        if (problems.length === 0) {
            console.log(`✔ 模板注册表校验通过（${loadRegistry().templates.length} 个模板）`)
            return 0
        }
        console.log('✖ 模板注册表校验失败')
        for (const problem of problems) {
            console.log(`   - ${problem}`)
        }
        return 1
    }

    if (command === 'scaffold') {
        const name = positional[0]
        if (name === undefined) {
            throw new Error('用法：template.mjs scaffold <函数名> [--template <模板 id>]')
        }
        const templateFlagIndex = rest.indexOf('--template')
        const templateId = templateFlagIndex >= 0 ? rest[templateFlagIndex + 1] : 'event-function'
        const result = scaffold(name, templateId)
        console.log(`✔ 已按模板 ${result.templateId} 生成 ${result.target}`)
        console.log('后续步骤：')
        console.log('  1. 改 function.config.ts 的 envKeys 与 triggers（声明 http 触发即成为 Web 函数）')
        console.log('  2. 改 index.ts 的路由与数据形状，业务代码放 lib/')
        console.log('  3. 改写本目录 README.md 的接口、配置与限制说明')
        console.log('  4. pnpm --dir cloudbase run check && pnpm --dir cloudbase run typecheck（无需改框架脚本）')
        return 0
    }

    if (command === 'add') {
        const id = positional[0]
        if (id === undefined) {
            throw new Error('用法：template.mjs add <模板 id> [--from <目录>]')
        }
        const fromIndex = rest.indexOf('--from')
        const from = fromIndex >= 0 ? rest[fromIndex + 1] : undefined
        const source = addTemplate(id, from)
        console.log(`✔ 已注册模板 ${id}（来源 ${source}）`)
        console.log('提示：注册表只写入骨架字段，请补齐 title/description/trigger/params/returns/example')
        return 0
    }

    if (command === 'remove') {
        const id = positional[0]
        if (id === undefined) {
            throw new Error('用法：template.mjs remove <模板 id> [--delete-files]')
        }
        const result = removeTemplate(id, rest.includes('--delete-files'))
        console.log(`✔ 已取消注册 ${id}${result.deleted ? '，模板目录已删除' : '（模板目录保留）'}`)
        return 0
    }

    console.log('用法：template.mjs <list|show|validate|scaffold|add|remove> [参数] [--json]')
    console.log('  list                         列出已注册模板')
    console.log('  show <id>                    输出模板完整元数据')
    console.log('  validate                     校验注册表与磁盘一致性（CI 使用）')
    console.log('  scaffold <函数名> [--template <id>]  生成新函数目录')
    console.log('  add <id> [--from <目录>]     注册新模板')
    console.log('  remove <id> [--delete-files] 取消注册')
    return 1
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
    try {
        process.exitCode = main(process.argv.slice(2))
    } catch (error) {
        console.error(`✖ ${error instanceof Error ? error.message : String(error)}`)
        process.exitCode = 1
    }
}
