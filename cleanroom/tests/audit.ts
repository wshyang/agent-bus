import ts from "typescript";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { z } from "zod";
const config: unknown = JSON.parse(readFileSync("tsconfig.json", "utf8"));
const parsed = ts.parseJsonConfigFileContent(config, ts.sys, process.cwd());
function audit(s: string, path: string) {
  const tree = ts.createSourceFile(path, s, ts.ScriptTarget.Latest, true);
  assert.doesNotMatch(
    s,
    /@ts-(ignore|expect-error|nocheck)|shell\s*:\s*true|\beval\s*\(/,
  );
  function visit(n: ts.Node) {
    if (ts.isAsExpression(n)) assert.equal(n.type.getText(tree), "const", path);
    assert.ok(
      n.kind !== ts.SyntaxKind.AnyKeyword &&
        !ts.isNonNullExpression(n) &&
        !ts.isTypeAssertionExpression(n),
      path,
    );
    if (ts.isCallExpression(n))
      assert.ok(
        !["execSync", "execFileSyncUnsafe", "Function"].includes(
          n.expression.getText(tree),
        ),
        path,
      );
    if (path.includes("/src/") && ts.isImportDeclaration(n))
      assert.doesNotMatch(
        n.moduleSpecifier.getText(tree),
        /http|tls|dgram|dns/,
      );
    ts.forEachChild(n, visit);
  }
  visit(tree);
}
for (const f of parsed.fileNames) audit(readFileSync(f, "utf8"), f);
for (const s of [
  "let x:any",
  "x!",
  "value as unknown as string",
  "// " + "@ts-" + "ignore",
  "spawn(x,{shell:" + "true})",
])
  assert.throws(() => audit(s, "unsafe.ts"));
const bad =
  "const x:string=[][0]; function f(x){return x};try{}catch(e){e.message};const r:{p?:string}={p:undefined}";
const host = ts.createCompilerHost(parsed.options),
  read = host.readFile;
host.readFile = (f) => (f.endsWith("negative.ts") ? bad : read(f));
const program = ts.createProgram(["negative.ts"], parsed.options, host);
const codes = program
  .getSemanticDiagnostics(program.getSourceFile("negative.ts"))
  .map((d) => d.code);
for (const code of [2322, 7006, 18046, 2375])
  assert.ok(codes.includes(code), codes.join(","));
console.log(
  z.int().parse(parsed.fileNames.length),
  "TypeScript files audited, unsafe syntax and negative compile cases rejected",
);
