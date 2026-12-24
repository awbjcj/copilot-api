import {
  afterEach,
  beforeEach,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as sharedConfig from "@copilot-api/runtime/config/shared-config-context"
import { copilotAccounts } from "~/lib/auth/copilot-accounts-store"
import { invalidateConfigCache } from "@copilot-api/runtime/config/config-store"
import { invalidateCopilotAccountRuntime } from "~/services/copilot/account-runtime"
import { state } from "@copilot-api/runtime/state"
import { closeUsageStore } from "~/lib/token-usage/runtime"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { createServer } from "~/server"

const domain = "company.ghe.com"
const origin = "https://" + domain
const apiOrigin = "https://api." + domain
const llmOrigin = "https://copilot-api." + domain
const adminToken = "test-admin-secret"
const encryptionKey = Buffer.alloc(32, 0x72).toString("base64")
const originalFetch = globalThis.fetch
const originalConfig = PATHS.CONFIG_PATH
const base = "/admin/copilot-accounts"
const initialTime = Date.parse("2026-10-10T00:00:00Z")
const env = {
  COPILOT_API_ENTERPRISE_URL: domain,
  COPILOT_API_CREDENTIAL_ENCRYPTION_KEY: encryptionKey,
  COPILOT_API_ADMIN_API_KEY: adminToken,
  COPILOT_API_OAUTH_APP: "opencode",
  COPILOT_API_SQLITE_DB_PATH: "",
}
const baseline = Object.fromEntries(
  Object.keys(env).map((name) => [name, process.env[name]]),
)
let directory: string
let app: ReturnType<typeof createServer>
let now: number

function advance(seconds: number) {
  now += seconds * 1000
  setSystemTime(now)
}

function request(
  path: string,
  method = "GET",
  body?: object,
  key = adminToken,
) {
  return app.request(path, {
    method,
    headers: {
      ...(key ? { Authorization: "Bearer " + key } : {}),
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
}

function setupFetch(
  handle: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const m = mock(handle)
  globalThis.fetch = m as unknown as typeof fetch
  return m
}

const deviceData = {
  device_code: "internal-device-code",
  user_code: "ABCD-EFGH",
  verification_uri: origin + "/login/device",
  expires_in: 2000,
  interval: 2,
}

const identity = {
  login: "Jane-Enterprise",
  copilot_plan: "enterprise",
  endpoints: { api: llmOrigin },
  quota_reset_date: "2026-11-01",
  quota_snapshots: {
    premium_interactions: {
      entitlement: 900,
      remaining: 360,
      overage_permitted: true,
    },
  },
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "copilot-account-route-"))
  PATHS.CONFIG_PATH = join(directory, "config.json")
  writeFileSync(
    PATHS.CONFIG_PATH,
    JSON.stringify({ auth: { isolateApiKeyUsage: true } }),
  )
  Object.assign(process.env, env, {
    COPILOT_API_SQLITE_DB_PATH: join(directory, "gateway.sqlite"),
  })
  invalidateConfigCache()
  app = createServer()
  now = initialTime
  setSystemTime(now)
})

afterEach(async () => {
  const accounts = await copilotAccounts.listAccounts()
  for (const account of accounts) invalidateCopilotAccountRuntime(account.id)
  await closeUsageStore()
  await copilotAccounts.close()
  for (const [name, value] of Object.entries(baseline)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  PATHS.CONFIG_PATH = originalConfig
  invalidateConfigCache()
  globalThis.fetch = originalFetch
  setSystemTime()
  rmSync(directory, { recursive: true, force: true })
})

test("admin authentication is required and invalid feature configuration fails closed", async () => {
  const noAuth = await request(base + "/health", "GET", undefined, "")
  expect(noAuth.status).toBe(401)
  expect(noAuth.headers.get("Cache-Control")).toBe("no-store")
  const settings = await request("/admin/api-keys/server-keys")
  expect(settings.status).toBe(200)
  expect(await settings.text()).not.toContain(adminToken)
  expect(await (await request(base + "/health")).json()).toEqual({
    configured: true,
    enterpriseDomain: domain,
    oauthApp: "opencode",
    encryptionReady: true,
    activeAccounts: 0,
  })
  process.env.COPILOT_API_ENTERPRISE_URL = "github.com"
  const noEnterprise = await request(base, "GET")
  expect(noEnterprise.status).toBe(503)
  expect(await noEnterprise.json()).toMatchObject({
    error: { code: "enterprise_host_required" },
  })
  expect(await (await request(base + "/health")).json()).toMatchObject({
    configured: false,
  })
  process.env.COPILOT_API_ENTERPRISE_URL = domain
  delete process.env.COPILOT_API_CREDENTIAL_ENCRYPTION_KEY
  const noEncryption = await request(base)
  expect(noEncryption.status).toBe(503)
  expect(await noEncryption.json()).toMatchObject({
    error: { code: "encryption_key_missing" },
  })
})

test("validates the verification URL and advances only the owner's current flow at the server interval", async () => {
  let invalidLink = true
  let polls = 0
  const upstream = setupFetch((url) => {
    if (url === origin + "/login/device/code") {
      return Response.json({
        ...deviceData,
        verification_uri:
          invalidLink ?
            deviceData.verification_uri + "?other"
          : deviceData.verification_uri,
      })
    }
    if (url === origin + "/login/oauth/access_token") {
      return Response.json(
        ++polls === 1 ? { error: "slow_down" } : { error: "access_denied" },
      )
    }
    throw new Error("Unexpected upstream " + url)
  })
  const owner = { externalUserId: "vsda:interval" }
  const rejected = await request(base + "/device-auth/start", "POST", owner)
  expect(rejected.status).toBe(502)
  expect(await rejected.json()).toMatchObject({
    error: { code: "invalid_device_auth_response" },
  })
  invalidLink = false
  const first = (await (
    await request(base + "/device-auth/start", "POST", owner)
  ).json()) as { flowId: string }
  const current = (await (
    await request(base + "/device-auth/start", "POST", owner)
  ).json()) as { flowId: string; expiresIn: number }
  expect(current.expiresIn).toBe(900)
  const firstPoll = base + "/device-auth/" + first.flowId + "/poll"
  const currentPoll = base + "/device-auth/" + current.flowId + "/poll"
  expect(await (await request(firstPoll, "POST", owner)).json()).toMatchObject({
    status: "expired",
  })
  expect(
    await (
      await request(currentPoll, "POST", { externalUserId: "vsda:other" })
    ).json(),
  ).toMatchObject({ status: "expired" })
  expect(await (await request(currentPoll, "POST", owner)).json()).toEqual({
    status: "pending",
    interval: 2,
  })
  expect(upstream).toHaveBeenCalledTimes(3)
  advance(2)
  expect(await (await request(currentPoll, "POST", owner)).json()).toEqual({
    status: "slow_down",
    interval: 7,
  })
  advance(6)
  expect(await (await request(currentPoll, "POST", owner)).json()).toEqual({
    status: "pending",
    interval: 1,
  })
  advance(1)
  expect(
    await (await request(currentPoll, "POST", owner)).json(),
  ).toMatchObject({ status: "denied" })
  expect(
    await (await request(currentPoll, "POST", owner)).json(),
  ).toMatchObject({ status: "expired" })
})

test("mints once, isolates credential and quota, rejects duplicate login, and revokes with a key precondition", async () => {
  setupFetch((url, init) => {
    if (url === origin + "/login/device/code") return Response.json(deviceData)
    if (url === origin + "/login/oauth/access_token")
      return Response.json({ access_token: "enterprise-test-grant" })
    if (url === apiOrigin + "/copilot_internal/user") {
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer enterprise-test-grant",
      )
      return Response.json(identity)
    }
    throw new Error("Unexpected upstream " + url)
  })
  async function start(externalUserId: string) {
    const owner = { externalUserId }
    const start = (await (
      await request(base + "/device-auth/start", "POST", owner)
    ).json()) as { flowId: string }
    advance(2)
    return { owner, poll: base + "/device-auth/" + start.flowId + "/poll" }
  }
  const first = await start("vsda:primary")
  const completed = await request(first.poll, "POST", first.owner)
  expect(completed.status).toBe(200)
  expect(completed.headers.get("Cache-Control")).toBe("no-store")
  const grant = (await completed.json()) as {
    status: string
    apiKey: string
    apiKeyId: string
    account: { id: string }
  }
  expect(grant.status).toBe("completed")
  expect(grant.apiKey).toMatch(/^cpa_u_/)
  expect(
    await (await request(first.poll, "POST", first.owner)).json(),
  ).toMatchObject({ status: "expired" })
  const second = await start("vsda:duplicate")
  const conflict = await request(second.poll, "POST", second.owner)
  expect(conflict.status).toBe(409)
  expect(await conflict.json()).toMatchObject({
    status: "conflict",
    code: "github_login_already_linked",
  })
  const list = await request(base)
  expect(list.status).toBe(200)
  const serialized = await list.text()
  expect(serialized).not.toContain(grant.apiKey)
  expect(serialized).not.toContain("enterprise-test-grant")
  const quota = await request(base + "/" + grant.account.id + "/usage")
  expect(await quota.json()).toMatchObject({
    windows: [
      expect.objectContaining({
        id: "copilot:premium_interactions",
        limit: 900,
        used: 540,
        overagePermitted: true,
      }),
    ],
  })
  const personalQuota = await request(
    "/usage/github-copilot",
    "GET",
    undefined,
    grant.apiKey,
  )
  expect(personalQuota.status).toBe(200)
  expect(await personalQuota.json()).toMatchObject({
    windows: [expect.objectContaining({ limit: 900 })],
  })
  const wrongKey = await request(
    base + "/" + grant.account.id + "?apiKeyId=previous",
    "DELETE",
  )
  expect(await wrongKey.json()).toMatchObject({ revoked: false })
  const revoked = await request(
    base + "/" + grant.account.id + "?apiKeyId=" + grant.apiKeyId,
    "DELETE",
  )
  expect(await revoked.json()).toMatchObject({ revoked: true })
  const unavailable = await request("/usage", "GET", undefined, grant.apiKey)
  expect(unavailable.status).toBe(401)
  expect(state.githubToken).not.toBe("enterprise-test-grant")
})

test("reserved personal keys never fall through to shared client lookup", async () => {
  const shared = spyOn(sharedConfig, "usesSharedConfig").mockReturnValue(true)
  const snapshot = spyOn(sharedConfig, "currentSharedSnapshot").mockReturnValue(
    {
      revision: 1,
      config: { auth: { isolateApiKeyUsage: true } },
    },
  )
  const lookup = spyOn(sharedConfig, "lookupSharedClientKey").mockRejectedValue(
    new sharedConfig.ConfigUnavailableError(),
  )
  try {
    const invalid = await request("/models", "GET", undefined, "cpa_u_invalid")
    expect(invalid.status).toBe(401)
    expect(await invalid.json()).toMatchObject({
      error: { code: "personal_copilot_key_invalid" },
    })
    expect(lookup).not.toHaveBeenCalled()

    const unavailable = await request("/models", "GET", undefined, "shared-key")
    expect(unavailable.status).toBe(503)
    expect(await unavailable.json()).toMatchObject({
      error: { type: "config_unavailable" },
    })
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(lookup).toHaveBeenCalledWith("shared-key")
  } finally {
    lookup.mockRestore()
    snapshot.mockRestore()
    shared.mockRestore()
  }
})

test("personal keys cannot dispatch routes outside the Copilot surface", async () => {
  const created = (await copilotAccounts.authorize(
    {
      externalUserId: "vsda:restricted",
      githubLogin: "Restricted",
      githubToken: "restricted-fake-grant",
      enterpriseDomain: domain,
      accountType: "enterprise",
      copilotPlan: "enterprise",
      copilotApiUrl: llmOrigin,
      oauthApp: "opencode",
      tokenBasedBilling: true,
    },
    Buffer.from(encryptionKey, "base64"),
  ))!
  const upstream = setupFetch(() => {
    throw new Error("Unexpected upstream")
  })
  for (const [verb, path] of [
    ["GET", "/"],
    ["GET", "/console/"],
    ["GET", "/codex/v1/models"],
    ["POST", "/xai/v1/responses"],
    ["POST", "/alpha/search"],
    ["POST", "/v1/images"],
    ["POST", "/v1/videos"],
    ["GET", "/v1beta/models"],
    ["POST", "/v1/messages/count_tokens"],
    ["GET", "/usage/codex"],
    ["GET", "/token-usage"],
  ]) {
    const response = await request(path, verb, undefined, created.apiKey)
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
      error: { code: "provider_not_allowed" },
    })
  }
  expect(
    (await request(base + "/health", "GET", undefined, created.apiKey)).status,
  ).toBe(401)
  const invalid = await request(
    "/models",
    "GET",
    undefined,
    "cpa_u_unrecognized",
  )
  expect(invalid.status).toBe(401)
  expect(await invalid.json()).toMatchObject({
    error: { code: "personal_copilot_key_invalid" },
  })
  expect(upstream).not.toHaveBeenCalled()
})

