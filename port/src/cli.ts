/**
 * CLI entry point for agent-bus (TypeScript port of src/agent_bus/cli.py).
 *
 * Frozen contract (design.md §3): every verb/flag of the Python argparse
 * tree, byte-shaped `--json` payloads (indent=2, sort_keys=True), and the
 * exception -> exit-code map: FirewallError 2, LeaseConflictError 4,
 * LeaderConflictError 5, StaleEpochError 6, WorktreeError 7,
 * wait-parent-gone 3, default 1 (argparse usage errors also exit 2,
 * exactly as argparse does).
 *
 * Sibling modules are loaded lazily per verb (dynamic import), so
 * `--help` / `--version` work even while a sibling port is mid-flight.
 * Exported sibling names mirror the Python modules 1:1; Python kwargs
 * become a single options object. Hand-rolled argv parsing, no deps.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

export const VERSION = "0.2.0";

const DEFAULT_RESUME_TTL = 86400;
const DEFAULT_LEADER_TTL = 120;
const DEFAULT_LEASE_TTL = 1800;
const DEFAULT_CLAIM_TTL = 900;
const DEFAULT_COALESCE_MS = 1500;
const DEFAULT_HEARTBEAT_INTERVAL = 30;
const DEFAULT_STALL_IDLE_THRESHOLD = 180;
const DEFAULT_STALL_ACK_THRESHOLD = 300;
const DEFAULT_STALL_QUEUE_THRESHOLD = 120;
const DEFAULT_STALL_COOLDOWN = 600;

const ALLOWED_KINDS: readonly string[] = [
  "task.assign", "task.result", "task.cancel", "query", "reply",
  "handoff", "blocker", "decision.needed", "notice", "leader.changed",
];
const ALLOWED_PRIORITIES: readonly string[] = ["urgent", "normal", "low"];
const ALLOWED_MODES: readonly string[] = ["orchestrator", "peer", "subagent-host"];
const ALLOWED_LISTEN_MODES: readonly string[] = ["off", "normal", "all"];
const ALLOWED_LEASE_KINDS: readonly string[] = ["glob", "task", "resource"];
const ALLOWED_SWARM_TASK_STATES: readonly string[] = [
  "pending", "working", "in_review", "waiting_on_peer", "blocked", "done", "failed", "cancelled",
];
const ALLOWED_WORKTREE_MODES: readonly string[] = ["share", "branch"];
const ALLOWED_TUI_VIEWS: readonly string[] = ["board", "artifacts", "locks"];

// ---------------------------------------------------------------------------
// argv spec tables (single source for parsing AND --help rendering)
// ---------------------------------------------------------------------------

type Scalar = string | number | boolean | string[];
type Values = Record<string, Scalar | undefined>;
type Rec = Record<string, unknown>;

type OptKind = "value" | "bool" | "boolopt" | "append" | "multi";
interface OptSpec {
  readonly flag: string;
  readonly dest: string;
  readonly kind: OptKind;
  readonly type?: "int" | "float" | "string";
  readonly choices?: readonly string[];
  readonly required?: boolean;
  readonly defaultValue?: Scalar;
  readonly help?: string;
  readonly metavar?: string;
}
interface PosSpec {
  readonly name: string;
  readonly required: boolean;
  readonly nargs?: "+" | "*";
  readonly choices?: readonly string[];
  readonly help?: string;
}
interface VerbSpec {
  readonly path: readonly string[];
  readonly help: string;
  readonly opts: readonly OptSpec[];
  readonly pos: readonly PosSpec[];
  readonly remainder?: boolean;
}

function val(flag: string, dest: string, extra?: Partial<OptSpec>): OptSpec {
  return { flag, dest, kind: "value", type: "string", ...extra };
}
function num(flag: string, dest: string, extra?: Partial<OptSpec>): OptSpec {
  return { flag, dest, kind: "value", type: "int", ...extra };
}
function flt(flag: string, dest: string, extra?: Partial<OptSpec>): OptSpec {
  return { flag, dest, kind: "value", type: "float", ...extra };
}
function app(flag: string, dest: string, extra?: Partial<OptSpec>): OptSpec {
  return { flag, dest, kind: "append", type: "string", ...extra };
}
function bool(flag: string, dest: string, extra?: Partial<OptSpec>): OptSpec {
  return { flag, dest, kind: "bool", ...extra };
}
function boolopt(flag: string, dest: string, extra?: Partial<OptSpec>): OptSpec {
  return { flag, dest, kind: "boolopt", ...extra };
}
function reqPos(name: string, extra?: Partial<PosSpec>): PosSpec {
  return { name, required: true, ...extra };
}
function verb(
  path: readonly string[],
  help: string,
  opts: readonly OptSpec[] = [],
  pos: readonly PosSpec[] = [],
  extra?: Partial<VerbSpec>,
): VerbSpec {
  return { path, help, opts, pos, ...extra };
}

const AUTO_COMPACT_HELP =
  "Compact after each task.result (pi/opencode/claude-headless only)";

export const SPECS: Readonly<Record<string, VerbSpec>> = {
  "register": verb(["register"], "Register this harness session on the local bus", [
    val("--project", "project", { help: "Project slug (default: git repo name or _global)" }),
    val("--cwd", "cwd", { help: "Working directory (default: current directory)" }),
    val("--alias", "alias", { help: "Optional human-friendly alias (unique per project)" }),
    val("--role", "role", { defaultValue: "peer", help: "Agent role (orchestrator, worker, reviewer, peer, ...)" }),
    val("--mode", "mode", { choices: ALLOWED_MODES, defaultValue: "peer" }),
    val("--listen", "listen", { choices: ALLOWED_LISTEN_MODES, defaultValue: "normal" }),
    val("--model", "model", { help: "Optional model capability slug" }),
    num("--resume-ttl", "resume_ttl", { defaultValue: DEFAULT_RESUME_TTL, help: "Stopped-slot retention seconds" }),
    num("--pid", "pid", { help: "Owning harness process PID" }),
    val("--worktree", "worktree", { help: "Explicit worktree path to bind for stall probing (default: auto-detect linked worktree at register)" }),
    val("--parent", "parent", { help: "Parent session id (<harness>:<native_id>) for spawned child sessions" }),
    boolopt("--auto-compact", "auto_compact", { help: AUTO_COMPACT_HELP }),
  ]),
  "deregister": verb(["deregister"], "Stop/offline this session and release claims", [
    bool("--keep-leases", "keep_leases", { help: "Keep active leases when deregistering" }),
    bool("--purge", "purge", { help: "Mark offline immediately instead of keeping stopped alias slot" }),
    bool("--prune-worktrees", "prune_worktrees", { help: "Remove clean worktrees owned by this session" }),
  ]),
  "heartbeat": verb(["heartbeat"], "Refresh session last_seen and any held master lease", [
    val("--status", "status", { choices: ["online", "idle", "busy"] }),
    val("--worktree", "worktree", { help: "Explicit worktree path to (re)bind for stall probing" }),
    num("--leader-ttl", "leader_ttl", { defaultValue: DEFAULT_LEADER_TTL }),
  ]),
  "listen": verb(["listen"], "Toggle opt-in live delivery mode and optional role/mode/model", [
    val("--mode", "mode", { choices: ALLOWED_MODES }),
    val("--role", "role"),
    val("--alias", "alias"),
    val("--model", "model"),
    boolopt("--auto-compact", "auto_compact", { help: AUTO_COMPACT_HELP }),
  ], [reqPos("listen_mode", { choices: ALLOWED_LISTEN_MODES })]),
  "whoami": verb(["whoami"], "Show resolved <harness>:<session_id> and registration state"),
  "peers": verb(["peers"], "List registered sessions across harnesses (excludes role=subagent unless --all)", [
    val("--project", "project"),
    bool("--all", "include_offline", { help: "Include offline and subagent sessions" }),
  ]),
  "stage-artifact": verb(["stage-artifact"], "Write stdin or file into /tmp/agent-bus-$UID/artifacts/", [
    val("--name", "name", { help: "Short artifact filename/slug (e.g. test-log.txt); defaults to --from-file basename" }),
    val("--from-file", "from_file", { help: "Copy from file path instead of stdin" }),
  ]),
  "send": verb(["send"], "Send a strict typed message envelope", [
    val("--to", "to", { required: true, help: "<harness>:<sid> | @alias | queue:<harness|any>/<role> | board[:<slug>] | project:<slug>" }),
    val("--kind", "kind", { choices: ALLOWED_KINDS, required: true }),
    val("--priority", "priority", { choices: ALLOWED_PRIORITIES }),
    val("--subject", "subject", { required: true, help: "Single-line subject (<= 160 bytes)" }),
    val("--body", "body", { help: "Message body (<= 4096 bytes; <= 8192 for task.result)" }),
    val("--body-file", "body_file", { help: "Read body from path (or '-' for stdin)" }),
    app("--artifact", "artifacts", { help: "Attach verified file path (repeatable)" }),
    val("--require-model", "require_model", { help: "Filter queue claimers/wakes by model (exact or prefix*)" }),
    val("--fork", "fork_ref", { help: "Attach a Context Pack by pack_id or @alias" }),
    val("--verifier", "verifier_target", { help: "Verifier target (queue:... or @alias)" }),
    val("--project", "project"),
    val("--thread", "thread_id"),
    num("--epoch", "epoch", { help: "Master fencing epoch" }),
    val("--idempotency-key", "idempotency_key", { help: "Atomic idempotency key per project" }),
    bool("--compact", "compact", { help: "Ask the worker to compact its context after it replies task.result (pi, opencode, claude-headless only)" }),
    bool("--allow-offline", "allow_offline", { help: "Queue for an offline/stopped/dead-pid direct recipient instead of failing with RECIPIENT_OFFLINE" }),
    bool("--allow-self", "allow_self", { help: "Allow a direct send to self (SELF_REPLY guard override)" }),
    bool("--attest-stdin", "attest_stdin", { help: "Read a structured-attestation token from stdin (adapter-minted; needs --body/--body-file)" }),
  ]),
  "post": verb(["post"], "Publish a canonical Board Post with selective @mention wakeups", [
    val("--subject", "subject", { required: true, help: "Single-line subject (<= 160 bytes)" }),
    val("--body", "body", { help: "Post body (<= 4096 bytes)" }),
    val("--body-file", "body_file", { help: "Read body from path (or '-' for stdin)" }),
    val("--kind", "kind", { choices: ALLOWED_KINDS, defaultValue: "notice" }),
    val("--priority", "priority", { choices: ALLOWED_PRIORITIES }),
    app("--mention", "mentions", { help: "Explicit @alias or <harness>:<sid> mention" }),
    bool("--allow-unregistered-mentions", "allow_unregistered_mentions"),
    app("--artifact", "artifacts"),
    val("--fork", "fork_ref", { help: "Attach a Context Pack by pack_id or @alias" }),
    val("--project", "project"),
    val("--thread", "thread_id"),
    num("--epoch", "epoch"),
    val("--idempotency-key", "idempotency_key"),
    bool("--attest-stdin", "attest_stdin", { help: "Read a structured-attestation token from stdin (adapter-minted; needs --body/--body-file)" }),
  ]),
  "board": verb(["board"], "Read paginated shared project board or launch interactive TUI", [
    val("--project", "project"),
    num("--after-seq", "after_seq"),
    num("--before-seq", "before_seq"),
    val("--thread", "thread_id"),
    val("--mention", "mention"),
    val("--kind", "kind", { choices: ALLOWED_KINDS }),
    num("--limit", "limit", { defaultValue: 30 }),
    bool("--tui", "tui", { help: "Launch interactive curses board TUI" }),
    val("--dump-frame", "dump_frame", { help: "Render non-interactive snapshot frame at WxH (e.g. 100x28)" }),
    val("--view", "view", { choices: ALLOWED_TUI_VIEWS, defaultValue: "board" }),
  ]),
  "reply": verb(["reply"], "Reply to an existing message id", [
    val("--kind", "kind", { choices: ALLOWED_KINDS, defaultValue: "reply" }),
    val("--priority", "priority", { choices: ALLOWED_PRIORITIES }),
    val("--to", "to", { help: "Override recipient" }),
    val("--subject", "subject"),
    val("--body", "body"),
    val("--body-file", "body_file"),
    app("--artifact", "artifacts"),
    bool("--private", "private", { help: "Send private direct reply even if parent was a Board Post" }),
    num("--epoch", "epoch"),
    bool("--allow-offline", "allow_offline", { help: "Queue for an offline/stopped/dead-pid direct recipient instead of failing with RECIPIENT_OFFLINE" }),
    bool("--allow-self", "allow_self", { help: "Allow a reply that resolves to self (SELF_REPLY guard override)" }),
    bool("--attest-stdin", "attest_stdin", { help: "Read a structured-attestation token from stdin (adapter-minted; needs --body/--body-file)" }),
  ], [reqPos("parent_id", { help: "Message ID to reply to" })]),
  "fanout": verb(["fanout"], "Atomically fan out sharded task.assign slices + public brief", [
    val("--to", "to", { required: true, help: "queue:<harness|any>/<role> | @alias | <harness>:<sid>" }),
    val("--subject", "subject", { required: true }),
    app("--slice", "slices", { help: "Slice target (repeatable)" }),
    num("--count", "count", { help: "Number of generic slices if --slice is omitted" }),
    val("--brief", "brief", { help: "Optional shared brief text staged as artifact" }),
    val("--brief-file", "brief_file", { help: "Optional brief file path staged as artifact" }),
    val("--priority", "priority", { choices: ALLOWED_PRIORITIES }),
    val("--require-model", "require_model"),
    val("--fork", "fork_ref"),
    val("--verifier", "verifier_target"),
    val("--project", "project"),
    num("--epoch", "epoch"),
    val("--idempotency-key", "idempotency_key"),
    bool("--compact", "compact", { help: "Ask the worker to compact its context after it replies task.result (pi, opencode, claude-headless only)" }),
    val("--wave", "wave_id", { help: "Wave id: tag slices into this wave (needs --worktree-per-slice)" }),
    bool("--worktree-per-slice", "worktree_per_slice", { help: "One branch worktree + glob lease per slice (slice = glob); needs --wave" }),
    val("--base", "base", { help: "Base branch for slice worktrees (default: the wave's base; fix rounds pass the integration branch)" }),
  ]),
  "cancel": verb(["cancel"], "Cancel a task or entire fanout batch with scoped authorization", [
    val("--reason", "reason", { defaultValue: "cancelled" }),
    num("--epoch", "epoch"),
  ], [reqPos("target_id", { help: "Message ID or fanout_id" })]),
  "handoff-task": verb(["handoff-task"], "Hand off an in-progress task + Worktree + Leases + Context Pack", [
    val("--to", "to", { help: "Override target (default: original queue/target)" }),
    val("--require-model", "require_model"),
    val("--worktree", "worktree_name", { help: "Active worktree name to transfer ownership" }),
    val("--fork", "fork_ref", { help: "Context Pack to attach" }),
  ], [reqPos("message_id")]),
  "context create": verb(["context", "create"], "Create a Context Pack", [
    val("--name", "name", { required: true }),
    val("--summary", "summary"),
    val("--summary-file", "summary_file"),
    { flag: "--files", dest: "files", kind: "multi", type: "string" },
    app("--artifact", "artifacts"),
    val("--project", "project"),
  ]),
  "context show": verb(["context", "show"], "Show a Context Pack", [], [reqPos("pack_id")]),
  "context list": verb(["context", "list"], "List Context Packs", [
    val("--project", "project"),
    num("--limit", "limit", { defaultValue: 50 }),
  ]),
  "worktree create": verb(["worktree", "create"], "Create a linked worktree + bound leases", [
    val("--mode", "mode", { choices: ALLOWED_WORKTREE_MODES, defaultValue: "share" }),
    val("--base-ref", "base_ref", { defaultValue: "HEAD" }),
    val("--cwd", "cwd"),
    val("--project", "project"),
    app("--glob", "globs"),
    app("--resource", "resources"),
    num("--ttl", "ttl", { defaultValue: DEFAULT_LEASE_TTL }),
  ], [reqPos("name")]),
  "worktree list": verb(["worktree", "list"], "List worktrees", [
    val("--project", "project"),
    bool("--all", "include_removed"),
  ]),
  "worktree inspect": verb(["worktree", "inspect"], "Inspect a worktree", [
    val("--project", "project"),
  ], [reqPos("name")]),
  "worktree conflicts": verb(["worktree", "conflicts"], "Detect overlapping worktree files", [
    val("--project", "project"),
  ]),
  "worktree remove": verb(["worktree", "remove"], "Remove a worktree", [
    val("--project", "project"),
    bool("--force", "force"),
    val("--merged-into", "merged_into", { help: "Count unmerged commits against this ref instead of the repo HEAD" }),
  ], [reqPos("name")]),
  "wave open": verb(["wave", "open"], "Open a wave (integration branch)", [
    val("--base", "base", { required: true, help: "Base ref (HEAD resolves to the current local branch)" }),
    val("--branch", "branch", { help: "Integration branch name (default wave-<id>-int)" }),
    val("--cwd", "cwd"),
    val("--project", "project"),
    num("--epoch", "epoch"),
  ]),
  "wave status": verb(["wave", "status"], "Show wave status", [
    num("--epoch", "epoch"),
  ], [reqPos("wave_id")]),
  "wave integrate": verb(["wave", "integrate"], "Merge slice branches into the integration branch", [
    bool("--review", "review", { help: "Create one review task for the integration branch" }),
    bool("--independent", "independent", { help: "With --review: reviewer vendor must differ from every slice vendor" }),
    val("--verifier", "verifier_target"),
    bool("--cleanup", "cleanup", { help: "Remove merged slice worktrees" }),
    num("--epoch", "epoch"),
  ], [reqPos("wave_id")]),
  "wave land": verb(["wave", "land"], "Land the integration branch into its base", [
    bool("--force", "force", { help: "Land despite a pending review" }),
    bool("--keep-worktree", "keep_worktree"),
    num("--epoch", "epoch"),
  ], [reqPos("wave_id")]),
  "wave abandon": verb(["wave", "abandon"], "Abandon a wave", [
    num("--epoch", "epoch"),
  ], [reqPos("wave_id")]),
  "swarm init": verb(["swarm", "init"], "Initialise the per-project Swarm Ledger run", [
    val("--title", "title", { required: true }),
    val("--goal", "goal", { defaultValue: "" }),
    val("--verifier", "verifier_target"),
    val("--request-file", "request_file", { help: "Original request (file or '-') stored as the run's request Context Pack" }),
    bool("--independent-verify", "independent_verify", { help: "Reviews must be claimed/verified by a Session of a different model vendor (or a human)" }),
    val("--project", "project"),
  ]),
  "swarm title": verb(["swarm", "title"], "Update swarm title/goal/verifier", [
    val("--title", "title"),
    val("--goal", "goal"),
    val("--verifier", "verifier_target"),
    val("--project", "project"),
  ]),
  "swarm close": verb(["swarm", "close"], "Close the active swarm run", [
    val("--project", "project"),
  ]),
  "swarm status": verb(["swarm", "status"], "Show swarm run status", [
    val("--project", "project"),
  ]),
  "tasks add": verb(["tasks", "add"], "Add a Swarm Ledger task", [
    val("--title", "title", { required: true }),
    val("--workstream", "workstream", { defaultValue: "default" }),
    val("--owner", "owner"),
    val("--verifier", "verifier_target"),
    val("--worktree", "worktree"),
    app("--depends-on", "depends_on", { metavar: "ID[,ID...]", help: "Task dependency (repeatable, comma-separated allowed)" }),
    val("--project", "project"),
  ]),
  "tasks update": verb(["tasks", "update"], "Update a Swarm Ledger task", [
    val("--state", "state", { choices: ALLOWED_SWARM_TASK_STATES }),
    val("--owner", "owner"),
    val("--waited-on", "waited_on"),
    val("--workstream", "workstream"),
    val("--artifact", "artifact"),
    val("--notes", "notes"),
  ], [reqPos("task_id")]),
  "tasks verify": verb(["tasks", "verify"], "Approve or requeue a task in review (Verifier Gate)", [
    bool("--approve", "approve"),
    bool("--requeue", "requeue"),
    val("--reason", "reason"),
  ], [reqPos("task_id")]),
  "tasks list": verb(["tasks", "list"], "List Swarm Ledger tasks", [
    val("--project", "project"),
    val("--state", "state", { choices: ALLOWED_SWARM_TASK_STATES }),
    val("--workstream", "workstream"),
  ]),
  "monitor": verb(["monitor"], "Detect Coordination Stalls and optionally emit single-target nudges", [
    val("--project", "project"),
    num("--idle-threshold", "idle_threshold", { defaultValue: DEFAULT_STALL_IDLE_THRESHOLD }),
    num("--ack-threshold", "ack_threshold", { defaultValue: DEFAULT_STALL_ACK_THRESHOLD }),
    num("--queue-threshold", "queue_threshold", { defaultValue: DEFAULT_STALL_QUEUE_THRESHOLD }),
    num("--cooldown", "cooldown", { defaultValue: DEFAULT_STALL_COOLDOWN }),
    bool("--notify", "notify", { help: "Post cooldown-deduplicated @mention nudges" }),
  ]),
  "inbox": verb(["inbox"], "Fetch messages addressed to this session", [
    val("--project", "project"),
    bool("--include-low", "include_low"),
    bool("--unread-only", "unread_only"),
    bool("--urgent-only", "urgent_only"),
    bool("--no-mark", "no_mark", { help: "Do not transition queued->delivered" }),
    bool("--auto-ack-info", "auto_ack_info", { help: "Auto-ack reply/notice messages on drain" }),
    num("--limit", "limit", { defaultValue: 50 }),
  ]),
  "ack": verb(["ack"], "Acknowledge handled message id(s)", [], [
    reqPos("message_ids", { nargs: "+" }),
  ]),
  "claim": verb(["claim"], "Atomically claim the next queued task from a role queue", [
    val("--project", "project"),
    app("--queue", "queues", { help: "queue:<harness|any>/<role> (repeatable)" }),
    num("--ttl", "ttl", { defaultValue: DEFAULT_CLAIM_TTL }),
  ]),
  "release-claim": verb(["release-claim"], "Return a claimed queue task back to queued", [], [
    reqPos("message_id"),
  ]),
  "thread": verb(["thread"], "Show full message thread", [], [reqPos("thread_id")]),
  "wait": verb(["wait"], "Zero-token blocking waiter (with heartbeat & coalescing)", [
    val("--project", "project"),
    bool("--once", "once", { defaultValue: true, help: "Exit after delivering one coalesced batch (default)" }),
    flt("--timeout", "timeout", { defaultValue: 0, help: "Seconds before timeout (0 = wait indefinitely)" }),
    num("--coalesce-ms", "coalesce_ms", { defaultValue: DEFAULT_COALESCE_MS }),
    bool("--heartbeat", "heartbeat", { help: "Renew session & master heartbeat every 30s while waiting" }),
    num("--heartbeat-interval", "heartbeat_interval", { defaultValue: DEFAULT_HEARTBEAT_INTERVAL }),
    bool("--queues", "queues", { help: "Also wake on matching role-queue tasks" }),
    bool("--auto-claim", "auto_claim", { help: "Atomically claim a matching queue task on wake" }),
    num("--owner-pid", "owner_pid", { help: "Override parent PID monitored for exit" }),
  ]),
  "headless": verb(["headless"], "Run a headless worker that executes bus tasks through a harness CLI", [
    val("--session-uuid", "session_uuid", { help: "Resume this claude session id instead of starting a new one" }),
    val("--project", "project"),
    val("--cwd", "cwd", { help: "Working directory for claude (default: current directory)" }),
    val("--alias", "alias"),
    val("--role", "role", { defaultValue: "worker" }),
    bool("--queues", "queues", { help: "Also claim matching role-queue tasks" }),
    val("--claude-bin", "claude_bin", { defaultValue: "claude" }),
    val("--permission-mode", "permission_mode", { defaultValue: "bypassPermissions", help: "Passed to claude --permission-mode" }),
    flt("--timeout", "timeout", { defaultValue: 1800, help: "Per-task claude -p timeout in seconds" }),
    val("--accept-from", "accept_from", { help: "Comma-separated sender sessions; only their PID-attested tasks (snapshot tuple still current) run" }),
  ], [reqPos("worker_harness", { choices: ["claude"], help: "Harness to drive (only claude today)" })], { remainder: true }),
  "lease acquire": verb(["lease", "acquire"], "Acquire file-glob/task/resource leases", [
    val("--project", "project"),
    app("--glob", "globs"),
    app("--task", "tasks"),
    app("--resource", "resources"),
    num("--ttl", "ttl", { defaultValue: DEFAULT_LEASE_TTL }),
    num("--epoch", "epoch"),
  ]),
  "lease check": verb(["lease", "check"], "Check leases for conflicts (exit 4 on conflict)", [
    val("--project", "project"),
    app("--glob", "globs"),
    app("--task", "tasks"),
    app("--resource", "resources"),
  ]),
  "lease renew": verb(["lease", "renew"], "Renew leases", [
    val("--project", "project"),
    app("--id", "lease_ids"),
    num("--ttl", "ttl", { defaultValue: DEFAULT_LEASE_TTL }),
  ]),
  "lease release": verb(["lease", "release"], "Release leases", [
    val("--project", "project"),
    app("--id", "lease_ids"),
    bool("--force", "force", { help: "Force-release any lease ID (human override)" }),
  ]),
  "lease list": verb(["lease", "list"], "List active leases", [
    val("--project", "project"),
    val("--kind", "kind", { choices: ALLOWED_LEASE_KINDS }),
  ]),
  "leader status": verb(["leader", "status"], "Show per-project master status", [
    val("--project", "project"),
  ]),
  "leader claim": verb(["leader", "claim"], "Claim project mastership", [
    val("--project", "project"),
    num("--ttl", "ttl", { defaultValue: DEFAULT_LEADER_TTL }),
  ]),
  "leader checkpoint": verb(["leader", "checkpoint"], "Save a leader checkpoint", [
    val("--project", "project"),
    val("--ledger", "ledger_path"),
    val("--summary", "summary"),
    num("--epoch", "epoch"),
  ]),
  "leader release": verb(["leader", "release"], "Release project mastership", [
    val("--project", "project"),
  ]),
  "leader transfer": verb(["leader", "transfer"], "Human force-transfer mastership to another session", [
    val("--project", "project"),
    val("--to", "to", { required: true, help: "Target session_id (<harness>:<native_id>)" }),
    num("--ttl", "ttl", { defaultValue: DEFAULT_LEADER_TTL }),
  ]),
  "escalations": verb(["escalations"], "List open decision.needed and blocker messages", [
    val("--project", "project"),
  ]),
  "status": verb(["status"], "Show bus overview across projects, sessions, masters, and leases", [
    val("--project", "project"),
    bool("--all", "include_offline"),
  ]),
  "model set": verb(["model", "set"], "Record a desired model for pi target(s): <provider>/<model-id>[:thinking]", [
    val("--to", "to", { help: "Explicit session id or @alias (default: whole project fleet)" }),
    val("--project", "project"),
    num("--epoch", "epoch"),
  ], [reqPos("model")]),
  "model applied": verb(["model", "applied"], "Pi adapter only: confirm this session applied the switch", [
    num("--generation", "generation", { required: true }),
    val("--model", "model"),
  ]),
  "model failed": verb(["model", "failed"], "Pi adapter only: confirm this session failed the switch", [
    num("--generation", "generation", { required: true }),
    val("--reason", "reason", { required: true }),
  ]),
  "model cleared": verb(["model", "cleared"], "Pi adapter only: local user overrode a pending switch; cancel it", [
    num("--generation", "generation", { required: true }),
  ]),
  "watch": verb(["watch"], "Tail live audit events across harnesses", [
    val("--project", "project"),
    num("--poll-ms", "poll_ms", { defaultValue: 500 }),
    num("--since", "since", { defaultValue: 0 }),
  ]),
  "gc": verb(["gc"], "Reap dead PIDs, expired leases, and stale queue claims", [
    bool("--reap-hung", "reap_hung", { help: "Human-only: SIGTERM peers flagged WORKER_STALLED (probe runs inline)" }),
    bool("--prune-targets", "prune_targets", { help: "Human-only: delete stale target/ dirs in linked worktrees of --project" }),
    val("--project", "project", { help: "Project slug (required for --prune-targets)" }),
    num("--older-than-hours", "older_than_hours", { defaultValue: 24, help: "Age threshold in hours for --prune-targets (default 24)" }),
    bool("--dry-run", "dry_run", { help: "Report only; send no signal and delete nothing" }),
  ]),
  "trust add": trustVerb("add"),
  "trust deny": trustVerb("deny"),
  "trust revoke": trustVerb("revoke"),
  "trust project": verb(["trust", "project"], "Human-only: grant/revoke project-wide trust for a slug", [
    bool("--revoke", "revoke", { help: "Revoke the project trust grant" }),
  ], [reqPos("project", { help: "Project slug to trust" })]),
  "trust list": verb(["trust", "list"], "List peer-trust grants and project trust"),
  "block add": verb(["block", "add"], "Block a sender pattern; direct sends get synchronous stop feedback", [
    val("--reason", "reason"),
    val("--for", "for_recipient", { help: "Recipient session to edit (default: your own; human terminal may override)" }),
  ], [reqPos("pattern")]),
  "block remove": verb(["block", "remove"], "Remove a blocklist pattern", [
    val("--for", "for_recipient"),
  ], [reqPos("pattern")]),
  "block list": verb(["block", "list"], "List blocklist patterns", [
    val("--for", "for_recipient"),
  ]),
  "allowlist set": verb(["allowlist", "set"], "Replace the allow-list patterns and set mode (reject|mute)", [
    val("--mode", "mode", { choices: ["reject", "mute"], defaultValue: "reject" }),
    val("--for", "for_recipient"),
  ], [reqPos("patterns", { nargs: "+" })]),
  "allowlist add": verb(["allowlist", "add"], "Add one allow-list pattern (activates reject mode when open)", [
    val("--mode", "mode", { choices: ["reject", "mute"] }),
    val("--for", "for_recipient"),
  ], [reqPos("pattern")]),
  "allowlist remove": verb(["allowlist", "remove"], "Remove one allow-list pattern", [
    val("--for", "for_recipient"),
  ], [reqPos("pattern")]),
  "allowlist off": verb(["allowlist", "off"], "Disable the allow-list and clear its patterns", [
    val("--for", "for_recipient"),
  ]),
  "allowlist list": verb(["allowlist", "list"], "Show filter mode and rules", [
    val("--for", "for_recipient"),
  ]),
  "attest mint": verb(["attest", "mint"], "Mint a token bound to one exact op; printed to stdout only. Requires this CLI to be a direct child of the session owner process", [
    val("--op", "op", { choices: ["send", "trust"], required: true }),
    val("--to", "to", { required: true, help: "Digest target: recipient / queue:... / project:... / board:<slug> for send; recipient session for trust" }),
    val("--kind", "kind", { help: "Message kind (send op, required)" }),
    val("--body", "body"),
    val("--body-file", "body_file"),
    val("--decision", "decision", { choices: ["trust", "deny", "revoke"], help: "Trust decision (trust op, required)" }),
  ]),
  "usage report": verb(["usage", "report"], "Record one usage row for a spawn (idempotent on --spawn-id)", [
    val("--spawn-id", "spawn_id", { required: true, help: "Idempotency key for this spawn" }),
    val("--parent", "parent", { required: true, help: "Parent session id the spend belongs under" }),
    val("--child", "child_session_id", { help: "Child session id (default: reporter for source=self)" }),
    val("--agent", "agent"),
    val("--model", "model"),
    num("--input", "input_tokens", { defaultValue: 0 }),
    num("--output", "output_tokens", { defaultValue: 0 }),
    num("--cache-read", "cache_read", { defaultValue: 0 }),
    num("--cache-write", "cache_write", { defaultValue: 0 }),
    flt("--cost", "cost_usd", { defaultValue: 0 }),
    num("--turns", "turns", { defaultValue: 0 }),
    num("--context-tokens", "context_tokens", { defaultValue: 0 }),
    val("--source", "source", { choices: ["self", "parent"], help: "Report source (default: inferred from reporter vs --parent)" }),
  ]),
  "usage summary": verb(["usage", "summary"], "Roll up usage events (dual metrics) plus unknown/unlogged spawns", [
    val("--parent", "parent", { help: "Filter to spawns under this parent session" }),
    val("--project", "project", { help: "Filter to this project slug" }),
  ]),
  "archive": verb(["archive"], "Snapshot bus DB and audit log to ~/.local/state/agent-bus/archive", [
    val("--dest", "dest", { help: "Override archive base directory" }),
  ]),
  "quota pause": verb(["quota", "pause"], "Pause this session's quota (graceful)", [
    val("--reason", "reason"),
    num("--resume-after", "resume_after", { help: "Auto-resume cooldown seconds" }),
    bool("--requeue-claimed", "requeue_claimed", { help: "Return in-flight claimed tasks to queued" }),
  ]),
  "quota resume": verb(["quota", "resume"], "Resume after quota pause", [
    val("--model", "model", { help: "Optional updated model slug on resume" }),
  ]),
  "daemon start": verb(["daemon", "start"], "Start daemon (human terminal only); spawns background child unless --foreground", [
    bool("--foreground", "foreground", { help: "Run sweep loop in this process (used by the background child)" }),
    num("--sweep-interval", "sweep_interval", { defaultValue: 15, help: "Seconds between sweeps (default 15)" }),
    num("--worktree-idle-ttl", "worktree_idle_ttl", { defaultValue: 1800, help: "Worktree inactivity seconds before WORKER_STALLED (default 1800)" }),
    num("--transcript-idle-ttl", "transcript_idle_ttl", { defaultValue: 600, help: "Transcript inactivity seconds before WORKER_STALLED (default 600)" }),
    bool("--no-probe-logs", "no_probe_logs", { help: "Disable pi/claude JSONL error tailing" }),
    bool("--allow-leader-reap", "allow_leader_reap", { help: "Opt in: daemon may SIGTERM/SIGKILL a leader-requested peer (3-lock gated)" }),
    bool("--allow-leader-cleanup", "allow_leader_cleanup", { help: "Opt in: daemon may prune clean/merged worktrees and stale target/ dirs on leader request" }),
    num("--reap-grace-seconds", "reap_grace_seconds", { defaultValue: 10, help: "Seconds between reap SIGTERM and SIGKILL decision tick (default 10)" }),
    num("--stale-target-hours", "stale_target_hours", { defaultValue: 24, help: "Age threshold in hours for prune-targets (default 24)" }),
  ]),
  "daemon stop": verb(["daemon", "stop"], "Stop daemon recorded in daemon.lock (human terminal only)"),
  "daemon status": verb(["daemon", "status"], "Show daemon lockfile status + version drift"),
  "daemon launchd-plist": verb(["daemon", "launchd-plist"], "Print macOS launchd plist to stdout only (never installs)"),
  "daemon reap-peer": verb(["daemon", "reap-peer"], "Enqueue a 3-lock-gated reap of a peer session (daemon must run with --allow-leader-reap)", [
    num("--epoch", "epoch", { required: true, help: "Your live leader epoch for the project" }),
    val("--project", "project", { help: "Project slug (default: detected from cwd)" }),
    val("--reason", "reason", { help: "Optional reason recorded in the request payload" }),
  ], [reqPos("session_id", { help: "Target session_id to reap" })]),
  "daemon prune-worktree": verb(["daemon", "prune-worktree"], "Enqueue removal of a clean, merged linked worktree (daemon must run with --allow-leader-cleanup)", [
    val("--merged-into", "merged_into", { required: true, help: "Ref the worktree branch must already be merged into" }),
    num("--epoch", "epoch", { required: true, help: "Your live leader epoch for the project" }),
    val("--project", "project", { help: "Project slug (default: detected from cwd)" }),
  ], [reqPos("name", { help: "Worktree name" })]),
  "daemon prune-targets": verb(["daemon", "prune-targets"], "Enqueue pruning of stale target/ dirs in linked worktrees (daemon must run with --allow-leader-cleanup)", [
    val("--project", "project", { required: true, help: "Project slug" }),
    num("--epoch", "epoch", { required: true, help: "Your live leader epoch for the project" }),
    bool("--dry-run", "dry_run", { help: "Report stale target/ dirs without deleting" }),
  ]),
};

function trustVerb(name: string): VerbSpec {
  const opts: OptSpec[] = [
    val("--from", "from_session", { required: true, help: "Sender session id" }),
    bool("--attest-stdin", "attest_stdin", { help: "Read a structured-attestation token from stdin (adapter-minted)" }),
    val("--confirm-message-id", "confirm_message_id", { help: "Bind this decision to an evidenced message id; stale sender snapshots are refused" }),
  ];
  if (name === "deny") {
    opts.push(bool("--block", "block", { help: "Also block the sender on this session (sender_filters)" }));
  }
  return verb(["trust", name], `Record a peer-trust decision (${name})`, opts);
}

export const GROUPS: Readonly<Record<string, { readonly help: string; readonly subs: readonly string[] }>> = {
  "quota": { help: "Manage graceful Quota Pause and resume", subs: ["pause", "resume"] },
  "daemon": { help: "Optional sidecar daemon: flock lockfile + sweep loop (no socket); CLI works serverless when off", subs: ["start", "stop", "status", "launchd-plist", "reap-peer", "prune-worktree", "prune-targets"] },
  "context": { help: "Create and inspect firewall-bounded Context Packs", subs: ["create", "show", "list"] },
  "worktree": { help: "Manage isolated Git Worktree Workspaces + bound Leases", subs: ["create", "list", "inspect", "conflicts", "remove"] },
  "wave": { help: "Wave playbook: integration branch, slice merges, review, land", subs: ["open", "status", "integrate", "land", "abandon"] },
  "swarm": { help: "Manage per-project Swarm Ledger run metadata", subs: ["init", "title", "close", "status"] },
  "tasks": { help: "Manage Swarm Ledger workstream slices and Verifier Gate", subs: ["add", "update", "verify", "list"] },
  "lease": { help: "Manage atomic file-glob, task, and resource leases", subs: ["acquire", "check", "renew", "release", "list"] },
  "leader": { help: "Per-project master election, checkpointing, and failover", subs: ["status", "claim", "checkpoint", "release", "transfer"] },
  "model": { help: "Pi-only fleet model switch (desired-model record + spool wake)", subs: ["set", "applied", "failed", "cleared"] },
  "trust": { help: "Record trust decisions for peers (PID-attested caller; grants bind sender incarnation)", subs: ["add", "deny", "revoke", "project", "list"] },
  "block": { help: "Manage this session's sender blocklist (pattern: <harness>:<sid>, @alias, or role:<role>)", subs: ["add", "remove", "list"] },
  "allowlist": { help: "Manage this session's PID-attested sender allow-list", subs: ["set", "add", "remove", "off", "list"] },
  "attest": { help: "Structured attestation: adapter-minted single-use tokens (direct child of the session owner process only)", subs: ["mint"] },
  "usage": { help: "Pi child usage reports: report spend per spawn, summarise rollups", subs: ["report", "summary"] },
};

export const LEAF_VERBS: readonly string[] = Object.keys(SPECS).sort();
export const TOP_VERBS: readonly string[] = [
  ...new Set([...Object.values(SPECS).map((s) => s.path[0]).filter((p): p is string => p !== undefined), ...Object.keys(GROUPS)]),
].sort();

// ---------------------------------------------------------------------------
// help rendering
// ---------------------------------------------------------------------------

function metavarFor(o: OptSpec): string {
  if (o.metavar !== undefined) return o.metavar;
  if (o.choices !== undefined) return `{${o.choices.join(",")}}`;
  const base = o.dest.toUpperCase();
  return base;
}

function optUsage(o: OptSpec): string {
  if (o.kind === "bool") return `[${o.flag}]`;
  if (o.kind === "boolopt") return `[${o.flag}]`;
  const m = metavarFor(o);
  return o.required === true ? `${o.flag} ${m}` : `[${o.flag} ${m}]`;
}

function verbHelp(spec: VerbSpec): string {
  const prog = `agent-bus ${spec.path.join(" ")}`;
  const parts: string[] = [prog, "[-h]"];
  for (const o of spec.opts) parts.push(optUsage(o));
  for (const p of spec.pos) {
    const name = p.choices !== undefined ? `{${p.choices.join(",")}}` : p.name.toUpperCase();
    parts.push(p.required ? name : `[${name}]`);
  }
  if (spec.remainder === true) parts.push("[extra_args ...]");
  const lines: string[] = [`usage: ${parts.join(" ")}`, "", spec.help];
  if (spec.pos.length > 0) {
    lines.push("", "positional arguments:");
    for (const p of spec.pos) lines.push(`  ${p.name}  ${p.help ?? ""}`.trimEnd());
  }
  lines.push("", "options:");
  lines.push("  -h, --help  show this help message and exit");
  for (const o of spec.opts) {
    const shown = o.kind === "bool" ? o.flag : o.kind === "boolopt" ? `${o.flag} | --no-${o.flag.slice(2)}` : `${o.flag} ${metavarFor(o)}`;
    lines.push(`  ${shown}  ${o.help ?? ""}`.trimEnd());
  }
  return lines.join("\n");
}

function topHelp(): string {
  const lines: string[] = [
    "usage: agent-bus [-h] [--version] [--bus-dir BUS_DIR] [--harness HARNESS] [--session SESSION] [--json] {"
      + TOP_VERBS.join(",") + "} ...",
    "",
    "Strictly local, auditable cross-harness agent communication & coordination bus.",
    "",
    "options:",
    "  -h, --help  show this help message and exit",
    `  --version  show program's version number and exit`,
    "  --bus-dir BUS_DIR  Override bus directory (default /tmp/agent-bus-$UID)",
    "  --harness HARNESS  Harness slug (e.g. pi, claude, agy, opencode)",
    "  --session SESSION  Session ID (<harness>:<native_id> or native_id with --harness)",
    "  --json  Emit JSON output",
    "",
    "commands:",
  ];
  for (const name of TOP_VERBS) {
    const group = GROUPS[name];
    const help = group !== undefined ? group.help : (SPECS[name]?.help ?? "");
    lines.push(`  ${name}  ${help}`.trimEnd());
  }
  return lines.join("\n");
}

function groupHelp(name: string): string {
  const group = GROUPS[name];
  const subs = group !== undefined ? group.subs : [];
  const lines: string[] = [
    `usage: agent-bus ${name} [-h] {${subs.join(",")}} ...`,
    "",
    group !== undefined ? group.help : "",
    "",
    "options:",
    "  -h, --help  show this help message and exit",
    "",
    "commands:",
  ];
  for (const sub of subs) {
    lines.push(`  ${sub}  ${SPECS[`${name} ${sub}`]?.help ?? ""}`.trimEnd());
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------

class UsageError extends Error {
  readonly usage: string;
  constructor(message: string, usage: string) {
    super(message);
    this.usage = usage;
  }
}

class HelpShown extends Error {
  readonly text: string;
  constructor(text: string) {
    super(text);
    this.text = text;
  }
}

// ---------------------------------------------------------------------------
// argv parsing (mirrors cli.py _hoist_global_flags + argparse behaviour)
// ---------------------------------------------------------------------------

const GLOBAL_VALUE_FLAGS: readonly string[] = ["--session", "--harness", "--bus-dir"];

export function hoistGlobalFlags(argv: readonly string[]): string[] {
  const front: string[] = [];
  const rest: string[] = [];
  let i = 0;
  while (i < argv.length) {
    const tok = argv[i] as string;
    if (tok === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    if (tok === "--json") {
      front.push(tok);
      i += 1;
      continue;
    }
    let hoisted = false;
    for (const flag of GLOBAL_VALUE_FLAGS) {
      if (tok === flag) {
        front.push(tok);
        if (i + 1 < argv.length) {
          front.push(argv[i + 1] as string);
          i += 2;
        } else {
          i += 1;
        }
        hoisted = true;
        break;
      }
      if (tok.startsWith(`${flag}=`)) {
        front.push(tok);
        i += 1;
        hoisted = true;
        break;
      }
    }
    if (!hoisted) {
      rest.push(tok);
      i += 1;
    }
  }
  return [...front, ...rest];
}

interface Globals {
  readonly busDir: string | undefined;
  readonly harness: string | undefined;
  readonly session: string | undefined;
  readonly json: boolean;
  readonly version: boolean;
  readonly rest: string[];
}

function parseGlobals(tokens: readonly string[]): Globals {
  let busDir: string | undefined;
  let harness: string | undefined;
  let session: string | undefined;
  let json = false;
  let version = false;
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i] as string;
    if (tok === "-h" || tok === "--help") throw new HelpShown(topHelp());
    if (tok === "--version") { version = true; i += 1; continue; }
    if (tok === "--json") { json = true; i += 1; continue; }
    const valueFlags: Array<[string, (v: string) => void]> = [
      ["--bus-dir", (v) => { busDir = v; }],
      ["--harness", (v) => { harness = v; }],
      ["--session", (v) => { session = v; }],
    ];
    let matched = false;
    for (const [flag, setter] of valueFlags) {
      if (tok === flag) {
        const next = tokens[i + 1];
        if (next === undefined) {
          throw new UsageError(`argument ${flag}: expected one argument`, topHelp());
        }
        setter(next);
        i += 2;
        matched = true;
        break;
      }
      if (tok.startsWith(`${flag}=`)) {
        setter(tok.slice(flag.length + 1));
        i += 1;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    if (tok.startsWith("-") && tok !== "-") {
      throw new UsageError(`unrecognized arguments: ${tok}`, topHelp());
    }
    break;
  }
  return { busDir, harness, session, json, version, rest: tokens.slice(i) };
}

function convertValue(o: OptSpec, raw: string, usage: string): Scalar {
  let out: Scalar;
  if (o.type === "int") {
    if (!/^-?\d+$/.test(raw.trim())) {
      throw new UsageError(`argument ${o.flag}: invalid int value: '${raw}'`, usage);
    }
    out = Number.parseInt(raw.trim(), 10);
  } else if (o.type === "float") {
    const n = Number(raw);
    if (raw.trim() === "" || Number.isNaN(n)) {
      throw new UsageError(`argument ${o.flag}: invalid float value: '${raw}'`, usage);
    }
    out = n;
  } else {
    out = raw;
  }
  if (o.choices !== undefined && typeof out === "string" && !o.choices.includes(out)) {
    throw new UsageError(
      `argument ${o.flag}: invalid choice: '${out}' (choose from ${o.choices.map((c) => `'${c}'`).join(", ")})`,
      usage,
    );
  }
  return out;
}

interface ParsedVerb {
  readonly values: Values;
  readonly positionals: string[];
}

function parseVerb(spec: VerbSpec, tokens: readonly string[]): ParsedVerb {
  const usage = verbHelp(spec).split("\n")[0] as string;
  const values: Values = {};
  for (const o of spec.opts) {
    if (o.kind === "append" || o.kind === "multi") values[o.dest] = [];
    else if (o.kind === "bool") values[o.dest] = o.defaultValue ?? false;
    else values[o.dest] = o.defaultValue;
  }
  const positionals: string[] = [];
  const remainderTokens: string[] = [];
  let i = 0;
  let afterDoubleDash = false;
  const byFlag = new Map<string, OptSpec>();
  for (const o of spec.opts) byFlag.set(o.flag, o);

  while (i < tokens.length) {
    const tok = tokens[i] as string;
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      i += 1;
      if (spec.remainder === true) {
        remainderTokens.push("--", ...tokens.slice(i));
        i = tokens.length;
      }
      continue;
    }
    if (!afterDoubleDash && (tok === "-h" || tok === "--help")) {
      throw new HelpShown(verbHelp(spec));
    }
    if (!afterDoubleDash && tok.startsWith("--") && tok.length > 2) {
      const eq = tok.indexOf("=");
      const flag = eq >= 0 ? tok.slice(0, eq) : tok;
      const inline = eq >= 0 ? tok.slice(eq + 1) : undefined;
      let o = byFlag.get(flag);
      let negated = false;
      if (o === undefined) {
        for (const cand of spec.opts) {
          if (cand.kind === "boolopt" && flag === `--no-${cand.flag.slice(2)}`) {
            o = cand;
            negated = true;
            break;
          }
        }
      }
      if (o === undefined) {
        throw new UsageError(`unrecognized arguments: ${tok}`, usage);
      }
      if (o.kind === "bool" || o.kind === "boolopt") {
        if (inline !== undefined) {
          throw new UsageError(`argument ${o.flag}: ignored explicit argument '${inline}'`, usage);
        }
        values[o.dest] = o.kind === "bool" ? true : !negated;
        i += 1;
        continue;
      }
      if (o.kind === "append") {
        let raw = inline;
        if (raw === undefined) {
          const next = tokens[i + 1];
          if (next === undefined) throw new UsageError(`argument ${o.flag}: expected one argument`, usage);
          raw = next;
          i += 1;
        }
        const converted = convertValue(o, raw, usage);
        const list = values[o.dest];
        if (Array.isArray(list)) list.push(String(converted));
        else values[o.dest] = [String(converted)];
        i += 1;
        continue;
      }
      if (o.kind === "multi") {
        const list: string[] = [];
        if (inline !== undefined) {
          list.push(inline);
          i += 1;
        } else {
          i += 1;
          while (i < tokens.length) {
            const nxt = tokens[i] as string;
            if (nxt.startsWith("-") && nxt !== "-") break;
            list.push(nxt);
            i += 1;
          }
        }
        values[o.dest] = list;
        continue;
      }
      // plain value
      let raw = inline;
      if (raw === undefined) {
        const next = tokens[i + 1];
        if (next === undefined) throw new UsageError(`argument ${o.flag}: expected one argument`, usage);
        raw = next;
        i += 1;
      }
      values[o.dest] = convertValue(o, raw, usage);
      i += 1;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-") && tok !== "-" && tok.length > 1 && !/^-[\d.]/.test(tok)) {
      throw new UsageError(`unrecognized arguments: ${tok}`, usage);
    }
    if (spec.remainder === true && positionals.length >= spec.pos.length) {
      remainderTokens.push(tok, ...tokens.slice(i + 1));
      i = tokens.length;
      continue;
    }
    positionals.push(tok);
    i += 1;
  }

  // assign positionals
  let pIdx = 0;
  for (const p of spec.pos) {
    if (p.nargs === "+" || p.nargs === "*") {
      const rest = positionals.slice(pIdx);
      if (p.nargs === "+" && rest.length === 0) {
        throw new UsageError(`the following arguments are required: ${p.name}`, usage);
      }
      values[p.name] = rest;
      pIdx = positionals.length;
      break;
    }
    const got = positionals[pIdx];
    if (got === undefined) {
      if (p.required) throw new UsageError(`the following arguments are required: ${p.name}`, usage);
      values[p.name] = undefined;
    } else {
      if (p.choices !== undefined && !p.choices.includes(got)) {
        throw new UsageError(
          `argument ${p.name}: invalid choice: '${got}' (choose from ${p.choices.map((c) => `'${c}'`).join(", ")})`,
          usage,
        );
      }
      values[p.name] = got;
      pIdx += 1;
    }
  }
  if (pIdx < positionals.length && spec.remainder !== true) {
    throw new UsageError(`unrecognized arguments: ${positionals.slice(pIdx).join(" ")}`, usage);
  }
  if (spec.remainder === true) values["extra_args"] = remainderTokens;

  for (const o of spec.opts) {
    if (o.required !== true) continue;
    const cur = values[o.dest];
    if (cur === undefined) {
      throw new UsageError(`the following arguments are required: ${o.flag}`, usage);
    }
  }
  return { values, positionals };
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function expandUser(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return homedir() + p.slice(1);
  return p;
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => sortDeep(v));
  if (typeof value === "object" && value !== null) {
    const out: Rec = {};
    for (const key of Object.keys(value as Rec).sort()) {
      out[key] = sortDeep((value as Rec)[key]);
    }
    return out;
  }
  return value;
}

function emit(payload: unknown, asJson: boolean, text?: string): void {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(sortDeep(payload), null, 2)}\n`);
  } else if (text !== undefined) {
    process.stdout.write(`${text}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(sortDeep(payload), null, 2)}\n`);
  }
}

let stdinCache: Promise<Buffer> | undefined;
function readStdinAll(): Promise<Buffer> {
  if (stdinCache === undefined) {
    stdinCache = new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      process.stdin.on("data", (c: Buffer) => { chunks.push(c); });
      process.stdin.on("end", () => { resolve(Buffer.concat(chunks)); });
      process.stdin.on("error", reject);
    });
  }
  return stdinCache;
}

async function readBody(body: string | undefined, bodyFile: string | undefined): Promise<string> {
  if (body !== undefined && bodyFile !== undefined) {
    throw new Error("Pass either --body or --body-file, not both");
  }
  if (bodyFile !== undefined) {
    if (bodyFile === "-") return (await readStdinAll()).toString("utf-8");
    return readFileSync(expandUser(bodyFile), "utf-8");
  }
  if (body !== undefined) return body;
  if (process.stdin.isTTY !== true) return (await readStdinAll()).toString("utf-8");
  throw new Error("Provide message content via --body, --body-file, or stdin");
}

async function readAttestToken(values: Values): Promise<string | undefined> {
  if (values["attest_stdin"] !== true) return undefined;
  const token = (await readStdinAll()).toString("utf-8").trim();
  return token === "" ? undefined : token;
}

function str(v: Values, key: string): string | undefined {
  const x = v[key];
  return typeof x === "string" ? x : undefined;
}
function numv(v: Values, key: string): number | undefined {
  const x = v[key];
  return typeof x === "number" ? x : undefined;
}
function boolv(v: Values, key: string): boolean {
  return v[key] === true;
}
function listv(v: Values, key: string): string[] {
  const x = v[key];
  return Array.isArray(x) ? x : [];
}
function posStr(v: Values, key: string): string {
  const x = v[key];
  return typeof x === "string" ? x : "";
}

function asRec(value: unknown): Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Rec)
    : {};
}
function asRecList(value: unknown): Rec[] {
  return Array.isArray(value) ? value.map((v) => asRec(v)) : [];
}
/** Python f-string rendering of a scalar: None/True/False capitalised. */
function pv(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  return String(value);
}
function pyReprStr(value: unknown): string {
  const s = typeof value === "string" ? value : String(value ?? "");
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}
function pair(value: unknown): [unknown, unknown] {
  if (Array.isArray(value)) return [value[0], value[1]];
  const r = asRec(value);
  const first = r["messages"] ?? r["posts"] ?? r["items"] ?? r["rows"] ?? r["task"] ?? [];
  const second = r["senders"] ?? {};
  return [first, second];
}
function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
function errProp(err: unknown, key: string): unknown {
  return typeof err === "object" && err !== null ? (err as Rec)[key] : undefined;
}

