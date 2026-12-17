import XCTest
@testable import LLMToolkitKit

/// `stop` used to sleep on the calling thread for up to 2s (and, before that, on the main actor).
/// These pin down the behaviour that replaced it: a prompt return for a cooperative child, and the
/// SIGINT escalation — inside the 3s bound — for one that ignores SIGTERM.
final class ServerSupervisorTests: XCTestCase {
    private let supervisor = ServerSupervisor()

    override func setUp() {
        super.setUp()
        continueAfterFailure = false
    }

    /// A child that is still starting up has no handlers yet, so a signal sent at once would race
    /// its own interpreter. These scripts install their handlers, then print `ready` and spin.
    private static func script(ignoringInt: Bool) -> String {
        let intHandler = ignoringInt ? "\"IGNORE\"" : "sub { exit 0 }"
        return "$| = 1; $SIG{TERM} = \"IGNORE\"; $SIG{INT} = \(intHandler); print \"ready\\n\"; while (1) { select(undef, undef, undef, 0.05) }"
    }

    private func launch(_ executable: String, _ arguments: [String], output: Pipe? = nil) throws -> Process {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        try process.run()
        addTeardownBlock { [process] in
            // Never leave a test's child behind, whatever the assertions did.
            if process.isRunning {
                kill(process.processIdentifier, SIGKILL)
                process.waitUntilExit()
            }
        }
        return process
    }

    /// Launches a script that ignores SIGTERM and returns once that is actually in effect.
    private func launchStubborn(ignoringInt: Bool = false) async throws -> Process {
        let output = Pipe()
        let child = try launch("/usr/bin/perl", ["-e", Self.script(ignoringInt: ignoringInt)], output: output)
        for try await line in output.fileHandleForReading.bytes.lines {
            if line == "ready" { return child }
        }
        throw StubError.childNeverBecameReady
    }

    private enum StubError: Error {
        case childNeverBecameReady
    }

    /// Polls until `condition` holds; false if it never does within `timeout`.
    private func wait(timeout: TimeInterval, until condition: () -> Bool) async -> Bool {
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(timeout)
        while !condition() {
            if clock.now >= deadline { return false }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return true
    }

    func testStopReturnsPromptlyWhenTheChildHonoursSIGTERM() async throws {
        let child = try launch("/bin/sleep", ["30"])
        let clock = ContinuousClock()
        let started = clock.now

        await supervisor.stop(child)
        let elapsed = clock.now - started

        XCTAssertFalse(child.isRunning)
        XCTAssertLessThan(elapsed, .seconds(1), "a cooperative child must not cost the caller the grace period")
    }

    func testStopEscalatesToSIGINTWithinTheBoundWhenSIGTERMIsIgnored() async throws {
        let child = try await launchStubborn()
        let clock = ContinuousClock()
        let started = clock.now

        await supervisor.stop(child)
        let elapsed = HealthClient.milliseconds(clock.now - started)

        XCTAssertFalse(child.isRunning, "SIGINT must have ended it")
        XCTAssertGreaterThanOrEqual(elapsed, 1_900, "it should have had most of the 2s grace period")
        XCTAssertLessThan(elapsed, 3_000, "grace (2s) plus escalation window (1s) is the hard bound")
    }

    func testAwaitExitWithShorterWindowsStillEscalates() async throws {
        let child = try await launchStubborn()
        let clock = ContinuousClock()
        let started = clock.now

        await supervisor.awaitExit(child, gracePeriod: 0.2, escalationWindow: 1)
        let elapsed = HealthClient.milliseconds(clock.now - started)

        XCTAssertFalse(child.isRunning)
        XCTAssertGreaterThanOrEqual(elapsed, 200)
        XCTAssertLessThan(elapsed, 1_000)
    }

    func testAwaitExitGivesUpAfterTheBound() async throws {
        // Ignores both signals, so the wait must end on its own rather than hang.
        let child = try await launchStubborn(ignoringInt: true)
        let clock = ContinuousClock()
        let started = clock.now

        await supervisor.awaitExit(child, gracePeriod: 0.2, escalationWindow: 0.2)
        let elapsed = HealthClient.milliseconds(clock.now - started)

        XCTAssertTrue(child.isRunning, "nothing stronger than SIGINT is ever sent")
        XCTAssertGreaterThanOrEqual(elapsed, 350)
        XCTAssertLessThan(elapsed, 1_200, "bounded: it returns instead of waiting forever")
    }

    func testACancelledWaitStopsWaitingButStillEscalates() async throws {
        let child = try await launchStubborn()
        supervisor.terminate(child)
        let waiter = Task {
            await self.supervisor.awaitExit(child, gracePeriod: 5, escalationWindow: 5)
        }
        try await Task.sleep(for: .milliseconds(150))
        let clock = ContinuousClock()
        let started = clock.now
        waiter.cancel()
        await waiter.value
        let elapsed = clock.now - started

        // Without cancellation handling this would spin for the full 10s.
        XCTAssertLessThan(elapsed, .seconds(1))
        let exited = await wait(timeout: 2) { !child.isRunning }
        XCTAssertTrue(exited, "cancelling the wait must not leave the child on SIGTERM alone")
    }

    func testTerminateIgnoresAnAlreadyExitedProcess() throws {
        let child = try launch("/usr/bin/true", [])
        child.waitUntilExit()
        supervisor.terminate(child)
        XCTAssertFalse(child.isRunning)
    }

    func testTerminateSendsSIGTERMAndNothingStronger() async throws {
        let child = try launch("/bin/sleep", ["30"])
        supervisor.terminate(child)
        let exited = await wait(timeout: 2) { !child.isRunning }
        XCTAssertTrue(exited)
        child.waitUntilExit()
        XCTAssertEqual(child.terminationReason, .uncaughtSignal)
        XCTAssertEqual(child.terminationStatus, SIGTERM)
    }
}

/// Lane D (perf fan-out): the supervisor used to launch the API through `pnpm dev:api` (tsx dev
/// server) unconditionally. These pin the new resolution: a compiled `tsc` bundle under
/// `packages/api/dist` wins; a dev checkout without one keeps the old fallback.
final class LaunchCommandResolutionTests: XCTestCase {
    private let root = URL(fileURLWithPath: "/tmp/llm-toolkit-root")

