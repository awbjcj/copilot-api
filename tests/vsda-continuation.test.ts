import { expect, test } from "bun:test"
import { Hono } from "hono"

import { requestContext } from "~/lib/http/request-context"
import { traceIdMiddleware } from "~/lib/http/trace"
import { stripInternalRequestHeaders } from "~/lib/http/internal-headers"
import {
  getResponsesContinuationSession,
  prepareResponsesContinuation,
} from "~/lib/responses-continuation"
import type {
  ResponsesPayload,
  ResponseStreamEvent,
} from "~/lib/types/responses"

const id = "cd".repeat(16)
const headers = { "x-vsda-protocol": "1", "x-vsda-session": "verified." + id }
const base = {
  model: "gpt-test",
  stream: true,
  store: false,
  tools: [{ type: "function", name: "lookup" }],
  reasoning: { effort: "medium" as const },
}
const system = {
  type: "message",
  role: "system",
  content: "check this",
} as const
const user = { type: "message", role: "user", content: "hello" } as const
const call = {
  type: "function_call",
  name: "lookup",
  id: "fc_a",
  call_id: "a",
  arguments: '{"id":1}',
} as const
const result = {
  type: "function_call_output",
  call_id: "a",
  output: "ok",
} as const
const reason = {
  type: "reasoning" as const,
  id: "rs_a",
  summary: [],
  encrypted_content: "signed",
}
const answer = {
  type: "message" as const,
  role: "assistant" as const,
  content: [{ type: "output_text" as const, text: "ok", annotations: [] }],
}
const initial = { ...base, input: [system, user] }
const followup = { ...base, input: [system, user, reason, call, result] }
const terminal = (output: unknown, responseId = "resp_1") =>
  ({
    type: "response.completed",
    response: { id: responseId, status: "completed", output },
  }) as Extract<ResponseStreamEvent, { type: "response.completed" }>
const socket = () => ({ closed: false, id: "test" })
async function inSession(run: () => void, session = "verified." + id) {
  const app = new Hono()
  let error: Error | undefined
  app.use(traceIdMiddleware)
  app.post("/v1/responses", (c) => {
    try {
      run()
    } catch (e) {
      error = e instanceof Error ? e : new Error(String(e))
    }
    return c.text("ok")
  })
  const response = await app.request("/v1/responses", {
    method: "POST",
    headers: { ...headers, "x-vsda-session": session },
  })
  if (error) throw error
  expect(response.status).toBe(200)
  expect(response.headers.get("x-vsda-protocol")).toBe("1")
}
function seeded() {
  const conn = socket()
  const first = prepareResponsesContinuation(initial, conn, false)
  first.observe(terminal([reason, { ...call, status: "completed" }]))
  first.finish()
  return conn
}
test("verified VSDA replay checks the full input and the exact ordered assistant output across multiple turns", async () => {
  await inSession(() => {
    expect(getResponsesContinuationSession()).toBeTruthy()
    expect(requestContext.getStore()?.subagent).toBeNull()
    const conn = seeded()
    const next = prepareResponsesContinuation(followup, conn, false)
    expect(next.payload).toMatchObject({
      input: [result],
      previous_response_id: "resp_1",
    })
    next.observe(
      terminal([{ ...answer, id: "msg_2", status: "completed" }], "resp_2"),
    )
    next.finish()
    const turn = prepareResponsesContinuation(
      { ...base, input: [...followup.input, answer, user] },
      conn,
      false,
    )
    expect(turn.payload).toMatchObject({
      input: [user],
      previous_response_id: "resp_2",
    })
  })
})

