import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import {
  bounded,
  check,
  fail,
  file,
  hash,
  modeOk,
  num,
  readScoped,
  uidOk,
  type Data,
} from "../common.ts";
import type { CommandContext } from "../ext/api.ts";

type Ctx = CommandContext;
import {
  artifactRows,
  peerRows,
  stateScalars,
  type ArtifactRow,
  type NarrowHandler,
} from "../ext/context.ts";

// Ticket 21 file-backed context packs (task 5.9), narrowed onto
// ext/context: pack manifests and summaries live in the artifacts
// store (kind "context.pack", body = manifest JSON); pack files
// live at <root>/context-packs/<id>/ (0700 dir, 0400 files),
// published temp-then-rename before the store insert. Legacy
// body rows keep hash(kind+"\n"+body) ids. No session gate, as
// legacy.
export const PACK_MAX_FILES = 16;
export const PACK_MAX_FILE_BYTES = 1024 * 1024;
export const PACK_MAX_BYTES = 8 * 1024 * 1024;

const packFile = z.strictObject({
  name: z.string(),
  size: z.number(),
  hash: z.string(),
});
const packManifest = z.looseObject({
  summary: z.string(),
  name: z.string().optional(),
  project: z.string().optional(),
  creators: z.array(z.string()),
  files: z.array(packFile),
});
type PackManifest = z.infer<typeof packManifest>;

const creatorOf = (ctx: Ctx) => ctx.caller.session || "operator";
const isPointer = (r: ArtifactRow) => r.kind === "context.pointer";

function setRows(ctx: Ctx, rows: ArtifactRow[]): void {
  const core = ctx.core;
  check(core, "core ops unavailable");
  core.section("artifacts").set(rows);
}

// Each creating session (including dedupe hits) gets its own
// last-pack pointer row (ticket 21 Q6).
function setPointer(ctx: Ctx, rows: ArtifactRow[], idRef: string) {
  const me = creatorOf(ctx);
  setRows(ctx, [
    ...rows.filter((r) => !(isPointer(r) && r.author === me)),
    {
      id: hash("context.pointer\n" + me + "\n" + idRef),
      kind: "context.pointer",
      body: idRef,
      author: me,
    },
  ]);
}

function syncDir(p: string): void {
  try {
    const fd = openSync(
      p,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Best effort: some filesystems refuse directory fsync.
  }
}

function requireRoot(ctx: Ctx): string {
  check(ctx.root, "pack store unavailable");
  return ctx.root;
}

function storeDir(root: string, sub: string): string {
  const dir = join(root, sub);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  check(st.isDirectory() && uidOk(st.uid) && modeOk(st.mode), "unsafe store dir");
  return dir;
}

// stage-artifact content store (ticket 21 Q10): artifacts/<sha256>
// 0400, idempotent. Returns the artifact id (sha256 of the body).
function publishArtifact(ctx: Ctx, body: string): string {
  const sha = hash(body);
  const dir = storeDir(requireRoot(ctx), "artifacts"),
    dest = join(dir, sha);
  if (existsSync(dest)) {
    check(
      hash(readScoped(dest, PACK_MAX_FILE_BYTES).bytes) === sha,
      "artifact content mismatch",
    );
    return sha;
  }
  const tmp = join(dir, ".tmp-" + ctx.newId());
  writeFileSync(tmp, body, { mode: 0o400, flag: "wx" });
  syncDir(dir);
  renameSync(tmp, dest);
  syncDir(dir);
  return sha;
}

interface SourceFile {
  name: string;
  bytes: Buffer;
}

// MEDIUM5 authz: a store row in the caller's own project state
// is the authorization (artifactRows decodes only the caller's
// project snapshot). A context.pack manifest project label,
// when present, must also agree (messaging forkAttach rule);
// legacy rows without a label rely on state presence.
function manifestProjectOk(ctx: Ctx, row: ArtifactRow): boolean {
  if (row.kind !== "context.pack") return true;
  try {
    const p = parseManifest(row).project;
    return !p || p === ctx.caller.project;
  } catch {
    return false;
  }
}

function authorizedArtifactId(ctx: Ctx, aid: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(aid)) return false;
  return artifactRows(ctx)
    .filter((r) => !isPointer(r))
    .some((r) => {
      if (r.id === aid) return manifestProjectOk(ctx, r);
      if (
        (r.kind === "stage-artifact" || r.kind === "context.create") &&
        hash(r.body) === aid
      )
        return true;
      if (r.kind === "context.pack" && manifestProjectOk(ctx, r)) {
        try {
          return parseManifest(r).files.some((f) => f.hash === aid);
        } catch {
          return false;
        }
      }
      return false;
    });
}

