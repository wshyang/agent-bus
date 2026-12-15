import assert from "node:assert/strict";
import test from "node:test";
import { opencode } from "../packages/opencode/decoder.ts";

const assistant = (seq: number, content: unknown[], id = "m1") => ({
  id,
  session_id: "sess1",
  type: "assistant",
  seq,
  time_created: 1000,
  data: { content },
});

test("assistant text parts become one excerpt; reasoning dropped", () => {
  const d = opencode("sess1");
  const out = d(
    assistant(322, [
      { type: "reasoning", text: "hidden thought", native: { r: 1 } },
      { type: "text", text: "hello" },
      { type: "text", text: "world" },
    ]),
  );
  assert.deepEqual(out, [{ kind: "excerpt", text: "hello\nworld" }]);
});

test("global seq: base accepted, continuity tracked, jump gaps once + resyncs", () => {
  const d = opencode("sess1");
  assert.deepEqual(d(assistant(322, [{ type: "text", text: "a" }], "m1")), [
    { kind: "excerpt", text: "a" },
  ]);
  assert.deepEqual(d(assistant(323, [{ type: "text", text: "b" }], "m2")), [
    { kind: "excerpt", text: "b" },
  ]);
  assert.deepEqual(d(assistant(325, [{ type: "text", text: "c" }], "m3")), [
    { kind: "gap" },
    { kind: "excerpt", text: "c" },
  ]);
  assert.deepEqual(d(assistant(326, [{ type: "text", text: "d" }], "m4")), [
    { kind: "excerpt", text: "d" },
  ]);
});

test("idle records consume global seq without events", () => {
  const d = opencode("sess1");
  d(assistant(1, [{ type: "text", text: "a" }], "m1"));
  assert.deepEqual(
    d({ id: "i1", session_id: "sess1", type: "idle", seq: 2, data: {} }),
    [],
  );
  assert.deepEqual(d(assistant(3, [{ type: "text", text: "b" }], "m2")), [
    { kind: "excerpt", text: "b" },
  ]);
});

test("duplicate record id is suppressed", () => {
  const d = opencode("sess1");
  const rec = assistant(7, [{ type: "text", text: "a" }], "m1");
  assert.equal(d(rec).length, 1);
  assert.deepEqual(d(rec), []);
});

test("other-session and header records carry no events", () => {
  const d = opencode("sess1");
  assert.deepEqual(
    d({ ...assistant(1, [{ type: "text", text: "a" }]), session_id: "other" }),
    [],
  );
  assert.deepEqual(
    d({ id: "s1", project_id: "p1", slug: "x", directory: "/tmp/x" }),
    [],
  );
});

test("unknown types and malformed records gap (drift-visible)", () => {
  const d = opencode("sess1");
  // The pre-fix guessed live shape now gaps instead of dropping silently.
  assert.deepEqual(
    d({
      type: "session.text.ended",
      sessionID: "sess1",
      segmentID: "seg1",
      messageID: "msg1",
      seq: 1,
      role: "assistant",
      visible: true,
      text: "a",
    }),
    [{ kind: "gap" }],
  );
  assert.deepEqual(d(42), [{ kind: "gap" }]);
  assert.deepEqual(
    d({ id: "m1", session_id: "sess1", type: "assistant", seq: 1, data: {} }),
    [{ kind: "gap" }],
  );
  assert.deepEqual(d(assistant(2, [{ type: "text", text: 5 }], "m9")), []);
});

test("unknown-type frame consumes seq: single gap, no double-gap on next known", () => {
  const d = opencode("sess1");
  assert.deepEqual(d(assistant(1, [{ type: "text", text: "a" }], "m1")), [
    { kind: "excerpt", text: "a" },
  ]);
  // Well-formed envelope, undeclared type, occupying seq 2.
  assert.deepEqual(
    d({ id: "u1", session_id: "sess1", type: "mystery", seq: 2, data: {} }),
    [{ kind: "gap" }],
  );
  // Pre-fix the unknown frame left seq at 1, so seq 3 tripped a
  // second (jump) gap alongside the excerpt.
  assert.deepEqual(d(assistant(3, [{ type: "text", text: "b" }], "m2")), [
    { kind: "excerpt", text: "b" },
  ]);
});

test("unknown-type frame before the base does not anchor seq", () => {
  const d = opencode("sess1");
  assert.deepEqual(
    d({ id: "u1", session_id: "sess1", type: "message.part.updated", seq: 1, data: {} }),
    [{ kind: "gap" }],
  );
  // Base still unset: the first known frame sets it, no jump gap.
  assert.deepEqual(d(assistant(1, [{ type: "text", text: "a" }], "m1")), [
    { kind: "excerpt", text: "a" },
  ]);
});
