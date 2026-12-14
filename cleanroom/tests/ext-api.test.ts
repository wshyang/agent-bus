import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_VERSION, type ExtensionApi, type Manifest } from "../src/ext/api.ts";

// Task 5.2: published types plus API_VERSION = 1. A type-only import
// fixture must compile and run under native type stripping (no
// tsx/tsc involved at the fixture boundary).
test("API_VERSION is 1 and the published types are importable", () => {
  assert.equal(API_VERSION, 1);
  const apiType: ExtensionApi | undefined = undefined;
  const manifestType: Manifest | undefined = undefined;
  void apiType;
  void manifestType;
});

test("type-only import fixture runs under native type stripping", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ext-api-")));
  const apiPath = join(process.cwd(), "src/ext/api.ts");
  const fixture = join(dir, "fixture.ts");
  writeFileSync(
    fixture,
    [
      `import { API_VERSION } from ${JSON.stringify(apiPath)};`,
      `import type { ExtensionApi, Manifest } from ${JSON.stringify(apiPath)};`,
      "const m: Manifest = {",
      '  name: "fixture.ext",',
      '  version: "0.1.0",',
      "  apiVersion: API_VERSION,",
      '  kind: "external",',
      '  host: "inproc",',
      '  entry: "main.ts",',
      '  capabilities: ["peers.read"],',
      '  files: { "main.ts": "0".repeat(64) },',
      "};",
      "const readName = (api: ExtensionApi): string => api.manifest.name;",
      "void readName;",
      "console.log(JSON.stringify({ v: API_VERSION, n: m.name }));",
      "",
    ].join(String.fromCharCode(10)),
  );
  const r = spawnSync(process.execPath, [fixture], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"v":1/);
  assert.match(r.stdout, /"n":"fixture\.ext"/);
});
