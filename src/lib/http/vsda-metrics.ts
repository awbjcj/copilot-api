import {
  requestContext,
  type RequestContext,
} from "@copilot-api/runtime/http/request-context-store"
import { createHandlerLogger } from "~/lib/logger"
import type { UsageTokens } from "@copilot-api/core/types/token-usage"

type Transport =
  "responses-ws" | "responses-http" | "messages" | "chat" | "other-http"
type Terminal = "completed" | "incomplete" | "cancelled" | "error"
interface Snapshot extends Partial<SocketTiming> {
  transport?: Transport
  attempts: number
  upstreamBytes: number
  downstreamBytes: number
  admissionMs?: number
  summaryMs?: number
  answerMs?: number
  toolMs?: number
  terminal?: Terminal
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  nanoAiu?: number
  settlements?: number
  aiuReports?: number
}
interface SocketTiming {
  poolWaitMs: number
  connectionMs: number
  reused: boolean
  continuation: "full" | "delta" | "pool" | "off"
}

// A request may have multiple physical upstream sends, even when the SDK
// makes a single HTTP call. Never retain a payload, affinity or raw headers.
// The model and credential selectors copy RequestContext on every attempt.
// Only their parent-created controls object is shared across the entire
// request. Trace IDs may be supplied by clients and are never cache keys.
const metrics = new WeakMap<NonNullable<RequestContext["vsda"]>, Snapshot>()
let logger: ReturnType<typeof createHandlerLogger> | undefined
const getLogger = () => (logger ??= createHandlerLogger("copilot-wire"))

export function vsdaSnapshot(
  context: RequestContext | undefined = requestContext.getStore(),
) {
  if (!context?.vsda) return
  let current = metrics.get(context.vsda)
  if (!current) {
    current = { attempts: 0, upstreamBytes: 0, downstreamBytes: 0 }
    metrics.set(context.vsda, current)
  }
  return current
}

export function recordVsdaAdmission(duration: number) {
  const stats = vsdaSnapshot()
  if (stats) stats.admissionMs = Math.round(duration)
}

export function recordVsdaSend(
  transport: Transport,
  body: unknown,
  socket?: SocketTiming,
) {
  const context = requestContext.getStore()
  const stats = vsdaSnapshot(context)
  if (!context?.vsda || !stats) return
  const bytes =
    typeof body === "string" ? Buffer.byteLength(body)
    : body instanceof Uint8Array ? body.byteLength
    : undefined
  stats.upstreamBytes += bytes ?? 0
  if (transport !== "other-http") {
    context.vsda.transport = transport
    stats.transport = transport
    stats.continuation = socket?.continuation
    stats.reused = socket?.reused
  }
  if (socket) {
    stats.poolWaitMs = (stats.poolWaitMs ?? 0) + socket.poolWaitMs
    stats.connectionMs = (stats.connectionMs ?? 0) + socket.connectionMs
  }
  const event = {
    traceId: context.traceId,
    attempt: ++stats.attempts,
    transport,
    bytes,
    sinceIngressMs: Math.max(0, Date.now() - context.startTime),
    ...socket,
    effort: context.vsda.effort,
    thinking: context.vsda.thinking,
    display: context.vsda.display,
    outputLimit: context.vsda.maxTokens,
    adjustment: context.vsda.adjustment,
  }
  getLogger().info("upstream.send", JSON.stringify(event))
  return event
}

export function recordVsdaHttp(input: URL | string | Request, body: unknown) {
  if (!requestContext.getStore()?.vsda) return
  const path =
    input instanceof URL ?
      input.pathname
    : URL.parse(typeof input === "string" ? input : input.url)?.pathname
  const transport =
    path?.endsWith("/messages") ? "messages"
    : path?.endsWith("/responses") ? "responses-http"
    : path?.endsWith("/chat/completions") ? "chat"
    : "other-http"
  recordVsdaSend(transport, body)
}

export function recordVsdaSocket(
  body: string,
  payload: unknown,
  reused: boolean,
  poolWaitMs: number,
  connectionMs: number,
) {
  const controls = requestContext.getStore()?.vsda
  if (!controls) return
  const delta =
    typeof payload === "object"
    && payload !== null
    && "previous_response_id" in payload
    && typeof payload.previous_response_id === "string"
  recordVsdaSend("responses-ws", body, {
    reused,
    poolWaitMs: Math.round(poolWaitMs),
    connectionMs: Math.round(connectionMs),
    continuation:
      delta ? "delta"
      : controls.continuation === "verified" ? "full"
      : (controls.continuation ?? "off"),
  })
}

export function recordVsdaFirst(key: "summaryMs" | "toolMs" | "answerMs") {
  const context = requestContext.getStore()
  const stats = vsdaSnapshot(context)
  if (stats && context)
    stats[key] ??= Math.max(0, Date.now() - context.startTime)
}

export function recordVsdaTerminal(terminal: Terminal) {
  const stats = vsdaSnapshot()
  if (stats) stats.terminal ??= terminal
}

export function countVsdaBytes(context: RequestContext, bytes: number) {
  const stats = vsdaSnapshot(context)
  if (stats) stats.downstreamBytes += bytes
}

export function recordVsdaUsage(event: UsageTokens) {
  const stats = vsdaSnapshot()
  if (!stats) return
  // Each event has already passed credential and upstream ID deduplication.
  // The gateway stores uncached input separately, while VSDA displays total input.
  const read = event.cache_read_input_tokens ?? 0
  stats.inputTokens =
    (stats.inputTokens ?? 0)
    + (event.input_tokens ?? 0)
    + read
    + (event.cache_creation_input_tokens ?? 0)
  stats.cacheReadTokens = (stats.cacheReadTokens ?? 0) + read
  stats.outputTokens = (stats.outputTokens ?? 0) + (event.output_tokens ?? 0)
  stats.settlements = (stats.settlements ?? 0) + 1
  if (event.total_nano_aiu != null) {
    stats.nanoAiu = (stats.nanoAiu ?? 0) + event.total_nano_aiu
    stats.aiuReports = (stats.aiuReports ?? 0) + 1
  }
}

export function finishVsdaTrace(
  context: RequestContext,
  outcome: Terminal,
  durationMs: number,
  status: number,
) {
  const stats = vsdaSnapshot(context)
  if (!stats) return
  getLogger().info(
    "request.end",
    JSON.stringify({
      traceId: context.traceId,
      status,
      durationMs: Math.round(durationMs),
      effort: context.vsda?.effort,
      thinking: context.vsda?.thinking,
      display: context.vsda?.display,
      adjustment: context.vsda?.adjustment,
      outputLimit: context.vsda?.maxTokens,
      ...stats,
      terminal: outcome === "completed" ? (stats.terminal ?? outcome) : outcome,
    }),
  )
}
