/**
 * XML 生成层：把文本包装为 CDATA 片段，供被动回复拼装。
 * 复用约定：只负责文本转义，不参与解析；回复模块从本模块导入 cdata。
 * 关键约束：CDATA 内部出现的 `]]>` 必须拆段转义，避免提前闭合导致 XML 注入。
 */

/** 生成 CDATA 段：内部出现的 `]]>` 拆段转义，避免提前闭合 */
export function cdata(value: string): string {
    return `<![CDATA[${value.split(']]>').join(']]]]><![CDATA[>')}]]>`
}
