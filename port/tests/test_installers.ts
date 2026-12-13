/** Tests for install.sh / uninstall.sh and the per-harness adapters/<harness>/{install,uninstall}.sh.
 * Port of tests/test_installers.py to node:test.
 *
 * ACCOUNTING (7 Python tests):
 *   - 1 portable slice ported and RUNNING: the skill-manager catalog smoke
 *     check embedded in test_installs_every_harness_and_is_idempotent
 *     (`skill-manager --validate-catalog` lists `agent-bus\tAgent Bus`),
 *     exercised here against port/src/skill_manager/cli.ts `main()` with the
 *     default catalog. That is the only assertion in the Python file whose
 *     subject exists in the TypeScript port.
 *   - 7 tests SKIPPED (expected skips, reasons inline per test): every other
 *     case drives the shell install.sh/uninstall.sh scripts and the
 *     adapters/<harness>/install.sh scripts against a temp HOME with fake
 *     harness CLIs on PATH. The TS port has no installer module: port/adapters
 *     are runtime hooks (pi/claude/agy/opencode session hooks), not
 *     installers, and there is no TS equivalent of the shell staging swap,
 *     PATH auto-detection, harness-name validation, or adapter install
 *     side effects. Running the shell scripts themselves is out of scope for
 *     this port (see port brief), so each case is test.skip'd with its reason.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import * as skillCli from "../src/skill_manager/cli.ts";

function runMainCaptured(argv: string[]): { code: number; out: string; err: string } {
  const captured = { out: "", err: "" };
  const origOutWrite = process.stdout.write.bind(process.stdout);
  const origErrWrite = process.stderr.write.bind(process.stderr);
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
  try {
    const code = skillCli.main(argv);
    return { code, out: captured.out, err: captured.err };
  } finally {
    process.stdout.write = origOutWrite;
    process.stderr.write = origErrWrite;
  }
}

describe("InstallerTests", () => {
  // Portable slice extracted from test_installs_every_harness_and_is_idempotent:
  // the Python test runs the installed `skill-manager --validate-catalog` and
  // asserts exit 0 plus the `agent-bus\tAgent Bus` line. The TS equivalent is
  // port/src/skill_manager/cli.ts main() with its default catalog
  // (skill-definitions/ at the repo root).
  test("test_skill_manager_catalog_smoke_portable_slice", () => {
    const { code, out, err } = runMainCaptured(["--validate-catalog"]);
    assert.equal(code, 0, err);
    assert.ok(out.includes("agent-bus\tAgent Bus"), out);
  });

  test(
    "test_installs_every_harness_and_is_idempotent",
    { skip: "shell-only: drives install.sh runtime staging/swap, ~/.local/bin symlinks, fake harness CLIs logging argv on PATH, and adapters/*/install.sh side effects (pi/claude/agy/opencode); port/ has no TS installer (port/adapters are runtime hooks, not installers). Only the embedded skill-manager catalog-smoke slice is portable and is ported above as test_skill_manager_catalog_smoke_portable_slice." },
    () => { /* skipped: see reason above */ },
  );

  test(
    "test_auto_mode_only_installs_harnesses_on_path",
    { skip: "shell-only: auto harness selection is install.sh's `command -v` PATH detection against fake harness CLIs; no TS equivalent exists in port/src/skill_manager or port/adapters." },
    () => { /* skipped: see reason above */ },
  );

  test(
    "test_rejects_unknown_harness",
    { skip: "shell-only: --harnesses name validation and exit code 2 live in install.sh's argument parsing; port/ has no installer arg parser to port to." },
    () => { /* skipped: see reason above */ },
  );

  test(
    "test_install_and_uninstall_reject_traversal_and_glob_harnesses",
    { skip: "shell-only: traversal (`..`) and glob (`*`) harness rejection in both install.sh and uninstall.sh is shell argument validation; no TS installer exists in port/." },
    () => { /* skipped: see reason above */ },
  );

  test(
    "test_one_failing_harness_does_not_block_others",
    { skip: "shell-only: per-harness failure isolation is install.sh's installer loop over adapters/*/install.sh with a fake failing `claude` CLI on PATH (fail_on=validate); shell-only behavior with no TS equivalent." },
    () => { /* skipped: see reason above */ },
  );

  test(
    "test_partial_then_full_uninstall",
    { skip: "shell-only: uninstall.sh partial/full lifecycle (adapter removal, runtime + CLI symlink deletion, preservation of user skills and skill-manager state under a temp HOME); port/ has no TS uninstaller." },
    () => { /* skipped: see reason above */ },
  );

  test(
    "test_adapter_installer_refuses_without_runtime",
    { skip: "shell-only: adapters/claude/install.sh's 'runtime missing' guard runs the shell adapter installer directly; port/adapters/claude/*.ts are session/monitor hooks with no installer entry point." },
    () => { /* skipped: see reason above */ },
  );
});
