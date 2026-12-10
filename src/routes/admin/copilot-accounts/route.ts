import { Hono, type Context } from "hono"
import type { ZodType } from "zod"

import {
  getCopilotAccountConfig,
  personalCopilotError,
} from "~/lib/auth/copilot-account-config"
import { copilotAccounts } from "~/lib/auth/copilot-accounts-store"
import {
  cancelPersonalCopilotDeviceAuth,
  deviceAuthOwnerRequest,
  deviceAuthStartRequest,
  pollPersonalCopilotDeviceAuth,
  requireCopilotAccountConfiguration,
  startPersonalCopilotDeviceAuth,
} from "~/services/auth/copilot-device-auth"
import { forwardError } from "~/lib/http/error"
import { HTTPError } from "@copilot-api/runtime/http/http-error"
import {
  getPersonalCopilotUsage,
  invalidateCopilotAccountRuntime,
} from "~/services/copilot/account-runtime"
import { normalizeCopilotUsage } from "~/services/subscription-usage"

export const copilotAccountAdminRoutes = new Hono()

async function parseBody<T>(c: Context, schema: ZodType<T>): Promise<T> {
  const body = await c.req.json<unknown>().catch(() => null)
  const result = schema.safeParse(body)
  if (!result.success) {
    throw personalCopilotError(
      400,
      "invalid_request",
      "The device authorization request is invalid",
    )
  }
  return result.data
}

copilotAccountAdminRoutes.onError(async (error, c) => {
  if (error instanceof HTTPError)
    return c.newResponse(error.response.body, error.response)
  return await forwardError(
    c,
    personalCopilotError(
      503,
      "copilot_accounts_unavailable",
      "GitHub Copilot account management is unavailable",
    ),
  )
})

copilotAccountAdminRoutes.get("/health", async (c) => {
  const { configured, enterpriseDomain, encryptionKey, oauthApp } =
    getCopilotAccountConfig()
  return c.json({
    configured,
    enterpriseDomain,
    oauthApp,
    encryptionReady: Boolean(encryptionKey),
    activeAccounts:
      configured ? await copilotAccounts.countActiveAccounts() : 0,
  })
})

copilotAccountAdminRoutes.get("/", async (c) => {
  requireCopilotAccountConfiguration()
  return c.json({ accounts: await copilotAccounts.listAccounts() })
})

copilotAccountAdminRoutes.post("/device-auth/start", async (c) => {
  const input = await parseBody(c, deviceAuthStartRequest)
  return c.json(await startPersonalCopilotDeviceAuth(input, c.req.raw.signal))
})

copilotAccountAdminRoutes.post("/device-auth/:flowId/poll", async (c) => {
  const { externalUserId } = await parseBody(c, deviceAuthOwnerRequest)
  const result = await pollPersonalCopilotDeviceAuth(
    externalUserId,
    c.req.param("flowId"),
    c.req.raw.signal,
  )
  return c.json(result, result.status === "conflict" ? 409 : 200)
})

copilotAccountAdminRoutes.delete("/device-auth/:flowId", async (c) => {
  const { externalUserId } = await parseBody(c, deviceAuthOwnerRequest)
  cancelPersonalCopilotDeviceAuth(externalUserId, c.req.param("flowId"))
  return c.json({ cancelled: true })
})

copilotAccountAdminRoutes.get("/:accountId/usage", async (c) => {
  requireCopilotAccountConfiguration()
  const usage = await getPersonalCopilotUsage(
    c.req.param("accountId"),
    c.req.raw.signal,
  )
  return c.json(normalizeCopilotUsage(usage))
})

copilotAccountAdminRoutes.delete("/:accountId", async (c) => {
  requireCopilotAccountConfiguration()
  const accountId = c.req.param("accountId")
  const revoked = await copilotAccounts.revokeAccount(
    accountId,
    c.req.query("apiKeyId"),
  )
  if (revoked) invalidateCopilotAccountRuntime(accountId)
  return c.json({ revoked, accountId })
})
