/** Temporary-tree tests for the skill-manager source adapters. Port of tests/test_skill_sources.py (1:1).
 * Python patches `sources.run_command` and module caps (`MAX_SKILL_*`); TS port uses
 * real fake git/npm/skills executables on PATH and the real caps (1000 files / 25 MiB /
 * 100 metadata entries) instead of patched-down constants.
 * Skipped (python-bound): test_npm_archive_actual_expansion_cannot_exceed_declared_size
 * mocks tarfile.extractfile; the TS tar reader slices exactly the declared size by
 * construction, so there is no equivalent seam to drive.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import { gzipSync } from "node:zlib";

import { parse_definition } from "../src/skill_manager/catalog.ts";
import type { SkillDefinition } from "../src/skill_manager/catalog.ts";
import {
  MAX_SKILL_BYTES, SourceError, UnsupportedSource, _extract_tar_subpath,
  materialize_source, prepare_staging, tree_sha256,
} from "../src/skill_manager/sources.ts";

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-src-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeStage(parent: string, name = "skill-manager-test"): string {
  const root = path.join(parent, name);
  fs.mkdirSync(root);
  return prepare_staging(root);
}

function makeSkill(p: string, text = "---\nname: sample\n---\n"): string {
  fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, "SKILL.md"), text);
  return p;
}

function definition(source: Record<string, string>, opts: { install_mode?: string; targets?: string[] } = {}): SkillDefinition {
  return parse_definition({
    schema_version: 1,
    id: "sample-skill",
    name: "Sample Skill",
    description: "A sample skill.",
    source,
    targets: opts.targets ?? ["pi"],
    install_mode: opts.install_mode ?? "skill",
  });
}

const ORIG_PATH = process.env["PATH"] ?? "";
function withPath<T>(newPath: string, fn: () => T): T {
  const old = process.env["PATH"];
  process.env["PATH"] = newPath;
  try { return fn(); } finally {
    if (old === undefined) delete process.env["PATH"]; else process.env["PATH"] = old;
  }
}

function makeExecutable(p: string, body: string): string {
  fs.writeFileSync(p, `#!${process.execPath}\n${body}\n`);
  fs.chmodSync(p, 0o700);
  return p;
}

interface TarEntrySpec { name: string; data?: string | Buffer; typeflag?: string; linkname?: string }

function tarHeader(e: TarEntrySpec, size: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(e.name, 0, 100, "utf8");
  h.write("0000644\0", 100, 8, "ascii");
  h.write("0000000\0", 108, 8, "ascii");
  h.write("0000000\0", 116, 8, "ascii");
  h.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  h.write("00000000000\0", 136, 12, "ascii");
  h.write("        ", 148, 8, "ascii");
  h.write(e.typeflag ?? "0", 156, 1, "ascii");
  if (e.linkname) h.write(e.linkname, 157, 100, "utf8");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return h;
}

function makeTarGz(entries: TarEntrySpec[]): Buffer {
  const chunks: Buffer[] = [];
  for (const e of entries) {
    const data = e.data === undefined ? Buffer.alloc(0) : Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, "utf8");
    chunks.push(tarHeader(e, data.length), data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

function fakeGit(binDir: string): void {
  makeExecutable(path.join(binDir, "git"), `
const fs = require("node:fs"); const path = require("node:path");
const args = process.argv.slice(2);
let repo = null; const ci = args.indexOf("-C"); if (ci >= 0) repo = args[ci + 1];
let label = "git-unknown";
if (args[0] === "init") { label = "git-init"; repo = args[args.length - 1]; fs.mkdirSync(repo, { recursive: true }); }
else if (args.includes("remote")) label = "git-remote";
else if (args.includes("fetch") && args.includes("origin")) label = "git-fetch";
else if (args.includes("checkout")) label = "git-checkout";
fs.appendFileSync(path.join(path.dirname(repo), "calls.log"), label + "\\n");
if (label === "git-checkout") {
  const d = path.join(repo, "skills", "sample-skill");
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "SKILL.md"), "---\\nname: sample\\n---\\n");
}`);
}

function fakeNpm(binDir: string, prebuiltTgz: string): void {
  makeExecutable(path.join(binDir, "npm"), `
const fs = require("node:fs"); const path = require("node:path");
const args = process.argv.slice(2);
const dest = args[args.indexOf("--pack-destination") + 1];
const spec = args[args.length - 1]; const at = spec.lastIndexOf("@");
const name = spec.slice(0, at).replace(/^@[^/]+\\//, ""); const ver = spec.slice(at + 1);
const filename = name + "-" + ver + ".tgz";
fs.copyFileSync(${JSON.stringify(prebuiltTgz)}, path.join(dest, filename));
console.log(JSON.stringify([{ filename }]));`);
}

function fakeSkills(binDir: string, opts: { expectedDir?: string; targets: string[]; driftContent?: string }): void {
  makeExecutable(path.join(binDir, "skills"), `
const fs = require("node:fs"); const path = require("node:path");
const args = process.argv.slice(2);
const skill = args[args.indexOf("--skill") + 1];
const home = process.env.HOME;
for (const rel of ${JSON.stringify(opts.targets)}) {
  const dest = path.join(home, rel, skill);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  ${opts.driftContent !== undefined
    ? `fs.mkdirSync(dest, { recursive: true }); fs.writeFileSync(path.join(dest, "SKILL.md"), ${JSON.stringify(opts.driftContent)});`
    : `fs.cpSync(${JSON.stringify(opts.expectedDir)}, dest, { recursive: true });`}
}`);
}

describe("SkillSourceTests", { concurrency: false }, () => {
  test("test_local_source_is_copied_to_normalized_stage", (t) => {
    const parent = tmpDir(t);
    const source = makeSkill(path.join(parent, "source"), "local content\n");
    const root = makeStage(parent);
    const def = definition({ type: "local", path: source });
    const artifact = materialize_source(def, "pi", root, { confirm: () => true });
    assert.equal(fs.readFileSync(path.join(artifact.path, "SKILL.md"), "utf8"), "local content\n");
    assert.equal(artifact.revision, tree_sha256(artifact.path));
  });

  test("test_local_single_markdown_file_is_normalized", (t) => {
    const parent = tmpDir(t);
    const file = path.join(parent, "sample-skill.md");
    fs.writeFileSync(file, "file skill\n");
    const root = makeStage(parent);
    const def = definition({ type: "local", path: file });
    const artifact = materialize_source(def, "pi", root, { confirm: () => true });
    assert.equal(fs.readFileSync(path.join(artifact.path, "SKILL.md"), "utf8"), "file skill\n");
  });

  test("test_home_override_resolves_tilde_sources_inside_selected_home", (t) => {
    const parent = tmpDir(t);
    const home = path.join(parent, "home");
    makeSkill(path.join(home, "source/sample-skill"), "custom home\n");
    const root = makeStage(parent);
    const def = definition({ type: "local", path: "~/source/sample-skill" });
    const artifact = materialize_source(def, "pi", root, { confirm: () => true, home });
    assert.equal(fs.readFileSync(path.join(artifact.path, "SKILL.md"), "utf8"), "custom home\n");
  });

  test("test_tree_digest_uses_unambiguous_file_records_and_actual_byte_cap", (t) => {
    const parent = tmpDir(t);
    const one = makeSkill(path.join(parent, "one"));
    fs.writeFileSync(path.join(one, "SKILL.md"), Buffer.from("abc\0extra.txt\0xyz", "utf8"));
    const two = makeSkill(path.join(parent, "two"));
    fs.writeFileSync(path.join(two, "SKILL.md"), "abc");
    fs.writeFileSync(path.join(two, "extra.txt"), "xyz");
    assert.notEqual(tree_sha256(one), tree_sha256(two));
    // Python patches MAX_SKILL_BYTES=3; TS uses the real cap, so exceed 25 MiB for real.
    fs.writeFileSync(path.join(one, "SKILL.md"), Buffer.alloc(MAX_SKILL_BYTES + 1, 0x78));
    assert.throws(() => tree_sha256(one), SourceError);
    assert.throws(() => tree_sha256(one), /exceeds/);
  });

  test("test_destination_digest_marks_ignored_metadata_without_hashing_its_contents", (t) => {
    const tmp = tmpDir(t);
    const skill = makeSkill(path.join(tmp, "skill"));
    const sourceDigest = tree_sha256(skill);
    const gitDir = path.join(skill, ".git", "objects");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(skill, ".git", "HEAD"), "x".repeat(4096));
    fs.writeFileSync(path.join(gitDir, "pack"), Buffer.alloc(4096, 0x78));
    fs.writeFileSync(path.join(skill, ".DS_Store"), Buffer.alloc(4096, 0x79));
    const d1 = tree_sha256(skill, { include_ignored: true });
    // Contents change but markers (file/dir kind) do not: digest must be unchanged,
    // proving metadata contents are not hashed (python used patched-down byte cap).
    fs.writeFileSync(path.join(skill, ".git", "HEAD"), "y".repeat(4096));
    fs.writeFileSync(path.join(gitDir, "pack"), Buffer.alloc(4096, 0x7a));
    fs.writeFileSync(path.join(skill, ".DS_Store"), Buffer.alloc(4096, 0x7b));
    const d2 = tree_sha256(skill, { include_ignored: true });
    assert.notEqual(sourceDigest, d1);
    assert.equal(d1, d2);
  });

  test("test_destination_digest_excludes_metadata_from_skill_caps", (t) => {
    const tmp = tmpDir(t);
    const skill = makeSkill(path.join(tmp, "skill"));
    fs.mkdirSync(path.join(skill, ".git"));
    fs.writeFileSync(path.join(skill, ".DS_Store"), "metadata");
    // Exactly at the real file cap (1000 regular files incl. SKILL.md); metadata excluded.
    for (let i = 0; i < 999; i += 1) {
      fs.writeFileSync(path.join(skill, `filler-${String(i).padStart(4, "0")}.txt`), "x");
    }
    const digest = tree_sha256(skill, { include_ignored: true });
    assert.ok(digest);
  });

  test("test_destination_digest_rejects_excess_metadata_entries", (t) => {
    const tmp = tmpDir(t);
    const skill = makeSkill(path.join(tmp, "skill"));
    // Real MAX_METADATA_ENTRIES is 100 (python patches it to 2).
    for (let i = 0; i < 101; i += 1) {
      const sub = path.join(skill, `sub${i}`);
      fs.mkdirSync(sub);
      fs.writeFileSync(path.join(sub, ".DS_Store"), "x");
    }
    assert.throws(() => tree_sha256(skill, { include_ignored: true }), /metadata entries/);
  });

  test("test_source_digest_omits_ds_store_directory", (t) => {
    const tmp = tmpDir(t);
    const skill = makeSkill(path.join(tmp, "skill"));
    const expected = tree_sha256(skill);
    const store = path.join(skill, ".DS_Store");
    fs.mkdirSync(store);
    fs.writeFileSync(path.join(store, "junk"), "junk");
    assert.equal(tree_sha256(skill), expected);
    assert.notEqual(tree_sha256(skill, { include_ignored: true }), expected);
  });

  test("test_destination_digest_rejects_symlinked_metadata", (t) => {
    const tmp = tmpDir(t);
    const skill = makeSkill(path.join(tmp, "skill"));
    const realFile = path.join(skill, "real-file");
    fs.writeFileSync(realFile, "x\n");
    fs.symlinkSync(realFile, path.join(skill, ".DS_Store"));
    assert.throws(() => tree_sha256(skill, { include_ignored: true }), /non-regular file or symlink/);
    fs.unlinkSync(path.join(skill, ".DS_Store"));
    const realDir = path.join(skill, "real-dir");
    fs.mkdirSync(realDir);
    fs.symlinkSync(realDir, path.join(skill, ".git"));
    assert.throws(() => tree_sha256(skill, { include_ignored: true }), /skill tree contains a symlink/);
  });

  test("test_destination_digest_rejects_non_regular_metadata", (t) => {
    const tmp = tmpDir(t);
    const skill = makeSkill(path.join(tmp, "skill"));
    try {
      execFileSync("mkfifo", [path.join(skill, ".DS_Store")]);
    } catch {
      t.skip("requires FIFO support");
      return;
    }
    assert.throws(() => tree_sha256(skill, { include_ignored: true }), /non-regular file or symlink/);
  });

  const isRoot = typeof process.geteuid === "function" && process.geteuid() === 0;
  test("test_tree_digest_rejects_unreadable_nested_directory", { skip: isRoot || process.platform === "win32" ? "requires non-root POSIX directory permissions" : false }, (t) => {
    const tmp = tmpDir(t);
    const skill = makeSkill(path.join(tmp, "skill"));
    const priv = path.join(skill, "private");
    fs.mkdirSync(priv);
    fs.writeFileSync(path.join(priv, "notes.txt"), "private\n");
    fs.chmodSync(priv, 0);
    try {
      assert.throws(() => tree_sha256(skill), /tree cannot be read safely/);
    } finally {
      fs.chmodSync(priv, 0o700);
    }
  });

  test("test_git_source_uses_target_variant_and_pinned_commands", (t) => {
    const parent = tmpDir(t);
    const root = makeStage(parent);
    const bin = path.join(parent, "bin"); fs.mkdirSync(bin);
    fakeGit(bin);
    const claudeDir = makeSkill(path.join(parent, "claude-source"));
    const def = parse_definition({
      schema_version: 1, id: "sample-skill", name: "Sample", description: "Test",
      source: { type: "git", repo: "https://example.invalid/repo.git", ref: "a".repeat(40), subpath: "skills/sample-skill" },
      targets: ["pi", "claude"],
      target_sources: { claude: { type: "local", path: claudeDir } },
    });
    const artifact = withPath(`${bin}:${ORIG_PATH}`, () =>
      materialize_source(def, "pi", root, { confirm: () => true }));
    const revision = artifact.revision;
    const calls = fs.readFileSync(path.join(root, "calls.log"), "utf8").trim().split("\n");
    const claudeRoot = makeStage(parent, "skill-manager-claude");
    const claudeArtifact = materialize_source(def, "claude", claudeRoot, { confirm: () => true });
    assert.deepEqual(calls, ["git-init", "git-remote", "git-fetch", "git-checkout"]);
    assert.equal(revision, "a".repeat(40));
    assert.ok(fs.existsSync(path.join(claudeArtifact.path, "SKILL.md")));
  });

  test("test_npm_source_extracts_only_declared_skill_subpath", (t) => {
    const parent = tmpDir(t);
    const root = makeStage(parent);
    const bin = path.join(parent, "bin"); fs.mkdirSync(bin);
    const prebuilt = path.join(parent, "prebuilt.tgz");
    fs.writeFileSync(prebuilt, makeTarGz([
      { name: "package/skills/demo/SKILL.md", data: "demo skill\n" },
      { name: "package/unrelated/secret.txt", data: "not copied" },
    ]));
    fakeNpm(bin, prebuilt);
    const def = definition({ type: "npm", package: "skill-pack", version: "1.2.3", subpath: "skills/demo" });
    const artifact = withPath(`${bin}:${ORIG_PATH}`, () =>
      materialize_source(def, "pi", root, { confirm: () => true }));
    assert.equal(fs.readFileSync(path.join(artifact.path, "SKILL.md"), "utf8"), "demo skill\n");
    assert.equal(fs.existsSync(path.join(artifact.path, "secret.txt")), false);
  });

  test("test_npm_source_supports_single_skill_markdown_subpath", (t) => {
    const parent = tmpDir(t);
    const root = makeStage(parent);
    const bin = path.join(parent, "bin"); fs.mkdirSync(bin);
    const prebuilt = path.join(parent, "prebuilt.tgz");
    fs.writeFileSync(prebuilt, makeTarGz([
      { name: "package/skills/demo.md", data: "one-file skill\n" },
    ]));
    fakeNpm(bin, prebuilt);
    const def = definition({ type: "npm", package: "skill-pack", version: "1.2.3", subpath: "skills/demo.md" });
    const artifact = withPath(`${bin}:${ORIG_PATH}`, () =>
      materialize_source(def, "pi", root, { confirm: () => true }));
    assert.equal(fs.readFileSync(path.join(artifact.path, "SKILL.md"), "utf8"), "one-file skill\n");
  });

  test("test_invalid_npm_archive_and_excess_selected_entries_fail_closed", (t) => {
    const parent = tmpDir(t);
    const invalid = path.join(parent, "invalid.tgz");
    fs.writeFileSync(invalid, Buffer.from("not a tarball"));
    assert.throws(
      () => _extract_tar_subpath(invalid, "skills/demo", path.join(parent, "invalid-stage")),
      /archive is invalid/,
    );
    // Real MAX_SKILL_FILES is 1000 (python patches it to 2): 1001 selected entries fail.
    const entries: TarEntrySpec[] = [{ name: "package/skills/demo/SKILL.md", data: "skill" }];
    for (let i = 0; i < 1000; i += 1) entries.push({ name: `package/skills/demo/f${i}.txt`, data: "a" });
    const archive = path.join(parent, "many.tgz");
    fs.writeFileSync(archive, makeTarGz(entries));
    assert.throws(
      () => _extract_tar_subpath(archive, "skills/demo", path.join(parent, "many-stage")),
      /files and directories/,
    );
  });

  test("test_npm_archive_actual_expansion_cannot_exceed_declared_size",
    { skip: "python-bound: mocks tarfile.extractfile; TS tar parser slices exactly declared size, no extractfile seam" },
    () => { /* counted skip; see header */ });

  test("test_npm_source_rejects_archive_traversal_and_symlink", (t) => {
    const parent = tmpDir(t);
    const root = makeStage(parent);
    const bin = path.join(parent, "bin"); fs.mkdirSync(bin);
    const prebuilt = path.join(parent, "prebuilt.tgz");
    fs.writeFileSync(prebuilt, makeTarGz([
      { name: "package/skills/demo/SKILL.md", typeflag: "2", linkname: "../../outside" },
    ]));
    fakeNpm(bin, prebuilt);
    const def = definition({ type: "npm", package: "skill-pack", version: "1.2.3", subpath: "skills/demo" });
    assert.throws(
      () => withPath(`${bin}:${ORIG_PATH}`, () => materialize_source(def, "pi", root, { confirm: () => true })),
      /unsupported archive entry/,
    );
  });

  test("test_skills_cli_source_verifies_content_hash", (t) => {
    const parent = tmpDir(t);
    const expected = makeSkill(path.join(parent, "expected"), "pinned content\n");
    const digest = tree_sha256(expected);
    const def = definition({
      type: "skills-cli", repository: "https://example.invalid/repo.git",
      skill: "sample-skill", content_sha256: digest,
    });
    const root = makeStage(parent);
    const bin = path.join(parent, "bin"); fs.mkdirSync(bin);
    fakeSkills(bin, { expectedDir: expected, targets: [".agents/skills"] });
    const artifact = withPath(`${bin}:${ORIG_PATH}`, () =>
      materialize_source(def, "pi", root, { confirm: () => true }));
    assert.equal(artifact.revision, digest);
  });

  test("test_skills_cli_accepts_multiple_identical_copies", (t) => {
    const parent = tmpDir(t);
    const expected = makeSkill(path.join(parent, "expected"), "pinned content\n");
    const def = definition({
      type: "skills-cli", repository: "https://example.invalid/repo.git",
      skill: "sample-skill", content_sha256: tree_sha256(expected),
    });
    const root = makeStage(parent);
    const bin = path.join(parent, "bin"); fs.mkdirSync(bin);
    fakeSkills(bin, { expectedDir: expected, targets: [".agents/skills", ".claude/skills"] });
    const artifact = withPath(`${bin}:${ORIG_PATH}`, () =>
      materialize_source(def, "claude", root, { confirm: () => true }));
    assert.equal(fs.readFileSync(path.join(artifact.path, "SKILL.md"), "utf8"), "pinned content\n");
  });

  test("test_skills_cli_source_rejects_content_drift", (t) => {
    const parent = tmpDir(t);
    const expected = makeSkill(path.join(parent, "expected"), "expected content\n");
    const def = definition({
      type: "skills-cli", repository: "https://example.invalid/repo.git",
      skill: "sample-skill", content_sha256: tree_sha256(expected),
    });
    const root = makeStage(parent);
    const bin = path.join(parent, "bin"); fs.mkdirSync(bin);
    fakeSkills(bin, { targets: [".agents/skills"], driftContent: "drifted content\n" });
    assert.throws(
      () => withPath(`${bin}:${ORIG_PATH}`, () => materialize_source(def, "pi", root, { confirm: () => true })),
      /does not match the pinned content_sha256/,
    );
  });

  test("test_antigravity_marketplace_skill_requires_exact_version", (t) => {
    const tmp = tmpDir(t);
    const home = fs.realpathSync(tmp);
    const plugin = path.join(home, ".gemini/config/plugins/sample-plugin");
    fs.mkdirSync(path.join(plugin, "skills/sample-skill"), { recursive: true });
    fs.writeFileSync(path.join(plugin, "plugin.json"), JSON.stringify({ name: "sample-plugin", version: "1.2.3" }));
    fs.writeFileSync(path.join(plugin, "skills/sample-skill/SKILL.md"), "antigravity skill\n");
    const def = definition({
      type: "marketplace", provider: "antigravity", marketplace: "sample-market",
      plugin: "sample-plugin", skill: "sample-skill", version: "1.2.3",
    }, { targets: ["agy"] });
    const root = makeStage(home);
    const artifact = materialize_source(def, "agy", root, { confirm: () => true, home });
    assert.equal(fs.readFileSync(path.join(artifact.path, "SKILL.md"), "utf8"), "antigravity skill\n");
  });

  test("test_marketplace_skill_requires_exact_local_plugin_version", (t) => {
    const home = tmpDir(t);
    const plugin = path.join(home, ".claude/plugins/cache/ecc/ecc/2.2.3");
    fs.mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(plugin, ".claude-plugin/plugin.json"), JSON.stringify({ name: "ecc", version: "2.2.3" }));
    makeSkill(path.join(plugin, "skills/rust-patterns"));
    const def = definition({
      type: "marketplace", provider: "claude-code", marketplace: "ecc",
      plugin: "ecc", skill: "rust-patterns", version: "2.2.3",
    }, { targets: ["claude"] });
    const root = makeStage(home);
    const artifact = materialize_source(def, "claude", root, { confirm: () => true, home });
    assert.ok(fs.existsSync(path.join(artifact.path, "SKILL.md")));
    assert.equal(artifact.revision, "2.2.3");
  });

  test("test_marketplace_rejects_non_object_and_mismatched_manifests", (t) => {
    const home = tmpDir(t);
    const plugin = path.join(home, ".claude/plugins/cache/sample-market/sample-plugin/1.2.3");
    fs.mkdirSync(plugin, { recursive: true });
    const manifest = path.join(plugin, "plugin.json");
    fs.writeFileSync(manifest, "[]");
    const def = definition({
      type: "marketplace", provider: "claude-code", marketplace: "sample-market",
      plugin: "sample-plugin", skill: "sample-skill", version: "1.2.3",
    }, { targets: ["claude"] });
    const root = makeStage(home);
    assert.throws(
      () => materialize_source(def, "claude", root, { confirm: () => true, home }),
      /not cached locally/,
    );
    fs.writeFileSync(manifest, '{"name":"sample-plugin","version":' + "9".repeat(5000) + "}");
    const badRoot = makeStage(home, "skill-manager-bad-manifest-number");
    assert.throws(
      () => materialize_source(def, "claude", badRoot, { confirm: () => true, home }),
      /not cached locally/,
    );

    const agyPlugin = path.join(home, ".gemini/config/plugins/sample-plugin");
    fs.mkdirSync(path.join(agyPlugin, "skills/sample-skill"), { recursive: true });
    fs.writeFileSync(path.join(agyPlugin, "plugin.json"), JSON.stringify({ name: "different-plugin", version: "1.2.3" }));
    const agyDef = definition({
      type: "marketplace", provider: "antigravity", marketplace: "sample-market",
      plugin: "sample-plugin", skill: "sample-skill", version: "1.2.3",
    }, { targets: ["agy"] });
    const agyRoot = makeStage(home, "skill-manager-agy");
    assert.throws(
      () => materialize_source(agyDef, "agy", agyRoot, { confirm: () => true, home }),
      /manifest does not match/,
    );
    fs.writeFileSync(path.join(agyPlugin, "plugin.json"), '{"name":"sample-plugin","version":' + "9".repeat(5000) + "}");
    assert.throws(
      () => materialize_source(agyDef, "agy", agyRoot, { confirm: () => true, home }),
      /manifest does not match/,
    );
  });

  test("test_full_plugin_source_is_explicitly_tagged", (t) => {
    const home = tmpDir(t);
    const plugin = path.join(home, ".claude/plugins/cache/ecc/ecc/2.2.3");
    fs.mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(plugin, ".claude-plugin/plugin.json"), JSON.stringify({ name: "ecc", version: "2.2.3" }));
    const def = definition({
      type: "marketplace", provider: "claude-code", marketplace: "ecc",
      plugin: "ecc", skill: "rust-reviewer", version: "2.2.3",
    }, { install_mode: "full-plugin", targets: ["claude"] });
    const root = makeStage(home);
    const artifact = materialize_source(def, "claude", root, { confirm: () => true, home });
    assert.equal(artifact.full_plugin, true);
    assert.equal(artifact.path, fs.realpathSync(plugin));
  });
});
