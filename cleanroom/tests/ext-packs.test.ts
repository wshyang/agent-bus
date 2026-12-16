import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { DatabaseSync } from "node:sqlite";
import { readScoped } from "../src/common.ts";
import { ended, lab, ready, recordInvocation } from "./util.ts";

type Lab = ReturnType<typeof lab>;

// Task 5.9: file-backed context packs in builtin:context per
// ticket 21 (content-hash ids, 0400 copies, caps, temp-then-
// rename publish, fork resolution, stage-artifact store) plus a
// crafted supervisor pack loading under the staged rules. One
// sequential test: standalone phase, then managed phase.

const sha = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
const NOTE = "# note\n";
const DATA = "data";
const tool = resolve("bin/extensions.ts");

const packOut = z.looseObject({
  id: z.string(),
  files: z.array(z.string()),
  creators: z.array(z.string()),
});
const showOut = z.looseObject({
  id: z.string(),
  summary: z.string(),
  name: z.string().optional(),
  creators: z.array(z.string()),
  files: z.array(
    z.looseObject({ name: z.string(), size: z.number(), hash: z.string() }),
  ),
});
const forkOut = z.looseObject({
  pack: z.string().nullable(),
  via: z.string(),
  checkpoint: z.string().optional(),
});

// Canonical pack id (ticket 21 Q1) for the standard two files.
function packId(summary: string): string {
  const files = [
    { name: "data.txt", size: DATA.length, hash: sha(DATA) },
    { name: "note.md", size: NOTE.length, hash: sha(NOTE) },
  ].sort((x, y) => (x.name < y.name ? -1 : 1));
  return sha(
    JSON.stringify({
      kind: "context.pack",
      summary,
      files: files.map((f) => ({ hash: f.hash, name: f.name, size: f.size })),
    }),
  );
}

// A crafted supervisor pack: file collection + manifest with
// per-file digests. Returns {src, sha} for inspect/stage/run.
function craftPack(): { dir: string; sha: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "extpack-src-")));
  const body = "# fixture policy\n";
  const manifest = {
    name: "fixture-pack",
    version: "1.0.0",
    wire: 1,
    node: process.version,
    os: process.platform,
    argv: [] as const,
    kind: "pack",
    grants: ["inbox", "card"],
    files: { "fixture.md": sha(body) },
    maxFrame: 65536,
  };
  writeFileSync(join(dir, "fixture.md"), body);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  return { dir, sha: sha(JSON.stringify(manifest)) };
}

function supervisor(args: string[], code = 0) {
  const r = spawnSync(process.execPath, [tool, ...args], {
    encoding: "utf8",
    timeout: 8000,
  });
  assert.equal(r.status, code, r.stderr);
  return r;
}

// Supervisor pack-load: inspect -> stage (digest-pinned) -> run
// the card preset; a mode-tampered staged file is refused.
function packLoad(l: Lab) {
  const { dir, sha: want } = craftPack();
  const ins = z
    .object({ digest: z.string() })
    .parse(JSON.parse(supervisor(["inspect", dir]).stdout));
  assert.equal(ins.digest, want);
  const dest = realpathSync(mkdtempSync(join(tmpdir(), "extpack-stage-")));
  const staged = z
    .object({ path: z.string() })
    .parse(JSON.parse(supervisor(["stage", dir, dest, ins.digest]).stdout));
  assert.equal(staged.path, join(dest, ins.digest));
  const card = z
    .object({ sha: z.string(), policy: z.string() })
    .parse(
      JSON.parse(
        supervisor([
          "run",
          staged.path,
          ins.digest,
          l.root,
          join(l.dir, "a"),
          "card",
          "fixture",
        ]).stdout,
      ),
    );
  assert.match(card.policy, /fixture policy/);
  assert.equal(card.sha, sha("# fixture policy\n"));
  // Mode tamper only (content unchanged): the staged-mode rule
  // refuses before the digest check would even matter.
  chmodSync(join(staged.path, "fixture.md"), 0o644);
  supervisor(
    ["run", staged.path, ins.digest, l.root, join(l.dir, "a"), "card", "fixture"],
    2,
  );
}

