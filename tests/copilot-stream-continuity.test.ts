import { expect, test } from "bun:test"
import type { AnthropicStreamState } from "~/lib/types/anthropic"
import type {
  ChatCompletionChunk,
  Choice,
  Delta,
} from "~/lib/types/chat-completions"
import {
  translateChunkToAnthropicEvents,
  flushPendingAnthropicStreamEvents,
} from "~/protocols/messages-chat/stream"
import { translateToAnthropic } from "~/protocols/messages-chat/translation"
import { createMessagesEventTranslator } from "~/protocols/messages-responses/messages-stream-to-responses"
import { translateAnthropicToResponses } from "~/protocols/messages-responses/messages-adapter"
import { translateResponsesToMessages } from "~/services/routing/translate-request"

const model = "gemini-3.8-flash"
const chat = {
  id: "chat_1",
  created: 1,
  model,
  object: "chat.completion.chunk",
} as const
const chunk = (
  delta: Delta,
  finish: Choice["finish_reason"] = null,
): ChatCompletionChunk => ({
  ...chat,
  choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }],
})
const tool = {
  index: 0,
  type: "function",
  id: "call_1",
  function: { name: "read", arguments: '{"k":' },
} as const
const context = () =>
  translateResponsesToMessages({ model, input: "read k" }, { model })

function convert(chunks: ChatCompletionChunk[], vsda = false) {
  const state: AnthropicStreamState = {
    vsda,
    messageStartSent: false,
    messageCompleted: false,
    contentBlockIndex: 0,
    contentBlockOpen: false,
    thinkingBlockOpen: false,
    toolCalls: {},
  }
  const translator = createMessagesEventTranslator(context())
  const events = chunks.flatMap((c) =>
    translateChunkToAnthropicEvents(c, state),
  )
  events.push(...flushPendingAnthropicStreamEvents(state))
  return events.flatMap((e) => [...translator.translate(e)])
}

test("late reasoning never becomes answer text or overwrites simultaneous text", () => {
  const late = chunk({ reasoning_text: "progress" })
  const events = convert([
    chunk({ content: "All " }),
    late,
    chunk({ reasoning_content: "more", content: "done." }),
    chunk({}, "stop"),
  ])
  expect(
    events
      .filter((e) => e.type === "response.output_text.delta")
      .map((e) => e.delta)
      .join(""),
  ).toBe("All done.")
  expect(
    events
      .filter((e) => e.type === "response.reasoning_summary_text.delta")
      .map((e) => e.delta)
      .join(""),
  ).toBe("progressmore")
  expect(late.choices[0].delta).toEqual({ reasoning_text: "progress" })
})

test("a tool finish-only signature survives without interrupting the argument stream", () => {
  const events = convert([
    chunk({ tool_calls: [tool] }),
    chunk({ reasoning_text: "checking" }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: "1}" } }] }),
    chunk({ reasoning_opaque: "sealed" }, "tool_calls"),
  ])
  const items = events
    .filter((e) => e.type === "response.output_item.done")
    .map((e) => e.item)
  expect(items).toMatchObject([
    {
      type: "function_call",
      call_id: "call_1",
      arguments: '{"k":1}',
    },
    { type: "reasoning", encrypted_content: "sealed" },
  ])
  expect(
    events.some((e) => e.type === "response.output_text.delta"),
  ).toBeFalse()
})

test("a signature on a combined tool declaration and finish is emitted exactly once", () => {
  const events = convert([
    chunk(
      {
        reasoning_opaque: "sealed",
        tool_calls: [{ ...tool, function: { name: "read", arguments: "{}" } }],
      },
      "tool_calls",
    ),
  ])
  expect(
    events.filter(
      (e) =>
        e.type === "response.output_item.done" && e.item.type === "reasoning",
    ),
  ).toHaveLength(1)
})

const usage = {
  prompt_tokens: 100,
  completion_tokens: 20,
  total_tokens: 120,
  prompt_tokens_details: { cached_tokens: 70 },
  completion_tokens_details: {
    reasoning_tokens: 8,
    accepted_prediction_tokens: 0,
    rejected_prediction_tokens: 0,
  },
}
const copilot = { total_nano_aiu: 99 }
const totals = {
  input_tokens: 100,
  output_tokens: 20,
  total_tokens: 120,
  input_tokens_details: { cached_tokens: 70 },
  output_tokens_details: { reasoning_tokens: 8 },
}

