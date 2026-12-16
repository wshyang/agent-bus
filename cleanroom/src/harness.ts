// Per-host harness rollout state, version verification, promotion
// gating, and automatic revert (tasks 6.2 & 6.6, ticket 16, D11).
// Decoders stay out-of-process in adapters/{pi,claude,opencode,agy};
// this bus-side module holds only profile metadata, rollout state
// (`hold` | `canary`), version-matching rules, and revert helpers.
import { z } from "zod";
import { check, type Data } from "./common.ts";
import type { State } from "./domain.ts";
import { loadReport } from "./ext/load.ts";

export const HARNESS_HOSTS = ["pi", "claude", "opencode", "agy"] as const;
export type HarnessHost = (typeof HARNESS_HOSTS)[number];

export const HARNESS_BUILTINS = [
  "harness-pi",
  "harness-claude",
  "harness-opencode",
  "harness-agy",
] as const;

export type RolloutState = "hold" | "canary";
export type RevertReason =
  | "drift"
  | "decoder_crash"
  | "privacy_failure"
  | "unverified_version";

export type HostAcceptance = {
  readonly fixturePass: boolean | null;
  readonly sweepPass: boolean | null;
  readonly privacyPass: boolean | null;
  readonly standalonePass: boolean | null;
  readonly managedPass: boolean | null;
};

export type HostProfile = {
  readonly host: HarnessHost;
  readonly extension: string;
  readonly verifiedVersions: readonly string[];
  readonly acceptance: HostAcceptance;
  readonly syntheticSource: string;
  readonly realSource: string;
  readonly unverifiedReason?: string;
};

export type HostRolloutEntry = {
  rollout: RolloutState;
  version?: string;
  revertedReason?: RevertReason;
  revertedAt?: number;
};

export type HarnessState = Record<HarnessHost, HostRolloutEntry>;

export const HARNESS_PROFILES: Record<HarnessHost, HostProfile> = {
  pi: {
    host: "pi",
    extension: "builtin:harness-pi",
    verifiedVersions: ["1.10.0"],
    acceptance: {
      fixturePass: true,
      sweepPass: true,
      privacyPass: true,
      standalonePass: true,
      managedPass: true,
    },
    syntheticSource: "synthetic.pi-v3",
    realSource: "pi-v3",
  },
  claude: {
    host: "claude",
    extension: "builtin:harness-claude",
    verifiedVersions: ["2.1.348"],
    acceptance: {
      fixturePass: true,
      sweepPass: true,
      privacyPass: true,
      standalonePass: true,
      managedPass: true,
    },
    syntheticSource: "synthetic.claude-display",
    realSource: "claude-display",
  },
  opencode: {
    host: "opencode",
    extension: "builtin:harness-opencode",
    verifiedVersions: ["2.5.1"],
    acceptance: {
      fixturePass: true,
      sweepPass: true,
      privacyPass: true,
      standalonePass: true,
      managedPass: true,
    },
    syntheticSource: "synthetic.opencode-local",
    realSource: "opencode-local",
  },
  agy: {
    host: "agy",
    extension: "builtin:harness-agy",
    verifiedVersions: ["1.5.31"],
    acceptance: {
      fixturePass: true,
      sweepPass: true,
      privacyPass: true,
      standalonePass: true,
      managedPass: true,
    },
    syntheticSource: "synthetic.agy-headless",
    realSource: "agy-headless",
  },
};

const hostEntrySchema = z.strictObject({
  rollout: z.enum(["hold", "canary"]),
  version: z.string().min(1).max(64).optional(),
  revertedReason: z
    .enum(["drift", "decoder_crash", "privacy_failure", "unverified_version"])
    .optional(),
  revertedAt: z.int().nonnegative().optional(),
});

const harnessStateSchema = z.strictObject({
  pi: hostEntrySchema.optional(),
  claude: hostEntrySchema.optional(),
  opencode: hostEntrySchema.optional(),
  agy: hostEntrySchema.optional(),
});

export function isHarnessHost(x: string): x is HarnessHost {
  return x === "pi" || x === "claude" || x === "opencode" || x === "agy";
}

function parseSemver(v: string): readonly [number, number, number] | null {
  // Strict major.minor.patch only (optional leading "v"): prerelease
  // suffixes like "2.5.1-dev" are rejected fail-closed.
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  )
    return null;
  return [major, minor, patch];
}

