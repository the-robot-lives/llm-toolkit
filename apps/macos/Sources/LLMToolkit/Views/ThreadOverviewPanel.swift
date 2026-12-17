import LLMToolkitKit
import SwiftUI

/// Native diagnostics for the local console, toggled with ⌘⌥T from the Index menu.
///
/// Lives in SwiftUI rather than in the web console so it still answers when the console cannot
/// render. It runs nothing of its own: the app's single poll loop feeds it (at 1s while visible)
/// and every value it cannot know is shown as "—", never as a placeholder zero.
struct ThreadOverviewPanel: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    processesCard
                    indexerCard
                    readinessCard
                    consoleCard
                }
                .padding(14)
            }
        }
        .frame(width: 480, height: 580)
        .background(Nocturne.surfaceRaised, in: RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .stroke(Nocturne.border, lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.55), radius: 24, y: 10)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Thread Overview")
    }

    // MARK: - Header

    private var header: some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Thread Overview")
                    .font(.headline)
                    .foregroundStyle(Nocturne.textBright)
                Text(headerSubtitle)
                    .font(.caption)
                    .foregroundStyle(Nocturne.textMuted)
            }
            Spacer()
            Button {
                model.setThreadOverview(false)
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Nocturne.textMuted)
            }
            .buttonStyle(.plain)
            .help("Close (⌘⌥T)")
            .accessibilityLabel("Close Thread Overview")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .overlay(alignment: .bottom) {
            Rectangle().fill(Nocturne.border).frame(height: 1)
        }
    }

    private var headerSubtitle: String {
        model.health.apiOK
            ? "API \(apiAddress) · \(ValueText.latency(milliseconds: model.apiProbeLatencyMs))"
            : "API \(apiAddress) · unreachable"
    }

    private var apiAddress: String {
        let url = model.preferences.apiURL
        let port = url.port.map(String.init) ?? (url.scheme == "https" ? "443" : "80")
        return "\(url.host() ?? "localhost"):\(port)"
    }

    // MARK: - Processes

    private var processesCard: some View {
        card("Processes") {
            Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 6) {
                GridRow {
                    Text("Supervisor shell").foregroundStyle(Nocturne.textMuted)
                    Text(shellStatus).foregroundStyle(shellTint)
                }
                row("pid", shellPID)
                row("uptime", ValueText.duration(seconds: model.supervisedShell?.uptimeSeconds))

                Divider().gridCellColumns(2).padding(.vertical, 2)

                GridRow {
                    Text("API").foregroundStyle(Nocturne.textMuted)
                    Text(model.health.apiOK ? "reachable" : "unreachable")
                        .foregroundStyle(tint(model.health.apiOK))
                }
                row("probe latency", ValueText.latency(milliseconds: model.apiProbeLatencyMs))
                row("pid", pidText(model.devHealth?.process?.pid))
                row("uptime", ValueText.uptime(milliseconds: model.devHealth?.process?.uptimeMs))
                row("memory", ValueText.bytes(model.devHealth?.process?.rssBytes))
            }
            .font(.callout)

            Divider()

            servicesTable

            if model.devHealthChecked, model.devHealth?.process == nil {
                Text("The API is a grandchild of the launch shell, so the host has no pid or RSS for it; those are shown only when the API reports them.")
                    .font(.caption2)
                    .foregroundStyle(Nocturne.textDim)
            }
        }
    }

    /// Status/pid/uptime per service, straight from `/api/dev/health`. Until that endpoint
    /// answers there is nothing to list, and the row says why rather than inventing entries.
    private var servicesTable: some View {
        Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 6) {
            if let services = model.devHealth?.services, !services.isEmpty {
                GridRow {
                    columnTitle("Service")
                    columnTitle("Status")
                    columnTitle("pid")
                    columnTitle("uptime")
                }
                Divider().gridCellColumns(4)
                ForEach(services) { service in
                    GridRow {
                        Text(service.name).foregroundStyle(Nocturne.textMuted)
                        Text(service.status ?? ValueText.unknown).foregroundStyle(serviceTint(service.status))
                        Text(pidText(service.pid)).foregroundStyle(Nocturne.textPrimary)
                        Text(ValueText.uptime(milliseconds: service.uptimeMs)).foregroundStyle(Nocturne.textPrimary)
                    }
                    .textSelection(.enabled)
                }
            } else if !model.devHealthChecked {
                GridRow {
                    Text("Services").foregroundStyle(Nocturne.textMuted)
                    Text("checking…").foregroundStyle(Nocturne.textMuted)
                }
            } else if model.devHealth != nil {
                GridRow {
                    Text("Services").foregroundStyle(Nocturne.textMuted)
                    Text("none").foregroundStyle(Nocturne.textMuted)
                }
            } else {
                GridRow {
                    Text("Services").foregroundStyle(Nocturne.textMuted)
                    Text(model.health.apiOK ? "not reported by this API build" : "unreachable")
                        .foregroundStyle(tint(model.health.apiOK))
                }
            }
        }
        .font(.callout)
    }

    private func columnTitle(_ title: String) -> some View {
        Text(title)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(Nocturne.textDim)
    }

    private var shellPID: String {
        guard let pid = model.supervisedShell?.pid, pid > 0 else { return ValueText.unknown }
        return "\(pid)"
    }

    private var shellStatus: String {
        guard let shell = model.supervisedShell else { return "not launched by this app" }
        return shell.isRunning ? "running" : "exited (API may be orphaned)"
    }

    private var shellTint: Color {
        guard let shell = model.supervisedShell else { return Nocturne.textMuted }
        return shell.isRunning ? Nocturne.success : Nocturne.warning
    }

    private func pidText(_ pid: Int?) -> String {
        guard let pid, pid > 0 else { return ValueText.unknown }
        return "\(pid)"
    }

    /// Lifecycle statuses as the API spells them: stopped, starting, running, failed, adopted.
    private func serviceTint(_ status: String?) -> Color {
        switch status {
        case "running", "adopted": Nocturne.success
        case "starting": Nocturne.warning
        case "failed": Nocturne.danger
        default: Nocturne.textMuted
        }
    }

    // MARK: - Indexer

    private var indexerCard: some View {
        card("Indexer") {
            let progress = model.health.progress
            HStack(spacing: 8) {
                Text(phaseTitle)
                    .font(.callout.weight(.semibold))
                    .foregroundStyle(Nocturne.textBright)
                if progress?.isActive == true {
                    ProgressView().controlSize(.small)
                }
                Spacer()
                Text("\(progress?.current ?? 0) / \(progress?.total ?? 0)")
                    .font(.callout.monospacedDigit())
                    .foregroundStyle(Nocturne.textPrimary)
            }
            ProgressView(value: progress?.fractionCompleted ?? 0)
                .tint(Nocturne.glow)
            Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 6) {
                row("rate", ValueText.rate(model.indexEstimate?.itemsPerSecond))
                row("eta", ValueText.duration(seconds: model.indexEstimate?.remainingSeconds))
                row("status", model.health.indexStatus ?? ValueText.unknown)
                row("conversations", model.health.conversationCount.map { "\($0)" } ?? ValueText.unknown)
            }
            .font(.callout)
            if let file = progress?.currentFile, !file.isEmpty {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text("file")
                        .foregroundStyle(Nocturne.textMuted)
                    Text(file)
                        .lineLimit(2)
                        .truncationMode(.middle)
                        .foregroundStyle(Nocturne.textPrimary)
                        .textSelection(.enabled)
                }
                .font(.caption)
            }
        }
    }

    private var phaseTitle: String {
        guard let phase = model.health.progress?.phase, !phase.isEmpty else { return "Idle" }
        return phase.prefix(1).uppercased() + phase.dropFirst()
    }

    // MARK: - Readiness

    private var readinessCard: some View {
        card("Readiness") {
            Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 6) {
                GridRow {
                    Text("LLM").foregroundStyle(Nocturne.textMuted)
                    Text(llmText).foregroundStyle(tint(model.devHealth?.llm?.available))
                }
                GridRow {
                    Text("Embeddings").foregroundStyle(Nocturne.textMuted)
                    Text(embeddingsText).foregroundStyle(tint(model.devHealth?.embeddings?.ready))
                }
                GridRow {
                    Text("Vector store").foregroundStyle(Nocturne.textMuted)
                    Text(vectorStoreText).foregroundStyle(tint(model.devHealth?.storage?.vectorAvailable))
                }
                row("Event-loop lag", lagText)
            }
            .font(.callout)
            if model.devHealthChecked, model.devHealth == nil {
                Text("Readiness detail comes from /api/dev/health, which this API build does not serve yet.")
                    .font(.caption2)
                    .foregroundStyle(Nocturne.textDim)
            }
        }
    }

    private var llmText: String {
        guard let llm = model.devHealth?.llm else { return ValueText.unknown }
        guard let available = llm.available else { return llm.providerName ?? ValueText.unknown }
        if available { return llm.providerName.map { "available · \($0)" } ?? "available" }
        return "unavailable"
    }

    private var embeddingsText: String {
        guard let embeddings = model.devHealth?.embeddings else { return ValueText.unknown }
        guard let ready = embeddings.ready else { return embeddings.provider ?? ValueText.unknown }
        if ready { return embeddings.provider.map { "ready · \($0)" } ?? "ready" }
        return "not ready"
    }

    private var vectorStoreText: String {
        guard let available = model.devHealth?.storage?.vectorAvailable else { return ValueText.unknown }
        return available ? "available" : "unavailable"
    }

    private var lagText: String {
        guard let lag = model.devHealth?.process?.eventLoopLagMs, lag.isFinite, lag >= 0 else {
            return ValueText.unknown
        }
        return String(format: "%.1f ms", lag)
    }

    // MARK: - Console log

    private var consoleCard: some View {
        card("Console log · last \(model.consoleLogLines.count) lines") {
            if model.consoleLogLines.isEmpty {
                Text("No output yet in ~/Library/Logs/LLMToolkit/console.log")
                    .font(.caption)
                    .foregroundStyle(Nocturne.textDim)
            } else {
                Text(model.consoleLogLines.joined(separator: "\n"))
                    .font(.system(.caption2, design: .monospaced))
                    .foregroundStyle(Nocturne.textMuted)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    // MARK: - Building blocks

    private func card<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(Nocturne.textDim)
            content()
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Nocturne.canvas, in: RoundedRectangle(cornerRadius: 8))
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(Nocturne.border, lineWidth: 1)
        )
    }

    private func row(_ label: String, _ value: String) -> some View {
        GridRow {
            Text(label).foregroundStyle(Nocturne.textMuted)
            Text(value)
                .foregroundStyle(Nocturne.textPrimary)
                .textSelection(.enabled)
        }
    }

    /// nil is unknown (dim), true is good (green), false is bad (red).
    private func tint(_ good: Bool?) -> Color {
        switch good {
        case .none: Nocturne.textMuted
        case true?: Nocturne.success
        case false?: Nocturne.danger
        }
    }
}
