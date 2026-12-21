import { randomUUID } from "node:crypto"
import { z } from "zod"

import { HTTPError } from "@copilot-api/runtime/http/http-error"
import { getOauthAppConfig } from "@copilot-api/runtime/providers/api-config"
import {
  invalidateCopilotAccountRuntime,
  resolvePersonalCopilotApiUrl,
  validatePersonalCopilotToken,
} from "~/services/copilot/account-runtime"
import { state, type State } from "@copilot-api/runtime/state"
import { getCopilotToken } from "@copilot-api/runtime/auth/github/get-copilot-token"
import { getCopilotUsage } from "@copilot-api/runtime/auth/github/get-copilot-usage"

import {
  type CopilotOAuthApp,
  getCopilotAccountConfig,
  personalCopilotError,
} from "~/lib/auth/copilot-account-config"
import {
  copilotAccounts,
  GitHubLoginAlreadyLinkedError,
} from "~/lib/auth/copilot-accounts-store"

const MAX_FLOW_TTL_SECONDS = 900
const MAX_PENDING_FLOWS = 256
// Keep the entire operation inside VSDA's 10-second gateway deadline.
const OPERATION_TIMEOUT_MS = 8_500

const identity = z.string().trim().min(1).max(128)
export const deviceAuthStartRequest = z
  .object({
    externalUserId: identity,
    label: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
export const deviceAuthOwnerRequest = z
  .object({ externalUserId: identity })
  .strict()

const deviceCode = z.object({
  device_code: z.string().min(1).max(1024),
  user_code: z.string().regex(/^[A-Za-z0-9-]{1,40}$/),
  verification_uri: z.string(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive().max(MAX_FLOW_TTL_SECONDS),
})
const accessToken = z.union([
  z.object({ access_token: z.string().regex(/^\S{1,4096}$/) }),
  z.object({
    error: z.string(),
    interval: z.number().int().positive().max(MAX_FLOW_TTL_SECONDS).optional(),
  }),
])
const copilotIdentity = z.object({
  login: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[a-z0-9_-]+$/i),
  copilot_plan: z.string().trim().min(1).max(128),
  endpoints: z.object({ api: z.string() }).optional(),
  chat_enabled: z.boolean().optional(),
  token_based_billing: z.boolean().optional(),
})

type StartRequest = z.infer<typeof deviceAuthStartRequest>
type CompletedAuth = NonNullable<
  Awaited<ReturnType<typeof copilotAccounts.authorize>>
>
type PollResult =
  | { status: "pending" | "slow_down"; interval: number }
  | ({ status: "completed" } & CompletedAuth)
  | {
      status: "expired" | "denied" | "conflict" | "error"
      code: string
      message: string
    }

interface PendingFlow {
  id: string
  label?: string
  domain: string
  oauthApp: CopilotOAuthApp
  expiresAt: number
  deviceCode?: string
  interval: number
  nextPollAt: number
  polling: boolean
}

const pending = new Map<string, PendingFlow>()

export function requireCopilotAccountConfiguration() {
  const config = getCopilotAccountConfig()
  if (!config.enterpriseDomain) {
    throw personalCopilotError(
      503,
      "enterprise_host_required",
      "A GitHub Enterprise hostname is required",
    )
  }
  if (!config.encryptionKey) {
    throw personalCopilotError(
      503,
      "encryption_key_missing",
      "Copilot credential encryption is unavailable",
    )
  }
  if (!config.oauthApp || !config.enabled) {
    throw personalCopilotError(
      503,
      "copilot_provider_unavailable",
      "The GitHub Copilot provider is unavailable",
    )
  }
  return {
    enterpriseDomain: config.enterpriseDomain,
    encryptionKey: config.encryptionKey,
    oauthApp: config.oauthApp,
  }
}

function removeFlow(owner: string, flow: PendingFlow): void {
  if (pending.get(owner) === flow) pending.delete(owner)
}

function pruneExpiredFlows(): void {
  const now = Date.now()
  for (const [owner, flow] of pending) {
    if (now >= flow.expiresAt) removeFlow(owner, flow)
  }
}

async function oauthRequest(
  domain: string,
  oauthApp: CopilotOAuthApp,
  path: string,
  body: Record<string, string>,
  signal: AbortSignal,
) {
  const { headers, clientId } = getOauthAppConfig(oauthApp)
  const response = await fetch("https://" + domain + path, {
    method: "POST",
    headers,
    body: JSON.stringify({ client_id: clientId, ...body }),
    redirect: "error",
    signal,
  })
  if (!response.ok && response.status !== 400) {
    await response.body?.cancel().catch(() => {})
    throw new Error("GitHub OAuth request failed")
  }
  return { response, payload: await response.json() }
}

function operationSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(OPERATION_TIMEOUT_MS)])
}