type PackRootKind = "artifacts" | "packs" | "export";
interface PackRoot {
  lex: string;
  real: string;
  kind: PackRootKind;
  rootSymlink: boolean;
}

function packRoots(root: string): PackRoot[] {
  const homeBase =
    process.env["AGENT_BUS_TS_HOME"] ?? join(homedir(), ".agent-bus-ts");
  const defs: [string, PackRootKind][] = [
    [join(root, "artifacts"), "artifacts"],
    [join(root, "context-packs"), "packs"],
    // MEDIUM5 + ticket 35: narrowed from whole-home equivalence
    // to the dedicated pack-sources subdir; settings/state under
    // the home root are not pack sources. Dir-only convention:
    // no settings.json key names pack roots, and an absent dir
    // simply contributes no export root (realpath fails below).
    [join(homeBase, "pack-sources"), "export"],
  ];
  const out: PackRoot[] = [];
  for (const [lex, kind] of defs) {
    let real: string;
    try {
      real = realpathSync(lex);
    } catch {
      continue;
    }
    let rootSymlink = false;
    try {
      // Any symlink component in the root path itself (final
      // component or an ancestor, e.g. a symlinked home base)
      // makes the root unapproved: realpath must be the lexical
      // path, the same canonical-root rule storage enforces.
      rootSymlink =
        lstatSync(lex).isSymbolicLink() || real !== resolve(lex);
    } catch {
      continue;
    }
    out.push({ lex: resolve(lex), real, kind, rootSymlink });
  }
  return out;
}

// Reject any symlink component at or below the lexical root.
// The spelled path must be lexically under the root: a realpath
// under the root reached through a symlink spelled elsewhere
// (outside alias dir, macOS /tmp firmlink spelling) is refused
// here, not silently skipped.
function checkNoSymlinkComponents(lexRoot: string, lexPath: string): void {
  const rel = relative(lexRoot, lexPath);
  check(
    !!rel && rel !== ".." && !rel.startsWith(".." + sep),
    "pack source symlink refused",
  );
  let cur = lexRoot;
  check(!lstatSync(cur).isSymbolicLink(), "pack source symlink refused");
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    check(!lstatSync(cur).isSymbolicLink(), "pack source symlink refused");
  }
}

function authorizePackPath(
  ctx: Ctx,
  ent: PackRoot,
  real: string,
): PackManifest["files"][number] {
  const parts = relative(ent.real, real).split(sep);
  check(parts.length === 2, "unauthorized pack source for caller project");
  const packId = parts[0] ?? "",
    fileName = parts[1] ?? "";
  check(
    /^[0-9a-f]{64}$/.test(packId),
    "unauthorized pack source for caller project",
  );
  const row = artifactRows(ctx).find(
    (r) => !isPointer(r) && r.id === packId && r.kind === "context.pack",
  );
  check(row, "unauthorized pack source for caller project");
  check(
    manifestProjectOk(ctx, row),
    "unauthorized pack source for caller project",
  );
  const m = parseManifest(row);
  const matched = m.files.find((f) => f.name === fileName);
  check(matched, "unauthorized pack source for caller project");
  // No verifyPack call here: the caller checks the matched entry
  // against the buffer it actually copies (readSource), instead
  // of a separate pathname re-read. Show-time still verifyPacks.
  return matched;
}