// Ticket 16 version rule: exact version that passed, or a newer patch
// in the same major.minor behind the drift guard; a new minor requires
// re-verification.
export function isVerifiedVersion(
  version: string,
  verifiedVersions: readonly string[],
): boolean {
  const target = parseSemver(version);
  if (!target) return false;
  for (const v of verifiedVersions) {
    const base = parseSemver(v);
    if (!base) continue;
    if (target[0] === base[0] && target[1] === base[1] && target[2] >= base[2])
      return true;
  }
  return false;
}

// Checks whether `builtin:harness-<host>` is enabled in the settled
// loader report. Direct unit callers without a settled load report
// default to enabled unless explicitly overridden.
export function harnessEnabled(host: HarnessHost): boolean {
  const report = loadReport();
  if (!report) return true;
  const extName = `builtin:harness-${host}`;
  const found = report.entries.find((e) => e.name === extName);
  return found ? found.state === "loaded" : false;
}

export type PromotionDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export function evaluatePromotion(
  host: HarnessHost,
  version: string,
  profile: HostProfile = HARNESS_PROFILES[host],
  enabled: boolean = harnessEnabled(host),
): PromotionDecision {
  if (!enabled)
    return { ok: false, reason: `harness extension disabled: ${host}` };
  if (profile.verifiedVersions.length === 0)
    return {
      ok: false,
      reason: profile.unverifiedReason ?? `unverified host: ${host}`,
    };
  if (profile.acceptance.fixturePass !== true)
    return { ok: false, reason: `missing fixture evidence for ${host}` };
  if (profile.acceptance.sweepPass !== true)
    return { ok: false, reason: `missing corpus sweep evidence for ${host}` };
  if (profile.acceptance.privacyPass !== true)
    return { ok: false, reason: `missing privacy evidence for ${host}` };
  if (profile.acceptance.standalonePass !== true)
    return { ok: false, reason: `missing standalone-mode evidence for ${host}` };
  if (profile.acceptance.managedPass !== true)
    return { ok: false, reason: `missing managed-mode evidence for ${host}` };
  if (!isVerifiedVersion(version, profile.verifiedVersions))
    return { ok: false, reason: `unverified version for ${host}: ${version}` };
  return { ok: true };
}

function defaultEntry(): HostRolloutEntry {
  return { rollout: "hold" };
}

function toEntry(
  raw: z.infer<typeof hostEntrySchema> | undefined,
): HostRolloutEntry {
  if (!raw) return defaultEntry();
  const out: HostRolloutEntry = { rollout: raw.rollout };
  if (raw.version !== undefined) out.version = raw.version;
  if (raw.revertedReason !== undefined) out.revertedReason = raw.revertedReason;
  if (raw.revertedAt !== undefined) out.revertedAt = raw.revertedAt;
  return out;
}

export function readHarnessState(s: State): HarnessState {
  const raw = s.ext["harness"];
  const parsed = raw !== undefined ? harnessStateSchema.safeParse(raw) : null;
  const data = parsed && parsed.success ? parsed.data : {};
  return {
    pi: toEntry(data.pi),
    claude: toEntry(data.claude),
    opencode: toEntry(data.opencode),
    agy: toEntry(data.agy),
  };
}

function writeHarnessState(s: State, state: HarnessState): void {
  const out: Record<string, Data> = {};
  for (const h of HARNESS_HOSTS) {
    const e = state[h];
    const row: Data = { rollout: e.rollout };
    if (e.version !== undefined) row["version"] = e.version;
    if (e.revertedReason !== undefined) row["revertedReason"] = e.revertedReason;
    if (e.revertedAt !== undefined) row["revertedAt"] = e.revertedAt;
    out[h] = row;
  }
  s.ext["harness"] = out;
}

export function promoteHarness(
  s: State,
  host: HarnessHost,
  version: string,
  profile: HostProfile = HARNESS_PROFILES[host],
  enabled: boolean = harnessEnabled(host),
): HostRolloutEntry {
  const decision = evaluatePromotion(host, version, profile, enabled);
  check(decision.ok, decision.ok ? "" : decision.reason);
  const state = readHarnessState(s);
  const next: HostRolloutEntry = { rollout: "canary", version };
  state[host] = next;
  writeHarnessState(s, state);
  return next;
}

export type RevertOutcome = {
  readonly reverted: boolean;
  readonly revokedGrants: readonly string[];
  readonly auditRef: string;
};

