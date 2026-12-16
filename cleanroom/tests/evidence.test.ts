import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { z } from "zod";

// Task 6.7: evidence/result.json separates PLATFORM/dev-suite evidence
// (platform_runs: OS/arch baseline at a pinned base ref) from per-HARNESS
// acceptance (harness_acceptance: pi/claude/opencode/agy). A passing dev
// suite on one OS is not harness acceptance: platform entries carry no
// verified_versions/rollout and their fixture/privacy/both-mode outcomes
// live under dev_suite, while harness gates stay null until independently
// proven per harness. The strict schemas reject unknown keys at every level
// (e.g. the old flat or `hosts` shapes).
const counts = z.strictObject({
  tests: z.int().nonnegative(),
  pass: z.int().nonnegative(),
  fail: z.int().nonnegative(),
  cancelled: z.int().nonnegative(),
  skipped: z.int().nonnegative(),
  todo: z.int().nonnegative(),
});
const bothModes = z.strictObject({
  standalone: z.enum(["pass", "fail", "not-run"]),
  managed: z.enum(["pass", "fail", "not-run"]),
});
// Structured-or-null: null means no transcript-corpus sweep has run; a
// present sweep must keep its counts internally consistent (checked below).
const sweepCounts = z.strictObject({
  files: z.int().nonnegative(),
  records: z.int().nonnegative(),
  failures: z.int().nonnegative(),
});
const devSuite = z.strictObject({
  fixture_pass: z.boolean().nullable(),
  sweep_counts: sweepCounts.nullable(),
  privacy_pass: z.boolean().nullable(),
  both_mode_runs: bothModes.nullable(),
});
const platformRun = z.strictObject({
  platform: z.string().min(1),
  evidence_scope: z.literal("platform-dev-suite"),
  base_ref: z.string().min(1).nullable(),
  tests: counts.nullable(),
  strict_ts_files: z.int().nonnegative().nullable(),
  linux_smoke: z.enum(["deferred", "not-applicable", "pass", "fail"]),
  dev_suite: devSuite,
});
const harnessAcceptance = z.strictObject({
  harness: z.enum(["pi", "claude", "opencode", "agy"]),
  rollout: z.enum(["hold", "canary"]),
  verified_versions: z.array(z.string()),
  fixture_pass: z.boolean().nullable(),
  sweep_counts: sweepCounts.nullable(),
  privacy_pass: z.boolean().nullable(),
  both_mode_runs: bothModes.nullable(),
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
  platform_runs: z.array(platformRun),
  harness_acceptance: z.array(harnessAcceptance),
});

const raw: unknown = JSON.parse(
  readFileSync(new URL("../evidence/result.json", import.meta.url), "utf8"),
);
const evidence = result.parse(raw);

function assertVerifiedGates(harness: z.infer<typeof harnessAcceptance>) {
  // A non-empty verified set requires fixture pass, privacy pass, a real
  // sweep, and passing runs in both modes for that harness.
  if (harness.verified_versions.length > 0) {
    assert.equal(harness.fixture_pass, true, harness.harness);
    assert.equal(harness.privacy_pass, true, harness.harness);
    assert.notEqual(harness.sweep_counts, null, harness.harness);
    assert.equal(harness.both_mode_runs?.standalone, "pass", harness.harness);
    assert.equal(harness.both_mode_runs?.managed, "pass", harness.harness);
  }
}

function assertSweepConsistent(
  sweep: z.infer<typeof sweepCounts> | null,
  label: string,
) {
  if (!sweep) return;
  assert.ok(
    sweep.failures <= sweep.records,
    `${label}: sweep failures ${sweep.failures} exceed records ${sweep.records}`,
  );
}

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

