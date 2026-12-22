// v0.3.3 宿主工具执行形态自适应回归（真机复现发现：打包版宿主 execute 为 batch 形态，
// 单调用形态抛 ToolBatchExecutionError / TypeError reading 'map'）。
// mock ctx 按 selectRoot 有无模拟两版宿主（打包版独有该方法），锁死两种形态的输入构造与结果提取。
import test from 'node:test'
import assert from 'node:assert/strict'
import { detectExecuteShape, executeHostTool } from '../dist/glue/host-tool.js'

function singleCtx(exec) {
  return { tools: { execute: exec } }
}

function batchCtx(exec) {
  return { tools: { selectRoot: () => ({}), execute: exec } }
}

test('host-tool: single 形态宿主（monorepo）——对象 arguments 原样透传，signal/agent 保留', async () => {
  const ctx = singleCtx(async (input) => {
    assert.equal(input.callId, 'sqlite-backup-x-1')
    assert.equal(input.name, 'mcp__sqlite_backup__list_tasks')
    assert.deepEqual(input.arguments, { include_disabled: true })
    assert.ok(input.signal instanceof AbortSignal)
    assert.equal(input.agent, 'agent-1')
    return { isError: false, value: { content: [{ type: 'text', text: '{"ok":true}' }] }, content: [] }
  })
  assert.equal(detectExecuteShape(ctx), 'single')
  const r = await executeHostTool(ctx, { callId: 'sqlite-backup-x-1', name: 'mcp__sqlite_backup__list_tasks', args: { include_disabled: true }, signal: new AbortController().signal, agent: 'agent-1' })
  assert.equal(r.isError, false)
})

test('host-tool: batch 形态宿主（打包版）——calls 数组 + JSON 字符串 arguments，结果从 results[0].result 提取', async () => {
  const seen = []
  const ctx = batchCtx(async (input) => {
    seen.push(input)
    assert.equal(input.signal, undefined, '面板无显式 signal 时 batch 输入不带该键也可（undefined）')
    return { results: [{ callId: input.calls[0].id, result: { isError: false, value: { content: [{ type: 'text', text: '{"ok":true,"total":3}' }] }, content: [{ type: 'text', text: '{"ok":true,"total":3}' }] } }], concluded: false }
  })
  assert.equal(detectExecuteShape(ctx), 'batch')
  const r = await executeHostTool(ctx, { callId: 'sqlite-backup-x-2', name: 'mcp__sqlite_backup__list_databases', args: { status: 'ok' } })
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].calls, [{ id: 'sqlite-backup-x-2', name: 'mcp__sqlite_backup__list_databases', arguments: '{"status":"ok"}' }], 'batch 输入：arguments 必须是 JSON 字符串')
  assert.equal('callId' in seen[0], false, 'batch 输入不得携带单调用形态字段')
  assert.equal(r.isError, false)
  assert.deepEqual(r.value, { content: [{ type: 'text', text: '{"ok":true,"total":3}' }] })
})

test('host-tool: batch 形态 agent 透传 + 空 results 归一 tool_error', async () => {
  const ctx = batchCtx(async (input) => {
    assert.equal(input.agent, 'inv-agent')
    return { results: [], concluded: false }
  })
  const r = await executeHostTool(ctx, { callId: 'x', name: 't', args: {}, agent: 'inv-agent' })
  assert.equal(r.isError, true)
  const text = (r.content ?? []).map((b) => b.text ?? '').join('')
  assert.ok(text.includes('tool_error'), '归一 tool_error 结构化错误')
})

test('host-tool: 探测失败保守回退 single（tools 读取抛错时不误入 batch）', () => {
  const ctx = { get tools() { throw new Error('service unavailable') } }
  assert.equal(detectExecuteShape(ctx), 'single')
})