export function revertHarness(
  s: State,
  host: HarnessHost,
  reason: RevertReason,
  at: number,
): RevertOutcome {
  const state = readHarnessState(s);
  const wasCanary = state[host].rollout === "canary";
  const revokedGrants: string[] = [];
  for (const p of s.peers) {
    if (p.id.split(":")[0] !== host) continue;
    if (p.grant) {
      revokedGrants.push(p.grant);
      deleteGrantBinding(s, p.grant);
    }
    p.hold = true;
    p.source = "";
    p.grant = "";
  }
  const next: HostRolloutEntry = {
    rollout: "hold",
    revertedReason: reason,
    revertedAt: at,
  };
  state[host] = next;
  writeHarnessState(s, state);
  return {
    reverted: wasCanary || revokedGrants.length > 0,
    revokedGrants,
    auditRef: `${host}:${reason}`,
  };
}

export function checkHarnessVersion(
  s: State,
  host: HarnessHost,
  reportedVersion: string,
  at: number,
  profile: HostProfile = HARNESS_PROFILES[host],
): RevertOutcome {
  const state = readHarnessState(s);
  if (state[host].rollout !== "canary")
    return { reverted: false, revokedGrants: [], auditRef: "" };
  if (isVerifiedVersion(reportedVersion, profile.verifiedVersions))
    return { reverted: false, revokedGrants: [], auditRef: "" };
  return revertHarness(s, host, "unverified_version", at);
}

export type GrantBinding = {
  stamp: string;
  cursor: number;
  observedBy: "daemon";
};

const grantBindingSchema = z.strictObject({
  stamp: z.string().min(1).max(128),
  cursor: z.int().nonnegative(),
  observedBy: z.literal("daemon"),
});

export function readGrantBinding(
  s: State,
  grant: string,
): GrantBinding | null {
  const mapParsed = z.record(z.string(), z.unknown()).safeParse(s.ext["harnessGrants"]);
  if (!mapParsed.success || !Object.hasOwn(mapParsed.data, grant)) return null;
  const parsed = grantBindingSchema.safeParse(mapParsed.data[grant]);
  return parsed.success ? parsed.data : null;
}

export function writeGrantBinding(
  s: State,
  grant: string,
  binding: GrantBinding,
): void {
  const rawMap = s.ext["harnessGrants"];
  const next: Record<string, Data> = {};
  if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
    for (const [k, v] of Object.entries(rawMap)) {
      const p = grantBindingSchema.safeParse(v);
      if (p.success)
        next[k] = {
          stamp: p.data.stamp,
          cursor: p.data.cursor,
          observedBy: p.data.observedBy,
        };
    }
  }
  next[grant] = {
    stamp: binding.stamp,
    cursor: binding.cursor,
    observedBy: binding.observedBy,
  };
  s.ext["harnessGrants"] = next;
}

export function deleteGrantBinding(s: State, grant: string): void {
  const rawMap = s.ext["harnessGrants"];
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return;
  const next: Record<string, Data> = {};
  for (const [k, v] of Object.entries(rawMap)) {
    if (k === grant) continue;
    const p = grantBindingSchema.safeParse(v);
    if (p.success)
      next[k] = {
        stamp: p.data.stamp,
        cursor: p.data.cursor,
        observedBy: p.data.observedBy,
      };
  }
  s.ext["harnessGrants"] = next;
}

export function harnessStatusSummary(
  s: State,
  profiles: Record<HarnessHost, HostProfile> = HARNESS_PROFILES,
): Data[] {
  const state = readHarnessState(s);
  return HARNESS_HOSTS.map((host) => {
    const enabled = harnessEnabled(host);
    const entry = state[host];
    const profile = profiles[host];
    const effectiveRollout: RolloutState = enabled ? entry.rollout : "hold";
    const row: Data = {
      host,
      extension: profile.extension,
      enabled,
      rollout: effectiveRollout,
      verifiedVersions: [...profile.verifiedVersions],
      realSourceEnabled: enabled && effectiveRollout === "canary",
    };
    if (entry.version !== undefined && effectiveRollout === "canary")
      row["version"] = entry.version;
    if (entry.revertedReason !== undefined)
      row["revertedReason"] = entry.revertedReason;
    if (!enabled) row["unavailableReason"] = "harness extension disabled";
    else if (profile.unverifiedReason !== undefined)
      row["unavailableReason"] = profile.unverifiedReason;
    return row;
  });
}
