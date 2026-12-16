import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  lab,
  ready,
  parse,
  derivedFailureTitles,
  type DiagRecord,
} from "./util.ts";
import { defs } from "../src/registry.ts";

// 8.1 plumbing: `--no-extensions` must reach the managed daemon
// worker (kernel-only load there, not just standalone), and
// AGENT_BUS_NO_EXTENSIONS=1 is an env fallback for the prescan.

const statusOut = z.object({
  extensions: z.array(
    z.looseObject({
      name: z.string(),
      kind: z.string(),
      state: z.string(),
      reason: z.string().optional(),
      capabilities: z.array(z.string()),
    }),
  ),
  commands: z.number(),
});

function freshHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "noext-home-")));
  chmodSync(home, 0o700);
  return home;
}

function assertKernelOnly(data: unknown) {
  const payload = statusOut.parse(data);
  const kernelCount = defs.filter((d) => d.owner === "kernel").length;
  // builtin:views and builtin:harness-* own no defs but register in the
  // loader, so the kernel-only report lists them (disabled) alongside
  // def owners.
  const builtinNames = [
    ...new Set(
      defs
        .filter((d) => d.owner.startsWith("builtin:"))
        .map((d) => d.owner),
    ),
    "builtin:views",
    "builtin:harness-pi",
    "builtin:harness-claude",
    "builtin:harness-opencode",
    "builtin:harness-agy",
  ].sort();
  assert.equal(payload.commands, kernelCount, "commands must be kernel set");
  assert.deepEqual(
    payload.extensions.map((e) => e.name).sort(),
    builtinNames,
  );
  for (const e of payload.extensions) {
    assert.equal(e.kind, "builtin", e.name);
    assert.equal(e.state, "disabled", e.name);
    assert.match(e.reason ?? "", /kernel only/, e.name);
  }
}

