/**
 * 声明式路由表：静态路径 O(1) 查找，含 :param 的动态路径按注册顺序线性匹配。
 * 复用约定：路由只做「method + path → handler」的匹配，鉴权、体积、限流等前置逻辑交给
 * 守卫链；调用方传入的 path 必须已由入口工厂剥掉挂载前缀（如 /wechat）。
 * 关键约束：同一 method + path 只保留首次注册并告警，避免热更新后同一路由存在两份处理逻辑；
 * 动态段只匹配单层路径（不跨 /），与 REST 资源路径的常见语义一致。
 */
import type { CloudFunctionRequest, DispatchResult } from './http/types'

/** 路由处理器：入参为归一化请求与业务作用域，出参为状态码 + 业务载荷 */
export type RouteHandler<TScope, TPayload> = (request: CloudFunctionRequest, scope: TScope) => Promise<DispatchResult<TPayload>>

/** 路由声明 */
export interface RouteDefinition<TScope, TPayload> {
    /** HTTP 方法，内部统一转大写比较 */
    readonly method: string
    /** 路径，支持 :param 动态段（如 /v1/devices/:clientId） */
    readonly path: string
    readonly handler: RouteHandler<TScope, TPayload>
}

/** 匹配结果：动态段解析出的参数与命中的处理器 */
export interface RouteMatch<TScope, TPayload> {
    readonly params: Record<string, string>
    readonly handler: RouteHandler<TScope, TPayload>
}

/** 路由表：供入口在分发阶段查询 */
export interface Router<TScope, TPayload> {
    match(method: string, path: string): RouteMatch<TScope, TPayload> | null
}

/** 静态路由条目 */
interface StaticEntry<TScope, TPayload> {
    readonly handler: RouteHandler<TScope, TPayload>
}

/** 动态路由条目 */
interface DynamicEntry<TScope, TPayload> {
    /** 归一为大写的方法，匹配时必须一致 */
    readonly method: string
    readonly pattern: RegExp
    readonly paramNames: readonly string[]
    readonly handler: RouteHandler<TScope, TPayload>
}

/** 归一注册路径：补前导斜杠，避免 /v1 与 v1 被当成两条路由 */
function normalizeRoutePath(path: string): string {
    if (path.length === 0) {
        return '/'
    }
    return path.startsWith('/') ? path : `/${path}`
}

/** 判断路径是否含动态段 */
function isDynamicPath(path: string): boolean {
    return path.includes(':')
}

/** 组装路由表的匹配键 */
function routeKey(method: string, path: string): string {
    return `${method.toUpperCase()}:${path}`
}

/** 转义正则特殊字符，保证静态路径段按字面量匹配 */
function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 把含 :param 的路径编译为正则与参数名列表。
 * 静态段逐段转义，避免 `.`、`(` 等被解释为正则元字符。
 */
function compileDynamicPattern(path: string): { pattern: RegExp; paramNames: string[] } {
    const paramNames: string[] = []
    const placeholder = /:([^/]+)/g
    let patternStr = ''
    let lastIndex = 0
    let matched: RegExpExecArray | null = placeholder.exec(path)
    while (matched !== null) {
        patternStr += escapeRegExp(path.slice(lastIndex, matched.index))
        paramNames.push(matched[1] ?? '')
        patternStr += '([^/]+)'
        lastIndex = placeholder.lastIndex
        matched = placeholder.exec(path)
    }
    patternStr += escapeRegExp(path.slice(lastIndex))
    return { pattern: new RegExp(`^${patternStr}$`), paramNames }
}

/**
 * 创建路由表。
 * 静态路径写入 Map，动态路径编译为正则列表；重复声明只告警并跳过后者。
 */
export function createRouter<TScope, TPayload>(definitions: readonly RouteDefinition<TScope, TPayload>[]): Router<TScope, TPayload> {
    const staticRoutes = new Map<string, StaticEntry<TScope, TPayload>>()
    const dynamicRoutes: DynamicEntry<TScope, TPayload>[] = []
    const registeredKeys = new Set<string>()

    for (const definition of definitions) {
        const path = normalizeRoutePath(definition.path)
        const key = routeKey(definition.method, path)
        if (registeredKeys.has(key)) {
            console.warn(`[Router] 路由重复注册，已跳过: ${key}`)
            continue
        }
        registeredKeys.add(key)
        if (isDynamicPath(path)) {
            const compiled = compileDynamicPattern(path)
            dynamicRoutes.push({
                method: definition.method.toUpperCase(),
                pattern: compiled.pattern,
                paramNames: compiled.paramNames,
                handler: definition.handler,
            })
            continue
        }
        staticRoutes.set(key, { handler: definition.handler })
    }

    return {
        match(method: string, path: string): RouteMatch<TScope, TPayload> | null {
            const upperMethod = method.toUpperCase()
            const staticMatch = staticRoutes.get(routeKey(upperMethod, path))
            if (staticMatch !== undefined) {
                return { params: {}, handler: staticMatch.handler }
            }
            for (const route of dynamicRoutes) {
                if (route.method !== upperMethod) {
                    continue
                }
                const match = route.pattern.exec(path)
                if (match === null) {
                    continue
                }
                const params: Record<string, string> = {}
                route.paramNames.forEach((name, index) => {
                    params[name] = match[index + 1] ?? ''
                })
                return { params, handler: route.handler }
            }
            return null
        },
    }
}
