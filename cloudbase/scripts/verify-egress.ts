/**
 * 出口 IP 验证：M1 阶段临时使用，确认云函数经 NAT/EIP 出网时呈现的就是白名单里的那个 IP。
 * 复用约定：只依赖 Node 内置 fetch，不引入任何业务模块，保证在平台核心代码尚未部署时也能运行。
 * 关键约束：验证完成后即删除本脚本（文档 6.2.8 的约定），不留在生产代码里。
 * 运行方式：部署为临时云函数后调用，或 `pnpm --dir cloudbase exec tsx scripts/verify-egress.ts`
 */
const EGRESS_PROBE_ENDPOINT = 'https://ifconfig.me/ip'

try {
    const response = await fetch(EGRESS_PROBE_ENDPOINT, {
        headers: { Accept: 'text/plain' },
        signal: AbortSignal.timeout(10_000),
    })
    const egressIp = (await response.text()).trim()
    console.log(`出口 IP：${egressIp}`)
    console.log('请核对该 IP 与 NAT 网关绑定的 EIP 一致，并已写入公众号「设置与开发 → 基本配置 → IP 白名单」')
} catch (error) {
    console.error('出口验证失败：', error instanceof Error ? error.message : String(error))
    process.exitCode = 1
}