export async function startPersonalCopilotDeviceAuth(
  input: StartRequest,
  signal: AbortSignal,
) {
  const operation = operationSignal(signal)
  const { enterpriseDomain, oauthApp } = requireCopilotAccountConfiguration()
  pruneExpiredFlows()
  const existing = pending.get(input.externalUserId)
  if (existing && (!existing.deviceCode || existing.polling)) {
    throw personalCopilotError(
      409,
      "device_auth_in_progress",
      "GitHub Enterprise authorization is in progress",
    )
  }
  if (!existing && pending.size >= MAX_PENDING_FLOWS) {
    throw personalCopilotError(
      429,
      "device_auth_limit_reached",
      "Too many device authorizations are in progress",
    )
  }
  const flow: PendingFlow = {
    id: randomUUID(),
    label: input.label,
    domain: enterpriseDomain,
    oauthApp,
    expiresAt: Date.now() + OPERATION_TIMEOUT_MS,
    interval: 0,
    nextPollAt: 0,
    polling: false,
  }
  pending.set(input.externalUserId, flow)
  try {
    const result = await oauthRequest(
      enterpriseDomain,
      oauthApp,
      "/login/device/code",
      {
        scope: getOauthAppConfig(oauthApp).scope,
      },
      operation,
    )
    operation.throwIfAborted()
    const { data, success } = deviceCode.safeParse(result.payload)
    const verificationUri = "https://" + enterpriseDomain + "/login/device"
    if (
      !result.response.ok
      || !success
      || data.verification_uri !== verificationUri
    ) {
      throw personalCopilotError(
        502,
        "invalid_device_auth_response",
        "GitHub Enterprise returned an invalid device authorization",
      )
    }
    if (pending.get(input.externalUserId) !== flow) {
      throw personalCopilotError(
        409,
        "device_auth_replaced",
        "A newer GitHub Enterprise authorization is in progress",
      )
    }
    const expiresIn = Math.min(MAX_FLOW_TTL_SECONDS, data.expires_in)
    flow.deviceCode = data.device_code
    flow.expiresAt = Date.now() + expiresIn * 1000
    flow.interval = data.interval
    flow.nextPollAt = Date.now() + data.interval * 1000
    return {
      flowId: flow.id,
      userCode: data.user_code,
      verificationUri,
      enterpriseDomain,
      expiresIn,
      interval: flow.interval,
    }
  } catch (error) {
    removeFlow(input.externalUserId, flow)
    if (error instanceof HTTPError) throw error
    throw personalCopilotError(
      502,
      "device_auth_unavailable",
      "GitHub Enterprise device authorization is unavailable",
    )
  }
}

function expired(): PollResult {
  return {
    status: "expired",
    code: "device_auth_expired",
    message: "The GitHub Enterprise authorization has expired",
  }
}

