import Foundation

public struct LaunchPlan: Equatable, Sendable {
    public var executable: URL
    public var arguments: [String]
    public var currentDirectory: URL
    public var environment: [String: String]

    public init(
        executable: URL,
        arguments: [String],
        currentDirectory: URL,
        environment: [String: String]
    ) {
        self.executable = executable
        self.arguments = arguments
        self.currentDirectory = currentDirectory
        self.environment = environment
    }
}

public enum ServerSupervisorError: LocalizedError, Equatable {
    case toolkitRootNotFound
    case alreadyRunning
    case launchFailed(String)

    public var errorDescription: String? {
        switch self {
        case .toolkitRootNotFound:
            return "Could not find the llm-toolkit checkout. Set the toolkit root in Settings or install the llm-toolkit launcher."
        case .alreadyRunning:
            return "Already running."
        case .launchFailed(let message):
            return message
        }
    }
}

public struct ServerSupervisor: Sendable {
    public var locator: ToolkitLocator
    public var shellURL: URL
    public var pathEnvironment: [String: String]

    public init(
        locator: ToolkitLocator = ToolkitLocator(),
        shellURL: URL = URL(fileURLWithPath: "/bin/zsh"),
        pathEnvironment: [String: String] = ProcessInfo.processInfo.environment
    ) {
        self.locator = locator
        self.shellURL = shellURL
        self.pathEnvironment = pathEnvironment
    }

    public func resolveRoot(preferences: AppPreferences) -> URL? {
        locator.locate(explicitRoot: preferences.toolkitRootURL)
    }

    /// Candidates for the compiled API entry point, most preferred first. `pnpm --filter
    /// @llm-toolkit/api build` (tsc) emits `dist/api/src/index.js` because the shared workspace
    /// package is compiled alongside the API; `dist/index.js` is the flat layout a future bundler
    /// would produce. Native deps (better-sqlite3, sqlite-vec) are not bundled: the bundle keeps
    /// them as plain `require`s resolved from the toolkit root's node_modules, so launching is a
    /// bare `node <entry>` with no packing step.
    public static func apiBundleEntryCandidates(toolkitRoot: URL) -> [URL] {
        [
            "packages/api/dist/api/src/index.js",
            "packages/api/dist/index.js",
        ]
        .map { toolkitRoot.appendingPathComponent($0) }
    }

    /// Pure launch-command resolution. `bundleEntryPath` is the existing compiled entry (the first
    /// existing candidate from `apiBundleEntryCandidates`), or nil for a dev checkout without a
    /// build — which falls back to the tsx dev server. Both modes serve the console out of
    /// `packages/web/dist`, so both keep the build-it-if-missing guard. Static and free of I/O so
    /// tests can pin the choice without touching the filesystem.
    public static func launchScript(rootPath: String, bundleEntryPath: String?) -> String {
        let guardWebDist = "if [ ! -f packages/web/dist/index.html ]; then pnpm --filter @llm-toolkit/web build; fi"
        if let entry = bundleEntryPath {
            return "cd \(shellQuote(rootPath)) && \(guardWebDist) && node \(shellQuote(entry))"
        }
        return "cd \(shellQuote(rootPath)) && \(guardWebDist) && pnpm dev:api"
    }

    public func makeLaunchPlan(preferences: AppPreferences) throws -> LaunchPlan {
        guard let root = resolveRoot(preferences: preferences) else {
            throw ServerSupervisorError.toolkitRootNotFound
        }
        let bundleEntry = Self.apiBundleEntryCandidates(toolkitRoot: root)
            .first { FileManager.default.fileExists(atPath: $0.path) }?
            .path
        let script = Self.launchScript(rootPath: root.path, bundleEntryPath: bundleEntry)
        var environment = pathEnvironment
        if environment["PORT"] == nil {
            environment["PORT"] = "\(preferences.apiURL.port ?? 3100)"
        }
        return LaunchPlan(
            executable: shellURL,
            arguments: ["-lc", script],
            currentDirectory: root,
            environment: environment
        )
    }

    public func start(preferences: AppPreferences) throws -> Process {
        let plan = try makeLaunchPlan(preferences: preferences)
        let process = Process()
        process.executableURL = plan.executable
        process.arguments = plan.arguments
        process.currentDirectoryURL = plan.currentDirectory
        process.environment = plan.environment
        process.standardOutput = logFileHandle()
        process.standardError = process.standardOutput
        do {
            try process.run()
        } catch {
            throw ServerSupervisorError.launchFailed(error.localizedDescription)
        }
        return process
    }

    /// Asks the process to exit. Synchronous by design and safe on any actor: `terminate()` is a
    /// single `kill(SIGTERM)` syscall, so the signal is guaranteed to be *sent* before this returns
    /// — even if the caller (the app) quits a moment later.
    public func terminate(_ process: Process) {
        guard process.isRunning else { return }
        process.terminate()
    }

    /// Waits for the process to exit and escalates to SIGINT (`interrupt()`) if it ignores the
    /// request for `gracePeriod`. Never blocks a thread — it suspends on `Task.sleep` between
    /// 50ms checks — so await it from a detached task, not on the main actor.
    /// Bounded at `gracePeriod` (2s) plus `escalationWindow` (1s): 3s in total. A cancelled caller
    /// stops waiting early; the escalation still goes out first, so nothing is left on SIGTERM alone.
    public func awaitExit(
        _ process: Process,
        gracePeriod: TimeInterval = 2,
        escalationWindow: TimeInterval = 1
    ) async {
        let box = ProcessBox(process)
        if await box.waitForExit(within: gracePeriod) { return }
        guard process.isRunning else { return }
        process.interrupt()
        _ = await box.waitForExit(within: escalationWindow)
    }

    /// Terminate, then wait with escalation. `await` this from a detached task; callers that must
    /// guarantee the signal was sent before returning (quit paths) use the two phases separately.
    public func stop(_ process: Process) async {
        terminate(process)
        await awaitExit(process)
    }

    /// `~/Library/Logs/LLMToolkit/console.log` — stdout and stderr of the supervised console.
    public static func consoleLogURL(fileManager: FileManager = .default) -> URL {
        fileManager.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/LLMToolkit/console.log", isDirectory: false)
    }

    private func logFileHandle() -> FileHandle? {
        let file = Self.consoleLogURL()
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        if !FileManager.default.fileExists(atPath: file.path) {
            FileManager.default.createFile(atPath: file.path, contents: nil)
        }
        return try? FileHandle(forWritingTo: file)
    }

    public static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    public func shellQuote(_ value: String) -> String {
        Self.shellQuote(value)
    }
}

/// Foundation's `Process` predates concurrency annotations. This box carries one across an
/// isolation boundary (the supervisor spawns it off the main actor and hands it back, or the quit
/// path hands it to a detached task). A process that is being stopped may be polled by the
/// detached stopper and by a relaunch waiting for the port; both only ever read `isRunning`.
public final class ProcessBox: @unchecked Sendable {
    public let process: Process

    public init(_ process: Process) {
        self.process = process
    }

    /// True once the process has exited; false if `seconds` elapsed first, or the caller was
    /// cancelled (it then stops waiting at once instead of spinning on a sleep that throws).
    /// Suspends between checks.
    public func waitForExit(within seconds: TimeInterval) async -> Bool {
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(seconds)
        while process.isRunning {
            if clock.now >= deadline { return false }
            do {
                try await Task.sleep(for: .milliseconds(50))
            } catch {
                return false
            }
        }
        return true
    }
}
