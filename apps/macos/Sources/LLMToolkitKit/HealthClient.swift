import Foundation

public struct ServiceHealth: Equatable, Sendable {
    public var apiOK: Bool
    public var indexStatus: String?
    public var conversationCount: Int?
    public var lastIndexed: String?
    public var detail: String?
    /// Indexer progress as reported by `/api/index/status` (nil when absent or unparseable).
    public var progress: IndexProgressDTO?

    public init(
        apiOK: Bool = false,
        indexStatus: String? = nil,
        conversationCount: Int? = nil,
        lastIndexed: String? = nil,
        detail: String? = nil,
        progress: IndexProgressDTO? = nil
    ) {
        self.apiOK = apiOK
        self.indexStatus = indexStatus
        self.conversationCount = conversationCount
        self.lastIndexed = lastIndexed
        self.detail = detail
        self.progress = progress
    }

    public var isReady: Bool { apiOK }

    public var summary: String {
        if apiOK {
            if let indexStatus {
                return "Indexed · \(indexStatus)"
            }
            return "Ready"
        }
        return detail ?? "Starting…"
    }
}

/// The `progress` object returned by `GET /api/index/status`.
///
/// The API currently emits `phase`, `current`, `total` and (while a file is being worked)
/// `currentFile` / `llm`. The remaining keys are decoded opportunistically, so the host picks
/// them up the moment the API starts sending them without another client change.
public struct IndexProgressDTO: Equatable, Sendable, Codable {
    public var phase: String
    public var current: Int
    public var total: Int
    public var currentFile: String?
    public var llm: String?
    public var startedAtMs: Double?
    public var phaseStartedAtMs: Double?
    public var ratePerSec: Double?

    public init(
        phase: String,
        current: Int,
        total: Int,
        currentFile: String? = nil,
        llm: String? = nil,
        startedAtMs: Double? = nil,
        phaseStartedAtMs: Double? = nil,
        ratePerSec: Double? = nil
    ) {
        self.phase = phase
        self.current = current
        self.total = total
        self.currentFile = currentFile
        self.llm = llm
        self.startedAtMs = startedAtMs
        self.phaseStartedAtMs = phaseStartedAtMs
        self.ratePerSec = ratePerSec
    }

    /// 0…1 when the phase knows its `total`; nil while it is unknown (phases report `total: 0`).
    public var fractionCompleted: Double? {
        guard total > 0 else { return nil }
        return min(max(Double(current) / Double(total), 0), 1)
    }

    /// False for the resting phases (`idle`, `done`).
    public var isActive: Bool {
        phase != "idle" && phase != "done"
    }
}

public struct IndexStatus: Equatable, Sendable, Codable {
    public var status: String
    public var lastIndexed: String?
    public var conversationCount: Int
    public var progress: IndexProgressDTO?

    public init(status: String, lastIndexed: String?, conversationCount: Int, progress: IndexProgressDTO? = nil) {
        self.status = status
        self.lastIndexed = lastIndexed
        self.conversationCount = conversationCount
        self.progress = progress
    }

    private enum CodingKeys: String, CodingKey {
        case status, lastIndexed, conversationCount, progress
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        status = try container.decode(String.self, forKey: .status)
        lastIndexed = try container.decodeIfPresent(String.self, forKey: .lastIndexed)
        conversationCount = try container.decode(Int.self, forKey: .conversationCount)
        // Progress is an enhancement: a malformed object must never sink an otherwise valid status.
        progress = try? container.decodeIfPresent(IndexProgressDTO.self, forKey: .progress)
    }
}

/// One result of `HealthClient.probe`: the stable health the rest of the app observes, plus
/// volatile diagnostics that only the Thread Overview panel reads.
public struct HealthProbe: Sendable {
    public var health: ServiceHealth
    /// Wall time of the `/api/health` request, measured on the client (also recorded when it fails).
    public var probeLatencyMs: Int?
    /// From `GET /api/dev/health`; nil when the endpoint was not requested or did not answer 2xx.
    public var devHealth: DevHealthReport?

    public init(health: ServiceHealth, probeLatencyMs: Int? = nil, devHealth: DevHealthReport? = nil) {
        self.health = health
        self.probeLatencyMs = probeLatencyMs
        self.devHealth = devHealth
    }
}

/// Optional diagnostics from `GET /api/dev/health`.
///
/// Every field is optional: the endpoint is newer than this host, so a missing key — or one whose
/// type drifts — reads as nil instead of discarding the rest of the report.
public struct DevHealthReport: Equatable, Sendable {
    public struct ProcessSnapshot: Equatable, Sendable {
        public var pid: Int?
        public var uptimeMs: Double?
        public var rssBytes: Int?
        public var eventLoopLagMs: Double?

