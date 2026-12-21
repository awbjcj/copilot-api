import consola from "consola"

import {
  copilotBaseUrl,
  copilotModelsHeaders,
} from "@copilot-api/runtime/providers/api-config"

import { CopilotUpstreamError } from "@copilot-api/runtime/http/http-error"
import { state, type State } from "@copilot-api/runtime/state"
import type { ModelsResponse } from "@copilot-api/core/types/models"

export const getModels = async (
  runtime: State = state,
  signal?: AbortSignal,
  redactError = false,
) => {
  const url = `${copilotBaseUrl(runtime)}/models`
  if (!redactError) consola.info(`Fetching models from ${url}`)
  const response = await fetch(url, {
    headers: copilotModelsHeaders(runtime),
    redirect: runtime.accountId ? "error" : undefined,
    signal:
      signal ?? (runtime.accountId ? AbortSignal.timeout(15_000) : undefined),
  })

  if (!response.ok) {
    if (redactError) throw new Error("GitHub Copilot models request failed.")
    if (!runtime.accountId) {
      consola.error(
        "Failed to get models response body",
        await response.clone().text(),
      )
    }

    throw new CopilotUpstreamError("Failed to get models", response)
  }

  return (await response.json()) as ModelsResponse
}
