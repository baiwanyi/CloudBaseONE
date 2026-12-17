/**
 * 函数配置与根配置触发器生成单元测试：timer 触发器的 name/schedule 校验、
 * http 与 timer 混用拦截，以及根 cloudbaserc 的定时触发器声明输出。
 * 复用约定：通过临时目录写入最小 function.config.ts 驱动真实校验路径，
 * 被测 .mjs 模块经 createRequire 加载，不读写项目真实 cloudbaserc，不访问云端。
 * 关键约束：缺 name/schedule、非法名称、重名与 http+timer 混用必须在构建期抛错；
 * 根配置只输出 timer 触发器，形状为 { name, type: 'timer', config }。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

type FunctionConfigLoader = {
    loadFunctionConfig: (functionDir: string, functionName: string) => {
        name: string
        triggers: Array<Record<string, unknown>>
    }
}

type RootConfigBuilder = {
    buildRootConfig: (input: {
        envId: string
        functionConfigs: Array<Record<string, unknown>>
        functionDefaults: Record<string, unknown>
    }) => { functions: Array<Record<string, unknown>> }
}

const require = createRequire(import.meta.url)
const functionConfigModule = require('../../scripts/build/lib/function-config.mjs') as FunctionConfigLoader
const envConfigModule = require('../../scripts/build/lib/env-config.mjs') as RootConfigBuilder

const tempDirs: string[] = []

/** 在临时目录写入一个函数目录与配置源码，返回函数目录路径 */
function writeFunctionConfig(name: string, triggerSource: string): string {
    const root = mkdtempSync(path.join(tmpdir(), 'cbf-config-'))
    tempDirs.push(root)
    const dir = path.join(root, name)
    const source = [
        'export default {',
        `    name: '${name}',`,
        '    timeout: 60,',
        '    memorySize: 1024,',
        "    runtime: 'Nodejs24.11',",
        `    triggers: ${triggerSource},`,
        '    envKeys: [],',
        '}',
    ].join('\n')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'function.config.ts'), source)
    return dir
}

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('function.config.ts 定时触发器校验', () => {
    it('合法 timer 触发返回原声明', () => {
        const dir = writeFunctionConfig('jobs', "[{ type: 'timer', name: 'every-minute', schedule: '0 */1 * * * * *' }]")
        const result = functionConfigModule.loadFunctionConfig(dir, 'jobs')

        expect(result.triggers).toEqual([{ type: 'timer', name: 'every-minute', schedule: '0 */1 * * * * *' }])
    })

    it('event 与 timer 可以共存', () => {
        const dir = writeFunctionConfig('jobs', "[{ type: 'event' }, { type: 'timer', name: 'tick', schedule: '0 */1 * * * * *' }]")
        expect(() => functionConfigModule.loadFunctionConfig(dir, 'jobs')).not.toThrow()
    })

    it('timer 缺少 name 或名称不合法时拒绝', () => {
        const missing = writeFunctionConfig('jobs', "[{ type: 'timer', schedule: '0 */1 * * * * *' }]")
        expect(() => functionConfigModule.loadFunctionConfig(missing, 'jobs')).toThrow('timer 触发必须声明合法 name')

        const invalid = writeFunctionConfig('jobs', "[{ type: 'timer', name: 'bad name', schedule: '0 */1 * * * * *' }]")
        expect(() => functionConfigModule.loadFunctionConfig(invalid, 'jobs')).toThrow('timer 触发必须声明合法 name')
    })

    it('timer 缺少 schedule 或 schedule 非法时拒绝', () => {
        const missing = writeFunctionConfig('jobs', "[{ type: 'timer', name: 'tick' }]")
        expect(() => functionConfigModule.loadFunctionConfig(missing, 'jobs')).toThrow('必须声明非空 schedule')

        const blank = writeFunctionConfig('jobs', "[{ type: 'timer', name: 'tick', schedule: '   ' }]")
        expect(() => functionConfigModule.loadFunctionConfig(blank, 'jobs')).toThrow('必须声明非空 schedule')

        const controlChar = writeFunctionConfig('jobs', "[{ type: 'timer', name: 'tick', schedule: '0 0 2 * * * *\\n' }]")
        expect(() => functionConfigModule.loadFunctionConfig(controlChar, 'jobs')).toThrow('必须声明非空 schedule')
    })

    it('同一函数内 timer 名称重复时拒绝', () => {
        const dir = writeFunctionConfig('jobs', [
            "[{ type: 'timer', name: 'tick', schedule: '0 */1 * * * * *' },",
            "{ type: 'timer', name: 'tick', schedule: '0 0 2 * * * *' }]",
        ].join(''))
        expect(() => functionConfigModule.loadFunctionConfig(dir, 'jobs')).toThrow('timer 触发器名称重复')
    })

    it('http 与 timer 混用被构建期拦截', () => {
        const dir = writeFunctionConfig('api', "[{ type: 'http', path: '/api' }, { type: 'timer', name: 'tick', schedule: '0 */1 * * * * *' }]")
        expect(() => functionConfigModule.loadFunctionConfig(dir, 'api')).toThrow('http 函数不支持声明 timer 触发器')
    })
})

describe('buildRootConfig 定时触发器输出', () => {
    it('只把 timer 触发转成 { name, type, config }，无 timer 的函数不写 triggers', () => {
        const config = envConfigModule.buildRootConfig({
            envId: 'env-1',
            functionDefaults: { installDependency: false, envVariables: { A: '1' } },
            functionConfigs: [
                {
                    name: 'jobs',
                    timeout: 120,
                    memorySize: 1024,
                    runtime: 'Nodejs24.11',
                    triggers: [
                        { type: 'event' },
                        { type: 'timer', name: 'every-minute', schedule: '0 */1 * * * * *' },
                    ],
                },
                {
                    name: 'api',
                    timeout: 120,
                    memorySize: 1024,
                    runtime: 'Nodejs24.11',
                    triggers: [{ type: 'http', path: '/api' }],
                },
            ],
        })

        const jobs = config.functions.find((item) => item['name'] === 'jobs')
        const api = config.functions.find((item) => item['name'] === 'api')
        expect(jobs?.['triggers']).toEqual([{ name: 'every-minute', type: 'timer', config: '0 */1 * * * * *' }])
        expect(api?.['triggers']).toBeUndefined()
        expect(jobs?.['envVariables']).toBeUndefined()
    })
})
