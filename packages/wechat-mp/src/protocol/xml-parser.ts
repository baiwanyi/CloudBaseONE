/**
 * 受限 XML 解析：只读取微信推送的扁平结构，拒绝危险声明与超出上限的输入。
 * 复用约定：解析结果只保留根元素直接子节点的文本值；CDATA 边界统一在扫描层处理。
 * 关键约束：拒绝 DOCTYPE 与实体声明（防 XXE 与实体膨胀），限制总长、节点数与文本长度；
 * 不解析属性，嵌套内容按原始文本保留，绝不执行任何外部引用。
 */
import { WechatApiError } from '../errors'

/** 解析上限：按微信推送的实际体量设定，超出即判为非法输入 */
export interface XmlLimits {
    readonly maxLength: number
    readonly maxDepth: number
    readonly maxNodes: number
    readonly maxTextLength: number
}

/** 默认上限：64 KiB 总体、200 个节点、5 层嵌套、单文本 16 KiB */
export const DEFAULT_XML_LIMITS: XmlLimits = {
    maxLength: 65_536,
    maxDepth: 5,
    maxNodes: 200,
    maxTextLength: 16_384,
}

/** 合法标签名：字母或下划线开头，允许数字、点、下划线与连字符 */
const TAG_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/u

/** 构造输入类错误：所有 XML 非法分支统一走该工厂 */
function invalidXml(message: string): WechatApiError {
    return new WechatApiError({ code: 'CALLBACK_XML_INVALID', message, kind: 'input' })
}

/** 校验标签名，非法时抛输入错误 */
export function assertTagName(name: string): void {
    if (!TAG_NAME_PATTERN.test(name)) {
        throw invalidXml('XML 标签名不合法')
    }
}

/** 解码实体与 CDATA：CDATA 整段包裹时取内部文本，否则替换常见实体 */
function decodeText(value: string): string {
    const trimmed = value.trim()
    const cdataMatch = /^<!\[CDATA\[([\s\S]*?)\]\]>$/u.exec(trimmed)
    if (cdataMatch !== null) return cdataMatch[1] ?? ''
    return trimmed.replace(/&(lt|gt|amp|quot|apos|#\d{1,7}|#x[0-9a-fA-F]{1,6});/gu, (matched, entity: string) => {
        switch (entity) {
            case 'lt': return '<'
            case 'gt': return '>'
            case 'amp': return '&'
            case 'quot': return '"'
            case 'apos': return "'"
            default: {
                const code = entity.startsWith('#x') || entity.startsWith('#X')
                    ? Number.parseInt(entity.slice(2), 16)
                    : Number.parseInt(entity.slice(1), 10)
                // 仅接受可打印码点：控制字符与代理区一律丢弃，避免日志与响应被注入
                if (!Number.isInteger(code) || code < 0x20 || (code >= 0x7f && code <= 0x9f) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
                    return ''
                }
                return String.fromCodePoint(code)
            }
        }
    })
}

/** CDATA 区间：起点为 `<![CDATA[`，终点在 `]]>` 之后 */
interface CdataRange {
    readonly start: number
    readonly end: number
}

/** 收集指定区间内的 CDATA 段，供闭合标签查找时跳过 */
function cdataRanges(raw: string, from: number, to: number): CdataRange[] {
    const ranges: CdataRange[] = []
    let cursor = from
    while (cursor < to) {
        const start = raw.indexOf('<![CDATA[', cursor)
        if (start < 0 || start >= to) break
        const endAt = raw.indexOf(']]>', start + 9)
        if (endAt < 0 || endAt >= to) break
        ranges.push({ start, end: endAt + 3 })
        cursor = endAt + 3
    }
    return ranges
}

/** 在 CDATA 之外查找标签文本：用户发送的 CDATA 内容可能含 `</xml>` 等字面量 */
function indexOfOutsideCdata(raw: string, needle: string, from: number, to: number): number {
    const ranges = cdataRanges(raw, from, to)
    let index = from
    while (index <= to) {
        const at = raw.indexOf(needle, index)
        if (at < 0 || at > to) return -1
        const range = ranges.find((item) => at >= item.start && at < item.end)
        if (range === undefined) return at
        index = range.end
    }
    return -1
}

