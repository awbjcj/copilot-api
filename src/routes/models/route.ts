import { Hono } from "hono"

import { requestContext } from "@copilot-api/runtime/http/request-context-store"
import {
  createModelListResponse,
  getPersonalCopilotModelRecords,
} from "./model-discovery"

import { isClaudeUserAgent } from "~/lib/catalog/claude-models"
import { forwardError } from "~/lib/http/error"
import { handleClaudeModels } from "~/routes/models/claude-models"
import { isCodexUserAgent, isOpencodeUserAgent } from "~/lib/cli/user-agent"
import { handleCodexModels } from "~/routes/models/codex-models"
import { handleDefaultModels } from "~/routes/models/default-models"
import { handleOpencodeModels } from "~/routes/models/opencode-models"

export const modelRoutes = new Hono()

modelRoutes.get("/", async (c) => {
  try {
    c.header("Vary", "x-vsda-protocol", { append: true })
    if (requestContext.getStore()?.vsda)
      c.header("Cache-Control", "private, max-age=60")
    if (requestContext.getStore()?.apiKey?.copilotOnly) {
      c.header("Cache-Control", "no-store")
      return createModelListResponse(c, await getPersonalCopilotModelRecords())
    }
    const userAgent = c.req.header("user-agent")
    if (isOpencodeUserAgent(userAgent)) return await handleOpencodeModels(c)
    if (isCodexUserAgent(userAgent)) return await handleCodexModels(c)
    if (isClaudeUserAgent(userAgent)) return await handleClaudeModels(c)
    return await handleDefaultModels(c)
  } catch (error) {
    return await forwardError(c, error)
  }
})
