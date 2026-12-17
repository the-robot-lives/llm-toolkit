# packages/web — Browser UI

<!-- 〚📁:𓲤𓃀𓚚𓘰〛 packages web Layout :: Vite + React + Tailwind SPA layout. -->

Vite + React + Tailwind SPA. Browser talks to `:3100` via Vite proxy in dev; the Mac host loads the API-served `dist`.

```
web/
├── src/
│   ├── components/
│   │   ├── Layout.tsx               # sidebar (Skills first in Library); hides chrome for Mac
│   │   ├── LlmProfileForm.tsx       # LLM profile editor (provider presets, masked keys, model discovery)
│   │   ├── MarkdownView.tsx
│   │   ├── ReadinessGate.tsx        # warm-aware gate: blocks search until the index is ready (shows ETA)
│   │   ├── ArtifactSources.tsx      # per-provider artifact source picker (claude/codex/grok/gemini/opencode)
│   │   ├── ConversationValidation.tsx  # validation report / compatibility-issue display
│   │   ├── MemoryConnection.tsx     # remote-memory connection status + OAuth flow
│   │   └── ToborConnection.tsx      # tobor app connection status + OAuth flow
│   ├── context/
│   │   ├── HarnessContext.tsx       # harness filter (all/claude/codex/gemini/grok/agy/other)
│   │   └── IndexStatusContext.tsx   # shared index-status poller (progress + listing/full counts)
│   ├── lib/eta.ts                   # index-progress ETA math + formatting (formatEtaSec)
│   ├── hostBridge.ts                # Mac-host navigate / native-chrome flags
│   ├── hooks/useApi.ts
│   ├── pages/
│   │   ├── Explore.tsx              # / /search /browse — ReadinessGate-gated search/browse
│   │   ├── Thread.tsx               # /thread/:id
│   │   ├── Edit.tsx                 # /thread/:id/edit
│   │   ├── Convert.tsx              # /thread/:id/convert
│   │   ├── ContinueSession.tsx      # /thread/:id/continue and /validate-conversation
│   │   ├── MemoryReview.tsx         # /thread/:id/memories — review extracted memories
│   │   ├── Memories.tsx             # /memories — remote-memory browser
│   │   ├── Datasets.tsx / DatasetDetail.tsx
│   │   ├── ArtifactBrowser.tsx      # shared Skills/Agents/Commands/MCP catalog UI
│   │   ├── Skills.tsx               # /skills[/ :name]
│   │   ├── Agents.tsx               # /agents[/ :name] (family grouping via agentFamilies.ts)
│   │   ├── Commands.tsx             # /commands[/ :name]
│   │   ├── Mcp.tsx                  # /mcp[/ :name]
│   │   ├── agentFamilies.ts         # agent family/variant grouping metadata
│   │   ├── Prompts.tsx
│   │   ├── Tags.tsx
│   │   ├── Projects.tsx / ProjectDetail.tsx
│   │   ├── Services.tsx             # /services — managed service list/start/stop
│   │   ├── Settings.tsx
│   │   ├── SafetyWatch.tsx          # /safety-watch
│   │   ├── StyleGuide.tsx           # /style-guides[/ :slug]
│   │   └── Search.tsx / Browse.tsx / Dashboard.tsx   # present but unrouted (test-covered)
│   ├── services/sessionWorkflow.ts
│   ├── App.tsx                      # router: mounts Layout + all routes above
│   └── main.tsx
├── public/favicon.svg
├── index.html                       # injects the annotate widget on the dev server only (localhost:5173)
├── package.json
├── vite.config.ts
└── vitest.config.ts
```