export async function pollPersonalCopilotDeviceAuth(
  externalUserId: string,
  flowId: string,
  signal: AbortSignal,
): Promise<PollResult> {
  const operation = operationSignal(signal)
  const config = requireCopilotAccountConfiguration()
  pruneExpiredFlows()
  const flow = pending.get(externalUserId)
  if (!flow || flow.id !== flowId || !flow.deviceCode) return expired()
  if (
    flow.domain !== config.enterpriseDomain
    || flow.oauthApp !== config.oauthApp
  ) {
    removeFlow(externalUserId, flow)
    return expired()
  }
  const current = () =>
    pending.get(externalUserId) === flow && Date.now() < flow.expiresAt
  const now = Date.now()
  if (flow.polling || now < flow.nextPollAt) {
    return {
      status: "pending",
      interval: Math.max(1, Math.ceil((flow.nextPollAt - now) / 1000)),
    }
  }
  flow.polling = true
  flow.nextPollAt = now + flow.interval * 1000
  try {
    const { response, payload } = await oauthRequest(
      flow.domain,
      flow.oauthApp,
      "/login/oauth/access_token",
      {
        device_code: flow.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      },
      operation,
    )
    operation.throwIfAborted()
    const result = accessToken.parse(payload)
    if (!current()) return expired()
    if ("error" in result) {
      switch (result.error) {
        case "authorization_pending":
          return { status: "pending", interval: flow.interval }
        case "slow_down":
          flow.interval = Math.min(
            MAX_FLOW_TTL_SECONDS,
            Math.max(flow.interval + 5, result.interval ?? 0),
          )
          flow.nextPollAt = Date.now() + flow.interval * 1000
          return { status: "slow_down", interval: flow.interval }
        case "expired_token":
          removeFlow(externalUserId, flow)
          return expired()
        case "access_denied":
          removeFlow(externalUserId, flow)
          return {
            status: "denied",
            code: "device_auth_denied",
            message: "The GitHub Enterprise authorization was declined",
          }
        default:
          throw new Error("GitHub OAuth rejected the device authorization")
      }
    }
    if (!response.ok)
      throw new Error("GitHub OAuth rejected the device authorization")

    const runtime: State = {
      accountType: "enterprise",
      enterpriseDomain: flow.domain,
      oauthApp: flow.oauthApp,
      githubToken: result.access_token,
      vsCodeDeviceId: state.vsCodeDeviceId,
      showToken: false,
      verbose: false,
    }
    const usage = copilotIdentity.safeParse(
      await getCopilotUsage(undefined, operation, false, runtime),
    )
    operation.throwIfAborted()
    if (!usage.success || usage.data.chat_enabled === false) {
      throw personalCopilotError(
        403,
        "copilot_account_forbidden",
        "This GitHub Enterprise account has no Copilot entitlement",
      )
    }
    if (!current()) return expired()
    const token =
      flow.oauthApp === "default" ?
        validatePersonalCopilotToken(
          await getCopilotToken({ runtime, signal: operation }),
        )
      : undefined
    operation.throwIfAborted()
    const api = resolvePersonalCopilotApiUrl(
      token?.endpoints?.api ?? usage.data.endpoints?.api,
      flow.domain,
    )
    const completed = await copilotAccounts.authorize(
      {
        externalUserId,
        enterpriseDomain: flow.domain,
        oauthApp: flow.oauthApp,
        githubLogin: usage.data.login,
        githubToken: result.access_token,
        copilotPlan: usage.data.copilot_plan,
        copilotApiUrl: api,
        accountType:
          usage.data.copilot_plan.toLowerCase().includes("business") ?
            "business"
          : "enterprise",
        tokenBasedBilling: usage.data.token_based_billing ?? null,
        label: flow.label,
      },
      config.encryptionKey,
      () => current() && !operation.aborted,
    )
    operation.throwIfAborted()
    if (!completed) return expired()
    removeFlow(externalUserId, flow)
    invalidateCopilotAccountRuntime(completed.account.id)
    return { status: "completed", ...completed }
  } catch (error) {
    const active = current()
    removeFlow(externalUserId, flow)
    if (!active) return expired()
    if (error instanceof GitHubLoginAlreadyLinkedError) {
      return {
        status: "conflict",
        code: "github_login_already_linked",
        message: "This GitHub Enterprise login is already linked",
      }
    }
    if (error instanceof HTTPError) {
      const status = error.response.status
      await error.response.body?.cancel().catch(() => {})
      if (status === 401 || status === 403 || status === 404) {
        return {
          status: "error",
          code: "copilot_account_forbidden",
          message:
            "This GitHub Enterprise account has no active Copilot entitlement",
        }
      }
    }
    return {
      status: "error",
      code: "device_auth_unavailable",
      message: "GitHub Enterprise could not complete device authorization",
    }
  } finally {
    flow.polling = false
  }
}

export function cancelPersonalCopilotDeviceAuth(
  externalUserId: string,
  flowId: string,
): void {
  requireCopilotAccountConfiguration()
  const flow = pending.get(externalUserId)
  if (flow?.id === flowId) removeFlow(externalUserId, flow)
}
