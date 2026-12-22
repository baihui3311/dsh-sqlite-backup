// W5/V-2 面板渲染层回归（评审 v1.2 / 验收 v1.6）：
// DirPicker 对 API 返回的 dot 开头目录必须可见可选（渲染层零过滤）；
// 并发列举序列守卫（过期响应丢弃）+ 卸载后 setState 防护。
// 以最小 React hooks 桩在 node:test 内真实渲染 client.js 的 DirPicker（exports.__test 测试 seam），
// 不引入任何新依赖、不触宿主。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const CLIENT_CODE = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const origFetch = globalThis.fetch

/** 最小 React 桩：createElement + useState/useRef/useEffect/useCallback + 同步渲染器。
 *  函数组件按渲染路径持有独立 hooks 槽；effect 在每次 commit 后执行；setState 微任务批处理重渲染。 */
function createHarness() {
  const instances = new Map()
  const pendingEffects = []
  let current = null
  let rootElement = null
  let tree = null
  let unmounted = false
  let scheduled = false
  let renders = 0

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true) }
    },
    useState(init) {
      const inst = current
      const i = inst.idx++
      if (inst.hooks.length <= i) inst.hooks[i] = { value: typeof init === 'function' ? init() : init }
      const slot = inst.hooks[i]
      return [slot.value, (v) => {
        if (unmounted) return
        slot.value = typeof v === 'function' ? v(slot.value) : v
        schedule()
      }]
    },
    useRef(init) {
      const inst = current
      const i = inst.idx++
      if (inst.hooks.length <= i) inst.hooks[i] = { current: init }
      return inst.hooks[i]
    },
    useEffect(fn, deps) {
      const inst = current
      const i = inst.idx++
      const prev = inst.hooks[i]
      const changed = !prev || !deps || !prev.deps || deps.some((d, j) => d !== prev.deps[j])
      const slot = { deps, cleanup: prev ? prev.cleanup : undefined }
      inst.hooks[i] = slot
      if (changed) pendingEffects.push({ slot, fn })
    },
    useCallback(fn) { return fn },
  }

  function renderNode(el, path) {
    if (el === null || el === undefined || el === false || el === true) return null
    if (typeof el === 'string' || typeof el === 'number') return String(el)
    if (Array.isArray(el)) return el.map((c, i) => renderNode(c, `${path}.${i}`)).filter((x) => x !== null)
    if (typeof el.type === 'function') {
      let inst = instances.get(path)
      if (!inst) { inst = { hooks: [], idx: 0 }; instances.set(path, inst) }
      inst.idx = 0
      const prev = current
      current = inst
      const out = el.type(Object.assign({}, el.props, { children: el.children }))
      current = prev
      return renderNode(out, `${path}#`)
    }
    return { tag: el.type, props: el.props, children: el.children.map((c, i) => renderNode(c, `${path}.${i}`)).filter((x) => x !== null) }
  }

  function render() {
    renders++
    tree = renderNode(rootElement, '0')
    while (pendingEffects.length > 0) {
      const { slot, fn } = pendingEffects.shift()
      if (typeof slot.cleanup === 'function') slot.cleanup()
      slot.cleanup = fn() || undefined
    }
  }

  function schedule() {
    if (scheduled || unmounted) return
    scheduled = true
    queueMicrotask(() => { scheduled = false; if (!unmounted) render() })
  }

  function texts(node, out = []) {
    if (node === null) return out
    if (typeof node === 'string') { out.push(node); return out }
    if (Array.isArray(node)) { for (const c of node) texts(c, out); return out }
    for (const c of node.children) texts(c, out)
    return out
  }

  function findButton(node, label) {
    if (node === null || typeof node === 'string') return null
    if (Array.isArray(node)) { for (const c of node) { const r = findButton(c, label); if (r) return r } return null }
    if (node.tag === 'button' && texts(node).join('').includes(label)) return node
    for (const c of node.children) { const r = findButton(c, label); if (r) return r }
    return null
  }

  return {
    React,
    mount(el) { rootElement = el; render(); return this },
    async flush() { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)) },
    allText() { return texts(tree).join('\n') },
    button(label) { return findButton(tree, label) },
    click(label) {
      const b = findButton(tree, label)
      assert.ok(b, `按钮不存在：${label}`)
      b.props.onClick()
    },
    renders() { return renders },
    unmount() {
      unmounted = true
      for (const inst of instances.values()) for (const slot of inst.hooks) if (slot && typeof slot.cleanup === 'function') slot.cleanup()
    },
  }
}

/** 加载 client.js（window.__ModuleLoader__ 桩捕获 factory），以桩 React 注入，取 __test.DirPicker。 */
function loadClient(React) {
  let captured
  const windowStub = { __ModuleLoader__: { load: (m) => { captured = m } }, __SQLITE_BACKUP_TOKEN__: 'test-token' }
  new Function('window', CLIENT_CODE)(windowStub)
  assert.ok(captured && typeof captured.factory === 'function', 'client.js 应经 __ModuleLoader__.load 注册')
  return captured.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
}

