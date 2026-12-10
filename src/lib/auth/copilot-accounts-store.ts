import { createHash, randomBytes, randomUUID } from "node:crypto"

import { encryptCopilotCredential } from "./credential-crypto"
import type { CopilotOAuthApp } from "./copilot-account-config"
import { registerProcessCleanup } from "../process-cleanup"
import { getSqliteDbPath } from "@copilot-api/runtime/storage/paths"
import { SqliteDbStore, type SqliteDatabase } from "../storage/sqlite"

export const PERSONAL_COPILOT_KEY_PREFIX = "cpa_u_"
const LAST_USED_INTERVAL_MS = 60_000
const MAX_TRACKED_KEYS = 5_000

export interface CopilotAccountRow {
  id: string
  external_user_id: string
  enterprise_domain: string
  oauth_app: CopilotOAuthApp
  github_login: string
  copilot_plan: string | null
  account_type: string
  copilot_api_url: string | null
  token_based_billing: number | null
  encrypted_github_token: string
  status: "active" | "auth_error" | "revoked"
  created_at_ms: number
  updated_at_ms: number
  last_used_at_ms: number | null
}

interface CopilotAccountKeyRow {
  id: string
  account_id: string
  key_prefix: string
  label: string | null
  enabled: number
  revoked_at_ms: number | null
  status: CopilotAccountRow["status"]
}

interface AuthorizeCopilotAccount {
  externalUserId: string
  enterpriseDomain: string
  oauthApp: CopilotOAuthApp
  githubLogin: string
  githubToken: string
  copilotPlan: string | null
  accountType: string
  copilotApiUrl: string
  tokenBasedBilling: boolean | null
  label?: string
}

export class GitHubLoginAlreadyLinkedError extends Error {}

