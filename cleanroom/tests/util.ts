import { spawnSync, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defs, registry } from "../src/registry.ts";
// Spawned bus processes inherit this: allow running off the pinned
// Linux/Node 24.22.3 runtime for cross-platform tests (see PORTING.md).
process.env["AIRLOCK_ALLOW_UNPINNED_RUNTIME"] ??= "1";
export const cli = join(process.cwd(), "bin/bus.ts");
export const obj = z.record(z.string(), z.unknown());
export function parse(s: string) {
  return obj.parse(JSON.parse(s));
}
export function val(o: ReturnType<typeof parse>, k = "id") {
  return z.string().parse(o[k]);
}
// realpath: storage rejects roots whose path != realpath (e.g. macOS /tmp).
export const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "air-")));

// 8.1 diagnostic recording: every spawned-bus invocation made
// through this harness records {title, action, owner, refused}.
// The title is resolved from the TestContext stack frame (the
// test callback line -> nearest preceding test("...")). Under
// AIRLOCK_TEST_NO_EXTENSIONS=1, run() additionally records
// unexpected refusals (kernel-only bus rejects an invocation the
// test expected to succeed). Derivation (derivedFailureTitles)
// is REFUSAL-RECORD-BASED ONLY: it keys on `refused` alone;
// action/owner are recorded for diagnosis and unused by it. The
// signature assert in no-extensions.test.ts compares derived
// titles (+ categorized exceptions) against measured diagnostic
// failures. AIRLOCK_TEST_DIAG_LOG appends records as JSONL so
// the cross-process diagnostic run can be aggregated.
export interface DiagRecord {
  title: string;
  action: string;
  owner: string;
  refused: boolean;
}
export const diagRecords: DiagRecord[] = [];
const ownerByAction = new Map(defs.map((d) => [d.action, d.owner]));
const formToAction = registry.forms();
const fileLines = new Map<string, string[]>();
export function actionOwner(action: string): string {
  return ownerByAction.get(action) ?? "absent";
}
export function actionOf(tokens: string[]): string {
  const plain = tokens.filter((t) => !t.startsWith("-"));
  const one = plain[0] ?? "",
    second = plain[1] ?? "";
  // Two-word form only for a plain continuation word (values such
  // as ids, JSON payloads, or flag values never extend the form).
  if (/^[a-z][a-z-]*$/.test(second)) {
    const two = formToAction[one + " " + second];
    if (two) return two;
  }
  return formToAction[one] ?? one;
}
function titleAt(file: string, line: number): string {
  let lines = fileLines.get(file);
  if (!lines) {
    if (!existsSync(file)) return "";
    lines = readFileSync(file, "utf8").split("\n");
    fileLines.set(file, lines);
  }
  for (let i = Math.min(line, lines.length) - 1; i >= 0; i--) {
    const t = /^\s*(?:test|it)\("([^"]*)"/.exec(lines[i] ?? "");
    if (t) return t[1] ?? "";
  }
  return "";
}
function frameFileLine(frame: string): [string, number] | null {
  const m =
    /\((.+):(\d+):\d+\)$/.exec(frame.trim()) ??
    /^at (.+):(\d+):\d+$/.exec(frame.trim());
  if (!m) return null;
  return [(m[1] ?? "").replace(/^file:\/\//, ""), Number(m[2])];
}
function callerTitle(): string {
  const frames = (new Error().stack ?? "").split("\n");
  // The test callback frame (TestContext.<anonymous>) IS the test
  // body: its line resolves to the owning test(..) title exactly,
  // regardless of helpers defined between tests.
  for (const frame of frames) {
    if (!frame.includes("TestContext.")) continue;
    const fl = frameFileLine(frame);
    if (fl && fl[0].includes("/tests/") && !fl[0].endsWith("/tests/util.ts")) {
      const title = titleAt(fl[0], fl[1]);
      if (title) return title;
    }
    break;
  }
  // Fallback: first test-file frame with a resolvable title.
  for (const frame of frames) {
    const fl = frameFileLine(frame);
    if (!fl || !fl[0].includes("/tests/") || fl[0].endsWith("/tests/util.ts"))
      continue;
    const title = titleAt(fl[0], fl[1]);
    if (title) return title;
  }
  return "";
}
export function recordInvocation(tokens: string[], refused: boolean) {
  const action = actionOf(tokens),
    title = callerTitle();
  if (!title || !action) return;
  diagRecords.push({ title, action, owner: actionOwner(action), refused });
  const log = process.env["AIRLOCK_TEST_DIAG_LOG"];
  if (log)
    appendFileSync(
      log,
      JSON.stringify({ title, action, owner: actionOwner(action), refused }) +
        "\n",
    );
}
// Titles whose diagnostic failure is explained by a recorded
// unexpected refusal (kernel-only bus rejected an invocation
// the test expected to succeed). Expected refusals
// (status === exit) never derive. action/owner fields on the
// records are diagnostic only and play no part here.
export function derivedFailureTitles(
  records: readonly DiagRecord[] = diagRecords,
): string[] {
  const out = new Set<string>();
  for (const r of records) if (r.refused) out.add(r.title);
  return [...out].sort();
}
const REFUSAL = /unsupported|unknown command|unknown tool|not available/i;
export function lab(mode = "standalone") {
  const dir = temp(),
    root = join(dir, "r"),
    args = (p: string, ...a: string[]) => {
      recordInvocation(a, false);
      return [
        cli,
        "--root",
        root,
        "--profile",
        join(dir, p),
        // Diagnostic harness knob (8.1): spawned buses run kernel-only.
        ...(process.env["AIRLOCK_TEST_NO_EXTENSIONS"] === "1" &&
        !a.includes("--no-extensions")
          ? ["--no-extensions"]
          : []),
        ...a,
      ];
    };
  function run(p: string, a: string[], exit = 0, input = "") {
    const r = spawnSync(process.execPath, args(p, ...a), {
      encoding: "utf8",
      input,
      timeout: 8000,
    });
    // Diagnostic (8.1): record kernel-only refusals before asserting,
    // so the derived failure set can explain measured failures.
    if (
      process.env["AIRLOCK_TEST_NO_EXTENSIONS"] === "1" &&
      r.status !== exit &&
      REFUSAL.test((r.stderr ?? "") + (r.stdout ?? ""))
    )
      recordInvocation(a, true);
    assert.equal(r.status, exit, a.join(" ") + " " + r.stderr);
    assert.equal(exit ? r.stdout : r.stderr, "");
    return parse(exit ? r.stderr : r.stdout);
  }
  function call(p: string, ...a: string[]) {
    return run(p, a);
  }
  function issue(p: string, id: string, role = "dev", project = "lab") {
    return call(
      "op",
      "register",
      id,
      "--pid",
      String(process.pid),
      "--project",
      project,
      "--role",
      role,
      "--alias",
      p,
      "--out",
      join(dir, p),
    );
  }
  const init = call("op", "init", mode);
  const child = (p: string, ...a: string[]) =>
    spawn(process.execPath, args(p, ...a), { stdio: "pipe" });
  return { root, dir, child, call, run, issue, init, args };
}
export function ready(c: ReturnType<typeof spawn>) {
  return new Promise<void>((resolve, reject) => {
    c.stdout?.once("data", (b) =>
      String(b).includes("ready") ? resolve() : reject(Error("bad startup")),
    );
    c.once("exit", () => reject(Error("early exit")));
  });
}
export function ended(c: ReturnType<typeof spawn>) {
  return new Promise<number | null>((r) => {
    if (c.exitCode !== null || c.signalCode) r(c.exitCode);
    else c.once("exit", r);
  });
}
