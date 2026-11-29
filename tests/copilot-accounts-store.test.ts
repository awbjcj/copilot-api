import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  CopilotAccountsStore,
  GitHubLoginAlreadyLinkedError,
} from "~/lib/auth/copilot-accounts-store"
import {
  decryptCopilotCredential,
  encryptCopilotCredential,
  parseCredentialEncryptionKey,
} from "~/lib/auth/credential-crypto"
import { openSqliteDatabase } from "~/lib/storage/sqlite"

const key = Buffer.alloc(32, 0x72)
const domain = "company.ghe.com"
const grant = {
  externalUserId: "vsda:a",
  githubLogin: "Employee",
  githubToken: "fake-oauth-token",
  enterpriseDomain: domain,
  accountType: "enterprise",
  copilotPlan: "enterprise",
  copilotApiUrl: "https://copilot-api." + domain,
  oauthApp: "default" as const,
  tokenBasedBilling: true,
}
let directory: string
let path: string
let store: CopilotAccountsStore

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "copilot-accounts-"))
  path = join(directory, "gateway.sqlite")
  store = new CopilotAccountsStore(() => path)
})

afterEach(async () => {
  await store.close()
  rmSync(directory, { recursive: true, force: true })
})

test("accepts 32-byte keys and authenticates the ciphertext, account and tenant", () => {
  expect(parseCredentialEncryptionKey(key.toString("hex"))).toEqual(key)
  expect(parseCredentialEncryptionKey(key.toString("base64"))).toEqual(key)
  expect(parseCredentialEncryptionKey("wrong")).toBeNull()
  expect(parseCredentialEncryptionKey()).toBeNull()
  const encrypted = encryptCopilotCredential(
    grant.githubToken,
    key,
    "account",
    domain,
  )
  expect(encrypted).not.toContain(grant.githubToken)
  expect(decryptCopilotCredential(encrypted, key, "account", domain)).toBe(
    grant.githubToken,
  )
  expect(() =>
    decryptCopilotCredential(encrypted, key, "other", domain),
  ).toThrow()
  expect(() =>
    decryptCopilotCredential(encrypted, key, "account", "other.ghe.com"),
  ).toThrow()
  expect(() =>
    decryptCopilotCredential(encrypted, Buffer.alloc(32, 8), "account", domain),
  ).toThrow()
  const bytes = Buffer.from(encrypted.slice(3), "base64")
  bytes[12] ^= 1
  expect(() =>
    decryptCopilotCredential(
      "v1:" + bytes.toString("base64"),
      key,
      "account",
      domain,
    ),
  ).toThrow()
  expect(() =>
    decryptCopilotCredential("v2:unused", key, "account", domain),
  ).toThrow()
})

test("stores only encrypted grants and hashed keys, rotates atomically, and cascades revoke", async () => {
  const first = (await store.authorize(grant, key))!
  expect(first.apiKey).toMatch(/^cpa_u_[\w-]{43}$/)
  expect(await store.findApiKey(first.apiKey)).toMatchObject({
    id: first.apiKeyId,
    enabled: 1,
  })
  expect(await store.findApiKey(first.apiKey + "x")).toBeFalsy()
  const conflict = await store
    .authorize(
      { ...grant, externalUserId: "vsda:b", githubLogin: "EMPLOYEE" },
      key,
    )
    .catch((error: unknown) => error)
  expect(conflict).toBeInstanceOf(GitHubLoginAlreadyLinkedError)
  const previous = (await store.getAccount(first.account.id))!
  const second = (await store.authorize(
    { ...grant, githubToken: "renewed-token" },
    key,
  ))!
  expect(second.account.id).toBe(first.account.id)
  expect(second.apiKey).not.toBe(first.apiKey)
  expect(await store.getAccount(first.account.id, first.apiKeyId)).toBeFalsy()
  const retiredKey = await store.findApiKey(first.apiKey)
  expect(retiredKey?.enabled).toBe(0)
  expect(typeof retiredKey?.revoked_at_ms).toBe("number")
  expect(await store.markAuthError(previous)).toBe(false)
  const current = (await store.getAccount(first.account.id, second.apiKeyId))!
  expect(
    decryptCopilotCredential(
      current.encrypted_github_token,
      key,
      current.id,
      domain,
    ),
  ).toBe("renewed-token")
  expect(await store.markAuthError(current)).toBe(true)
  expect(await store.findApiKey(second.apiKey)).toMatchObject({
    status: "auth_error",
  })
  expect(await store.countActiveAccounts()).toBe(0)

  const db = await openSqliteDatabase(path)
  try {
    expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({
      journal_mode: "wal",
    })
    expect(
      JSON.stringify(
        db.prepare("SELECT * FROM copilot_account_api_keys").all(),
      ),
    ).not.toContain(second.apiKey)
    expect(JSON.stringify(await store.listAccounts())).not.toContain(
      "renewed-token",
    )
    expect(await store.revokeAccount(first.account.id, first.apiKeyId)).toBe(
      false,
    )
    expect(await store.revokeAccount(first.account.id, second.apiKeyId)).toBe(
      true,
    )
    expect(db.prepare("SELECT * FROM copilot_account_api_keys").all()).toEqual(
      [],
    )
  } finally {
    db.close?.()
  }
})