test("VSDA exposes only provider summaries while preserving text and sealed state", () => {
  const result = convert(
    [
      chunk({ reasoning_content: "AMBIGUOUS_A" }),
      chunk({ content: "answer", reasoning: "AMBIGUOUS_B" }),
      chunk({ reasoning_text: "summary", reasoning_opaque: "sealed" }, "stop"),
    ],
    true,
  )
  expect(JSON.stringify(result)).not.toContain("AMBIGUOUS")
  expect(
    result.some(
      (e) => e.type === "response.output_text.delta" && e.delta === "answer",
    ),
  ).toBeTrue()
  expect(
    result.some(
      (e) =>
        e.type === "response.reasoning_summary_text.delta"
        && e.delta === "summary",
    ),
  ).toBeTrue()
  const response = translateToAnthropic(
    {
      ...chat,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "answer",
            reasoning_content: "AMBIGUOUS",
            reasoning_opaque: "sealed",
          },
          finish_reason: "stop",
          logprobs: null,
        },
      ],
    },
    true,
  )
  expect(JSON.stringify(response)).not.toContain("AMBIGUOUS")
  expect(JSON.stringify(response)).toContain("sealed")
})

test("split Chat input, cache and completion snapshots are merged before translation", () => {
  const tail = (
    fields: Partial<NonNullable<ChatCompletionChunk["usage"]>>,
  ): ChatCompletionChunk => ({
    ...chat,
    choices: [],
    usage: fields as NonNullable<ChatCompletionChunk["usage"]>,
  })
  const start = chunk({ content: "answer" }, "stop")
  const input = tail({ prompt_tokens: 100 })
  const cache = tail({ prompt_tokens_details: { cached_tokens: 70 } })
  const output = tail({ completion_tokens: 20 })
  const detail = tail({ completion_tokens_details: { reasoning_tokens: 8 } })
  for (const parts of [
    [input, cache, output, detail],
    [cache, output, detail, input],
  ]) {
    expect(convert([start, ...parts], true).at(-1)).toMatchObject({
      response: { usage: totals },
    })
  }
  for (const parts of [
    [input],
    [output],
    [cache],
    [detail],
    [input, tail({ completion_tokens: -1 })],
  ]) {
    expect(convert([start, ...parts], true).at(-1)).toMatchObject({
      response: { usage: null },
    })
  }
})

test("negotiated Chat tail preserves late cost and last cumulative counts, including zero", () => {
  const result = convert(
    [
      chunk({ content: "sample" }),
      { ...chunk({}, "stop"), usage: { ...usage, completion_tokens: 9 } },
      { ...chat, choices: [], usage },
      { ...chat, choices: [], copilot_usage: copilot },
    ],
    true,
  )
  expect(result.filter((e) => e.type === "response.completed")).toHaveLength(1)
  expect(result.at(-1)).toMatchObject({
    response: { usage: totals, copilot_usage: copilot },
  })
  const zero = convert(
    [
      {
        ...chunk({ content: "ok" }, "stop"),
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      },
    ],
    true,
  )
  expect(zero.at(-1)).toMatchObject({
    response: { usage: { total_tokens: 0 } },
  })
})
test("a missing Chat usage record stays unknown across the Responses translation", () => {
  expect(
    convert([chunk({ content: "hi" }, "stop")], true).at(-1),
  ).toMatchObject({ response: { usage: null } })
  const incomplete = translateToAnthropic(
    {
      ...chat,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "hi" },
          finish_reason: "stop",
          logprobs: null,
        },
      ],
    },
    true,
  )
  expect(translateAnthropicToResponses(incomplete, context()).usage).toBeNull()
})

test.each([true, false])(
  "preserves typed reasoning and AIU in the terminal usage, separate cost frame=%s",
  (separate) => {
    const events = convert([
      chunk({ content: "answer" }),
      chunk({}, "stop"),
      ...(separate ? [{ ...chat, choices: [], copilot_usage: copilot }] : []),
      {
        ...chat,
        choices: [],
        usage,
        ...(separate ? {} : { copilot_usage: copilot }),
      },
    ])
    expect(events.at(-1)).toMatchObject({
      type: "response.completed",
      copilot_usage: copilot,
      response: { usage: totals, copilot_usage: copilot },
    })
  },
)

test("nonstreaming usage preserves supplied detail while absent reasoning stays unknown", () => {
  const response = {
    ...chat,
    object: "chat.completion",
    copilot_usage: copilot,
    usage,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "ok" },
        finish_reason: "stop",
        logprobs: null,
      },
    ],
  } as const
  const message = translateToAnthropic({
    ...response,
    choices: [...response.choices],
  })
  expect(translateAnthropicToResponses(message, context())).toMatchObject({
    usage: totals,
    copilot_usage: copilot,
  })
  const missing = translateToAnthropic({
    ...response,
    choices: [...response.choices],
    usage: { ...usage, completion_tokens_details: undefined },
  })
  expect(
    translateAnthropicToResponses(missing, context()).usage
      ?.output_tokens_details,
  ).toBeUndefined()
})