test("evidence/result.json platform runs are dev-suite baseline only (6.7)", () => {
  assert.equal(evidence.platform_runs.length, 2);
  const darwin = evidence.platform_runs.find(
    (p) => p.platform === "darwin-arm64",
  );
  assert.ok(darwin);
  const linux = evidence.platform_runs.find(
    (p) => p.platform === "linux-x86_64",
  );
  assert.ok(linux);

  // macOS dev host: check+tests actually run at the recorded base ref.
  // This is platform/dev-suite evidence (146/146 both-mode dev suite), not
  // per-harness acceptance; the synthetic privacy canary in the dev suite
  // likewise proves nothing about any real harness.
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
  assert.equal(darwin.linux_smoke, "not-applicable");
  assert.equal(darwin.dev_suite.fixture_pass, true);
  assert.equal(darwin.dev_suite.privacy_pass, true);
  assert.deepEqual(darwin.dev_suite.both_mode_runs, {
    standalone: "pass",
    managed: "pass",
  });

  // Linux smoke is deferred/not-run: no counts may be claimed for it.
  assert.equal(linux.linux_smoke, "deferred");
  assert.equal(linux.base_ref, null);
  assert.equal(linux.tests, null);
  assert.equal(linux.strict_ts_files, null);
  assert.equal(linux.dev_suite.fixture_pass, null);
  assert.equal(linux.dev_suite.privacy_pass, null);
  assert.equal(linux.dev_suite.both_mode_runs, null);

  for (const platform of evidence.platform_runs) {
    // Labelled platform evidence, never harness acceptance: the strict
    // schema already forbids these keys here, and no platform entry may
    // claim verified harness versions or a rollout state.
    assert.equal(platform.evidence_scope, "platform-dev-suite", platform.platform);
    assert.ok(!("verified_versions" in platform), platform.platform);
    assert.ok(!("rollout" in platform), platform.platform);
    assert.ok(!("fixture_pass" in platform), platform.platform);
    assert.ok(!("privacy_pass" in platform), platform.platform);
    assert.ok(!("both_mode_runs" in platform), platform.platform);
    // Test counts and strict-file counts are present or absent together,
    // and a present count set must sum to its total.
    assert.equal(
      platform.tests === null,
      platform.strict_ts_files === null,
      platform.platform,
    );
    if (platform.tests) {
      const t = platform.tests;
      assert.equal(
        t.pass + t.fail + t.cancelled + t.skipped + t.todo,
        t.tests,
        platform.platform,
      );
    }
    assertSweepConsistent(platform.dev_suite.sweep_counts, platform.platform);
  }
});

test("evidence/result.json per-harness acceptance states (6.2-6.7)", () => {
  assert.deepEqual(
    evidence.harness_acceptance.map((h) => h.harness),
    ["pi", "claude", "opencode", "agy"],
  );
  const byHost = Object.fromEntries(
    evidence.harness_acceptance.map((h) => [h.harness, h]),
  );

  // pi, claude, and opencode passed real-host canary acceptance on macOS
  for (const name of ["pi", "claude", "opencode"] as const) {
    const h = byHost[name];
    assert.ok(h, name);
    assert.equal(h.rollout, "canary", name);
    assert.ok(h.verified_versions.length > 0, name);
    assert.equal(h.fixture_pass, true, name);
    assert.notEqual(h.sweep_counts, null, name);
    assert.equal(h.privacy_pass, true, name);
    assert.deepEqual(
      h.both_mode_runs,
      { standalone: "pass", managed: "pass" },
      name,
    );
  }

  // agy MUST ship unverified at hold until tickets 17 and 28 complete (task 6.6).
  const agy = byHost["agy"];
  assert.ok(agy);
  assert.equal(agy.rollout, "hold");
  assert.deepEqual(agy.verified_versions, []);
  assert.equal(agy.fixture_pass, null);
  assert.equal(agy.sweep_counts, null);
  assert.equal(agy.privacy_pass, null);
  assert.equal(agy.both_mode_runs, null);

  for (const harness of evidence.harness_acceptance) {
    assertSweepConsistent(harness.sweep_counts, harness.harness);
    assertVerifiedGates(harness);
    if (harness.rollout === "canary")
      assert.ok(harness.verified_versions.length > 0, harness.harness);
  }
});
