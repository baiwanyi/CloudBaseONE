/**
 * 构建脚本纯函数测试：覆盖环境变量解析、模板展开与必填键校验，防止空值放行回归。
 * 复用约定：被测模块是 scripts/build/lib 下的 ESM .mjs 纯函数，不读真实 .env、不调用 CLI；
 * 用 createRequire 加载避免 TS 对无声明 .mjs 的静态解析报错。
 * 关键约束：空串与纯空白必须视为未配置并保留模板，必填键任一为空即被 findMissingRequiredKeys 捕获；
 * 可选键未配置时进入 skippedKeys，不得与必填键一起判为未解析。
 */
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

type EnvConfig = {
    buildFunctionEnvVariables: (
        template: Record<string, string>,
        allowList: readonly string[] | undefined,
        expand: (value: string) => string,
        optionalKeys?: readonly string[],
    ) => { values: Record<string, string>, unresolvedKeys: string[], skippedKeys: string[] }
    createEnvExpander: (values: Record<string, string>) => (value: string) => string
    findMissingRequiredKeys: (values: Record<string, string>) => string[]
    parseEnvValue: (raw: string) => string
}

const require = createRequire(import.meta.url)
const envConfig = require('../../scripts/build/lib/env-config.mjs') as EnvConfig

describe('parseEnvValue', () => {
    it('去掉成对引号', () => {
        expect(envConfig.parseEnvValue('  "ap-shanghai"  ')).toBe('ap-shanghai')
        expect(envConfig.parseEnvValue("'secret'")).toBe('secret')
    })

    it('截断行内注释', () => {
        expect(envConfig.parseEnvValue('value # comment')).toBe('value')
    })

    it('保留不带注释的裸值', () => {
        expect(envConfig.parseEnvValue('plain-value')).toBe('plain-value')
    })
})

describe('createEnvExpander', () => {
    const expand = envConfig.createEnvExpander({
        CLOUDBASE_REGION: 'ap-shanghai',
        CLOUDBASE_APIKEY: '',
        CLOUDBASE_ENV_ID: '   ',
    })

    it('已配置值正确展开', () => {
        expect(expand('{{env.CLOUDBASE_REGION}}')).toBe('ap-shanghai')
    })

    it('空串视为未配置并保留模板', () => {
        expect(expand('{{env.CLOUDBASE_APIKEY}}')).toBe('{{env.CLOUDBASE_APIKEY}}')
    })

    it('纯空白视为未配置并保留模板', () => {
        expect(expand('{{env.CLOUDBASE_ENV_ID}}')).toBe('{{env.CLOUDBASE_ENV_ID}}')
    })

    it('未声明的键保留模板', () => {
        expect(expand('{{env.UNKNOWN}}')).toBe('{{env.UNKNOWN}}')
    })
})

describe('findMissingRequiredKeys', () => {
    const complete = {
        CLOUDBASE_REGION: 'ap-shanghai',
        CLOUDBASE_ENV_ID: 'env-1',
        CLOUDBASE_APIKEY: 'key',
        CLOUDBASE_MASTER_KEY: 'master',
    }

    it('全部必填键非空时返回空数组', () => {
        expect(envConfig.findMissingRequiredKeys(complete)).toEqual([])
    })

    it('空串与空白键被识别为缺失', () => {
        expect(envConfig.findMissingRequiredKeys({ ...complete, CLOUDBASE_APIKEY: '', CLOUDBASE_ENV_ID: '  ' }))
            .toEqual(['CLOUDBASE_ENV_ID', 'CLOUDBASE_APIKEY'])
    })
})

describe('buildFunctionEnvVariables', () => {
    const expand = envConfig.createEnvExpander({ CLOUDBASE_APIKEY: 'key', CLOUDBASE_MASTER_KEY: '' })
    const template = {
        CLOUDBASE_APIKEY: '{{env.CLOUDBASE_APIKEY}}',
        CLOUDBASE_MASTER_KEY: '{{env.CLOUDBASE_MASTER_KEY}}',
    }

    it('按白名单裁剪', () => {
        const { values } = envConfig.buildFunctionEnvVariables(template, ['CLOUDBASE_APIKEY'], expand)
        expect(values).toEqual({ CLOUDBASE_APIKEY: 'key' })
    })

    it('报告未解析的模板键', () => {
        const { unresolvedKeys } = envConfig.buildFunctionEnvVariables(template, undefined, expand)
        expect(unresolvedKeys).toEqual(['CLOUDBASE_MASTER_KEY'])
    })

    it('可选键未配置时跳过注入且不计入未解析', () => {
        const { values, unresolvedKeys, skippedKeys } = envConfig.buildFunctionEnvVariables(
            template,
            undefined,
            expand,
            ['CLOUDBASE_MASTER_KEY'],
        )
        expect(values).toEqual({ CLOUDBASE_APIKEY: 'key' })
        expect(unresolvedKeys).toEqual([])
        expect(skippedKeys).toEqual(['CLOUDBASE_MASTER_KEY'])
    })

    it('可选键已配置时正常注入', () => {
        const configured = envConfig.createEnvExpander({
            CLOUDBASE_APIKEY: 'key',
            CLOUDBASE_MASTER_KEY: 'master',
        })
        const { values, skippedKeys } = envConfig.buildFunctionEnvVariables(
            template,
            undefined,
            configured,
            ['CLOUDBASE_MASTER_KEY'],
        )
        expect(values).toEqual({ CLOUDBASE_APIKEY: 'key', CLOUDBASE_MASTER_KEY: 'master' })
        expect(skippedKeys).toEqual([])
    })

    it('必填键即使列在可选集合外仍报未解析', () => {
        const { unresolvedKeys, skippedKeys } = envConfig.buildFunctionEnvVariables(
            template,
            undefined,
            expand,
            ['CLOUDBASE_APIKEY'],
        )
        expect(unresolvedKeys).toEqual(['CLOUDBASE_MASTER_KEY'])
        expect(skippedKeys).toEqual([])
    })
})