test("context packs + supervisor pack-load, standalone then managed", async (t) => {
  // Operator-home allowlist root for pack sources (ticket 21 Q5);
  // spawned bus processes inherit the env.
  const home = realpathSync(mkdtempSync(join(tmpdir(), "extpack-home-")));
  chmodSync(home, 0o700);
  process.env["AGENT_BUS_TS_HOME"] = home;
  // ---- standalone ----
  const l = lab("standalone");
  l.issue("a", "pi:x");
  l.issue("b", "claude:y");

  // stage-artifact: content-addressed 0400 store copy, idempotent.
  const artSha = sha("hello pack");
  const st = l.call("a", "stage-artifact", "hello pack");
  assert.equal(st["artifact"], artSha);
  const artPath = join(l.root, "artifacts", artSha);
  assert.equal(readFileSync(artPath, "utf8"), "hello pack");
  assert.equal(lstatSync(artPath).mode & 0o077, 0);
  assert.equal(
    l.call("a", "stage-artifact", "hello pack")["id"],
    st["id"],
  );

  // Pack sources under the narrowed operator-home approved
  // root (MEDIUM5: <home>/pack-sources, not the whole home tree).
  const srcDir = join(home, "pack-sources");
  mkdirSync(srcDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(srcDir, "note.md"), NOTE);
  writeFileSync(join(srcDir, "data.txt"), DATA);
  const want = packId("Sum");
  const created = packOut.parse(
    l.call(
      "a",
      "context",
      "create",
      "--files",
      [
        join(srcDir, "note.md"),
        join(srcDir, "data.txt"),
      ].join(","),
      "--summary",
      "Sum",
      "--name",
      "mypack",
    ),
  );
  assert.equal(created.id, want);
  assert.deepEqual(created.files, ["data.txt", "note.md"]);
  assert.equal(created.creators.length, 1);

  // Published copy: 0700 dir, 0400 files, contents intact.
  const pdir = join(l.root, "context-packs", want);
  assert.equal(lstatSync(pdir).mode & 0o077, 0);
  assert.equal(lstatSync(join(pdir, "note.md")).mode & 0o077, 0);
  assert.equal(readFileSync(join(pdir, "data.txt"), "utf8"), DATA);

  // Dedupe: same content + summary from a second session ->
  // same id, creator appended (the optional name label is
  // outside the hash, so a's named create and b's unnamed one
  // still collide to the same id).
  const again = packOut.parse(
    l.call(
      "b",
      "context",
      "create",
      "--files",
      [
        join(srcDir, "note.md"),
        join(srcDir, "data.txt"),
      ].join(","),
      "--summary",
      "Sum",
    ),
  );
  assert.equal(again.id, want);
  assert.equal(again.creators.length, 2);

  // Show re-verifies and returns the manifest view.
  const shown = showOut.parse(
    l.call("b", "context", "show", want),
  );
  assert.equal(shown.summary, "Sum");
  assert.equal(shown.name, "mypack");
  assert.equal(shown.creators.length, 2);
  assert.deepEqual(
    shown.files.map((f) => f.name),
    ["data.txt", "note.md"],
  );

  // List honours --limit/--project (creator project label).
  const listed = z
    .object({ items: z.array(z.string()) })
    .parse(l.call("a", "context", "list", "--project", "lab", "--limit", "50"));
  assert.ok(listed.items.includes(want));
  const one = z
    .object({ items: z.array(z.string()) })
    .parse(l.call("a", "context", "list", "--limit", "1"));
  assert.equal(one.items.length, 1);

  // Fork resolution: pack id, @alias pointer, session pointer,
  // caller's last pack.
  assert.deepEqual(
    forkOut.parse(l.call("b", "context", "fork", want)),
    { pack: want, via: "pack" },
  );
  assert.deepEqual(
    forkOut.parse(l.call("b", "context", "fork", "@a")),
    { pack: want, via: "alias" },
  );
  assert.deepEqual(
    forkOut.parse(l.call("b", "context", "fork", "pi:x")),
    { pack: want, via: "session" },
  );
  assert.deepEqual(forkOut.parse(l.call("a", "context", "fork")), {
    pack: want,
    via: "last",
  });

  // Caps and source rules fail the whole create.
  const many = Array.from({ length: 17 }, () =>
    join(srcDir, "note.md"),
  ).join(",");
  assert.match(
    JSON.stringify(l.run("a", ["context", "create", "--files", many], 2)),
    /cap/,
  );
  writeFileSync(join(srcDir, "big.bin"), Buffer.alloc(1024 * 1024 + 1));
  assert.match(
    JSON.stringify(
      l.run(
        "a",
        ["context", "create", "--files", join(srcDir, "big.bin")],
        2,
      ),
    ),
    /cap/,
  );
  symlinkSync(
    join(srcDir, "note.md"),
    join(srcDir, "link.md"),
  );
  assert.match(
    JSON.stringify(
      l.run(
        "a",
        ["context", "create", "--files", join(srcDir, "link.md")],
        2,
      ),
    ),
    /symlink/,
  );
  const outside = join(l.dir, "outside.txt");
  writeFileSync(outside, "x");
  assert.match(
    JSON.stringify(l.run("a", ["context", "create", "--files", outside], 2)),
    /approved roots/,
  );
  // MEDIUM5 narrowing: a file directly under the extension-home
  // root (outside pack-sources/) is no longer an approved source.
  writeFileSync(join(home, "root-note.md"), NOTE);
  assert.match(
    JSON.stringify(
      l.run(
        "a",
        ["context", "create", "--files", join(home, "root-note.md")],
        2,
      ),
    ),
    /approved roots/,
  );

  // Slug bounds (5.9 residual pin): file names refuse >64
  // (legacy bound, refuse-style); pack label refuses >64.
  const name64 = "a".repeat(60) + ".txt";
  const name65 = "a".repeat(61) + ".txt";
  writeFileSync(join(srcDir, name64), "sixtyfour");
  writeFileSync(join(srcDir, name65), "sixtyfive");
  assert.ok(
    packOut.parse(
      l.call(
        "a",
        "context",
        "create",
        "--files",
        join(srcDir, name64),
        "--summary",
        "Len64",
      ),
    ).id.length > 0,
  );
  assert.match(
    JSON.stringify(
      l.run(
        "a",
        [
          "context",
          "create",
          "--files",
          join(srcDir, name65),
          "--summary",
          "Len65",
        ],
        2,
      ),
    ),
    /pack file name invalid/,
  );
  assert.match(
    JSON.stringify(
      l.run(
        "a",
        [
          "context",
          "create",
          "--files",
          join(srcDir, "note.md"),
          "--summary",
          "LongLabel",
          "--name",
          "n".repeat(65),
        ],
        2,
      ),
    ),
    /pack name invalid/,
  );

  // Age-gated sweep: stale .tmp-* removed, fresh kept.
  const packBase = join(l.root, "context-packs");
  const staleTmp = join(packBase, ".tmp-stale-test");
  const freshTmp = join(packBase, ".tmp-fresh-test");
  mkdirSync(staleTmp, { mode: 0o700 });
  mkdirSync(freshTmp, { mode: 0o700 });
  const past = new Date(Date.now() - 120000);
  utimesSync(staleTmp, past, past);
  packOut.parse(
    l.call(
      "a",
      "context",
      "create",
      "--files",
      join(srcDir, "note.md"),
      "--summary",
      "SweepGate",
    ),
  );
  assert.equal(existsSync(staleTmp), false);
  assert.equal(existsSync(freshTmp), true);
  rmSync(freshTmp, { recursive: true, force: true });

  // Concurrent identical creates: both exit 0 (one dedupe hit).
  const conc = [
    "context",
    "create",
    "--files",
    join(srcDir, "note.md"),
    "--summary",
    "Conc",
  ];
  const c1 = l.child("a", ...conc);
  const c2 = l.child("b", ...conc);
  const [e1, e2] = await Promise.all([ended(c1), ended(c2)]);
  assert.equal(e1, 0);
  assert.equal(e2, 0);

  // MEDIUM5 authz: store-backed sources need a caller-project
  // store row. A second project stages/creates its own pack;
  // the lab caller cannot reuse its artifact id, pack id, or
  // published pack file, by id or by absolute store path.
  l.issue("x", "pi:other", "dev", "otherproj");
  const xArt = String(l.call("x", "stage-artifact", "other-secret")["artifact"]);
  const xPack = packOut.parse(
    l.call("x", "context", "create", "--files", xArt, "--summary", "OtherSum"),
  );
  for (const src of [
    xArt,
    xPack.id,
    join(l.root, "artifacts", xArt),
    join(l.root, "context-packs", xPack.id, xArt),
  ]) {
    assert.match(
      JSON.stringify(l.run("a", ["context", "create", "--files", src], 2)),
      /unauthorized|project/,
    );
  }
  // Same-project artifact id and published pack file still pass.
  const aArt = String(l.call("a", "stage-artifact", "lab-body-med5")["artifact"]);
  const aPack2 = packOut.parse(
    l.call("a", "context", "create", "--files", aArt, "--summary", "Lab2"),
  );
  assert.ok(aPack2.id.length > 0);
  assert.ok(
    packOut.parse(
      l.call(
        "b",
        "context",
        "create",
        "--files",
        join(l.root, "context-packs", aPack2.id, aArt),
        "--summary",
        "Lab3",
      ),
    ).id.length > 0,
  );
  // Symlink escape: a symlinked dir inside pack-sources pointing
  // outside, and a symlinked pack-sources root itself, refuse.
  const evilDir = realpathSync(mkdtempSync(join(tmpdir(), "extpack-evil-")));
  writeFileSync(join(evilDir, "evil.txt"), "evil");
  symlinkSync(evilDir, join(srcDir, "linkdir"), "dir");
  assert.match(
    JSON.stringify(
      l.run(
        "a",
        ["context", "create", "--files", join(srcDir, "linkdir", "evil.txt")],
        2,
      ),
    ),
    /symlink|approved roots/,
  );
  const home2 = realpathSync(mkdtempSync(join(tmpdir(), "extpack-home2-")));
  symlinkSync(evilDir, join(home2, "pack-sources"), "dir");
  process.env["AGENT_BUS_TS_HOME"] = home2;
  try {
    assert.match(
      JSON.stringify(
        l.run(
          "a",
          [
            "context",
            "create",
            "--files",
            join(home2, "pack-sources", "evil.txt"),
          ],
          2,
        ),
      ),
      /symlink|approved roots/,
    );
  } finally {
    process.env["AGENT_BUS_TS_HOME"] = home;
  }

  packLoad(l);

  // Tampered pack copy fails show re-verification.
  chmodSync(join(pdir, "data.txt"), 0o600);
  writeFileSync(join(pdir, "data.txt"), "evil");
  // Tampered copied bytes also fail as a pack-path source: the
  // buffer readSource copies is checked against the matched
  // manifest entry's size/hash and rejected, not re-packed.
  assert.match(
    JSON.stringify(
      l.run(
        "b",
        [
          "context",
          "create",
          "--files",
          join(pdir, "data.txt"),
          "--summary",
          "Evil",
        ],
        2,
      ),
    ),
    /digest mismatch/,
  );
  const bad = l.run("b", ["context", "show", want], 2);
  assert.match(JSON.stringify(bad), /digest mismatch/);

  // ---- managed ----
  const m = lab("managed");
  const d = m.child("op", "daemon", "start");
  t.after(() => d.kill());
  await ready(d);
  m.issue("a", "pi:x");
  // Leader checkpoint seeds the fork fallback.
  const claim = m.call("a", "leader", "claim");
  const epoch = String(claim["epoch"] ?? "");
  assert.ok(epoch.length > 0);
  m.call("a", "leader", "checkpoint", "cp-one", "--epoch", epoch);
  m.issue("c", "agy:z");
  assert.deepEqual(forkOut.parse(m.call("c", "context", "fork")), {
    pack: null,
    via: "checkpoint",
    checkpoint: "cp-one",
  });

  writeFileSync(join(srcDir, "note.md"), NOTE);
  writeFileSync(join(srcDir, "data.txt"), DATA);
  const mcreated = packOut.parse(
    m.call(
      "a",
      "context",
      "create",
      "--files",
      [
        join(srcDir, "note.md"),
        join(srcDir, "data.txt"),
      ].join(","),
      "--summary",
      "Sum",
    ),
  );
  assert.equal(mcreated.id, want);
  assert.equal(
    readFileSync(join(m.root, "context-packs", want, "note.md"), "utf8"),
    NOTE,
  );
  assert.equal(
    forkOut.parse(m.call("c", "context", "fork", "@a")).pack,
    want,
  );
  packLoad(m);
});

