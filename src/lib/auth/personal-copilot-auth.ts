import type { Context } from "hono"

import { requestContext } from "../http/request-context"
import { getCopilotAccountConfig } from "./copilot-account-config"
import { copilotAccounts } from "./copilot-accounts-store"

const personalCopilotPaths = new Map<string, string>([
  ["/v1/responses", "POST"],
  ["/responses", "POST"],
  ["/v1/messages", "POST"],
  ["/v1/chat/completions", "POST"],
  ["/chat/completions", "POST"],
  ["/v1/models", "GET"],
  ["/models", "GET"],
  ["/v1/embeddings", "POST"],
  ["/embeddings", "POST"],
  ["/usage", "GET"],
  ["/usage/github-copilot", "GET"],
])

export async function authenticatePersonalCopilotKey(
  c: Context,
  bearer: string,
): Promise<string | undefined> {
  if (!getCopilotAccountConfig().configured) {
    return "copilot_upstream_auth_failed"
  }
  const context = requestContext.getStore()
  const key = await copilotAccounts.findApiKey(bearer)
  if (!context || !key) return "personal_copilot_key_invalid"
  if (key.revoked_at_ms !== null || !key.enabled || key.status === "revoked") {
    return "copilot_account_revoked"
  }
  if (key.status !== "active") {
    return "copilot_upstream_auth_failed"
  }
  context.apiKey = {
    id: key.id,
    key: "",
    name: key.label ?? undefined,
    enabled: true,
    allowedModels: ["github-copilot/*"],
    copilotAccountId: key.account_id,
    copilotOnly: true,
  }
  c.header("X-API-Key-Usage-Isolated", "true")
  copilotAccounts.touchApiKey(key.id, key.account_id)
  return undefined
}

export function checkPersonalCopilotPath(c: Context): Response | undefined {
  if (personalCopilotPaths.get(c.req.path) === c.req.method) return undefined
  return c.json(
    {
      error: {
        message: "Only GitHub Copilot endpoints are available for this API key",
        type: "permission_error",
        code: "provider_not_allowed",
      },
    },
    403,
  )
}
