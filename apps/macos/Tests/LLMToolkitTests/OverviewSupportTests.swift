import XCTest
@testable import LLMToolkitKit

final class IndexProgressTrackerTests: XCTestCase {
    private func progress(_ phase: String, _ current: Int, total: Int = 100) -> IndexProgressDTO {
        IndexProgressDTO(phase: phase, current: current, total: total)
    }

    func testNoEstimateFromASingleSnapshot() {
        var tracker = IndexProgressTracker()
        XCTAssertNil(tracker.record(progress("scan", 10), at: 0))
    }

    func testNoEstimateUntilSamplesSpanTheMinimum() {
        var tracker = IndexProgressTracker(minimumSpan: 1)
        XCTAssertNil(tracker.record(progress("scan", 0), at: 0))
        XCTAssertNil(tracker.record(progress("scan", 4), at: 0.6))
        let estimate = tracker.record(progress("scan", 6), at: 1.0)
        // Measured from the first sample still inside the window: 6 items over 1s.
        XCTAssertEqual(estimate?.itemsPerSecond ?? 0, 6, accuracy: 1e-9)
        XCTAssertEqual(estimate?.spanSeconds ?? 0, 1, accuracy: 1e-9)
    }

    func testRateAndETAAreComputedFromRetainedSnapshots() {
        var tracker = IndexProgressTracker()
        XCTAssertNil(tracker.record(progress("describe", 10), at: 100))
        let estimate = tracker.record(progress("describe", 30), at: 104)

        XCTAssertEqual(estimate?.itemsPerSecond ?? 0, 5, accuracy: 1e-9)
        XCTAssertEqual(estimate?.spanSeconds ?? 0, 4, accuracy: 1e-9)
        // 70 of 100 left at 5/s.
        XCTAssertEqual(estimate?.remainingSeconds ?? 0, 14, accuracy: 1e-9)
    }

    func testChangingPhaseDiscardsHistory() {
        var tracker = IndexProgressTracker()
        _ = tracker.record(progress("scan", 0), at: 0)
        _ = tracker.record(progress("scan", 20), at: 2)
        // A new phase restarts its own counter, so the old samples no longer compare.
        XCTAssertNil(tracker.record(progress("embed", 0), at: 3))
        let estimate = tracker.record(progress("embed", 25), at: 4)
        XCTAssertEqual(estimate?.itemsPerSecond ?? 0, 25, accuracy: 1e-9)
    }

    func testCounterGoingBackwardsDiscardsHistory() {
        var tracker = IndexProgressTracker()
        _ = tracker.record(progress("scan", 0), at: 0)
        _ = tracker.record(progress("scan", 50), at: 2)
        XCTAssertNil(tracker.record(progress("scan", 5), at: 3))
    }

    func testSamplesOlderThanTheWindowDropOut() {
        var tracker = IndexProgressTracker(window: 5)
        XCTAssertNil(tracker.record(progress("scan", 0), at: 0))
        // Ten seconds later the first sample is outside the window, leaving one sample again.
        XCTAssertNil(tracker.record(progress("scan", 100), at: 10))
        XCTAssertEqual(tracker.samples.map(\.at), [10])
    }

    func testNoETAWhileStalledOrFinished() {
        var tracker = IndexProgressTracker()
        _ = tracker.record(progress("embed", 40), at: 0)
        let stalled = tracker.record(progress("embed", 40), at: 3)
        XCTAssertEqual(stalled?.itemsPerSecond, 0)
        XCTAssertNil(stalled?.remainingSeconds)

        _ = tracker.reset()
        _ = tracker.record(progress("embed", 90), at: 10)
        let finishing = tracker.record(progress("embed", 95), at: 12)
        XCTAssertEqual(finishing?.remainingSeconds ?? 0, 2, accuracy: 1e-9, "5 items left at 2.5/s")
        let done = tracker.record(progress("embed", 100), at: 14)
        XCTAssertNil(done?.remainingSeconds, "nothing is left to do")
    }