// Ticket 35 scoped opens, deterministic race shape: pathname
// checks pass on the real file, then the final component is a
// symlink at open time (swapped after the checks). O_NOFOLLOW
// refuses before any byte is read. A hardlinked file (nlink 2)
// is refused by the fstat on the opened fd.
test("readScoped refuses symlink-at-open and hardlink (ticket 35)", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "scoped510-")));
  const target = join(dir, "real.txt");
  writeFileSync(target, "scoped");
  assert.equal(readScoped(target, 1024).bytes.toString(), "scoped");
  assert.throws(() => readScoped(target, 2), /cap/);
  symlinkSync(target, join(dir, "link.txt"));
  assert.throws(() => readScoped(join(dir, "link.txt"), 1024), /ELOOP/);
  linkSync(target, join(dir, "hard.txt"));
  assert.throws(() => readScoped(join(dir, "hard.txt"), 1024), /unsafe file/);
  // Same inode: the original name now also has nlink 2.
  assert.throws(() => readScoped(target, 1024), /unsafe file/);
});

// Identity binding (5.10 tier2): when the caller passes the
// dev/ino captured from its validated lstat, readScoped refuses
// a different file opened under the checked pathname (the swap
// between check and open shape) and returns nothing, while the
// validated file itself still reads.
test("readScoped binds opened identity to validated lstat", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "scoped510-id-")));
  const a = join(dir, "a.txt"),
    b = join(dir, "b.txt");
  writeFileSync(a, "validated");
  writeFileSync(b, "swapped-in");
  const stA = lstatSync(a);
  const want = { dev: stA.dev, ino: stA.ino };
  assert.equal(readScoped(a, 1024, want).bytes.toString(), "validated");
  assert.throws(() => readScoped(b, 1024, want), /identity/);
});

