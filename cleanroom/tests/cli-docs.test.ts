import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registry } from "../src/registry.ts";
import {
  extractSection,
  generateSection,
  transportActions,
} from "../scripts/gen-cli.ts";

const cli = readFileSync(new URL("../CLI.md", import.meta.url), "utf8");
const mcpSource = readFileSync(new URL("../src/mcp.ts", import.meta.url), "utf8");
const transport = transportActions(mcpSource);
const generated = generateSection(transport);

test("CLI.md generated inventory matches registry defs + MCP transport", () => {
  assert.equal(extractSection(cli), generated);
});

test("every transport action is listed as an MCP tool; model.* managed=no", () => {
  const rows = new Map<string, string[]>();
  for (const line of generated.split("\n")) {
    if (!line.startsWith("| ") || line.includes("Registry action")) continue;
    const cells = line.split("|").map((c) => c.trim());
    const action = cells[1];
    if (action !== undefined && action !== "") rows.set(action, cells);
  }
  for (const action of transport) {
    const cells = rows.get(action);
    assert.ok(cells !== undefined, `transport action ${action} in inventory`);
    assert.notEqual(cells[5], "No", `${action} MCP tool listed`);
    assert.ok((cells[5] ?? "").length > 0, `${action} MCP tool named`);
  }
  for (const def of registry.all()) {
    assert.ok(rows.has(def.action), `${def.action} named in CLI.md inventory`);
    assert.ok(cli.includes(def.action), `${def.action} named in CLI.md`);
  }
  for (const action of ["model.set", "model.applied", "model.failed", "model.cleared"]) {
    assert.equal(rows.get(action)?.[4], "no", `${action} managed=no`);
  }
});