test("standalone: AGENT_BUS_NO_EXTENSIONS=1 status is kernel-only", () => {
  const home = freshHome();
  const { args } = lab("standalone");
  // Spawned directly so the env (not argv) is what sets the prescan
  // flag; under AIRLOCK_TEST_NO_EXTENSIONS=1 util.args() also injects
  // argv, which masks the env path in that diagnostic run only.
  const r = spawnSync(process.execPath, args("op", "extensions", "status"), {
    encoding: "utf8",
    timeout: 15000,
    env: {
      ...process.env,
      AGENT_BUS_TS_HOME: home,
      AGENT_BUS_NO_EXTENSIONS: "1",
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assertKernelOnly(parse(r.stdout));
});

test("managed: daemon start --no-extensions loads kernel-only", async (t) => {
  const home = freshHome();
  process.env["AGENT_BUS_TS_HOME"] = home;
  const mlab = lab("managed");
  const d = mlab.child("op", "daemon", "start", "--no-extensions");
  t.after(() => d.kill());
  await ready(d);
  // Front door never loads in managed mode: this status is the
  // daemon worker's own load report over RPC.
  assertKernelOnly(mlab.call("op", "extensions", "status"));
});

// 8.1 signature allowlist: kernel-only diagnostic failures are
// either registry-derived at util.run() (see util.ts) or one of
// the categorized structural exceptions below. The union
// (derived ∪ exceptions) is asserted against a measured
// diagnostic run: underived titles fail hard; overderived is
// allowed only for the two TOLERATED stale-ticket timing titles
// below (union semantics — a title may sit on both sides).
// Categories (coordinator pin):
// MCP-payload (stdio transport assertions, no util refusal),
// expected-refusal (scenario subject is a refusal/content),
// daemon-RPC-indirect (failure via daemon RPC, not CLI refusal).
// Direct-spawn titles are NOT excepted: TestContext-frame
// attribution derives their refusals exactly.
const EXCEPTIONS: Record<string, { category: string; rationale: string }> = {
  // MCP-payload: stdio transport assertions fail on payload
  // shape, never surfacing a util.run refusal
  "ack drift does not block legacy-zero recovery send; discovery fails closed": {
    category: "MCP-payload",
    rationale: "MCP discovery payload assertion, no util refusal",
  },
  "managed MCP: legacy-zero start send succeeds (list stays describe-gated)": {
    category: "MCP-payload",
    rationale: "MCP list/send payload assertion, no util refusal",
  },
  "ticket-37 Q4: owner-kind MCP omits and refuses tasks_verify; session MCP admits it": {
    category: "MCP-payload",
    rationale: "tools/list shape assertion, no util refusal",
  },
  // expected-refusal: the scenario subject is a refusal or
  // load-report content the kernel-only bus cannot produce
  "ext fixtures in standalone mode": {
    category: "expected-refusal",
    rationale: "asserts extension load report entries kernel-only omits",
  },
  "ext fixtures in managed mode": {
    category: "expected-refusal",
    rationale: "asserts extension load report entries kernel-only omits",
  },
  "extensions front door + status, standalone then managed": {
    category: "expected-refusal",
    rationale: "asserts loaded-extension status content kernel-only lacks",
  },
  "notify fixture, standalone": {
    category: "expected-refusal",
    rationale: "asserts extension notify delivery kernel-only cannot emit",
  },
  "notify fixture, managed": {
    category: "expected-refusal",
    rationale: "asserts extension notify delivery kernel-only cannot emit",
  },
  "access-throws fixture cannot break describe/status/tools-list (standalone)": {
    category: "expected-refusal",
    rationale: "asserts extension load-report skip kernel-only omits",
  },
  "access-throws fixture cannot break managed describe/status (daemon)": {
    category: "expected-refusal",
    rationale: "asserts extension load-report skip kernel-only omits",
  },
  "extensions local group executes no factories; status does (tier1b#3)": {
    category: "expected-refusal",
    rationale: "asserts staged-factory execution marker kernel-only never loads",
  },
  "disabled-builtin collision refused whole-load, other exts load (C1)": {
    category: "expected-refusal",
    rationale: "asserts extension load-report skip kernel-only omits",
  },
  "external mcp metadata refused at load (C1)": {
    category: "expected-refusal",
    rationale: "asserts extension load-report skip kernel-only omits",
  },
  // daemon-RPC-indirect: failure surfaces via daemon RPC reply
  // or scenario state, not a CLI unsupported refusal
  "publish drift: trip clears source, held refuses, rebind reverts": {
    category: "daemon-RPC-indirect",
    rationale:
      "publish RPC fails stale-ticket under kernel-only grants (timing-borderline; also TOLERATED)",
  },
  "managed projection synthetic-only, closed without active Follow, independent metadata": {
    category: "daemon-RPC-indirect",
    rationale:
      "projection/publish RPC fails stale-ticket kernel-only (timing-borderline; also TOLERATED)",
  },
  "restart drops a leader whose holder is dead": {
    category: "daemon-RPC-indirect",
    rationale: "leader RPC refuses inside generation scenario",
  },
  "pack-sources absent grants nothing; hardlink refused (35)": {
    category: "daemon-RPC-indirect",
    rationale: "pack-source refusal asserted via daemon reply content",
  },
  "pack-sources symlink spellings refused (35 residuals)": {
    category: "daemon-RPC-indirect",
    rationale: "pack-source refusal asserted via daemon reply content",
  },
  "managed service checks mode before scope and restricts adapter inbox to reads": {
    category: "daemon-RPC-indirect",
    rationale: "mode/scope deep-equal over daemon replies differs",
  },
  "committed hint survives crash and spool is bounded metadata": {
    category: "daemon-RPC-indirect",
    rationale: "managed daemon child already gone kernel-only; kill signal null",
  },
  "crossed Unix socket sends no business operation, disabled managed routes": {
    category: "daemon-RPC-indirect",
    rationale: "claim RPC refuses inside crossed-socket scenario",
  },
  "staged native hooks, stat-only relay, generation revoke": {
    category: "daemon-RPC-indirect",
    rationale: "relay operation fails inside staged-hooks scenario",
  },
  "terminal frames and synthetic independent verification without ACK coupling": {
    category: "daemon-RPC-indirect",
    rationale: "exit-code assertion over daemon-backed scenario",
  },
  "6.2 all four harness extensions disabled: standalone + managed messaging still work": {
    category: "expected-refusal",
    rationale: "exercises builtin:messaging send/inbox which --no-extensions disables",
  },
  "6.2 one host disabled (-builtin:harness-claude): other three remain loaded": {
    category: "expected-refusal",
    rationale: "asserts builtin:harness-{pi,opencode,agy} loaded, which --no-extensions disables",
  },
  "6.2 & 6.3 end-to-end installed-package canary promotion, version revert, drift revert, and unaffected managed mail": {
    category: "expected-refusal",
    rationale: "promotes builtin:harness-* real-source grants, which --no-extensions disables",
  },
};

// Sanctioned timing-tolerated titles (coordinator ruling): in
// these scenarios the nap(1050) hub-reserve ticket timing under
// kernel-only can align so the title PASSES the diagnostic run
// while a refusal was still recorded (overderived), or fail as
// usual. Overderived is allowed ONLY for these two; an
// underived failure still fails the signature hard. No timing
// rewrite of the scenarios themselves (separate de-flake).
const TOLERATED = new Set([
  "publish drift: trip clears source, held refuses, rebind reverts",
  "managed projection synthetic-only, closed without active Follow, independent metadata",
]);

const EXCERPT_MAX_LINES = 12;
const EXCERPT_MAX_CHARS = 1500;
const STDERR_MAX_CHARS = 2000;

function diagnosticExcerpt(stdout: string, title: string): string | undefined {
  const lines = stdout.split(/\r?\n/);
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const marker = new RegExp(`^✖ ${escaped} \\(\\d+(?:\\.\\d+)?ms\\)$`);
  const boundary = (line: string) =>
    /^[✔✖ℹ▶] /.test(line) || /^test at /.test(line) || /^(?:file:|# )/.test(line);
  for (let i = 0; i < lines.length; i++) {
    if (!marker.test(lines[i] ?? "")) continue;
    const block = [lines[i] ?? ""];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j] ?? "";
      if (boundary(line)) break;
      block.push(line);
    }
    while (block.length > 1 && (block.at(-1) ?? "").trim() === "") block.pop();
    if (block.length === 1) continue;
    let excerpt = block.slice(0, EXCERPT_MAX_LINES).join("\n");
    if (excerpt.length > EXCERPT_MAX_CHARS)
      excerpt = excerpt.slice(0, EXCERPT_MAX_CHARS - 1) + "…";
    return excerpt;
  }
  return undefined;
}

function underivedFailureMessage(
  underived: string[],
  stdout: string,
  stderr: string,
): string {
  if (underived.length === 0) return "underived kernel-only failures";
  const excerpts = underived
    .map((title) => {
      const excerpt = diagnosticExcerpt(stdout, title);
      return `[${title}]\n${
        excerpt ?? "(no diagnostic excerpt found in child stdout for this title)"
      }`;
    })
    .join("\n\n");
  const tail =
    stderr.length > STDERR_MAX_CHARS
      ? stderr.slice(-STDERR_MAX_CHARS)
      : stderr;
  return (
    "underived kernel-only failures: " +
    JSON.stringify(underived) +
    "\n\n" +
    excerpts +
    "\n\nchild.stderr tail:\n" +
    (tail || "(empty)")
  );
}

const diagRecord = z.object({
  title: z.string(),
  action: z.string(),
  owner: z.string(),
  refused: z.boolean(),
});

test(
  "8.1 signature: derived + exceptions == measured kernel-only failures",
  { skip: process.env["AIRLOCK_TEST_DIAGNOSTIC_CHILD"] === "1" },
  () => {
    const log = join(
      realpathSync(mkdtempSync(join(tmpdir(), "diaglog-"))),
      "records.jsonl",
    );
    const files = readdirSync("tests")
      .filter((f) => f.endsWith(".test.ts"))
      .sort()
      .map((f) => join("tests", f));
    // The test runner marks worker processes via NODE_TEST_CONTEXT;
    // a nested --test inheriting it refuses to run files at all.
    const env = { ...process.env };
    delete env["NODE_TEST_CONTEXT"];
    const child = spawnSync(
      process.execPath,
      ["--test", "--test-concurrency=2", ...files],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 1800000,
        maxBuffer: 67108864,
        env: {
          ...env,
          AIRLOCK_TEST_NO_EXTENSIONS: "1",
          AIRLOCK_TEST_DIAG_LOG: log,
          AIRLOCK_TEST_DIAGNOSTIC_CHILD: "1",
        },
      },
    );
    assert.equal(
      child.status,
      1,
      "diagnostic leg must fail: " +
        String(child.error?.message ?? "") +
        " stderr=" +
        (child.stderr ?? "").slice(0, 300),
    );
    const measured = new Set<string>();
    for (const line of (child.stdout ?? "").split("\n")) {
      const m = /^✖ (.+?) \(\d+(?:\.\d+)?ms\)$/.exec(line.trim());
      const title = m?.[1];
      if (title && title !== "failing tests:") measured.add(title);
    }
    const records: DiagRecord[] = readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => diagRecord.parse(JSON.parse(l)));
    const derived = derivedFailureTitles(records);
    const exceptions = Object.keys(EXCEPTIONS).sort();
    const expected = [...new Set([...derived, ...exceptions])].sort();
    const underived = [...measured].filter((t) => !expected.includes(t));
    const overderived = expected.filter((t) => !measured.has(t));
    assert.deepEqual(
      underived,
      [],
      underivedFailureMessage(
        underived,
        child.stdout ?? "",
        child.stderr ?? "",
      ),
    );
    assert.deepEqual(
      overderived.filter((t) => !TOLERATED.has(t)),
      [],
      "overderived beyond tolerated: " + JSON.stringify(overderived),
    );
  },
);
