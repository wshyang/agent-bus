/** Tests for skill-manager's data-only JSON catalog. Port of tests/test_skill_catalog.py (1:1). */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { load_catalog, parse_definition } from "../src/skill_manager/catalog.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SKILL_DEFINITIONS = path.join(REPO_ROOT, "skill-definitions");

const VALID: Record<string, unknown> = {
  schema_version: 1,
  id: "sample-skill",
  name: "Sample Skill",
  description: "A test skill.",
  source: { type: "git", repo: "https://example.invalid/skills.git", ref: "a".repeat(40) },
  targets: ["claude", "pi"],
};

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-catalog-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("SkillCatalogTests", () => {
  test("test_parses_valid_definition", () => {
    const definition = parse_definition(VALID);
    assert.equal(definition.id, "sample-skill");
    assert.equal(definition.source["ref"], "a".repeat(40));
    assert.deepEqual([...definition.targets], ["claude", "pi"]);
    assert.equal(definition.install_mode, "skill");
  });

  test("test_rejects_unknown_adapter_and_harness", () => {
    const data = { ...VALID, source: { type: "shell", command: "whoami" } };
    assert.throws(() => parse_definition(data), /unknown source adapter/);
    const data2 = { ...VALID, targets: ["unsupported"] };
    assert.throws(() => parse_definition(data2), /unknown harness targets/);
  });

  test("test_rejects_command_fields_and_unsafe_subpaths", () => {
    const src = VALID["source"] as Record<string, string>;
    const data = { ...VALID, source: { ...src, command: "echo unsafe" } };
    assert.throws(() => parse_definition(data), /unsupported fields: command/);
    const data2 = { ...VALID, source: { type: "local", path: "./skills", subpath: "../../outside" } };
    assert.throws(() => parse_definition(data2), /cannot escape/);
  });

  test("test_rejects_full_plugin_for_non_marketplace_source", () => {
    assert.throws(() => parse_definition({ ...VALID, install_mode: "full-plugin" }), /only valid for marketplace/);
  });

  test("test_validates_source_pins_and_provider_values", () => {
    const src = VALID["source"] as Record<string, string>;
    assert.throws(
      () => parse_definition({ ...VALID, source: { ...src, ref: "main" } }),
      /full 40- or 64-character commit SHA/,
    );
    const npm = { ...VALID, source: { type: "npm", package: "skill-pack", version: "1.2.3" } };
    assert.equal(parse_definition(npm).source["version"], "1.2.3");
    const npmSrc = npm.source as Record<string, string>;
    assert.throws(
      () => parse_definition({ ...npm, source: { ...npmSrc, version: "latest" } }),
      /exact semantic version/,
    );
    const market = {
      ...VALID,
      source: {
        type: "marketplace", provider: "claude-code", marketplace: "ecc",
        plugin: "ecc", skill: "rust-reviewer", version: "2.2.3",
      },
      install_mode: "full-plugin",
    };
    assert.equal(parse_definition(market).source["version"], "2.2.3");
    const marketSrc = market.source as Record<string, string>;
    assert.throws(
      () => parse_definition({ ...market, source: { ...marketSrc, provider: "unknown" } }),
      /unsupported marketplace provider/,
    );
    const cliSource = {
      type: "skills-cli", repository: "https://example.invalid/skills.git",
      skill: "sample-skill", content_sha256: "b".repeat(64),
    };
    assert.equal(parse_definition({ ...VALID, source: cliSource }).source["content_sha256"], "b".repeat(64));
    assert.throws(
      () => parse_definition({ ...VALID, source: { ...cliSource, content_sha256: "mutable-ref" } }),
      /content_sha256/,
    );
  });

  test("test_resolves_harness_specific_source_overrides", () => {
    const local = { type: "local", path: "~/Downloads/agent-harness-config/.claude/skills/agent-team-protocol" };
    const definition = parse_definition({ ...VALID, target_sources: { claude: local } });
    assert.deepEqual(definition.source_for("claude"), local);
    assert.deepEqual(definition.source_for("pi"), definition.source);
    assert.throws(
      () => parse_definition({ ...VALID, target_sources: { agy: local } }),
      /unsupported target/,
    );
    const unsafe = { ...VALID, target_sources: { claude: { ...local, command: "unsafe" } } };
    assert.throws(() => parse_definition(unsafe), /unsupported fields: command/);
  });

  test("test_rejects_terminal_controls_and_local_path_traversal", () => {
    assert.throws(
      () => parse_definition({ ...VALID, description: "unsafe\u202e name" }),
      /printable string/,
    );
    const local = { ...VALID, source: { type: "local", path: "../outside" } };
    assert.throws(() => parse_definition(local), /without parent traversal/);
  });

  test("test_load_reports_bad_files_and_duplicate_ids_without_hiding_other_entries", (t) => {
    const root = tmpDir(t);
    fs.writeFileSync(path.join(root, "one.json"), JSON.stringify(VALID));
    fs.writeFileSync(path.join(root, "two.json"), JSON.stringify(VALID));
    fs.writeFileSync(path.join(root, "bad.json"), "{bad json");
    const other = { ...VALID, id: "other-skill" };
    fs.writeFileSync(path.join(root, "other.json"), JSON.stringify(other));

    const [definitions, issues] = load_catalog(root);
    assert.deepEqual(definitions.map((item) => item.id), ["other-skill"]);
    assert.equal(issues.filter((item) => item.message.includes("duplicate skill id")).length, 2);
    assert.ok(issues.some((item) => item.message.includes("invalid JSON")));
  });

  test("test_rejects_duplicate_json_keys_and_symlink_definitions", (t) => {
    const base = tmpDir(t);
    const root = path.join(base, "catalog");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "duplicate.json"), '{"id":"a","id":"b"}');
    const target = path.join(base, "target.json");
    fs.writeFileSync(target, JSON.stringify(VALID));
    fs.symlinkSync(target, path.join(root, "linked.json"));
    const [definitions, issues] = load_catalog(root);
    assert.deepEqual(definitions, []);
    assert.ok(issues.some((item) => item.message.includes("duplicate JSON key")));
    assert.ok(issues.some((item) => item.message.includes("must not be symlinks")));
  });

  test("test_reports_deep_json_and_fifo_without_hanging", (t) => {
    const root = tmpDir(t);
    fs.writeFileSync(path.join(root, "deep.json"), '{"nested":'.repeat(2000) + "0" + "}".repeat(2000));
    let hasFifo = false;
    try {
      execFileSync("mkfifo", [path.join(root, "fifo.json")]);
      hasFifo = true;
    } catch { /* mkfifo unavailable */ }
    // Python mocks json.loads RecursionError; TS parser has a real depth cap (500),
    // so the 2000-deep file triggers the same "nesting is too deep" issue for real.
    const [definitions, issues] = load_catalog(root);
    assert.deepEqual(definitions, []);
    assert.ok(issues.some((item) => item.message.includes("nesting is too deep")));
    if (hasFifo) {
      assert.ok(issues.some((item) => item.message.includes("regular file")));
    }
  });

  test("test_reports_oversized_definitions", (t) => {
    const root = tmpDir(t);
    fs.writeFileSync(path.join(root, "large.json"), Buffer.alloc(1024 * 1024 + 1, 0x20));
    const [definitions, issues] = load_catalog(root);
    assert.deepEqual(definitions, []);
    assert.ok(issues.some((item) => item.message.includes("exceeds")));
  });

  test("test_seeded_catalog_covers_common_and_audit_skills", () => {
    const [definitions, issues] = load_catalog(SKILL_DEFINITIONS);
    const byId = new Map(definitions.map((item) => [item.id, item]));
    const expected = new Set([
      "agent-bus", "agent-team-protocol", "ponytail", "openspec-propose", "openspec-apply-change",
      "gitnexus-cli", "gitnexus-debugging", "gitnexus-review", "greenfield-verify", "greenfield-implement",
      "rust-patterns", "rust-testing", "security-review", "modularity-review", "balanced-coupling",
      "modularity-document", "improve-codebase-architecture", "adversarial-review", "ecc-rust-reviewer-plugin", "wayfinder",
    ]);
    assert.deepEqual(issues, []);
    assert.deepEqual(new Set(byId.keys()), expected);
    assert.deepEqual(byId.get("openspec-propose")?.source, {
      type: "skills-cli", repository: "https://github.com/Fission-AI/OpenSpec",
      skill: "openspec-propose",
      content_sha256: "285fc9bc0d24b02354d8cd4a26c71484c32bac696c4761984423ff00fac452e3",
    });
    assert.deepEqual(byId.get("openspec-apply-change")?.source, {
      type: "skills-cli", repository: "https://github.com/Fission-AI/OpenSpec",
      skill: "openspec-apply-change",
      content_sha256: "807c86b9dd30944103ce7bbaaeb426241540fc465fd890c9ada3e8d6cbc384ff",
    });
    const plugin = byId.get("ecc-rust-reviewer-plugin");
    assert.ok(plugin);
    assert.equal(plugin.install_mode, "full-plugin");
    assert.deepEqual([...plugin.targets], ["claude"]);
    assert.ok(plugin.description.includes("agent"));
    assert.ok(!byId.has("rust-reviewer"));
  });
});
