import { z } from "zod"

import {
  copilotAccounts,
  type CopilotAccountRow,
} from "~/lib/auth/copilot-accounts-store"
import {
  getCopilotAccountConfig,
  personalCopilotError,
} from "~/lib/auth/copilot-account-config"
import { decryptCopilotCredential } from "~/lib/auth/credential-crypto"
import {
  CopilotUpstreamError,
  HTTPError,
} from "@copilot-api/runtime/http/http-error"
import { requestContext } from "@copilot-api/runtime/http/request-context-store"
import { registerProcessCleanup } from "~/lib/process-cleanup"
import { state, type State } from "@copilot-api/runtime/state"
import type { Model, ModelsResponse } from "@copilot-api/core/types/models"
import { getModels } from "~/services/copilot/get-models"
import {
  getCopilotToken,
  type GetCopilotTokenResponse,
} from "@copilot-api/runtime/auth/github/get-copilot-token"
import { getCopilotUsage } from "@copilot-api/runtime/auth/github/get-copilot-usage"
import {
  ensureSharedCopilotClientEnv,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"
import { evictAccountWebSockets } from "~/services/responses-websocket"

const MAX_ACCOUNTS = 500
const IDLE_TTL_MS = 30 * 60_000
const MODEL_TTL_MS = 10 * 60_000
const TOKEN_REFRESH_MARGIN_MS = 60_000

interface RuntimeEntry {
  revision: string
  touchedAt: number
  token?: { runtime: State; expiresAt: number }
  refresh?: Promise<State>
  models?: { result: ModelsResponse; expiresAt: number }
  discovery?: Promise<ModelsResponse>
}

const runtimes = new Map<string, RuntimeEntry>()
let expiryTimer: ReturnType<typeof setTimeout> | undefined

export function invalidateCopilotAccountRuntime(accountId: string): void {
  runtimes.delete(accountId)
  evictAccountWebSockets(accountId)
}

registerProcessCleanup(() => {
  if (expiryTimer) clearTimeout(expiryTimer)
  expiryTimer = undefined
  for (const id of runtimes.keys()) invalidateCopilotAccountRuntime(id)
})

function scheduleIdleEviction(): void {
  if (expiryTimer || runtimes.size === 0) return
  const oldest = runtimes.values().next().value
  if (!oldest) return
  expiryTimer = setTimeout(
    () => {
      expiryTimer = undefined
      const cutoff = Date.now() - IDLE_TTL_MS
      for (const [id, entry] of runtimes) {
        if (entry.touchedAt > cutoff) break
        invalidateCopilotAccountRuntime(id)
      }
      scheduleIdleEviction()
    },
    Math.max(1, oldest.touchedAt + IDLE_TTL_MS - Date.now()),
  )
  expiryTimer.unref()
}

function getRuntimeEntry(account: CopilotAccountRow): RuntimeEntry {
  const previous = runtimes.get(account.id)
  const revision = account.encrypted_github_token
  if (previous && previous.revision !== revision) {
    invalidateCopilotAccountRuntime(account.id)
  }
  const entry =
    previous?.revision === revision ? previous : { revision, touchedAt: 0 }
  entry.touchedAt = Date.now()
  runtimes.delete(account.id)
  runtimes.set(account.id, entry)
  if (runtimes.size > MAX_ACCOUNTS) {
    const oldest = runtimes.keys().next().value
    if (oldest) invalidateCopilotAccountRuntime(oldest)
  }
  scheduleIdleEviction()
  return entry
}

function unavailable(
  status = 401,
  code = "copilot_upstream_auth_failed",
): HTTPError {
  return personalCopilotError(
    status,
    code,
    "Personal GitHub Copilot authorization is unavailable",
  )
}

async function requireAccount(
  accountId: string,
  keyId?: string,
): Promise<CopilotAccountRow> {
  const account = await copilotAccounts.getAccount(accountId, keyId)
  if (!account || account.status === "revoked") {
    throw unavailable(401, "copilot_account_revoked")
  }
  const config = getCopilotAccountConfig()
  if (
    account.status !== "active"
    || !config.configured
    || config.enterpriseDomain !== account.enterprise_domain
  ) {
    throw unavailable()
  }
  return account
}

async function requireCurrentGrant(
  account: CopilotAccountRow,
  keyId?: string,
): Promise<void> {
  const current = await requireAccount(account.id, keyId)
  if (current.encrypted_github_token !== account.encrypted_github_token) {
    throw unavailable(401, "copilot_account_revoked")
  }
}

async function markAuthFailed(account: CopilotAccountRow): Promise<void> {
  if (await copilotAccounts.markAuthError(account)) {
    invalidateCopilotAccountRuntime(account.id)
  }
}

export function resolvePersonalCopilotApiUrl(
  value: string | null | undefined,
  enterpriseDomain: string,
): string {
  const fallback = "https://copilot-api." + enterpriseDomain
  if (value == null) return fallback

  try {
    const url = new URL(value)
    if (
      url.protocol === "https:"
      && !url.username
      && !url.password
      && !url.port
      && url.pathname === "/"
      && !url.search
      && !url.hash
      && url.hostname.endsWith("." + enterpriseDomain)
    )
      return url.origin
  } catch {
    // The upstream endpoint is untrusted until its origin is validated.
  }
  throw personalCopilotError(
    502,
    "copilot_upstream_unavailable",
    "GitHub Copilot returned an invalid API endpoint",
  )
}

export function validatePersonalCopilotToken(
  value: GetCopilotTokenResponse,
): GetCopilotTokenResponse {
  if (
    !value
    || typeof value.token !== "string"
    || !value.token
    || /\s/.test(value.token)
    || !Number.isFinite(value.expires_at)
    || value.expires_at * 1000 <= Date.now()
  ) {
    throw personalCopilotError(
      502,
      "copilot_upstream_unavailable",
      "GitHub Copilot returned an invalid session token",
    )
  }
  return value
}

function accountCredentials(account: CopilotAccountRow): State {
  const key = getCopilotAccountConfig().encryptionKey
  if (!key) throw unavailable()
  let githubToken: string
  try {
    githubToken = decryptCopilotCredential(
      account.encrypted_github_token,
      key,
      account.id,
      account.enterprise_domain,
    )
  } catch {
    throw unavailable()
  }
  return {
    accountId: account.id,
    enterpriseDomain: account.enterprise_domain,
    oauthApp: account.oauth_app,
    githubToken,
    accountType: account.account_type,
    userName: account.github_login,
    tokenBasedBilling:
      account.token_based_billing == null ?
        undefined
      : Boolean(account.token_based_billing),
    copilotApiUrl: resolvePersonalCopilotApiUrl(
      account.copilot_api_url,
      account.enterprise_domain,
    ),
    vsCodeVersion: state.vsCodeVersion,
    vsCodeDeviceId: state.vsCodeDeviceId,
    macMachineId: state.macMachineId,
    vsCodeSessionId: state.vsCodeSessionId,
    verbose: false,
    showToken: false,
  }
}

export async function resolveRequestCopilotState(): Promise<State> {
  const context = requestContext.getStore()
  const key = context?.apiKey
  if (!key?.copilotOnly) return await resolveCopilotRequestRuntime()
  if (!key.copilotAccountId) throw unavailable()
  const account = await requireAccount(key.copilotAccountId, key.id)
  const runtime = await loadAccountRuntime(account)
  await requireCurrentGrant(account, key.id)
  if (context) context.copilotState = runtime
  return runtime
}

async function loadAccountRuntime(account: CopilotAccountRow): Promise<State> {
  const entry = getRuntimeEntry(account)
  if (
    entry.token
    && entry.token.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()
  ) {
    return entry.token.runtime
  }
  entry.refresh ??= refreshAccountRuntime(account, entry).finally(() => {
    entry.refresh = undefined
  })
  return entry.refresh
}

async function refreshAccountRuntime(
  account: CopilotAccountRow,
  entry: RuntimeEntry,
): Promise<State> {
  try {
    await ensureSharedCopilotClientEnv()
    await requireCurrentGrant(account)
    const base = accountCredentials(account)
    const token =
      account.oauth_app === "opencode" ?
        undefined
      : validatePersonalCopilotToken(await getCopilotToken({ runtime: base }))
    const runtime = Object.freeze({
      ...base,
      copilotToken: token?.token ?? base.githubToken,
      copilotApiUrl:
        token?.endpoints?.api == null ?
          base.copilotApiUrl
        : resolvePersonalCopilotApiUrl(
            token.endpoints.api,
            account.enterprise_domain,
          ),
    })
    await requireCurrentGrant(account)
    entry.token = {
      runtime,
      expiresAt: token ? token.expires_at * 1000 : Infinity,
    }
    return runtime
  } catch (error) {
    if (!(error instanceof CopilotUpstreamError)) throw error
    await error.response.body?.cancel().catch(() => {})
    if (error.response.status === 401 || error.response.status === 403) {
      await markAuthFailed(account)
      throw unavailable()
    }
    throw personalCopilotError(
      502,
      "copilot_upstream_unavailable",
      "GitHub Copilot could not issue a session token",
    )
  }
}

export async function withRequestCopilotState<T>(
  action: (runtime: State) => Promise<T>,
): Promise<T> {
  const runtime = await resolveRequestCopilotState()
  const key = requestContext.getStore()?.apiKey
  if (!runtime.accountId || !key?.copilotOnly) return action(runtime)
  const account = await requireAccount(runtime.accountId, key.id)
  try {
    return await action(runtime)
  } catch (error) {
    if (!(error instanceof CopilotUpstreamError)) throw error
    const status = error.response.status
    if (status !== 401 || runtime.oauthApp === "opencode") {
      return await throwPersonalUpstreamError(account, error)
    }
    await error.response.body?.cancel().catch(() => {})
    const entry = runtimes.get(account.id)
    if (entry?.token?.runtime === runtime) {
      entry.token = undefined
      evictAccountWebSockets(account.id)
    }
    const replacement = await resolveRequestCopilotState()
    try {
      return await action(replacement)
    } catch (retryError) {
      return await throwPersonalUpstreamError(account, retryError)
    }
  }
}

async function throwPersonalUpstreamError(
  account: CopilotAccountRow,
  error: unknown,
): Promise<never> {
  if (!(error instanceof CopilotUpstreamError)) throw error
  const status = error.response.status
  const retryAfter = error.response.headers.get("retry-after")
  await error.response.body?.cancel().catch(() => {})
  if (status === 401 || status === 403) {
    await markAuthFailed(account)
    throw unavailable(
      status,
      status === 403 ?
        "copilot_account_forbidden"
      : "copilot_upstream_auth_failed",
    )
  }
  if (status === 402 || status === 429) {
    const safe = personalCopilotError(
      status,
      "personal_copilot_quota_exhausted",
      "GitHub Copilot quota is unavailable",
    )
    if (retryAfter && /^\d+$/.test(retryAfter))
      safe.response.headers.set("retry-after", retryAfter)
    throw safe
  }
  throw personalCopilotError(
    status >= 400 ? status : 502,
    "copilot_upstream_unavailable",
    "GitHub Copilot could not complete the request",
  )
}

const modelSchema = z.object({
  id: z.string().min(1),
  name: z.string().default(""),
  object: z.string().default("model"),
  preview: z.boolean().default(false),
  vendor: z.string().default("GitHub Copilot"),
  version: z.string().default(""),
  model_picker_enabled: z.boolean().default(false),
  policy: z
    .object({ state: z.string(), terms: z.string().default("") })
    .optional(),
  capabilities: z.object({
    type: z.string(),
    family: z.string().default(""),
    object: z.string().default("model_capabilities"),
    tokenizer: z.string().default(""),
    limits: z
      .object({
        max_context_window_tokens: z.number().optional(),
        max_output_tokens: z.number().optional(),
        max_prompt_tokens: z.number().optional(),
        max_inputs: z.number().optional(),
        vision: z
          .object({
            max_prompt_image_size: z.number().optional(),
            max_prompt_images: z.number().optional(),
            supported_media_types: z.array(z.string()).optional(),
          })
          .optional(),
      })
      .default({}),
    supports: z
      .object({
        max_thinking_budget: z.number().optional(),
        min_thinking_budget: z.number().optional(),
        tool_calls: z.boolean().optional(),
        parallel_tool_calls: z.boolean().optional(),
        dimensions: z.boolean().optional(),
        streaming: z.boolean().optional(),
        structured_outputs: z.boolean().optional(),
        vision: z.boolean().optional(),
        adaptive_thinking: z.boolean().optional(),
        reasoning_effort: z.array(z.string()).optional(),
      })
      .default({}),
  }),
  supported_endpoints: z.array(z.string()).optional(),
})

function filterAccountModels(raw: ModelsResponse): ModelsResponse {
  if (!raw || !Array.isArray(raw.data)) {
    throw personalCopilotError(
      502,
      "copilot_upstream_unavailable",
      "GitHub Copilot returned an invalid model catalog",
    )
  }
  const data: Array<Model> = []
  for (const value of raw.data as Array<unknown>) {
    const { success, data: model } = modelSchema.safeParse(value)
    if (
      success
      && model.policy?.state !== "disabled"
      && (model.model_picker_enabled
        || model.capabilities.type === "embeddings")
    ) {
      data.push(model)
    }
  }
  return { data, object: "list" }
}

export function assertPersonalCopilotModelAvailable(
  model: Model | undefined,
): void {
  if (!model && requestContext.getStore()?.apiKey?.copilotOnly) {
    throw personalCopilotError(
      403,
      "model_not_allowed",
      "This model is unavailable on your GitHub Copilot account",
    )
  }
}

export async function resolveRequestCopilotModels(): Promise<
  ModelsResponse | undefined
> {
  const context = requestContext.getStore()
  const key = context?.apiKey
  if (!key?.copilotOnly) return (await resolveCopilotRequestRuntime()).models
  if (!key.copilotAccountId) throw unavailable()
  const account = await requireAccount(key.copilotAccountId, key.id)
  const entry = getRuntimeEntry(account)
  let result: ModelsResponse
  if (entry.models && entry.models.expiresAt > Date.now()) {
    result = entry.models.result
  } else {
    entry.discovery ??= withRequestCopilotState(getModels)
      .then((raw) => {
        const result = filterAccountModels(raw)
        entry.models = { result, expiresAt: Date.now() + MODEL_TTL_MS }
        return result
      })
      .finally(() => {
        entry.discovery = undefined
      })
    result = await entry.discovery
  }
  await requireCurrentGrant(account, key.id)
  if (context) context.copilotModels = result
  return result
}

export async function getPersonalCopilotUsage(
  accountId: string,
  signal?: AbortSignal,
  keyId?: string,
) {
  const account = await requireAccount(accountId, keyId)
  const runtime = accountCredentials(account)
  const timeout = AbortSignal.timeout(15_000)
  try {
    const usage = await getCopilotUsage(
      undefined,
      signal ? AbortSignal.any([signal, timeout]) : timeout,
      false,
      runtime,
    )
    await requireCurrentGrant(account, keyId)
    return usage
  } catch (error) {
    if (error instanceof CopilotUpstreamError) {
      return await throwPersonalUpstreamError(account, error)
    }
    throw error
  }
}

export function getRequestPersonalCopilotAccount() {
  const key = requestContext.getStore()?.apiKey
  return key?.copilotOnly && key.copilotAccountId ?
      { id: key.copilotAccountId, keyId: key.id }
    : null
}