// Approved pack sources (ticket 21 Q5, MEDIUM5): store-backed
// ids/paths resolve only via a caller-project store row;
// path sources are otherwise only under the operator
// pack-sources export root. Post-realpath containment is
// required, and a symlinked root/intermediate component is
// refused (a realpathed symlink root is not an approved root).
// Each source is read once (the snapshot).
function readSource(ctx: Ctx, src: string): SourceFile {
  const root = ctx.root;
  check(root, "pack store unavailable");
  const isId = /^[0-9a-f]{64}$/.test(src);
  if (isId)
    check(authorizedArtifactId(ctx, src), "unauthorized pack source for caller project");
  const path = isId ? join(root, "artifacts", src) : src;
  check(path.startsWith("/"), "pack source must be absolute or an artifact id");
  const st = lstatSync(path);
  check(!st.isSymbolicLink() && st.isFile(), "pack source symlink refused");
  check(st.nlink === 1, "pack source hardlink refused");
  const real = realpathSync(path);
  const ent = packRoots(root).find(
    (r) => real === r.real || real.startsWith(r.real + "/"),
  );
  check(ent, "pack source outside approved roots");
  check(!ent.rootSymlink, "pack source symlink refused");
  checkNoSymlinkComponents(ent.lex, resolve(path));
  let packEntry: PackManifest["files"][number] | undefined;
  if (ent.kind === "artifacts") {
    const rel = relative(ent.real, real);
    check(
      /^[0-9a-f]{64}$/.test(rel),
      "unauthorized pack source for caller project",
    );
    check(
      authorizedArtifactId(ctx, rel),
      "unauthorized pack source for caller project",
    );
  } else if (ent.kind === "packs") {
    packEntry = authorizePackPath(ctx, ent, real);
  }
  const name = basename(real);
  check(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name),
    "pack file name invalid",
  );
  // Scoped open on the realpathed path (ticket 35): O_NOFOLLOW
  // plus fstat regular-file/nlink-1/size-cap on the opened fd.
  // The buffer copied below is the buffer checked here. The
  // opened fd is also bound to the identity captured by the
  // validated lstat above (st), so a file swapped in between
  // that check and the open is refused, not published.
  const { bytes } = readScoped(real, PACK_MAX_FILE_BYTES, {
    dev: st.dev,
    ino: st.ino,
  });
  if (ent.kind === "artifacts")
    check(hash(bytes) === name, "artifact content mismatch");
  // Pack path (MEDIUM5 residual): check the ACTUAL copied buffer
  // against the matched manifest entry, so bytes copied into a
  // new pack are bound to this entry's size/hash rather than a
  // separate pathname re-read. This does not claim race-proofing
  // beyond the same-UID trusted store model.
  if (packEntry)
    check(
      bytes.length === packEntry.size && hash(bytes) === packEntry.hash,
      "pack file digest mismatch",
    );
  return { name, bytes };
}

