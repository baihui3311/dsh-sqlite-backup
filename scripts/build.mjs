import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc')

for (const project of ['tsconfig.json', 'tsconfig.glue.json']) {
  const r = spawnSync(process.execPath, [tsc, '-p', path.join(root, project)], { stdio: 'inherit', cwd: root })
  if (r.status !== 0) {
    console.error(`构建失败：${project}`)
    process.exit(r.status ?? 1)
  }
}
// client.js 手写单文件（无前端构建链），仅做语法校验；随 files 白名单打包
const check = spawnSync(process.execPath, ['--check', path.join(root, 'client.js')], { stdio: 'inherit', cwd: root })
if (check.status !== 0) {
  console.error('构建失败：client.js 语法校验')
  process.exit(check.status ?? 1)
}
console.log('构建完成：dist/server.mjs（MCP）、dist/worker.js、dist/glue/index.js、dist/glue/web.js、client.js（语法校验通过）')