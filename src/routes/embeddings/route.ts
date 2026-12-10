import { Hono } from "hono"

import { findEndpointModel } from "~/lib/catalog/models"
import { requestContext } from "@copilot-api/runtime/http/request-context-store"
import {
  assertPersonalCopilotModelAvailable,
  resolveRequestCopilotModels,
} from "~/services/copilot/account-runtime"
import { forwardError } from "~/lib/http/error"
import { createCopilotTokenUsageRecorder } from "~/lib/token-usage"
import {
  createEmbeddings,
  type EmbeddingRequest,
} from "~/services/copilot/create-embeddings"

export const embeddingRoutes = new Hono()

embeddingRoutes.post("/", async (c) => {
  try {
    const paylod = await c.req.json<EmbeddingRequest>()
    if (requestContext.getStore()?.apiKey?.copilotOnly) {
      await resolveRequestCopilotModels()
      const selected = findEndpointModel(paylod.model)
      assertPersonalCopilotModelAvailable(selected)
      if (selected) paylod.model = selected.id
    }
    const response = await createEmbeddings(paylod)
    const recordUsage = createCopilotTokenUsageRecorder({
      endpoint: "embeddings",
      model: paylod.model,
    })

    recordUsage({
      input_tokens: response.usage.prompt_tokens,
      output_tokens: 0,
    })

    return c.json(response)
  } catch (error) {
    return await forwardError(c, error)
  }
})