    func testHistoryIsCapped() {
        var tracker = IndexProgressTracker(window: 1_000)
        for index in 0..<1_000 {
            _ = tracker.record(progress("scan", index), at: Double(index))
        }
        XCTAssertLessThanOrEqual(tracker.samples.count, 256)
        XCTAssertEqual(tracker.samples.last?.current, 999)
    }

    func testResetForgetsEverything() {
        var tracker = IndexProgressTracker()
        _ = tracker.record(progress("scan", 0), at: 0)
        _ = tracker.record(progress("scan", 10), at: 2)
        tracker.reset()
        XCTAssertTrue(tracker.samples.isEmpty)
        XCTAssertNil(tracker.record(progress("scan", 20), at: 3))
    }
}

final class HealthPollCadenceTests: XCTestCase {
    func testFastUntilTheFirstSuccess() {
        XCTAssertEqual(HealthPollCadence.interval(everSucceeded: false, isReady: false, consecutiveFailures: 0, wantsFast: false), 1)
        XCTAssertEqual(HealthPollCadence.interval(everSucceeded: false, isReady: false, consecutiveFailures: 50, wantsFast: false), 1)
    }

    func testFastOnDemand() {
        XCTAssertEqual(HealthPollCadence.interval(everSucceeded: true, isReady: true, consecutiveFailures: 0, wantsFast: true), 1)
        XCTAssertEqual(HealthPollCadence.interval(everSucceeded: true, isReady: false, consecutiveFailures: 7, wantsFast: true), 1)
    }

    func testSteadyOnceReady() {
        XCTAssertEqual(HealthPollCadence.interval(everSucceeded: true, isReady: true, consecutiveFailures: 0, wantsFast: false), 3)
    }

    func testBacksOffByASecondPerFailureUpToTheMaximum() {
        func interval(_ failures: Int) -> TimeInterval {
            HealthPollCadence.interval(everSucceeded: true, isReady: false, consecutiveFailures: failures, wantsFast: false)
        }
        XCTAssertEqual(interval(0), 3, "a not-ready verdict counts as at least one failure")
        XCTAssertEqual(interval(1), 3)
        XCTAssertEqual(interval(2), 4)
        XCTAssertEqual(interval(8), 10)
        XCTAssertEqual(interval(9), 10)
        XCTAssertEqual(interval(500), 10)
    }
}

final class ConsoleLogTailTests: XCTestCase {
    private func lines(_ text: String, startsMidLine: Bool = false, maxLines: Int = ConsoleLogTail.lineLimit) -> [String] {
        ConsoleLogTail.lines(in: Data(text.utf8), startsMidLine: startsMidLine, maxLines: maxLines)
    }

    func testReadsCompleteLinesOldestFirst() {
        XCTAssertEqual(lines("a\nb\nc\n"), ["a", "b", "c"])
    }

    func testShowsAnUnterminatedFinalLine() {
        // Its newline may simply not be flushed yet; hiding it could hide the newest line for good.
        XCTAssertEqual(lines("a\nb\nc"), ["a", "b", "c"])
        XCTAssertEqual(lines(""), [])
        XCTAssertEqual(lines("\n\n\n"), ["", "", ""])
    }

    func testDropsThePartialLineAtTheStartOfTheRead() {
        // Seeking in from the end almost always lands mid-line; that fragment is not a line.
        XCTAssertEqual(lines("rtial\nb\nc\n", startsMidLine: true), ["b", "c"])
        XCTAssertEqual(lines("a\nb\nc\n", startsMidLine: false), ["a", "b", "c"])
        XCTAssertEqual(lines("only-a-fragment", startsMidLine: true), [])
    }

    func testStripsCarriageReturns() {
        XCTAssertEqual(lines("a\r\nb\r\n"), ["a", "b"])
    }

    func testKeepsOnlyTheLastLines() {
        XCTAssertEqual(lines("1\n2\n3\n4\n5\n", maxLines: 2), ["4", "5"])
        XCTAssertEqual(lines("1\n2\n", maxLines: 40), ["1", "2"])
    }

