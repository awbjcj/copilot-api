import consola from "consola"

import type { GetCopilotTokenResponse } from "@copilot-api/core/types/oauth"

import { getGitHubApiBaseUrl, githubHeaders } from "../../providers/api-config"
import { CopilotUpstreamError } from "../../http/http-error"
import { state, type State } from "../../state"

export type { GetCopilotTokenResponse } from "@copilot-api/core/types/oauth"

const COPILOT_TOKEN_REQUEST_TIMEOUT_MS = 15_000

export interface GetCopilotTokenOptions {
  githubToken?: string
  signal?: AbortSignal
  timeoutMs?: number
  runtime?: State
  omitErrorBodyLog?: boolean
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
    if (!runtime.enterpriseDomain && !options.omitErrorBodyLog) {
      const errorText = await response.clone().text()
      consola.error("Failed to get Copilot token response body", errorText)
    }

    throw new CopilotUpstreamError("Failed to get Copilot token", response)
  }

  return (await response.json()) as GetCopilotTokenResponse
}
