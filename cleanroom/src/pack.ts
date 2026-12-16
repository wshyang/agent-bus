import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { check, fault, file, hash, modeOk, readScoped, uidOk } from "./common.ts";
import { decode } from "./domain.ts";
import type { Store } from "./storage.ts";

export const PACK_MAX_FILES = 16;
export const PACK_MAX_FILE_BYTES = 1024 * 1024;
export const PACK_MAX_BYTES = 8 * 1024 * 1024;

export interface PackFileEntry {
  readonly name: string;
  readonly size: number;
  readonly hash: string;
}

interface PendingPublish {
  readonly tmp: string;
  readonly dest: string;
  readonly idRef: string;
  readonly files: readonly PackFileEntry[];
}

const pendingPublishes = new WeakMap<object, PendingPublish[]>();

function syncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function syncDirOf(dest: string): void {
  try {
    syncDir(dirname(dest));
  } catch {
    // Best effort, same as the pack staging sync.
  }
}

function packBase(root: string): string {
  check(root, "pack store unavailable");
  const base = join(root, "context-packs");
  if (!existsSync(base)) mkdirSync(base, { recursive: true, mode: 0o700 });
  const st = lstatSync(base);
  check(
    st.isDirectory() && uidOk(st.uid) && modeOk(st.mode),
    "unsafe store dir",
  );
  return base;
}

// Stage immutable pack bytes in a private temp dir. Finalization
// (rename into the readable store + verification) runs inside the
// writer transaction immediately before COMMIT.
export function stagePack(
  ctx: { newId(): string },
  root: string,
  idRef: string,
  sources: readonly { readonly name: string; readonly bytes: Buffer }[],
  files: readonly PackFileEntry[],
): void {
  const base = packBase(root),
    dest = join(base, idRef);
  // Age-gated sweep: only stale temps are removed, so a concurrent
  // publisher's live .tmp- dir is never deleted.
  for (const n of readdirSync(base)) {
    if (!n.startsWith(".tmp-")) continue;
    try {
      const p = join(base, n);
      if (Date.now() - lstatSync(p).mtimeMs < 60000) continue;
      rmSync(p, { recursive: true, force: true });
    } catch {
      // A later sweep retries; never block a create on cleanup.
    }
  }
  const tmp = join(base, ".tmp-" + ctx.newId());
  mkdirSync(tmp, { mode: 0o700 });
  try {
    for (const f of sources)
      writeFileSync(join(tmp, f.name), f.bytes, { mode: 0o400, flag: "wx" });
    syncDir(tmp);
    const list = pendingPublishes.get(ctx);
    const entry = { tmp, dest, idRef, files };
    if (list) list.push(entry);
    else pendingPublishes.set(ctx, [entry]);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

export function verifyPackDir(
  root: string,
  idRef: string,
  files: readonly PackFileEntry[],
): void {
  check(root, "pack store unavailable");
  const dir = join(root, "context-packs", idRef),
    st = lstatSync(dir);
  check(
    st.isDirectory() && uidOk(st.uid) && modeOk(st.mode),
    "unsafe pack dir",
  );
  const want = files.map((f) => f.name).sort();
  check(
    JSON.stringify(readdirSync(dir).sort()) === JSON.stringify(want),
    "pack contents mismatch",
  );
  for (const f of files) {
    const p = join(dir, f.name),
      fst = file(p, PACK_MAX_FILE_BYTES);
    check(
      modeOk(fst.mode) &&
        fst.size === f.size &&
        hash(readScoped(p, PACK_MAX_FILE_BYTES).bytes) === f.hash,
      "pack file digest mismatch",
    );
  }
}

export function transferPendingPublishes(from: object, to: object): void {
  const list = pendingPublishes.get(from);
  if (!list?.length) return;
  pendingPublishes.delete(from);
  const cur = pendingPublishes.get(to);
  pendingPublishes.set(to, cur ? [...cur, ...list] : list);
}

// Finalize staged packs inside the writer transaction (before COMMIT):
// rename each immutable directory into place and verify the readable
// bytes against the manifest. Existing dedupe dirs are verified too.
// Any failure throws so the service rolls back the receipt/project row;
// temps are removed here.
export function finalizePendingPublishes(
  key: object,
  root: string,
): number {
  const list = pendingPublishes.get(key) ?? [];
  pendingPublishes.delete(key);
  let done = 0;
  try {
    for (; done < list.length; done++) {
      const p = list[done];
      if (!p) continue;
      let renamed = false;
      try {
        if (existsSync(p.dest)) {
          verifyPackDir(root, p.idRef, p.files);
          rmSync(p.tmp, { recursive: true, force: true });
        } else {
          if (process.env["AIR_TEST_PACK_RENAME_FAULT"] === "1")
            throw new Error("injected pack rename failure");
          renameSync(p.tmp, p.dest);
          renamed = true;
          syncDirOf(p.dest);
          verifyPackDir(root, p.idRef, p.files);
          fault("pack-renamed");
        }
      } catch (e) {
        if (renamed) rmSync(p.dest, { recursive: true, force: true });
        rmSync(p.tmp, { recursive: true, force: true });
        throw e;
      }
    }
    return list.length;
  } catch (e) {
    for (let i = done + 1; i < list.length; i++) {
      const p = list[i];
      if (!p) continue;
      try {
        rmSync(p.tmp, { recursive: true, force: true });
      } catch {
        /* a later sweep retries */
      }
    }
    throw e;
  }
}

export function discardPendingPublishes(key: object): void {
  const list = pendingPublishes.get(key) ?? [];
  pendingPublishes.delete(key);
  for (const p of list)
    try {
      rmSync(p.tmp, { recursive: true, force: true });
    } catch {
      /* a later sweep retries */
    }
}

// Age-gated reclamation of unreferenced final-store dirs (crashed
// pre-commit pack rename or legacy orphans). Called under the writer
// transaction so it is serialized against publishers; fresh dirs are
// never candidates due to the age gate.
export function reclaimStalePacks(store: Store): void {
  try {
    const base = join(store.rootDir, "context-packs");
    const stale = readdirSync(base).filter(
      (n) =>
        /^[0-9a-f]{64}$/.test(n) &&
        Date.now() - lstatSync(join(base, n)).mtimeMs >= 60000,
    );
    if (!stale.length) return;
    const referenced = new Set<string>();
    for (const row of z
      .strictObject({ body: z.string() })
      .array()
      .parse(store.db.prepare("SELECT body FROM project").all()))
      for (const r of decode(row.body).artifacts) {
        referenced.add(r.id);
        if (r.kind === "context.pointer") referenced.add(r.body);
      }
    for (const n of stale)
      if (!referenced.has(n))
        rmSync(join(base, n), { recursive: true, force: true });
  } catch {
    /* cleanup retries on a later publish */
  }
}