// Ticket 35 integration: an absent pack-sources dir grants no
// export root (home files refuse), creating the dir is the whole
// switch (positive control), and a hardlink inside it refuses.
test("pack-sources absent grants nothing; hardlink refused (35)", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "extpack510-home-")));
  chmodSync(home, 0o700);
  const prev = process.env["AGENT_BUS_TS_HOME"];
  process.env["AGENT_BUS_TS_HOME"] = home;
  try {
    const l = lab("standalone");
    l.issue("a", "pi:x510");
    writeFileSync(join(home, "home-note.md"), NOTE);
    mkdirSync(join(home, "elsewhere"), { mode: 0o700 });
    writeFileSync(join(home, "elsewhere", "note.md"), NOTE);
    for (const src of [
      join(home, "home-note.md"),
      join(home, "elsewhere", "note.md"),
    ])
      assert.match(
        JSON.stringify(l.run("a", ["context", "create", "--files", src], 2)),
        /approved roots/,
      );
    const srcDir = join(home, "pack-sources");
    mkdirSync(srcDir, { mode: 0o700 });
    writeFileSync(join(srcDir, "note.md"), NOTE);
    const ok = packOut.parse(
      l.call(
        "a",
        "context",
        "create",
        "--files",
        join(srcDir, "note.md"),
        "--summary",
        "510ok",
      ),
    );
    assert.ok(ok.id.length > 0);
    writeFileSync(join(srcDir, "real510.txt"), DATA);
    linkSync(join(srcDir, "real510.txt"), join(srcDir, "hard510.txt"));
    assert.match(
      JSON.stringify(
        l.run(
          "a",
          ["context", "create", "--files", join(srcDir, "hard510.txt")],
          2,
        ),
      ),
      /hardlink/,
    );
  } finally {
    if (prev === undefined) delete process.env["AGENT_BUS_TS_HOME"];
    else process.env["AGENT_BUS_TS_HOME"] = prev;
  }
});

