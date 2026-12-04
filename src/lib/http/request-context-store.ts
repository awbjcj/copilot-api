import { AsyncLocalStorage } from "node:async_hooks"

import type { State } from "../state"
import type { ModelsResponse } from "../types/models"
import type { SubagentMarker } from "./subagent"
import type {
  ApiKeyRateLimitLease,
  GatewayApiKeyConfig,
} from "../types/api-key"
import type { RequestEventObserver } from "../types/gateway-plugins"
import type { RequestTiming } from "../types/token-usage"

export interface RequestContext {
  apiKey?: GatewayApiKeyConfig
  copilotState?: State
  copilotModels?: ModelsResponse
  apiKeyUsageIds?: Set<string>
  rateLimitLease?: ApiKeyRateLimitLease
  traceId: string
  startTime: number
  userAgent: string
  sessionAffinity: string | undefined
  rootSessionId?: string
  isClaudeCode?: boolean
  parentSessionId: string | undefined
  subagent?: SubagentMarker | null
  pluginRequest?: RequestEventObserver
  requestTiming?: RequestTiming
}

const asyncLocalStorage = new AsyncLocalStorage<RequestContext>()

export const requestContext = {
  getStore: () => asyncLocalStorage.getStore(),
  run: <T>(context: RequestContext, callback: () => T) =>
    asyncLocalStorage.run(context, callback),
}
