import type { Context, MiddlewareHandler } from "hono"

import { forwardError } from "../http/error"
import { requestContext } from "../http/request-context"
import { getIsolatedApiKeyId } from "./request-auth"
import { getApiKeyQuotaAdmission } from "./api-key-quota-runtime"
import type { GatewayApiKeyConfig } from "../types/api-key"

async function checkApiKeyQuota(
  c: Context,
  key: GatewayApiKeyConfig,
): Promise<Response | undefined> {
  try {
    const { remainingCostNanos, endMs } = await getApiKeyQuotaAdmission(key)
    if (remainingCostNanos !== 0) return undefined

    if (endMs) {
      const retryAfter = Math.max(1, Math.ceil((endMs - Date.now()) / 1000))
      c.header("Retry-After", String(retryAfter))
    }
    return c.json(
      {
        error: {
          message: "API key spending limit exhausted",
          type: "rate_limit_error",
          code: "api_key_quota_exceeded",
        },
      },
      429,
    )
  } catch (error) {
    return c.json(
      {
        error: {
          message:
            error instanceof Error ?
              error.message
            : "API key quota unavailable",
          type: "service_unavailable",
        },
      },
      503,
    )
  }
}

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

export const apiKeyPolicyMiddleware: MiddlewareHandler = async (c, next) => {
  const key = requestContext.getStore()?.apiKey
  if (
    key?.copilotOnly
    && personalCopilotPaths.get(c.req.path) !== c.req.method
  ) {
    return c.json(
      {
        error: {
          message:
            "Only GitHub Copilot endpoints are available for this API key",
          type: "permission_error",
          code: "provider_not_allowed",
        },
      },
      403,
    )
  }
  if (
    !key?.copilotOnly
    && /^\/usage(?:\/|$)/.test(c.req.path)
    && getIsolatedApiKeyId() !== undefined
  ) {
    return c.json(
      {
        error: {
          message: "Subscription usage is unavailable for isolated API keys",
          type: "permission_error",
        },
      },
      403,
    )
  }
  if (key?.quota && c.req.method === "POST") {
    const rejection = await checkApiKeyQuota(c, key)
    if (rejection) return rejection
  }
  try {
    await next()
  } catch (error) {
    return await forwardError(c, error)
  }
}