/** 统计非 CDATA 段内的开标签数量：用于粗略的嵌套深度约束 */
function countOpenTags(value: string): number {
    const withoutCdata = value.replace(/<!\[CDATA\[[\s\S]*?\]\]>/gu, '')
    const matches = withoutCdata.match(/<[A-Za-z_]/gu)
    return matches === null ? 0 : matches.length
}

/** 读取标签头：截到第一个 `>`，去掉自闭合标记并取首个空白前的名称 */
function readTagHeader(raw: string, start: number): { name: string; selfClosing: boolean; end: number } {
    const tagEnd = raw.indexOf('>', start)
    if (tagEnd < 0) throw invalidXml('XML 结构不完整')
    const header = raw.slice(start + 1, tagEnd).trim()
    const isSelfClosing = header.endsWith('/')
    const withoutSlash = isSelfClosing ? header.slice(0, -1).trim() : header
    // 微信推送不含属性；属性中的 `>` 会干扰标签头截取，直接拒绝而非忽略
    if (/\s/u.test(withoutSlash)) throw invalidXml('XML 标签不允许属性')
    const name = withoutSlash
    assertTagName(name)
    return { name, selfClosing: isSelfClosing, end: tagEnd }
}

/**
 * 解析微信推送 XML：返回根元素直接子节点的文本值。
 * 只有一层结构被结构化解析；更深的嵌套按原始 XML 文本保留在值中，不做二次解析。
 */
export function parseXml(raw: string, limits: XmlLimits = DEFAULT_XML_LIMITS): Record<string, string> {
    if (typeof raw !== 'string' || raw.trim().length === 0) throw invalidXml('XML 内容为空')
    if (raw.length > limits.maxLength) throw invalidXml('XML 超出长度上限')
    if (/<!doctype|<!entity/iu.test(raw)) throw invalidXml('XML 不允许声明文档类型或实体')

    // 跳过 XML 声明，定位根元素
    let cursor = 0
    while (cursor < raw.length && raw[cursor] !== '<') cursor += 1
    if (raw.startsWith('<?', cursor)) {
        const declarationEnd = raw.indexOf('?>', cursor)
        if (declarationEnd < 0) throw invalidXml('XML 声明不完整')
        cursor = declarationEnd + 2
        while (cursor < raw.length && raw[cursor] !== '<') cursor += 1
    }
    if (cursor >= raw.length) throw invalidXml('XML 缺少根元素')

    const root = readTagHeader(raw, cursor)
    if (root.selfClosing) return {}
    const rootClose = `</${root.name}>`
    const rootEnd = indexOfOutsideCdata(raw, rootClose, root.end + 1, raw.length)
    if (rootEnd < 0) throw invalidXml('XML 根元素未闭合')

    const result: Record<string, string> = {}
    let index = root.end + 1
    let nodes = 0
    while (index < rootEnd) {
        const next = raw.indexOf('<', index)
        if (next < 0 || next >= rootEnd) break
        if (raw.startsWith('</', next)) break
        if (raw.startsWith('<![CDATA[', next) || raw.startsWith('<!--', next)) {
            const terminator = raw.startsWith('<!--', next) ? '-->' : ']]>'
            const skipTo = raw.indexOf(terminator, next)
            if (skipTo < 0) throw invalidXml('XML 段落未闭合')
            index = skipTo + terminator.length
            continue
        }
        const child = readTagHeader(raw, next)
        nodes += 1
        if (nodes > limits.maxNodes) throw invalidXml('XML 节点数量超出上限')
        if (child.selfClosing) {
            result[child.name] = ''
            index = child.end + 1
            continue
        }
        const childClose = `</${child.name}>`
        const closeAt = indexOfOutsideCdata(raw, childClose, child.end + 1, rootEnd)
        if (closeAt < 0 || closeAt > rootEnd) throw invalidXml('XML 子元素未闭合')
        const inner = raw.slice(child.end + 1, closeAt)
        if (inner.length > limits.maxTextLength) throw invalidXml('XML 文本超出长度上限')
        if (countOpenTags(inner) > limits.maxDepth) throw invalidXml('XML 嵌套层级超出上限')
        result[child.name] = decodeText(inner)
        index = closeAt + childClose.length
    }
    return result
}
