import { readSelectedGitHubToken } from "@copilot-api/runtime/auth/copilot-accounts"
import { usesSharedOAuth } from "@copilot-api/runtime/auth/shared-oauth"
import consola from "consola"
import { Hono } from "hono"

import { forwardError } from "~/lib/http/error"
import {
  getPersonalCopilotUsage,
  getRequestPersonalCopilotAccount,
} from "~/services/copilot/account-runtime"
import { getCopilotUsage } from "@copilot-api/runtime/auth/github/get-copilot-usage"
import { getSubscriptionUsage } from "~/services/subscription-usage"

export const usageRoute = new Hono()

usageRoute.get("/:provider", async (c) => {
  const provider = c.req.param("provider")
  c.header("Cache-Control", "no-store")
  if (
    provider !== "codex"
    && provider !== "xai"
    && provider !== "github-copilot"
    && provider !== "opencode-go"
  ) {
    return c.json({ error: "Unsupported subscription provider" }, 404)
  }
  try {
    const usage = await getSubscriptionUsage(provider, c.req.raw.signal)
    return usage ?
        c.json(usage)
      : c.json({ error: "Subscription account is not available" }, 404)
  } catch (error) {
    if (getRequestPersonalCopilotAccount()) return await forwardError(c, error)
    return c.json({ error: "Failed to fetch subscription usage" }, 502)
  }
})

usageRoute.get("/", async (c) => {
  c.header("Cache-Control", "no-store")
  try {
    const account = getRequestPersonalCopilotAccount()
    if (account) {
      return c.json(
        await getPersonalCopilotUsage(
          account.id,
          c.req.raw.signal,
          account.keyId,
        ),
      )
    }
    const shared = usesSharedOAuth()
    const token = shared ? await readSelectedGitHubToken() : undefined
    if (token === null) return c.json(null)
    const signal =
      shared ?
        AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(15_000)])
      : c.req.raw.signal
    const usage = await getCopilotUsage(token, signal, shared)
    return c.json(usage)
  } catch (error) {
    if (getRequestPersonalCopilotAccount()) return await forwardError(c, error)
    consola.error("Error fetching Copilot usage:", error)
    return c.json({ error: "Failed to fetch Copilot usage" }, 502)
  }
})
