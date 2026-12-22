// 导入合规检查（v0.3.1 防回归）：静态扫描 dist/glue/*.js 对 @deepseek-ai/* 的**运行时**导入，
// 逐一对照打包版宿主 exports 白名单——白名单外子路径（如已被打包版移除的 dsh-commands/brand）
// 会抛 ERR_PACKAGE_PATH_NOT_EXPORTED，glue 模块加载即失败、整插件不可用。
// 白名单来源：打包版 app.asar（0.3.0-rc.4）各包 package.json exports 实测提取（@electron/asar 只读）；
// `./src/*`、`./locale/*.json` 等 pattern 键按 Node exports 通配语义匹配。
// 用法：node scripts/check-host-imports.mjs（build.mjs 编译后自动调用；也可独立运行）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const distGlue = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'dist', 'glue')

const PACKAGED_EXPORTS = {
  cordis: ['.', './src/*', './package.json'],
  'dsh-commands': ['.', './types', './typert', './remote', './builtin', './src/*', './package.json', './locale/*.json'],
  'dsh-llm': ['.', './types', './message', './assistant-stream', './typert', './remote', './src/*', './package.json', './locale/*.json'],
  'dsh-mcp-client': ['.', './types', './src/*', './locale/*.json', './package.json'],
}

/** Node exports 子路径匹配：精确键全等；pattern 键（恰一个 *）按前后缀通配。 */
function exportedBy(pkg, sub) {
  const keys = PACKAGED_EXPORTS[pkg]
  if (!keys) return false
  const target = sub === '' ? '.' : sub.startsWith('.') ? sub : `./${sub}`
  for (const k of keys) {
    if (!k.includes('*')) {
      if (k === target) return true
    } else {
      const [head, tail] = k.split('*')
      if (target.startsWith(head) && target.endsWith(tail) && target.length >= head.length + tail.length) return true
    }
  }
  return false
}

const files = fs.readdirSync(distGlue).filter((f) => f.endsWith('.js'))
const violations = []
const allowlist = new Set()
for (const f of files) {
  const src = fs.readFileSync(path.join(distGlue, f), 'utf8')
  // 编译产物中的静态 import/export-from（类型-only 导入已被 tsc 擦除，不会出现在此）
  const re = /(?:from|import)\s*['"](@deepseek-ai\/([^'"]+))['"]/g
  for (const m of src.matchAll(re)) {
    const spec = m[1]
    const rest = m[2]
    const slash = rest.indexOf('/')
    const pkg = slash === -1 ? rest : rest.slice(0, slash)
    const sub = slash === -1 ? '' : rest.slice(slash)
    if (exportedBy(pkg, sub)) allowlist.add(spec)
    else violations.push(`${f}: ${spec}（不在打包版 ${pkg} exports 白名单内）`)
  }
}
if (violations.length > 0) {
  console.error('导入合规检查失败（ERR_PACKAGE_PATH_NOT_EXPORTED 隐患）：')
  for (const v of violations) console.error(`  - ${v}`)
  console.error('  修复方向：改用宿主 exports 白名单内入口，或本地等价实现（见 glue/brand.ts 先例）。')
  process.exit(1)
}
console.log(`导入合规检查通过：${files.length} 个 glue 产物文件，@deepseek-ai/* 运行时导入均在打包版 exports 白名单内（${[...allowlist].join(', ') || '无宿主包运行时导入'}）`)