// Slice-35 residuals: symlink components refuse in every spelling
// — symlink file inside the root, symlinked dir inside the root
// pointing at a real subdir, a symlinked alias outside the root
// spelled into it, and a symlinked home-base parent — while a
// direct legit file still creates and shows.
test("pack-sources symlink spellings refused (35 residuals)", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "extpack35-home-")));
  chmodSync(home, 0o700);
  const prev = process.env["AGENT_BUS_TS_HOME"];
  process.env["AGENT_BUS_TS_HOME"] = home;
  try {
    const l = lab("standalone");
    l.issue("a", "pi:x35");
    const srcDir = join(home, "pack-sources");
    mkdirSync(join(srcDir, "sub"), { recursive: true, mode: 0o700 });
    writeFileSync(join(srcDir, "real.txt"), NOTE);
    writeFileSync(join(srcDir, "sub", "deep.txt"), DATA);
    const refuse = (p: string) =>
      assert.match(
        JSON.stringify(l.run("a", ["context", "create", "--files", p], 2)),
        /symlink/,
      );
    symlinkSync(join(srcDir, "real.txt"), join(srcDir, "linkfile.txt"));
    refuse(join(srcDir, "linkfile.txt"));
    symlinkSync(join(srcDir, "sub"), join(srcDir, "linkdir"), "dir");
    refuse(join(srcDir, "linkdir", "deep.txt"));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "extpack35-out-")));
    symlinkSync(srcDir, join(outside, "alias"), "dir");
    refuse(join(outside, "alias", "real.txt"));
    symlinkSync(home, join(outside, "linkhome"), "dir");
    process.env["AGENT_BUS_TS_HOME"] = join(outside, "linkhome");
    refuse(join(outside, "linkhome", "pack-sources", "real.txt"));
    process.env["AGENT_BUS_TS_HOME"] = home;
    const ok = packOut.parse(
      l.call("a", "context", "create", "--files", join(srcDir, "sub", "deep.txt"), "--summary", "35ok"),
    );
    assert.deepEqual(showOut.parse(l.call("a", "context", "show", ok.id)).files, [
      { name: "deep.txt", size: DATA.length, hash: sha(DATA) },
    ]);
  } finally {
    if (prev === undefined) delete process.env["AGENT_BUS_TS_HOME"];
    else process.env["AGENT_BUS_TS_HOME"] = prev;
  }
});

