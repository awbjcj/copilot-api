import consola from "consola"

import {
  copilotBaseUrl,
  copilotModelsHeaders,
} from "~/lib/providers/api-config"

import { CopilotUpstreamError } from "~/lib/http/http-error"
import { state, type State } from "~/lib/state"
import type { ModelsResponse } from "~/lib/types/models"

export const getModels = async (runtime: State = state) => {
  consola.info(`Fetching models from ${copilotBaseUrl(runtime)}/models`)
  const response = await fetch(`${copilotBaseUrl(runtime)}/models`, {
    headers: copilotModelsHeaders(runtime),
    redirect: runtime.accountId ? "error" : undefined,
    signal: runtime.accountId ? AbortSignal.timeout(15_000) : undefined,
  })

  if (!response.ok) {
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
