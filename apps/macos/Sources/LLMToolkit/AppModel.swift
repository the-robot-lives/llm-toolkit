import AppKit
import ClaudeMemoryKit
import Foundation
import LLMToolkitKit
import Observation

@MainActor
@Observable
final class AppModel {
    var preferences: AppPreferences {
        didSet {
            // Bindings write on every toggle even when nothing changed; ignore those.
            guard oldValue != preferences else { return }
            if oldValue.toolkitRootPath != preferences.toolkitRootPath {
                Task { await refreshResolvedToolkitRoot() }
            }
            schedulePreferenceSave()
        }
    }
    var route: ConsoleRoute = .explore
    var harness: Harness = .claude
    var health = ServiceHealth()
    var isStarting = false
    var banner: String?
    var reloadToken = 0
    var searchText = ""
    var lastError: String?

    /// Checkout the supervisor will launch. Resolved once at bootstrap and again only when the
    /// checkout preference changes (it used to be computed on every Settings body evaluation).
    private(set) var resolvedToolkitRoot: URL?
    /// The web view has committed a document, so there is a console worth showing.
    var webViewDidLoad = false

    // Thread Overview panel (⌘⌥T). Refreshed by the one poll loop; no loop of its own.
    var showThreadOverview = false
    private(set) var apiProbeLatencyMs: Int?
    private(set) var devHealth: DevHealthReport?
    /// True once a probe that asked for `/api/dev/health` has returned since the panel opened.
    /// Until then a nil `devHealth` means "still asking", not "this API does not serve it".
    private(set) var devHealthChecked = false
    private(set) var indexEstimate: IndexProgressTracker.Estimate?
    private(set) var consoleLogLines: [String] = []
    private(set) var supervisedShell: SupervisedShell?

    /// The `/bin/zsh -lc` this app launched. The API itself is a grandchild of that shell, so the
    /// host has no pid for it — reachability and latency are the honest signals there.
    struct SupervisedShell: Equatable {
        var pid: Int32
        var isRunning: Bool
        var uptimeSeconds: TimeInterval?
    }

    /// Lazily-created native Claude Memory state; the client is rebuilt from
    /// live preferences so an apiURL change takes effect on the next load.
    var memory: MemoryModel {
        if let memoryModel { return memoryModel }
        let model = MemoryModel(serviceFactory: { [apiURL = self.preferences.apiURL] in
            ClaudeMemoryAPI(baseURL: apiURL)
        })
        memoryModel = model
        return model
    }

    @ObservationIgnored private let store: any PreferenceStore
    @ObservationIgnored private let healthClient: any HealthChecking
    @ObservationIgnored private var supervisor: ServerSupervisor
    @ObservationIgnored private var child: Process?
    @ObservationIgnored private var childLaunchedAt: Date?
    @ObservationIgnored private var startedChild = false
    @ObservationIgnored private var launching = false
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var napTask: Task<Void, Never>?
    @ObservationIgnored private var probeTask: Task<HealthProbe, Never>?
    @ObservationIgnored private var preferenceSaveTask: Task<Void, Never>?
    @ObservationIgnored private var terminationObserver: NSObjectProtocol?
    @ObservationIgnored private var everReachedReady = false
    @ObservationIgnored private var consecutiveFailures = 0
    @ObservationIgnored private var rootResolution = 0
    @ObservationIgnored private var lastReloadRequest = Date.distantPast
    @ObservationIgnored private var progressTracker = IndexProgressTracker()
    @ObservationIgnored private var memoryModel: MemoryModel?