test("selects account-local models, headers, and hosts and shares a single token refresh", async () => {
  const original = { ...state }
  state.githubToken = "shared-test-grant"
  state.copilotToken = "shared-test-session"
  const encrypt = Buffer.from(encryptionKey, "base64")
  const account = async (id: string) =>
    (await copilotAccounts.authorize(
      {
        externalUserId: "vsda:" + id,
        githubLogin: "Employee-" + id,
        githubToken: "fake-grant-" + id,
        enterpriseDomain: domain,
        accountType: "enterprise",
        copilotPlan: "enterprise",
        copilotApiUrl: llmOrigin,
        oauthApp: "default",
        tokenBasedBilling: true,
      },
      encrypt,
    ))!
  const first = await account("a")
  const second = await account("b")
  const exchanges = new Map<string, number>()
  const upstream = setupFetch((url, init) => {
    const authorization = new Headers(init?.headers).get("authorization")
    if (url === apiOrigin + "/copilot_internal/v2/token") {
      if (!authorization?.startsWith("token fake-grant-"))
        throw new Error("Unbound grant")
      const id = authorization.slice(-1)
      const count = (exchanges.get(id) ?? 0) + 1
      exchanges.set(id, count)
      return Response.json({
        expires_at: Math.floor(now / 1000) + 3600,
        token: "fake-session-" + id + "-" + count,
        endpoints: { api: "https://copilot-" + id + "." + domain },
      })
    }

    const id = new URL(url).hostname.split(".")[0].slice(-1)
    if (url.endsWith("/models")) {
      expect(authorization).toBe("Bearer fake-session-" + id + "-1")
      expect(new Headers(init?.headers).get("editor-version")).toMatch(
        /^vscode\/\d/,
      )
      return Response.json({
        object: "list",
        data: [
          {
            id: "model-" + id,
            model_picker_enabled: true,
            capabilities: { type: "chat" },
          },
          {
            id: "hidden",
            model_picker_enabled: true,
            policy: { state: "disabled" },
            capabilities: { type: "chat" },
          },
        ],
      })
    }
    if (url.endsWith("/embeddings")) {
      expect(url).toBe("https://copilot-a." + domain + "/embeddings")
      if (authorization === "Bearer fake-session-a-1") {
        return Response.json(
          { error: { message: "sensitive upstream detail" } },
          { status: 401 },
        )
      }
      expect(authorization).toBe("Bearer fake-session-a-2")
      return Response.json({
        data: [{ embedding: [1, 2], index: 0 }],
        usage: { prompt_tokens: 0, total_tokens: 0 },
      })
    }
    throw new Error("Unexpected upstream " + url)
  })
  try {
    const responses = await Promise.all([
      request("/v1/models", "GET", undefined, first.apiKey),
      request("/models", "GET", undefined, first.apiKey),
      request("/v1/models", "GET", undefined, second.apiKey),
    ])
    for (const [i, response] of responses.entries()) {
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        data: [
          expect.objectContaining({ id: i === 2 ? "model-b" : "model-a" }),
        ],
      })
    }
    expect(Object.fromEntries(exchanges)).toEqual({ a: 1, b: 1 })
    const messages = [{ role: "user", content: "test" }]
    const callsBeforeDenial = upstream.mock.calls.length
    for (const [path, body] of [
      ["/v1/embeddings", { input: ["test"] }],
      ["/v1/responses", { input: "test" }],
      ["/v1/messages", { messages, max_tokens: 10 }],
      ["/v1/chat/completions", { messages }],
    ] as const) {
      const denied = await request(
        path,
        "POST",
        { ...body, model: "model-b" },
        first.apiKey,
      )
      expect(denied.status).toBe(403)
      expect(await denied.json()).toMatchObject({
        error: { code: "model_not_allowed" },
      })
    }
    expect(upstream.mock.calls.length).toBe(callsBeforeDenial)
    const payload = { input: ["test"], model: "model-a" }
    const responsesToRetry = await Promise.all([
      request("/v1/embeddings", "POST", payload, first.apiKey),
      request("/embeddings", "POST", payload, first.apiKey),
    ])
    expect(responsesToRetry.map((response) => response.status)).toEqual([
      200, 200,
    ])
    expect(Object.fromEntries(exchanges)).toEqual({ a: 2, b: 1 })
    expect(state.copilotToken).toBe("shared-test-session")
    expect(upstream.mock.calls.length).toBeGreaterThanOrEqual(8)
  } finally {
    Object.assign(state, original)
  }
})