// Tier2#6 (pack publication atomicity): the pack rename used to land
// in the final content store before the project-capacity check and
// SQLite commit, so a rejected create left a permanent orphan pack
// directory. Publication is now staged and renamed only after commit;
// a failed invoke discards the staged dir.
test("rejected pack create leaves no orphan in final store", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "extpack-atomic-")));
  chmodSync(home, 0o700);
  const prev = process.env["AGENT_BUS_TS_HOME"];
  process.env["AGENT_BUS_TS_HOME"] = home;
  try {
    const srcDir = join(home, "pack-sources");
    mkdirSync(srcDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(srcDir, "note.md"), NOTE);
    const oneFile = (summary: string) =>
      sha(
        JSON.stringify({
          kind: "context.pack",
          summary,
          files: [{ hash: sha(NOTE), name: "note.md", size: NOTE.length }],
        }),
      );

    // (a) Project-capacity rejection (post-handler commit seam).
    const l = lab("standalone");
    l.issue("a", "pi:x");
    packOut.parse(
      l.call("a", "context", "create", "--files", join(srcDir, "note.md"), "--summary", "Base"),
    );
    const db = new DatabaseSync(join(l.root, "store"));
    const row = db.prepare("SELECT body FROM project WHERE name='lab'").get();
    assert.ok(row);
    const state = JSON.parse(String(row["body"]));
    const capRef = oneFile("PadCap");
    // Pad the artifacts section to just under the 8MiB project cap so
    // the pack manifest row pushes the committed body over it.
    const room = 8388608 - 400 - String(row["body"]).length;
    state["artifacts"].push({
      id: sha("pad"),
      kind: "stage-artifact",
      body: "x".repeat(room),
      author: "a",
    });
    db.prepare("UPDATE project SET body=? WHERE name='lab'").run(
      JSON.stringify(state),
    );
    db.close();
    const rejected = l.run(
      "a",
      ["context", "create", "--files", join(srcDir, "note.md"), "--summary", "PadCap"],
      1,
    );
    assert.equal(rejected["error"], "project capacity");
    assert.equal(existsSync(join(baseOf(l.root), capRef)), false);
    assert.deepEqual(
      readdirSync(baseOf(l.root)).filter((n) => n.startsWith(".tmp-")),
      [],
    );

    // (b) Reserve-capacity rejection (post-stage commit failure).
    const l2 = lab("standalone");
    l2.issue("a", "pi:x");
    const db2 = new DatabaseSync(join(l2.root, "store"));
    db2.exec(
      "WITH RECURSIVE cnt(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM cnt WHERE n < 50001) INSERT INTO receipt SELECT 'seed'||n, 'op'||n, 'fp', NULL, 1 FROM cnt",
    );
    db2.close();
    const reserveRef = oneFile("ReserveCap");
    const rejected2 = l2.run(
      "a",
      ["context", "create", "--files", join(srcDir, "note.md"), "--summary", "ReserveCap"],
      1,
    );
    assert.equal(rejected2["error"], "reserve capacity");
    assert.equal(existsSync(join(baseOf(l2.root), reserveRef)), false);
    assert.deepEqual(
      readdirSync(baseOf(l2.root)).filter((n) => n.startsWith(".tmp-")),
      [],
    );

    // (c) Shared pack referenced by two projects survives the
    // stale-orphan reclaim; a planted unreferenced stale dir goes.
    const l3 = lab("standalone");
    l3.issue("a", "pi:x");
    l3.issue("c", "pi:z", "dev", "other");
    const shared = packOut.parse(
      l3.call("a", "context", "create", "--files", join(srcDir, "note.md"), "--summary", "Shared"),
    );
    const shared2 = packOut.parse(
      l3.call("c", "context", "create", "--files", join(srcDir, "note.md"), "--summary", "Shared"),
    );
    assert.equal(shared2.id, shared.id);
    const packBase = baseOf(l3.root);
    const orphan = join(packBase, sha("orphan-no-row"));
    mkdirSync(join(orphan), { mode: 0o700 });
    writeFileSync(join(orphan, "note.md"), NOTE, { mode: 0o400 });
    const past = new Date(Date.now() - 120000);
    utimesSync(orphan, past, past);
    utimesSync(join(packBase, shared.id), past, past);
    packOut.parse(
      l3.call("a", "context", "create", "--files", join(srcDir, "note.md"), "--summary", "Trigger"),
    );
    assert.equal(existsSync(orphan), false, "unreferenced stale pack reclaimed");
    assert.equal(existsSync(join(packBase, shared.id)), true, "shared pack survives");
    assert.deepEqual(
      showOut.parse(l3.call("c", "context", "show", shared.id)).files,
      [{ name: "note.md", size: NOTE.length, hash: sha(NOTE) }],
    );
  } finally {
    if (prev === undefined) delete process.env["AGENT_BUS_TS_HOME"];
    else process.env["AGENT_BUS_TS_HOME"] = prev;
  }
});

