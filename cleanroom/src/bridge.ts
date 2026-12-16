// Real-host binary version observation for native bridge connectors.
// Invokes the installed host binary directly (no shell) and extracts a
// strict major.minor.patch semver; fails closed if missing or unparseable.
import { execFileSync } from "node:child_process";
import { check } from "./common.ts";
import type { HarnessHost } from "./harness.ts";

const STRICT_SEMVER = /(?:^|\bv|\s)(\d+\.\d+\.\d+)(?=$|\s|\))/;

export function parseObservedVersion(raw: string): string | null {
  const firstLine = raw.split(/\r?\n/)[0] ?? "";
  // Reject prerelease suffixes such as 2.5.1-dev or 1.10.0-rc.1.
  if (/\b\d+\.\d+\.\d+-[A-Za-z0-9]/.test(firstLine)) return null;
  const m = STRICT_SEMVER.exec(firstLine);
  return m?.[1] ?? null;
}

export function observeHostVersion(
  host: HarnessHost,
  bin: string = host,
): string {
  check(host !== "agy", "unverified host: agy (tickets 17 and 28 deferred)");
  let out = "";
  try {
    out = execFileSync(bin, ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    check(false, `host binary unavailable: ${host}`);
  }
  const version = parseObservedVersion(out);
  check(version !== null, `unparseable host version for ${host}`);
  return version ?? "";
}
