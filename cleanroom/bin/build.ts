import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { hash, PACKAGE_ACTION_CEILING } from "../src/common.ts";
import ts from "typescript";
for (const h of ["pi", "agy", "opencode", "claude", "cmd", "freehand", "web", "handoff-kit"]) {
  const path = "packages/" + h + "/",
    web = h === "web",
    pack = h === "handoff-kit";
  mkdirSync(path, { recursive: true });
  const files: Record<string, string> = {};
  function add(name: string, s: string) {
    writeFileSync(path + name, s);
    files[name] = hash(s);
  }
  function source(f: string) {
    return readFileSync("adapters/" + f + ".ts", "utf8").replaceAll(
      "../sdk/",
      "./",
    );
  }
  if (pack) {
    for (const role of ["planner", "lead", "deputy", "verifier"])
      add(
        role + ".md",
        readFileSync("packs/handoff-kit/" + role + ".md", "utf8"),
      );
  } else {
    add("channel.ts", source("sdk/channel"));
    add("main.ts", source(h + "/main"));
    if (web) {
      for (const n of ["browser", "layout"])
        add(
          n + ".js",
          ts.transpileModule(source("web/" + n), {
            compilerOptions: {
              target: ts.ScriptTarget.ES2023,
              module: ts.ModuleKind.ESNext,
              rewriteRelativeImportExtensions: true,
            },
          }).outputText,
        );
      add("index.html", readFileSync("adapters/web/index.html", "utf8"));
    } else {
      for (const n of ["host", "activity", "safe", "reader"])
        if (existsSync("adapters/sdk/" + n + ".ts"))
          add(n + ".ts", source("sdk/" + n));
      if (existsSync("adapters/" + h + "/decoder.ts"))
        add("decoder.ts", source(h + "/decoder"));
    }
  }
  const grants = pack
    ? ["inbox", "card"]
    : web
      ? ["projection"]
      : [
          ...(PACKAGE_ACTION_CEILING[h] ?? [
            "inbox",
            "status",
            "ack",
            "send",
            "heartbeat",
            "signal",
            "demand",
            "publish",
          ]),
        ];
  writeFileSync(
    path + "manifest.json",
    JSON.stringify(
      {
        name: h,
        version: "1.0.0",
        wire: 1,
        node: process.version,
        os: process.platform,
        argv: pack ? [] : ["main.ts"],
        kind: pack ? "pack" : web ? "console" : "adapter",
        grants,
        files,
        maxFrame: 65536,
      },
      null,
      2,
    ),
  );
}