        public init(pid: Int? = nil, uptimeMs: Double? = nil, rssBytes: Int? = nil, eventLoopLagMs: Double? = nil) {
            self.pid = pid
            self.uptimeMs = uptimeMs
            self.rssBytes = rssBytes
            self.eventLoopLagMs = eventLoopLagMs
        }
    }

    public struct LLM: Equatable, Sendable {
        public var available: Bool?
        public var providerName: String?
        public init(available: Bool? = nil, providerName: String? = nil) {
            self.available = available
            self.providerName = providerName
        }
    }

    public struct Embeddings: Equatable, Sendable {
        public var ready: Bool?
        public var provider: String?
        public init(ready: Bool? = nil, provider: String? = nil) {
            self.ready = ready
            self.provider = provider
        }
    }

    public struct Storage: Equatable, Sendable {
        public var conversationCount: Int?
        public var vectorAvailable: Bool?
        public init(conversationCount: Int? = nil, vectorAvailable: Bool? = nil) {
            self.conversationCount = conversationCount
            self.vectorAvailable = vectorAvailable
        }
    }

    public struct Indexer: Equatable, Sendable {
        public var status: String?
        public var progress: IndexProgressDTO?
        public init(status: String? = nil, progress: IndexProgressDTO? = nil) {
            self.status = status
            self.progress = progress
        }
    }

    public struct Service: Equatable, Sendable, Identifiable {
        public var name: String
        public var status: String?
        public var pid: Int?
        public var uptimeMs: Double?
        public var id: String { name }

        public init(name: String, status: String? = nil, pid: Int? = nil, uptimeMs: Double? = nil) {
            self.name = name
            self.status = status
            self.pid = pid
            self.uptimeMs = uptimeMs
        }
    }

    public var process: ProcessSnapshot?
    public var llm: LLM?
    public var embeddings: Embeddings?
    public var storage: Storage?
    public var indexer: Indexer?
    public var services: [Service]

    public init(
        process: ProcessSnapshot? = nil,
        llm: LLM? = nil,
        embeddings: Embeddings? = nil,
        storage: Storage? = nil,
        indexer: Indexer? = nil,
        services: [Service] = []
    ) {
        self.process = process
        self.llm = llm
        self.embeddings = embeddings
        self.storage = storage
        self.indexer = indexer
        self.services = services
    }

    /// Parses the `{ "data": { … } }` envelope. Returns nil unless `data` is a JSON object.
    public static func decode(_ data: Data) -> DevHealthReport? {
        let envelope = try? JSONSerialization.jsonObject(with: data)
        guard let payload = envelope as? [String: Any], let body = payload["data"] as? [String: Any] else {
            return nil
        }
        let process = body["process"] as? [String: Any]
        let llm = body["llm"] as? [String: Any]
        let embeddings = body["embeddings"] as? [String: Any]
        let storage = body["storage"] as? [String: Any]
        let indexer = body["indexer"] as? [String: Any]
        let services = (body["services"] as? [[String: Any]] ?? []).compactMap { entry -> Service? in
            guard let name = entry["name"] as? String else { return nil }
            // The API reports `pid: 0, uptimeMs: 0` for a service with no live process. That is a
            // placeholder, not a measurement: read it as unknown so the panel shows "—".
            let pid = (entry["pid"] as? Int).flatMap { $0 > 0 ? $0 : nil }
            return Service(
                name: name,
                status: entry["status"] as? String,
                pid: pid,
                uptimeMs: pid == nil ? nil : entry["uptimeMs"] as? Double
            )
        }
        var report = DevHealthReport(services: services)
        if let process {
            report.process = ProcessSnapshot(
                pid: (process["pid"] as? Int).flatMap { $0 > 0 ? $0 : nil },
                uptimeMs: process["uptimeMs"] as? Double,
                rssBytes: process["rssBytes"] as? Int,
                eventLoopLagMs: process["eventLoopLagMs"] as? Double
            )
        }
        if let llm {
            report.llm = LLM(available: devBool(llm["available"]), providerName: llm["providerName"] as? String)
        }
        if let embeddings {
            report.embeddings = Embeddings(ready: devBool(embeddings["ready"]), provider: embeddings["provider"] as? String)
        }
        if let storage {
            report.storage = Storage(
                conversationCount: storage["conversationCount"] as? Int,
                vectorAvailable: devBool(storage["vectorAvailable"])
            )
        }
        if let indexer {
            report.indexer = Indexer(
                status: indexer["status"] as? String,
                progress: (indexer["progress"] as? [String: Any]).flatMap(IndexProgressDTO.init(json:))
            )
        }
        return report
    }
}

