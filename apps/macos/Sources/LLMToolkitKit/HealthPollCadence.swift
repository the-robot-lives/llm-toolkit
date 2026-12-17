import Foundation

/// How long the health poll loop naps between probes.
///
/// - 1s until the API has answered once, while a launch is in flight, or while the Thread
///   Overview panel is open (its uptime and rate tick once per probe);
/// - 3s once the API is up;
/// - if the API then goes away, 3s backing off 1s per consecutive failure to 10s, so a server
///   that is simply off is not hammered.
public enum HealthPollCadence: Sendable {
    public static let fast = TimeInterval(1)
    public static let steady = TimeInterval(3)
    public static let maximum = TimeInterval(10)

    public static func interval(
        everSucceeded: Bool,
        isReady: Bool,
        consecutiveFailures: Int,
        wantsFast: Bool
    ) -> TimeInterval {
        if wantsFast || !everSucceeded { return fast }
        guard !isReady else { return steady }
        return min(steady + TimeInterval(max(consecutiveFailures, 1) - 1), maximum)
    }
}