    func testBundleCandidatesPreferTscLayout() {
        let candidates = ServerSupervisor.apiBundleEntryCandidates(toolkitRoot: root)
        XCTAssertEqual(candidates.first?.path, root.appendingPathComponent("packages/api/dist/api/src/index.js").path)
        XCTAssertEqual(candidates.last?.path, root.appendingPathComponent("packages/api/dist/index.js").path)
    }

    func testLaunchScriptRunsNodeWhenABundleEntryExists() {
        let entry = root.appendingPathComponent("packages/api/dist/api/src/index.js").path
        let script = ServerSupervisor.launchScript(rootPath: root.path, bundleEntryPath: entry)
        XCTAssertTrue(script.contains("node \(ServerSupervisor.shellQuote(entry))"))
        XCTAssertFalse(script.contains("pnpm dev:api"))
        // Both modes still serve the console out of packages/web/dist, so the build-if-missing guard stays.
        XCTAssertTrue(script.contains("packages/web/dist/index.html"))
        XCTAssertTrue(script.contains("cd \(ServerSupervisor.shellQuote(root.path))"))
    }

    func testLaunchScriptFallsBackToDevModeWithoutABundle() {
        let script = ServerSupervisor.launchScript(rootPath: root.path, bundleEntryPath: nil)
        XCTAssertTrue(script.contains("pnpm dev:api"))
        XCTAssertFalse(script.contains("node "))
    }

    /// End to end through `makeLaunchPlan`: a toolkit root that *has* the compiled entry must plan
    /// `node <entry>`; the same root without it must keep planning the dev fallback. The launch
    /// itself still runs off the main thread via `start()` — unchanged.
    func testMakeLaunchPlanChoosesBasedOnBundleExistence() throws {
        let temp = FileManager.default.temporaryDirectory
            .appendingPathComponent("llm-toolkit-launch-res-\(UUID().uuidString)", isDirectory: true)
        let entry = temp.appendingPathComponent("packages/api/dist/api/src/index.js")
        try FileManager.default.createDirectory(at: entry.deletingLastPathComponent(), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: temp.appendingPathComponent("packages/web"), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: temp.appendingPathComponent("bin"), withIntermediateDirectories: true)
        try Data("console.log('bundle')\n".utf8).write(to: entry)
        try Data("{}".utf8).write(to: temp.appendingPathComponent("packages/web/package.json"))
        try Data("{}".utf8).write(to: temp.appendingPathComponent("packages/api/package.json"))
        try Data("#!/bin/bash\n".utf8).write(to: temp.appendingPathComponent("bin/llm-toolkit"))
        defer { try? FileManager.default.removeItem(at: temp) }

        let supervisor = ServerSupervisor(
            locator: ToolkitLocator(
                environment: [:],
                homeDirectory: temp,
                currentDirectory: temp,
                considerCompilationPath: false
            ),
            pathEnvironment: ["PATH": "/usr/bin"]
        )
        var prefs = AppPreferences()
        prefs.toolkitRootPath = temp.path

        let built = try supervisor.makeLaunchPlan(preferences: prefs)
        XCTAssertTrue(built.arguments[1].contains("node \(ServerSupervisor.shellQuote(entry.path))"))
        XCTAssertFalse(built.arguments[1].contains("pnpm dev:api"))

        try FileManager.default.removeItem(at: entry)
        let fallback = try supervisor.makeLaunchPlan(preferences: prefs)
        XCTAssertTrue(fallback.arguments[1].contains("pnpm dev:api"))
        XCTAssertFalse(fallback.arguments[1].contains("node "))
        XCTAssertEqual(fallback.environment["PORT"], "3100", "dev fallback keeps the PORT pinning")
    }
}