/// Accepts `true`/`false` and the `0`/`1` some serializers emit, nothing else.
private func devBool(_ value: Any?) -> Bool? {
    if let bool = value as? Bool { return bool }
    if let number = value as? NSNumber, number == 0 || number == 1 { return number.boolValue }
    return nil
}

extension IndexProgressDTO {
    /// Builds a value from an already-parsed JSON tree (the `/api/dev/health` report carries the
    /// same object the index status route does). Requires `phase`; missing counters read as 0.
    init?(json: [String: Any]) {
        guard let phase = json["phase"] as? String else { return nil }
        self.init(
            phase: phase,
            current: json["current"] as? Int ?? 0,
            total: json["total"] as? Int ?? 0,
            currentFile: json["currentFile"] as? String,
            llm: json["llm"] as? String,
            startedAtMs: json["startedAtMs"] as? Double,
            phaseStartedAtMs: json["phaseStartedAtMs"] as? Double,
            ratePerSec: json["ratePerSec"] as? Double
        )
    }
}

public protocol HealthChecking: Sendable {
    /// - Parameter diagnostics: also probe `/api/dev/health`. Off by default, so a closed
    ///   Thread Overview panel never costs the poll loop a third request.
    func probe(apiURL: URL, diagnostics: Bool) async -> HealthProbe
}

extension HealthChecking {
    public func probe(apiURL: URL) async -> HealthProbe {
        await probe(apiURL: apiURL, diagnostics: false)
    }
}

public struct HealthClient: HealthChecking, Sendable {
    private let session: URLSession

    /// Uses a dedicated ephemeral session with a short timeout: the poll loop awaits each probe,
    /// so one hung request must never hold the loop hostage for the system default (60s).
    public init(session: URLSession? = nil) {
        if let session {
            self.session = session
        } else {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.timeoutIntervalForRequest = 3
            configuration.timeoutIntervalForResource = 6
            configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
            configuration.waitsForConnectivity = false
            self.session = URLSession(configuration: configuration)
        }
    }

    public func probe(apiURL: URL, diagnostics: Bool) async -> HealthProbe {
        let clock = ContinuousClock()
        let started = clock.now
        var health = ServiceHealth()
        do {
            let (data, response) = try await session.data(from: Self.join(apiURL, "api/health"))
            health = Self.health(from: data, response: response)
        } catch {
            health = ServiceHealth(detail: error.localizedDescription)
        }
        let latencyMs = Self.milliseconds(clock.now - started)
        guard health.apiOK else {
            return HealthProbe(health: health, probeLatencyMs: latencyMs)
        }
        let index = try? await fetchIndexStatus(base: apiURL)
        let devHealth = diagnostics ? await fetchDevHealth(base: apiURL) : nil
        return HealthProbe(
            health: ServiceHealth(
                apiOK: true,
                indexStatus: index?.status,
                conversationCount: index?.conversationCount,
                lastIndexed: index?.lastIndexed,
                progress: index?.progress
            ),
            probeLatencyMs: latencyMs,
            devHealth: devHealth
        )
    }

    /// `/api/health` is `{ status: "ok" }`; anything else is a not-ready verdict.
    private static func health(from data: Data, response: URLResponse) -> ServiceHealth {
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            return ServiceHealth(detail: "API health check failed")
        }
        if let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let status = body["status"] as? String,
           status != "ok" {
            return ServiceHealth(detail: "API status \(status)")
        }
        return ServiceHealth(apiOK: true)
    }

    private func fetchIndexStatus(base: URL) async throws -> IndexStatus {
        let url = Self.join(base, "api/index/status")
        let (data, response) = try await session.data(from: url)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw URLError(.badServerResponse)
        }
        return try JSONDecoder().decode(IndexStatusEnvelope.self, from: data).data
    }

    /// `nil` for a 404 (API without the endpoint), any other non-2xx, or an unparseable body.
    private func fetchDevHealth(base: URL) async -> DevHealthReport? {
        let url = Self.join(base, "api/dev/health")
        guard let (data, response) = try? await session.data(from: url),
              let http = response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode) else {
            return nil
        }
        return DevHealthReport.decode(data)
    }

    static func milliseconds(_ duration: ContinuousClock.Duration) -> Int {
        let parts = duration.components
        let roundedAttoseconds = parts.attoseconds + 500_000_000_000_000
        return Int(parts.seconds) * 1000 + Int(roundedAttoseconds / 1_000_000_000_000_000)
    }

    static func join(_ base: URL, _ path: String) -> URL {
        var value = base.absoluteString
        if value.hasSuffix("/") {
            value.removeLast()
        }
        let suffix = path.hasPrefix("/") ? path : "/" + path
        return URL(string: value + suffix) ?? base.appendingPathComponent(path)
    }
}

private struct IndexStatusEnvelope: Decodable {
    var data: IndexStatus
}
