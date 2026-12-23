import { expect, test } from "bun:test"
import { Hono } from "hono"
import type { Model } from "@copilot-api/core/types/models"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import { traceIdMiddleware } from "~/lib/http/trace"
import { requestContext } from "~/lib/http/request-context"
import { stripInternalRequestHeaders } from "~/lib/http/internal-headers"
import {
  assertVsdaMessagesRoute,
  resetVsdaAffinity,
} from "~/services/execution/vsda"
import { prepareMessagesApiPayload } from "~/services/execution/messages-preprocess"
import { normalizeCopilotModel } from "~/routes/models/model-discovery"
import {
  applyVsdaResponsesControls,
  recordVsdaChatControls,
} from "~/services/execution/vsda"

const adaptive = {
  id: "claude-4.6-sonnet",
  supported_endpoints: ["/v1/messages"],
  capabilities: {
    supports: {
      adaptive_thinking: true,
      reasoning_effort: ["medium", "high"],
      tool_calls: true,
    },
    limits: { max_output_tokens: 4096 },
  },
} as Model

test("native-only disclosure cannot be rerouted after discovery", async () => {
  const app = new Hono()
  app.use(traceIdMiddleware)
  app.post("/v1/messages", (c) => {
    const check = (route: string, id = adaptive.id) =>
      assertVsdaMessagesRoute(route, id)
    const controls = requestContext.getStore()?.vsda
    if (!controls?.nativeMessages) return c.text("missing", 400)
    controls.nativeModel = adaptive.id
    expect(() => check("messages")).not.toThrow()
    expect(() => check("messages", "other")).toThrow("native")
    controls.nativeModel = "claude-fable-5-2"
    expect(() => check("messages", "claude-fable-5.3")).toThrow("native")
    expect(() => check("messages", "claude-fable-5-2-20261222")).toThrow(
      "native",
    )
    controls.nativeModel = adaptive.id
    expect(() => check("chat")).toThrow("native")
    expect(() => check("provider")).toThrow("native")
    expect(
      stripInternalRequestHeaders(c.req.raw.headers).has("x-vsda-native"),
    ).toBeFalse()
    return c.text("ok")
  })
  const result = await app.request("/v1/messages", {
    method: "POST",
    headers: { "x-vsda-protocol": "1", "x-vsda-native": "messages" },
  })
  expect(result.status).toBe(200)
})
test("failover and foreign providers disable a VSDA continuation", async () => {
  const app = new Hono()
  app.use(traceIdMiddleware)
  app.post("/v1/responses", (c) => {
    const context = requestContext.getStore()
    expect(context?.vsda?.continuation).toBe("verified")
    resetVsdaAffinity()
    expect(context?.vsda?.continuation).toBeUndefined()
    expect(context?.sessionAffinity).toBeUndefined()
    return c.text("ok")
  })
  const result = await app.request("/v1/responses", {
    method: "POST",
    headers: {
      "x-vsda-protocol": "1",
      "x-vsda-session": "verified." + "a".repeat(32),
    },
  })
  expect(result.status).toBe(200)
})
const payload = (
  fields: Partial<AnthropicMessagesPayload> = {},
): AnthropicMessagesPayload => ({
  model: adaptive.id,
  messages: [],
  thinking: { type: "adaptive" },
  output_config: { effort: "medium" },
  max_tokens: 2048,
  ...fields,
})
async function request(run: () => unknown, protocol = true) {
  const app = new Hono()
  app.use(traceIdMiddleware)
  let caught: unknown
  app.get("/", (c) => {
    try {
      run()
    } catch (e) {
      caught = e
    }
    return c.json({})
  })
  const response = await app.request("/", {
    headers: protocol ? { "x-vsda-protocol": "1" } : {},
  })
  if (caught instanceof Error) throw caught
  if (caught !== undefined) throw new Error("Unexpected rejection")
  return response.headers
}

