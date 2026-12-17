import Foundation

/// Compact durations and sizes for the Thread Overview panel. Every entry takes an optional and
/// renders "—" for nil, so an unknown value never shows up as a fake zero.
public enum ValueText {
    public static let unknown = "—"

    /// "12 ms" below one second, "1.25 s" from there on.
    public static func latency(milliseconds ms: Int?) -> String {
        guard let ms else { return unknown }
        return ms < 1_000 ? "\(ms) ms" : String(format: "%.2f s", Double(ms) / 1_000)
    }

    /// "45s", "3m 12s", "1h 04m", "2d 3h".
    public static func duration(seconds: TimeInterval?) -> String {
        guard let seconds, seconds.isFinite, seconds >= 0 else { return unknown }
        let total = Int(seconds.rounded())
        let days = total / 86_400
        if days > 0 { return "\(days)d \((total % 86_400) / 3_600)h" }
        return hms(total)
    }

    public static func uptime(milliseconds ms: Double?) -> String {
        guard let ms else { return unknown }
        return duration(seconds: ms / 1_000)
    }

    /// "412 MB".
    public static func bytes(_ count: Int?) -> String {
        guard let count, count >= 0 else { return unknown }
        let units = ["B", "KB", "MB", "GB", "TB"]
        var value = Double(count)
        var unit = 0
        while value >= 1_024, unit < units.count - 1 {
            value /= 1_024
            unit += 1
        }
        return unit == 0 ? "\(count) B" : String(format: "%.0f %@", value, units[unit])
    }

    /// "4.2/s", or "0/s" when the indexer is stalled.
    public static func rate(_ itemsPerSecond: Double?) -> String {
        guard let itemsPerSecond, itemsPerSecond.isFinite, itemsPerSecond >= 0 else { return unknown }
        return String(format: "%.1f/s", itemsPerSecond)
    }

    private static func hms(_ total: Int) -> String {
        let hours = total / 3_600
        let minutes = (total % 3_600) / 60
        let seconds = total % 60
        if hours > 0 { return String(format: "%dh %02dm", hours, minutes) }
        if minutes > 0 { return String(format: "%dm %02ds", minutes, seconds) }
        return "\(seconds)s"
    }
}
