import type { Model } from "@copilot-api/core/types/models"
import { HTTPError } from "@copilot-api/runtime/http/http-error"
import { requestContext, type RequestContext } from "~/lib/http/request-context"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import type { ChatCompletionsPayload } from "~/lib/types/chat-completions"
import type {
  ResponsesPayload,
  ResponsesTransport,
} from "~/lib/types/responses"

type Controls = NonNullable<RequestContext["vsda"]>

function unsupported(message: string): never {
  const controls = requestContext.getStore()?.vsda
  if (controls) controls.adjustment = "unsupported"
  throw new HTTPError(
    message,
    Response.json(
      {
        error: {
          type: "invalid_request_error",
          code: "unsupported_model_control",
          message,
        },
      },
      { status: 400 },
    ),
    { local: true },
  )
}

const levels = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
])
function validateEffort(effort: string | null | undefined, model?: Model) {
  const allowed = model?.capabilities.supports.reasoning_effort
  if (
    effort != null
    && (!levels.has(effort) || (allowed && !allowed.includes(effort)))
  ) {
    unsupported(
      "The selected route does not support this reasoning effort. Select an advertised level.",
    )
  }
}

function outputLimit(controls: Controls, value: number, model?: Model) {
  const limit = model?.capabilities.limits.max_output_tokens
  if (!Number.isSafeInteger(value) || value < 1)
    unsupported("Invalid output token limit.")
  if (limit && Number.isSafeInteger(limit) && limit > 0 && value > limit) {
    controls.adjustment = "output-limit"
    return limit
  }
  return value
}

export function assertVsdaMessagesRoute(route: string, model: string) {
  const controls = requestContext.getStore()?.vsda
  if (
    controls?.nativeMessages
    && (route !== "messages" || controls.nativeModel !== model)
  )
    unsupported(
      "This request requires the negotiated native Messages model. Refresh the catalog or disable the feature.",
    )
}

export function resetVsdaAffinity() {
  const context = requestContext.getStore()
  if (!context?.vsda) return
  delete context.vsda.continuation
  context.sessionAffinity = undefined
}

export function checkVsdaParent(payload: ResponsesPayload) {
  if (requestContext.getStore()?.vsda && payload.previous_response_id != null)
    unsupported(
      "A VSDA client cannot select a response parent. Send the full history.",
    )
}

export function applyVsdaResponsesControls(
  payload: ResponsesPayload,
  model?: Model,
  transport?: ResponsesTransport,
) {
  const controls = requestContext.getStore()?.vsda
  if (!controls) return
  checkVsdaParent(payload)
  const effort = payload.reasoning?.effort
  validateEffort(effort, model)
  if (payload.max_output_tokens != null) {
    payload.max_output_tokens = outputLimit(
      controls,
      payload.max_output_tokens,
      model,
    )
    if (payload.max_output_tokens < 16)
      unsupported("Responses requires at least 16 output tokens.")
  }
  controls.effort = effort ?? undefined
  controls.maxTokens = payload.max_output_tokens ?? undefined
  if (transport) {
    controls.transport =
      transport === "websocket" ? "responses-ws" : "responses-http"
    const summary = payload.reasoning?.summary
    controls.display =
      summary && ["auto", "concise", "detailed"].includes(summary) ?
        summary
      : undefined
  }
}

export function recordVsdaChatControls(
  payload: ChatCompletionsPayload,
  requested?: string,
  model?: Model,
) {
  const controls = requestContext.getStore()?.vsda
  if (!controls) return
  const effort = payload.reasoning_effort
  const original = controls.effort ?? requested
  if (original && original !== effort)
    unsupported(
      "This translated route cannot preserve the requested reasoning effort.",
    )
  validateEffort(effort, model)
  if (payload.max_completion_tokens != null)
    payload.max_completion_tokens = outputLimit(
      controls,
      payload.max_completion_tokens,
      model,
    )
  if (payload.max_tokens != null)
    payload.max_tokens = outputLimit(controls, payload.max_tokens, model)
  controls.transport = "chat"
  controls.effort = effort
  controls.maxTokens =
    payload.max_completion_tokens ?? payload.max_tokens ?? undefined
}

// VSDA resolves model defaults and role limits before this request. Avoid
// applying a second set of defaults or inventing a larger thinking budget.
export function applyVsdaMessagesControls(
  payload: AnthropicMessagesPayload,
  model: Model | undefined,
  allowUpdates: boolean,
) {
  const controls = requestContext.getStore()?.vsda
  if (!controls) return false
  controls.transport = "messages"
  payload.max_tokens = outputLimit(controls, payload.max_tokens, model)
  controls.maxTokens = payload.max_tokens
  const supports = model?.capabilities.supports
  const forced =
    payload.tool_choice?.type === "any" || payload.tool_choice?.type === "tool"
  if (forced && (payload.thinking || payload.output_config?.effort)) {
    if (payload.thinking?.type !== "disabled") delete payload.thinking
    if (payload.output_config) {
      delete payload.output_config.effort
      if (!Object.keys(payload.output_config).length)
        delete payload.output_config
    }
    controls.adjustment = "forced-tool"
  }
  const thinking = payload.thinking
  if (thinking) {
    if (
      !["disabled", "between_tools", "adaptive", "enabled"].includes(
        thinking.type,
      )
    )
      unsupported("Invalid thinking mode.")
    if (thinking.type === "adaptive" && !supports?.adaptive_thinking)
      unsupported("This route does not advertise adaptive thinking.")
    if (thinking.type === "enabled" || thinking.budget_tokens !== undefined) {
      const budget = thinking.budget_tokens
      if (
        thinking.type !== "enabled"
        || budget === undefined
        || !Number.isSafeInteger(budget)
        || budget < (supports?.min_thinking_budget ?? 1024)
        || budget >= payload.max_tokens
        || budget > (supports?.max_thinking_budget ?? Number.MAX_SAFE_INTEGER)
      )
        unsupported("The thinking budget must fit the route and output limit.")
    }
    if (thinking.display !== undefined) {
      if (!["summarized", "omitted", "updates"].includes(thinking.display))
        unsupported("Unsupported thinking display mode.")
      if (
        thinking.display === "updates"
        && (!allowUpdates || thinking.type !== "adaptive")
      ) {
        thinking.display = "summarized"
        controls.adjustment = "display-beta"
      }
    }
  }
  const effort = payload.output_config?.effort
  if (!forced && controls.effort && controls.effort !== effort)
    unsupported("This route cannot preserve the requested reasoning effort.")
  validateEffort(effort, model)
  controls.thinking = thinking?.type
  controls.display = thinking?.display
  controls.effort = effort
  return true
}
