/**
 * 动作表单元测试：数量、路径唯一性、必填项显式声明、幂等标记与附录 E.2 逐条一致。
 * 关键约束：表内即白名单，预留动作（附录 E.3）不得出现在本表；`write` / `idempotent` / `replayFields`
 * 必须显式声明，缺省值会让写动作按只读策略执行。
 */
import { describe, expect, it } from 'vitest'
import { ACTIONS, buildUpstreamUrl, countActions, isKnownAction, listActions, resolveAction } from '../../../cloudbase/cloudfunctions/wechat/lib/actionRegistry'

// 拼接 URL 需要读取配置，这里给一组形状合法的测试值（不连接任何真实环境）
process.env['CLOUDBASE_ENV_ID'] = 'test-env'
process.env['CLOUDBASE_MASTER_KEY'] = Buffer.alloc(32, 7).toString('base64')
process.env['WECHAT_API_ORIGIN'] = 'https://api.weixin.qq.com'

/** 附录 E.2 中标记为「否」的非幂等动作 */
const NON_IDEMPOTENT_ACTIONS = [
    'draft.add',
    'material.add_material',
    'freepublish.submit',
    'comment.reply.add',
    'tag.create',
    'qrcode.create',
]

/** 附录 E.2 中会产生后台变更的写动作 */
const WRITE_ACTIONS = [
    'menu.create',
    'menu.delete',
    'user.info.updateremark',
    'tag.create',
    'tag.update',
    'tag.delete',
    'tag.members.tag',
    'tag.members.untag',
    'tag.members.blacklist',
    'tag.members.unblacklist',
    'material.add_material',
    'material.del_material',
    'draft.add',
    'draft.update',
    'freepublish.submit',
    'comment.open',
    'comment.close',
    'comment.reply.add',
    'comment.reply.delete',
    'comment.markelect',
    'comment.unmarkelect',
    'comment.delete',
    'qrcode.create',
]

describe('动作表规模与唯一性', () => {
    it('恰好登记 57 个现用动作', () => {
        expect(countActions()).toBe(57)
        expect(Object.keys(ACTIONS)).toHaveLength(57)
    })

    it('上游路径无重复', () => {
        const paths = Object.values(ACTIONS).map((action) => action.path)
        expect(new Set(paths).size).toBe(paths.length)
    })

    it('上游路径都落在 /cgi-bin/ 或 /datacube/ 之下', () => {
        for (const [name, action] of Object.entries(ACTIONS)) {
            const isAllowedPrefix = action.path.startsWith('/cgi-bin/') || action.path.startsWith('/datacube/')
            expect(isAllowedPrefix, `${name} → ${action.path}`).toBe(true)
        }
    })

    it('动作名为点分小写（含下划线的接口名保留原样）', () => {
        for (const name of Object.keys(ACTIONS)) {
            expect(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/.test(name), name).toBe(true)
        }
    })

    it('4.1 列举的命名示例与实际表一致', () => {
        const cases: readonly [string, string][] = [
            ['draft.add', '/cgi-bin/draft/add'],
            ['tag.members.tag', '/cgi-bin/tags/members/batchtagging'],
            ['comment.reply.add', '/cgi-bin/comment/reply/add'],
            ['material.add_material', '/cgi-bin/material/add_material'],
            ['datacube.getusersummary', '/datacube/getusersummary'],
            ['showqrcode', '/cgi-bin/showqrcode'],
        ]
        for (const [name, path] of cases) {
            expect(ACTIONS[name as keyof typeof ACTIONS].path, name).toBe(path)
        }
    })

    it('基础网络通信三接口的方法、路径与只读标记与文档一致', () => {
        const cases: readonly [string, string, string][] = [
            ['base.callbackcheck', 'POST', '/cgi-bin/callback/check'],
            ['base.getapidomainip', 'GET', '/cgi-bin/get_api_domain_ip'],
            ['base.getcallbackip', 'GET', '/cgi-bin/getcallbackip'],
        ]
        for (const [name, method, path] of cases) {
            const action = resolveAction(name)
            expect(action, name).not.toBeNull()
            expect(action?.method, name).toBe(method)
            expect(action?.path, name).toBe(path)
            expect(action?.auth, name).toBe('token')
            expect(action?.write, name).toBe(false)
            expect(action?.idempotent, name).toBe(true)
            expect(action?.query, name).toEqual([])
        }
    })
})