const changes: Array<[string, ResponsesPayload]> = [
  [
    "system change",
    {
      ...base,
      input: [{ ...system, content: "steered" }, user, reason, call, result],
    },
  ],
  [
    "prior edit",
    {
      ...base,
      input: [system, { ...user, content: "edited" }, reason, call, result],
    },
  ],
  ["trim", { ...base, input: [user, reason, call, result] }],
  [
    "changed call arguments",
    {
      ...base,
      input: [system, user, reason, { ...call, arguments: "{}" }, result],
    },
  ],
  [
    "changed opaque state",
    {
      ...base,
      input: [
        system,
        user,
        { ...reason, encrypted_content: "other" },
        call,
        result,
      ],
    },
  ],
  ["reordered items", { ...base, input: [system, user, call, reason, result] }],
  [
    "wrong result",
    {
      ...base,
      input: [system, user, reason, call, { ...result, call_id: "other" }],
    },
  ],
  [
    "repeated result",
    { ...base, input: [system, user, reason, call, result, result] },
  ],
  ["unresolved tool", { ...base, input: [system, user, reason, call, user] }],
  [
    "inserted assistant message",
    { ...base, input: [system, user, reason, call, answer, result] },
  ],
  ["tool change", { ...followup, tools: [] }],
  ["instructions", { ...followup, instructions: "new guidance" }],
  ["model change", { ...followup, model: "gpt-alt" }],
  ["effort change", { ...followup, reasoning: { effort: "high" } }],
  ["explicit reset", { ...followup, previous_response_id: null }],
]
test.each(changes)(
  "verified VSDA replay sends full input on %s",
  async (_, next) => {
    await inSession(() => {
      const attempt = prepareResponsesContinuation(next, seeded(), false)
      expect(attempt.usedPrevious).toBeFalse()
      expect(attempt.payload).toEqual(next)
    })
  },
)
test("a cancelled, incomplete or abandoned turn cannot advance or reuse a verified checkpoint", async () => {
  await inSession(() => {
    for (const mode of ["cancelled", "incomplete", "abandoned"]) {
      const conn = seeded()
      const ctrl = new AbortController()
      const attempt = prepareResponsesContinuation(
        followup,
        conn,
        false,
        ctrl.signal,
      )
      if (mode === "incomplete")
        attempt.observe({
          type: "response.incomplete",
          sequence_number: 1,
          response: {
            ...terminal([answer]).response,
            status: "incomplete",
            id: "bad",
            incomplete_details: { reason: "interrupted" },
          },
        })
      if (mode === "cancelled") {
        attempt.observe(terminal([answer]))
        ctrl.abort()
      }
      attempt.finish()
      expect(
        prepareResponsesContinuation(followup, conn, false).usedPrevious,
      ).toBeFalse()
    }
  })
})
test("conflicting or incomplete output snapshots cannot seed a parent", async () => {
  await inSession(() => {
    const done = (item: unknown, i: number) =>
      ({
        type: "response.output_item.done",
        item,
        output_index: i,
        sequence_number: i + 1,
      }) as ResponseStreamEvent
    for (const events of [
      [
        done(reason, 0),
        done({ ...call, arguments: "changed" }, 1),
        terminal([reason, call]),
      ],
      [done(reason, 0), done(call, 1), terminal([])],
      [done(reason, 0), done(call, 1), done(call, 1), terminal([reason, call])],
      [done(reason, 0), done(call, 1), terminal([reason])],
      [terminal([reason, call]), terminal([reason, call], "other")],
      [terminal([reason, call]), done(call, 1)],
    ]) {
      const conn = socket()
      const attempt = prepareResponsesContinuation(initial, conn, false)
      for (const event of events) attempt.observe(event)
      attempt.finish()
      expect(
        prepareResponsesContinuation(followup, conn, false).usedPrevious,
      ).toBeFalse()
    }
  })
})

test("a changed message ID and a superseded socket lease force full input", async () => {
  await inSession(() => {
    const conn = socket()
    const first = prepareResponsesContinuation(initial, conn, false)
    first.observe(terminal([{ ...answer, id: "msg_original" }]))
    first.finish()
    const changed = prepareResponsesContinuation(
      {
        ...base,
        input: [...initial.input, { ...answer, id: "msg_changed" }, user],
      },
      conn,
      false,
    )
    expect(changed.usedPrevious).toBeFalse()
    const late = prepareResponsesContinuation(initial, conn, false)
    late.observe(terminal([reason, call]))
    prepareResponsesContinuation(initial, conn, false)
    late.finish()
    expect(
      prepareResponsesContinuation(followup, conn, false).usedPrevious,
    ).toBeFalse()
  })
})

test("verified duplicate tool names bind to unique call IDs in either completion order", async () => {
  await inSession(() => {
    const other = { ...call, id: "fc_b", call_id: "b" }
    const conn = socket()
    const first = prepareResponsesContinuation(initial, conn, false)
    first.observe(terminal([call, other]))
    first.finish()
    const reversed = [{ ...result, call_id: "b" }, result]
    const next = prepareResponsesContinuation(
      { ...base, input: [...initial.input, call, other, ...reversed] },
      conn,
      false,
    )
    expect(next.payload.input).toEqual(reversed)
  })
})

test("an unrecognized session never enables anchor-only continuation", async () => {
  await inSession(() => {
    expect(requestContext.getStore()?.sessionAffinity).toBeUndefined()
    expect(getResponsesContinuationSession()).toBeUndefined()
  }, "verified.raw-thread-name")
})
test("pool-only mode keeps a stable opaque connection with continuation off", async () => {
  await inSession(() => {
    expect(requestContext.getStore()?.sessionAffinity).toBeTruthy()
    expect(getResponsesContinuationSession()).toBeUndefined()
  }, "pool." + id)
})
test("private VSDA control headers stay at the gateway", () => {
  const forwarded = stripInternalRequestHeaders(
    new Headers({ ...headers, "x-test": "ok" }),
  )
  expect([...forwarded.keys()]).toEqual(["x-test"])
})
