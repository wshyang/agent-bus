// Generates the registry inventory section of CLI.md from the merged
// registry defs (modes/scopes after defaults) intersected with the MCP
// transport contracts in src/mcp.ts. Deterministic: sorted actions, no
// timestamps. Run directly to rewrite CLI.md, or with --check to fail
// when the committed section is stale (wired into tests/cli-docs.test.ts).
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registry, type Kind } from "../src/registry.ts";

export const START = "<!-- gen-cli:start -->";
export const END = "<!-- gen-cli:end -->";

const KINDS: readonly Kind[] = ["owner", "session", "adapter", "view"];

// Action names from the `transport` table in src/mcp.ts (the only MCP
// exposure list: a def is an MCP tool iff flagged AND contracted here).
export function transportActions(mcpSource: string): Set<string> {
  const start = mcpSource.indexOf("const transport");
  const end = mcpSource.indexOf("\n];", start);
  const block = start >= 0 && end > start ? mcpSource.slice(start, end) : "";
  const out = new Set<string>();
  for (const m of block.matchAll(/action:\s*"([^"]+)"/g)) {
    const name = m[1];
    if (name !== undefined) out.add(name);
  }
  return out;
}

export function generateSection(transport: ReadonlySet<string>): string {
  const defs = [...registry.all()].sort((a, b) =>
    a.action < b.action ? -1 : a.action > b.action ? 1 : 0,
  );
  const lines = [
    START,
    "| Registry action | Scopes (merged) | Standalone | Managed | MCP tool |",
    "|---|---|---|---|---|",
  ];
  for (const def of defs) {
    const scopes = KINDS.flatMap((kind) => {
      const grant = def.scopes[kind];
      return grant === undefined ? [] : [`${kind}=${grant}`];
    }).join(", ");
    const managed =
      typeof def.modes.managed === "function"
        ? "predicate"
        : def.modes.managed
          ? "yes"
          : "no";
    const mcp =
      def.mcp !== undefined && transport.has(def.action)
        ? (def.mcp.tool ?? def.action.split(".").join("_"))
        : "No";
    lines.push(
      `| ${def.action} | ${scopes} | ${def.modes.standalone ? "yes" : "no"} | ${managed} | ${mcp} |`,
    );
  }
  lines.push(END);
  return lines.join("\n");
}

export function extractSection(cli: string): string | undefined {
  const start = cli.indexOf(START);
  const end = cli.indexOf(END);
  if (start < 0 || end < start) return undefined;
  return cli.slice(start, end + END.length);
}

export function replaceSection(cli: string, section: string): string {
  const start = cli.indexOf(START);
  const end = cli.indexOf(END);
  if (start >= 0 && end >= start) {
    return cli.slice(0, start) + section + cli.slice(end + END.length);
  }
  const at = cli.indexOf("\nSynthetic syntax examples");
  if (at < 0) throw new Error("gen-cli markers and insert point not found");
  return cli.slice(0, at + 1) + section + "\n" + cli.slice(at + 1);
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const cliPath = fileURLToPath(new URL("../CLI.md", import.meta.url));
  const mcpPath = fileURLToPath(new URL("../src/mcp.ts", import.meta.url));
  const section = generateSection(
    transportActions(readFileSync(mcpPath, "utf8")),
  );
  const cli = readFileSync(cliPath, "utf8");
  if (process.argv.includes("--check")) {
    if (extractSection(cli) !== section) {
      console.error(
        "CLI.md generated section is stale; run node scripts/gen-cli.ts",
      );
      process.exitCode = 1;
    }
  } else {
    writeFileSync(cliPath, replaceSection(cli, section));
  }
}
