/** Static security/audit hygiene and sandbox-permission checks for agent-bus.
 * Mechanical port of tests/test_audit_hygiene.py to node:test.
 * Adaptations (Python AST -> TS source scans, same scenario/intent):
 * - Python import AST walk -> import/export-from specifier scan over all port/src TS files:
 *   every specifier must be a `node:` builtin or relative; forbidden network builtins denied.
 * - shell=True/eval/os.system AST walk -> text scan for `shell: true`, eval(, .system(, .popen(.
 * - skill-manager scoping AST walk -> COMMAND_IDS/_COMMANDS allowlist (same exports) plus:
 *   only skill_manager/commands.ts imports node:child_process; no skill_manager file imports
 *   bus-core modules via "../"; no bus-core file statically imports skill_manager.
 * - adapters JS/TS scan and bus-root permission/symlink tests ported directly
 *   (PermissionError -> Error matching /symlink/). */

import assert from "node:assert/strict";
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { ensure_root } from "../src/paths.ts";
import { COMMAND_IDS, _COMMANDS } from "../src/skill_manager/commands.ts";

const PORT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPO_ROOT = path.resolve(PORT_ROOT, "..");
const SRC_DIR = path.join(PORT_ROOT, "src");
const ADAPTERS_DIR = path.join(REPO_ROOT, "adapters");
const SKILL_MANAGER_DIR = path.join(SRC_DIR, "skill_manager");

const EXPECTED_SKILL_COMMAND_IDS = new Set(
  ["git-init", "git-remote", "git-fetch", "git-checkout", "npm-pack", "skills-add"],
);

// TS equivalents of the Python forbidden network modules.
const FORBIDDEN_TS_MODULES = new Set([
  "http", "https", "net", "tls", "dgram", "dns",
  "node:http", "node:https", "node:net", "node:tls", "node:dgram", "node:dns",
]);

const FORBIDDEN_JS_PATTERNS: RegExp[] = [
  /from\s+["'](?:node:)?(?:http|https|net|tls|dgram|dns)["']/,
  /require\(["'](?:node:)?(?:http|https|net|tls|dgram|dns)["']\)/,
  /\bfetch\s*\(/,
  /\bexecSync\s*\(/,
  /\bchild_process\b.*\bexec\b(?!File)/,
];

function walk(dir: string, suffixes: string[]): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, suffixes));
    else if (suffixes.some((s) => entry.name.endsWith(s))) out.push(full);
  }
  return out.sort();
}

function tsFiles(): string[] {
  return walk(SRC_DIR, [".ts"]);
}

function importSpecifiers(text: string): string[] {
  const specs: string[] = [];
  const re = /(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const spec = m[1] ?? m[2];
    if (spec !== undefined) specs.push(spec);
  }
  return specs;
}

describe("AuditHygieneTests", () => {
  function _ts_files(): string[] {
    return tsFiles();
  }

  test("test_zero_network_or_third_party_python_imports", () => {
    const stdlib = new Set(builtinModules);
    for (const file of _ts_files()) {
      const text = fs.readFileSync(file, "utf8");
      for (const spec of importSpecifiers(text)) {
        assert.ok(!FORBIDDEN_TS_MODULES.has(spec), `Forbidden network import in ${file}: ${spec}`);
        const ok = spec.startsWith("./") || spec.startsWith("../") || stdlib.has(spec) || stdlib.has(spec.replace(/^node:/, ""));
        assert.ok(ok, `Non-stdlib/third-party import in ${file}: ${spec}`);
      }
    }
  });

  test("test_zero_shell_true_or_eval_in_python", () => {
    for (const file of _ts_files()) {
      const text = fs.readFileSync(file, "utf8");
      assert.ok(!/shell:\s*true\b/.test(text), `shell:true forbidden in ${file}`);
      assert.ok(!/\beval\s*\(/.test(text), `eval() forbidden in ${file}`);
      assert.ok(!/\.system\s*\(/.test(text), `.system() forbidden in ${file}`);
      assert.ok(!/\.popen\s*\(/.test(text), `.popen() forbidden in ${file}`);
    }
  });

  test("test_skill_manager_subprocesses_are_scoped_and_allowlisted", () => {
    assert.deepEqual(new Set(COMMAND_IDS), EXPECTED_SKILL_COMMAND_IDS);
    assert.deepEqual(
      new Set(Object.values(_COMMANDS).map((c) => c.executable)),
      new Set(["git", "npm", "skills"]),
    );

    const commandFile = path.join(SKILL_MANAGER_DIR, "commands.ts");
    for (const file of _ts_files()) {
      const text = fs.readFileSync(file, "utf8");
      const specs = importSpecifiers(text);
      const inManager = file.startsWith(SKILL_MANAGER_DIR + path.sep);
      if (inManager) {
        assert.ok(
          !specs.some((s) => s.startsWith("../")),
          `skill-manager imports bus-core state: ${file}`,
        );
        if (specs.includes("node:child_process")) {
          assert.equal(file, commandFile, `subprocess import escaped adapter boundary: ${file}`);
        }
      } else {
        assert.ok(
          !specs.some((s) => s.includes("skill_manager")),
          `bus core depends on skill-manager: ${file}`,
        );
      }
    }
  });

  test("test_zero_network_or_shell_exec_in_js_ts_adapters", () => {
    const adapterFiles = [
      ...walk(ADAPTERS_DIR, [".ts"]),
      ...walk(ADAPTERS_DIR, [".js"]),
    ];
    assert.ok(adapterFiles.length >= 2);
    for (const file of adapterFiles) {
      const text = fs.readFileSync(file, "utf8");
      for (const pat of FORBIDDEN_JS_PATTERNS) {
        assert.equal(pat.test(text), false, `Forbidden pattern ${pat.source} found in ${file}`);
      }
    }
  });

  test("test_bus_root_permissions_and_symlink_rejection", () => {
    const td = fs.mkdtempSync(path.join(os.tmpdir(), "ab-audit-"));
    try {
      const root = path.join(td, "bus");
      const ensured = ensure_root(root);
      assert.equal(fs.lstatSync(ensured).mode & 0o7777, 0o700);
      assert.equal(fs.lstatSync(path.join(ensured, "spools")).mode & 0o7777, 0o700);
      assert.equal(fs.lstatSync(path.join(ensured, "artifacts")).mode & 0o7777, 0o700);

      const link = path.join(td, "evil-link");
      fs.symlinkSync(root, link);
      assert.throws(() => ensure_root(link), /symlink/);
    } finally {
      fs.rmSync(td, { recursive: true, force: true });
    }
  });
});
