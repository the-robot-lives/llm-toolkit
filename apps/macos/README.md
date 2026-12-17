# LLM Toolkit for macOS

Native Mac host for llm-toolkit. It starts or attaches to the local Hono
process (`:3100`) and loads the console the API itself serves. There is no
separate Vite/web connection and no connection sheet.

## Requirements

- macOS 14+
- Xcode / Swift 5.10+
- Node 18+ and pnpm 8+ (to run the local API + Vite console)

## Run

From this directory:

```bash
make run          # swift run LLMToolkit
make test         # route catalog + locator + launch-plan tests
make app          # assemble .build/LLM Toolkit.app
make install      # same as make install-osx from the repo root
```

From the toolkit root:

```bash
make install-osx  # build + copy /Applications/LLM Toolkit.app
make macos        # tests + debug build
make macos-run    # launch the Mac app without installing
```

`make install` is the CLI + completions path and does not install the .app.
`install-osx`, `install-macos`, `install/osx`, and `install/macos` are aliases.
Override the destination with `INSTALL_DIR=$HOME/Applications`.

On first launch the app probes `http://localhost:3100/api/health`. If that
is down it locates the checkout, builds the console into `packages/web/dist`
if needed, and starts the API. Override the checkout with
`LLM_TOOLKIT_ROOT` or Settings → Checkout.

### API launch: built bundle first, dev fallback

The supervisor resolves the launch command from one filesystem fact — does a
compiled API bundle exist under the toolkit root?

- **Bundle present** (the packaged app path): `node packages/api/dist/api/src/index.js`,
  run from the toolkit root. `make app` / `make install-osx` build the bundle
  first (`pnpm --filter @llm-toolkit/api build`, i.e. `tsc`), so the shipped
  app starts the production build — no tsx, no watch, fast startup. Native
  deps (`better-sqlite3`, `sqlite-vec`) are *not* bundled: the compiled entry
  keeps them as plain requires, resolved from the toolkit root's
  `node_modules` at runtime. The `@llm-toolkit/shared` workspace import
  resolves to its `src/*.ts` and needs Node 22.18+ (built-in type stripping;
  no enums/namespaces are used, so stripping suffices).
- **Bundle absent** (dev checkout without a build): the previous behaviour,
  `pnpm dev:api` (tsx dev server).

Both modes serve the console out of `packages/web/dist` and keep the
build-it-if-missing guard for it, and both get `PORT` pinned from the app's
API URL. The choice lives in one pure function,
`ServerSupervisor.launchScript(rootPath:bundleEntryPath:)`, with the entry
candidates in `apiBundleEntryCandidates(toolkitRoot:)` — covered by
`LaunchCommandResolutionTests`.

`make app` runs the `api-bundle` target first and fails hard if the tsc build
fails (or if pnpm is missing and no bundle exists), so an install never
silently ships a dev-mode app.

The console appears as soon as the web view has loaded, not on the next
health poll. The health poll runs every 1s until the API first answers (and
while the Thread Overview panel is open), then every 3s, backing off by 1s per
consecutive failure to at most 10s. Locating the checkout, spawning the console
and tailing its log all run off the main thread, and stopping the console on
window close no longer blocks the UI.

## Console map (parity)

| Mac destination | Web route |
|---|---|
| Explore | `/`, `/search`, `/browse` |
| Safety Watch | `/safety-watch` |
| Thread / Edit / Convert / Continue | `/thread/:id`, `/edit`, `/convert`, `/continue` |
| Datasets / Dataset | `/datasets`, `/datasets/:name` |
| Prompts | `/prompts` |
| Skills | `/skills`, `/skills/:name` |
| Agents | `/agents`, `/agents/:name` |
| Commands | `/commands`, `/commands/:name` |
| MCP | `/mcp`, `/mcp/:name` |
| Tags | `/tags` |
| Projects / Project | `/projects`, `/projects/:slug` |
| Settings | `/settings` |
| Style Guide | `/style-guides`, `/style-guides/:slug` |

Merge (`SCR-08`) is not a web route yet, so it is not in the Mac app either.

Menus: **Go** (⌘1–⌘9), **Harness**, **Conversation** (edit/convert/continue/clone/archive), **Index**.

### Thread Overview (⌘⌥T)

**Index → Thread Overview** opens a native panel over the console. It is SwiftUI, not a web
route, so it still answers when the console cannot render. It shows:

- **Processes** — the supervising shell this app launched (pid, running, uptime); the API's
  reachability and measured probe latency; per-service status/pid/uptime. The API is a grandchild
  of the launch shell, so the host has no pid for it: pid/uptime/RSS appear only when the API
  reports them itself via `GET /api/dev/health`, and stay `—` on an API build without that route.
- **Indexer** — phase, current/total, the file being worked, and a rate/ETA computed on the Mac
  from consecutive `/api/index/status` snapshots.
- **Readiness** — LLM, embeddings, vector store and event-loop lag, all from `/api/dev/health`.
- **Console log** — the last 40 lines of `~/Library/Logs/LLMToolkit/console.log`.

The panel polls nothing of its own; the app's single health poll loop feeds it, at 1s while the
panel is open.

When *Use native Mac chrome* is on (default), the web sidebar/header hide and
the SwiftUI sidebar drives the same pages. Turn it off in Settings to see the
browser chrome unchanged.

## Branding

Timely-style generated art lives under `Assets/` and is compiled into the
bundle:

| Asset | Use |
|---|---|
| `Assets/LLMToolkitIcon-1024.png` | Dock / app icon master |
| `Resources/LLMToolkit.icns` | `CFBundleIconFile` |
| `WatchdogHero.png` | Connection pane banner |
| `WatchdogCompanion.png` | Sidebar + Settings mark |

```bash
make icon   # iconset + icns from the 1024 master
```

Prompt contracts: `Assets/*.media.prompt`.

## Layout

```
apps/macos/
├── Package.swift
├── Makefile
├── Info.plist
├── Sources/LLMToolkitKit/     # routes, prefs, locator, stamp, health, API, supervisor
├── Sources/LLMToolkit/        # SwiftUI app, WKWebView host, menus
└── Tests/LLMToolkitTests/
```
