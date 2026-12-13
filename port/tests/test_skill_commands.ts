/** Fake-command tests for the skill-manager subprocess boundary. Port of tests/test_skill_commands.py (1:1).
 * Python mocks `shutil.which`; TS port uses real fake executables on PATH (fakes).
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";

import {
  _COMMANDS, _build_git_fetch, _build_git_remote, _build_npm_pack, _build_skills_add,
  _child_environment, CommandUnavailable, CommandOutputTooLarge, CommandTimedOut,
  OperationDeclined, format_preview, run_command,
} from "../src/skill_manager/commands.ts";
import type { CommandPreview } from "../src/skill_manager/commands.ts";

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-cmd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeStage(parent: string): string {
  const root = path.join(parent, "skill-manager-test");
  fs.mkdirSync(root);
  for (const name of ["home", "tmp", "empty-template", "npm"]) fs.mkdirSync(path.join(root, name));
  return fs.realpathSync(root);
}

function makeExecutable(p: string, body: string): string {
  fs.writeFileSync(p, `#!${process.execPath}\n${body}\n`);
  fs.chmodSync(p, 0o700);
  return p;
}

function withPath<T>(newPath: string, fn: () => T): T {
  const old = process.env["PATH"];
  process.env["PATH"] = newPath;
  try {
    return fn();
  } finally {
    if (old === undefined) delete process.env["PATH"]; else process.env["PATH"] = old;
  }
}
const ORIG_PATH = process.env["PATH"] ?? "";

describe("SkillCommandTests", { concurrency: false }, () => {
  test("test_git_fetch_uses_exact_commit_and_blocks_redirects", (t) => {
    const root = (() => { const tmp = tmpDir(t); const r = makeStage(tmp); fs.mkdirSync(path.join(r, "git")); return r; })();
    const spec = _build_git_fetch(["a".repeat(40), root]);
    assert.ok(spec.arguments.includes("http.followRedirects=false"));
    assert.ok(spec.arguments.includes("--depth=1"));
    assert.ok(spec.arguments.includes("a".repeat(40)));
    assert.equal(spec.environment["GIT_ALLOW_PROTOCOL"], "https");
    assert.equal(_COMMANDS["git-fetch"]?.network, true);
  });

  test("test_git_commands_reject_mutable_refs_and_non_https_sources", (t) => {
    const root = (() => { const tmp = tmpDir(t); const r = makeStage(tmp); fs.mkdirSync(path.join(r, "git")); return r; })();
    assert.throws(() => _build_git_fetch(["main", root]), /full 40- or 64-character commit SHA/);
    assert.throws(() => _build_git_remote(["git@github.com:owner/repo.git", root]), /HTTPS URL/);
  });

  test("test_npm_pack_is_pinned_and_disables_lifecycle_scripts", (t) => {
    const root = makeStage(tmpDir(t));
    const spec = _build_npm_pack(["@scope/skill-pack", "1.2.3", root]);
    assert.ok(spec.arguments.includes("--ignore-scripts"));
    assert.ok(spec.arguments.includes("@scope/skill-pack@1.2.3"));
    assert.equal(spec.environment["npm_config_ignore_scripts"], "true");
    assert.equal(spec.environment["HOME"], path.join(root, "home"));
    assert.equal(_COMMANDS["npm-pack"]?.network, true);
  });

  test("test_skills_cli_is_copied_into_isolated_home", (t) => {
    const root = makeStage(tmpDir(t));
    const spec = _build_skills_add(["https://example.invalid/repo.git", "sample-skill", "claude", root]);
    assert.ok(spec.arguments.includes("--copy"));
    assert.ok(spec.arguments.includes("--yes"));
    assert.equal(spec.environment["HOME"], path.join(root, "home"));
    assert.equal(spec.environment["CLAUDE_CONFIG_DIR"], path.join(root, "home", ".claude"));
    assert.equal(spec.environment["DISABLE_TELEMETRY"], "1");
  });

  test("test_preview_is_confirmed_and_fake_command_gets_isolated_environment", (t) => {
    const tmp = tmpDir(t);
    const root = makeStage(tmp);
    const fake = makeExecutable(
      path.join(tmp, "fake-npm"),
      "const [argv, home, cwd] = [process.argv.slice(2), process.env.HOME, process.cwd()]; console.log(JSON.stringify({argv, home, cwd}));",
    );
    // TS locates executable "npm" by name on PATH; place the fake as <dir>/npm.
    const bin = path.join(tmp, "bin"); fs.mkdirSync(bin);
    fs.copyFileSync(fake, path.join(bin, "npm")); fs.chmodSync(path.join(bin, "npm"), 0o700);
    const previews: CommandPreview[] = [];
    const result = withPath(`${bin}:${ORIG_PATH}`, () =>
      run_command("npm-pack", ["sample-pack", "1.2.3", root], {
        confirm: (preview) => { previews.push(preview); return true; },
      }));
    assert.equal(result.returncode, 0);
    assert.equal(JSON.parse(result.stdout)["home"], path.join(root, "home"));
    assert.equal(result.cwd, root);
    const preview = previews[0] as CommandPreview;
    assert.equal(preview.cwd, root);
    assert.ok(preview.environment.some(([k, v]) => k === "HOME" && v === path.join(root, "home")));
    const effectivePath = Object.fromEntries(preview.environment)["PATH"] as string;
    assert.equal(effectivePath.split(path.delimiter)[0], path.dirname(preview.argv[0] as string));
    const rendered = format_preview(preview);
    assert.ok(rendered.includes(`env PATH=${effectivePath}`));
    assert.ok(rendered.includes("cwd: "));
    assert.ok(rendered.includes("network: yes"));
  });

  test("test_declined_operation_never_starts_process", (t) => {
    const tmp = tmpDir(t);
    const root = makeStage(tmp);
    const marker = path.join(tmp, "ran-marker");
    const bin = path.join(tmp, "bin"); fs.mkdirSync(bin);
    makeExecutable(path.join(bin, "npm"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");`);
    assert.throws(
      () => withPath(`${bin}:${ORIG_PATH}`, () =>
        run_command("npm-pack", ["sample-pack", "1.2.3", root], { confirm: () => false })),
      OperationDeclined,
    );
    assert.equal(fs.existsSync(marker), false);
  });

  test("test_symlinked_npm_shebang_finds_node_outside_default_path", (t) => {
    const tmp = tmpDir(t);
    const root = makeStage(tmp);
    const npmBin = path.join(tmp, "npm-bin");
    const npmSource = path.join(tmp, "npm-source");
    const nodeBin = path.join(tmp, "node-bin");
    for (const d of [npmBin, npmSource, nodeBin]) fs.mkdirSync(d);
    const npmReal = path.join(npmSource, "npm-cli.js");
    fs.writeFileSync(npmReal, "#!/usr/bin/env node\nconsole.log(JSON.stringify({home: process.env.HOME}));\n");
    fs.chmodSync(npmReal, 0o700);
    fs.symlinkSync(npmReal, path.join(npmBin, "npm"));
    // Fake `node`: a shell shim exec'ing the real node binary (python used a runpy shim).
    const fakeNode = path.join(nodeBin, "node");
    fs.writeFileSync(fakeNode, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    fs.chmodSync(fakeNode, 0o700);
    const result = withPath(`${npmBin}:${nodeBin}:${ORIG_PATH}`, () =>
      run_command("npm-pack", ["sample-pack", "1.2.3", root], { confirm: () => true }));
    assert.equal(JSON.parse(result.stdout)["home"], path.join(root, "home"));
  });

  test("test_child_path_keeps_symlinked_shims_and_runtime_dependencies", (t) => {
    const tmp = tmpDir(t);
    const root = path.join(tmp, "skill-manager-test");
    void root;
    const skillsBin = path.join(tmp, "skills-bin");
    const nodeShimBin = path.join(tmp, "node-shims");
    const nodeRealBin = path.join(tmp, "node-real-bin");
    const gitBin = path.join(tmp, "git-real-bin");
    for (const d of [skillsBin, nodeShimBin, nodeRealBin, gitBin]) fs.mkdirSync(d);
    const skills = makeExecutable(path.join(skillsBin, "skills"), "");
    const node = makeExecutable(path.join(nodeRealBin, "node"), "");
    const git = makeExecutable(path.join(gitBin, "git"), "");
    const nodeShim = path.join(nodeShimBin, "node");
    fs.symlinkSync(node, nodeShim);
    const env = withPath(`${nodeShimBin}:${gitBin}:/usr/bin:/bin`, () =>
      _child_environment({}, skills, "skills-add"));
    const paths = (env["PATH"] as string).split(path.delimiter);
    assert.ok(fs.lstatSync(nodeShim).isSymbolicLink());
    assert.equal(paths[0], skillsBin);
    assert.ok(paths.includes(nodeShimBin));
    assert.ok(!paths.includes(nodeRealBin));
    assert.ok(paths.includes(gitBin));
    for (const entry of "/bin:/usr/bin".split(path.delimiter)) assert.ok(paths.includes(entry));
  });

  test("test_absolute_path_entry_resolves_the_previewed_executable", (t) => {
    const tmp = tmpDir(t);
    const caller = path.join(tmp, "caller"); fs.mkdirSync(caller);
    const root = makeStage(tmp);
    const fake = makeExecutable(path.join(caller, "npm"), "console.log('absolute PATH binary');");
    const previews: CommandPreview[] = [];
    const result = withPath(caller, () =>
      run_command("npm-pack", ["sample-pack", "1.2.3", root], {
        confirm: (preview) => { previews.push(preview); return true; },
      }));
    const preview = previews[0] as CommandPreview;
    assert.equal(result.stdout.trim(), "absolute PATH binary");
    assert.equal(result.argv[0], fake);
    assert.equal(Object.fromEntries(preview.environment)["PATH"].split(path.delimiter)[0], caller);
  });

  test("test_relative_path_entries_are_ignored", (t) => {
    const tmp = tmpDir(t);
    const caller = path.join(tmp, "caller"); fs.mkdirSync(caller);
    const root = makeStage(tmp);
    makeExecutable(path.join(caller, "npm"), "process.exit('must not run');");
    const originalCwd = process.cwd();
    process.chdir(caller);
    try {
      assert.throws(
        () => withPath(".", () => run_command("npm-pack", ["sample-pack", "1.2.3", root], { confirm: () => true })),
        (err: unknown) => err instanceof CommandUnavailable && /not found/.test(err.message),
      );
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("test_timeout_and_output_limit_are_bounded", (t) => {
    const tmp = tmpDir(t);
    const root = makeStage(tmp);
    const bin = path.join(tmp, "bin"); fs.mkdirSync(bin);
    makeExecutable(path.join(bin, "npm"), "setTimeout(() => {}, 5000);");
    const started = Date.now();
    assert.throws(
      () => withPath(`${bin}:${ORIG_PATH}`, () =>
        run_command("npm-pack", ["sample-pack", "1.2.3", root], { confirm: () => true, timeout_s: 1 })),
      CommandTimedOut,
    );
    assert.ok(Date.now() - started < 3000);
    // Python patches _MAX_OUTPUT_BYTES=1024; TS cap is the real 1 MiB, so print past it.
    makeExecutable(path.join(bin, "npm"), "process.stdout.write('x'.repeat(2 * 1024 * 1024));");
    assert.throws(
      () => withPath(`${bin}:${ORIG_PATH}`, () =>
        run_command("npm-pack", ["sample-pack", "1.2.3", root], { confirm: () => true })),
      CommandOutputTooLarge,
    );
  });

  test("test_unallowlisted_command_and_bad_timeout_are_rejected", (t) => {
    assert.throws(
      () => run_command("shell", [], { confirm: () => true }),
      /unknown skill-manager command/,
    );
    const root = makeStage(tmpDir(t));
    assert.throws(
      () => run_command("npm-pack", ["pkg", "1.2.3", root], { confirm: () => true, timeout_s: 301 }),
      /timeout_s/,
    );
  });
});
