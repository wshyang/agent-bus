import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, openSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const helperDir = join(process.cwd(), "helper");
const bin = join(helperDir, "prebuilt", "attest-helper-darwin-arm64");
const darwinArm64 = process.platform === "darwin" && process.arch === "arm64";

test("prebuilt matches SHA256SUMS", () => {
  const lines = readFileSync(join(helperDir, "SHA256SUMS"), "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const m = /^([0-9a-f]{64})  (.+)$/.exec(lines[0] ?? "");
  assert.ok(m, lines[0]);
  assert.equal(m[2], "prebuilt/attest-helper-darwin-arm64");
  const digest = createHash("sha256").update(readFileSync(bin)).digest("hex");
  assert.equal(digest, m[1]);
});

test(
  "helper reports the connecting pid via fd 3 (macOS)",
  { skip: darwinArm64 ? false : "darwin-arm64 only" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "attest-"));
    const path = join(dir, "s.sock");
    let connectorPid: number | undefined;
    const result = new Promise<string>((resolve, reject) => {
      const onSock = (sock: import("node:net").Socket) => {
        const child = spawn(bin, [], {
          stdio: ["ignore", "pipe", "pipe", sock],
        });
        let out = "";
        let err = "";
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error("helper timed out"));
        }, 5000);
        const stdout = child.stdout;
        const stderr = child.stderr;
        if (!stdout || !stderr) {
          clearTimeout(timer);
          reject(new Error("helper stdio unavailable"));
          return;
        }
        stdout.setEncoding("utf8");
        stdout.on("data", (d: string) => (out += d));
        stderr.setEncoding("utf8");
        stderr.on("data", (d: string) => (err += d));
        child.on("close", (code) => {
          clearTimeout(timer);
          sock.destroy();
          if (code === 0) resolve(out.trim());
          else reject(new Error(`helper exit ${code}: ${err}`));
        });
      };
      const server = createServer(onSock);
      t.after(() => server.close());
      server.listen(path, () => {
        // H4: the connector is a distinct process, not this test process.
        const connector = spawn(
          process.execPath,
          [
            "-e",
            `const {connect}=require("net");const s=connect(${JSON.stringify(path)});setTimeout(()=>{},8000);`,
          ],
          { stdio: ["ignore", "ignore", "ignore"] },
        );
        connectorPid = connector.pid;
        t.after(() => connector.kill());
      });
    });
    const reported = Number(await result);
    assert.equal(reported, connectorPid);
    assert.notEqual(reported, process.pid);
  },
);

test(
  "helper rejects a non-socket fd 3 (macOS)",
  { skip: darwinArm64 ? false : "darwin-arm64 only" },
  async () => {
    const fd = openSync(join(helperDir, "attest.c"), "r");
    const child = spawn(bin, [], { stdio: ["ignore", "pipe", "pipe", fd] });
    let out = "";
    const stdout = child.stdout;
    if (!stdout) throw new Error("helper stdout unavailable");
    stdout.setEncoding("utf8");
    stdout.on("data", (d: string) => (out += d));
    const code = await new Promise<number | null>((resolve) =>
      child.on("close", resolve),
    );
    assert.equal(code, 1);
    assert.equal(out, "");
  },
);
