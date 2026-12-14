import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { z } from "zod";

// Task 6.7: evidence/result.json carries per-host entries, not the old flat
// rollout / installed_harness_versions_verified / tests fields. The strict
// schemas below reject any unknown (e.g. flat) key at every level.
const counts = z.strictObject({
  tests: z.int().nonnegative(),
  pass: z.int().nonnegative(),
  fail: z.int().nonnegative(),
  cancelled: z.int().nonnegative(),
  skipped: z.int().nonnegative(),
  todo: z.int().nonnegative(),
});
const hostEntry = z.strictObject({
  host: z.string().min(1),
  base_ref: z.string().min(1).nullable(),
  verified_versions: z.array(z.string()),
  fixture_pass: z.boolean().nullable(),
  sweep_counts: z.null(),
  privacy_pass: z.boolean().nullable(),
  rollout: z.enum(["hold", "canary"]),
  both_mode_runs: z
    .strictObject({
      standalone: z.enum(["pass", "fail", "not-run"]),
      managed: z.enum(["pass", "fail", "not-run"]),
    })
    .nullable(),
  linux_smoke: z.enum(["deferred", "not-applicable", "pass", "fail"]),
  tests: counts.nullable(),
  strict_ts_files: z.int().nonnegative().nullable(),
});
const result = z.strictObject({
  change: z.string().min(1),
  source_version: z.int().nonnegative(),
  contract: z.strictObject({
    capabilities: z.int().nonnegative(),
    requirements: z.int().nonnegative(),
    scenarios: z.int().nonnegative(),
  }),
  strict_openspec: z.boolean(),
  legacy_observed: z.boolean(),
  synthetic_evidence: z.strictObject({
    tests: counts,
    strict_ts_files: z.int().nonnegative(),
  }),
  hosts: z.array(hostEntry),
});

const raw: unknown = JSON.parse(
  readFileSync(new URL("../evidence/result.json", import.meta.url), "utf8"),
);
const evidence = result.parse(raw);

test("evidence/result.json preserves the synthetic 39/39 gates", () => {
  assert.deepEqual(evidence.synthetic_evidence.tests, {
    tests: 39,
    pass: 39,
    fail: 0,
    cancelled: 0,
    skipped: 0,
    todo: 0,
  });
  assert.equal(evidence.synthetic_evidence.strict_ts_files, 77);
});

test("evidence/result.json per-host entries are honest (6.7)", () => {
  assert.equal(evidence.hosts.length, 2);
  const darwin = evidence.hosts.find((h) => h.host === "darwin-arm64");
  assert.ok(darwin);
  const linux = evidence.hosts.find((h) => h.host === "linux-x86_64");
  assert.ok(linux);

  // macOS dev host: check+tests actually run at the recorded base ref.
  assert.equal(darwin.base_ref, "6281e31dfcbc8a6295463d3ddab53e6a4960413f");
  assert.deepEqual(darwin.tests, {
    tests: 146,
    pass: 146,
    fail: 0,
    cancelled: 0,
    skipped: 0,
    todo: 0,
  });
  assert.equal(darwin.strict_ts_files, 130);
  assert.equal(darwin.fixture_pass, true);
  assert.equal(darwin.privacy_pass, true);
  assert.deepEqual(darwin.both_mode_runs, {
    standalone: "pass",
    managed: "pass",
  });
  assert.equal(darwin.linux_smoke, "not-applicable");

  // Linux smoke is deferred/not-run: no counts may be claimed for it.
  assert.equal(linux.linux_smoke, "deferred");
  assert.equal(linux.base_ref, null);
  assert.equal(linux.tests, null);
  assert.equal(linux.strict_ts_files, null);
  assert.equal(linux.fixture_pass, null);
  assert.equal(linux.privacy_pass, null);
  assert.equal(linux.both_mode_runs, null);

  for (const host of evidence.hosts) {
    // Rollout holds everywhere until per-host acceptance evidence exists.
    assert.equal(host.rollout, "hold", host.host);
    assert.equal(host.sweep_counts, null, host.host);
    // No host may claim verified harness versions it has not proven: a
    // non-empty verified set requires fixture pass, privacy pass, a real
    // sweep, and passing runs in both modes.
    if (host.verified_versions.length > 0) {
      assert.equal(host.fixture_pass, true, host.host);
      assert.equal(host.privacy_pass, true, host.host);
      assert.notEqual(host.sweep_counts, null, host.host);
      assert.equal(host.both_mode_runs?.standalone, "pass", host.host);
      assert.equal(host.both_mode_runs?.managed, "pass", host.host);
    }
  }
});
