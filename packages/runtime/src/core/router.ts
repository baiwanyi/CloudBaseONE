/**
 * 路由表：静态路径 Map 精确匹配 + `:param` 动态段正则预编译，方法与路径双重判定。
 * 复用约定：只做匹配不做分发，命中返回路由值与参数，未命中返回 404/405 与允许方法列表；
 * 响应形状由调用方决定，路由层不感知业务包络与文案。
 * 关键约束：同一「方法 + 路径」重复注册直接抛错（fail-fast，不留静默覆盖）；
 * 同一路径形态但参数名不同同样抛错，避免第二个路由的参数名被静默丢弃；
 * 路径统一归一为以 `/` 开头，尾部斜杠原样保留（与平台事件路径精确匹配）；
 * 动态段与通配段参数在填充时统一解码，畸形编码抛 400 输入错误，业务侧不再重复解码。
 */
import { HttpInputError } from '../middleware/errors'

/** 查找命中：返回值与动态段参数 */
export interface RouteMatch<TValue> {
    readonly value: TValue
    readonly params: Readonly<Record<string, string>>
}

/** 查找未命中：404 或 405（405 携带该路径允许的方法） */
export interface RouteMiss {
    readonly status: 404 | 405
    readonly allowed: readonly string[]
}

/** 查找结果：命中或未命中二选一 */
export type RouteLookup<TValue> = { readonly hit: RouteMatch<TValue> } | { readonly miss: RouteMiss }

/** 路由表能力 */
export interface RouteTable<TValue> {
    readonly register: (method: string, pattern: string, value: TValue) => void
    readonly lookup: (method: string, path: string) => RouteLookup<TValue>
}

/** 动态段编译结果 */
interface CompiledRoute {
    readonly regex: RegExp
    readonly keys: readonly string[]
}

/** 通配方法：注册后不参与方法判定，由 handler 自行校验（用于 405 文案按端点定制的场景） */
const WILDCARD_METHOD = '*'

/** 归一路径：只补前导斜杠，尾部斜杠原样保留（与平台事件路径精确匹配，避免放宽路由边界） */
function normalizePath(path: string): string {
    if (path === '') {
        return '/'
    }
    return path.startsWith('/') ? path : `/${path}`
}

/** 编译动态路径：静态段转义，`:name` 转为单段捕获组 */
function compilePattern(pattern: string): CompiledRoute {
    const segments = normalizePath(pattern).split('/').slice(1)
    const keys: string[] = []
    const source = segments
        .map((segment, index) => {
            if (segment === '*') {
                if (index !== segments.length - 1) {
                    throw new Error(`通配段必须位于末尾：${pattern}`)
                }
                keys.push('rest')
                return '(.*)'
            }
            if (!segment.startsWith(':')) {
                return segment.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
            }
            const key = segment.slice(1)
            if (key === '') {
                throw new Error(`路由参数名为空：${pattern}`)
            }
            if (keys.includes(key)) {
                throw new Error(`路由参数名重复：${key}（${pattern}）`)
            }
            keys.push(key)
            return '([^/]+)'
        })
        .join('/')
    return { regex: new RegExp(`^/${source}$`, 'u'), keys }
}

/** 解码单个路径参数：畸形百分号编码按 400 输入错误处理，避免 URIError 变成 500 */
function decodeParam(raw: string): string {
    try {
        return decodeURIComponent(raw)
    } catch {
        throw new HttpInputError('路径参数编码不合法')
    }
}

/** 路径参数安全校验：拒绝控制字符与父级跳转段，通配段同样适用 */
function isUnsafePathValue(decoded: string): boolean {
    for (const char of decoded) {
        const code = char.codePointAt(0) ?? 0
        if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true
    }
    return decoded.split(/[\\/]/u).some((segment) => segment === '..')
}

/** 创建路由表：静态与动态分开存放，查找先静态后动态 */
export function createRouteTable<TValue>(): RouteTable<TValue> {
    const staticTable = new Map<string, Map<string, TValue>>()
    const dynamicRoutes: Array<{
        readonly regex: RegExp
        readonly keys: readonly string[]
        readonly methods: Map<string, TValue>
    }> = []

    function register(method: string, pattern: string, value: TValue): void {
        const normalizedMethod = method.toUpperCase()
        const path = normalizePath(pattern)

        if (!path.includes(':') && !path.includes('*')) {
            const methodMap = staticTable.get(path) ?? new Map<string, TValue>()
            if (methodMap.has(normalizedMethod)) {
                throw new Error(`路由重复注册：${normalizedMethod} ${path}`)
            }
            methodMap.set(normalizedMethod, value)
            staticTable.set(path, methodMap)
            return
        }

        const compiled = compilePattern(path)
        const existing = dynamicRoutes.find((route) => route.regex.source === compiled.regex.source)
        if (existing !== undefined) {
            if (existing.methods.has(normalizedMethod)) {
                throw new Error(`路由重复注册：${normalizedMethod} ${path}`)
            }
            const isSameKeys = existing.keys.length === compiled.keys.length
                && existing.keys.every((key, index) => key === compiled.keys[index])
            if (!isSameKeys) {
                throw new Error(
                    `路由参数名冲突：${path} 与已注册的同一路径参数名不一致（已注册 ${existing.keys.join(',')}）`,
                )
            }
            existing.methods.set(normalizedMethod, value)
            return
        }
        dynamicRoutes.push({ ...compiled, methods: new Map([[normalizedMethod, value]]) })
    }

    function lookup(method: string, path: string): RouteLookup<TValue> {
        const normalizedMethod = method.toUpperCase()
        const normalizedPath = normalizePath(path)

        const staticMethods = staticTable.get(normalizedPath)
        if (staticMethods !== undefined) {
            const value = staticMethods.get(normalizedMethod) ?? staticMethods.get(WILDCARD_METHOD)
            if (value !== undefined) {
                return { hit: { value, params: {} } }
            }
            const allowed = [...staticMethods.keys()].filter((key) => key !== WILDCARD_METHOD)
            return { miss: { status: 405, allowed: allowed.sort() } }
        }

        const allowed = new Set<string>()
        for (const route of dynamicRoutes) {
            const matched = route.regex.exec(normalizedPath)
            if (matched === null) {
                continue
            }
            for (const key of route.methods.keys()) {
                if (key !== WILDCARD_METHOD) {
                    allowed.add(key)
                }
            }
            const value = route.methods.get(normalizedMethod) ?? route.methods.get(WILDCARD_METHOD)
            if (value === undefined) {
                continue
            }
            const params: Record<string, string> = {}
            route.keys.forEach((key, index) => {
                const raw = matched[index + 1]
                if (raw === undefined) return
                const decoded = decodeParam(raw)
                // 通配段允许跨段路径，但控制字符与父级跳转一律拒绝；单段参数另禁分隔符
                if (isUnsafePathValue(decoded) || (key !== 'rest' && /[/\\]/u.test(decoded))) {
                    throw new HttpInputError('路径参数不合法')
                }
                params[key] = decoded
            })
            return { hit: { value, params } }
        }

        if (allowed.size > 0) {
            return { miss: { status: 405, allowed: [...allowed].sort() } }
        }
        return { miss: { status: 404, allowed: [] } }
    }

    return { register, lookup }
}
