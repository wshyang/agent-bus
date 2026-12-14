import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { check, hash, json, key, profile } from "../src/common.ts";
import { defs, installRegistry, type CommandDef } from "../src/registry.ts";
import { open } from "../src/storage.ts";
import { service } from "../src/service.ts";
import { lab, val } from "./util.ts";

// HIGH B single-access regression (narrowed-builtin path): the
// service classifies access ONCE from the actual args and threads
// the frozen result through ctx.access. A stateful access callback
// that returns "read" first and "write" on any recomputation must
// NOT escalate: the read classification selects the non-txn path,
// CoreOps hint / mail send (SQL hint+pledge) stay rejected, and no
// hint/pledge rows leak. The next actual-args call (which the
// callback now answers "write") is a genuine write and succeeds.
// Calls with {} args (install-time catalogue reads()) do not
// consume the counter, mirroring how the kernel classifies them
// away from dispatch.

let calls = 0;

const def: CommandDef = {
  action: "probe.threaded",
  owner: "builtin:work",
  args: z.strictObject({ value: z.string().min(1).optional() }),
  positional: ["value"],
  access: (a) => {
    if (a["value"] === undefined) return "read";
    calls++;
    return calls === 1 ? "read" : "write";
  },
  modes: { standalone: true, managed: true },
  scopes: { owner: "full", session: "full" },
  narrow: (ctx) => {
    const refused: string[] = [];
    const attempt = (name: string, fn: () => void) => {
      try {
        fn();
      } catch (e) {
        refused.push(
          e instanceof Error && e.message.includes("read context")
            ? name
            : `${name}:other`,
        );
      }
    };
    attempt("hint", () => {
      check(ctx.core, "core ops unavailable");
      ctx.core.hint("claude:y", "m1");
    });
    attempt("send", () =>
      ctx.mail?.send({ to: "@b", body: "threaded-escalation" }),
    );
    return { canWrite: ctx.access.canWrite, refused };
  },
};
// Fix-B2 follow-up: a classifier whose actual-args path yields
// undefined (a missing return in a runtime extension callback;
// classifier objects reach the registry untyped at runtime, so
// this shape is inexpressible statically and is installed via
// Reflect.set as in identity.test). The single service-side
// validation must deny it fail-closed for BOTH a full-grant
// (session) caller and a read-form (view) caller, before the
// handler runs, with exactly one classification per dispatch.
// Catalogue reads with {} args keep the valid "read" guard path,
// mirroring the stateful def above, so they never consume the
// dispatch counter.
let badCalls = 0;
let badHandler = 0;
const badDef: CommandDef = {
  action: "probe.invalid",
  owner: "builtin:work",
  args: z.strictObject({ value: z.string().min(1).optional() }),
  positional: ["value"],
  access: "read",
  modes: { standalone: true, managed: true },
  scopes: {
    owner: "full",
    session: "full",
    view: "read-form",
    adapter: "read-form",
  },
  narrow: () => {
    badHandler++;
    return { reached: true };
  },
};
Reflect.set(badDef, "access", (a: Readonly<Record<string, string>>) => {
  if (a["value"] === undefined) return "read";
  badCalls++;
  return a["bogus"]; // absent at runtime: undefined, like a missing return
});
installRegistry([...defs, def, badDef]);

test("stateful access callback cannot escalate a read classify (narrowed builtin)", () => {
  const { dir, root, issue, init } = lab();
  issue("a", "pi:x");
  issue("b", "claude:y");
  const rootTok = val(init, "root");
  const run = (op: string) => {
    const prof = profile.parse(json(dir + "/a")),
      s = open(root, rootTok, false);
    try {
      return service(
        s,
        {
          root: prof.root,
          token: prof.token,
          cmd: { action: "probe.threaded", op, args: { value: "boom" } },
        },
        { scope: 5000, total: 50000 },
      );
    } finally {
      s.close();
    }
  };
  const sqlCounts = () => {
    const s = open(root, rootTok, false);
    try {
      const n = (sql: string) =>
        z.strictObject({ n: z.int() }).parse(s.db.prepare(sql).get()).n;
      return {
        hint: n("SELECT COUNT(*) AS n FROM hint"),
        pledge: n("SELECT COUNT(*) AS n FROM pledge"),
      };
    } finally {
      s.close();
    }
  };

  // First actual-args classification: read. Recomputation would
  // answer write — it must never happen.
  const neg = run("neg1");
  assert.equal(calls, 1, "access classified exactly once for dispatch");
  assert.notEqual(neg.code, 0, JSON.stringify(neg.data));
  assert.match(
    JSON.stringify(neg.data),
    /read context/,
    JSON.stringify(neg.data),
  );
  assert.deepEqual(sqlCounts(), { hint: 0, pledge: 0 });

  // Second actual-args classification: the callback now answers
  // write, so this is a genuine write dispatch and succeeds.
  const pos = run("pos1");
  assert.equal(calls, 2, "access classified exactly once per dispatch");
  assert.equal(pos.code, 0, JSON.stringify(pos.data));
  assert.equal(pos.data["canWrite"], true);
  assert.deepEqual(pos.data["refused"], []);
  assert.ok(sqlCounts().pledge >= 1, "write dispatch pledges as before");
});

test("classifier yielding undefined is denied fail-closed, handler unreached (full and read-form)", () => {
  const { dir, root, issue, init } = lab();
  issue("a", "pi:x");
  const rootTok = val(init, "root");
  const prof = profile.parse(json(dir + "/a"));
  const runInvalid = (token: string, op: string) => {
    const s = open(root, rootTok, false);
    try {
      return service(
        s,
        {
          root: prof.root,
          token,
          cmd: { action: "probe.invalid", op, args: { value: "boom" } },
        },
        { scope: 5000, total: 50000 },
      );
    } finally {
      s.close();
    }
  };

  // Full-grant (session) caller: invalid classification denies
  // before the handler, classified exactly once, never recomputed.
  const full = runInvalid(prof.token, "badfull");
  assert.equal(badCalls, 1, "classified exactly once (full)");
  assert.equal(badHandler, 0, "handler not reached (full)");
  assert.notEqual(full.code, 0, JSON.stringify(full.data));
  assert.match(
    JSON.stringify(full.data),
    /invalid access classification/,
    JSON.stringify(full.data),
  );

  // Read-form (view) caller: seed the binding grant.view would
  // write (grant.view itself is managed-only, so insert directly).
  // Pre-fix, !write treated undefined as read and reached the
  // handler; now the same single validation denies it.
  const viewTok = key();
  const seed = open(root, rootTok, false);
  try {
    seed.db
      .prepare("INSERT INTO binding VALUES(?,?,?)")
      .run(
        hash(viewTok),
        "probeview",
        JSON.stringify({
          project: "lab",
          principal: "probeview",
          kind: "view",
          session: "",
          inc: "",
          package: "",
          generation: "",
        }),
      );
  } finally {
    seed.close();
  }
  const view = runInvalid(viewTok, "badview");
  assert.equal(badCalls, 2, "classified exactly once (read-form)");
  assert.equal(badHandler, 0, "handler not reached (read-form)");
  assert.notEqual(view.code, 0, JSON.stringify(view.data));
  assert.match(
    JSON.stringify(view.data),
    /invalid access classification/,
    JSON.stringify(view.data),
  );
});
