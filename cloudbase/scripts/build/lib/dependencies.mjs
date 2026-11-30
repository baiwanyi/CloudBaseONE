/**
 * 构建期依赖闭包与体积统计：把 esbuild external 的外部包按真实依赖树复制进部署目录。
 * 复用约定：所有函数共用同一套解析规则，包根以 name 命中为准，避免把上层目录误判为包根。
 * 关键约束：同名依赖解析到不同真实路径时直接失败，不做有损扁平化；只剔除运行时不会加载的
 * 测试/示例目录与文档类文件，不删除任何代码（SDK 存在动态 require，删包只在线上暴露）。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

/** 打包时不复制的目录：测试、示例、文档站与仓库元数据，运行时不会 require */
const SKIPPED_DIRECTORIES = new Set(['test', 'tests', '__tests__', 'examples', 'docs', '.github'])

/** 打包时不复制的文件类型：类型声明、说明文档、sourcemap 与纯文本，运行时不会加载 */
const SKIPPED_EXTENSIONS = ['.map', '.d.ts', '.md', '.markdown', '.txt']

/** 从入口文件向上定位包根：以 name 命中为准，避免把上层目录误判为包根 */
export function resolvePackageRoot(requireFrom, name) {
    const entry = requireFrom.resolve(name)
    let current = path.dirname(entry)
    for (;;) {
        const candidate = path.join(current, 'package.json')
        if (existsSync(candidate)) {
            const manifest = JSON.parse(readFileSync(candidate, 'utf8'))
            if (manifest['name'] === name) {
                return { root: current, manifest }
            }
        }
        const parent = path.dirname(current)
        if (parent === current) {
            throw new Error(`无法定位依赖 ${name} 的包根目录`)
        }
        current = parent
    }
}

/**
 * 收集依赖闭包：每个依赖都以「依赖方自身位置」为基点解析，从而拿到它实际使用的版本。
 * 类型包（@types/*）与内置模块不进包，也不记为解析失败；解析失败的依赖由隔离加载探针兜底。
 * @param {string[]} seedNames 入口实际 require 到的外部包
 * @param {NodeRequire} rootRequire 项目根 package.json 的 require
 * @returns {{ resolved: Map<string, { root: string, version: string }>, skipped: string[] }}
 */
export function collectDependencyClosure(seedNames, rootRequire) {
    const resolved = new Map()
    const skipped = []
    const pending = seedNames.map((name) => ({ name, requester: rootRequire }))
    while (pending.length > 0) {
        const { name, requester } = pending.shift()
        const known = resolved.get(name)
        let found
        try {
            found = resolvePackageRoot(requester, name)
        } catch {
            if (known === undefined) {
                skipped.push(name)
            }
            continue
        }
        if (known !== undefined) {
            if (known.root !== found.root) {
                throw new Error(`依赖 ${name} 解析到两个真实路径（${known.root} / ${found.root}），扁平打包会错位`)
            }
            continue
        }
        resolved.set(name, { root: found.root, version: found.manifest['version'] ?? '0.0.0' })
        const childRequire = createRequire(path.join(found.root, 'package.json'))
        const dependencies = found.manifest['dependencies'] ?? {}
        const optionalDependencies = found.manifest['optionalDependencies'] ?? {}
        for (const dependency of Object.keys({ ...dependencies, ...optionalDependencies })) {
            if (dependency.startsWith('@types/') || isBuiltin(dependency)) {
                continue
            }
            pending.push({ name: dependency, requester: childRequire })
        }
    }
    return { resolved, skipped }
}

/**
 * 把依赖树复制到目标 node_modules：dereference 符号链接，排除嵌套 node_modules 与文档类文件。
 * @returns {{ bytes: number, count: number }}
 */
export function materializeDependencies(resolved, targetDirectory) {
    mkdirSync(targetDirectory, { recursive: true })
    let bytes = 0
    for (const [name, { root }] of resolved) {
        const destination = path.join(targetDirectory, name)
        mkdirSync(path.dirname(destination), { recursive: true })
        cpSync(root, destination, {
            recursive: true,
            dereference: true,
            filter: (source) => {
                const base = path.basename(source)
                if (base === 'node_modules' || base === '.bin') {
                    return false
                }
                if (SKIPPED_DIRECTORIES.has(base)) {
                    return false
                }
                return !SKIPPED_EXTENSIONS.some((suffix) => source.endsWith(suffix))
            },
        })
        bytes += measureDirectory(destination)
    }
    return { bytes, count: resolved.size }
}

/** 递归统计目录字节数 */
export function measureDirectory(directory) {
    let total = 0
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const fullPath = path.join(directory, entry.name)
        if (entry.isDirectory()) {
            total += measureDirectory(fullPath)
        } else if (entry.isFile()) {
            total += statSync(fullPath).size
        }
    }
    return total
}

/**
 * 计算产物的 gzip 体积：只做体积报告、不落盘。
 * 云函数只能执行 .js，平台上传自带压缩，额外生成 .gz 既不会被加载也没有传输收益。
 */
export function measureGzip(filePath) {
    const raw = readFileSync(filePath)
    return { rawBytes: raw.length, gzBytes: gzipSync(raw, { level: 9 }).length }
}
