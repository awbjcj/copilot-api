---
name: copilot-api-code-review
description: Review Copilot API pull requests, commits or working-tree changes. Use the required structured output for pull requests.
---

# copilot-api Code Review

Use this for change-set reviews, including the required review in [the PR template](../../../.github/PULL_REQUEST_TEMPLATE.md).

## Scope and Baseline

Use the user's comparison when provided. Otherwise, choose the baseline that matches the review scope. Record the scope, baseline and rationale in the PR's `Context Checked` field.

- For an open PR, compare its head with the merge base of the actual target branch and PR head. Check the target branch's current behavior when it affects a finding.
- For a merged PR, compare the target before and after the integration. Use `git diff <merge>^1 <merge>` for a merge commit. For squash or rebase merges, compare the actual landed commit or range with its preceding target commit.
- For a single commit, compare against its parent. Use the first parent for a merge commit and the empty tree for an initial commit. For a committed branch without a merge target, use a verified development starting point.
- For an uncommitted review, use `HEAD` and inspect staged, unstaged, and relevant untracked files in scope. Use the empty tree for a working tree with no commits.

If the baseline cannot be confirmed, record the limitation. A verified failure of an explicit acceptance criterion can still be a finding when it is attributable to the requested change. Verify the prior behavior for any regression claim.

## Evidence

- For working-tree reviews, check `git status --short --untracked-files=all`, unstaged and staged diffs, and relevant untracked files. For committed changes inspect the selected range and related commits as needed.
- Never judge from a diff alone. Read the whole enclosing function, class or module for each hunk. Trace affected symbols, routes, commands and config through callers, contracts, tests, migrations and relevant docs. Check the affected package's instructions and scripts. Missing optional docs need not block review.
- Count only verified findings attributable to this change. Show how a supported input and state reach the defect, including timing and prerequisites for retries, partial failures and races. A forced test failure alone does not establish reachability. An unchanged helper can anchor an issue triggered by a changed caller.
- Verify regressions against the baseline under equivalent conditions. Check third-party behavior against installed code, official docs, tests or demonstrated project usage. Read related tests before claiming coverage is missing. Report material gaps and failed checks as limitations. Zero findings is valid.
- Each finding needs a `reason` (evidence, trigger, impact and baseline for regressions), exact `location`, concrete `fix` and `occurrences` (verified code locations, starting at 1).

## Severity Levels

- **CRITICAL (must fix)** applies to verified release-blocking impact such as outages, credential leakage, data loss, or broken core flows such as auth, provider resolution, translation, or streaming.
- **HIGH_PRIORITY (should fix before merge)** applies to verified defects with material user or operational impact, contract breaks, or a confirmed gap in verification required for acceptance.
- **SUGGESTION (non-blocking)** applies to verified, low-impact findings within the requested change.

## Suggestions

Keep potential improvements to unchanged behavior and unverified risks separate from counted findings. State the remaining uncertainty and a concrete next step. For PRs use the optional `Suggestions` field.

## Project Checks

Apply only the relevant checks. Follow [AGENTS.md](../../../AGENTS.md) and, for desktop, [desktop/AGENTS.md](../../../desktop/AGENTS.md) for package boundaries, conventions, test selection, log handling, 80% changed-code coverage, lint and typecheck. For docs only, verify the diff, paths and commands.

1. **Protocol & Translation Fidelity**
   - Verify OpenAI Chat Completions, Responses, Anthropic Messages and Gemini fields against `src/lib/types/`. Avoid `any` and guessed optional fields.
   - Both directions of a translation change are checked (request in, response out), including non-stream vs stream parity.
2. **Streaming & Realtime**
   - SSE and websocket paths (`src/services/responses-websocket*.ts`, `fetch-event-stream` usage) keep correct event ordering, emit completion/termination events, propagate mid-stream errors, and handle client abort/cancellation without leaked or unterminated streams.
   - Rate-limit and token-usage accounting (`packages/runtime/src/providers/copilot-rate-limit.ts`, `src/lib/providers/codex-rate-limit.ts`, `src/lib/token-usage/`) stays correct when a stream aborts partway.
3. **Auth, Credentials & Tokens**
   - Check authentication, authorization, token refresh and expiry, redaction, and atomic persistence in `src/auth.ts`, `src/lib/auth/`, and `packages/runtime/src/auth/` as applicable.
   - No tokens, secrets, or PII in logs, error messages, telemetry, client code, or committed config.
4. **Proxy, TLS & Networking**
   - Check `src/lib/http/proxy.ts`, `src/lib/http/tls.ts`, and `packages/runtime/src/http/electron-fetch.ts` for compatibility with corporate proxies and `NODE_USE_SYSTEM_CA`.
   - Check that request timeouts and cancellation use the established dispatcher (`src/lib/http/timeout-dispatcher.ts`) where applicable.
5. **Config & State Compatibility**
   - Check backward compatibility, safe migrations, and defaults for existing installs in `packages/runtime/src/config/`, `src/lib/storage/sqlite.ts`, and `packages/runtime/src/storage/atomic-file.ts`.
   - Public route and API contract changes under `src/routes/` are backward compatible or carry an explicit migration note.

- Check failure paths, races, resource cleanup, repeated I/O, parsing and unbounded buffering. Use existing route errors and `src/lib/logger.ts`. Avoid sensitive or noisy logs.
- Check dependency cost, security and licenses, deterministic tests, and bilingual usage docs when behavior changes. Verify `bun run build` for code changes and `bun run build:desktop` for desktop or shared server changes. CI checks are in [ci.yml](../../../.github/workflows/ci.yml).

## Review Output

For local reviews, lead with findings in severity order and give the evidence, location, impact and fix for each. State when none were found. Summarize the baseline and verification limits briefly.

## Pull Request Output

For a PR or an explicit request for structured output, write in English using these fields.

| Field | Contents |
| --- | --- |
| Summary | One-line verdict and main risk |
| Context Checked | Scope, baseline and rationale, evidence and material limitations |
| CHANGESET_SUMMARY | What changed and why, within about 100 words |
| CODE_REVIEW_SUMMARY | Exact block below |
| Suggestions | Optional uncounted follow-ups. Omit when empty. |
| Test Notes | Commands, results, changed-code coverage and verification limits |
| Release Risk | Low, medium or high, with evidence and remaining uncertainty |

```text
Review Decision: BLOCKING | NON_BLOCKING
Findings Total: <N> (CRITICAL=<n1>, HIGH_PRIORITY=<n2>, SUGGESTION=<n3>)

[CRITICAL]
1. reason=<reason>; location=<file>:<line>; fix=<action>; occurrences=<count>

[HIGH_PRIORITY]
1. reason=<reason>; location=<file>:<line>; fix=<action>; occurrences=<count>

[SUGGESTION]
1. reason=<reason>; location=<file>:<line>; fix=<action>; occurrences=<count>
```

- Always emit all three sections in the order shown.
- If a section has no entries, write `None` on the next line.
- `Review Decision` is `BLOCKING` when `CRITICAL > 0` or `HIGH_PRIORITY > 0`. Otherwise use `NON_BLOCKING`.
- `Findings Total` must equal the sum of the verified findings in `CRITICAL`, `HIGH_PRIORITY`, and `SUGGESTION`.
- Keep the structured field names unchanged. Put evidence inside `reason` and the exact anchor inside `location`. Do not add new fields to the structured block.

For PRs, prepare the full output for the template. Edit a PR body only with explicit user authorization.
