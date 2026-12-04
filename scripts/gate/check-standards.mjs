/**
 * 云函数规范自检：把 README.md「云函数规范」里的约定固化为可执行检查。
 * 复用约定：只依赖 Node 内置模块，与 build/verify 同置 scripts/；可作为 CLI 单独运行，
 * 也可在 CI 中先于 build 执行，失败即阻断流水线。
 * 关键约束：云函数源码与契约来源按包根检查，消费方只保留契约产物与门禁入口；
 * 检查偏「结构可判定」而非语义分析——配置收口只允许 lib/config.ts，
 * 包络构造禁止 ok 与 requestId 同行手写；新增豁免须在 README 写明理由，不得静默跳过。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { collectFunctionContracts } from '../build/lib/function-contract.mjs'
import { loadFunctionConfig } from '../build/lib/function-config.mjs'
import { validateTemplates } from '../template/template.mjs'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const projectRoot = typeof process.env['CBF_ROOT'] === 'string' && process.env['CBF_ROOT'].length > 0
    ? path.resolve(process.env['CBF_ROOT'])
    : process.cwd()
const functionsRoot = path.join(packageRoot, 'cloudfunctions')
const sharedRoot = path.join(packageRoot, 'packages', 'runtime', 'src', 'shared')
const templatesRoot = path.join(packageRoot, 'cloudbaseone-skill', 'templates')

/**
 * 函数目录必需文件：配置写部署参数与环境变量，README 写清接口与限制，
 * 两者缺失都会让「新增函数只需改 cloudfunctions/」的约定失效。
 */
const REQUIRED_FILES = ['index.ts', 'function.config.ts', 'package.json', 'tsconfig.json', 'README.md']

/** 允许读取 process.env 的唯一文件（相对函数目录） */
const ENV_READER = path.join('lib', 'config.ts')

/** 递归收集指定后缀的文件（默认 .ts；CLI 主体是 .mjs，需显式传后缀） */
function listSourceFiles(directory, collected = [], extensions = ['.ts']) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const fullPath = path.join(directory, entry.name)
        if (entry.isDirectory()) {
            listSourceFiles(fullPath, collected, extensions)
        } else if (entry.isFile() && extensions.some((extension) => entry.name.endsWith(extension))) {
            collected.push(fullPath)
        }
    }
    return collected
}

/** 判断是否为注释行：单行注释与块注释续行都跳过，避免把说明文字当成违规 */
function isCommentLine(line) {
    const trimmed = line.trim()
    return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')
}

/** 收集一次违规：文件、行号与原因 */
function collectViolations(files, predicate) {
    const violations = []
    for (const file of files) {
        const lines = readFileSync(file, 'utf8').split(/\r?\n/u)
        lines.forEach((line, index) => {
            if (isCommentLine(line)) {
                return
            }
            const reason = predicate(line)
            if (reason !== null) {
                violations.push({ file, line: index + 1, reason })
            }
        })
    }
    return violations
}

