/** CLI behavior tests for catalog validation and interactive entry. Port of tests/test_skill_cli.py (1:1).
 * Python patches sys.stdin/stdout isatty, captured streams, `run_skill_manager_tui`,
 * and `StateStore.load`; TS port patches isTTY + stream writes, uses the `_tuiHook`
 * seam in cli.ts (fake TUI), and triggers a real StateError via a symlinked state file.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";

import * as skillCli from "../src/skill_manager/cli.ts";
import type { SkillDefinition } from "../src/skill_manager/catalog.ts";

const VALID: Record<string, unknown> = {
  schema_version: 1, id: "sample-skill", name: "Sample", description: "Test",
  source: { type: "local", path: "~/sample" }, targets: ["pi"],
};

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Captured { out: string; err: string }

function runMain(argv: string[], opts: { tty?: boolean } = {}): { code: number; captured: Captured } {
  const captured: Captured = { out: "", err: "" };
  const origOutWrite = process.stdout.write.bind(process.stdout);
  const origErrWrite = process.stderr.write.bind(process.stderr);
  const tty = opts.tty ?? false;
  const setTTY = (stream: NodeJS.ReadStream | NodeJS.WriteStream, value: boolean) => {
    Object.defineProperty(stream, "isTTY", { value, configurable: true });
  };
  const clearTTY = (stream: NodeJS.ReadStream | NodeJS.WriteStream) => {
    delete (stream as unknown as Record<string, unknown>)["isTTY"];
  };
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    captured.out += chunk.toString();
    const cb = rest.find((r) => typeof r === "function") as (() => void) | undefined;
    cb?.();
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    captured.err += chunk.toString();
    const cb = rest.find((r) => typeof r === "function") as (() => void) | undefined;
    cb?.();
    return true;
  }) as typeof process.stderr.write;
  setTTY(process.stdin, tty);
  setTTY(process.stdout, tty);
  try {
    const code = skillCli.main(argv);
    return { code, captured };
  } finally {
    process.stdout.write = origOutWrite;
    process.stderr.write = origErrWrite;
    clearTTY(process.stdin);
    clearTTY(process.stdout);
  }
}

interface FakeTuiCall { definitions: SkillDefinition[]; project_root: string | null | undefined }

function withFakeTui<T>(fn: (calls: FakeTuiCall[]) => T): T {
  const calls: FakeTuiCall[] = [];
  const orig = skillCli._tuiHook.run;
  skillCli._tuiHook.run = ((definitions: Iterable<SkillDefinition>, o: { project_root?: string | null | undefined } = {}) => {
    calls.push({ definitions: [...definitions], project_root: o.project_root });
    return 0;
  }) as typeof orig;
  try {
    return fn(calls);
  } finally {
    skillCli._tuiHook.run = orig;
  }
}

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const saved = new Map<string, string | undefined>();
  for (const k of Object.keys(overrides)) saved.set(k, process.env[k]);
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { return fn(); } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

describe("SkillCliTests", { concurrency: false }, () => {
  test("test_catalog_validation_lists_definitions", (t) => {
    const root = tmpDir(t);
    fs.writeFileSync(path.join(root, "sample.json"), JSON.stringify(VALID));
    const { code, captured } = runMain(["--catalog", root, "--validate-catalog"]);
    assert.equal(code, 0);
    assert.ok(captured.out.includes("sample-skill\tSample\tpi"));
  });

  test("test_non_tty_requires_interactive_mode", (t) => {
    const root = tmpDir(t);
    const { code, captured } = runMain(["--catalog", root], { tty: false });
    assert.equal(code, 2);
    assert.ok(captured.err.includes("requires an interactive terminal"));
  });

  test("test_interactive_mode_delegates_to_tui", (t) => {
    const root = tmpDir(t);
    fs.writeFileSync(path.join(root, "sample.json"), JSON.stringify(VALID));
    let callCount = 0;
    const { code } = withFakeTui((calls) => {
      const r = runMain(["--catalog", root], { tty: true });
      callCount = calls.length;
      return r;
    });
    assert.equal(code, 0);
    assert.equal(callCount, 1);
  });

  test("test_project_scope_is_explicit_and_forwarded_to_tui", (t) => {
    const base = fs.realpathSync(tmpDir(t));
    const catalog = path.join(base, "catalog"); fs.mkdirSync(catalog);
    const project = path.join(base, "repo"); fs.mkdirSync(project);
    fs.writeFileSync(path.join(catalog, "sample.json"), JSON.stringify(VALID));
    let seen: string | null | undefined;
    const { code } = withFakeTui((calls) => {
      const r = runMain(["--catalog", catalog, "--project", project], { tty: true });
      seen = calls[0]?.project_root;
      return r;
    });
    assert.equal(code, 0);
    assert.equal(seen, project);
  });

  test("test_state_error_is_reported_without_traceback", (t) => {
    const root = tmpDir(t);
    fs.writeFileSync(path.join(root, "sample.json"), JSON.stringify(VALID));
    // Real StateError path: HOME whose state.json is a symlink -> StateStore.load raises.
    const home = path.join(root, "home");
    const stateDir = path.join(home, ".local/state/agent-bus/skill-manager");
    fs.mkdirSync(stateDir, { recursive: true });
    const target = path.join(home, "state-target.txt");
    fs.writeFileSync(target, "{}");
    fs.symlinkSync(target, path.join(stateDir, "state.json"));
    const { code, captured } = withEnv({ HOME: home, XDG_STATE_HOME: undefined }, () =>
      runMain(["--catalog", root], { tty: true }));
    assert.equal(code, 1);
    assert.equal(captured.err.trim(), "skill-manager: state file must not be a symlink");
  });

  test("test_empty_project_argument_does_not_fall_back_to_user_scope", (t) => {
    const root = tmpDir(t);
    fs.writeFileSync(path.join(root, "sample.json"), JSON.stringify(VALID));
    let seen: string | null | undefined;
    const { code } = withFakeTui((calls) => {
      const r = runMain(["--catalog", root, "--project", ""], { tty: true });
      seen = calls[0]?.project_root;
      return r;
    });
    assert.equal(code, 0);
    assert.equal(seen, ".");
  });

  test("test_invalid_catalog_fails_without_silently_launching_tui", (t) => {
    const root = tmpDir(t);
    fs.writeFileSync(path.join(root, "bad.json"), "{");
    let callCount = 0;
    const orig = skillCli._tuiHook.run;
    skillCli._tuiHook.run = (() => { callCount += 1; return 0; }) as typeof orig;
    try {
      const { code, captured } = runMain(["--catalog", root], { tty: true });
      assert.equal(code, 1);
      assert.ok(captured.err.includes("invalid JSON"));
      assert.equal(callCount, 0);
    } finally {
      skillCli._tuiHook.run = orig;
    }
  });
});