function initializeAccounts(db: SqliteDatabase): void {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS copilot_accounts (
      id TEXT PRIMARY KEY,
      external_user_id TEXT NOT NULL UNIQUE,
      enterprise_domain TEXT NOT NULL,
      oauth_app TEXT NOT NULL,
      github_login TEXT NOT NULL,
      github_login_lower TEXT NOT NULL,
      copilot_plan TEXT,
      account_type TEXT NOT NULL DEFAULT 'enterprise',
      copilot_api_url TEXT,
      token_based_billing INTEGER,
      encrypted_github_token TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      last_error TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      last_used_at_ms INTEGER,
      UNIQUE(enterprise_domain, github_login_lower)
    );
    CREATE TABLE IF NOT EXISTS copilot_account_api_keys (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES copilot_accounts(id) ON DELETE CASCADE,
      key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      label TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at_ms INTEGER NOT NULL,
      revoked_at_ms INTEGER,
      last_used_at_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS ix_copilot_account_api_keys_account
      ON copilot_account_api_keys(account_id, enabled);
  `)
}

function publicAccount(
  row: CopilotAccountRow,
  key?: Pick<CopilotAccountKeyRow, "id" | "key_prefix"> | null,
) {
  return {
    id: row.id,
    externalUserId: row.external_user_id,
    enterpriseDomain: row.enterprise_domain,
    githubLogin: row.github_login,
    copilotPlan: row.copilot_plan,
    status: row.status,
    keyId: key?.id ?? null,
    keyPrefix: key?.key_prefix ?? null,
    createdAt: new Date(row.created_at_ms).toISOString(),
    updatedAt: new Date(row.updated_at_ms).toISOString(),
    lastUsedAt:
      row.last_used_at_ms === null ?
        null
      : new Date(row.last_used_at_ms).toISOString(),
  }
}

function transaction<T>(db: SqliteDatabase, action: () => T): T {
  db.exec("BEGIN IMMEDIATE")
  try {
    const result = action()
    db.exec("COMMIT")
    return result
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

export class CopilotAccountsStore {
  private readonly sqlite: SqliteDbStore
  private readonly lastUsed = new Map<string, number>()

  constructor(getPath: () => string = getSqliteDbPath) {
    this.sqlite = new SqliteDbStore({ getPath, initialize: initializeAccounts })
  }

  async close() {
    this.lastUsed.clear()
    await this.sqlite.close()
  }

  async authorize(
    input: AuthorizeCopilotAccount,
    encryptionKey: Buffer,
    canAuthorize: () => boolean = () => true,
  ) {
    const db = await this.sqlite.getDb()
    const now = Date.now()
    const githubLoginLower = input.githubLogin.toLowerCase()
    return transaction(db, () => {
      if (!canAuthorize()) return undefined
      const linked = db
        .prepare<{ external_user_id: string }>(
          `
        SELECT external_user_id FROM copilot_accounts
        WHERE enterprise_domain = ? AND github_login_lower = ?
      `,
        )
        .get(input.enterpriseDomain, githubLoginLower)
      if (linked && linked.external_user_id !== input.externalUserId) {
        throw new GitHubLoginAlreadyLinkedError(
          "GitHub Enterprise login is already linked",
        )
      }
      const existing = db
        .prepare<{
          id: string
        }>("SELECT id FROM copilot_accounts WHERE external_user_id = ?")
        .get(input.externalUserId)
      const id = existing?.id ?? "ghacct_" + randomUUID()
      const encryptedToken = encryptCopilotCredential(
        input.githubToken,
        encryptionKey,
        id,
        input.enterpriseDomain,
      )
      const apiKey =
        PERSONAL_COPILOT_KEY_PREFIX + randomBytes(32).toString("base64url")
      const apiKeyId = "cpkey_" + randomUUID()
      const keyPrefix = apiKey.slice(0, 10)
      const account = db
        .prepare<CopilotAccountRow>(
          `
        INSERT INTO copilot_accounts (
          id, external_user_id, enterprise_domain, oauth_app, github_login, github_login_lower,
          copilot_plan, account_type, copilot_api_url, token_based_billing, encrypted_github_token,
          created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(external_user_id) DO UPDATE SET
          enterprise_domain=excluded.enterprise_domain, oauth_app=excluded.oauth_app,
          github_login=excluded.github_login, github_login_lower=excluded.github_login_lower,
          copilot_plan=excluded.copilot_plan, account_type=excluded.account_type,
          copilot_api_url=excluded.copilot_api_url, token_based_billing=excluded.token_based_billing,
          encrypted_github_token=excluded.encrypted_github_token, updated_at_ms=excluded.updated_at_ms,
          status='active', last_error=NULL
        RETURNING *
      `,
        )
        .get(
          id,
          input.externalUserId,
          input.enterpriseDomain,
          input.oauthApp,
          input.githubLogin,
          githubLoginLower,
          input.copilotPlan,
          input.accountType,
          input.copilotApiUrl,
          input.tokenBasedBilling === null ?
            null
          : Number(input.tokenBasedBilling),
          encryptedToken,
          now,
          now,
        )
      if (!account) throw new Error("Unable to save Copilot account")
      db.prepare(
        `
        UPDATE copilot_account_api_keys SET enabled = 0, revoked_at_ms = ?
        WHERE account_id = ? AND enabled = 1
      `,
      ).run(now, id)
      db.prepare(
        `
        INSERT INTO copilot_account_api_keys (id, account_id, key_hash, key_prefix, label, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?)
      `,
      ).run(
        apiKeyId,
        id,
        hashApiKey(apiKey),
        keyPrefix,
        input.label ?? null,
        now,
      )
      return {
        account: publicAccount(account, {
          id: apiKeyId,
          key_prefix: keyPrefix,
        }),
        apiKey,
        apiKeyId,
      }
    })
  }

  async findApiKey(rawKey: string) {
    const db = await this.sqlite.getDb()
    return db
      .prepare<CopilotAccountKeyRow>(
        `
      SELECT k.id, k.account_id, k.key_prefix, k.label, k.enabled, k.revoked_at_ms, a.status
      FROM copilot_account_api_keys k
      JOIN copilot_accounts a ON a.id = k.account_id
      WHERE k.key_hash = ?
    `,
      )
      .get(hashApiKey(rawKey))
  }

  async getAccount(id: string, apiKeyId?: string) {
    const db = await this.sqlite.getDb()
    return db
      .prepare<CopilotAccountRow>(
        `
      SELECT a.* FROM copilot_accounts a WHERE a.id = ? AND (
        ? IS NULL OR EXISTS (
          SELECT 1 FROM copilot_account_api_keys k
          WHERE k.account_id = a.id AND k.id = ? AND k.enabled = 1 AND k.revoked_at_ms IS NULL
        )
      )
    `,
      )
      .get(id, apiKeyId ?? null, apiKeyId ?? null)
  }

  async countActiveAccounts(): Promise<number> {
    const db = await this.sqlite.getDb()
    return (
      db
        .prepare<{
          count: number
        }>(
          "SELECT count(*) AS count FROM copilot_accounts WHERE status = 'active'",
        )
        .get()?.count ?? 0
    )
  }

  async listAccounts() {
    const db = await this.sqlite.getDb()
    return db
      .prepare<
        CopilotAccountRow & { key_id: string | null; key_prefix: string | null }
      >(
        `
      SELECT a.*, k.id AS key_id, k.key_prefix
      FROM copilot_accounts a
      LEFT JOIN copilot_account_api_keys k ON k.account_id = a.id AND k.enabled = 1
      ORDER BY a.created_at_ms, a.id
    `,
      )
      .all()
      .map((row) =>
        publicAccount(
          row,
          row.key_id && row.key_prefix ?
            { id: row.key_id, key_prefix: row.key_prefix }
          : null,
        ),
      )
  }

  async markAuthError(account: CopilotAccountRow): Promise<boolean> {
    const db = await this.sqlite.getDb()
    return Boolean(
      db
        .prepare(
          `
      UPDATE copilot_accounts SET status = 'auth_error', last_error = 'copilot_upstream_auth_failed', updated_at_ms = ?
      WHERE id = ? AND encrypted_github_token = ? AND status = 'active'
    `,
        )
        .run(Date.now(), account.id, account.encrypted_github_token).changes,
    )
  }

  async revokeAccount(accountId: string, apiKeyId?: string): Promise<boolean> {
    const db = await this.sqlite.getDb()
    return Boolean(
      db
        .prepare(
          `
      DELETE FROM copilot_accounts WHERE id = ? AND (
        ? IS NULL OR EXISTS (
          SELECT 1 FROM copilot_account_api_keys k
          WHERE k.account_id = copilot_accounts.id AND k.id = ? AND k.enabled = 1
        )
      )
    `,
        )
        .run(accountId, apiKeyId ?? null, apiKeyId ?? null).changes,
    )
  }

  touchApiKey(keyId: string, accountId: string): void {
    const now = Date.now()
    const previous = this.lastUsed.get(keyId)
    if (previous !== undefined && now - previous < LAST_USED_INTERVAL_MS) return
    this.lastUsed.delete(keyId)
    this.lastUsed.set(keyId, now)
    if (this.lastUsed.size > MAX_TRACKED_KEYS) {
      const oldest = this.lastUsed.keys().next().value
      if (oldest) this.lastUsed.delete(oldest)
    }
    void this.sqlite
      .getDb()
      .then((db) =>
        transaction(db, () => {
          const touched = db
            .prepare(
              `
        UPDATE copilot_account_api_keys SET last_used_at_ms = ?
        WHERE id = ? AND enabled = 1
      `,
            )
            .run(now, keyId)
          if (touched.changes)
            db.prepare(
              "UPDATE copilot_accounts SET last_used_at_ms = ? WHERE id = ?",
            ).run(now, accountId)
        }),
      )
      .catch(() => {})
  }
}

function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex")
}

export const copilotAccounts = new CopilotAccountsStore()
registerProcessCleanup(() => copilotAccounts.close())
