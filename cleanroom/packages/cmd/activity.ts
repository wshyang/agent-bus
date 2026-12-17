import { lstatSync, realpathSync } from "node:fs";
export function activity(path: string) {
  function stat() {
    const st = lstatSync(path);
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      (process.platform !== "win32" && st.uid !== process.getuid?.()) ||
      realpathSync(path) !== path
    )
      throw Error("identity");
    return st;
  }
  let last = stat(),
    first = true,
    lost = false;
  return () => {
    try {
      const s = stat();
      if (
        lost ||
        s.dev !== last.dev ||
        s.ino !== last.ino ||
        s.size < last.size
      ) {
        lost = true;
        return "gap";
      }
      const result = first
        ? "baseline"
        : s.size > last.size
          ? "active"
          : "quiet";
      first = false;
      last = s;
      return result;
    } catch {
      lost = true;
      return "gap";
    }
  };
}
