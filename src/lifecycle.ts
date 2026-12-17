// 父进程存活监测（验收缺陷2）：宿主被强杀时 stdio 管道未必及时触发 onclose（备份运行中实测出现孤儿）。
// 这里以 ppid 轮询兜底——属生命周期管理而非调度循环，不违背「无常驻调度器」薄壳约定。

/** signal 0 仅探测存在性：ESRCH=已退出；EPERM=存在但无权限（视为存活）。 */
export function isParentAlive(ppid: number): boolean {
  if (!Number.isInteger(ppid) || ppid <= 0) return false
  try {
    process.kill(ppid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export interface WatchParentOptions {
  onDead: () => void
  /** 存活判定（可注入以便单测）；缺省按启动时 ppid 探测。 */
  alive?: () => boolean
  intervalMs?: number
}

/** 启动监测；返回停止函数。触发一次 onDead 后自动停止。 */
export function watchParent(opts: WatchParentOptions): () => void {
  const ppid = process.ppid
  const alive = opts.alive ?? (() => isParentAlive(ppid))
  const timer = setInterval(() => {
    if (!alive()) {
      stop()
      opts.onDead()
    }
  }, opts.intervalMs ?? 2000)
  // 不阻止进程自然退出（stdio 生命周期仍是主通道）
  timer.unref?.()
  const stop = (): void => clearInterval(timer)
  return stop
}