const DRIVES = { ok: true, path: null, parent: null, dirs: [{ name: 'C:', path: 'C:\\' }, { name: 'D:', path: 'D:\\' }], truncated: false }
const D_ROOT = { ok: true, path: 'D:\\', parent: null, dirs: [{ name: '.acc-work', path: 'D:\\.acc-work' }, { name: 'docs', path: 'D:\\docs' }, { name: 'dsh-sqlite-backup', path: 'D:\\dsh-sqlite-backup' }], truncated: false }
const ACC_WORK = { ok: true, path: 'D:\\.acc-work', parent: 'D:\\', dirs: [{ name: 'r3-data', path: 'D:\\.acc-work\\r3-data' }], truncated: false }

test('client W5: DirPicker 渲染层零过滤——dot 开头目录可见、可逐级进入、可选择（与 API 一致）', async () => {
  const h = createHarness()
  const mod = loadClient(h.React)
  const listings = { '': DRIVES, 'D:\\': D_ROOT, 'D:\\.acc-work': ACC_WORK }
  globalThis.fetch = async (url, opts) => {
    if (String(url).endsWith('sqlite-backup/auth')) return { status: 200, json: async () => ({ ok: true }) } // v0.3.3 auth 通道
    const body = JSON.parse(opts.body)
    assert.ok(String(url).endsWith('sqlite-backup/api/browse_dirs'))
    return { status: 200, json: async () => listings[body.path ?? ''] }
  }
  let picked = null
  try {
    h.mount(h.React.createElement(mod.__test.DirPicker, { onPick: (p) => { picked = p }, onClose: () => {} }))
    await h.flush()
    assert.ok(h.allText().includes('📁 D:'), '盘符起点可见')
    h.click('📁 D:')
    await h.flush()
    const list = h.allText()
    assert.ok(list.includes('📁 .acc-work'), 'W5 核心：dot 目录必须渲染可见')
    assert.ok(list.includes('📁 docs') && list.includes('📁 dsh-sqlite-backup'), '其余条目同屏完整')
    h.click('📁 .acc-work')
    await h.flush()
    assert.ok(h.allText().includes('D:\\.acc-work'), '面包屑显示当前 dot 路径')
    assert.ok(h.allText().includes('📁 r3-data'), 'dot 目录可逐级进入')
    const sel = h.button('选择当前目录')
    assert.equal(sel.props.disabled, false, 'dot 目录内「选择当前目录」可用')
    sel.props.onClick()
    assert.equal(picked, 'D:\\.acc-work', 'dot 路径可被选择回填')
  } finally {
    h.unmount()
    globalThis.fetch = origFetch
  }
})

test('client V-2: 并发列举序列守卫——过期响应丢弃，列表恒与最后一次点击一致', async () => {
  const h = createHarness()
  const mod = loadClient(h.React)
  const pending = {}
  let useDeferred = false
  globalThis.fetch = async (url, opts) => {
    if (String(url).endsWith('sqlite-backup/auth')) return { status: 200, json: async () => ({ ok: true }) } // v0.3.3 auth 通道
    const body = opts.body === undefined ? {} : JSON.parse(opts.body)
    const key = body.path ?? ''
    if (!useDeferred) return { status: 200, json: async () => (key === '' ? DRIVES : D_ROOT) }
    return { status: 200, json: () => new Promise((res) => { pending[key] = res }) }
  }
  try {
    h.mount(h.React.createElement(mod.__test.DirPicker, { onPick: () => {}, onClose: () => {} }))
    await h.flush()
    h.click('📁 D:')
    await h.flush()
    assert.ok(h.allText().includes('📁 .acc-work'))
    useDeferred = true
    // 同一 tick 连点两个动作（重渲染前旧树仍可点）：进 .acc-work（慢）→ 上一级（快）
    h.click('📁 .acc-work')
    h.click('上一级')
    await h.flush() // fetch/json 链路在微任务中建立两个在途请求
    assert.ok(typeof pending[''] === 'function' && typeof pending['D:\\.acc-work'] === 'function', '两个列举均在途')
    pending[''](DRIVES) // 后发的「上一级」先返回
    await h.flush()
    pending['D:\\.acc-work'](ACC_WORK) // 先发的过期响应后到
    await h.flush()
    const out = h.allText()
    assert.ok(out.includes('本机固定盘（点击进入）') && out.includes('📁 C:'), '最终展示=最后一次点击（盘根）')
    assert.ok(!out.includes('r3-data'), '过期响应不得覆盖当前列表')
  } finally {
    h.unmount()
    globalThis.fetch = origFetch
  }
})

test('client V-2: 卸载后 in-flight 响应不再 setState（不重渲染、不抛错）', async () => {
  const h = createHarness()
  const mod = loadClient(h.React)
  let resolveJson
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('sqlite-backup/auth')) return { status: 200, json: async () => ({ ok: true }) } // v0.3.3 auth 通道
    return { status: 200, json: () => new Promise((res) => { resolveJson = res }) }
  }
  try {
    h.mount(h.React.createElement(mod.__test.DirPicker, { onPick: () => {}, onClose: () => {} }))
    await h.flush()
    assert.ok(typeof resolveJson === 'function', '挂载列举在途')
    const before = h.renders()
    h.unmount()
    resolveJson(D_ROOT) // 对话框已关闭，响应才到达
    await h.flush()
    assert.equal(h.renders(), before, '卸载后零重渲染')
  } finally {
    globalThis.fetch = origFetch
  }
})