import XCTest
@testable import LLMToolkitKit

/// Serves canned responses without opening a socket, and records what was asked of it.
/// Routes are keyed by path; anything unrouted answers 404; a path in `failures` errors out.
final class StubURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var routes: [String: (status: Int, body: String)] = [:]
    private static var failures: Set<String> = []
    private static var requests: [String] = []

    static func route(_ path: String, status: Int = 200, body: String) {
        lock.lock()
        defer { lock.unlock() }
        routes[path] = (status, body)
    }

    /// Makes the request fail as if the server were unreachable.
    static func fail(_ path: String) {
        lock.lock()
        defer { lock.unlock() }
        failures.insert(path)
    }

    static var requestedPaths: [String] {
        lock.lock()
        defer { lock.unlock() }
        return requests
    }

    static func reset() {
        lock.lock()
        defer { lock.unlock() }
        routes = [:]
        failures = []
        requests = []
    }

    static func makeSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        return URLSession(configuration: configuration)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        Self.lock.lock()
        let canned = Self.routes[url.path]
        let unreachable = Self.failures.contains(url.path)
        Self.requests.append(url.path)
        Self.lock.unlock()
        if unreachable {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        let status = canned?.status ?? 404
        let body = canned?.body ?? "{}"
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

/// Mirrors the `{ "data": … }` envelope every API route uses.
private struct Envelope: Decodable {
    var data: IndexStatus
}

final class HealthClientTests: XCTestCase {
    private let base = URL(string: "http://stub.local:3100")!

    override func setUp() {
        super.setUp()
        StubURLProtocol.reset()
    }

    private func makeClient() -> HealthClient {
        HealthClient(session: StubURLProtocol.makeSession())
    }

    private func json(_ text: String) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
    }

    // MARK: - Decoding

    /// The shape `GET /api/index/status` returns today, plus the keys the API may add later.
    func testDecodesIndexStatusFixtureIncludingProgress() throws {
        let fixture = """
        {
          "data": {
            "status": "ready",
            "lastIndexed": "2026-12-17T01:02:03.000Z",
            "conversationCount": 412,
            "progress": {
              "phase": "describe",
              "current": 37,
              "total": 120,
              "currentFile": "~/.claude/projects/x/session.jsonl",
              "llm": "glm-5.4",
              "startedAtMs": 1766000000000,
              "phaseStartedAtMs": 1766000005000,
              "ratePerSec": 4.25
            }
          }
        }
        """
        let status = try JSONDecoder().decode(Envelope.self, from: Data(fixture.utf8)).data

        XCTAssertEqual(status.status, "ready")
        XCTAssertEqual(status.lastIndexed, "2026-12-17T01:02:03.000Z")
        XCTAssertEqual(status.conversationCount, 412)

        let progress = try XCTUnwrap(status.progress)
        XCTAssertEqual(progress.phase, "describe")
        XCTAssertEqual(progress.current, 37)
        XCTAssertEqual(progress.total, 120)
        XCTAssertEqual(progress.currentFile, "~/.claude/projects/x/session.jsonl")
        XCTAssertEqual(progress.llm, "glm-5.4")
        XCTAssertEqual(progress.startedAtMs, 1_766_000_000_000)
        XCTAssertEqual(progress.phaseStartedAtMs, 1_766_000_005_000)
        XCTAssertEqual(progress.ratePerSec, 4.25)
        XCTAssertEqual(progress.fractionCompleted ?? 0, 37.0 / 120.0, accuracy: 1e-9)
        XCTAssertTrue(progress.isActive)
    }

    /// Only `phase`, `current` and `total` are emitted today; the rest must stay optional.
    func testDecodesMinimalProgressAndUnknownKeys() throws {
        let fixture = #"{"data":{"status":"idle","lastIndexed":null,"conversationCount":0,"progress":{"phase":"scan","current":3,"total":9,"somethingNew":true}}}"#
        let status = try JSONDecoder().decode(Envelope.self, from: Data(fixture.utf8)).data

        XCTAssertNil(status.lastIndexed)
        let progress = try XCTUnwrap(status.progress)
        XCTAssertEqual(progress.phase, "scan")
        XCTAssertEqual(progress.current, 3)
        XCTAssertEqual(progress.total, 9)
        XCTAssertNil(progress.currentFile)
        XCTAssertNil(progress.llm)
        XCTAssertNil(progress.startedAtMs)
        XCTAssertNil(progress.phaseStartedAtMs)
        XCTAssertNil(progress.ratePerSec)
    }

    func testRestingPhasesAreInactiveAndUnknownTotalsHaveNoFraction() {
        XCTAssertFalse(IndexProgressDTO(phase: "idle", current: 0, total: 0).isActive)
        XCTAssertFalse(IndexProgressDTO(phase: "done", current: 5, total: 5).isActive)
        XCTAssertTrue(IndexProgressDTO(phase: "embed", current: 0, total: 5).isActive)
        XCTAssertNil(IndexProgressDTO(phase: "scan", current: 4, total: 0).fractionCompleted)
        XCTAssertEqual(IndexProgressDTO(phase: "scan", current: 9, total: 5).fractionCompleted, 1)
        XCTAssertEqual(IndexProgressDTO(phase: "scan", current: -3, total: 5).fractionCompleted, 0)
    }

    func testIndexStatusSurvivesMissingOrMalformedProgress() throws {
        let missing = #"{"status":"ready","conversationCount":7}"#
        XCTAssertNil(try JSONDecoder().decode(IndexStatus.self, from: Data(missing.utf8)).progress)

        for bad in [#""progress":"garbage""#, #""progress":42"#, #""progress":{"current":1,"total":2}"#, #""progress":{"phase":"scan","current":"x","total":2}"#] {
            let text = #"{"status":"ready","conversationCount":7,\#(bad)}"#
            let status = try JSONDecoder().decode(IndexStatus.self, from: Data(text.utf8))
            XCTAssertEqual(status.status, "ready", "progress \(bad) must not sink the status")
            XCTAssertEqual(status.conversationCount, 7)
            XCTAssertNil(status.progress, "progress \(bad)")
        }
    }

    func testIndexStatusStillRequiresItsOwnFields() {
        XCTAssertThrowsError(try JSONDecoder().decode(IndexStatus.self, from: Data(#"{"conversationCount":1}"#.utf8)))
        XCTAssertThrowsError(try JSONDecoder().decode(IndexStatus.self, from: Data(#"{"status":"ready"}"#.utf8)))
    }

    // MARK: - /api/dev/health

    func testDecodesDevHealthReport() throws {
        let fixture = """
        {
          "data": {
            "process": {"pid": 4242, "uptimeMs": 754000, "rssBytes": 134217728, "eventLoopLagMs": 3.5},
            "llm": {"available": true, "providerName": "zai"},
            "embeddings": {"ready": true, "provider": "openai"},
            "storage": {"conversationCount": 412, "vectorAvailable": false},
            "indexer": {"status": "running", "progress": {"phase": "embed", "current": 2, "total": 9}},
            "services": [
              {"name": "api", "status": "running", "pid": 4242, "uptimeMs": 754000},
              {"name": "watcher", "status": "stopped", "pid": 0, "uptimeMs": 0}
            ]
          }
        }
        """
        let report = try XCTUnwrap(DevHealthReport.decode(Data(fixture.utf8)))

        XCTAssertEqual(report.process, DevHealthReport.ProcessSnapshot(pid: 4242, uptimeMs: 754_000, rssBytes: 134_217_728, eventLoopLagMs: 3.5))
        XCTAssertEqual(report.llm, DevHealthReport.LLM(available: true, providerName: "zai"))
        XCTAssertEqual(report.embeddings, DevHealthReport.Embeddings(ready: true, provider: "openai"))
        XCTAssertEqual(report.storage, DevHealthReport.Storage(conversationCount: 412, vectorAvailable: false))
        XCTAssertEqual(report.indexer?.status, "running")
        XCTAssertEqual(report.indexer?.progress, IndexProgressDTO(phase: "embed", current: 2, total: 9))
        XCTAssertEqual(report.services.map(\.name), ["api", "watcher"])
        XCTAssertEqual(report.services.first, DevHealthReport.Service(name: "api", status: "running", pid: 4242, uptimeMs: 754_000))
        // The route emits `pid: 0, uptimeMs: 0` for a service with no live process; that must not
        // surface as a pid of 0 or an uptime of "0s".
        XCTAssertEqual(report.services.last, DevHealthReport.Service(name: "watcher", status: "stopped", pid: nil, uptimeMs: nil))
    }

    func testDevHealthReportNeedsADataObject() {
        for text in [#"{"status":"ok"}"#, #"{"data":[1,2]}"#, #"{"data":"nope"}"#, #"not json"#] {
            XCTAssertNil(DevHealthReport.decode(Data(text.utf8)), text)
        }
    }

    func testDevHealthReportIsLenientAboutMissingAndDriftedFields() throws {
        let empty = try XCTUnwrap(DevHealthReport.decode(Data(#"{"data":{}}"#.utf8)))
        XCTAssertNil(empty.process)
        XCTAssertNil(empty.llm)
        XCTAssertNil(empty.embeddings)
        XCTAssertNil(empty.storage)
        XCTAssertNil(empty.indexer)
        XCTAssertEqual(empty.services, [])

        let partial = try XCTUnwrap(DevHealthReport.decode(Data(#"{"data":{"llm":{"providerName":"zai"},"services":[{"status":"running"},{"name":"w","pid":"9","uptimeMs":12}]}}"#.utf8)))
        // A section that is present is kept even when its flags are missing or of the wrong type.
        XCTAssertEqual(partial.llm, DevHealthReport.LLM(available: nil, providerName: "zai"))
        // Entries without a name are dropped; a drifted pid reads as unknown, not as a wrong pid,
        // and an uptime without a live pid is not trusted either.
        XCTAssertEqual(partial.services, [DevHealthReport.Service(name: "w", status: nil, pid: nil, uptimeMs: nil)])
    }

    func testDevHealthBooleansAcceptZeroAndOne() throws {
        let report = try XCTUnwrap(DevHealthReport.decode(Data(#"{"data":{"llm":{"available":1},"embeddings":{"ready":0}}}"#.utf8)))
        XCTAssertEqual(report.llm?.available, true)
        XCTAssertEqual(report.embeddings?.ready, false)
    }

    // MARK: - probe()

    private func routeHealthyConsole(progress: String? = nil) {
        StubURLProtocol.route("/api/health", body: #"{"status":"ok"}"#)
        let progressJSON = progress.map { ",\"progress\":\($0)" } ?? ""
        StubURLProtocol.route("/api/index/status", body: #"{"data":{"status":"ready","lastIndexed":"2026-12-17T01:02:03.000Z","conversationCount":412\#(progressJSON)}}"#)
    }

    func testProbeSurfacesProgressAndLatencyWithoutAskingForDiagnostics() async {
        routeHealthyConsole(progress: #"{"phase":"describe","current":37,"total":120,"currentFile":"/a/b.jsonl"}"#)
        let probe = await makeClient().probe(apiURL: base, diagnostics: false)

        XCTAssertTrue(probe.health.apiOK)
        XCTAssertEqual(probe.health.indexStatus, "ready")
        XCTAssertEqual(probe.health.conversationCount, 412)
        XCTAssertEqual(probe.health.lastIndexed, "2026-12-17T01:02:03.000Z")
        XCTAssertEqual(probe.health.progress?.phase, "describe")
        XCTAssertEqual(probe.health.progress?.total, 120)
        XCTAssertNotNil(probe.probeLatencyMs)
        XCTAssertNil(probe.devHealth)
        // A closed panel never costs the loop a third request.
        XCTAssertEqual(StubURLProtocol.requestedPaths, ["/api/health", "/api/index/status"])
    }

    func testProbeFetchesDevHealthOnlyWhenAsked() async {
        routeHealthyConsole()
        StubURLProtocol.route("/api/dev/health", body: #"{"data":{"process":{"pid":4242},"services":[{"name":"api","status":"running","pid":4242,"uptimeMs":9000}]}}"#)

        let plain = await makeClient().probe(apiURL: base, diagnostics: false)
        XCTAssertNil(plain.devHealth)

        let detailed = await makeClient().probe(apiURL: base, diagnostics: true)
        XCTAssertEqual(detailed.devHealth?.process?.pid, 4242)
        XCTAssertEqual(detailed.devHealth?.services.map(\.name), ["api"])
        XCTAssertEqual(StubURLProtocol.requestedPaths, [
            "/api/health", "/api/index/status",
            "/api/health", "/api/index/status", "/api/dev/health",
        ])
    }

    func testProbeTreatsAMissingDevHealthEndpointAsUnknown() async {
        routeHealthyConsole() // nothing routed at /api/dev/health, so the stub answers 404
        let probe = await makeClient().probe(apiURL: base, diagnostics: true)
        XCTAssertTrue(probe.health.apiOK)
        XCTAssertNil(probe.devHealth)
        XCTAssertEqual(StubURLProtocol.requestedPaths.last, "/api/dev/health")
    }

    func testProbeStopsAtAFailingHealthCheck() async {
        StubURLProtocol.route("/api/health", status: 503, body: #"{"status":"starting"}"#)
        StubURLProtocol.route("/api/index/status", body: #"{"data":{"status":"ready","conversationCount":1}}"#)
        let probe = await makeClient().probe(apiURL: base, diagnostics: true)

        XCTAssertFalse(probe.health.apiOK)
        XCTAssertEqual(probe.health.detail, "API health check failed")
        XCTAssertNil(probe.health.progress)
        XCTAssertNotNil(probe.probeLatencyMs)
        XCTAssertEqual(StubURLProtocol.requestedPaths, ["/api/health"])
    }

    func testProbeReportsAHealthStatusOtherThanOk() async {
        StubURLProtocol.route("/api/health", body: #"{"status":"degraded"}"#)
        let probe = await makeClient().probe(apiURL: base)
        XCTAssertFalse(probe.health.apiOK)
        XCTAssertEqual(probe.health.detail, "API status degraded")
    }

    func testProbeKeepsReadyVerdictWhenIndexStatusIsUnavailable() async {
        StubURLProtocol.route("/api/health", body: #"{"status":"ok"}"#)
        StubURLProtocol.route("/api/index/status", status: 500, body: "boom")
        let probe = await makeClient().probe(apiURL: base)
        XCTAssertTrue(probe.health.apiOK)
        XCTAssertNil(probe.health.indexStatus)
        XCTAssertNil(probe.health.conversationCount)
        XCTAssertNil(probe.health.progress)
    }

    func testProbeReportsAnUnreachableServerAndStopsThere() async {
        StubURLProtocol.fail("/api/health")
        StubURLProtocol.route("/api/index/status", body: #"{"data":{"status":"ready","conversationCount":1}}"#)
        let probe = await makeClient().probe(apiURL: base, diagnostics: true)

        XCTAssertFalse(probe.health.apiOK)
        XCTAssertEqual(probe.health.detail, URLError(.cannotConnectToHost).localizedDescription)
        XCTAssertNil(probe.health.progress)
        // Latency is still measured, so the panel can show how long the failure took.
        XCTAssertNotNil(probe.probeLatencyMs)
        XCTAssertEqual(StubURLProtocol.requestedPaths, ["/api/health"])
    }

    func testProbeTreatsAnUnroutedHealthCheckAsFailure() async {
        let probe = await makeClient().probe(apiURL: base)
        XCTAssertFalse(probe.health.apiOK)
        XCTAssertEqual(probe.health.summary, "API health check failed")
        XCTAssertEqual(StubURLProtocol.requestedPaths, ["/api/health"])
    }

    // MARK: - helpers

    func testMillisecondsRoundsToNearest() {
        XCTAssertEqual(HealthClient.milliseconds(.zero), 0)
        XCTAssertEqual(HealthClient.milliseconds(.milliseconds(1500)), 1500)
        XCTAssertEqual(HealthClient.milliseconds(.seconds(2)), 2000)
        XCTAssertEqual(HealthClient.milliseconds(.microseconds(1500)), 2)
        XCTAssertEqual(HealthClient.milliseconds(.microseconds(499)), 0)
    }

    func testJoinBuildsRouteURLs() {
        let trailing = HealthClient.join(URL(string: "http://127.0.0.1:3100/")!, "api/health")
        XCTAssertEqual(trailing.absoluteString, "http://127.0.0.1:3100/api/health")
        let plain = HealthClient.join(URL(string: "http://127.0.0.1:3100")!, "/api/dev/health")
        XCTAssertEqual(plain.absoluteString, "http://127.0.0.1:3100/api/dev/health")
    }

    func testServiceHealthSummary() {
        XCTAssertEqual(ServiceHealth(apiOK: true, indexStatus: "ready").summary, "Indexed · ready")
        XCTAssertEqual(ServiceHealth(apiOK: true).summary, "Ready")
        XCTAssertEqual(ServiceHealth(detail: "API health check failed").summary, "API health check failed")
        XCTAssertEqual(ServiceHealth().summary, "Starting…")
    }
}
