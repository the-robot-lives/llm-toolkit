import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { collectWireStrings, decodeAgyStepPayload, importAgyConversation, readVarint, walkWireFields } from "../../services/native/agy.ts";

// ---------------------------------------------------------------------------
// Hand-rolled protobuf encoders (test-side mirrors of the wire walk)
// ---------------------------------------------------------------------------

function varint(value: number): number[] {
  const bytes: number[] = [];
  let v = value;
  while (v > 0x7f) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return bytes;
}

function key(fieldNumber: number, wireType: number): number[] {
  return varint((fieldNumber << 3) | wireType);
}

function lenDelimited(fieldNumber: number, payload: number[] | string | Uint8Array): number[] {
  const bytes = typeof payload === "string" ? Array.from(Buffer.from(payload, "utf-8")) : Array.from(payload);
  return [...key(fieldNumber, 2), ...varint(bytes.length), ...bytes];
}

function varintField(fieldNumber: number, value: number): number[] {
  return [...key(fieldNumber, 0), ...varint(value)];
}

function fixed32Field(fieldNumber: number, bytes: number[]): number[] {
  return [...key(fieldNumber, 5), ...bytes];
}

function fixed64Field(fieldNumber: number, bytes: number[]): number[] {
  return [...key(fieldNumber, 1), ...bytes];
}

describe("protobuf wire walk", () => {
  it("reads single- and multi-byte varints", () => {
    expect(readVarint(Uint8Array.from([0x2a]), 0)).toEqual([42n, 1]);
    expect(readVarint(Uint8Array.from([0x80, 0x01]), 0)).toEqual([128n, 2]);
    expect(readVarint(Uint8Array.from([0x80]), 0)).toBeNull(); // truncated
  });

  it("walks varint, fixed32, fixed64, and length-delimited fields in order", () => {
    const buf = Uint8Array.from([
      ...varintField(1, 150),
      ...lenDelimited(2, "hi"),
      ...fixed32Field(3, [0x01, 0x02, 0x03, 0x04]),
      ...fixed64Field(4, [1, 2, 3, 4, 5, 6, 7, 8]),
    ]);
    const fields = walkWireFields(buf);
    expect(fields).toHaveLength(4);
    expect(fields[0]).toMatchObject({ fieldNumber: 1, wireType: 0, value: 150n });
    expect(fields[1]).toMatchObject({ fieldNumber: 2, wireType: 2 });
    expect(Buffer.from(fields[1]!.bytes!).toString()).toBe("hi");
    expect(fields[2]).toMatchObject({ fieldNumber: 3, wireType: 5 });
    expect(fields[3]).toMatchObject({ fieldNumber: 4, wireType: 1 });
  });

  it("stops cleanly on garbage instead of throwing or desyncing", () => {
    const good = lenDelimited(1, "first");
    const garbage = [0x0f, 0xff, 0xff]; // wire type 7 is invalid
    const truncated = [0x12, 0x40, 0x01]; // claims 64 bytes, has 1
    expect(walkWireFields(Uint8Array.from([...good, ...garbage])).map((f) => f.fieldNumber)).toEqual([1]);
    expect(walkWireFields(Uint8Array.from([...good, ...truncated])).map((f) => f.fieldNumber)).toEqual([1]);
    expect(walkWireFields(Uint8Array.from([]))).toEqual([]);
  });

  it("collects long printable strings and uuid-shaped ids recursively", () => {
    const longText = "Antigravity decided to inspect the build directory.";
    const nested = Uint8Array.from([
      ...lenDelimited(3, longText),
      ...lenDelimited(4, "11111111-2222-4333-8444-555555555555"),
      ...lenDelimited(5, "short"), // below the length floor, skipped
      ...lenDelimited(6, [0x00, 0xff, 0xfe, 0x01, 0x00, 0xff, 0xfe, 0x02]), // forces descent into the nested message
    ]);
    const buf = Uint8Array.from([
      ...lenDelimited(1, "Outer narrative text that is long enough."),
      ...lenDelimited(2, Array.from(nested)),
      ...lenDelimited(6, Buffer.from([0x00, 0xff, 0xfe, 0x01])), // not utf-8, skipped
    ]);
    const strings = collectWireStrings(Uint8Array.from(buf));
    expect(strings.map((s) => `${s.path}=${s.value}`)).toEqual([
      `.1=Outer narrative text that is long enough.`,
      `.2.3=${longText}`,
      ".2.4=11111111-2222-4333-8444-555555555555",
    ]);
  });
});