test("discovery advertises only native Copilot endpoints for a negotiated client", async () => {
  await request(() => {
    const model = { ...adaptive, supported_endpoints: ["/chat/completions"] }
    expect(normalizeCopilotModel(model)).toMatchObject({
      vsda: {
        version: 1,
        native_messages: false,
        verified_continuation: false,
        inline_tools: false,
        thinking_updates: false,
      },
    })
  })
  await request(() => {
    expect(normalizeCopilotModel(adaptive)).not.toHaveProperty("vsda")
  }, false)
})
for (const type of ["disabled", "between_tools"] as const) {
  test(
    "respects explicit " + type + " and reports effective controls",
    async () => {
      const body = payload({ thinking: { type } })
      const headers = await request(() =>
        prepareMessagesApiPayload(body, adaptive),
      )
      expect(body.thinking).toEqual({ type })
      expect(headers.get("x-vsda-transport")).toBe("messages")
      expect(headers.get("x-vsda-thinking")).toBe(type)
      expect(headers.get("x-vsda-effort")).toBe("medium")
      expect(headers.get("x-vsda-max-tokens")).toBe("2048")
    },
  )
}
for (const type of ["tool", "any"] as const) {
  test(
    "forced " + type + " cannot retain extended thinking or remove format",
    async () => {
      const body = payload({
        tool_choice: { type, name: "read" },
        output_config: {
          effort: "high",
          format: { type: "json_schema", schema: {} },
        },
      })
      const headers = await request(() =>
        prepareMessagesApiPayload(body, adaptive),
      )
      expect(body.thinking).toBeUndefined()
      expect(body.output_config).toEqual({
        format: { type: "json_schema", schema: {} },
      })
      expect(headers.get("x-vsda-adjustment")).toBe("forced-tool")
    },
  )
}
test("adaptive updates require the beta, and an absent thinking setting stays absent", async () => {
  for (const beta of [true, false]) {
    const body = payload({ thinking: { type: "adaptive", display: "updates" } })
    const headers = await request(() =>
      prepareMessagesApiPayload(body, adaptive, beta),
    )
    expect(body.thinking?.display).toBe(beta ? "updates" : "summarized")
    expect(headers.get("x-vsda-display")).toBe(beta ? "updates" : "summarized")
  }
  const body = payload({ thinking: undefined, output_config: undefined })
  await request(() => prepareMessagesApiPayload(body, adaptive))
  expect(body.thinking).toBeUndefined()
  expect(body.output_config).toBeUndefined()
})
test("rejects a higher-only effort catalog on both transports before dispatch", async () => {
  await expect(
    request(() =>
      prepareMessagesApiPayload(
        payload({ output_config: { effort: "low" } }),
        adaptive,
      ),
    ),
  ).rejects.toThrow("effort")
  await expect(
    request(() =>
      applyVsdaResponsesControls(
        { model: "test", input: [], reasoning: { effort: "low" } },
        adaptive,
      ),
    ),
  ).rejects.toThrow("effort")
})
test("no invented non-adaptive budget or unsupported display is sent", async () => {
  const model = {
    ...adaptive,
    capabilities: {
      ...adaptive.capabilities,
      supports: { max_thinking_budget: 4096, min_thinking_budget: 1024 },
    },
  }
  await expect(
    request(() =>
      prepareMessagesApiPayload(payload({ max_tokens: 1024 }), model),
    ),
  ).rejects.toThrow("adaptive")
  await expect(
    request(() =>
      prepareMessagesApiPayload(
        payload({
          max_tokens: 1024,
          thinking: { type: "enabled", budget_tokens: 4095 },
        }),
        model,
      ),
    ),
  ).rejects.toThrow("budget")
  const body = payload({
    thinking: { type: "enabled", budget_tokens: 1024 },
    output_config: undefined,
  })
  await request(() => prepareMessagesApiPayload(body, model))
  expect(body.thinking?.budget_tokens).toBe(1024)
})
test("catalog caps can only narrow output limits and no client supplies a parent", async () => {
  const body = payload({ max_tokens: 10000 })
  const headers = await request(() => prepareMessagesApiPayload(body, adaptive))
  expect(body.max_tokens).toBe(4096)
  expect(headers.get("x-vsda-adjustment")).toBe("output-limit")
  const responses = { model: "test", input: [], max_output_tokens: 8000 }
  await request(() =>
    applyVsdaResponsesControls(responses, adaptive, "websocket"),
  )
  expect(responses.max_output_tokens).toBe(4096)
  await expect(
    request(() =>
      applyVsdaResponsesControls(
        { ...responses, previous_response_id: "client" },
        adaptive,
      ),
    ),
  ).rejects.toThrow("parent")
})
test("translated Chat cannot silently lose requested effort or emit arbitrary headers", async () => {
  await expect(
    request(() =>
      recordVsdaChatControls({ model: "chat", messages: [] }, "medium"),
    ),
  ).rejects.toThrow("effort")
  const headers = await request(() =>
    recordVsdaChatControls(
      {
        model: "chat",
        messages: [],
        reasoning_effort: "high",
        max_tokens: 400,
      },
      "high",
    ),
  )
  expect(headers.get("x-vsda-transport")).toBe("chat")
  expect(headers.get("x-vsda-effort")).toBe("high")
  expect(headers.get("x-vsda-max-tokens")).toBe("400")
  await expect(
    request(() =>
      prepareMessagesApiPayload(
        payload({ thinking: { type: "adaptive", display: "unknown-value" } }),
        adaptive,
      ),
    ),
  ).rejects.toThrow("display")
})
test("existing non-negotiated clients keep legacy policy", async () => {
  const body = payload({
    thinking: { type: "disabled" },
    output_config: { effort: "low" },
  })
  const headers = await request(
    () => prepareMessagesApiPayload(body, adaptive),
    false,
  )
  expect(body.thinking?.type).toBe("adaptive")
  expect(body.output_config?.effort).toBe("high")
  expect(headers.get("x-vsda-thinking")).toBeNull()
})