// ---------------------------------------------------------------------------
// lazy sibling loading (structural, options-object params mirror Python kwargs)
// ---------------------------------------------------------------------------

type Opts = Record<string, unknown>;
type Awaitable<T> = T | Promise<T>;

interface DbModule {
  open_db(root: string | null): Awaitable<unknown>;
  immediate_tx?: (conn: unknown, fn: (conn: unknown) => unknown) => unknown;
}
interface FirewallModule {
  FirewallError?: new (code: string, message: string) => Error;
  stage_artifact(name: string, data: Buffer, root: string | null): Awaitable<string>;
  format_coalesced_digest(messages: unknown, senders: unknown): Awaitable<string>;
  format_untrusted_message(task: unknown, sender: unknown): Awaitable<string>;
}
interface IdentityModule {
  detect_identity(opts: Opts): Awaitable<unknown>;
  resolve_owner_pid(pid: number): Awaitable<unknown>;
}
interface PathsModule {
  detect_project(): Awaitable<string>;
}
interface SpoolModule {
  is_waiter_active(sessionId: string, root: string | null): Awaitable<boolean>;
}
interface LivenessModule {
  reap_stale(conn: unknown): Awaitable<unknown>;
}
interface MessagingModule {
  register_session(conn: unknown, opts: Opts): Awaitable<Rec>;
  deregister_session(conn: unknown, opts: Opts): Awaitable<boolean>;
  heartbeat_session(conn: unknown, opts: Opts): Awaitable<Rec>;
  set_listen_mode(conn: unknown, opts: Opts): Awaitable<Rec>;
  pause_quota(conn: unknown, opts: Opts): Awaitable<Rec>;
  resume_quota(conn: unknown, opts: Opts): Awaitable<Rec>;
  list_peers(conn: unknown, opts: Opts): Awaitable<unknown>;
  send_message(conn: unknown, opts: Opts): Awaitable<Rec>;
  post_board_message(conn: unknown, opts: Opts): Awaitable<Rec>;
  list_board_posts(conn: unknown, opts: Opts): Awaitable<Rec>;
  reply_message(conn: unknown, opts: Opts): Awaitable<Rec>;
  fanout_tasks(conn: unknown, opts: Opts): Awaitable<Rec>;
  cancel_tasks(conn: unknown, opts: Opts): Awaitable<Rec>;
  handoff_task(conn: unknown, opts: Opts): Awaitable<Rec>;
  fetch_inbox(conn: unknown, opts: Opts): Awaitable<unknown>;
  ack_messages(conn: unknown, opts: Opts): Awaitable<number>;
  claim_queue_task(conn: unknown, opts: Opts): Awaitable<unknown>;
  release_claim(conn: unknown, opts: Opts): Awaitable<boolean>;
  get_thread(conn: unknown, threadId: string, opts: Opts): Awaitable<unknown>;
  wait_for_messages(opts: Opts): Awaitable<Rec>;
  request_model_switch(conn: unknown, opts: Opts): Awaitable<Rec>;
  confirm_model_applied(conn: unknown, opts: Opts): Awaitable<Rec>;
  confirm_model_failed(conn: unknown, opts: Opts): Awaitable<Rec>;
  confirm_model_cleared(conn: unknown, opts: Opts): Awaitable<Rec>;
  record_usage(conn: unknown, opts: Opts): Awaitable<Rec>;
}
interface LedgerModule {
  init_swarm(conn: unknown, opts: Opts): Awaitable<Rec>;
  update_swarm_title(conn: unknown, opts: Opts): Awaitable<Rec>;
  close_swarm(conn: unknown, opts: Opts): Awaitable<Rec>;
  get_swarm_status(conn: unknown, opts: Opts): Awaitable<Rec | null>;
  add_task(conn: unknown, opts: Opts): Awaitable<Rec>;
  update_task(conn: unknown, opts: Opts): Awaitable<Rec>;
  verify_task(conn: unknown, opts: Opts): Awaitable<Rec>;
  list_tasks(conn: unknown, opts: Opts): Awaitable<unknown>;
  usage_summary(conn: unknown, opts: Opts): Awaitable<Rec>;
}
interface LeasesModule {
  acquire_leases(conn: unknown, opts: Opts): Awaitable<unknown>;
  check_leases(conn: unknown, opts: Opts): Awaitable<unknown>;
  list_leases(conn: unknown, opts: Opts): Awaitable<unknown>;
  renew_leases(conn: unknown, opts: Opts): Awaitable<number>;
  release_leases(conn: unknown, opts: Opts): Awaitable<number>;
}
interface LeaderModule {
  claim_leader(conn: unknown, opts: Opts): Awaitable<Rec>;
  checkpoint_leader(conn: unknown, opts: Opts): Awaitable<Rec>;
  get_leader_status(conn: unknown, project: string): Awaitable<Rec | null>;
  release_leader(conn: unknown, opts: Opts): Awaitable<boolean>;
}
interface WavesModule {
  open_wave(conn: unknown, opts: Opts): Awaitable<Rec>;
  wave_status(conn: unknown, opts: Opts): Awaitable<Rec>;
  integrate_wave(conn: unknown, opts: Opts): Awaitable<Rec>;
  land_wave(conn: unknown, opts: Opts): Awaitable<Rec>;
  abandon_wave(conn: unknown, opts: Opts): Awaitable<Rec>;
}
interface WorktreesModule {
  create_worktree(conn: unknown, opts: Opts): Awaitable<Rec>;
  list_worktrees(conn: unknown, opts: Opts): Awaitable<unknown>;
  inspect_worktree(conn: unknown, opts: Opts): Awaitable<Rec>;
  detect_worktree_conflicts(conn: unknown, opts: Opts): Awaitable<unknown>;
  remove_worktree(conn: unknown, opts: Opts): Awaitable<Rec>;
}
interface ContextPacksModule {
  create_context_pack(conn: unknown, opts: Opts): Awaitable<Rec>;
  get_context_pack(conn: unknown, packId: string): Awaitable<Rec>;
  list_context_packs(conn: unknown, opts: Opts): Awaitable<unknown>;
}
interface TrustModule {
  owns_caller(pid: number): Awaitable<boolean>;
  verify_caller(conn: unknown, sessionId: string): Awaitable<boolean>;
  attest_mint(conn: unknown, opts: Opts): Awaitable<string>;
  attest_op_digest_send(sessionId: string, to: string, kind: string, body: string): Awaitable<string>;
  attest_op_digest_trust(to: string, sessionId: string, decision: string): Awaitable<string>;
  trust_project_set(conn: unknown, opts: Opts): Awaitable<Rec>;
  trust_list(conn: unknown, opts: Opts): Awaitable<unknown>;
  list_project_trust(conn: unknown): Awaitable<unknown>;
  trust_set(conn: unknown, opts: Opts): Awaitable<Rec>;
  _require_human_only?: (actor: string) => Awaitable<void>;
}
interface FiltersModule {
  block_add(conn: unknown, opts: Opts): Awaitable<Rec>;
  block_remove(conn: unknown, opts: Opts): Awaitable<Rec>;
  block_list(conn: unknown, opts: Opts): Awaitable<unknown>;
  allowlist_set(conn: unknown, opts: Opts): Awaitable<Rec>;
  allowlist_add(conn: unknown, opts: Opts): Awaitable<Rec>;
  allowlist_remove(conn: unknown, opts: Opts): Awaitable<Rec>;
  allowlist_off(conn: unknown, opts: Opts): Awaitable<Rec>;
  allowlist_list(conn: unknown, opts: Opts): Awaitable<Rec>;
}
interface DaemonModule {
  launchd_plist(root: string | null): Awaitable<string>;
  daemon_status(root: string | null): Awaitable<Rec>;
  start_daemon(opts: Opts): Awaitable<Rec>;
  stop_daemon(opts: Opts): Awaitable<Rec>;
  enqueue_request(conn: unknown, opts: Opts): Awaitable<Rec>;
}
interface WatchModule {
  archive_bus(opts: Opts): Awaitable<string>;
  build_status(conn: unknown, opts: Opts): Awaitable<Rec>;
  format_status_text(status: unknown): Awaitable<string>;
  list_escalations(conn: unknown, opts: Opts): Awaitable<unknown>;
  watch_events(opts: Opts): Awaitable<unknown>;
}
interface MonitorModule {
  analyze_stalls(conn: unknown, opts: Opts): Awaitable<unknown>;
  emit_stall_nudges(conn: unknown, opts: Opts): Awaitable<Rec>;
}
interface HousekeepingModule {
  reap_hung(conn: unknown, opts: Opts): Awaitable<unknown>;
  prune_targets(conn: unknown, project: string, opts: Opts): Awaitable<unknown>;
}
interface TuiModule {
  dump_board_frame(conn: unknown, opts: Opts): Awaitable<string>;
  run_board_tui(opts: Opts): Awaitable<number>;
}
interface HeadlessModule {
  run_worker(opts: Opts): Awaitable<number>;
}

