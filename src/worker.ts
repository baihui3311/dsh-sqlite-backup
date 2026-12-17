import { parentPort, workerData } from 'node:worker_threads'
import { runScan } from './engine/scan.js'
import { runBackupItem, type BackupItemPayload } from './engine/backup.js'
import { restorePlan, restoreExecute, verifyBackup } from './engine/restore.js'
import { probeReadOnly, schemaSummary } from './engine/sqlite.js'
import { toErr } from './util.js'

const post = (msg: unknown): void => {
  parentPort?.postMessage(msg)
}

interface WorkerData {
  op: 'scan' | 'backup' | 'restore-plan' | 'restore' | 'verify' | 'db-info'
  id: string
  payload: Record<string, unknown>
}

// v3.1 §15.1：scan 的取消消息监听必须在 main() 启动前注册（防极早 cancel 消息丢失）；
// 收到 cancel 置共享标志，runScan 经 isCancelled 检查点协作退出。close() 时机不变。
const cancelFlag = { canceled: false }
if ((workerData as WorkerData).op === 'scan') {
  parentPort?.on('message', (msg: { type?: string }) => {
    if (msg && msg.type === 'cancel') cancelFlag.canceled = true
  })
}

async function main(): Promise<void> {
  const { op, id, payload } = workerData as WorkerData
  try {
    if (op === 'scan') {
      const summary = await runScan(payload as never, post, () => cancelFlag.canceled)
      post({ type: 'done', kind: 'scan', id, summary, canceled: Boolean(summary.canceled) })
    } else if (op === 'backup') {
      const items = (payload as { items: BackupItemPayload[] }).items
      for (const item of items) {
        const result = await runBackupItem(item, post)
        post({ type: 'item-done', kind: 'backup', run_id: id, item: result })
      }
      post({ type: 'done', kind: 'backup', id })
    } else if (op === 'restore-plan') {
      const result = await restorePlan(payload as never, post)
      post({ type: 'done', kind: 'restore-plan', id, result })
    } else if (op === 'restore') {
      const result = await restoreExecute(payload as never, post)
      post({ type: 'done', kind: 'restore', id, result })
    } else if (op === 'verify') {
      const result = await verifyBackup(payload as never)
      post({ type: 'done', kind: 'verify', id, result })
    } else if (op === 'db-info') {
      // I-6：quick_check/schema 读取在 Worker 内执行，不阻塞主线程协议面
      const p = (payload as { path: string }).path
      const probe = probeReadOnly(p)
      const schema = probe ? schemaSummary(p) : null
      post({ type: 'done', kind: 'db-info', id, result: { probe, schema } })
    } else {
      post({ type: 'error', kind: op, id, error: { code: 'bad_op', message: `未知操作 ${op}` } })
    }
  } catch (e) {
    post({ type: 'error', kind: op, id, error: toErr(e) })
  }
}

void main().finally(() => {
  // 操作完成即终止回收（请求作用域 Worker）
  parentPort?.close()
})