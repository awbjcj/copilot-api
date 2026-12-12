# Desktop App Guidelines

Extends [the root rules](../AGENTS.md). Run these commands from `desktop/` or use `bun run --cwd desktop <script>` from root.

## Boundaries

- `electron/` runs the main process and server lifecycle. `src/` is the React and Tailwind renderer for Electron and the web console. Use browser-safe `@copilot-api/core/*` in the renderer and `shared/`. Only main-process code and tests may use `@copilot-api/runtime/*`. Do not import the root gateway's `src/` or `~/*`.
- Keep IPC handlers in `electron/ipc/`, `electron/preload.ts` and `src/types/ipc.ts` in sync. Register handlers in `electron/ipc-handlers.ts` except `update:*` in `electron/main.ts`. Check `src/lib/web-api.ts` for the browser equivalent when changing shared UI.
- Preserve `contextIsolation: true`, `nodeIntegration: false`, narrow `contextBridge` APIs, main-process input validation and `ipcRenderer.off` listener cleanups. Preserve proxy/TLS handling in `electron-proxy.ts` and `bindElectronFetch`.
- Persist settings via `runSettingsTransaction` (`electron/settings-transaction.ts`). Reload running servers via `saveAndRefreshConfig`.
- Use semantic tokens in `src/index.css` (`.dark`). Keep `src/locales/en.ts` and `zh.ts` in sync (`useLanguage().t` in the renderer, `tMain` in main).
- Lazy-load `koffi` in `electron/windows-environment.ts` and keep native binaries in `asarUnpack`. Resolve packaged files via `app.isPackaged` and `process.resourcesPath` to match `build.extraResources`.

## Build and Verify

- `bun run build:server` bundles the gateway into `../dist/`. `bun run dev` starts Electron. `bun run package` (or `package:mac`, `package:win`, `package:linux`) builds both and packages into `release/`.
- After code changes run targeted tests (`bun test tests/<file>.test.ts` or `bun run test`), `bun run typecheck`, `bun run lint` and `bun run build` (Electron, `out/`). Use `bunx eslint --cache --fix <files>` here for targeted formatting. `bun run build:web` builds the browser console into `../dist/web/`.
- For DOM tests, use `createTestDom()` from `tests/helpers/dom.ts`, stub `window.electronAPI`, wrap interactions in `act(...)`, and call `cleanup()` in `afterEach`. Check light/dark themes and both locales for UI changes.