const moduleCache = new Map<string, Promise<unknown>>();
function loadModule<T>(specifier: string): Promise<T> {
  let cached = moduleCache.get(specifier);
  if (cached === undefined) {
    const spec: string = specifier;
    cached = import(spec) as Promise<unknown>;
    moduleCache.set(specifier, cached);
  }
  return cached as Promise<T>;
}
const loadDb = (): Promise<DbModule> => loadModule<DbModule>("./db.ts");
const loadFirewall = (): Promise<FirewallModule> => loadModule<FirewallModule>("./firewall.ts");
const loadIdentity = (): Promise<IdentityModule> => loadModule<IdentityModule>("./identity.ts");
const loadPaths = (): Promise<PathsModule> => loadModule<PathsModule>("./paths.ts");
const loadSpool = (): Promise<SpoolModule> => loadModule<SpoolModule>("./spool.ts");
const loadLiveness = (): Promise<LivenessModule> => loadModule<LivenessModule>("./liveness.ts");
const loadMessaging = (): Promise<MessagingModule> => loadModule<MessagingModule>("./messaging.ts");
const loadLedger = (): Promise<LedgerModule> => loadModule<LedgerModule>("./ledger.ts");
const loadLeases = (): Promise<LeasesModule> => loadModule<LeasesModule>("./leases.ts");
const loadLeader = (): Promise<LeaderModule> => loadModule<LeaderModule>("./leader.ts");
const loadWaves = (): Promise<WavesModule> => loadModule<WavesModule>("./waves.ts");
const loadWorktrees = (): Promise<WorktreesModule> => loadModule<WorktreesModule>("./worktrees.ts");
const loadContextPacks = (): Promise<ContextPacksModule> => loadModule<ContextPacksModule>("./context_packs.ts");
const loadTrust = (): Promise<TrustModule> => loadModule<TrustModule>("./trust.ts");
const loadFilters = (): Promise<FiltersModule> => loadModule<FiltersModule>("./filters.ts");
const loadDaemon = (): Promise<DaemonModule> => loadModule<DaemonModule>("./daemon.ts");
const loadWatch = (): Promise<WatchModule> => loadModule<WatchModule>("./watch.ts");
const loadMonitor = (): Promise<MonitorModule> => loadModule<MonitorModule>("./monitor.ts");
const loadHousekeeping = (): Promise<HousekeepingModule> => loadModule<HousekeepingModule>("./housekeeping.ts");
const loadTui = (): Promise<TuiModule> => loadModule<TuiModule>("./tui.ts");
const loadHeadless = (): Promise<HeadlessModule> => loadModule<HeadlessModule>("./headless.ts");