function baseOf(root: string): string {
  return join(root, "context-packs");
}

// sol-HIGH1: final pack rename/verify must complete before the
// receipt + project row commit. A synthetic rename failure rolls
// back with no receipt and no final dir; a subsequent retry with the
// same op succeeds, and replay uses the verified final pack. A
// crash after rename but before commit leaves only a stale orphan
// that a retry verifies and reuses.
test("pack finalize failure rolls back receipt and retries (HIGH1)", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "extpack-high1-")));
  chmodSync(home, 0o700);
  const prev = process.env["AGENT_BUS_TS_HOME"];
  process.env["AGENT_BUS_TS_HOME"] = home;
  try {
    const srcDir = join(home, "pack-sources");
    mkdirSync(srcDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(srcDir, "note.md"), NOTE);
    const summary = "High1Retry",
      ref = sha(
        JSON.stringify({
          kind: "context.pack",
          summary,
          files: [
            { hash: sha(NOTE), name: "note.md", size: NOTE.length },
          ],
        }),
      );
    const l = lab("standalone");
    l.issue("a", "pi:x");
    const db = new DatabaseSync(join(l.root, "store"));
    const receipts = () =>
      z
        .object({ n: z.int() })
        .parse(db.prepare("SELECT count(*) AS n FROM receipt").get()).n;
    const before = receipts();
    const args = [
      "context",
      "create",
      "--files",
      join(srcDir, "note.md"),
      "--summary",
      summary,
      "--op",
      "high1-retry",
    ];
    const failed = spawnSync(process.execPath, l.args("a", ...args), {
      encoding: "utf8",
      env: { ...process.env, AIR_TEST_PACK_RENAME_FAULT: "1" },
    });
    if (failed.stderr.includes("unsupported operation or disabled profile"))
      recordInvocation(args, true);
    assert.notEqual(failed.status, 0);
    assert.equal(failed.stdout, "");
    assert.equal(
      z
        .object({ error: z.string() })
        .parse(JSON.parse(failed.stderr)).error,
      "local service unavailable",
    );
    assert.equal(existsSync(join(baseOf(l.root), ref)), false);
    assert.equal(receipts(), before, "failed finalize stored no receipt");
    assert.deepEqual(
      readdirSync(baseOf(l.root)).filter((n) => n.startsWith(".tmp-")),
      [],
    );

    const retried = packOut.parse(l.call("a", ...args));
    assert.equal(retried.id, ref);
    assert.equal(existsSync(join(baseOf(l.root), ref)), true);
    assert.equal(receipts(), before + 1);
    assert.deepEqual(
      showOut.parse(l.call("a", "context", "show", ref)).files,
      [{ name: "note.md", size: NOTE.length, hash: sha(NOTE) }],
    );
    assert.equal(packOut.parse(l.call("a", ...args)).id, ref);
    assert.equal(receipts(), before + 1, "replay reuses committed receipt");
    db.close();

    // A corrupt pre-existing content-addressed dir is rejected, not
    // silently accepted as a dedupe hit; removing it lets retry work.
    const corruptSummary = "High1Corrupt",
      corruptRef = sha(
        JSON.stringify({
          kind: "context.pack",
          summary: corruptSummary,
          files: [
            { hash: sha(NOTE), name: "note.md", size: NOTE.length },
          ],
        }),
      );
    mkdirSync(join(baseOf(l.root), corruptRef), { mode: 0o700 });
    writeFileSync(join(baseOf(l.root), corruptRef, "note.md"), "wrong", {
      mode: 0o400,
    });
    const bad = spawnSync(
      process.execPath,
      l.args(
        "a",
        "context",
        "create",
        "--files",
        join(srcDir, "note.md"),
        "--summary",
        corruptSummary,
        "--op",
        "high1-corrupt",
      ),
      { encoding: "utf8" },
    );
    assert.notEqual(bad.status, 0);
    rmSync(join(baseOf(l.root), corruptRef), { recursive: true, force: true });
    const fixed = packOut.parse(
      l.call(
        "a",
        "context",
        "create",
        "--files",
        join(srcDir, "note.md"),
        "--summary",
        corruptSummary,
        "--op",
        "high1-corrupt",
      ),
    );
    assert.equal(fixed.id, corruptRef);
  } finally {
    if (prev === undefined) delete process.env["AGENT_BUS_TS_HOME"];
    else process.env["AGENT_BUS_TS_HOME"] = prev;
  }
});

