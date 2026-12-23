import { createHash } from "node:crypto"
import type { RequestContext } from "~/lib/http/request-context"
import type {
  ResponseInputItem,
  ResponseOutputItem,
  ResponseStreamEvent,
  ResponsesPayload,
} from "~/lib/types/responses"
import type { PooledWebSocketConnection } from "~/lib/types/responses-websocket"

interface VerifiedHistory {
  id: string
  settings: string
  inputCount: number
  inputHash: string
  outputs: ReplayItem[]
}

interface ReplayItem {
  hash: string
  messageId?: string
  resultKey?: string
}

interface Lease {
  history?: VerifiedHistory
}
const leases = new WeakMap<PooledWebSocketConnection, Lease>()

const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex")

// Only normalize the fields omitted by the Responses client on replay.
// Unknown output types, missing reasoning state and incomplete calls force a
// full send. Preserve arguments, ordered content, IDs and all extra fields.
function replayHash(
  item: ResponseOutputItem | ResponseInputItem,
): ReplayItem | undefined {
  let messageId: string | undefined
  let resultKey: string | undefined
  if (
    "status" in item
    && item.status !== undefined
    && item.status !== "completed"
  )
    return
  switch (item.type) {
    case "message":
      if (item.role !== "assistant" || !item.content) return
      if ("id" in item && item.id != null) messageId = digest(item.id)
      break
    case "reasoning":
      if (!item.encrypted_content) return
      break
    case "function_call":
    case "custom_tool_call":
      if (!item.call_id || !item.name) return
      if (item.type === "function_call" && typeof item.arguments !== "string")
        return
      if (item.type === "custom_tool_call" && typeof item.input !== "string")
        return
      resultKey = digest([item.type + "_output", item.call_id])
      break
    default:
      return
  }
  const hash = digest(
    Object.entries(item)
      .filter(
        ([key]) =>
          key !== "status" && (item.type !== "message" || key !== "id"),
      )
      .sort(([a], [b]) =>
        a < b ? -1
        : a > b ? 1
        : 0,
      ),
  )
  return { hash, messageId, resultKey }
}

function deltaStart(
  previous: VerifiedHistory,
  input: ResponseInputItem[],
  settings: string,
): number {
  const start = previous.inputCount + previous.outputs.length
  if (input.length <= start || previous.settings !== settings) return -1
  if (previous.inputHash !== digest(input.slice(0, previous.inputCount)))
    return -1
  const pending = new Set<string>()
  for (const [i, expected] of previous.outputs.entries()) {
    const actual = replayHash(input[previous.inputCount + i])
    if (
      actual?.hash !== expected.hash
      || (actual.messageId !== undefined
        && actual.messageId !== expected.messageId)
    )
      return -1
    if (expected.resultKey) {
      if (pending.has(expected.resultKey)) return -1
      pending.add(expected.resultKey)
    }
  }
  for (const item of input.slice(start)) {
    if (
      item.type === "function_call_output"
      || item.type === "custom_tool_call_output"
    ) {
      if (!pending.delete(digest([item.type, item.call_id]))) return -1
    } else if (
      pending.size
      || (item.type !== "message" && item.type !== undefined)
      || item.role !== "user"
    ) {
      return -1
    }
  }
  return pending.size ? -1 : start
}

export function prepareVerifiedContinuation<T extends ResponsesPayload>(
  payload: T,
  connection: PooledWebSocketConnection,
  forceFull: boolean,
  signal: AbortSignal | undefined,
  context: RequestContext,
) {
  const previous = leases.get(connection)?.history
  // A cancelled iterator might never call finish. Disarm the previous
  // checkpoint while the socket is leased, and only commit on delivery.
  const lease: Lease = {}
  leases.set(connection, lease)
  const { input, previous_response_id: parent, ...config } = payload
  // VS Code's per-turn initiator switches between user and tool replies.
  // It remains on the outgoing frame and does not affect previous content.
  if ("initiator" in config) delete config.initiator
  const eligible =
    context.vsda?.continuation === "verified"
    && !!context.sessionAffinity
    && !signal?.aborted
    && !connection.closed
    && payload.store === false
    && payload.generate !== false
    && parent == null
    && Array.isArray(input)
    && !input.some(
      (item) =>
        item.type === "compaction" || item.type === "compaction_trigger",
    )
  const settings = digest([
    context.sessionAffinity,
    context.apiKey?.id,
    context.apiKey?.allowedModels,
    context.apiKey?.copilotAccountId,
    config,
  ])
  const start =
    eligible && parent === undefined && !forceFull && previous ?
      deltaStart(previous, input, settings)
    : -1
  const outgoing =
    start >= 0 && previous && Array.isArray(input) ?
      {
        ...payload,
        input: input.slice(start),
        previous_response_id: previous.id,
      }
    : payload
  const outputs = new Map<number, string>()
  let candidate: VerifiedHistory | undefined
  let invalid = false
  let finished = false
  return {
    payload: outgoing,
    usedPrevious: outgoing !== payload,
    observe(event: ResponseStreamEvent) {
      if (
        !eligible
        || signal?.aborted
        || connection.closed
        || invalid
        || finished
      )
        return
      if (
        candidate
        || event.type === "response.incomplete"
        || event.type === "response.failed"
        || event.type === "error"
      ) {
        invalid = true
        return
      }
      if (event.type === "response.output_item.done") {
        if (outputs.has(event.output_index) || !event.item) invalid = true
        else outputs.set(event.output_index, digest(event.item))
        return
      }
      if (event.type !== "response.completed") return
      const { id, status, output } = event.response
      // The terminal snapshot is the proof of the complete output. An index
      // missing from one of two snapshots or a conflicting item invalidates it.
      if (
        status !== "completed"
        || !id
        || !Array.isArray(output)
        || !output.length
        || (outputs.size && outputs.size !== output.length)
      ) {
        invalid = true
        return
      }
      const ordered: ReplayItem[] = []
      for (const [i, item] of output.entries()) {
        const replay = item && replayHash(item)
        if (!replay || (outputs.size && outputs.get(i) !== digest(item))) {
          invalid = true
          return
        }
        ordered.push(replay)
      }
      candidate = {
        id,
        settings,
        inputHash: digest(input),
        inputCount: input.length,
        outputs: ordered,
      }
    },
    finish() {
      if (
        !invalid
        && !finished
        && candidate
        && !connection.closed
        && !signal?.aborted
      )
        lease.history = candidate
      finished = true
    },
  }
}
