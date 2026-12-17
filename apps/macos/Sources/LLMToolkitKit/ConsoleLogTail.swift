import Foundation

/// Tail of the supervised console's log, read by seeking in from the end of the file.
public enum ConsoleLogTail {
    /// Bytes read from the end of the file — ample for 40 lines, with room for long ones.
    public static let readSize = 16 * 1024
    public static let lineLimit = 40
    /// Lines are clipped to this many characters so one giant line cannot stall SwiftUI.
    public static let lineCharacterLimit = 2_000

    /// The last `maxLines` complete lines of `url`, oldest first. Throws when the file is missing
    /// or unreadable (callers treat that as "no output"). Does blocking file I/O: call it off the
    /// main actor.
    public static func read(from url: URL, maxLines: Int = lineLimit) throws -> [String] {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        let size = try handle.seekToEnd()
        let start = size > UInt64(readSize) ? size - UInt64(readSize) : 0
        try handle.seek(toOffset: start)
        let data = try handle.readToEnd() ?? Data()
        return lines(in: data, startsMidLine: start > 0, maxLines: maxLines)
    }

    static func lines(in data: Data, startsMidLine: Bool, maxLines: Int) -> [String] {
        // Swift treats CRLF as a single grapheme cluster, so splitting on "\n" would never part
        // the two; drop the carriage returns first.
        var text = String(decoding: data, as: UTF8.self).replacingOccurrences(of: "\r\n", with: "\n")
        if text.hasSuffix("\r") { text.removeLast() }
        var pieces = text.split(separator: "\n", omittingEmptySubsequences: false)
        if startsMidLine, !pieces.isEmpty { pieces.removeFirst() }
        // Drop the empty piece after a final newline. An unterminated last line is kept: its
        // newline may simply not be flushed yet, and hiding it could hide the newest line for good.
        if let last = pieces.last, last.isEmpty { pieces.removeLast() }
        return Array(pieces
            .map { line -> String in
                let text = String(line)
                return text.count > lineCharacterLimit ? String(text.prefix(lineCharacterLimit)) + "…" : text
            }
            .suffix(maxLines))
    }
}
