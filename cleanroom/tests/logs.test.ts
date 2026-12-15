import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, appendFileSync, renameSync } from "node:fs";
import { temp } from "./util.ts";
import { pi } from "../adapters/pi/decoder.ts";
import { claude, diagnose } from "../adapters/claude/decoder.ts";
import { opencode } from "../adapters/opencode/decoder.ts";
import { agy } from "../adapters/agy/decoder.ts";
import { Framer, tail, identity } from "../adapters/sdk/reader.ts";
import { excerpt } from "../adapters/sdk/safe.ts";
const header = { type: "session", id: "x", version: 3 };
const msg = (id: string, stopReason = "stop", role = "assistant") => ({
  type: "message",
  id,
  message: {
    role,
    stopReason,
    errorMessage: "HTTP 429",
    content: [
      { type: "thinking", text: "hidden" },
      { type: "text", text: "Visible 🦊" },
      { type: "tool", text: "hidden" },
    ],
  },
});
const line = (x: unknown) => JSON.stringify(x) + "\n";
test("Pi v3 binding, retry streak, typed errors, committed entry dedupe", () => {
  const d = pi("x");
  assert.deepEqual(d(msg("u")), [{ kind: "unavailable" }]);
  d(header);
  assert.deepEqual(d(msg("z", "error", "user")), []);
  assert.deepEqual(d(msg("y", "error", "toolResult")), []);
  assert.deepEqual(d({ customType: "pi-retry:retry", id: "q" }), [
    { kind: "retry", streak: 1 },
  ]);
  assert.deepEqual(d(msg("a", "error")), [{ kind: "error", category: "rate" }]);
  assert.deepEqual(d(msg("b", "toolUse")), [
    { kind: "excerpt", text: "Visible 🦊" },
    { kind: "stopped", reason: "toolUse", streak: 0 },
  ]);
  assert.deepEqual(d(msg("b", "toolUse")), []);
  assert.deepEqual(d({ ...header, version: 2 }), [{ kind: "unavailable" }]);
  assert.deepEqual(d(msg("c")), [{ kind: "unavailable" }]);
});
test("LF, split UTF8, clipped record, malformed input, bounded progress", () => {
  const f = new Framer(pi("x"));
  f.feed(Buffer.from(line(header)));
  const b = Buffer.from(line(msg("aa"))),
    n = b.indexOf("🦊") + 1;
  assert.deepEqual(f.feed(b.subarray(0, n)), []);
  assert.deepEqual(f.feed(b.subarray(n, -1)), []);
  assert.match(JSON.stringify(f.feed(b.subarray(-1))), /Visible 🦊/);
  assert.deepEqual(f.feed(Buffer.from([255, 10])), [{ kind: "gap" }]);
  assert.deepEqual(f.feed(Buffer.from("{\n")), [{ kind: "gap" }]);
  f.feed(Buffer.alloc(65536, 32));
  const events = f.feed(Buffer.from(line(msg("clipped")) + line(msg("ok"))));
  assert.equal(events.filter((e) => e.kind === "excerpt").length, 1);
  assert.ok(events.some((e) => e.kind === "gap"));
});
test("authorized exact handle, no history, shrink and larger replacement", () => {
  const f = temp() + "/test";
  writeFileSync(f, line(header) + line(msg("old")));
  let on = false;
  const poll = tail(f, identity(f), () => on, pi("x"));
  assert.deepEqual(poll(0), [{ kind: "unavailable" }]);
  on = true;
  assert.deepEqual(poll(1000), []);
  appendFileSync(f, line(msg("new")));
  assert.match(JSON.stringify(poll(2000)), /Visible/);
  writeFileSync(f, "");
  assert.deepEqual(poll(3000), [{ kind: "gap" }]);
  writeFileSync(f, line(header));
  const next = tail(f, identity(f), () => on, pi("x"));
  next(0);
  renameSync(f, f + "old");
  writeFileSync(f, line(header) + line(msg("replay")));
  assert.deepEqual(next(1000), [{ kind: "gap" }]);
  on = false;
  assert.deepEqual(next(2000), [{ kind: "unavailable" }]);
});
test("Claude error precedence and isolated display batches", () => {
  assert.deepEqual(
    diagnose({
      message: { content: [] },
      content: "network timeout",
      isApiErrorMessage: true,
    }),
    [{ kind: "error", category: "network" }],
  );
  assert.deepEqual(
    diagnose({
      type: "system",
      subtype: "api_error",
      error: " ",
      message: "billing",
    }),
    [{ kind: "error", category: "quota" }],
  );
  assert.deepEqual(diagnose({ content: "network timeout" }), []);
  const d = claude("x"),
    e = {
      hook_event_name: "MessageDisplay",
      session_id: "x",
      turn_id: "t",
      message_id: "m",
      index: 0,
      text: "first",
      last: false,
    };
  assert.deepEqual(d(e), []);
  assert.deepEqual(d({ ...e, index: 1, text: " second", last: true }), [
    { kind: "excerpt", text: "first second" },
  ]);
  assert.deepEqual(d({ ...e, index: 1, text: " second", last: true }), []);
  assert.deepEqual(d({ ...e, message_id: "m2", last: true }), [
    { kind: "excerpt", text: "first" },
  ]);
  assert.deepEqual(d({ ...e, message_id: "m3", index: 2, last: true }), [
    { kind: "gap" },
  ]);
  assert.deepEqual(d({ ...e, session_id: "wrong" }), [{ kind: "gap" }]);
  assert.deepEqual(d({ ...e, hook_event_name: "SubagentStop" }), []);
});
test("OpenCode local explicit assistant, continuity, no part fallback", () => {
  const d = opencode("x"),
    e = {
      id: "m1",
      session_id: "x",
      type: "assistant",
      seq: 1,
      data: { content: [{ type: "text", text: "hello" }] },
    };
  assert.deepEqual(d({ ...e, id: "p1", type: "message.part.updated" }), [
    { kind: "gap" },
  ]);
  assert.deepEqual(d(e), [{ kind: "excerpt", text: "hello" }]);
  assert.deepEqual(d(e), []);
  assert.deepEqual(
    d({ id: "i2", session_id: "x", type: "idle", seq: 2, data: {} }),
    [],
  );
  assert.deepEqual(d({ ...e, id: "m3", seq: 3 }), [
    { kind: "excerpt", text: "hello" },
  ]);
  assert.deepEqual(d({ ...e, id: "m5", seq: 5 }), [
    { kind: "gap" },
    { kind: "excerpt", text: "hello" },
  ]);
  assert.deepEqual(d({ ...e, id: "m6", session_id: "no" }), []);
});
test("Agy existing headless only, mismatched init, duplicates and omissions", () => {
  const d = agy("x"),
    e = {
      type: "result",
      turn: 1,
      response: "answer",
      status: "success",
      conversation_id: "x",
    };
  assert.deepEqual(d(e), [{ kind: "unavailable" }]);
  d({ type: "init", conversation_id: "x" });
  assert.deepEqual(d({ ...e, type: "step_update" }), []);
  assert.deepEqual(d(e), [{ kind: "excerpt", text: "answer" }]);
  assert.deepEqual(d(e), []);
  assert.deepEqual(d({ ...e, turn: 2 }), [{ kind: "excerpt", text: "answer" }]);
  assert.deepEqual(d({ ...e, turn: 4 }), [{ kind: "gap" }]);
  assert.deepEqual(d({ ...e, turn: 3, conversation_id: "other" }), [
    { kind: "gap" },
  ]);
  assert.deepEqual(agy("x")({ type: "init", conversation_id: "y" }), [
    { kind: "unavailable" },
  ]);
});
test("visible text is bounded and sensitive shapes are suppressed", () => {
  assert.ok(Buffer.byteLength(excerpt("🐈".repeat(4000))) <= 2048);
  assert.doesNotMatch(
    excerpt("ok <script> /home/x TOKEN=abc sk-1234567890abcdefghijklmnop"),
    /script|home|abc|sk-/,
  );
});
