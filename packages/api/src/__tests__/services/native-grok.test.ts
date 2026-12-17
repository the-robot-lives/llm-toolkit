import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { decodeGrokProjectPath, importGrokConversation, readGrokListingEntry } from "../../services/native/grok.ts";

const sessionId = "11111111-2222-4333-8444-555555555555";

const chatLines = [
  { type: "system", content: "You are Grok, a helpful coding assistant." },
  { type: "user", content: [{ type: "text", text: "Read the config file for me." }] },
  { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "The user wants the config read." }], encrypted_content: "DO-NOT-INDEX-SECRET" },
  {
    type: "assistant",
    content: "Reading it now.",
    model_id: "grok-4.6",
    reasoning_effort: "high",
    tool_calls: [{ id: "call_abc", type: "function", function: { name: "read_file", arguments: "{\"path\":\"/tmp/config.json\"}" } }],
  },
  { type: "tool_result", content: "{\"debug\": true}", tool_call_id: "call_abc" },
  { type: "user", content: [{ type: "text", text: "Now explain it." }], synthetic_reason: "context_refresh" },
  { type: "assistant", content: "Debug mode is on.", model_id: "grok-4.6" },
];

const summary = {
  info: { id: sessionId, cwd: "/Users/keith/Work/proj" },
  session_summary: "Read and explain the config file",
  created_at: "2026-12-01T10:00:00.000Z",
  updated_at: "2026-12-01T10:05:00.000Z",
  num_chat_messages: 6,
  current_model_id: "grok-4.6",
  session_kind: "main",
};

const root = mkdtempSync(join(tmpdir(), "grok-fixture-"));
const sessionDir = join(root, "%2FUsers%2Fkeith%2FWork%2Fproj", sessionId);
const chatHistoryPath = join(sessionDir, "chat_history.jsonl");

try {
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(chatHistoryPath, chatLines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  writeFileSync(join(sessionDir, "summary.json"), JSON.stringify(summary));
  writeFileSync(join(sessionDir, "session.db"), "ignored");
  writeFileSync(join(sessionDir, "prompt_history.jsonl"), "ignored");
} catch (error) {
  rmSync(root, { recursive: true, force: true });
  throw error;
}

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("Grok Build chat_history importer", () => {
  const thread = importGrokConversation(
    chatLines.map((line) => JSON.stringify(line)).join("\n") + "\n",
    chatHistoryPath,
  );

  it("derives identity and project from summary.json, falling back to the encoded directory", () => {
    expect(thread.id).toBe(`grok:${sessionId}`);
    expect(thread.projectPath).toBe("/Users/keith/Work/proj");
    expect(thread.title).toBe("Read and explain the config file");
    expect(thread.startedAt).toBe("2026-12-01T10:00:00.000Z");
    expect(thread.updatedAt).toBe("2026-12-01T10:05:00.000Z");
    expect(decodeGrokProjectPath(sessionDir)).toBe("/Users/keith/Work/proj");
  });

  it("maps record types to universal roles in order", () => {
    expect(thread.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "assistant", "tool", "user", "assistant"]);
    expect(thread.messages[0]!.content[0]).toMatchObject({ type: "text", text: "You are Grok, a helpful coding assistant." });
    expect(thread.messages[4]!.providerHints?.toolName).toBe("read_file");
    expect(thread.messages[6]!.model).toBe("grok-4.6");
  });

  it("indexes reasoning summaries and never encrypted_content", () => {
    const thinking = thread.messages.find((m) => m.content.some((b) => b.type === "thinking"));
    expect(thinking).toBeDefined();
    expect(JSON.stringify(thread)).not.toContain("DO-NOT-INDEX-SECRET");
    expect(JSON.stringify(thinking)).toContain("The user wants the config read.");
  });

  it("parses openai-style tool calls and pairs them with their tool_result", () => {
    const assistant = thread.messages.find((m) => m.content.some((b) => b.type === "tool_use"));
    const toolUse = assistant!.content.find((b) => b.type === "tool_use") as { toolCallId: string; name: string; input: unknown };
    expect(toolUse).toMatchObject({ toolCallId: "call_abc", name: "read_file", input: { path: "/tmp/config.json" } });
    const toolMessage = thread.messages.find((m) => m.role === "tool");
    expect(toolMessage!.content[0]).toMatchObject({ type: "tool_result", toolCallId: "call_abc", content: "{\"debug\": true}" });
  });

  it("flags synthetic user records without dropping them", () => {
    const synthetic = thread.messages[5]!;
    expect(synthetic.role).toBe("user");
    expect(synthetic.providerHints?.synthetic).toBe(true);
    expect(synthetic.providerHints?.syntheticReason).toBe("context_refresh");
    const ordinary = thread.messages[1]!;
    expect(ordinary.providerHints?.synthetic).toBe(false);
  });

  it("preserves every raw record as a transcript event", () => {
    expect(thread.rawEvents).toHaveLength(chatLines.length);
    expect((thread.rawEvents ?? []).map((e) => e.eventType)).toEqual(chatLines.map((line) => line.type));
  });

  it("builds a listing entry from summary.json alone", () => {
    const entry = readGrokListingEntry(sessionDir);
    expect(entry).toMatchObject({
      conversationId: `grok:${sessionId}`,
      title: "Read and explain the config file",
      projectPath: "/Users/keith/Work/proj",
      messageCount: 6,
      chatHistoryPath,
    });
  });
});
