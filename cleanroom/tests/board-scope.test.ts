import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { z } from "zod";
import { lab, val } from "./util.ts";
import { decode } from "../src/domain.ts";
import { open } from "../src/storage.ts";
const mail = z.object({
  id: z.string(),
  subject: z.string(),
  to: z.string(),
});
const mailList = z.array(mail);
// Follow-up 4.7: scoped board post wake — only authorized, uniquely
// resolved mentions wake a peer; ambiguous aliases wake nobody; the post
// itself stays canonical and project-readable via board.
test("board post wake is scoped to unique authorized mentions", () => {
  const { call, run, dir, root, init } = lab();
  const reg = (profile: string, id: string, alias: string) =>
    call(
      "op",
      "register",
      id,
      "--pid",
      String(process.pid),
      "--project",
      "lab",
      "--role",
      "dev",
      "--alias",
      alias,
      "--out",
      join(dir, profile),
    );
  reg("a", "pi:x", "a");
  reg("b", "claude:y", "b");
  reg("c", "agy:z", "c");
  reg("d1", "opencode:d1", "dup");
  reg("d2", "agy:d2", "dup2");
  // Registration rejects duplicate aliases; forge one in stored state to
  // prove ambiguous mentions wake nobody.
  const store = open(root, val(init, "root"), false);
  try {
    const row = store.db
      .prepare("SELECT body FROM project WHERE name='lab'")
      .get();
    assert.ok(row);
    const s = decode(z.string().parse(row["body"])),
      p = s.peers.find((x) => x.id === "agy:d2");
    assert.ok(p);
    p.alias = "dup";
    store.db
      .prepare("UPDATE project SET body=? WHERE name='lab'")
      .run(JSON.stringify(s));
  } finally {
    store.close();
  }
  const inbox = (p: string) => mailList.parse(call(p, "inbox")["messages"]);
  // Ambiguous alias wakes nobody, post still stored.
  const amb = call("a", "post", "@dup hello");
  assert.equal(amb["recipients"], 0);
  assert.deepEqual(inbox("d1"), []);
  assert.deepEqual(inbox("d2"), []);
  // @<harness>:<id> mention resolves that exact peer.
  const byId = call("a", "post", "@claude:y by-id");
  assert.equal(byId["recipients"], 1);
  const bFirst = inbox("b")[0];
  assert.ok(bFirst);
  assert.equal(bFirst["subject"], "notice");
  // @alias mention wakes only the named peer.
  const byAlias = call("a", "post", "@b by-alias");
  assert.equal(byAlias["recipients"], 1);
  assert.equal(inbox("b").length, 2);
  assert.deepEqual(inbox("c"), []);
  assert.deepEqual(inbox("d1"), []);
  // Mentioned peer acks its board mail; ack stays recipient-scoped.
  call("b", "ack", String(byId["id"]));
  run("c", ["ack", String(byId["id"])], 2);
  assert.equal(inbox("b").length, 1);
  // Unmentioned peer still reads every post on the project board.
  const board = mailList.parse(call("c", "board")["messages"]);
  assert.deepEqual(
    board.map((m) => m.id).sort(),
    [String(amb["id"]), String(byId["id"]), String(byAlias["id"])].sort(),
  );
  const first = board[0];
  assert.ok(first);
  assert.equal(first["to"], "board:lab");
});
