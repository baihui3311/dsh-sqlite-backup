import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const server = path.join(root, 'dist', 'server.mjs')
const home = process.env.SQLITE_BACKUP_HOME || path.join(root, '.dev-home')

console.error(`[dev] 启动 MCP stdio server：${server}`)
console.error(`[dev] SQLITE_BACKUP_HOME=${home}`)
console.error('[dev] 经 stdin 发送 JSON-RPC（initialize / tools/list / tools/call），Ctrl+C 退出。')

const child = spawn(process.execPath, [server], {
  stdio: 'inherit',
  env: { ...process.env, SQLITE_BACKUP_HOME: home },
})
child.on('exit', (code) => process.exit(code ?? 0))