    init(
        store: any PreferenceStore = UserDefaultsPreferenceStore(),
        healthClient: any HealthChecking = HealthClient(),
        supervisor: ServerSupervisor? = nil
    ) {
        self.store = store
        self.healthClient = healthClient
        let stamped = ToolkitRootStamp.bundledRoot()
        self.supervisor = supervisor ?? ServerSupervisor(
            locator: ToolkitLocator(extraCandidates: stamped.map { [$0] } ?? [])
        )
        self.preferences = store.load()
        // A debounced save must not be lost to ⌘Q, which does not reliably run `onDisappear`.
        terminationObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.willTerminateNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.flushPendingPreferenceSave() }
        }
    }

    deinit {
        if let terminationObserver {
            NotificationCenter.default.removeObserver(terminationObserver)
        }
    }

    var windowTitle: String {
        "\(route.title) — LLM Toolkit"
    }

    var canOperateOnThread: Bool {
        route.threadID != nil
    }

    // MARK: - Lifecycle

    func start() {
        startPolling()
    }

    /// Idempotent: one poll loop per model, however many callers ask.
    private func startPolling() {
        guard pollTask == nil else { return }
        pollTask = Task {
            await bootstrap()
            await pollLoop()
        }
    }

    /// Cancels polling, flushes a pending preference write and — when this app launched the
    /// console and "Stop on quit" is on — asks it to exit. Nothing here waits: SIGTERM is a
    /// single `kill` syscall sent before returning, and the wait/SIGINT escalation runs detached.
    func stop() {
        pollTask?.cancel()
        pollTask = nil
        napTask?.cancel()
        napTask = nil
        flushPendingPreferenceSave()
        guard preferences.stopServersOnQuit, startedChild, let child else { return }
        supervisor.terminate(child)
        // The `child` reference is kept: a window reopened moments later then waits for it to exit
        // instead of launching a second console over a port the first one still holds.
        startedChild = false
        childLaunchedAt = nil
        supervisedShell = currentShellState()
        let handoff = ProcessBox(child)
        let supervisor = supervisor
        Task.detached(priority: .utility) {
            await supervisor.awaitExit(handoff.process)
        }
    }

    // MARK: - Polling

    /// The only loop in the app. Cadence: 1s until the API first answers, while a launch is in
    /// flight, or while the Thread Overview is open; then 3s, backing off to 10s if it goes away.
    private func pollLoop() async {
        while !Task.isCancelled {
            await refreshHealth()
            if showThreadOverview {
                await refreshConsoleLog()
            }
            await nap(for: pollInterval)
        }
    }

    private var pollInterval: TimeInterval {
        HealthPollCadence.interval(
            everSucceeded: everReachedReady,
            isReady: health.isReady,
            consecutiveFailures: consecutiveFailures,
            wantsFast: showThreadOverview || launching
        )
    }

    /// Interruptible sleep: cancelling `napTask` (`wakePollLoop`, `stop`) ends it early so the
    /// loop re-reads its cadence right away instead of finishing a stale 10s nap.
    private func nap(for seconds: TimeInterval) async {
        let sleeper = Task<Void, Never> {
            do {
                try await Task.sleep(for: .seconds(seconds))
            } catch {
                // Cancelled: wake early.
            }
        }
        napTask = sleeper
        await sleeper.value
        if napTask == sleeper { napTask = nil }
    }

    private func wakePollLoop() {
        napTask?.cancel()
    }

    /// Probes once. Concurrent callers (poll loop, a launch waiting on readiness, the Recheck
    /// button) share one in-flight request rather than stacking extra probes.
    func refreshHealth() async {
        if let inFlight = probeTask {
            _ = await inFlight.value
            return
        }
        let client = healthClient
        let apiURL = preferences.apiURL
        let diagnostics = showThreadOverview
        let task = Task { await client.probe(apiURL: apiURL, diagnostics: diagnostics) }
        probeTask = task
        let result = await task.value
        probeTask = nil
        apply(result, diagnostics: diagnostics)
        // The panel was opened while a plain probe was already in flight. Ask again now rather
        // than a whole interval later, so its "—" rows stay that way only for a moment.
        if !diagnostics, showThreadOverview {
            await refreshHealth()
        }
    }

    private func apply(_ result: HealthProbe, diagnostics: Bool) {
        if result.health != health { health = result.health }
        if health.isReady {
            everReachedReady = true
            consecutiveFailures = 0
        } else {
            consecutiveFailures = min(consecutiveFailures + 1, 1_000)
        }
        apiProbeLatencyMs = result.probeLatencyMs
        devHealth = result.devHealth
        if diagnostics { devHealthChecked = true }
        supervisedShell = currentShellState()
        // Rate/ETA only mean something while a phase is actually running; resting phases reset
        // the history so the next run starts from a clean slate.
        if health.isReady, let progress = health.progress, progress.isActive {
            indexEstimate = progressTracker.record(progress, at: ProcessInfo.processInfo.systemUptime)
        } else {
            progressTracker.reset()
            indexEstimate = nil
        }
        // The web view may have failed its first load because the API was not up yet. Now that
        // it answers, load again so the console appears instead of an empty pane. Rate limited:
        // a load takes a moment and must not be restarted out from under itself every poll.
        let showsWebView = route != .claudeMemory
        if health.isReady, showsWebView, !webViewDidLoad,
           Date().timeIntervalSince(lastReloadRequest) >= 5 {
            lastReloadRequest = Date()
            reloadConsole()
        }
    }

    private func currentShellState() -> SupervisedShell? {
        guard let child else { return nil }
        return SupervisedShell(
            pid: child.processIdentifier,
            isRunning: child.isRunning,
            uptimeSeconds: childLaunchedAt.map { Date().timeIntervalSince($0) }
        )
    }

    private func refreshConsoleLog() async {
        let url = ServerSupervisor.consoleLogURL()
        let lines = await Task.detached(priority: .utility) { try? ConsoleLogTail.read(from: url) }.value ?? []
        if lines != consoleLogLines { consoleLogLines = lines }
    }

    func setThreadOverview(_ visible: Bool) {
        guard showThreadOverview != visible else { return }
        showThreadOverview = visible
        guard visible else { return }
        devHealthChecked = false
        // Answer immediately instead of after the current (possibly 10s) nap; the probe and the
        // woken loop coalesce into one request.
        wakePollLoop()
        Task {
            await refreshHealth()
            await refreshConsoleLog()
        }
    }

    // MARK: - Preferences

    /// Coalesces a burst of edits (typing a path, flipping toggles) into one write.
    private func schedulePreferenceSave() {
        preferenceSaveTask?.cancel()
        preferenceSaveTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(300))
            guard let self, !Task.isCancelled else { return }
            self.preferenceSaveTask = nil
            self.store.save(self.preferences)
        }
    }

    /// Writes an edit that is still inside the debounce window. Called on every quit path.
    func flushPendingPreferenceSave() {
        guard let task = preferenceSaveTask else { return }
        preferenceSaveTask = nil
        task.cancel()
        store.save(preferences)
    }

    private func refreshResolvedToolkitRoot() async {
        let locator = supervisor.locator
        let explicitRoot = preferences.toolkitRootURL
        rootResolution += 1
        let generation = rootResolution
        let root = await Task.detached(priority: .utility) {
            locator.locate(explicitRoot: explicitRoot)
        }.value
        // A newer request (the user kept typing) supersedes this one.
        if generation == rootResolution, resolvedToolkitRoot != root { resolvedToolkitRoot = root }
    }

    // MARK: - Actions

    func applyRoute(_ next: ConsoleRoute) {
        if route != next {
            route = next
        }
    }

    func open(_ item: SidebarItem) {
        applyRoute(item.route)
    }

    func searchFromToolbar() {
        applyRoute(.explore(query: searchText))
    }

    func reloadConsole() {
        reloadToken += 1
    }

    func revealInBrowser() {
        if let url = route.url(relativeTo: preferences.apiURL) {
            NSWorkspace.shared.open(url)
        }
    }

    func chooseToolkitRoot() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = "Use Folder"
        panel.message = "Select the llm-toolkit checkout (the folder that contains packages/api)."
        if let current = preferences.toolkitRootURL {
            panel.directoryURL = current
        }
        if panel.runModal() == .OK, let url = panel.url {
            preferences.toolkitRootPath = url.path
        }
    }

    func startServers() async {
        if health.isReady {
            banner = "Console is already running."
            return
        }
        guard !launching else {
            banner = "Launch already in progress."
            return
        }
        launching = true
        isStarting = true
        lastError = nil
        defer {
            launching = false
            isStarting = false
        }
        // Launching counts as "wants fast" for the poll loop. Make sure one is alive: the Settings
        // window can start the console with the main window closed.
        startPolling()
        wakePollLoop()
        do {
            if let existing = child, startedChild, existing.isRunning {
                banner = "Launch already in progress."
            } else {
                // A console this app is still stopping (the window was closed moments ago) finishes
                // exiting first — the detached stop escalates to SIGINT at 2s and gives up at 3s.
                if let existing = child, existing.isRunning {
                    _ = await ProcessBox(existing).waitForExit(within: 3.5)
                }
                let supervisor = supervisor
                let preferences = preferences
                // Spawning (posix_spawn) and opening the log file both touch the disk, so they
                // run detached rather than on the main actor.
                child = try await Task.detached(priority: .userInitiated) {
                    ProcessBox(try supervisor.start(preferences: preferences))
                }.value.process
                startedChild = true
                childLaunchedAt = Date()
                supervisedShell = currentShellState()
                banner = "Starting…"
            }
            let deadline = ContinuousClock.now + .seconds(20)
            while !health.isReady, ContinuousClock.now < deadline, !Task.isCancelled {
                // Probe from here rather than leaning on the poll loop: on the auto-start path this
                // runs inside `bootstrap`, before that loop has begun. When the loop is already up
                // the two share one in-flight request.
                await refreshHealth()
                if health.isReady { break }
                try? await Task.sleep(for: .milliseconds(500))
            }
            // `stop()` cancelled the wait (the window closed mid-launch): nothing failed, so
            // leave the error state alone rather than report an unreachable console later.
            if Task.isCancelled { return }
            if health.isReady {
                banner = "Console ready."
                // A web view that never loaded is already being loaded by `apply`; only stale
                // content from an earlier run needs a reload.
                if webViewDidLoad { reloadConsole() }
            } else {
                lastError = "Could not reach the local toolkit. Check Settings for the checkout path."
            }
        } catch {
            lastError = error.localizedDescription
        }
    }

    func cloneCurrentThread() async {
        guard let id = route.threadID else { return }
        do {
            let client = ToolkitAPIClient(apiURL: preferences.apiURL)
            let result = try await client.cloneConversation(id: id)
            applyRoute(.thread(id: result.id))
            banner = "Cloned thread \(result.id)"
        } catch {
            lastError = error.localizedDescription
        }
    }

    func archiveCurrentThread() async {
        guard let id = route.threadID else { return }
        do {
            let client = ToolkitAPIClient(apiURL: preferences.apiURL)
            try await client.archiveConversation(id: id)
            banner = "Archived thread"
            applyRoute(.explore)
        } catch {
            lastError = error.localizedDescription
        }
    }

    func rebuildIndex() async {
        do {
            let client = ToolkitAPIClient(apiURL: preferences.apiURL)
            try await client.rebuildIndex()
            banner = "Index rebuild requested"
            progressTracker.reset()
            await refreshHealth()
        } catch {
            lastError = error.localizedDescription
        }
    }

    func openThreadAction(_ suffix: ThreadAction) {
        guard let id = route.threadID else { return }
        switch suffix {
        case .view: applyRoute(.thread(id: id))
        case .edit: applyRoute(.threadEdit(id: id))
        case .convert: applyRoute(.threadConvert(id: id))
        case .continueSession: applyRoute(.threadContinue(id: id))
        }
    }

    private func bootstrap() async {
        await refreshResolvedToolkitRoot()
        await refreshHealth()
        if !health.isReady, preferences.autoStartServers {
            await startServers()
        }
    }
}

enum ThreadAction {
    case view
    case edit
    case convert
    case continueSession
}