async function detectProject(): Promise<string> {
  const paths = await loadPaths();
  return paths.detect_project();
}

async function sessionArg(
  g: Globals,
  opts: { allowHumanFallback?: boolean } = {},
): Promise<string> {
  const identity = await loadIdentity();
  const result: unknown = await identity.detect_identity({
    harness: g.harness,
    session: g.session,
    allow_human_fallback: opts.allowHumanFallback ?? false,
  });
  if (Array.isArray(result)) {
    const first = result[0];
    if (typeof first === "string") return first;
    throw new Error("detect_identity returned no session id");
  }
  const rec = asRec(result);
  const sid = rec["session_id"] ?? rec["sessionId"] ?? rec["id"];
  if (typeof sid === "string") return sid;
  throw new Error("detect_identity returned no session id");
}

async function firewallError(code: string, message: string): Promise<Error> {
  try {
    const fw = await loadFirewall();
    if (typeof fw.FirewallError === "function") return new fw.FirewallError(code, message);
  } catch {
    // sibling mid-port: fall through to a duck-typed error (name + code)
  }
  const err = new Error(message);
  err.name = "FirewallError";
  (err as Error & { code: string }).code = code;
  return err;
}

function closeConn(conn: unknown): void {
  const rec = asRec(conn);
  const closeFn = rec["close"];
  if (typeof closeFn === "function") {
    try {
      (closeFn as () => void).call(conn);
    } catch {
      // closing twice / already closed: Python close() is equally best-effort here
    }
  }
}

