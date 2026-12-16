import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  fsyncSync,
  existsSync,
  readdirSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  readSync,
  statfsSync,
} from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import {
  check,
  dirLock,
  file,
  fault,
  marker,
  hash,
  id,
  json,
  key,
  modeOk,
  save,
  uidOk,
  profile,
  samePath,
  type Marker,
  type Profile,
  mode,
} from "./common.ts";
const sql = `
CREATE TABLE identity(root TEXT PRIMARY KEY, mode TEXT NOT NULL, version INTEGER NOT NULL) STRICT;
CREATE TABLE project(name TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
CREATE TABLE binding(token TEXT PRIMARY KEY, principal TEXT NOT NULL UNIQUE, scope TEXT NOT NULL) STRICT;
CREATE TABLE receipt(principal TEXT, op TEXT, fingerprint TEXT NOT NULL, result TEXT, terminal INTEGER NOT NULL, PRIMARY KEY(principal,op)) STRICT;
CREATE TABLE pledge(project TEXT, item TEXT, recipient TEXT, PRIMARY KEY(project,item,recipient)) STRICT;
CREATE TABLE audit(seq INTEGER PRIMARY KEY, project TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL, ref TEXT NOT NULL) STRICT;
CREATE TABLE hint(seq INTEGER PRIMARY KEY, target TEXT NOT NULL, ref TEXT NOT NULL, sent INTEGER DEFAULT 0) STRICT;
PRAGMA user_version=2;`;
function sync(dir: string) {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function publish(m: Marker) {
  const f = m.path + "/marker";
  save(f + ".new", m);
  renameSync(f + ".new", f);
  sync(m.path);
}
function validate(p: string) {
  const st = lstatSync(p);
  check(
    st.isDirectory() &&
      uidOk(st.uid) &&
      modeOk(st.mode) &&
      realpathSync(p) === p &&
      p.length < 92 &&
      !/^\/tmp\/agent-bus(?:-\d+)?$/.test(p),
    "private dedicated path required",
  );
  // Ticket 34: identity-bind the validated root to an opened fd.
  // O_NOFOLLOW refuses a symlink final component swapped in after
  // the lstat, and fstat must be the very directory lstat saw
  // (same dev:inode, owner, private mode) -- a replacement root
  // swapped between check and use does not pass validation.
  const fd = openSync(
    p,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const fst = fstatSync(fd);
    check(
      fst.isDirectory() &&
        fst.dev === st.dev &&
        fst.ino === st.ino &&
        uidOk(fst.uid) &&
        modeOk(fst.mode),
      "private dedicated path required",
    );
  } finally {
    closeSync(fd);
  }
  // Filesystem whitelist is Linux-defined; other platforms skip it (PORTING.md).
  check(
    process.platform !== "linux" ||
      [0x794c7630, 0xef53, 0x1021994, 0x58465342].includes(statfsSync(p).type),
    "unsupported filesystem",
  );
}
export function inspect(p: string, repair = false) {
  validate(p);
  check(existsSync(p + "/marker"), "unmarked root");
  const m = marker.parse(json(p + "/marker"));
  check(
    m.path === p && (repair || m.phase === "READY"),
    "incomplete or relocated root",
  );
  return m;
}
export function credentials(
  p: string,
  f: string,
  entry: string,
  repair = false,
) {
  const m = inspect(p, repair),
    c = profile.parse(json(f));
  check(
    m.root === c.root &&
      m.peer === c.peer &&
      m.mode === c.mode &&
      // Ticket 34: the caller-spelled root must name the SAME
      // directory (dev:inode) as the profile-bound root; string
      // equality would refuse legitimate symlink spellings and
      // is not an identity check. A different inode -- the
      // caller env/flag pointing at other state -- fails closed.
      samePath(p, c.path) &&
      c.entry === entry &&
      c.runtime === process.execPath,
    "profile mismatch",
  );
  // The daemon (and every downstream user of this profile) works
  // on the canonical realpath from the authenticated profile,
  // never on the caller-supplied --root/env spelling.
  c.path = realpathSync(c.path);
  // F1/HIGH1 + 4.4 tier2-2: kind is authenticated, not declared.
  // An operator-token match is owner regardless of the declared
  // kind (mirroring service scope()); a declared owner without
  // that token is refused here. Otherwise the declared kind
  // stands, so MCP admission (bin/bus.ts -> mcp()) cannot trust
  // a session-declared profile carrying the operator token.
  if (hash(c.token) === m.operator) c.kind = "owner";
  else check(c.kind !== "owner", "unauthorized");
  return c;
}
function lock(p: string, wait: boolean) {
  validate(p);
  return dirLock(p, wait);
}
// SQLite removes -wal/-shm/-journal on last close; marker.new is a publish
// transient. A readdir entry for one may vanish before its stat: skip only
// that ENOENT, never a missing store or marker.
const transient = new Set(["store-wal", "store-shm", "store-journal", "marker.new"]);
export function files(p: string, scan: (p: string) => string[] = readdirSync) {
  for (const f of scan(p)) {
    check(
      /^(marker(\.new)?|store(\-wal|\-shm|\-journal)?|bus\.sock|hints|artifacts|context-packs)$/.test(
        f,
      ),
      "foreign state",
    );
    const path = p + "/" + f;
    if (f === "artifacts" || f === "context-packs") {
      // Pack stores (ticket 21 Q12): digest-named dirs/files
      // (or .tmp- publish transients), owner-only throughout.
      validate(path);
      const walk = (d: string, depth: number) => {
        for (const n of readdirSync(d)) {
          check(
            depth > 0 ||
              /^[0-9a-f]{64}$/.test(n) ||
              n.startsWith(".tmp-"),
            "foreign state",
          );
          const q = d + "/" + n,
            st = lstatSync(q);
          check(
            uidOk(st.uid) && modeOk(st.mode) && !st.isSymbolicLink(),
            "pack store mode",
          );
          if (st.isDirectory()) {
            check(depth < 1, "foreign state");
            walk(q, depth + 1);
          } else check(st.isFile(), "foreign state");
        }
      };
      walk(path, 0);
      continue;
    }
    if (f === "bus.sock") {
      check(lstatSync(path).isSocket() && uidOk(lstatSync(path).uid));
      continue;
    }
    if (f === "hints") {
      validate(path);
      continue;
    }
    try {
      check(
        modeOk(file(path, Number.MAX_SAFE_INTEGER).mode),
        "private data required",
      );
    } catch (e) {
      if (
        transient.has(f) &&
        e instanceof Error &&
        "code" in e &&
        e.code === "ENOENT"
      )
        continue;
      throw e;
    }
  }
}
function connect(m: Marker, create = false) {
  const p = m.path + "/store";
  files(m.path);
  if (!create) {
    const fd = openSync(p, "r");
    try {
      const b = Buffer.alloc(100);
      check(
        readSync(fd, b) === 100 && b.readUInt32BE(60) === 2,
        "incompatible database",
      );
    } finally {
      closeSync(fd);
    }
  }
  const db = new DatabaseSync(p, { timeout: 5000 });
  try {
    db.exec(
      "PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;",
    );
    if (create) {
      db.exec("BEGIN IMMEDIATE;" + sql);
      db.prepare("INSERT INTO identity VALUES(?,?,2)").run(m.root, m.mode);
      db.exec("COMMIT");
    }
    const row = z.strictObject({
      root: z.literal(m.root),
      mode: z.literal(m.mode),
      version: z.literal(2),
    });
    row.parse(db.prepare("SELECT * FROM identity").get());
    check(
      db.prepare("PRAGMA user_version").get()?.["user_version"] === 2,
      "schema mismatch",
    );
    if (create) db.exec("PRAGMA journal_mode=WAL");
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}
export function init(p: string, f: string, entry: string, requested: string) {
  const kind = mode.parse(requested);
  check(
    !existsSync(f) &&
      !f.startsWith(p + "/") &&
      realpathSync(dirname(f)) === dirname(f),
    "new external profile required",
  );
  if (!existsSync(p)) {
    check(
      realpathSync(dirname(p)) === dirname(p) &&
        !/^\/tmp\/agent-bus(?:-\d+)?$/.test(p),
    );
    mkdirSync(p, { mode: 0o700 });
    sync(dirname(p));
  }
  const release = lock(p, false);
  try {
    check(!readdirSync(p).length, "nonempty root");
    const pair = generateKeyPairSync("ed25519");
    const c: Profile = {
      mode: kind,
      token: key(),
      peer: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      privateKey: pair.privateKey
        .export({ type: "pkcs8", format: "pem" })
        .toString(),
      root: id(),
      path: p,
      wire: 1,
      entry,
      runtime: process.execPath,
      kind: "owner",
    };
    save(f, c);
    sync(dirname(f));
    const m: Marker = {
      phase: "INITIALIZING",
      schema: 2,
      mode: kind,
      root: c.root,
      path: p,
      operator: hash(c.token),
      peer: c.peer,
    };
    publish(m);
    fault("marked");
    connect(m, true).close();
    sync(p);
    fault("initialized");
    publish({ ...m, phase: "READY" });
    return { root: c.root, mode: kind };
  } finally {
    release();
  }
}
export function repair(c: Profile) {
  const p = c.path,
    release = lock(p, false);
  try {
    const m = inspect(p, true);
    check(m.root === c.root && hash(c.token) === m.operator);
    files(p);
    if (existsSync(p + "/marker.new")) {
      const n = marker.parse(json(p + "/marker.new"));
      check(
        n.root === m.root &&
          n.phase === "READY" &&
          n.operator === m.operator &&
          n.mode === m.mode &&
          n.path === p &&
          n.peer === m.peer,
      );
    }
    check(existsSync(p + "/store") || m.phase === "INITIALIZING");
    connect(m, !existsSync(p + "/store")).close();
    if (m.phase === "INITIALIZING") {
      if (existsSync(p + "/marker.new")) {
        renameSync(p + "/marker.new", p + "/marker");
        sync(p);
      } else publish({ ...m, phase: "READY" });
    }
    return { ready: true, root: c.root };
  } finally {
    release();
  }
}
export function open(p: string, root: string, managed: boolean) {
  const release = lock(p, !managed);
  try {
    const m = inspect(p);
    check(
      m.root === root && m.mode === (managed ? "managed" : "standalone"),
      "root mode mismatch",
    );
    const db = connect(m);
    return {
      m,
      db,
      // Filesystem bus root (task 5.9): p is the root dir
      // itself; m.root is only the root id label.
      rootDir: p,
      close() {
        db.close();
        release();
      },
    };
  } catch (e) {
    release();
    throw e;
  }
}
// Tier2#6: pack publications staged inside a write transaction
// (tmp dir written, final rename deferred). Keyed by the handler
// context object, transferred to the service context at dispatch,
// then finalized (rename) by service.ts only after COMMIT or
// discarded (rm) on rollback — a rejected create never leaves an
// orphan pack in the final content store.
export interface PendingPublish {
  readonly tmp: string;
  readonly dest: string;
}
const pendingPublishes = new WeakMap<object, PendingPublish[]>();
export function registerPendingPublish(
  key: object,
  entry: PendingPublish,
): void {
  const list = pendingPublishes.get(key);
  if (list) list.push(entry);
  else pendingPublishes.set(key, [entry]);
}
export function transferPendingPublishes(from: object, to: object): void {
  const list = pendingPublishes.get(from);
  if (!list?.length) return;
  pendingPublishes.delete(from);
  const cur = pendingPublishes.get(to);
  pendingPublishes.set(to, cur ? [...cur, ...list] : list);
}
export function takePendingPublishes(key: object): PendingPublish[] {
  const list = pendingPublishes.get(key) ?? [];
  pendingPublishes.delete(key);
  return list;
}
export type Store = ReturnType<typeof open>;
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  const nested = db.isTransaction;
  db.exec(nested ? "SAVEPOINT sub" : "BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec(nested ? "RELEASE sub" : "COMMIT");
    return r;
  } catch (e) {
    if (db.isTransaction)
      db.exec(nested ? "ROLLBACK TO sub; RELEASE sub" : "ROLLBACK");
    throw e;
  }
}
