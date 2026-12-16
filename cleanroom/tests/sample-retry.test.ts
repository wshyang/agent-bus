import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { lab, obj, parse, ready, temp, val } from "./util.ts";
const tool = resolve("bin/extensions.ts");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function extension(a: string[]) {
  const r = spawnSync(process.execPath, [tool, ...a], {
    encoding: "utf8",
    timeout: 8000,
  });
  assert.equal(r.status, 0, r.stderr);
  return parse(r.stdout);
}
async function setup(t: { after(fn: () => void): void }, main: string) {
  const { root, dir, child, call, issue } = lab("managed");
  const daemon = child("op", "daemon", "start");
  t.after(() => daemon.kill());
  await ready(daemon);
  const inc = val(issue("a", "pi:p"), "inc");
  call(
    "op",
    "grant",
    "view",
    "--project",
    "lab",
    "--package",
    sha("view"),
    "--out",
    dir + "/view",
  );
  const src = temp() + "/pkg";
  mkdirSync(src);
  const digest = sha(main);
  writeFileSync(src + "/main.ts", main);
  writeFileSync(
    src + "/manifest.json",
    JSON.stringify({
      name: "pi",
      version: "1.0.0",
      wire: 1,
      node: process.version,
      os: process.platform,
      argv: ["main.ts"],
      kind: "adapter",
      grants: ["publish"],
      files: { "main.ts": digest },
      maxFrame: 65536,
    }),
  );
  const staged = val(extension(["inspect", src]), "digest");
  const path = val(extension(["stage", src, dir + "/stage", staged]), "path");
  call(
    "op",
    "grant",
    "adapter",
    "pi:p",
    "--project",
    "lab",
    "--package",
    staged,
    "--out",
    dir + "/bad",
  );
  call(
    "op",
    "content",
    "pi:p",
    "--project",
    "lab",
    "--state",
    "on",
    "--source",
    "synthetic.pi-v3",
  );
  call("view", "projection", "--follow", inc);
  return {
    root,
    dir,
    daemon,
    call,
    inc,
    path,
    digest: staged,
    profile: dir + "/bad",
    viewedAt: Date.now(),
  };
}
test("sample publish retries stale ticket via fresh demand without rerunning decoder", async (t) => {
  const log = temp() + "/reads";
  const main = `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = ${JSON.stringify(log)};
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
appendFileSync(log, "start\\n");
const raw = String((await input.next()).value);
appendFileSync(log, "hello\\n");
process.stdout.write(raw + "\\n");
const hello = JSON.parse(raw);
const payload = JSON.parse(String((await input.next()).value));
appendFileSync(log, "payload\\n");
process.stdout.write(JSON.stringify({
  action: "publish",
  args: { body: JSON.stringify({
    ticket: "wrong-ticket",
    events: [{ kind: "excerpt", text: "retry:" + payload.records[0]["marker"] }],
  }) },
  op: hello.nonce,
}) + "\\n");
for await (const _ of input) appendFileSync(log, "extra\\n");
`;
  const { root, call, inc, path, digest, profile } = await setup(t, main);
  const started = Date.now();
  const r = spawnSync(
    process.execPath,
    [tool, "sample", path, digest, root, profile],
    { input: '[{"marker":7}]\n', encoding: "utf8", timeout: 8000 },
  );
  const elapsed = Date.now() - started;
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(parse(r.stdout), { accepted: true });
  assert.ok(elapsed >= 900, `retried too early: ${elapsed}ms`);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
    "start",
    "hello",
    "payload",
  ]);
  const after = call("view", "projection", "--follow", inc);
  const content = obj.parse(after["content"]);
  const events = obj
    .array()
    .parse(content["events"])
    .filter((e) => e["kind"] === "excerpt");
  assert.deepEqual(events, [{ kind: "excerpt", text: "retry:7" }]);
});
test("sample publish retry exhaustion waits bounded null demand and surfaces stale error", async (t) => {
  const marker = temp() + "/ready",
    gate = temp() + "/go";
  const main = `import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { createInterface } from "node:readline";
const marker = ${JSON.stringify(marker)};
const gate = ${JSON.stringify(gate)};
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const raw = String((await input.next()).value);
process.stdout.write(raw + "\\n");
const hello = JSON.parse(raw);
const payload = JSON.parse(String((await input.next()).value));
appendFileSync(marker, "ready\\n");
while (!existsSync(gate)) await sleep(20);
process.stdout.write(JSON.stringify({
  action: "publish",
  args: { body: JSON.stringify({
    ticket: payload.ticket,
    events: [{ kind: "excerpt", text: "never" }],
  }) },
  op: hello.nonce,
}) + "\\n");
`;
  const { root, path, digest, profile, viewedAt } = await setup(t, main);
  const sample = spawn(
    process.execPath,
    [tool, "sample", path, digest, root, profile],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  t.after(() => sample.kill("SIGKILL"));
  const exited = new Promise<number | null>((resolve) =>
    sample.on("exit", resolve),
  );
  let out = "",
    err = "";
  sample.stdout.on("data", (b) => (out += String(b)));
  sample.stderr.on("data", (b) => (err += String(b)));
  sample.stdin.end("[]\n");
  for (let i = 0; i < 100 && !existsSync(marker); i++) await sleep(20);
  assert.ok(existsSync(marker), "sample did not reach publish");
  // Let the viewer lease (3.5s) lapse before the valid initial ticket is
  // published; re-demand then finds no viewer/source and returns null.
  const waitLapse = viewedAt + 3700 - Date.now();
  if (waitLapse > 0) await sleep(waitLapse);
  assert.ok(Date.now() - viewedAt >= 3500, "viewer lease did not lapse");
  const gateAt = Date.now();
  writeFileSync(gate, "go\n");
  const code = await Promise.race([
    exited,
    sleep(8000).then(() => {
      sample.kill("SIGKILL");
      throw Error("sample timeout: " + out + " | " + err);
    }),
  ]);
  const elapsed = Date.now() - gateAt;
  assert.equal(code, 2, out + err);
  assert.match(err, /operation failed: stale content ticket/);
  assert.doesNotMatch(err, /invalid input or schema/);
  assert.ok(elapsed >= 2000, `null demand did not wait bounded: ${elapsed}ms`);
});