    func testClipsVeryLongLines() {
        let long = String(repeating: "x", count: ConsoleLogTail.lineCharacterLimit + 500)
        let clipped = lines("\(long)\nshort\n")
        XCTAssertEqual(clipped.count, 2)
        XCTAssertEqual(clipped[0].count, ConsoleLogTail.lineCharacterLimit + 1)
        XCTAssertTrue(clipped[0].hasSuffix("…"))
        XCTAssertEqual(clipped[1], "short")
    }

    func testReadTailsTheFileWithoutLoadingItWhole() throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("console-tail-\(UUID().uuidString).log")
        defer { try? FileManager.default.removeItem(at: url) }
        // Far larger than the read window, so the read has to start mid-file.
        let text = (1...400).map { "line \($0) \(String(repeating: "p", count: 100))" }.joined(separator: "\n") + "\n"
        try text.write(to: url, atomically: true, encoding: .utf8)

        let tail = try ConsoleLogTail.read(from: url)
        XCTAssertEqual(tail.count, ConsoleLogTail.lineLimit)
        XCTAssertTrue(tail[0].hasPrefix("line 361 "), "first complete line inside the window")
        XCTAssertTrue(tail.last?.hasPrefix("line 400 ") ?? false)
        XCTAssertFalse(tail.contains { $0.hasPrefix("p") }, "no fragment of a truncated line")
    }

    func testReadHandlesSmallAndEmptyFiles() throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("console-tail-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let empty = directory.appendingPathComponent("empty.log")
        try Data().write(to: empty)
        XCTAssertEqual(try ConsoleLogTail.read(from: empty), [])

        let small = directory.appendingPathComponent("small.log")
        try "one\ntwo\n".write(to: small, atomically: true, encoding: .utf8)
        XCTAssertEqual(try ConsoleLogTail.read(from: small), ["one", "two"])
    }

    func testReadThrowsForAMissingFile() {
        let missing = FileManager.default.temporaryDirectory.appendingPathComponent("missing-\(UUID().uuidString).log")
        XCTAssertThrowsError(try ConsoleLogTail.read(from: missing))
    }
}

final class ValueTextTests: XCTestCase {
    func testUnknownValuesReadAsADash() {
        XCTAssertEqual(ValueText.latency(milliseconds: nil), "—")
        XCTAssertEqual(ValueText.duration(seconds: nil), "—")
        XCTAssertEqual(ValueText.duration(seconds: .nan), "—")
        XCTAssertEqual(ValueText.duration(seconds: -1), "—")
        XCTAssertEqual(ValueText.uptime(milliseconds: nil), "—")
        XCTAssertEqual(ValueText.bytes(nil), "—")
        XCTAssertEqual(ValueText.bytes(-5), "—")
        XCTAssertEqual(ValueText.rate(nil), "—")
        XCTAssertEqual(ValueText.rate(.infinity), "—")
    }

    func testLatency() {
        XCTAssertEqual(ValueText.latency(milliseconds: 0), "0 ms")
        XCTAssertEqual(ValueText.latency(milliseconds: 999), "999 ms")
        XCTAssertEqual(ValueText.latency(milliseconds: 1_250), "1.25 s")
    }

    func testDuration() {
        XCTAssertEqual(ValueText.duration(seconds: 0), "0s")
        XCTAssertEqual(ValueText.duration(seconds: 45.4), "45s")
        XCTAssertEqual(ValueText.duration(seconds: 3 * 60 + 12), "3m 12s")
        XCTAssertEqual(ValueText.duration(seconds: 3_600 + 4 * 60), "1h 04m")
        XCTAssertEqual(ValueText.duration(seconds: 2 * 86_400 + 3 * 3_600), "2d 3h")
        XCTAssertEqual(ValueText.uptime(milliseconds: 90_000), "1m 30s")
    }

    func testBytes() {
        XCTAssertEqual(ValueText.bytes(512), "512 B")
        XCTAssertEqual(ValueText.bytes(1_024), "1 KB")
        XCTAssertEqual(ValueText.bytes(134_217_728), "128 MB")
    }

    func testRate() {
        XCTAssertEqual(ValueText.rate(0), "0.0/s")
        XCTAssertEqual(ValueText.rate(4.24), "4.2/s")
        XCTAssertEqual(ValueText.rate(12), "12.0/s")
    }
}
