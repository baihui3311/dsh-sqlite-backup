// stdio 子进程 Electron 环境加固（v0.3.3 追加缺陷防御）。
// 背景：打包桌面版的「node」即 Electron 可执行文件——官方包装（runtime/bin/node、dsh.cmd）与
// 宿主内核 spawn（main.js desktopNodeEnvironment）都显式注入 ELECTRON_RUN_AS_NODE=1；宿主内核
// spawn 插件 stdio 子进程经 scrubbedParentEnv 继承该键（只剔 /KEY|PASSWORD|SECRET|TOKEN/i 与
// DSH_* 前缀），正常装配下无需额外处理。但若宿主装配演化（如内核改在 Electron 主进程内运行、
// 或 spawn 时清洗环境），command=process.execPath 将以 GUI 模式启动 server.mjs 而非 Node 模式，
// stdio 直接失联。此处按 Electron 家族双条件显式注入，幂等无害；纯 Node 宿主（monorepo）两条件
// 均不成立、不注入。
// 检测口径：ELECTRON_RUN_AS_NODE=1（内核自身即 Electron-as-Node，环境已在）或
// process.versions.electron 存在（GUI 主进程内嵌内核形态）。

export interface ElectronEnvDetect {
  envRunAsNode: string | undefined
  versionsElectron: string | undefined
}

/** 从运行环境提取 Electron 家族检测因子（独立出来便于单测模拟）。 */
export function detectElectronFamily(env: NodeJS.ProcessEnv, versions: NodeJS.ProcessVersions): ElectronEnvDetect {
  return { envRunAsNode: env.ELECTRON_RUN_AS_NODE, versionsElectron: (versions as { electron?: string }).electron }
}

/** stdio 子进程应注入的额外环境（Electron 家族 → { ELECTRON_RUN_AS_NODE: '1' }；纯 Node → {}）。 */
export function stdioChildEnvInjection(env: NodeJS.ProcessEnv, versions: NodeJS.ProcessVersions): Record<string, string> {
  const { envRunAsNode, versionsElectron } = detectElectronFamily(env, versions)
  if (envRunAsNode === '1' || versionsElectron !== undefined) return { ELECTRON_RUN_AS_NODE: '1' }
  return {}
}