test("rejects a Copilot token exchange authentication failure without retrying or exposing upstream data", async () => {
  const created = (await copilotAccounts.authorize(
    {
      externalUserId: "vsda:invalid-upstream",
      githubLogin: "Invalid-Upstream",
      githubToken: "bad-test-grant",
      enterpriseDomain: domain,
      accountType: "enterprise",
      copilotPlan: "enterprise",
      copilotApiUrl: llmOrigin,
      oauthApp: "default",
      tokenBasedBilling: true,
    },
    Buffer.from(encryptionKey, "base64"),
  ))!
  const upstream = setupFetch(() =>
    Response.json(
      { error: { message: "Bad test grant: secret value" } },
      { status: 403 },
    ),
  )
  const first = await request("/models", "GET", undefined, created.apiKey)
  expect(first.status).toBe(401)
  const text = await first.text()
  expect(text).toContain("copilot_upstream_auth_failed")
  expect(text).not.toContain("secret value")
  const second = await request("/models", "GET", undefined, created.apiKey)
  expect(second.status).toBe(401)
  expect(await copilotAccounts.findApiKey(created.apiKey)).toMatchObject({
    status: "auth_error",
  })
  expect(upstream).toHaveBeenCalledTimes(1)
})

test("cancelling in-flight verification prevents a late account mint", async () => {
  const entered = Promise.withResolvers<AbortSignal>()
  const entitlement = Promise.withResolvers<Response>()
  setupFetch((url, init) => {
    if (url === origin + "/login/device/code") return Response.json(deviceData)
    if (url === origin + "/login/oauth/access_token") {
      return Response.json({ access_token: "fake-cancelled-grant" })
    }
    if (url === apiOrigin + "/copilot_internal/user" && init?.signal) {
      entered.resolve(init.signal)
      return entitlement.promise
    }
    throw new Error("Unexpected upstream " + url)
  })
  const owner = { externalUserId: "vsda:cancelled" }
  const started = await request(base + "/device-auth/start", "POST", owner)
  const { flowId } = (await started.json()) as { flowId: string }
  const flowPath = base + "/device-auth/" + flowId
  advance(2)
  const controller = new AbortController()
  const polling = app.request(flowPath + "/poll", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + adminToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(owner),
    signal: controller.signal,
  })
  const signal = await entered.promise
  controller.abort()
  const cancel = await request(flowPath, "DELETE", owner)
  expect(await cancel.json()).toEqual({ cancelled: true })
  entitlement.resolve(Response.json(identity))
  expect(signal.aborted).toBe(true)
  expect(await (await polling).json()).toMatchObject({ status: "expired" })
  expect(await copilotAccounts.countActiveAccounts()).toBe(0)
})