test("pack crash after rename before commit leaves a reuseable orphan (HIGH1)", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "extpack-crash-")));
  chmodSync(home, 0o700);
  const prev = process.env["AGENT_BUS_TS_HOME"];
  process.env["AGENT_BUS_TS_HOME"] = home;
  try {
    const srcDir = join(home, "pack-sources");
    mkdirSync(srcDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(srcDir, "note.md"), NOTE);
    const summary = "High1Crash",
      ref = sha(
        JSON.stringify({
          kind: "context.pack",
          summary,
          files: [
            { hash: sha(NOTE), name: "note.md", size: NOTE.length },
          ],
        }),
      );
    const l = lab("standalone");
    l.issue("a", "pi:x");
    const args = [
      "context",
      "create",
      "--files",
      join(srcDir, "note.md"),
      "--summary",
      summary,
      "--op",
      "high1-crash",
    ];
    const crashed = spawnSync(process.execPath, l.args("a", ...args), {
      encoding: "utf8",
      env: { ...process.env, AIR_TEST_FAULT: "pack-renamed" },
    });
    if ((crashed.stderr ?? "").includes("unsupported operation or disabled profile"))
      recordInvocation(args, true);
    assert.equal(crashed.signal, "SIGKILL");
    assert.equal(existsSync(join(baseOf(l.root), ref)), true);
    assert.deepEqual(
      readdirSync(baseOf(l.root)).filter((n) => n.startsWith(".tmp-")),
      [],
    );
    const retried = packOut.parse(l.call("a", ...args));
    assert.equal(retried.id, ref);
    assert.deepEqual(
      showOut.parse(l.call("a", "context", "show", ref)).files,
      [{ name: "note.md", size: NOTE.length, hash: sha(NOTE) }],
    );
  } finally {
    if (prev === undefined) delete process.env["AGENT_BUS_TS_HOME"];
    else process.env["AGENT_BUS_TS_HOME"] = prev;
  }
});
