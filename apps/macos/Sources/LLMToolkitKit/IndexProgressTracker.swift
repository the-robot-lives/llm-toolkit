import Foundation

/// Rate and ETA for the indexer, computed on the client from consecutive `/api/index/status`
/// snapshots (the API only sends counters). Pure: no clock and no I/O — the caller stamps each
/// snapshot with a monotonic timestamp, which keeps this deterministic under test.
public struct IndexProgressTracker: Sendable {
    public struct Estimate: Equatable, Sendable {
        public var itemsPerSecond: Double
        /// Seconds until `total` at the measured rate, for the phase in progress (nil when the
        /// rate is zero or the phase has no total).
        public var remainingSeconds: Double?
        /// How much history the rate was measured over.
        public var spanSeconds: Double
    }

    struct Sample: Equatable, Sendable {
        var phase: String
        var current: Int
        var total: Int
        var at: TimeInterval
    }

    /// Two samples must be at least this far apart before their ratio means anything.
    public var minimumSpan: TimeInterval
    /// Only samples this recent feed the estimate, so the rate tracks changes in speed.
    public var window: TimeInterval
    private(set) var samples: [Sample] = []

    public init(minimumSpan: TimeInterval = 1, window: TimeInterval = 30) {
        self.minimumSpan = minimumSpan
        self.window = window
    }

    /// Records a snapshot taken at `at` (monotonic seconds, e.g. `ProcessInfo.systemUptime`).
    /// Returns nil until two samples of the same phase span `minimumSpan`.
    public mutating func record(_ progress: IndexProgressDTO, at time: TimeInterval) -> Estimate? {
        if let last = samples.last, last.phase != progress.phase || progress.current < last.current {
            // A different phase, or this phase restarted: older counters no longer compare.
            samples.removeAll()
        }
        samples.append(Sample(phase: progress.phase, current: progress.current, total: progress.total, at: time))
        samples.removeAll { $0.at < time - window }
        if samples.count > 256 {
            samples.removeFirst(samples.count - 256)
        }

        guard let first = samples.first, let last = samples.last else { return nil }
        let span = last.at - first.at
        guard span >= minimumSpan else { return nil }
        let rate = Double(last.current - first.current) / span
        var remaining: Double?
        if rate > 0, last.total > last.current {
            remaining = Double(last.total - last.current) / rate
        }
        return Estimate(itemsPerSecond: rate, remainingSeconds: remaining, spanSeconds: span)
    }

    /// Forgets all history (the API went away, so the next run starts from a clean slate).
    public mutating func reset() {
        samples.removeAll()
    }
}
