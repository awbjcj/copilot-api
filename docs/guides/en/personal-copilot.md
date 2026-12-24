# Personal GitHub Enterprise Copilot accounts

For [Docker Compose](docker.md), set `COPILOT_API_IMAGE` to an image built from this fork. Keep the Compose port on loopback or a private application network and have your application call the gateway's admin endpoints server to server.

- Set `COPILOT_API_ENTERPRISE_URL` to the single GitHub Enterprise hostname, such as `company.ghe.com`.
- Set `COPILOT_API_CREDENTIAL_ENCRYPTION_KEY` to a randomly generated 32-byte key encoded as base64 or 64 hexadecimal characters. Preserve the key alongside your secure backup of the gateway database.
- Set `COPILOT_API_ADMIN_API_KEY` to a separate random secret. Configure that same value as `COPILOT_API_ADMIN_KEY` in VSDA.
- Set `COPILOT_API_OAUTH_APP=opencode` if your tenant uses the OpenCode OAuth app. Leave it empty to use the Copilot Chat app.

The gateway can start in personal account mode without a shared GitHub token. Use `GET /admin/copilot-accounts/health` with the admin bearer credential to confirm that account authorization is configured before enabling it in VSDA. Gateway SQLite stores encrypted OAuth grants and hashes of the minted user keys. Re-authorize linked accounts after replacing the credential encryption key, and rotate the gateway admin secret and its VSDA counterpart together.
