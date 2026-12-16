import test from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { cli, temp, lab, val } from "./util.ts";
import { files, open, transaction } from "../src/storage.ts";
test("files() tolerates vanished SQLite transients, not missing store/marker", () => {
  const d = temp();
  for (const f of ["store-wal", "store-shm", "store-journal", "marker.new"])
    assert.doesNotThrow(() => files(d, () => [f]));
  for (const f of ["store", "marker"])
    assert.throws(
      () => files(d, () => [f]),
      (e: unknown) =>
        e instanceof Error &&
        "code" in e &&
        e.code === "ENOENT",
    );
});
test("nested SQL rollback includes hints", () => {
  const { root, init } = lab(),
    store = open(root, val(init, "root"), false),
    db = store.db;
  try {
    transaction(db, () => {
      assert.throws(() =>
        transaction(db, () => {
          db.exec("INSERT INTO hint(target,ref) VALUES('a','b')");
          throw Error();
        }),
      );
      assert.equal(db.prepare("SELECT * FROM hint").get(), undefined);
    });
  } finally {
    store.close();
  }
});
for (const at of ["marked", "initialized"])
  test("explicit repair after " + at, () => {
    const d = temp(),
      args = [cli, "--root", d + "/r", "--profile", d + "/op"];
    assert.equal(
      spawnSync(process.execPath, [...args, "init", "standalone"], {
        env: { ...process.env, AIR_TEST_FAULT: at },
      }).signal,
      "SIGKILL",
    );
    for (const [a, code] of [
      ["status", 2],
      ["repair", 0],
      ["repair", 0],
      ["status", 0],
    ] as const)
      assert.equal(spawnSync(process.execPath, [...args, a]).status, code);
  });