/** 规则 1：函数目录结构完整（五件套），且 function.config.ts 通过构建期同源校验 */
function checkStructure() {
    const problems = []
    const directories = readdirSync(functionsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    for (const name of directories) {
        const directory = path.join(functionsRoot, name)
        const isTemplate = name.startsWith('_')
        if (!isTemplate && !existsSync(path.join(directory, 'index.ts'))) {
            problems.push(`${name}：缺少 index.ts（不参与构建的目录请以下划线或点开头）`)
            continue
        }
        const missing = REQUIRED_FILES.filter((file) => !existsSync(path.join(directory, file)))
        if (missing.length > 0) {
            problems.push(`${name}：缺少 ${missing.join('、')}`)
            continue
        }
        if (isTemplate) {
            continue
        }
        // 与构建期共用同一套校验，避免「门禁通过但构建失败」
        try {
            loadFunctionConfig(directory, name)
        } catch (error) {
            const detail = error instanceof Error ? error.message.split('\n')[0] : String(error)
            problems.push(`${name}：function.config.ts 校验失败 —— ${detail}`)
        }
    }
    return problems
}

/** 规则 2：process.env 只能在 lib/config.ts 读取 */
function checkEnvReader() {
    const problems = []
    for (const name of readdirSync(functionsRoot, { withFileTypes: true }).map((entry) => entry.name)) {
        const directory = path.join(functionsRoot, name)
        if (!statSync(directory).isDirectory()) {
            continue
        }
        for (const file of listSourceFiles(directory)) {
            if (path.relative(directory, file) === ENV_READER) {
                continue
            }
            const hits = collectViolations([file], (line) => (line.includes('process.env') ? '直接读取 process.env' : null))
            for (const hit of hits) {
                problems.push(`${path.relative(projectRoot, hit.file)}:${hit.line} ${hit.reason}（应经 lib/config.ts 收口）`)
            }
        }
    }
    return problems
}

/** 规则 3：入口不得手写六字段包络（ok 与 requestId 同行出现即判定） */
function checkEnvelopeUsage() {
    const problems = []
    for (const name of readdirSync(functionsRoot, { withFileTypes: true }).map((entry) => entry.name)) {
        const directory = path.join(functionsRoot, name)
        if (!statSync(directory).isDirectory()) {
            continue
        }
        const hits = collectViolations(listSourceFiles(directory), (line) => {
            const writesEnvelope = /ok:\s*(true|false)/u.test(line) && line.includes('requestId')
            return writesEnvelope ? '手写响应包络' : null
        })
        for (const hit of hits) {
            problems.push(`${path.relative(projectRoot, hit.file)}:${hit.line} ${hit.reason}（应使用 shared/envelope 的构造器）`)
        }
    }
    return problems
}

/** 规则 4：共享层不得反向依赖传输层或业务函数 */
function checkSharedBoundary() {
    if (!existsSync(sharedRoot)) {
        return ['shared/ 目录不存在']
    }
    const problems = []
    // 共享层与 middleware、cloudfunctions 的新位置不再同级，按任意层数相对路径拦截反向依赖
    const forbidden = [/from\s+'(?:\.\.\/)+middleware/u, /from\s+'(?:\.\.\/)+cloudfunctions/u]
    for (const file of listSourceFiles(sharedRoot)) {
        const content = readFileSync(file, 'utf8')
        for (const pattern of forbidden) {
            if (pattern.test(content)) {
                problems.push(`${path.relative(projectRoot, file)}：共享层不得引用 ${pattern.source}`)
            }
        }
    }
    return problems
}

/**
 * 规则 4b：运行时包不得含业务符号。
 * 业务集合前缀（wx_ / cb_wechat_）、业务配置键（CLOUDBASE_）与业务动作前缀（cloudbase.）
 * 都属于业务包，出现即说明业务语义又下沉回框架层，换项目后会成为死代码。
 */
function checkRuntimePurity() {
    const runtimeRoot = path.join(packageRoot, 'packages', 'runtime', 'src')
    if (!existsSync(runtimeRoot)) {
        return ['packages/runtime/src/ 目录不存在']
    }
    const forbidden = [/wx_/u, /cb_wechat_/u, /CLOUDBASE_/u, /cloudbase\./u]
    const problems = []
    for (const file of listSourceFiles(runtimeRoot)) {
        const content = readFileSync(file, 'utf8')
        for (const pattern of forbidden) {
            if (pattern.test(content)) {
                problems.push(`${path.relative(projectRoot, file)}：运行时包不得出现业务符号 ${pattern.source}`)
            }
        }
    }
    return problems
}

/**
 * 规则 4c：契约文件与 function.config.ts 一致。
 * `types/endpoints.json` 是消费方（前端 / CLI）的唯一契约来源，改了配置不重跑 `cbf types`
 * 会让前端拿到过期端点，因此在此强制文本级比对（生成器保证格式稳定）。
 */
function checkContractDrift() {
    const contractPath = path.join(projectRoot, 'types', 'endpoints.json')
    if (!existsSync(contractPath)) {
        return ['types/endpoints.json 不存在：请运行 cbf types 生成']
    }
    const expected = `${JSON.stringify({ functions: collectFunctionContracts(packageRoot) }, null, 4)}\n`
    // 比对前归一换行：Windows 检出会把契约文件转成 CRLF，与生成器的 LF 不一致会误报漂移
    const actual = readFileSync(contractPath, 'utf8').replace(/\r\n/gu, '\n')
    return expected === actual ? [] : ['types/endpoints.json 与 function.config.ts 不一致：请重新运行 cbf types']
}

/** 规则 5：模板必须走共享层（防止模板把旧写法复制到新函数） */
function checkTemplateUsage() {
    if (!existsSync(templatesRoot)) {
        return ['templates/ 目录不存在']
    }
    const entries = readdirSync(templatesRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    if (entries.length === 0) {
        return ['templates/ 下没有任何模板目录']
    }
    const problems = []
    for (const entry of entries) {
        const templateIndex = path.join(templatesRoot, entry.name, 'index.ts')
        if (!existsSync(templateIndex)) {
            problems.push(`templates/${entry.name}：缺少 index.ts`)
            continue
        }
        const content = readFileSync(templateIndex, 'utf8')
        for (const required of ['shared/envelope', 'shared/error-normalizer', 'shared/request-log', 'createHttpFunction']) {
            if (!content.includes(required)) {
                problems.push(`templates/${entry.name}/index.ts 未使用 ${required}`)
            }
        }
    }
    return problems
}

/** 规则 6：函数目录命名（小写、可含连字符；模板以下划线开头） */
function checkNaming() {
    const problems = []
    for (const entry of readdirSync(functionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
            continue
        }
        if (!/^[a-z][a-z0-9-]*$/u.test(entry.name) && !entry.name.startsWith('_')) {
            problems.push(`${entry.name}：目录名应为小写字母/数字/连字符，或以下划线开头表示不部署`)
        }
    }
    return problems
}

/**
 * 规则 7：函数之间不得相互引用。
 * 按 import 说明符解析真实路径后判断是否落在其它函数目录内，避免误判 shared/middleware；
 * 共享能力应上收到 shared/，无法共享的字段（如业务动作数量）从响应里移除。
 */
function checkFunctionIsolation() {
    const problems = []
    const functionNames = readdirSync(functionsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
    for (const name of functionNames) {
        const directory = path.join(functionsRoot, name)
        for (const file of listSourceFiles(directory)) {
            const content = readFileSync(file, 'utf8')
            const importPattern = /from\s+'([^']+)'/gu
            let matched = importPattern.exec(content)
            while (matched !== null) {
                const specifier = matched[1]
                if (specifier.startsWith('.')) {
                    const resolved = path.resolve(path.dirname(file), specifier)
                    const relativeToFunctions = path.relative(functionsRoot, resolved)
                    const targetFunction = relativeToFunctions.split(path.sep)[0] ?? ''
                    if (
                        !relativeToFunctions.startsWith('..')
                        && targetFunction !== name
                        && functionNames.includes(targetFunction)
                    ) {
                        problems.push(`${path.relative(projectRoot, file)}：引用了其它云函数 ${targetFunction}（应上收到 shared/）`)
                    }
                }
                matched = importPattern.exec(content)
            }
        }
    }
    return problems
}

/**
 * 规则 8：package.json 清单有效。
 * 必须可解析、非模板目录的 name 与目录名一致、main 若声明则指向真实存在的文件——
 * 早期「单文件产物」布局曾残留 `../../dist/<fn>.js` 这类死链，纯结构检查抓不到，只能靠规则兜住。
 * 模板目录跳过 name 校验（模板改名是预期行为），但仍校验 main。
 */
function checkManifest() {
    const problems = []
    for (const entry of readdirSync(functionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
            continue
        }
        const name = entry.name
        const directory = path.join(functionsRoot, name)
        const manifestPath = path.join(directory, 'package.json')
        if (!existsSync(manifestPath)) {
            continue
        }
        let manifest
        try {
            manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
        } catch (error) {
            problems.push(`${name}/package.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
            continue
        }
        if (!name.startsWith('_') && manifest.name !== name) {
            problems.push(`${name}/package.json 的 name 为 ${JSON.stringify(manifest.name)}，应与目录名一致`)
        }
        if (typeof manifest.main === 'string' && !existsSync(path.resolve(directory, manifest.main))) {
            problems.push(`${name}/package.json 的 main 指向不存在的文件：${manifest.main}`)
        }
    }
    return problems
}

/**
 * 规则 9：关键脚本必须经 CLI。
 * build / deploy / verify:bundle / check:standards 若绕过 cbf 直连脚本，
 * 会丢掉统一退出码、`--json` 契约与失败时的脱敏输出，CI 判定与本地行为随之分叉。
 */
function checkScriptEntry() {
    const manifestPath = path.join(projectRoot, 'package.json')
    if (!existsSync(manifestPath)) {
        return ['package.json 不存在']
    }
    let scripts
    try {
        scripts = JSON.parse(readFileSync(manifestPath, 'utf8')).scripts ?? {}
    } catch (error) {
        return [`package.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`]
    }
    const problems = []
    for (const name of ['build', 'deploy', 'verify:bundle', 'check:standards']) {
        const command = scripts[name]
        if (typeof command !== 'string') {
            problems.push(`package.json 缺少脚本 ${name}`)
            continue
        }
        if (!command.includes('packages/cli/src/index.mjs')) {
            problems.push(`脚本 ${name} 未经 cbf 执行：${command}`)
        }
    }
    return problems
}

/**
 * 规则 10：CLI 不得依赖业务代码。
 * `packages/cli` 一旦 import `cloudfunctions/**`，工具链就与具体业务绑死，换项目复用时必然失败；
 * 它只应依赖 `scripts/` 的通用工具与 `packages/runtime` 的类型。
 */
function checkCliBoundary() {
    const cliRoot = path.join(packageRoot, 'packages', 'cli', 'src')
    if (!existsSync(cliRoot)) {
        return ['packages/cli/src/ 目录不存在']
    }
    const problems = []
    for (const file of listSourceFiles(cliRoot, [], ['.mjs', '.ts'])) {
        const content = readFileSync(file, 'utf8')
        if (/from\s+'[^']*cloudfunctions\//u.test(content) || /import\(\s*'[^']*cloudfunctions\//u.test(content)) {
            problems.push(`${path.relative(projectRoot, file)}：CLI 不得引用 cloudfunctions（工具链须与业务解耦）`)
        }
    }
    return problems
}

/** 执行全部规则并输出结果 */
const RULES = [
    ['目录结构', checkStructure],
    ['配置收口', checkEnvReader],
    ['包络构造', checkEnvelopeUsage],
    ['共享层边界', checkSharedBoundary],
    ['运行时纯净', checkRuntimePurity],
    ['契约一致', checkContractDrift],
    ['模板规范', checkTemplateUsage],
    ['目录命名', checkNaming],
    ['函数间隔离', checkFunctionIsolation],
    ['清单有效性', checkManifest],
    ['脚本入口', checkScriptEntry],
    ['CLI 边界', checkCliBoundary],
    ['模板注册表', validateTemplates],
]

/**
 * 执行全部规则并输出结果。
 * @param {{ log?: (line: string) => void }} options log 由调用方注入，JSON 模式下用于静默
 * @returns {{ passed: boolean, failed: number, rules: Array<{ label: string, problems: string[] }> }}
 */
export function runStandards({ log = console.log } = {}) {
    const rules = []
    let failed = 0
    for (const [label, check] of RULES) {
        const problems = check()
        rules.push({ label, problems })
        if (problems.length === 0) {
            log(`✔ ${label}`)
            continue
        }
        failed += problems.length
        log(`✖ ${label}`)
        for (const problem of problems) {
            log(`   - ${problem}`)
        }
    }
    log(`\n[standards] ${RULES.length} 项规则，问题 ${failed} 处`)
    return { passed: failed === 0, failed, rules }
}

/** 作为脚本直接执行时输出结果并设置退出码 */
const isMainModule = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url
if (isMainModule) {
    process.exitCode = runStandards().passed ? 0 : 1
}
