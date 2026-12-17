import LLMToolkitKit
import SwiftUI

struct ContentView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        NavigationSplitView {
            SidebarView()
                .navigationSplitViewColumnWidth(min: 200, ideal: 228, max: 280)
        } detail: {
            ZStack(alignment: .topTrailing) {
                if model.route == .claudeMemory {
                    MemoryRootView()
                        .background(Nocturne.surface)
                } else {
                    ZStack {
                        ConsoleWebView(
                            baseURL: model.preferences.apiURL,
                            route: model.route,
                            harness: model.harness,
                            nativeChrome: model.preferences.useNativeChrome,
                            reloadToken: model.reloadToken,
                            onRoute: { model.applyRoute($0) },
                            onHarness: { model.harness = $0 },
                            onDidLoad: { model.webViewDidLoad = true }
                        )
                        .background(Nocturne.surface)
                        // Shown the moment it has content rather than when the (up to 3s stale)
                        // health poll agrees. The overlay below still covers it until /api/health
                        // answers, so a half-loaded console never shows on its own.
                        .opacity(model.webViewDidLoad ? 1 : 0)

                        if !model.health.isReady {
                            StartingOverlay()
                        }
                    }
                }

                // Above the console and the starting overlay alike, so it answers when they cannot.
                if model.showThreadOverview {
                    ThreadOverviewPanel()
                        .padding(12)
                        .transition(.move(edge: .trailing).combined(with: .opacity))
                }
            }
            .animation(.easeOut(duration: 0.2), value: model.showThreadOverview)
        }
        .navigationTitle(model.route.title)
        .toolbar { toolbar }
        .background(Nocturne.void)
        .focusedSceneValue(\.appModel, model)
        .task {
            model.start()
        }
        .onDisappear {
            model.stop()
        }
        .alert("Toolkit error", isPresented: errorAlertPresented) {
            Button("OK", role: .cancel) { model.lastError = nil }
        } message: {
            Text(model.lastError ?? "")
        }
    }

    private var errorAlertPresented: Binding<Bool> {
        Binding(
            get: { model.lastError != nil && model.health.isReady },
            set: { if !$0 { model.lastError = nil } }
        )
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        @Bindable var model = model
        ToolbarItemGroup(placement: .navigation) {
            Picker("Harness", selection: $model.harness) {
                ForEach(Harness.allCases) { item in
                    Text(item.title).tag(item)
                }
            }
            .pickerStyle(.segmented)
            .frame(maxWidth: 320)
        }
        ToolbarItem(placement: .principal) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(Nocturne.textMuted)
                TextField("Search conversations…", text: $model.searchText)
                    .textFieldStyle(.plain)
                    .frame(minWidth: 220)
                    .onSubmit { model.searchFromToolbar() }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(Nocturne.void, in: RoundedRectangle(cornerRadius: 8))
            .overlay(
                RoundedRectangle(cornerRadius: 8)
                    .stroke(Nocturne.border, lineWidth: 1)
            )
        }
        ToolbarItemGroup(placement: .primaryAction) {
            indexBadge
            Button("Reload", systemImage: "arrow.clockwise") {
                model.reloadConsole()
            }
            .help("Reload")
        }
    }

    private var indexBadge: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(model.health.apiOK ? Nocturne.success : Nocturne.danger)
                .frame(width: 7, height: 7)
            Text(model.health.indexStatus.map { $0.capitalized } ?? (model.health.apiOK ? "Ready" : "Starting"))
                .font(.caption)
                .foregroundStyle(Nocturne.textMuted)
        }
        .help(model.health.summary)
    }
}
