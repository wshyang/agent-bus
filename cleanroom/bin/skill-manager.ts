#!/usr/bin/env node
import { z } from "zod";
import { dirname, join } from "node:path";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  lstatSync,
} from "node:fs";
import { dirLock, hash, file, check, id, error } from "../src/common.ts";
const catalog = z.strictObject({
  version: z.literal(1),
  source: z.literal("SKILL.md"),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  target: z.string().regex(/^[A-Za-z0-9_-]{1,48}\.md$/),
});
function main() {
  const [path = "", action, key, write, replace, ...extra] =
    process.argv.slice(2);
  const dir = dirname(path);
  file(path, 4096);
  check(
    !(lstatSync(dir).mode & 0o077) && !extra.length,
    "private project directory required",
  );
  const release = dirLock(dir, false);
  try {
    const raw = readFileSync(path),
      m = catalog.parse(JSON.parse(raw.toString())),
      src = join(dir, m.source),
      dest = join(dir, m.target);
    check(src !== dest && dest !== path);
    const read = (f: string) => {
      file(f, 65536);
      return readFileSync(f);
    };
    const before = existsSync(dest) ? hash(read(dest)) : null,
      body = read(src);
    check(hash(body) === m.digest, "source mismatch");
    new TextDecoder("utf8", { fatal: true }).decode(body);
    const plan = hash(JSON.stringify([path, hash(raw), m, before]));
    if (action === "plan")
      return { plan, before, after: m.digest, dest, bytes: body.length };
    check(
      action === "install" &&
        key === plan &&
        write === "approve-write" &&
        (!before || before === m.digest || replace === "replace"),
      "plan or approval mismatch",
    );
    const tmp = join(dir, ".stage-" + id());
    writeFileSync(tmp, body, { mode: 0o600, flush: true, flag: "wx" });
    try {
      check(
        hash(read(src)) === m.digest &&
          hash(read(path)) === hash(raw) &&
          (existsSync(dest) ? hash(read(dest)) : null) === before,
        "changed plan",
      );
      renameSync(tmp, dest);
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {
        process.stderr.write("stage cleanup unavailable\n");
      }
      throw e;
    }
    return { installed: m.digest };
  } finally {
    release();
  }
}
try {
  process.stdout.write(JSON.stringify(main()) + "\n");
} catch (e) {
  process.stderr.write(JSON.stringify(error(e).data) + "\n");
  process.exitCode = 2;
}