function dbRowBySession(conn: unknown, sid: string): Rec | null {
  const rec = asRec(conn);
  const prepare = rec["prepare"];
  if (typeof prepare === "function") {
    const stmt = (prepare as (sql: string) => unknown).call(conn, "SELECT * FROM sessions WHERE session_id = ?");
    const stmtRec = asRec(stmt);
    const getFn = stmtRec["get"];
    if (typeof getFn === "function") {
      const row: unknown = (getFn as (...a: unknown[]) => unknown).call(stmt, sid);
      return row === undefined || row === null ? null : asRec(row);
    }
  }
  throw new Error("db connection does not expose prepare().get() (whoami unsupported)");
}

// ---------------------------------------------------------------------------
// error -> exit code map (cli.py except ladder)
// ---------------------------------------------------------------------------

async function classOf(specifier: string, exportName: string): Promise<Function | undefined> {
  try {
    const mod: unknown = await loadModule<Rec>(specifier);
    const ctor = asRec(mod)[exportName];
    return typeof ctor === "function" ? (ctor as Function) : undefined;
  } catch {
    return undefined;
  }
}

function isInstanceOf(err: unknown, ctor: Function | undefined): boolean {
  return ctor !== undefined && err instanceof (ctor as new (...a: never[]) => object);
}

async function reportError(err: unknown, asJson: boolean): Promise<number> {
  const [fwCtor, leaseCtor, leaderCtor, staleCtor, worktreeCtor] = await Promise.all([
    classOf("./firewall.ts", "FirewallError"),
    classOf("./leases.ts", "LeaseConflictError"),
    classOf("./leader.ts", "LeaderConflictError"),
    classOf("./leader.ts", "StaleEpochError"),
    classOf("./worktrees.ts", "WorktreeError"),
  ]);
  const name = err instanceof Error ? err.name : "";
  const message = errMessage(err);
  const code = errProp(err, "code");

  const isFirewall = isInstanceOf(err, fwCtor) || name === "FirewallError";
  const isLease = isInstanceOf(err, leaseCtor) || name === "LeaseConflictError";
  const isLeader = isInstanceOf(err, leaderCtor) || name === "LeaderConflictError";
  const isStale = isInstanceOf(err, staleCtor) || name === "StaleEpochError";
  const isWorktree = isInstanceOf(err, worktreeCtor) || name === "WorktreeError";

  if (isFirewall) {
    const c = typeof code === "string" ? code : "FIREWALL_ERROR";
    if (asJson) process.stderr.write(`${JSON.stringify({ error: c, message })}\n`);
    else process.stderr.write(`agent-bus [${c}]: ${message}\n`);
    return 2;
  }
  if (isLease) {
    if (asJson) process.stderr.write(`${JSON.stringify({ error: "LEASE_CONFLICT", conflicts: errProp(err, "conflicts") ?? [] })}\n`);
    else process.stderr.write(`agent-bus [LEASE_CONFLICT]: ${message}\n`);
    return 4;
  }
  if (isLeader) {
    if (asJson) process.stderr.write(`${JSON.stringify({ error: "LEADER_CONFLICT", current: errProp(err, "current") ?? null })}\n`);
    else process.stderr.write(`agent-bus [LEADER_CONFLICT]: ${message}\n`);
    return 5;
  }
  if (isStale) {
    const pick = (snake: string, camel: string): unknown => errProp(err, snake) ?? errProp(err, camel) ?? null;
    if (asJson) {
      process.stderr.write(`${JSON.stringify({
        error: "STALE_EPOCH",
        project: pick("project", "project"),
        expected_epoch: pick("expected_epoch", "expectedEpoch"),
        actual_epoch: pick("actual_epoch", "actualEpoch"),
        current_holder: pick("current_holder", "currentHolder"),
      })}\n`);
    } else {
      process.stderr.write(`agent-bus [STALE_EPOCH]: ${message}\n`);
    }
    return 6;
  }
  if (isWorktree) {
    const c = typeof code === "string" ? code : "WORKTREE_ERROR";
    if (asJson) process.stderr.write(`${JSON.stringify({ error: c, message })}\n`);
    else process.stderr.write(`agent-bus [${c}]: ${message}\n`);
    return 7;
  }
  if (asJson) process.stderr.write(`${JSON.stringify({ error: "ERROR", message })}\n`);
  else process.stderr.write(`agent-bus [ERROR]: ${message}\n`);
  return 1;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  let asJson = false;
  try {
    const globals = parseGlobals(hoistGlobalFlags(argv));
    asJson = globals.json;
    if (globals.version) {
      process.stdout.write(`agent-bus ${VERSION}\n`);
      return 0;
    }
    const rest = globals.rest;
    const cmd = rest[0];
    if (cmd === undefined) {
      throw new UsageError("the following arguments are required: {commands}", topHelp());
    }

    let key: string;
    let spec: VerbSpec;
    const group = GROUPS[cmd];
    if (group !== undefined) {
      const sub = rest[1];
      if (sub === undefined || sub === "-h" || sub === "--help") {
        if (sub !== undefined) throw new HelpShown(groupHelp(cmd));
        throw new UsageError("the following arguments are required: commands", groupHelp(cmd));
      }
      const found = SPECS[`${cmd} ${sub}`];
      if (found === undefined) {
        throw new UsageError(
          `invalid choice: '${sub}' (choose from ${group.subs.map((s) => `'${s}'`).join(", ")})`,
          groupHelp(cmd),
        );
      }
      key = `${cmd} ${sub}`;
      spec = found;
      rest.splice(0, 2);
    } else {
      const found = SPECS[cmd];
      if (found === undefined) {
        throw new UsageError(
          `invalid choice: '${cmd}' (choose from ${TOP_VERBS.map((s) => `'${s}'`).join(", ")})`,
          topHelp(),
        );
      }
      key = cmd;
      spec = found;
      rest.splice(0, 1);
    }
    const parsed = parseVerb(spec, rest);
    const v = parsed.values;
    if (key === "tasks verify" && boolv(v, "approve") && boolv(v, "requeue")) {
      throw new UsageError(
        "argument --requeue: not allowed with argument --approve",
        "usage: agent-bus tasks verify [-h] (--approve | --requeue) [--reason REASON] task_id",
      );
    }
    if (key === "tasks verify" && !boolv(v, "approve") && !boolv(v, "requeue")) {
      throw new UsageError(
        "one of the arguments --approve --requeue is required",
        "usage: agent-bus tasks verify [-h] (--approve | --requeue) [--reason REASON] task_id",
      );
    }
    const root: string | null = globals.busDir !== undefined ? expandUser(globals.busDir) : null;

    // --- verbs that never open the DB (cli.py pre-conn branches) ---
    if (key === "stage-artifact") {
      const fw = await loadFirewall();
      const fromFile = str(v, "from_file");
      let name = str(v, "name");
      if (name === undefined && fromFile !== undefined) name = basename(fromFile);
      if (name === undefined) {
        throw new UsageError("--name is required when reading from stdin", verbHelp(spec));
      }
      const data: Buffer = fromFile !== undefined
        ? readFileSync(expandUser(fromFile))
        : await readStdinAll();
      const dest = await fw.stage_artifact(name, data, root);
      emit({ artifact: dest, bytes: data.length }, asJson, dest);
      return 0;
    }

    if (key === "watch") {
      const watch = await loadWatch();
      const result: unknown = await watch.watch_events({
        root,
        project: str(v, "project"),
        poll_ms: numv(v, "poll_ms"),
        since_seq: numv(v, "since"),
        as_json: asJson,
      });
      const asyncIter = (result as { [Symbol.asyncIterator]?: unknown } | null)?.[Symbol.asyncIterator];
      if (typeof asyncIter === "function") {
        const iterable = result as AsyncIterable<unknown>;
        for await (const line of iterable) {
          process.stdout.write(typeof line === "string" ? `${line}\n` : `${JSON.stringify(line)}\n`);
        }
      }
      return 0;
    }

    if (key === "archive") {
      const watch = await loadWatch();
      const destBase = str(v, "dest");
      const out = await watch.archive_bus({
        root,
        dest_base: destBase !== undefined ? expandUser(destBase) : undefined,
      });
      emit({ archive_dir: out }, asJson, out);
      return 0;
    }

    if (key === "board" && boolv(v, "tui")) {
      const tui = await loadTui();
      return await tui.run_board_tui({ project: str(v, "project"), root });
    }

    if (key === "headless") {
      const headless = await loadHeadless();
      const extra = listv(v, "extra_args");
      const trimmed = extra[0] === "--" ? extra.slice(1) : extra;
      const cwdRaw = str(v, "cwd");
      const acceptFrom = str(v, "accept_from");
      return await headless.run_worker({
        session_uuid: str(v, "session_uuid"),
        cwd: cwdRaw !== undefined ? expandUser(cwdRaw) : process.cwd(),
        project: str(v, "project"),
        alias: str(v, "alias"),
        role: str(v, "role"),
        claude_bin: str(v, "claude_bin"),
        permission_mode: str(v, "permission_mode"),
        timeout: numv(v, "timeout"),
        queues: boolv(v, "queues"),
        extra_args: trimmed,
        accept_from: acceptFrom !== undefined
          ? acceptFrom.split(",").map((s) => s.trim()).filter((s) => s !== "")
          : undefined,
        root,
      });
    }

    if (key === "wait") {
      const sid = await sessionArg(globals);
      const identity = await loadIdentity();
      let ownerPid: number | undefined;
      let ownerStart: string | undefined;
      const ownerPidArg = numv(v, "owner_pid");
      if (ownerPidArg !== undefined) {
        const resolved: unknown = await identity.resolve_owner_pid(ownerPidArg);
        if (Array.isArray(resolved)) {
          ownerPid = typeof resolved[0] === "number" ? resolved[0] : ownerPidArg;
          ownerStart = typeof resolved[1] === "string" ? resolved[1] : undefined;
        } else {
          const r = asRec(resolved);
          ownerPid = typeof r["pid"] === "number" ? r["pid"] : ownerPidArg;
          const st = r["start"] ?? r["pid_start"] ?? r["owner_pid_start"];
          ownerStart = typeof st === "string" ? st : undefined;
        }
      }
      const messaging = await loadMessaging();
      const res = asRec(await messaging.wait_for_messages({
        session_id: sid,
        project: str(v, "project"),
        timeout: numv(v, "timeout"),
        coalesce_ms: numv(v, "coalesce_ms"),
        heartbeat_interval: boolv(v, "heartbeat") ? numv(v, "heartbeat_interval") : 0,
        include_queues: boolv(v, "queues"),
        auto_claim: boolv(v, "auto_claim"),
        owner_pid: ownerPid,
        owner_pid_start: ownerStart,
        root,
      }));
      const status = res["status"];
      if (status === "received") {
        emit(res, asJson, typeof res["digest"] === "string" ? res["digest"] : "");
        return 0;
      }
      if (status === "timeout") {
        emit(res, asJson, "");
        return 124;
      }
      if (status === "listen_off") {
        emit(res, asJson, "(agent-bus listen_mode is off; waiter stopped)");
        return 0;
      }
      if (status === "already_waiting") {
        emit(res, asJson, "(agent-bus waiter already active for this session)");
        return 0;
      }
      emit(res, asJson, "");
      return 3;
    }

    // --- DB-backed verbs ---
    const db = await loadDb();
    const conn: unknown = await db.open_db(root);
    try {
      return await dispatchWithConn(key, spec, v, globals, root, conn, asJson);
    } finally {
      closeConn(conn);
    }
  } catch (err: unknown) {
    if (err instanceof HelpShown) {
      process.stdout.write(`${err.text}\n`);
      return 0;
    }
    if (err instanceof UsageError) {
      const firstLine = err.usage.split("\n")[0] ?? err.usage;
      const usageLine = firstLine.startsWith("usage:") ? firstLine : `usage: ${firstLine}`;
      process.stderr.write(`${usageLine}\nagent-bus: error: ${err.message}\n`);
      return 2;
    }
    return reportError(err, asJson);
  }
}

