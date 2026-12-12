---
name: copilot-api-web-search
description: Search or inspect public pages when the user selects copilot-api, its web_search CLI, or /v1/alpha/search. Use for gateway search sessions and provider routing.
---

# Copilot API Alpha Search

Use the bundled CLI for gateway search. Use local tools for code and Git history, and authenticated integrations for private content. Do not send private material to a search provider.

Set the absolute script path from the directory containing this skill's `SKILL.md`.

```bash
export WEB_SEARCH="$PWD/scripts/web_search.mjs"
```

Use Node.js 20+ or Bun. Preview with `--dry-run` before sending complex or paid requests. Omit it to run. Verify `COPILOT_API_BASE_URL` (default `http://localhost:4141`) before sending data. For protected or non-loopback gateways, set `GITHUB_COPILOT_API_KEY` locally. Never request the key in chat, log it or pass it on the command line.

```bash
node "$WEB_SEARCH" search --query "copilot-api web search" --response-length medium --dry-run
```

- Repeat `--query` for multiple searches. Save the printed Session ID for follow-ups. References are session-scoped. Pass `--session-id <id>` to `open --ref turn0search0`, `find --ref turn0view0 --pattern "<term>"` or `click --ref turn0view0 --link-id <n>`. A public URL can also be opened directly.
- Use `structured` for finance, weather, sports or time, and `raw --commands-json` or `--commands-file` for combined commands. `--format json` exposes `results[]`. Cite the returned public URLs. Keep reference IDs internal. Note provider warnings, especially unsupported image queries and screenshots on Responses fallback.
- The CLI defaults to `gpt-6-luna`. Top-level requests prefer native Codex when configured and `alphaSearchCodexPriority` is enabled. For explicit routing use `--model provider/model` or `--provider <name>` (provider-scoped route). Official DeepSeek supports native search. Messages-backed targets can use the configured `alphaSearchModel` for Responses fallback.
- `--out` does not overwrite existing files unless `--force` is passed. Only overwrite with authorization.

See [CLI examples](references/cli.md) for flags and multi-turn recipes and [search API](references/api.md) for routing, session limits and accounting.