// Temp-then-rename publish (ticket 21 Q11): stale temp dirs are
// swept before create; the destination is content-addressed, so
// an existing dir is a dedupe hit and is kept as is.
function publishPack(
  ctx: Ctx,
  idRef: string,
  files: SourceFile[],
): void {
  const base = storeDir(requireRoot(ctx), "context-packs"),
    dest = join(base, idRef);
  // Age-gated sweep (5.9 residual): only stale temps are removed,
  // so a concurrent publisher's live .tmp- dir is never deleted.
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
  if (existsSync(dest)) return;
  const tmp = join(base, ".tmp-" + ctx.newId());
  mkdirSync(tmp, { mode: 0o700 });
  try {
    for (const f of files)
      writeFileSync(join(tmp, f.name), f.bytes, { mode: 0o400, flag: "wx" });
    syncDir(tmp);
    try {
      renameSync(tmp, dest);
    } catch (e) {
      const code: unknown =
        e instanceof Error ? Reflect.get(e, "code") : undefined;
      if (code !== "ENOTEMPTY" && code !== "EEXIST") throw e;
      // Concurrent publisher won the rename: accept the dest only
      // when digest-equal under the show-time verifyPack rules.
      verifyPack(ctx, idRef, {
        summary: "",
        creators: [],
        files: files.map((f) => ({
          name: f.name,
          size: f.bytes.length,
          hash: hash(f.bytes),
        })),
      });
      rmSync(tmp, { recursive: true, force: true });
      syncDir(base);
      return;
    }
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  syncDir(base);
}

// Show-time re-verification (ticket 21 Q2): exact contents, modes,
// sizes and hashes against the stored manifest.
function verifyPack(ctx: Ctx, idRef: string, m: PackManifest): void {
  check(ctx.root, "pack store unavailable");
  const dir = join(ctx.root, "context-packs", idRef),
    st = lstatSync(dir);
  check(
    st.isDirectory() && uidOk(st.uid) && modeOk(st.mode),
    "unsafe pack dir",
  );
  const want = m.files.map((f) => f.name).sort();
  check(
    JSON.stringify(readdirSync(dir).sort()) === JSON.stringify(want),
    "pack contents mismatch",
  );
  for (const f of m.files) {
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

export function parseManifest(row: ArtifactRow): PackManifest {
  return packManifest.parse(JSON.parse(row.body));
}

// Fork resolution (ticket 21 Q7): pack id -> @alias/session last
// pack -> caller's last pack -> newest by creator -> leader
// checkpoint (labelled, not a stored pack).
// Pure fork resolution core (extracted for service-side
// canonicalization, task F5): forkOf delegates here so the
// pre-fingerprint resolver and the handler can never drift.
export function resolveFork(
  rows: ArtifactRow[],
  peers: readonly { id: string; inc: string; alias: string }[],
  creator: string,
  checkpoint: string,
  target: string,
): Data | null {
  const bags = rows.filter((r) => !isPointer(r));
  if (/^[0-9a-f]{64}$/.test(target) && bags.some((r) => r.id === target))
    return { pack: target, via: "pack" };
  const tp = target.startsWith("@")
      ? peers.find((p) => p.alias === target.slice(1))
      : peers.find((p) => p.id === target || p.inc === target);
  const pointerFor = (keys: string[]) => {
    const hit = rows.find(
      (r) => isPointer(r) && keys.includes(r.author),
    );
    return hit ? hit.body : undefined;
  };
  if (tp) {
    const hit = pointerFor([tp.id, tp.inc]);
    if (hit) return { pack: hit, via: target.startsWith("@") ? "alias" : "session" };
  }
  const mine = pointerFor([creator]);
  if (mine) return { pack: mine, via: "last" };
  const keys = tp ? [tp.id, tp.inc, tp.alias] : [creator];
  const byCreator = [...bags].reverse().find((r) => keys.includes(r.author));
  if (byCreator) return { pack: byCreator.id, via: "creator" };
  if (checkpoint) return { pack: null, via: "checkpoint", checkpoint };
  return null;
}

export function forkOf(
  ctx: Ctx,
  rows: ArtifactRow[],
  target: string,
): Data {
  const resolved = resolveFork(
    rows,
    peerRows(ctx),
    creatorOf(ctx),
    stateScalars(ctx).checkpoint,
    target,
  );
  return resolved ?? fail("no pack available");
}

export function context(
  ctx: CommandContext,
  a: Readonly<Record<string, string>>,
  k: string,
): Data {
  switch (k) {
    case "stage-artifact": {
      const body = bounded(a["body"] ?? "", 8192),
        ref = hash(k + "\n" + body),
        rows = artifactRows(ctx);
      if (!rows.some((x) => x.id === ref))
        setRows(ctx, [
          ...rows,
          {
            id: ref,
            kind: k,
            body,
            author: ctx.caller.session || "operator",
          },
        ]);
      return { id: ref, artifact: publishArtifact(ctx, body) };
    }
    case "context.create": {
      if (a["files"] !== undefined) {
        const paths = a["files"]
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        check(
          paths.length >= 1 && paths.length <= PACK_MAX_FILES,
          "pack file count cap exceeded",
        );
        const sources = paths.map((p) => readSource(ctx, p));
        check(
          new Set(sources.map((s) => s.name)).size === sources.length,
          "pack file name duplicate",
        );
        const total = sources.reduce((n, s) => n + s.bytes.length, 0);
        check(total <= PACK_MAX_BYTES, "pack size cap exceeded");
        const summary = bounded(a["summary"] ?? a["body"] ?? "", 2048);
        check((a["name"] ?? "").length <= 64, "pack name invalid");
        const files = sources
          .map((s) => ({ name: s.name, size: s.bytes.length, hash: hash(s.bytes) }))
          .sort((x, y) => (x.name < y.name ? -1 : 1));
        // Canonical manifest preimage (ticket 21 Q1): kind,
        // summary, sorted name+size+hash. The optional name label
        // stays outside the hash (Q19).
        const ref = hash(
          JSON.stringify({
            kind: "context.pack",
            summary,
            files: files.map((f) => ({ hash: f.hash, name: f.name, size: f.size })),
          }),
        );
        publishPack(ctx, ref, sources);
        const me = creatorOf(ctx),
          rows = artifactRows(ctx),
          old = rows.find((x) => x.id === ref);
        let creators: string[];
        let next: ArtifactRow[];
        if (old && old.kind === "context.pack") {
          const m = parseManifest(old);
          creators = [...new Set([...m.creators, me])];
          const body = JSON.stringify({ ...m, creators });
          next = rows.map((x) => (x.id === ref ? { ...x, body } : x));
        } else {
          creators = [me];
          next = [
            ...rows,
            {
              id: ref,
              kind: "context.pack",
              body: JSON.stringify({
                summary,
                ...(a["name"] ? { name: a["name"] } : {}),
                project: ctx.caller.project,
                creators,
                files,
              }),
              author: me,
            },
          ];
        }
        setPointer(ctx, next, ref);
        return { id: ref, files: files.map((f) => f.name), creators };
      }
      const body = bounded(a["body"] ?? "", 8192),
        ref = hash(k + "\n" + body),
        rows = artifactRows(ctx);
      // One set carries both the (deduped) row and the pointer:
      // the view snapshot does not see a just-applied section set.
      setPointer(
        ctx,
        rows.some((x) => x.id === ref)
          ? rows
          : [
              ...rows,
              {
                id: ref,
                kind: k,
                body,
                author: ctx.caller.session || "operator",
              },
            ],
        ref,
      );
      return { id: ref };
    }
    case "context.show": {
      const x = artifactRows(ctx).find(
        (t) => t.id === a["id"] && !isPointer(t),
      );
      check(x);
      if (x.kind === "context.pack") {
        const m = parseManifest(x);
        verifyPack(ctx, x.id, m);
        return {
          id: x.id,
          kind: x.kind,
          summary: m.summary,
          ...(m.name ? { name: m.name } : {}),
          creators: m.creators,
          files: m.files,
          author: x.author,
        };
      }
      check(hash(x.kind + "\n" + x.body) === x.id);
      return { ...x };
    }
    case "context.list": {
      let rows = artifactRows(ctx).filter((r) => !isPointer(r));
      if (a["project"]) {
        // Pack rows carry the creator's project label in the
        // manifest; legacy body rows have none and drop out.
        rows = rows.filter(
          (r) =>
            r.kind === "context.pack" &&
            parseManifest(r).project === a["project"],
        );
      }
      const items = rows.map((x) => x.id);
      return {
        items: a["limit"]
          ? items.slice(0, num(a["limit"], 100000, 0))
          : items,
      };
    }
    case "context.fork":
      return forkOf(ctx, artifactRows(ctx), a["target"] ?? "");
    default:
      return fail("unsupported profile");
  }
}
export const handlers: Record<string, NarrowHandler> = {
  "stage-artifact": context,
  "context.create": context,
  "context.show": context,
  "context.list": context,
  "context.fork": context,
};