describe('必填项显式声明', () => {
    it('每条规则都显式声明了 idempotent / write / replayFields', () => {
        for (const [name, action] of Object.entries(ACTIONS)) {
            expect(typeof action.idempotent, name).toBe('boolean')
            expect(typeof action.write, name).toBe('boolean')
            expect(Array.isArray(action.replayFields), name).toBe(true)
        }
    })

    it('幂等动作的 replayFields 为空数组', () => {
        for (const [name, action] of Object.entries(ACTIONS)) {
            if (action.idempotent) {
                expect(action.replayFields, name).toHaveLength(0)
            }
        }
    })
})

describe('与附录 E.2 逐条一致', () => {
    it('非幂等动作集合完全一致', () => {
        const actual = Object.entries(ACTIONS)
            .filter(([, action]) => !action.idempotent)
            .map(([name]) => name)
            .sort()
        expect(actual).toEqual([...NON_IDEMPOTENT_ACTIONS].sort())
    })

    it('写动作集合完全一致', () => {
        const actual = Object.entries(ACTIONS)
            .filter(([, action]) => action.write)
            .map(([name]) => name)
            .sort()
        expect(actual).toEqual([...WRITE_ACTIONS].sort())
    })

    it('showqrcode 免 token 且只透传 ticket', () => {
        const action = resolveAction('showqrcode')
        expect(action).not.toBeNull()
        expect(action?.auth).toBe('none')
        expect(action?.method).toBe('GET')
        expect(action?.query).toEqual(['ticket'])
    })

    it('material.add_material 走 multipart + 长超时 + 非幂等', () => {
        const action = resolveAction('material.add_material')
        expect(action?.upload).toBe(true)
        expect(action?.timeout).toBe('upload')
        expect(action?.idempotent).toBe(false)
        expect(action?.query).toEqual(['type'])
    })

    it('21 个统计接口全部为只读且只接受 body', () => {
        const datacube = Object.entries(ACTIONS).filter(([name]) => name.startsWith('datacube.'))
        expect(datacube).toHaveLength(21)
        for (const [name, action] of datacube) {
            expect(action.method, name).toBe('POST')
            expect(action.write, name).toBe(false)
            expect(action.idempotent, name).toBe(true)
            expect(action.path, name).toBe(`/datacube/${name.slice('datacube.'.length)}`)
        }
    })
})

describe('未登记动作与路径拼接', () => {
    it('未登记动作解析为 null，不做模糊匹配', () => {
        expect(resolveAction('draft.get')).toBeNull()
        expect(resolveAction('mass.sendall')).toBeNull()
        expect(resolveAction('DRAFT.ADD')).toBeNull()
        expect(isKnownAction('draft.get')).toBe(false)
    })

    it('自省清单与动作表同规模且字段齐全', () => {
        const descriptors = listActions()
        expect(descriptors).toHaveLength(57)
        for (const descriptor of descriptors) {
            expect(descriptor.path.startsWith('/')).toBe(true)
            expect(['GET', 'POST']).toContain(descriptor.method)
            expect(Array.isArray(descriptor.params)).toBe(true)
        }
    })

    it('URL 拼接丢弃白名单外的 query 键', () => {
        const action = resolveAction('material.add_material')
        expect(action).not.toBeNull()
        if (action === null) {
            return
        }
        const url = buildUpstreamUrl(action, 'TOKEN', { type: 'image', access_token: 'EVIL', extra: 'x' })
        expect(url).toContain('type=image')
        expect(url).toContain('access_token=TOKEN')
        expect(url).not.toContain('EVIL')
        expect(url).not.toContain('extra')
    })

    it('免 token 动作不注入 access_token', () => {
        const action = resolveAction('showqrcode')
        expect(action).not.toBeNull()
        if (action === null) {
            return
        }
        const url = buildUpstreamUrl(action, 'TOKEN', { ticket: 'abc' })
        expect(url).toContain('ticket=abc')
        expect(url).not.toContain('access_token')
    })
})
