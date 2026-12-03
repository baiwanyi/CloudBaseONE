/**
 * 云函数工程的 ESLint 扁平配置：类型感知规则，去掉 React 相关插件。
 * 复用约定：import 分组按 builtin → external → sibling 排列，组内字母升序、组间不留空行；
 * 类型检查以本目录 tsconfig.json 为项目源。
 * 关键约束：全局禁用 inline 配置（不得用 eslint-disable 规避规则）；禁止 any、禁止双重断言。
 */
import js from '@eslint/js'
import prettier from 'eslint-config-prettier'
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript'
import { defineConfig, globalIgnores } from 'eslint/config'
import importX from 'eslint-plugin-import-x'
import globals from 'globals'
import tseslint from 'typescript-eslint'

export default defineConfig([
    // 检查各云函数与 packages：runtime 与 cli 是各云函数复用的源码包，必须同口径 lint。
    // 排除构建产物（dist/、.cloudbase/）、隔离的旧产物目录、本地调试临时打包目录（.cbf/）与 node_modules。
    // __tests__ 由 typecheck（tsconfig include）与 vitest 覆盖，不施加生产代码的 eslint 规则集；
    // 提级前测试位于 __tests__/cloudbase/ 时同样不在本配置范围内，这里保持原有边界。
    globalIgnores(['node_modules/**', 'dist/**', 'dist.stale-*/**', '.cbf/**', '.cloudbase/**', '__tests__/**']),
    js.configs.recommended,
    tseslint.configs.recommendedTypeChecked,
    {
        languageOptions: {
            ecmaVersion: 'latest',
            globals: {
                ...globals.node,
            },
            parserOptions: {
                projectService: {
                    allowDefaultProject: ['*.mjs', 'scripts/*.mjs'],
                },
                tsconfigRootDir: import.meta.dirname,
            },
        },
        linterOptions: {
            noInlineConfig: true,
        },
    },
    {
        files: ['**/*.mjs'],
        extends: [tseslint.configs.disableTypeChecked],
    },
    {
        files: ['**/*.ts'],
        plugins: {
            'import-x': importX,
        },
        settings: {
            'import-x/resolver-next': [createTypeScriptImportResolver({ project: 'tsconfig.json' })],
        },
        rules: {
            ...importX.flatConfigs.recommended.rules,
            ...importX.flatConfigs.typescript.rules,
            'import-x/first': 'error',
            'import-x/no-duplicates': 'error',
            'import-x/newline-after-import': 'error',
            'import-x/order': [
                'error',
                {
                    groups: ['builtin', 'external', 'internal', 'sibling', 'index', 'type'],
                    'newlines-between': 'never',
                    alphabetize: { order: 'asc', caseInsensitive: true },
                    distinctGroup: false,
                },
            ],
            '@typescript-eslint/no-explicit-any': 'error',
            '@typescript-eslint/consistent-type-imports': 'error',
            '@typescript-eslint/explicit-function-return-type': 'error',
            '@typescript-eslint/naming-convention': [
                'error',
                {
                    selector: 'default',
                    format: ['camelCase', 'PascalCase'],
                    leadingUnderscore: 'allow',
                    trailingUnderscore: 'allow',
                },
                {
                    selector: 'variable',
                    format: ['camelCase', 'PascalCase', 'UPPER_CASE'],
                },
                {
                    selector: 'variable',
                    types: ['boolean'],
                    format: ['camelCase', 'PascalCase'],
                    prefix: ['is', 'should', 'has', 'can', 'did', 'will'],
                },
                {
                    selector: 'typeLike',
                    format: ['PascalCase'],
                },
                {
                    selector: 'interface',
                    format: ['PascalCase'],
                    custom: { regex: '^I[A-Z]', match: false },
                },
                {
                    selector: 'function',
                    format: ['camelCase', 'PascalCase'],
                },
                {
                    selector: 'memberLike',
                    format: ['camelCase', 'snake_case', 'UPPER_CASE'],
                    leadingUnderscore: 'allowDouble',
                },
                {
                    selector: 'objectLiteralProperty',
                    format: null,
                },
                {
                    // 文档数据库的主键字段由平台约定为 _id，属外部契约，不套用项目命名规范
                    selector: 'typeProperty',
                    filter: { regex: '^_id$', match: true },
                    format: null,
                },
            ],
        },
    },
    {
        // 云函数与中间件禁止直接读环境变量：前者统一经 lib/config.ts 收口，后者由调用方注入；
        // sdk/ 的 NODE_ENV 判定与 scripts/ 运维脚本属既定例外，不纳入本规则
        files: ['cloudfunctions/**/*.ts', 'packages/runtime/src/**/*.ts', 'packages/device-auth/src/**/*.ts'],
        ignores: ['cloudfunctions/*/lib/config.ts'],
        rules: {
            'no-restricted-syntax': [
                'error',
                {
                    selector: "MemberExpression[object.name='process'][property.name='env']",
                    message: '禁止直接读取 process.env：云函数配置统一经 lib/config.ts 收口，中间件配置由调用方注入',
                },
            ],
        },
    },
    prettier,
])