describe("step payload decoding", () => {
  it("extracts call triples as tool calls and keeps remaining prose as text", () => {
    const callTriple = Buffer.from([
      ...lenDelimited(1, "call_abc123"),
      ...lenDelimited(2, "read_file"),
      ...lenDelimited(3, "{\"path\":\"/tmp/config.json\"}"),
    ]);
    const payload = Uint8Array.from([
      ...lenDelimited(1, Array.from(callTriple)),
      ...lenDelimited(2, "The config file enables debug mode."),
      ...lenDelimited(3, "{\"query\":\"lint\"}"), // json args with no matching call id
    ]);
    const decoded = decodeAgyStepPayload(payload);
    expect(decoded.toolCalls[0]).toMatchObject({
      callId: "call_abc123",
      name: "read_file",
      input: { path: "/tmp/config.json" },
    });
    expect(decoded.toolCalls[1]).toMatchObject({ callId: "", name: "unknown_tool", input: { query: "lint" } });
    expect(decoded.texts).toEqual(["The config file enables debug mode."]);
  });
});

describe("Antigravity conversation db import", () => {
  const conversationId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const root = mkdtempSync(join(tmpdir(), "agy-fixture-"));

  try {
    mkdirSync(join(root, "conversations"), { recursive: true });
    const dbPath = join(root, "conversations", `${conversationId}.db`);
    const db = new Database(dbPath);
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
    const insert = db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)");
    const callTriple = Buffer.from([
      ...lenDelimited(1, "call_xyz789"),
      ...lenDelimited(2, "run_command"),
      ...lenDelimited(3, "{\"command\":\"pnpm test\"}"),
    ]);
    const toolPayload = Buffer.from([
      ...lenDelimited(1, Array.from(callTriple)),
      ...lenDelimited(2, "Running the test suite now."),
    ]);
    const metaPayload = Buffer.from(lenDelimited(1, "2026-12-16 00:26:20.416021+00:00"));
    insert.run(0, 14, 1, null); // turn boundary → consumes first history prompt
    insert.run(1, 132, 1, toolPayload);
    insert.run(2, 15, 1, metaPayload);
    insert.run(3, 101, 1, null); // turn boundary → consumes second history prompt
    db.close();

    writeFileSync(join(root, "history.jsonl"), [
      JSON.stringify({ display: "Fix the login bug", timestamp: 1765846000000, workspace: "/tmp/proj", conversationId, type: "user_message" }),
      JSON.stringify({ display: "/help", timestamp: 1765846001000, workspace: "/tmp/proj", conversationId, type: "slash_command" }),
      JSON.stringify({ display: "Now check the logs", timestamp: 1765846002000, workspace: "/tmp/proj", conversationId, type: "user_message" }),
      JSON.stringify({ display: "Different conversation", timestamp: 1765846003000, workspace: "/tmp/proj", conversationId: "other-conversation", type: "user_message" }),
    ].join("\n") + "\n");

    const thread = importAgyConversation(dbPath, root);

    it("derives its id and metadata from the conversation db", () => {
      expect(thread.id).toBe(`agy:${conversationId}`);
      expect(thread.startedAt).toBe("2026-12-16T00:26:20.416021+00:00");
      expect(thread.updatedAt).toBe("2026-12-16T00:26:20.416021+00:00");
      expect(thread.rawEvents).toHaveLength(4);
      expect((thread.rawEvents ?? []).map((e) => e.eventType)).toEqual(["step_type_14", "step_type_132", "step_type_15", "step_type_101"]);
    });

    it("attaches history.jsonl prompts at turn boundaries, skipping slash commands and other conversations", () => {
      expect(thread.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
      expect(thread.messages[0]).toMatchObject({ content: [{ type: "text", text: "Fix the login bug" }] });
      expect(thread.messages[2]).toMatchObject({ content: [{ type: "text", text: "Now check the logs" }] });
    });

    it("turns step_type 132 payloads into assistant tool_use + text blocks", () => {
      const assistant = thread.messages[1]!;
      const toolUse = assistant.content.find((b) => b.type === "tool_use") as { toolCallId: string; name: string; input: unknown };
      expect(toolUse).toMatchObject({ toolCallId: "call_xyz789", name: "run_command", input: { command: "pnpm test" } });
      expect(assistant.content.some((b) => b.type === "text" && (b as { text: string }).text === "Running the test suite now.")).toBe(true);
    });
  } finally {
    afterAll(() => rmSync(root, { recursive: true, force: true }));
  }
});
