import { state } from "~/lib/state"
import { logUser, setupCopilotToken } from "~/lib/auth/token"
import { cacheModels } from "~/services/copilot/models-cache"
import {
  cacheMacMachineId,
  cacheVSCodeVersion,
  cacheVsCodeSessionId,
  cacheVsCodeDeviceId,
} from "~/services/vscode-env"

let clientEnv: Promise<void> | undefined

export function ensureSharedCopilotClientEnv(): Promise<void> {
  clientEnv ??= (async () => {
    await cacheVSCodeVersion()
    cacheMacMachineId()
    cacheVsCodeSessionId()
    await cacheVsCodeDeviceId()
  })().catch((error: unknown) => {
    clientEnv = undefined
    throw error
  })
  return clientEnv
}

export async function setupCopilotRuntime(githubToken: string): Promise<void> {
  state.githubToken = githubToken
  await logUser()
  await ensureSharedCopilotClientEnv()
  await setupCopilotToken()
  await cacheModels()
}
