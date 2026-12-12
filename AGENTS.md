# Repository Guidelines

Keep changes scoped to the request. Use ES modules, strict TypeScript, camelCase for values and PascalCase for types. Derive fields from the actual contracts. Avoid `any`.

## Workspace

Install once from the root with `bun install --frozen-lockfile`. The workspaces share `bun.lock` and use isolated linking.

- The Bun gateway lives in `src/`. Use `~/*` imports. HTTP handlers live in `routes/`, provider integrations in `services/`, and protocol contracts (Chat Completions, Responses, Messages, Gemini) in `lib/types/`.
- Keep browser-safe contracts, validation and client presets in `packages/core/`. Keep Node-only config, storage, auth and catalog code in `packages/runtime/`.
- For `desktop/` changes, read [desktop/AGENTS.md](desktop/AGENTS.md). The React renderer also powers the web console. `pages/` holds static assets and `plugin/` contains client and gateway plugins.
- `bun run dev` / `bun run start` run the gateway with system CAs. `bun run build` builds the package and web console. `bun run build:desktop` builds only the desktop server bundle.

## Verification

For docs only, check referenced paths, commands and the diff. For code, run affected tests, lint and typecheck. Expand checks for shared changes.

- Run `bun run lint` and `bun run typecheck` at root. Use `bun run lint:all` and `bun run typecheck:all` to include desktop. Root ESLint excludes `desktop/` and `plugin/`. Format with the affected package's ESLint (`bun run lint --fix <files>` at root). Never run standalone Prettier.
- Put Bun `*.test.ts` files in `tests/` or `desktop/tests/`. Plugin tests can live under `plugin/`. Redirect both test streams to a temporary log. Inspect and report only the summary, relevant failures and changed-code coverage.
- `bun run test:changed` selects uncommitted changes and runs the full suite for `packages/` changes. Use explicit paths for runtime file reads, subprocesses or missed dependencies, e.g. `bun test --isolate tests/provider-resolver.test.ts`. `bun run test:full` covers gateway, desktop and plugins.
- Require at least 80% unit test coverage on changed code. Run `bun test --isolate --coverage <test-files>` and check the changed executable lines. Cover relevant translation, provider, auth, config and streaming edge cases.

## Security and PRs

Never commit credentials or generated secrets. Check proxy, TLS, auth and token refresh changes carefully, especially in `src/lib/`, `src/auth.ts` and `packages/runtime/src/auth/`.

Use short imperative Conventional Commit subjects. Follow the [PR template](.github/PULL_REQUEST_TEMPLATE.md) for the required project review, related issues, check results and UI screenshots.
