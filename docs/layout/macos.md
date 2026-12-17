# apps/macos — Native Mac host

<!-- 〚📁:𔒰𓳣𔋶𔇷〛 apps macos Layout :: SwiftUI Mac host layout: WKWebView shell, supervisor, health client. -->

SwiftUI app that hosts the API-served SPA in WKWebView (`:3100`). Same routes as the browser; native sidebar/menus when chrome is on.

```
macos/
├── Package.swift
├── Makefile                    # build / test / run / app / install-osx
├── Info.plist                  # com.noizu.llm-toolkit
├── README.md
├── Assets/                     # icon masters + media.prompt
├── Resources/                  # LLMToolkit.icns / iconset
├── scripts/generate-app-icon.sh
├── Packages/
│   └── ClaudeMemoryKit/        # Swift REST client for /api/memory (never touches FS; see docs/claude-memory-contract.md)
├── Sources/
│   ├── LLMToolkitKit/          # Testable core
│   │   ├── ConsoleRoute.swift  #   1:1 map of packages/web/src/App.tsx
│   │   ├── Harness.swift
│   │   ├── AppPreferences.swift
│   │   ├── ToolkitLocator.swift
│   │   ├── ToolkitRootStamp.swift
│   │   ├── HealthClient.swift
│   │   ├── ToolkitAPIClient.swift
│   │   ├── MemoryModel.swift   # local memory mirror models for the native memory UI
│   │   └── ServerSupervisor.swift
│   └── LLMToolkit/             # App target
│       ├── LLMToolkitApp.swift
│       ├── AppModel.swift
│       ├── AppCommands.swift   # Go ⌘1–⌘9; Agents/Commands/MCP unnumbered
│       ├── Branding.swift
│       ├── Resources/          # AppMark.png + watchdog hero/companion art
│       ├── Theme/Nocturne.swift
│       └── Views/
│           ├── ContentView.swift
│           ├── SidebarView.swift
│           ├── ConsoleWebView.swift
│           ├── ConnectionPane.swift
│           ├── MemoryRootView.swift     # native /memories browser
│           ├── MemoryDetailView.swift   # single-memory detail pane
│           └── SettingsView.swift
└── Tests/LLMToolkitTests/
```

`hostBridge.ts` lets the host hide web chrome and drive navigate/harness. Install stamps checkout path into `Contents/Resources/toolkit-root.txt`.
