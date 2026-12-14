import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { lab, ready, val } from "./util.ts";

// Q13/Q14 fork attach (follow-up to task 5.9): send/post/reply
// --fork resolves through builtin:context forkOf and attaches
// the pack id as the mail artifact reference; handoffs carry
// the run's bound pack unless --fork replaces it. Dual-mode.

type Lab = ReturnType<typeof lab>;

const inboxOut = z.object({
  messages: z.array(
    z.looseObject({
      id: z.string(),
      data: z.looseObject({
        untrustedText: z.string(),
        artifact: z.string().nullable(),
      }),
    }),
  ),
});

const inboxOf = (l: Lab, p: string) => inboxOut.parse(l.call(p, "inbox")).messages;
const artifactOf = (l: Lab, p: string, id: string) =>
  inboxOf(l, p).find((m) => m.id === id)?.data.artifact;

// A pack authored by profile p from its staged artifact body;
// returns the pack id.
function makePack(l: Lab, p: string): string {
  const staged = l.call(p, "stage-artifact", "packbody-" + p);
  const created = l.call(
    p,
    "context",
    "create",
    "--files",
    String(staged["artifact"]),
    "--summary",
    "ForkPack",
  );
  return val(created);
}

test("send/handoff --fork attach, standalone then managed", async (t) => {
  // ---- standalone ----
  const l = lab("standalone");
  l.issue("a", "pi:x");
  l.issue("b", "claude:y");
  const pack = makePack(l, "a");
  const stagedRef = val(l.call("a", "stage-artifact", "packbody-a"));

  // Plain fork attach by pack id: receiver sees the reference
  // and can show the pack (same project scope).
  const m1 = val(l.call("a", "send", "@b", "hi", "--fork", pack));
  assert.equal(artifactOf(l, "b", m1), pack);
  const shown = z
    .object({ files: z.array(z.looseObject({ name: z.string() })) })
    .parse(l.call("b", "context", "show", pack));
  assert.equal(shown.files.length, 1);

  // Fork by @alias resolves the author's last-pack pointer.
  const m2 = val(l.call("a", "send", "@b", "hi2", "--fork", "@a"));
  assert.equal(artifactOf(l, "b", m2), pack);

  // Conflicting explicit artifact + fork is refused whole.
  const before = inboxOf(l, "b").length;
  assert.match(
    JSON.stringify(
      l.run(
        "a",
        ["send", "@b", "x", "--fork", pack, "--artifact", stagedRef],
        2,
      ),
    ),
    /conflicting/,
  );
  assert.equal(inboxOf(l, "b").length, before);

  // Idempotency (F5): the receipt keys the RESOLVED pack id,
  // so the alias spelling replays the same mail as the id.
  const idem = val(
    l.call("a", "send", "@b", "idem", "--fork", pack, "--op", "idemfork1"),
  );
  assert.equal(
    val(l.call("a", "send", "@b", "idem", "--fork", "@a", "--op", "idemfork1")),
    idem,
  );
  assert.equal(inboxOf(l, "b").filter((m) => m.id === idem).length, 1);
  // Changed last-pack pointer: @a now resolves to a different
  // pack, so the same op conflicts instead of replaying, and
  // no new mail is delivered. The explicit original pack id
  // still replays the original mail.
  const staged2 = l.call("a", "stage-artifact", "packbody-a2");
  const pack2 = val(
    l.call(
      "a",
      "context",
      "create",
      "--files",
      String(staged2["artifact"]),
      "--summary",
      "ForkPack2",
    ),
  );
  assert.notEqual(pack2, pack);
  const beforeIdem = inboxOf(l, "b").length;
  assert.match(
    JSON.stringify(
      l.run("a", ["send", "@b", "idem", "--fork", "@a", "--op", "idemfork1"], 2),
    ),
    /operation conflict/,
  );
  assert.equal(inboxOf(l, "b").length, beforeIdem);
  assert.equal(
    val(l.call("a", "send", "@b", "idem", "--fork", pack, "--op", "idemfork1")),
    idem,
  );

  // A pack from another project is invisible: whole send fails.
  l.issue("c", "agy:z", "dev", "other");
  const otherPack = makePack(l, "c");
  assert.match(
    JSON.stringify(l.run("a", ["send", "@b", "x", "--fork", otherPack], 2)),
    /invisible/,
  );
  assert.equal(inboxOf(l, "b").length, before + 1);

  // Checkpoint resolution is not an attachable pack.
  const claim = l.call("a", "leader", "claim");
  const epoch = String(claim["epoch"] ?? "");
  assert.ok(epoch.length > 0);
  l.call("a", "leader", "checkpoint", "cpfork", "--epoch", epoch);
  l.issue("d", "opencode:w");
  assert.match(
    JSON.stringify(l.run("d", ["send", "@b", "x", "--fork", "@d"], 2)),
    /checkpoint/,
  );
  assert.equal(inboxOf(l, "b").length, before + 1);

  // Handoff carries the run's bound pack; --fork replaces it.
  const bound = val(l.call("a", "context", "create", "boundreq"));
  l.call(
    "a",
    "swarm",
    "init",
    "--id",
    "run1",
    "--epoch",
    epoch,
    "--request",
    bound,
  );
  const ho1 = val(l.call("a", "send", "@b", "ho-bound", "--kind", "handoff"));
  assert.equal(artifactOf(l, "b", ho1), bound);
  const ho2 = val(
    l.call("a", "send", "@b", "ho-fork", "--kind", "handoff", "--fork", pack),
  );
  assert.equal(artifactOf(l, "b", ho2), pack);

  // ---- managed ----
  const m = lab("managed");
  const d = m.child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  m.issue("a", "pi:x");
  m.issue("b", "claude:y");
  const mpack = makePack(m, "a");
  const mm1 = val(m.call("a", "send", "@b", "hi", "--fork", mpack));
  assert.equal(artifactOf(m, "b", mm1), mpack);
  assert.equal(
    z
      .object({ files: z.array(z.looseObject({ name: z.string() })) })
      .parse(m.call("b", "context", "show", mpack)).files.length,
    1,
  );
  const midem = val(
    m.call("a", "send", "@b", "idem", "--fork", "@a", "--op", "idemfork9"),
  );
  assert.equal(
    val(m.call("a", "send", "@b", "idem", "--fork", mpack, "--op", "idemfork9")),
    midem,
  );
  const mclaim = m.call("a", "leader", "claim");
  const mepoch = String(mclaim["epoch"] ?? "");
  const mbound = val(m.call("a", "context", "create", "boundreq"));
  m.call(
    "a",
    "swarm",
    "init",
    "--id",
    "run1",
    "--epoch",
    mepoch,
    "--request",
    mbound,
  );
  const mho = val(
    m.call("a", "send", "@b", "ho", "--kind", "handoff", "--fork", mpack),
  );
  assert.equal(artifactOf(m, "b", mho), mpack);
});
