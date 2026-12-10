import { getCopilotCredentialEncryptionKey } from "./credential-crypto"
import { isGitHubCopilotEnabled } from "@copilot-api/runtime/providers/github-copilot-provider"
import { HTTPError } from "@copilot-api/runtime/http/http-error"

export type CopilotOAuthApp = "default" | "opencode"

export function normalizePersonalEnterpriseDomain(
  value?: string,
): string | null {
  const raw = value?.trim()
  if (!raw) return null
  try {
    const url = new URL(raw.includes("://") ? raw : "https://" + raw)
    const host = url.hostname.toLowerCase()
    return (
        url.protocol === "https:"
          && !url.port
          && !url.username
          && !url.password
          && url.pathname === "/"
          && !url.search
          && !url.hash
          && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)
          && host !== "github.com"
      ) ?
        host
      : null
  } catch {
    return null
  }
}

export function getCopilotAccountConfig() {
  const enterpriseDomain = normalizePersonalEnterpriseDomain(
    process.env.COPILOT_API_ENTERPRISE_URL,
  )
  const encryptionKey = getCopilotCredentialEncryptionKey()
  const value = process.env.COPILOT_API_OAUTH_APP?.trim()
  const oauthApp =
    value === "opencode" ? "opencode"
    : !value ? "default"
    : null
  const enabled = isGitHubCopilotEnabled()
  return {
    enterpriseDomain,
    encryptionKey,
    oauthApp,
    enabled,
    configured: Boolean(
      enterpriseDomain && encryptionKey && oauthApp && enabled,
    ),
  } as const
}

export function personalCopilotError(
  status: number,
  code: string,
  message: string,
): HTTPError {
  const type =
    status === 401 ? "authentication_error"
    : status === 403 ? "permission_error"
    : status === 429 || status === 402 ? "rate_limit_error"
    : status >= 500 ? "service_unavailable"
    : "invalid_request_error"
  return new HTTPError(
    message,
    Response.json({ error: { type, code, message } }, { status }),
  )
}
