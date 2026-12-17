# Project Layout — Summary

<!-- 〚📁:𓮺𐦆𓏸𓶦〛 Project Layout Summary :: Condensed monorepo tree for quick orientation. -->

```
llm-toolkit/
├── .gemini/                    # Gemini review-agent config + styleguide
├── .github/                    # CI workflows (GitHub Actions)
├── .meta/                      # doc-pointer registry (pointers.yaml)
├── bin/llm-toolkit             # Launcher (api/web/zellij, CLI, skill proxy)
├── packages/
│   ├── api/                    # Hono REST + SQLite/FTS/vectors; claude/codex/gemini/grok/agy indexing
│   │   └── src/{routes,services}/ + services/native/ (per-harness importers)
│   │                          + native/ (claude-memory napi)
│   ├── cli/                    # Ink TUI + one-shot commands
│   │   └── src/{commands,interactive}/
│   ├── shared/                 # Types, parsers, portable-conversation, ensureApi
│   └── web/                    # Vite + React + Tailwind SPA
│       └── src/{components,context,lib,pages,hostBridge.ts}/
├── apps/macos/                 # SwiftUI + WKWebView host
│   └── Sources/{LLMToolkitKit,LLMToolkit} + Packages/ClaudeMemoryKit
├── crates/                     # Rust workspace: claude-memory core + napi node binding
├── skill-manage/               # Rust skill/agent/command linker
├── completions/                # bash + zsh
├── design/                     # Logos, mockups, style guide, sitemap
├── docs/
│   ├── arch/                   # data-flow, storage, agent-watch-dog, skills
│   ├── howto/
│   └── layout/                 # api, cli, shared, web, macos
├── project-management/         # Personas, screens (01–48), user stories
├── test/                       # cross-package node test helper
├── CHANGELOG.md
├── INSTALL.md
├── Makefile                    # install + install-osx
├── package.json
└── README.md
```
