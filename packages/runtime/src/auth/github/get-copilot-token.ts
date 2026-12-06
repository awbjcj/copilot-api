import consola from "consola"

import { getGitHubApiBaseUrl, githubHeaders } from "../../providers/api-config"
import { CopilotUpstreamError } from "../../http/http-error"
import { state, type State } from "../../state"

const COPILOT_TOKEN_REQUEST_TIMEOUT_MS = 15_000

export interface GetCopilotTokenOptions {
  githubToken?: string
  signal?: AbortSignal
  timeoutMs?: number
  runtime?: State
}

export const getCopilotToken = async (options: GetCopilotTokenOptions = {}) => {
  const timeoutMs = options.timeoutMs ?? COPILOT_TOKEN_REQUEST_TIMEOUT_MS
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal =
    options.signal ?
      AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal

  const runtime = options.runtime ?? state
  const response = await fetch(
    `${getGitHubApiBaseUrl(runtime)}/copilot_internal/v2/token`,
    {
      headers: githubHeaders(
        options.githubToken ?
          { ...runtime, githubToken: options.githubToken }
        : runtime,
      ),
      redirect: runtime.enterpriseDomain ? "error" : undefined,
      signal,
    },
  )

  if (!response.ok) {
    if (!runtime.enterpriseDomain) {
      consola.error(
        "Failed to get Copilot token response body",
        await response.clone().text(),
      )
    }

    throw new CopilotUpstreamError("Failed to get Copilot token", response)
  }

  return (await response.json()) as GetCopilotTokenResponse
}

// Trimmed for the sake of simplicity
export interface GetCopilotTokenResponse {
  expires_at: number
  refresh_in: number
  token: string
  // Per-SKU isolated endpoints returned by the token exchange. This is the
  // authoritative routing source for the issued token; `/copilot_internal/user`
  // may advertise a different segmented host (e.g. business vs enterprise).
  endpoints?: {
    api?: string
    proxy?: string
    telemetry?: string
  }
}
