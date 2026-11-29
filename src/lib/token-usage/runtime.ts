import { registerProcessCleanup } from "~/lib/process-cleanup"
import { getSqliteDbPath } from "~/lib/storage/paths"
import { isSqliteRuntimeSupported } from "~/lib/storage/sqlite"

import { UsageWorker } from "./worker-client"

let worker: UsageWorker | undefined
let closing: Promise<void> | undefined
let closingWorker = false

const shutdownHooks = new Set<() => void | Promise<void>>()
const resetHooks = new Set<() => void>()

export function isTokenUsageStorageEnabled(): boolean {
  return isSqliteRuntimeSupported()
}

export function isUsageStoreClosing(): boolean {
  return closing !== undefined
}

export function isUsageWorkerFailed(): boolean {
  return worker?.failed === true
}

export function getUsageWorker(): UsageWorker {
  if (closingWorker) throw new Error("SQLite usage store is closing")
  if (!worker) {
    worker = new UsageWorker(getSqliteDbPath())
    registerProcessCleanup(closeUsageStore)
  }
  return worker
}

export function registerUsageStoreShutdownHook(
  hook: () => void | Promise<void>,
): void {
  shutdownHooks.add(hook)
}

export function registerUsageStoreResetHook(hook: () => void): void {
  resetHooks.add(hook)
}

export function closeUsageStore(): Promise<void> {
  closing ??= (async () => {
    for (const hook of shutdownHooks) {
      await hook()
    }

    const current = worker
    // Settlements can still enqueue writes while the poll and worker drain.
    if (current) await current.waitForIdle()
    closingWorker = true
    try {
      await current?.execute("closeUsageDatabase")
    } finally {
      worker = undefined
      for (const hook of resetHooks) {
        hook()
      }
      await current?.terminate()
    }
  })().finally(() => {
    closingWorker = false
    closing = undefined
  })
  return closing
}
