import type { MiddlewareHandler } from "hono"

import {
  requestContext,
  resolveTraceId,
  type RequestContext,
} from "./request-context"
import { resolveSubagentMarker } from "@copilot-api/runtime/http/subagent"
import {
  getRootSessionIdFromHeaders,
  getSessionAffinityFromHeaders,
} from "../utils"

export const traceIdMiddleware: MiddlewareHandler = async (c, next) => {
  const traceId = resolveTraceId(c.req.header("x-trace-id"))
  // Older gateways ignore these private controls. Never alias a VSDA request
  // to the less strict, anchor-based session headers used by other clients.
  const vsda = c.req.header("x-vsda-protocol") === "1"
  const session =
    (
      vsda
      && c.req.method === "POST"
      && /^\/(?:v1\/)?responses\/?$/u.test(c.req.path)
    ) ?
      /^(verified|pool)\.([0-9a-f]{32})$/u.exec(
        c.req.header("x-vsda-session") ?? "",
      )
    : null

  c.header("x-trace-id", traceId)

  const context: RequestContext = {
    traceId,
    startTime: Date.now(),
    userAgent: c.req.header("user-agent") || "",
    sessionAffinity: vsda ? undefined : getSessionAffinityFromHeaders(c),
    rootSessionId: vsda ? undefined : getRootSessionIdFromHeaders(c),
    isClaudeCode: Boolean(c.req.header("x-claude-code-session-id")?.trim()),
    parentSessionId: c.req.header("x-parent-session-id"),
  }
  if (vsda) {
    c.header("x-vsda-protocol", "1")
    context.vsda = {}
    if (
      c.req.header("x-vsda-native") === "messages"
      && c.req.method === "POST"
      && /^\/(?:v1\/)?messages\/?$/u.test(c.req.path)
    )
      context.vsda.nativeMessages = true
    if (session) {
      context.vsda.continuation =
        session[1] === "verified" ? "verified" : "pool"
      context.sessionAffinity = `vsda-v1:${session[0]}`
    }
  }
  context.subagent = resolveSubagentMarker(
    context.rootSessionId,
    context.sessionAffinity,
  )

  await requestContext.run(context, async () => {
    await next()
    const controls = context.vsda
    if (!controls) return
    for (const [key, value] of Object.entries({
      transport: controls.transport,
      effort: controls.effort,
      thinking: controls.thinking,
      display: controls.display,
      "max-tokens": controls.maxTokens,
      adjustment: controls.adjustment,
    })) {
      if (value !== undefined) c.header("x-vsda-" + key, String(value))
    }
  })
}
