import { setPluginRequestActualModel } from "~/lib/http/request-context"
import {
  copilotHeaders,
  copilotBaseUrl,
} from "@copilot-api/runtime/providers/api-config"
import { CopilotUpstreamError } from "@copilot-api/runtime/http/http-error"
import { withRequestCopilotState } from "~/services/copilot/account-runtime"
import { setRequestUpstreamQuotaTarget } from "~/lib/providers/upstream-quota-cooldown"
import { observeCopilotHttpQuota } from "~/services/copilot/runtime"

export const createEmbeddings = async (payload: EmbeddingRequest) => {
  setRequestUpstreamQuotaTarget(payload.model)
  return await withRequestCopilotState(async (runtime) => {
    if (!runtime.copilotToken) throw new Error("Copilot token not found")

    setPluginRequestActualModel(payload.model, undefined, "embeddings")
    const response = await fetch(`${copilotBaseUrl(runtime)}/embeddings`, {
      method: "POST",
      headers: copilotHeaders(runtime),
      redirect: runtime.accountId ? "error" : undefined,
      body: JSON.stringify(payload),
    })

    if (!response.ok) {
      if (!runtime.accountId) {
        await observeCopilotHttpQuota(response, payload.model)
      }
      throw new CopilotUpstreamError("Failed to create embeddings", response)
    }

    return (await response.json()) as EmbeddingResponse
  })
}

export interface EmbeddingRequest {
  input: Array<string>
  model: string
}

export interface Embedding {
  object: string
  embedding: Array<number>
  index: number
}

export interface EmbeddingResponse {
  object: string
  data: Array<Embedding>
  model: string
  usage: {
    prompt_tokens: number
    total_tokens: number
  }
}
