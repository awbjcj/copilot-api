import { test, expect } from "bun:test"
import { Hono } from "hono"
import { traceIdMiddleware } from "~/lib/http/trace"
import { requestContext } from "~/lib/http/request-context"
import { withModelContext } from "~/lib/http/attempt"
import {
  recordResponsesFirstToken,
  recordChatCompletionFirstToken,
  recordAnthropicFirstToken,
} from "~/lib/http/first-token"
import type { ResponseStreamEvent } from "~/lib/types/responses"
import type { ChatCompletionChunk } from "~/lib/types/chat-completions"
import {
  recordVsdaSend,
  vsdaSnapshot,
  recordVsdaAdmission,
  recordVsdaTerminal,
  countVsdaBytes,
  recordVsdaHttp,
  recordVsdaSocket,
  finishVsdaTrace,
} from "~/lib/http/vsda-metrics"

async function run(exercise: () => void, negotiated = true) {
  const app = new Hono()
  app.use(traceIdMiddleware)
  app.post("/v1/responses", (c) => {
    exercise()
    return c.json({})
  })
  const response = await app.request("/v1/responses", {
    method: "POST",
    headers:
      negotiated ? { "x-vsda-protocol": "1", "x-trace-id": "abc123" } : {},
  })
  expect(response.status).toBe(200)
}
test("request summaries count physical sends and bytes and distinguish summary, first answer, tool and terminal", async () => {
  await run(() => {
    const context = requestContext.getStore()!
    recordVsdaAdmission(3)
    const first = recordVsdaSend("responses-ws", "é", {
      poolWaitMs: 14,
      connectionMs: 0,
      reused: true,
      continuation: "delta",
    })
    const second = recordVsdaSend("responses-ws", "{}", {
      poolWaitMs: 0,
      connectionMs: 38,
      reused: false,
      continuation: "full",
    })
    expect(first).toMatchObject({
      attempt: 1,
      bytes: 2,
      continuation: "delta",
      reused: true,
      poolWaitMs: 14,
    })
    expect(second).toMatchObject({ attempt: 2, bytes: 2, reused: false })
    recordResponsesFirstToken({
      type: "response.reasoning_summary_text.delta",
      delta: "SECRET_SUMMARY",
    } as ResponseStreamEvent)
    expect(vsdaSnapshot(context)?.summaryMs).toBeNumber()
    expect(vsdaSnapshot(context)?.answerMs).toBeUndefined()
    recordResponsesFirstToken({
      type: "response.output_item.added",
      item: {
        type: "function_call",
        id: "private",
        name: "SECRET_TOOL",
        call_id: "id",
        arguments: "",
      },
    } as ResponseStreamEvent)
    recordResponsesFirstToken({
      type: "response.function_call_arguments.delta",
      delta: "SECRET_ARG",
    } as ResponseStreamEvent)
    expect(vsdaSnapshot(context)?.toolMs).toBeNumber()
    expect(vsdaSnapshot(context)?.answerMs).toBeUndefined()
    recordResponsesFirstToken({
      type: "response.output_text.delta",
      delta: "SECRET_TEXT",
    } as ResponseStreamEvent)
    const answer = vsdaSnapshot(context)?.answerMs
    expect(answer).toBeNumber()
    countVsdaBytes(context, 40)
    countVsdaBytes(context, 2)
    recordVsdaTerminal("incomplete")
    recordVsdaTerminal("completed")
    expect(vsdaSnapshot(context)).toMatchObject({
      attempts: 2,
      upstreamBytes: 4,
      downstreamBytes: 42,
      answerMs: answer,
      terminal: "incomplete",
      admissionMs: 3,
      transport: "responses-ws",
      continuation: "full",
      reused: false,
      poolWaitMs: 14,
      connectionMs: 38,
    })
    expect(JSON.stringify(vsdaSnapshot(context))).not.toContain("SECRET")
  })
})
test("Chat markers work without plugins and remain separate from a Messages text delta", async () => {
  await run(() => {
    const context = requestContext.getStore()!
    recordVsdaSend("chat", "{}")
    recordChatCompletionFirstToken({
      choices: [
        {
          delta: {
            reasoning_text: "status",
            tool_calls: [{ function: { name: "lookup" } }],
          },
        },
      ],
    } as ChatCompletionChunk)
    expect(vsdaSnapshot(context)?.toolMs).toBeNumber()
    expect(vsdaSnapshot(context)?.answerMs).toBeUndefined()
    recordAnthropicFirstToken({
      type: "content_block_delta",
      index: 1,
      delta: { type: "thinking_delta", thinking: "one" },
    })
    expect(vsdaSnapshot(context)?.summaryMs).toBeNumber()
    recordAnthropicFirstToken({
      type: "content_block_delta",
      index: 3,
      delta: { type: "text_delta", text: "two" },
    })
    expect(vsdaSnapshot(context)?.answerMs).toBeNumber()
  })
})
test("ordinary requests allocate no wire metrics", async () => {
  await run(() => {
    expect(recordVsdaSend("chat", "body")).toBeUndefined()
    expect(vsdaSnapshot(requestContext.getStore())).toBeUndefined()
  }, false)
})

test("the outer request counts sends and first visible events across model contexts", async () => {
  await run(() => {
    const parent = requestContext.getStore()!
    recordVsdaAdmission(4)
    withModelContext(() => {
      recordVsdaSocket("é", { previous_response_id: "SECRET" }, true, 2.4, 0)
      recordVsdaSocket("abcd", {}, false, 5.2, 19)
      recordResponsesFirstToken({
        type: "response.output_item.added",
        item: { type: "custom_tool_call", name: "read" },
      } as ResponseStreamEvent)
      recordResponsesFirstToken({
        type: "response.incomplete",
      } as ResponseStreamEvent)
    })
    withModelContext(() => {
      recordVsdaHttp(
        "https://example.test/v1/chat/completions",
        new Uint8Array([1, 2]),
      )
      recordChatCompletionFirstToken({
        choices: [{ delta: { reasoning_content: "private" } }],
      } as ChatCompletionChunk)
      expect(vsdaSnapshot()?.summaryMs).toBeUndefined()
      recordChatCompletionFirstToken({
        choices: [{ delta: { reasoning_text: "summary", content: "text" } }],
      } as ChatCompletionChunk)
    })
    countVsdaBytes(parent, 55)
    expect(vsdaSnapshot(parent)).toMatchObject({
      admissionMs: 4,
      transport: "chat",
      poolWaitMs: 7,
      attempts: 3,
      upstreamBytes: 8,
      downstreamBytes: 55,
      terminal: "incomplete",
    })
    expect(vsdaSnapshot(parent)?.summaryMs).toBeNumber()
    expect(vsdaSnapshot(parent)?.answerMs).toBeNumber()
    expect(vsdaSnapshot(parent)?.toolMs).toBeNumber()
    finishVsdaTrace(parent, "completed", 20.5, 200)
  })
  // Even a repeated external trace ID cannot join independent requests.
  await run(() => {
    expect(vsdaSnapshot()?.attempts).toBe(0)
    recordVsdaHttp(new URL("https://example.test/v1/messages"), "{}")
    recordAnthropicFirstToken({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "hi" },
    })
    recordAnthropicFirstToken({
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: "tool", name: "read", input: {} },
    })
    recordResponsesFirstToken({
      type: "response.failed",
    } as ResponseStreamEvent)
    expect(vsdaSnapshot()?.terminal).toBe("error")
    expect(vsdaSnapshot()?.answerMs).toBeNumber()
    expect(vsdaSnapshot()?.toolMs).toBeNumber()
  })
})