async function dispatchWithConn(
  key: string,
  spec: VerbSpec,
  v: Values,
  globals: Globals,
  root: string | null,
  conn: unknown,
  asJson: boolean,
): Promise<number> {
  const emitText = (payload: unknown, text: string): void => { emit(payload, asJson, text); };
  void spec;

  if (key === "register") {
    const sid = await sessionArg(globals);
    const pid = numv(v, "pid");
    if (pid !== undefined && pid !== process.pid) {
      const trust = await loadTrust();
      const owns = await trust.owns_caller(pid);
      if (!owns) {
        throw await firewallError(
          "CALLER_UNVERIFIED",
          "--pid must be this process or an ancestor of it; claiming a foreign pid "
            + "would manufacture PID attestation for a session this process does not own",
        );
      }
    }
    const messaging = await loadMessaging();
    const rec = asRec(await messaging.register_session(conn, {
      session_id: sid,
      project: str(v, "project"),
      cwd: str(v, "cwd"),
      alias: str(v, "alias"),
      role: str(v, "role"),
      mode: str(v, "mode"),
      listen_mode: str(v, "listen"),
      model: str(v, "model"),
      resume_ttl: numv(v, "resume_ttl"),
      pid,
      worktree_path: str(v, "worktree"),
      parent_session_id: str(v, "parent"),
      auto_compact: v["auto_compact"],
      root,
    }));
    const brief = asRec(rec["resume_brief"]);
    const extra = rec["resume_brief"] ? ` reclaimed_slot=${pv(brief["reclaimed_from"])}` : "";
    emitText(rec,
      `registered ${pv(rec["session_id"])} project=${pv(rec["project"])} `
      + `role=${pv(rec["role"])} mode=${pv(rec["mode"])} listen=${pv(rec["listen_mode"])}${extra}`);
    return 0;
  }

  if (key === "deregister") {
    const sid = await sessionArg(globals);
    const messaging = await loadMessaging();
    const ok = await messaging.deregister_session(conn, {
      session_id: sid,
      release_owned_leases: !boolv(v, "keep_leases"),
      purge: boolv(v, "purge"),
      prune_worktrees: boolv(v, "prune_worktrees"),
      root,
    });
    emitText({ deregistered: ok, session_id: sid }, `deregistered=${pv(ok)} ${sid}`);
    return 0;
  }

  if (key === "heartbeat") {
    const sid = await sessionArg(globals);
    const messaging = await loadMessaging();
    const rec = asRec(await messaging.heartbeat_session(conn, {
      session_id: sid,
      status: str(v, "status"),
      worktree_path: str(v, "worktree"),
      leader_ttl: numv(v, "leader_ttl"),
    }));
    emitText(rec, `heartbeat ${pv(rec["session_id"])} status=${pv(rec["status"])} leaders_renewed=${pv(rec["leaders_renewed"])}`);
    return 0;
  }

  if (key === "listen") {
    const sid = await sessionArg(globals);
    const messaging = await loadMessaging();
    const rec = asRec(await messaging.set_listen_mode(conn, {
      session_id: sid,
      listen_mode: posStr(v, "listen_mode"),
      mode: str(v, "mode"),
      role: str(v, "role"),
      alias: str(v, "alias"),
      model: str(v, "model"),
      auto_compact: v["auto_compact"],
      root,
    }));
    emitText(rec, `updated ${pv(rec["session_id"])} listen=${pv(rec["listen_mode"])} mode=${pv(rec["mode"])} role=${pv(rec["role"])}`);
    return 0;
  }

  if (key === "quota pause") {
    const sid = await sessionArg(globals);
    const messaging = await loadMessaging();
    const rec = asRec(await messaging.pause_quota(conn, {
      session_id: sid,
      reason: str(v, "reason"),
      resume_after: numv(v, "resume_after"),
      requeue_claimed: boolv(v, "requeue_claimed"),
    }));
    const requeued = Array.isArray(rec["requeued_message_ids"]) ? rec["requeued_message_ids"] : [];
    emitText(rec, `paused_quota ${pv(rec["session_id"])} requeued=${requeued.length}`);
    return 0;
  }
  if (key === "quota resume") {
    const sid = await sessionArg(globals);
    const messaging = await loadMessaging();
    const rec = asRec(await messaging.resume_quota(conn, { session_id: sid, model: str(v, "model") }));
    emitText(rec, `resumed ${pv(rec["session_id"])} status=${pv(rec["status"])}`);
    return 0;
  }

  if (key.startsWith("daemon ")) {
    const daemon = await loadDaemon();
    const sub = key.slice("daemon ".length);
    if (sub === "launchd-plist") {
      process.stdout.write(await daemon.launchd_plist(root));
      return 0;
    }
    if (sub === "status") {
      const st = asRec(await daemon.daemon_status(root));
      emitText(st, `daemon running=${pv(st["running"])} reason=${pv(st["reason"] ?? "")} version_drift=${pv(st["version_drift"] ?? false)}`);
      return 0;
    }
    const actor = await sessionArg(globals, { allowHumanFallback: true });
    if (sub === "start") {
      const res = asRec(await daemon.start_daemon({
        actor_session: actor,
        foreground: boolv(v, "foreground"),
        sweep_interval: numv(v, "sweep_interval"),
        worktree_idle_ttl: numv(v, "worktree_idle_ttl"),
        transcript_idle_ttl: numv(v, "transcript_idle_ttl"),
        probe_logs: !boolv(v, "no_probe_logs"),
        allow_leader_reap: boolv(v, "allow_leader_reap"),
        allow_leader_cleanup: boolv(v, "allow_leader_cleanup"),
        reap_grace_seconds: numv(v, "reap_grace_seconds"),
        stale_target_hours: numv(v, "stale_target_hours"),
        root,
      }));
      emitText(res, `daemon start started=${pv(res["started"])} pid=${pv(res["pid"])}`);
      return 0;
    }
    if (sub === "reap-peer") {
      const project = str(v, "project") ?? (await detectProject());
      const res = asRec(await daemon.enqueue_request(conn, {
        project,
        requester_session: actor,
        action: "reap_peer",
        leader_epoch: numv(v, "epoch"),
        payload: { target_session: posStr(v, "session_id"), reason: str(v, "reason") },
      }));
      emitText(res, `queued ${pv(res["request_id"])}`);
      return 0;
    }
    if (sub === "prune-worktree") {
      const project = str(v, "project") ?? (await detectProject());
      const res = asRec(await daemon.enqueue_request(conn, {
        project,
        requester_session: actor,
        action: "prune_worktree",
        leader_epoch: numv(v, "epoch"),
        payload: { name: posStr(v, "name"), merged_into: str(v, "merged_into") },
      }));
      emitText(res, `queued ${pv(res["request_id"])}`);
      return 0;
    }
    if (sub === "prune-targets") {
      const res = asRec(await daemon.enqueue_request(conn, {
        project: str(v, "project"),
        requester_session: actor,
        action: "prune_targets",
        leader_epoch: numv(v, "epoch"),
        payload: { dry_run: boolv(v, "dry_run") },
      }));
      emitText(res, `queued ${pv(res["request_id"])}`);
      return 0;
    }
    const res = asRec(await daemon.stop_daemon({ actor_session: actor, root }));
    emitText(res, `daemon stop stopped=${pv(res["stopped"])} pid=${pv(res["pid"])}`);
    return 0;
  }

  if (key === "whoami") {
    const sid = await sessionArg(globals);
    const row = dbRowBySession(conn, sid);
    const project = await detectProject();
    const spool = await loadSpool();
    const waiterActive = await spool.is_waiter_active(sid, root);
    const payload: Rec = {
      session_id: sid,
      registered: row !== null,
      session: row,
      detected_project: project,
      waiter_active: waiterActive,
    };
    emitText(payload, `${sid} (registered=${pv(payload["registered"])}, project=${project})`);
    return 0;
  }

  if (key === "peers") {
    const messaging = await loadMessaging();
    const rows = asRecList(await messaging.list_peers(conn, {
      project: str(v, "project"),
      harness: globals.harness,
      include_offline: boolv(v, "include_offline"),
    }));
    const lines = rows.map((r) =>
      `${pv(r["session_id"])}${r["alias"] ? ` @${pv(r["alias"])}` : ""} [${pv(r["project"])}] `
      + `role=${pv(r["role"])} mode=${pv(r["mode"])} listen=${pv(r["listen_mode"])} status=${pv(r["status"])}`
      + `${r["model"] ? ` model=${pv(r["model"])}` : ""} pid=${pv(r["pid"])}`
      + `${r["tombstoned_at"] ? " TOMBSTONED" : ""}`);
    emitText(rows, lines.length > 0 ? lines.join("\n") : "(no peers)");
    return 0;
  }

  if (key === "send") {
    const sid = await sessionArg(globals);
    if (boolv(v, "attest_stdin") && str(v, "body") === undefined && str(v, "body_file") === undefined) {
      throw new Error("--attest-stdin needs --body or --body-file (stdin carries the token)");
    }
    const body = await readBody(str(v, "body"), str(v, "body_file"));
    const trust = await loadTrust();
    const messaging = await loadMessaging();
    const res = asRec(await messaging.send_message(conn, {
      from_session: sid,
      to_target: str(v, "to"),
      kind: str(v, "kind"),
      subject: str(v, "subject"),
      body,
      project: str(v, "project"),
      priority: str(v, "priority"),
      thread_id: str(v, "thread_id"),
      artifacts: listv(v, "artifacts"),
      required_model: str(v, "require_model"),
      fork_ref: str(v, "fork_ref"),
      verifier_target: str(v, "verifier_target"),
      leader_epoch: numv(v, "epoch"),
      idempotency_key: str(v, "idempotency_key"),
      compact: boolv(v, "compact"),
      allow_offline: boolv(v, "allow_offline"),
      allow_self: boolv(v, "allow_self"),
      caller_verified: await trust.verify_caller(conn, sid),
      attest_token: await readAttestToken(v),
      root,
    }));
    let text: string;
    if (res["broadcast"]) {
      const ids = Array.isArray(res["message_ids"]) ? res["message_ids"] : [];
      text = `broadcast ${ids.length} message(s) thread=${pv(res["thread_id"])}`;
    } else {
      text = `sent ${pv(res["id"])} thread=${pv(res["thread_id"])} to=${pv(res["to_target"])} priority=${pv(res["priority"])}`;
    }
    if (res["muted_by_allowlist"]) {
      process.stderr.write(
        `agent-bus: ${pv(res["to_target"])} is in allow-list mute mode; message stored at low priority (no wake sent)\n`,
      );
    }
    emitText(res, text);
    return 0;
  }

  if (key === "post") {
    const sid = await sessionArg(globals, { allowHumanFallback: true });
    if (boolv(v, "attest_stdin") && str(v, "body") === undefined && str(v, "body_file") === undefined) {
      throw new Error("--attest-stdin needs --body or --body-file (stdin carries the token)");
    }
    const body = await readBody(str(v, "body"), str(v, "body_file"));
    const trust = await loadTrust();
    const messaging = await loadMessaging();
    const res = asRec(await messaging.post_board_message(conn, {
      from_session: sid,
      subject: str(v, "subject"),
      body,
      project: str(v, "project"),
      kind: str(v, "kind"),
      priority: str(v, "priority"),
      thread_id: str(v, "thread_id"),
      mentions: listv(v, "mentions"),
      allow_unregistered_mentions: boolv(v, "allow_unregistered_mentions"),
      artifacts: listv(v, "artifacts"),
      fork_ref: str(v, "fork_ref"),
      leader_epoch: numv(v, "epoch"),
      idempotency_key: str(v, "idempotency_key"),
      caller_verified: await trust.verify_caller(conn, sid),
      attest_token: await readAttestToken(v),
      root,
    }));
    const mentioned = Array.isArray(res["mentioned_sessions"]) ? res["mentioned_sessions"] : [];
    emitText(res, `posted ${pv(res["id"])} board=${pv(res["to_target"])} mentions=${mentioned.length}`);
    return 0;
  }

  if (key === "board") {
    if (str(v, "dump_frame") !== undefined) {
      const [w, h] = parseFrameSize(str(v, "dump_frame") as string);
      const tui = await loadTui();
      const frame = await tui.dump_board_frame(conn, {
        project: str(v, "project"),
        width: w,
        height: h,
        view: str(v, "view"),
      });
      const project = str(v, "project") ?? (await detectProject());
      emitText({ project, frame }, frame);
      return 0;
    }
    const messaging = await loadMessaging();
    const res = asRec(await messaging.list_board_posts(conn, {
      project: str(v, "project"),
      after_seq: numv(v, "after_seq"),
      before_seq: numv(v, "before_seq"),
      thread_id: str(v, "thread_id"),
      mention: str(v, "mention"),
      kind: str(v, "kind"),
      limit: numv(v, "limit"),
    }));
    const posts = res["posts"] ?? [];
    const fw = await loadFirewall();
    const text = Array.isArray(posts) && posts.length > 0
      ? await fw.format_coalesced_digest(posts, res["senders"])
      : "(board empty)";
    emitText(res, text);
    return 0;
  }

  if (key === "reply") {
    const sid = await sessionArg(globals, { allowHumanFallback: true });
    if (boolv(v, "attest_stdin") && str(v, "body") === undefined && str(v, "body_file") === undefined) {
      throw new Error("--attest-stdin needs --body or --body-file (stdin carries the token)");
    }
    const body = await readBody(str(v, "body"), str(v, "body_file"));
    const trust = await loadTrust();
    const messaging = await loadMessaging();
    const res = asRec(await messaging.reply_message(conn, {
      from_session: sid,
      parent_msg_id: posStr(v, "parent_id"),
      kind: str(v, "kind"),
      subject: str(v, "subject"),
      body,
      to_target: str(v, "to"),
      priority: str(v, "priority"),
      artifacts: listv(v, "artifacts"),
      private: boolv(v, "private"),
      allow_offline: boolv(v, "allow_offline"),
      allow_self: boolv(v, "allow_self"),
      leader_epoch: numv(v, "epoch"),
      caller_verified: await trust.verify_caller(conn, sid),
      attest_token: await readAttestToken(v),
      root,
    }));
    if (res["muted_by_allowlist"]) {
      process.stderr.write(
        `agent-bus: ${pv(res["to_target"])} is in allow-list mute mode; message stored at low priority (no wake sent)\n`,
      );
    }
    emitText(res, `replied ${pv(res["id"])} thread=${pv(res["thread_id"])} to=${pv(res["to_target"])}`);
    return 0;
  }

  if (key === "fanout") {
    const sid = await sessionArg(globals, { allowHumanFallback: true });
    let briefText: string | undefined;
    let briefName = "fanout-brief.md";
    if (str(v, "brief") !== undefined && str(v, "brief_file") !== undefined) {
      throw new Error("Pass either --brief or --brief-file, not both");
    }
    const briefFile = str(v, "brief_file");
    if (briefFile !== undefined) {
      briefText = readFileSync(expandUser(briefFile), "utf-8");
      briefName = basename(briefFile);
    } else if (str(v, "brief") !== undefined) {
      briefText = str(v, "brief");
    }
    const messaging = await loadMessaging();
    const slices = listv(v, "slices");
    const res = asRec(await messaging.fanout_tasks(conn, {
      from_session: sid,
      to_target: str(v, "to"),
      subject: str(v, "subject"),
      slices: slices.length > 0 ? slices : undefined,
      count: numv(v, "count"),
      brief: briefText,
      brief_name: briefName,
      project: str(v, "project"),
      priority: str(v, "priority"),
      required_model: str(v, "require_model"),
      fork_ref: str(v, "fork_ref"),
      verifier_target: str(v, "verifier_target"),
      leader_epoch: numv(v, "epoch"),
      idempotency_key: str(v, "idempotency_key"),
      compact: boolv(v, "compact"),
      wave_id: str(v, "wave_id"),
      worktree_per_slice: boolv(v, "worktree_per_slice"),
      base: str(v, "base"),
      root,
    }));
    const sliceIds = Array.isArray(res["slice_message_ids"]) ? res["slice_message_ids"] : [];
    emitText(res, `fanout ${pv(res["fanout_id"])} slices=${sliceIds.length} board=${pv(res["board_post_id"])}`);
    return 0;
  }

  if (key === "cancel") {
    const sid = await sessionArg(globals, { allowHumanFallback: true });
    const messaging = await loadMessaging();
    const res = asRec(await messaging.cancel_tasks(conn, {
      actor_session: sid,
      target_id: posStr(v, "target_id"),
      reason: str(v, "reason"),
      leader_epoch: numv(v, "epoch"),
      root,
    }));
    const cancelled = Array.isArray(res["cancelled_ids"]) ? res["cancelled_ids"] : [];
    const interrupts = Array.isArray(res["interrupt_message_ids"]) ? res["interrupt_message_ids"] : [];
    emitText(res, `cancelled ${cancelled.length} task(s) (interrupts=${interrupts.length})`);
    return 0;
  }

  if (key === "handoff-task") {
    const sid = await sessionArg(globals, { allowHumanFallback: true });
    const messaging = await loadMessaging();
    const res = asRec(await messaging.handoff_task(conn, {
      session_id: sid,
      message_id: posStr(v, "message_id"),
      to_target: str(v, "to"),
      required_model: str(v, "require_model"),
      worktree_name: str(v, "worktree_name"),
      fork_ref: str(v, "fork_ref"),
      root,
    }));
    emitText(res, `handed off ${pv(res["id"])} -> ${pv(res["to_target"])}`);
    return 0;
  }

  if (key.startsWith("context ")) {
    const sub = key.slice("context ".length);
    const packs = await loadContextPacks();
    if (sub === "create") {
      const sid = await sessionArg(globals, { allowHumanFallback: true });
      const summary = await readBody(str(v, "summary"), str(v, "summary_file"));
      const rec = asRec(await packs.create_context_pack(conn, {
        creator_session: sid,
        name: str(v, "name"),
        summary,
        project: str(v, "project"),
        files: listv(v, "files"),
        artifacts: listv(v, "artifacts"),
        root,
      }));
      emitText(rec, `context pack ${pv(rec["id"])} (${pv(rec["name"])})`);
      return 0;
    }
    if (sub === "show") {
      const rec = asRec(await packs.get_context_pack(conn, posStr(v, "pack_id")));
      emitText(rec, `${pv(rec["id"])} ${pv(rec["name"])} by=${pv(rec["creator_session"])}\n${pv(rec["summary"])}`);
      return 0;
    }
    const rows = asRecList(await packs.list_context_packs(conn, {
      project: str(v, "project"),
      limit: numv(v, "limit"),
    }));
    const lines = rows.map((r) => `${pv(r["id"])} [${pv(r["project"])}] ${pv(r["name"])} by=${pv(r["creator_session"])} (${pv(r["summary_bytes"])}B)`);
    emitText(rows, lines.length > 0 ? lines.join("\n") : "(no context packs)");
    return 0;
  }

  if (key.startsWith("worktree ")) {
    const sub = key.slice("worktree ".length);
    const worktrees = await loadWorktrees();
    if (sub === "create") {
      const sid = await sessionArg(globals);
      const rec = asRec(await worktrees.create_worktree(conn, {
        session_id: sid,
        name: posStr(v, "name"),
        mode: str(v, "mode"),
        base_ref: str(v, "base_ref"),
        project: str(v, "project"),
        cwd: str(v, "cwd"),
        globs: listv(v, "globs"),
        resources: listv(v, "resources"),
        lease_ttl: numv(v, "ttl"),
        root,
      }));
      emitText(rec, `worktree ${pv(rec["name"])} (${pv(rec["mode"])}) path=${pv(rec["path"])}`);
      return 0;
    }
    if (sub === "list") {
      const rows = asRecList(await worktrees.list_worktrees(conn, {
        project: str(v, "project"),
        include_removed: boolv(v, "include_removed"),
      }));
      const lines = rows.map((r) =>
        `[${pv(r["project"])}] ${pv(r["name"])} (${pv(r["mode"])}) owner=${pv(r["owner_session_id"])} ${r["clean"] ? "clean" : "dirty"} ${pv(r["path"])}`);
      emitText(rows, lines.length > 0 ? lines.join("\n") : "(no active worktrees)");
      return 0;
    }
    if (sub === "inspect") {
      const rec = asRec(await worktrees.inspect_worktree(conn, {
        name: posStr(v, "name"),
        project: str(v, "project"),
      }));
      emitText(rec, `${pv(rec["name"])} (${pv(rec["mode"])}) clean=${pv(rec["clean"])} unmerged=${pv(rec["unmerged_commits"])} path=${pv(rec["path"])}`);
      return 0;
    }
    if (sub === "conflicts") {
      const conflicts = asRecList(await worktrees.detect_worktree_conflicts(conn, { project: str(v, "project") }));
      const lines = conflicts.map((c) => {
        const wts = Array.isArray(c["worktrees"]) ? c["worktrees"] : [];
        return `OVERLAP ${pv(c["file"])}: ${wts.map((w) => String(w)).join(", ")}`;
      });
      emitText(
        { ok: conflicts.length === 0, conflicts },
        conflicts.length === 0 ? "ok (no overlapping worktree files)" : lines.join("\n"),
      );
      return 0;
    }
    const sid = await sessionArg(globals, { allowHumanFallback: true });
    const res = asRec(await worktrees.remove_worktree(conn, {
      name: posStr(v, "name"),
      project: str(v, "project"),
      actor_session: sid,
      force: boolv(v, "force"),
      merged_into: str(v, "merged_into"),
    }));
    emitText(res, `removed worktree ${pv(res["name"])} (forced=${pv(res["forced"])})`);
    return 0;
  }

  if (key.startsWith("wave ")) {
    const sub = key.slice("wave ".length);
    const waves = await loadWaves();
    if (sub === "open") {
      const sid = await sessionArg(globals);
      const rec = asRec(await waves.open_wave(conn, {
        session_id: sid,
        base: str(v, "base"),
        branch: str(v, "branch"),
        project: str(v, "project"),
        cwd: str(v, "cwd"),
        leader_epoch: numv(v, "epoch"),
        root,
      }));
      emitText(rec, `wave ${pv(rec["id"])} base=${pv(rec["base_ref"])} branch=${pv(rec["integration_branch"])} path=${pv(rec["integration_path"])}`);
      return 0;
    }
    if (sub === "status") {
      const rec = asRec(await waves.wave_status(conn, {
        wave_id: posStr(v, "wave_id"),
        leader_epoch: numv(v, "epoch"),
      }));
      const lines: string[] = [
        `wave ${pv(rec["id"])} [${pv(rec["state"])}] base=${pv(rec["base_ref"])} branch=${pv(rec["integration_branch"])}`,
      ];
      const slices = asRecList(rec["slices"]);
      for (const sl of slices) {
        lines.push(`  ${pv(sl["task_id"])} ${pv(sl["slice"])} ${pv(sl["state"])} wt=${pv(sl["worktree_name"])} merged_at=${pv(sl["merged_at"])}`);
      }
      const review = rec["review"];
      if (review !== null && typeof review === "object") {
        const rv = asRec(review);
        lines.push(`  review ${pv(rv["task_id"])} ${pv(rv["state"])}`);
      }
      emitText(rec, lines.join("\n"));
      return 0;
    }
    if (sub === "integrate") {
      const sid = await sessionArg(globals, { allowHumanFallback: true });
      const res = asRec(await waves.integrate_wave(conn, {
        wave_id: posStr(v, "wave_id"),
        session_id: sid,
        review: boolv(v, "review"),
        independent: boolv(v, "independent"),
        verifier: str(v, "verifier_target"),
        cleanup: boolv(v, "cleanup"),
        leader_epoch: numv(v, "epoch"),
        root,
      }));
      const merged = Array.isArray(res["merged"]) ? res["merged"] : [];
      let text = `merged ${merged.length} slice(s)`;
      const conflict = res["conflict"];
      if (conflict !== null && typeof conflict === "object") {
        const c = asRec(conflict);
        text += `; CONFLICT in slice ${pv(c["slice"])} (${pv(c["task_id"])}), merge aborted`;
      }
      const review = res["review"];
      if (review !== null && typeof review === "object") {
        text += `; review task ${pv(asRec(review)["task_id"])}`;
      }
      emitText(res, text);
      return res["ok"] ? 0 : 3;
    }
    if (sub === "land") {
      const sid = await sessionArg(globals, { allowHumanFallback: true });
      const res = asRec(await waves.land_wave(conn, {
        wave_id: posStr(v, "wave_id"),
        session_id: sid,
        force: boolv(v, "force"),
        keep_worktree: boolv(v, "keep_worktree"),
        leader_epoch: numv(v, "epoch"),
      }));
      emitText(res, `landed wave ${pv(res["wave_id"])} into ${pv(res["base_ref"])}`);
      return 0;
    }
    const sid = await sessionArg(globals, { allowHumanFallback: true });
    const res = asRec(await waves.abandon_wave(conn, {
      wave_id: posStr(v, "wave_id"),
      session_id: sid,
      leader_epoch: numv(v, "epoch"),
    }));
    emitText(res, `abandoned wave ${pv(res["wave_id"])}`);
    return 0;
  }

  if (key.startsWith("swarm ")) {
    const sub = key.slice("swarm ".length);
    const ledger = await loadLedger();
    if (sub === "init") {
      const sid = await sessionArg(globals, { allowHumanFallback: true });
      const reqFile = str(v, "request_file");
      const rec = asRec(await ledger.init_swarm(conn, {
        project: str(v, "project"),
        title: str(v, "title"),
        goal: str(v, "goal"),
        verifier_target: str(v, "verifier_target"),
        created_by: sid,
        request_text: reqFile !== undefined ? await readBody(undefined, reqFile) : undefined,
        independent_verify: boolv(v, "independent_verify"),
      }));
      emitText(rec, `swarm ${pv(rec["id"])} initialized: ${pv(rec["title"])}`);
      return 0;
    }
    if (sub === "title") {
      const sid = await sessionArg(globals, { allowHumanFallback: true });
      const rec = asRec(await ledger.update_swarm_title(conn, {
        project: str(v, "project"),
        title: str(v, "title"),
        goal: str(v, "goal"),
        verifier_target: str(v, "verifier_target"),
        actor_session: sid,
      }));
      emitText(rec, `swarm ${pv(rec["id"])} updated: ${pv(rec["title"])}`);
      return 0;
    }
    if (sub === "close") {
      const sid = await sessionArg(globals, { allowHumanFallback: true });
      const rec = asRec(await ledger.close_swarm(conn, { project: str(v, "project"), actor_session: sid }));
      emitText(rec, `swarm ${pv(rec["id"])} closed`);
      return 0;
    }
    const recOrNull = await ledger.get_swarm_status(conn, { project: str(v, "project") });
    if (recOrNull === null) {
      emitText({ active: false, swarm: null }, "(no active swarm)");
      return 0;
    }
    const rec = asRec(recOrNull);
    const sm = asRec(rec["summary"]);
    emitText(rec,
      `swarm ${pv(rec["id"])} ${pyReprStr(rec["title"])}: ${pv(sm["done"])}/${pv(sm["active_total"])} done `
      + `(working=${pv(sm["working"])} in_review=${pv(sm["in_review"])} blocked=${pv(sm["blocked"])})`);
    return 0;
  }

  if (key.startsWith("tasks ")) {
    const sub = key.slice("tasks ".length);
    const ledger = await loadLedger();
    if (sub === "add") {
      const sid = await sessionArg(globals, { allowHumanFallback: true });
      const dependsOn = listv(v, "depends_on").flatMap((chunk) => chunk.split(","));
      const rec = asRec(await ledger.add_task(conn, {
        project: str(v, "project"),
        title: str(v, "title"),
        workstream: str(v, "workstream"),
        owner_ref: str(v, "owner"),
        verifier_target: str(v, "verifier_target"),
        worktree_name: str(v, "worktree"),
        depends_on: dependsOn,
        actor_session: sid,
      }));
      emitText(rec, `task ${pv(rec["id"])} [${pv(rec["workstream"])}] ${pv(rec["title"])}`);
      return 0;
    }
    if (sub === "update") {
      const sid = await sessionArg(globals, { allowHumanFallback: true });
      const rec = asRec(await ledger.update_task(conn, {
        task_id: posStr(v, "task_id"),
        state: str(v, "state"),
        owner_ref: str(v, "owner"),
        waited_on_ref: str(v, "waited_on"),
        workstream: str(v, "workstream"),
        artifact_path: str(v, "artifact"),
        notes: str(v, "notes"),
        actor_session: sid,
      }));
      emitText(rec, `task ${pv(rec["id"])} state=${pv(rec["state"])}`);
      return 0;
    }
    if (sub === "verify") {
      const sid = await sessionArg(globals, { allowHumanFallback: true });
      if (boolv(v, "approve") && boolv(v, "requeue")) {
        throw new UsageError(
          "argument --requeue: not allowed with argument --approve",
          "usage: agent-bus tasks verify [-h] (--approve | --requeue) [--reason REASON] task_id",
        );
      }
      if (!boolv(v, "approve") && !boolv(v, "requeue")) {
        throw new UsageError(
          "one of the arguments --approve --requeue is required",
          "usage: agent-bus tasks verify [-h] (--approve | --requeue) [--reason REASON] task_id",
        );
      }
      const rec = asRec(await ledger.verify_task(conn, {
        task_id: posStr(v, "task_id"),
        approve: boolv(v, "approve"),
        reason: str(v, "reason"),
        actor_session: sid,
        root,
      }));
      emitText(rec, `task ${pv(rec["id"])} verified -> ${pv(rec["state"])}`);
      return 0;
    }
    const rows = asRecList(await ledger.list_tasks(conn, {
      project: str(v, "project"),
      state: str(v, "state"),
      workstream: str(v, "workstream"),
    }));
    const lines = rows.map((r) => {
      const deps = Array.isArray(r["depends_on"]) ? r["depends_on"] : [];
      return `${pv(r["id"])} [${pv(r["workstream"])}] ${pv(r["state"])} owner=${pv(r["owner_session_id"] ?? "-")} ${pv(r["title"])} depends=${deps.length > 0 ? deps.map((d) => String(d)).join(",") : "-"}`;
    });
    emitText(rows, lines.length > 0 ? lines.join("\n") : "(no swarm tasks)");
    return 0;
  }

  if (key === "monitor") {
    const monitor = await loadMonitor();
    if (boolv(v, "notify")) {
      const sid = await sessionArg(globals, { allowHumanFallback: true });
      const res = asRec(await monitor.emit_stall_nudges(conn, {
        actor_session: sid,
        project: str(v, "project"),
        idle_threshold: numv(v, "idle_threshold"),
        ack_threshold: numv(v, "ack_threshold"),
        queue_threshold: numv(v, "queue_threshold"),
        cooldown: numv(v, "cooldown"),
        root,
      }));
      const findings = asRecList(res["findings"]);
      const lines = findings.map((f) => `[${pv(f["code"])}] ${pv(f["summary"])} (unstick=${pv(f["unstick_target"])})`);
      emitText(res, lines.length > 0 ? lines.join("\n") : "(no coordination stalls)");
      return 0;
    }
    const findings = asRecList(await monitor.analyze_stalls(conn, {
      project: str(v, "project"),
      idle_threshold: numv(v, "idle_threshold"),
      ack_threshold: numv(v, "ack_threshold"),
      queue_threshold: numv(v, "queue_threshold"),
    }));
    const lines = findings.map((f) => `[${pv(f["code"])}] ${pv(f["summary"])} (unstick=${pv(f["unstick_target"])})`);
    emitText({ count: findings.length, findings }, lines.length > 0 ? lines.join("\n") : "(no coordination stalls)");
    return 0;
  }

  if (key === "inbox") {
    const sid = await sessionArg(globals);
    const messaging = await loadMessaging();
    const [msgsRaw, senders] = pair(await messaging.fetch_inbox(conn, {
      session_id: sid,
      project: str(v, "project"),
      include_low: boolv(v, "include_low"),
      include_delivered: !boolv(v, "unread_only"),
      urgent_only: boolv(v, "urgent_only"),
      mark_delivered: !boolv(v, "no_mark"),
      auto_ack_info: boolv(v, "auto_ack_info"),
      limit: numv(v, "limit"),
    }));
    const msgs = Array.isArray(msgsRaw) ? msgsRaw : [];
    const fw = await loadFirewall();
    const digest = msgs.length > 0 ? await fw.format_coalesced_digest(msgs, senders) : "(inbox empty)";
    emitText({ count: msgs.length, messages: msgs, digest }, digest);
    return 0;
  }

  if (key === "ack") {
    const sid = await sessionArg(globals);
    const messaging = await loadMessaging();
    const n = await messaging.ack_messages(conn, { session_id: sid, message_ids: listv(v, "message_ids") });
    emitText({ acked: n }, `acked ${n} message(s)`);
    return 0;
  }

  if (key === "claim") {
    const sid = await sessionArg(globals);
    const proj = str(v, "project") ?? (await detectProject());
    const messaging = await loadMessaging();
    const queues = listv(v, "queues");
    const [taskRaw, sendersRaw] = pair(await messaging.claim_queue_task(conn, {
      session_id: sid,
      project: proj,
      queues: queues.length > 0 ? queues : undefined,
      ttl: numv(v, "ttl"),
    }));
    if (taskRaw === null || taskRaw === undefined) {
      emitText({ claimed: false, task: null }, "(no queued task)");
      return 1;
    }
    const task = asRec(taskRaw);
    const senders = asRec(sendersRaw);
    const fw = await loadFirewall();
    const text = await fw.format_untrusted_message(task, senders[pv(task["from_session"])]);
    emitText({ claimed: true, task, formatted: text }, text);
    return 0;
  }

  if (key === "release-claim") {
    const sid = await sessionArg(globals);
    const messaging = await loadMessaging();
    const ok = await messaging.release_claim(conn, { session_id: sid, message_id: posStr(v, "message_id") });
    emitText({ released: ok }, `released=${pv(ok)}`);
    return ok ? 0 : 1;
  }

  if (key === "thread") {
    let viewer: string | undefined;
    try {
      viewer = await sessionArg(globals);
    } catch {
      viewer = undefined;
    }
    const messaging = await loadMessaging();
    const [msgsRaw, senders] = pair(await messaging.get_thread(conn, posStr(v, "thread_id"), { viewer }));
    const msgs = Array.isArray(msgsRaw) ? msgsRaw : [];
    const fw = await loadFirewall();
    const text = msgs.length > 0 ? await fw.format_coalesced_digest(msgs, senders) : "(thread not found)";
    emitText({ thread_id: posStr(v, "thread_id"), messages: msgs }, text);
    return 0;
  }

  if (key.startsWith("lease ")) {
    const sub = key.slice("lease ".length);
    const leases = await loadLeases();
    if (sub === "list") {
      const rows = asRecList(await leases.list_leases(conn, {
        project: str(v, "project"),
        kind: str(v, "kind"),
      }));
      const lines = rows.map((r) =>
        `[${pv(r["project"])}] ${pv(r["id"])} ${pv(r["kind"])}:${pv(r["pattern"])} holder=${pv(r["holder_session_id"])} ttl=${pv(r["ttl_remaining"])}s`);
      emitText(rows, lines.length > 0 ? lines.join("\n") : "(no active leases)");
      return 0;
    }
    const sid = await sessionArg(globals);
    const proj = str(v, "project") ?? (await detectProject());
    if (sub === "acquire") {
      const granted = asRecList(await leases.acquire_leases(conn, {
        session_id: sid,
        project: proj,
        globs: listv(v, "globs"),
        tasks: listv(v, "tasks"),
        resources: listv(v, "resources"),
        ttl: numv(v, "ttl"),
        leader_epoch: numv(v, "epoch"),
      }));
      const lines = granted.map((g) => `leased ${pv(g["id"])} ${pv(g["kind"])}:${pv(g["pattern"])}`);
      emitText({ granted }, lines.join("\n"));
      return 0;
    }
    if (sub === "check") {
      const conflicts = asRecList(await leases.check_leases(conn, {
        session_id: sid,
        project: proj,
        globs: listv(v, "globs"),
        tasks: listv(v, "tasks"),
        resources: listv(v, "resources"),
      }));
      const lines = conflicts.map((c) =>
        `CONFLICT ${pv(c["kind"])}:${pv(c["requested"])} vs ${pv(c["existing_pattern"])} (${pv(c["holder_session_id"])})`);
      emitText(
        { ok: conflicts.length === 0, conflicts },
        conflicts.length === 0 ? "ok (no conflicts)" : lines.join("\n"),
      );
      return conflicts.length === 0 ? 0 : 4;
    }
    if (sub === "renew") {
      const ids = listv(v, "lease_ids");
      const n = await leases.renew_leases(conn, {
        session_id: sid,
        lease_ids: ids.length > 0 ? ids : undefined,
        project: str(v, "project"),
        ttl: numv(v, "ttl"),
      });
      emitText({ renewed: n }, `renewed ${n} lease(s)`);
      return 0;
    }
    const ids = listv(v, "lease_ids");
    const n = await leases.release_leases(conn, {
      session_id: sid,
      lease_ids: ids.length > 0 ? ids : undefined,
      project: str(v, "project"),
      force: boolv(v, "force"),
    });
    emitText({ released: n }, `released ${n} lease(s)`);
    return 0;
  }

  if (key.startsWith("leader ")) {
    const sub = key.slice("leader ".length);
    const leader = await loadLeader();
    const proj = str(v, "project") ?? (await detectProject());
    if (sub === "status") {
      const st = await leader.get_leader_status(conn, proj);
      const text = st === null
        ? `${proj}: (no master)`
        : `${proj}: ${pv(st["holder_session_id"])} epoch=${pv(st["epoch"])} alive=${pv(st["alive"])} (${pv(st["liveness_reason"])}) ttl=${pv(st["ttl_remaining"])}s`;
      emitText(st ?? { project: proj, holder_session_id: null }, text);
      return 0;
    }
    if (sub === "claim") {
      const sid = await sessionArg(globals);
      const res = asRec(await leader.claim_leader(conn, {
        session_id: sid, project: proj, ttl: numv(v, "ttl"), root,
      }));
      const adopted = Array.isArray(res["adopted_messages"]) ? res["adopted_messages"] : [];
      emitText(res, `master ${proj}: ${pv(res["holder_session_id"])} epoch=${pv(res["epoch"])} takeover=${pv(res["takeover"])} adopted=${adopted.length}`);
      return 0;
    }
    if (sub === "checkpoint") {
      const sid = await sessionArg(globals);
      const res = asRec(await leader.checkpoint_leader(conn, {
        session_id: sid,
        project: proj,
        ledger_path: str(v, "ledger_path"),
        summary: str(v, "summary"),
        epoch: numv(v, "epoch"),
      }));
      emitText(res, `checkpoint saved epoch=${pv(res["epoch"])} path=${pv(res["checkpoint_path"])}`);
      return 0;
    }
    if (sub === "release") {
      const sid = await sessionArg(globals);
      const ok = await leader.release_leader(conn, { session_id: sid, project: proj });
      emitText({ released: ok }, `released=${pv(ok)}`);
      return 0;
    }
    const res = asRec(await leader.claim_leader(conn, {
      session_id: str(v, "to"), project: proj, ttl: numv(v, "ttl"), force: true, root,
    }));
    emitText(res, `transferred ${proj} -> ${pv(res["holder_session_id"])} epoch=${pv(res["epoch"])}`);
    return 0;
  }

  if (key === "escalations") {
    const watch = await loadWatch();
    const rows = asRecList(await watch.list_escalations(conn, { project: str(v, "project") }));
    const lines = rows.map((r) =>
      `[${pv(r["project"])}] ${pv(r["id"])} (${pv(r["kind"])}/${pv(r["state"])}) ${pv(r["from_session"])} -> ${pv(r["resolved_to"] ?? r["to_target"])}: ${pv(r["subject"])}`);
    emitText(rows, lines.length > 0 ? lines.join("\n") : "(no open escalations)");
    return 0;
  }

  if (key === "status") {
    const watch = await loadWatch();
    const st = await watch.build_status(conn, {
      project: str(v, "project"),
      include_offline: boolv(v, "include_offline"),
    });
    emitText(st, await watch.format_status_text(st));
    return 0;
  }

  if (key === "attest mint") {
    const sid = await sessionArg(globals);
    const trust = await loadTrust();
    let digest: string;
    if (str(v, "op") === "send") {
      const kind = str(v, "kind");
      if (kind === undefined) throw new Error("attest mint --op send requires --kind");
      const mbody = await readBody(str(v, "body"), str(v, "body_file"));
      digest = await trust.attest_op_digest_send(sid, str(v, "to") as string, kind, mbody);
    } else {
      const decision = str(v, "decision");
      if (decision === undefined) throw new Error("attest mint --op trust requires --decision");
      digest = await trust.attest_op_digest_trust(str(v, "to") as string, sid, decision);
    }
    const token = await trust.attest_mint(conn, {
      session_id: sid,
      op_digest: digest,
      minter_pid: process.ppid,
    });
    process.stdout.write(`${token}\n`);
    return 0;
  }

  if (key.startsWith("trust ")) {
    const sub = key.slice("trust ".length);
    const trust = await loadTrust();
    if (sub === "project") {
      const sid = await sessionArg(globals, { allowHumanFallback: true });
      const res = asRec(await trust.trust_project_set(conn, {
        actor_session: sid,
        project: posStr(v, "project"),
        revoke: boolv(v, "revoke"),
      }));
      const verb = boolv(v, "revoke") ? "revoked" : "granted";
      emitText(res, `project trust ${verb} for ${pv(res["project"])}`);
      return 0;
    }
    const sid = await sessionArg(globals);
    if (sub === "list") {
      if (!sid.startsWith("human:") && !(await trust.verify_caller(conn, sid))) {
        throw await firewallError(
          "CALLER_UNVERIFIED",
          `This process is not running inside session ${sid}'s registered owner process`,
        );
      }
      const rows = asRecList(await trust.trust_list(conn, { recipient: sid }));
      const projTrust = asRecList(await trust.list_project_trust(conn));
      const lines = rows.map((r) => `${pv(r["sender_session"])} ${pv(r["decision"])}`);
      for (const r of projTrust) {
        lines.push(`project ${pv(r["project"])} trusted granted_by=${pv(r["granted_by"])} granted_at=${pv(r["granted_at"])}`);
      }
      emitText({ grants: rows, project_trust: projTrust }, lines.length > 0 ? lines.join("\n") : "(no grants)");
      return 0;
    }
    const decision: string | null = sub === "add" ? "trust" : sub === "deny" ? "deny" : null;
    const res = asRec(await trust.trust_set(conn, {
      recipient: sid,
      sender: str(v, "from_session"),
      decision,
      caller_verified: await trust.verify_caller(conn, sid),
      attest_token: await readAttestToken(v),
      confirm_message_id: str(v, "confirm_message_id"),
    }));
    if (sub === "deny" && boolv(v, "block")) {
      const filters = await loadFilters();
      await filters.block_add(conn, {
        actor_session: sid,
        recipient_session: sid,
        pattern: str(v, "from_session"),
      });
    }
    emitText(res, `${sub} ${pv(str(v, "from_session"))}: ok`);
    return 0;
  }

  if (key.startsWith("block ")) {
    const sub = key.slice("block ".length);
    const filters = await loadFilters();
    const actor = await sessionArg(globals, { allowHumanFallback: true });
    const target = str(v, "for_recipient") ?? actor;
    if (sub === "add") {
      const res = asRec(await filters.block_add(conn, {
        actor_session: actor,
        recipient_session: target,
        pattern: posStr(v, "pattern"),
        reason: str(v, "reason"),
      }));
      emitText(res, `blocked ${pv(res["pattern"])} from ${target}`);
      return 0;
    }
    if (sub === "remove") {
      const res = asRec(await filters.block_remove(conn, {
        actor_session: actor,
        recipient_session: target,
        pattern: posStr(v, "pattern"),
      }));
      emitText(res, `unblocked ${pv(res["pattern"])} from ${target}`);
      return 0;
    }
    const rows = asRecList(await filters.block_list(conn, {
      actor_session: actor,
      recipient_session: target,
    }));
    const lines = rows.map((r) => `${pv(r["pattern"])}${r["reason"] ? ` (${pv(r["reason"])})` : ""}`);
    emitText(rows, lines.length > 0 ? lines.join("\n") : "(blocklist empty)");
    return 0;
  }

  if (key.startsWith("allowlist ")) {
    const sub = key.slice("allowlist ".length);
    const filters = await loadFilters();
    const actor = await sessionArg(globals, { allowHumanFallback: true });
    const target = str(v, "for_recipient") ?? actor;
    if (sub === "set") {
      const res = asRec(await filters.allowlist_set(conn, {
        actor_session: actor,
        recipient_session: target,
        patterns: listv(v, "patterns"),
        mode: str(v, "mode"),
      }));
      const pats = Array.isArray(res["patterns"]) ? res["patterns"] : [];
      emitText(res, `allowlist (${pv(res["mode"])}) for ${target}: ${pats.map((p) => String(p)).join(", ")}`);
      return 0;
    }
    if (sub === "add") {
      const res = asRec(await filters.allowlist_add(conn, {
        actor_session: actor,
        recipient_session: target,
        pattern: posStr(v, "pattern"),
        mode: str(v, "mode"),
      }));
      emitText(res, `allowlisted ${pv(res["pattern"])} for ${target} (${pv(res["mode"])})`);
      return 0;
    }
    if (sub === "remove") {
      const res = asRec(await filters.allowlist_remove(conn, {
        actor_session: actor,
        recipient_session: target,
        pattern: posStr(v, "pattern"),
      }));
      emitText(res, `removed ${pv(res["pattern"])} from allowlist of ${target}`);
      return 0;
    }
    if (sub === "off") {
      const res = asRec(await filters.allowlist_off(conn, {
        actor_session: actor,
        recipient_session: target,
      }));
      emitText(res, `allowlist off for ${target}`);
      return 0;
    }
    const res = asRec(await filters.allowlist_list(conn, {
      actor_session: actor,
      recipient_session: target,
    }));
    const lines: string[] = [`mode=${pv(res["mode"])}`];
    for (const r of asRecList(res["allow"])) lines.push(`allow ${pv(r["pattern"])}`);
    for (const r of asRecList(res["block"])) {
      lines.push(`block ${pv(r["pattern"])}${r["reason"] ? ` (${pv(r["reason"])})` : ""}`);
    }
    emitText(res, lines.join("\n"));
    return 0;
  }

  if (key.startsWith("model ")) {
    const sub = key.slice("model ".length);
    const messaging = await loadMessaging();
    const trust = await loadTrust();
    const actor = await sessionArg(globals, { allowHumanFallback: true });
    if (sub === "set") {
      const res = asRec(await messaging.request_model_switch(conn, {
        from_session: actor,
        model: posStr(v, "model"),
        project: str(v, "project"),
        to: str(v, "to"),
        epoch: numv(v, "epoch"),
        caller_verified: actor.startsWith("human:") ? true : await trust.verify_caller(conn, actor),
        root,
      }));
      const lines: string[] = [`model=${pv(res["model"])} project=${pv(res["project"])}`];
      let accepted = 0;
      for (const tRaw of Array.isArray(res["targets"]) ? res["targets"] : []) {
        const t = asRec(tRaw);
        const code = t["code"] ? ` code=${pv(t["code"])}` : "";
        const alias = t["alias"] ? ` @${pv(t["alias"])}` : "";
        const gen = t["generation"] !== null && t["generation"] !== undefined ? ` gen=${pv(t["generation"])}` : "";
        lines.push(`${pv(t["session"])}${alias} status=${pv(t["status"])}${gen}${code}`);
        if (t["status"] === "queued" || t["status"] === "pending_resume") accepted += 1;
      }
      emitText(res, lines.join("\n"));
      return accepted > 0 ? 0 : 2;
    }
    if (actor.startsWith("human:")) {
      throw await firewallError(
        "MODEL_SWITCH_FORBIDDEN",
        "model confirmations are self-only and PID-attested; human:* cannot confirm",
      );
    }
    const verified = await trust.verify_caller(conn, actor);
    let res: Rec;
    if (sub === "applied") {
      res = asRec(await messaging.confirm_model_applied(conn, {
        session_id: actor,
        generation: numv(v, "generation"),
        model: str(v, "model"),
        caller_verified: verified,
      }));
    } else if (sub === "failed") {
      res = asRec(await messaging.confirm_model_failed(conn, {
        session_id: actor,
        generation: numv(v, "generation"),
        reason: str(v, "reason"),
        caller_verified: verified,
      }));
    } else {
      res = asRec(await messaging.confirm_model_cleared(conn, {
        session_id: actor,
        generation: numv(v, "generation"),
        caller_verified: verified,
      }));
    }
    emitText(res, `model ${sub} ${pv(res["session_id"])} gen=${pv(res["generation"])} status=${pv(res["status"])}`);
    return 0;
  }

  if (key.startsWith("usage ")) {
    const sub = key.slice("usage ".length);
    if (sub === "report") {
      const reporter = await sessionArg(globals);
      const messaging = await loadMessaging();
      const rec = asRec(await messaging.record_usage(conn, {
        reporter_session: reporter,
        parent_session_id: str(v, "parent"),
        spawn_id: str(v, "spawn_id"),
        session_id: str(v, "child_session_id"),
        agent: str(v, "agent"),
        model: str(v, "model"),
        input_tokens: numv(v, "input_tokens"),
        output_tokens: numv(v, "output_tokens"),
        cache_read: numv(v, "cache_read"),
        cache_write: numv(v, "cache_write"),
        cost_usd: numv(v, "cost_usd"),
        turns: numv(v, "turns"),
        context_tokens: numv(v, "context_tokens"),
        source: str(v, "source"),
      }));
      emitText(rec,
        `usage recorded spawn=${pv(rec["spawn_id"])} source=${pv(rec["source"])} `
        + `id=${pv(rec["id"])} replay=${pv(Boolean(rec["idempotent_replay"]))}`);
      return 0;
    }
    const ledger = await loadLedger();
    const res = asRec(await ledger.usage_summary(conn, {
      session_id: globals.session,
      parent_session_id: str(v, "parent"),
      project: str(v, "project"),
    }));
    let text =
      `usage reports=${pv(res["reports"])} events=${pv(res["events"])} fresh_output=${pv(res["fresh_output"])} `
      + `cost_usd=${pv(res["cost_usd"])} turns=${pv(res["turns"])} unknown_spawns=${asRecList(res["unknown_spawns"]).length}`;
    for (const u of asRecList(res["unknown_spawns"])) {
      text += `\nunknown_spawn session=${pv(u["session_id"])} parent=${pv(u["parent_session_id"])} project=${pv(u["project"])}`;
    }
    emitText(res, text);
    return 0;
  }

  if (key === "gc") {
    if (boolv(v, "reap_hung") || boolv(v, "prune_targets")) {
      const actor = await sessionArg(globals, { allowHumanFallback: true });
      const trust = await loadTrust();
      if (typeof trust._require_human_only === "function") {
        await trust._require_human_only(actor);
      } else if (!actor.startsWith("human:")) {
        throw await firewallError("FORBIDDEN", "gc --reap-hung/--prune-targets is human-only");
      }
      const housekeeping = await loadHousekeeping();
      const out: Rec = {};
      if (boolv(v, "reap_hung")) {
        out["reap_hung"] = await housekeeping.reap_hung(conn, {
          project: str(v, "project"),
          dry_run: boolv(v, "dry_run"),
          root,
        });
      }
      if (boolv(v, "prune_targets")) {
        const project = str(v, "project");
        if (project === undefined) {
          process.stderr.write("agent-bus [USAGE]: gc --prune-targets requires --project <slug>\n");
          return 2;
        }
        out["prune_targets"] = await housekeeping.prune_targets(conn, project, {
          stale_hours: numv(v, "older_than_hours"),
          dry_run: boolv(v, "dry_run"),
        });
      }
      process.stdout.write(asJson ? `${JSON.stringify(sortDeep(out), null, 2)}\n` : `${JSON.stringify(out)}\n`);
      return 0;
    }
    const liveness = await loadLiveness();
    const db = await loadDb();
    let reaped: unknown;
    if (typeof db.immediate_tx === "function" && db.immediate_tx.length >= 2) {
      const imm = db.immediate_tx;
      let captured: unknown;
      imm(conn, () => { captured = liveness.reap_stale(conn); });
      reaped = await captured;
    } else {
      reaped = await liveness.reap_stale(conn);
    }
    process.stdout.write(asJson ? `${JSON.stringify(sortDeep(reaped), null, 2)}\n` : `${JSON.stringify(reaped)}\n`);
    return 0;
  }

  throw new Error(`unhandled verb: ${key}`);
}

function parseFrameSize(raw: string): [number, number] {
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned.includes("x")) {
    throw new Error(`Invalid --dump-frame dimensions '${raw}'; expected WxH (e.g. 100x30)`);
  }
  const [wS, hS] = cleaned.split("x") as [string, string | undefined];
  if (!/^\d+$/.test(wS) || hS === undefined || !/^\d+$/.test(hS) || cleaned.split("x").length !== 2) {
    throw new Error(`Invalid --dump-frame dimensions '${raw}'; expected WxH`);
  }
  return [Number.parseInt(wS, 10), Number.parseInt(hS, 10)];
}

// ---------------------------------------------------------------------------
// entry point (guarded: importing this module must be side-effect free)
// ---------------------------------------------------------------------------

const entryArg = process.argv[1];
if (entryArg !== undefined && import.meta.url === pathToFileURL(entryArg).href) {
  main().then(
    (code) => { process.exitCode = code; },
    (err: unknown) => {
      process.stderr.write(`${errMessage(err)}\n`);
      process.exitCode = 1;
    },
  );
}
