"""CLI entry point for agent-bus."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any

from . import (
    ALLOWED_KINDS,
    ALLOWED_LEASE_KINDS,
    ALLOWED_LISTEN_MODES,
    ALLOWED_MODES,
    ALLOWED_PRIORITIES,
    ALLOWED_SWARM_TASK_STATES,
    DEFAULT_CLAIM_TTL,
    DEFAULT_COALESCE_MS,
    DEFAULT_HEARTBEAT_INTERVAL,
    DEFAULT_LEADER_TTL,
    DEFAULT_LEASE_TTL,
    DEFAULT_RESUME_TTL,
    DEFAULT_STALL_ACK_THRESHOLD,
    DEFAULT_STALL_COOLDOWN,
    DEFAULT_STALL_IDLE_THRESHOLD,
    DEFAULT_STALL_QUEUE_THRESHOLD,
    __version__,
)
from .context_packs import create_context_pack, get_context_pack, list_context_packs
from . import filters, trust
from . import daemon as _daemon
from . import housekeeping as _housekeeping
from .db import immediate_tx, open_db
from .firewall import (
    FirewallError,
    check_artifact_discipline,
    format_coalesced_digest,
    format_untrusted_message,
    read_outside_cwd_of,
    stage_artifact,
    staged_filename,
)
from .identity import detect_identity, resolve_owner_pid
from .leader import (
    LeaderConflictError,
    StaleEpochError,
    checkpoint_leader,
    claim_leader,
    get_leader_status,
    release_leader,
)
from .leases import (
    LeaseConflictError,
    acquire_leases,
    check_leases,
    list_leases,
    release_leases,
    renew_leases,
)
from .ledger import (
    add_task,
    close_swarm,
    get_swarm_status,
    init_swarm,
    list_tasks,
    update_swarm_title,
    update_task,
    usage_summary,
    verify_task,
)
from .liveness import reap_stale
from .messaging import (
    ack_messages,
    cancel_tasks,
    claim_queue_task,
    confirm_model_applied,
    confirm_model_cleared,
    confirm_model_failed,
    deregister_session,
    fanout_tasks,
    fetch_inbox,
    get_thread,
    handoff_task,
    heartbeat_session,
    list_board_posts,
    record_usage,
    list_peers,
    pause_quota,
    post_board_message,
    register_session,
    request_model_switch,
    release_claim,
    reply_message,
    resume_quota,
    send_message,
    set_listen_mode,
    wait_for_messages,
)
from .monitor import analyze_stalls, emit_stall_nudges
from .paths import detect_project, ensure_handoff_dir, normalize_project
from .spool import is_waiter_active
from .tui import ALLOWED_TUI_VIEWS, dump_board_frame, run_board_tui
from .watch import (
    archive_bus,
    build_status,
    format_status_text,
    list_escalations,
    watch_events,
)
from . import waves
from .worktrees import (
    ALLOWED_WORKTREE_MODES,
    WorktreeError,
    create_worktree,
    detect_worktree_conflicts,
    inspect_worktree,
    list_worktrees,
    remove_worktree,
)


def _emit(payload: Any, as_json: bool, text: str | None = None) -> None:
    if as_json:
        print(json.dumps(payload, indent=2, sort_keys=True))
    elif text is not None:
        print(text)
    else:
        print(json.dumps(payload, indent=2, sort_keys=True))


def _read_body(body: str | None, body_file: str | None) -> str:
    if body is not None and body_file is not None:
        raise ValueError("Pass either --body or --body-file, not both")
    if body_file is not None:
        if body_file == "-":
            return sys.stdin.read()
        return Path(body_file).expanduser().read_text(encoding="utf-8")
    if body is not None:
        return body
    if not sys.stdin.isatty():
        return sys.stdin.read()
    raise ValueError("Provide message content via --body, --body-file, or stdin")


def _read_attest_token(args: argparse.Namespace) -> str | None:
    if not getattr(args, "attest_stdin", False):
        return None
    token = sys.stdin.read().strip()
    return token or None


def _session_arg(args: argparse.Namespace, *, allow_human_fallback: bool = False) -> str:
    sid, _, _ = detect_identity(
        harness=getattr(args, "harness", None),
        session=getattr(args, "session", None),
        allow_human_fallback=allow_human_fallback,
    )
    return sid


def _parse_frame_size(raw: str) -> tuple[int, int]:
    cleaned = raw.strip().lower()
    if "x" not in cleaned:
        raise ValueError(f"Invalid --dump-frame dimensions {raw!r}; expected WxH (e.g. 100x30)")
    w_s, h_s = cleaned.split("x", 1)
    if not w_s.isdigit() or not h_s.isdigit():
        raise ValueError(f"Invalid --dump-frame dimensions {raw!r}; expected WxH")
    return int(w_s), int(h_s)


_GLOBAL_VALUE_FLAGS = ("--session", "--harness", "--bus-dir")


def _hoist_global_flags(argv: list[str] | None) -> list[str]:
    """Move root-only global flags placed after the subcommand to the front.

    Stops at `--` so pass-through args (e.g. `headless claude -- --json`)
    are preserved verbatim. Only `--json` and the value flags in
    _GLOBAL_VALUE_FLAGS are hoisted; no subparser reuses them.
    """
    if argv is None:
        argv = sys.argv[1:]
    front: list[str] = []
    rest: list[str] = []
    i = 0
    while i < len(argv):
        tok = argv[i]
        if tok == "--":
            rest.extend(argv[i:])
            break
        if tok == "--json":
            front.append(tok)
            i += 1
            continue
        hoisted = False
        for flag in _GLOBAL_VALUE_FLAGS:
            if tok == flag:
                front.append(tok)
                if i + 1 < len(argv):
                    front.append(argv[i + 1])
                    i += 2
                else:
                    i += 1
                hoisted = True
                break
            if tok.startswith(flag + "="):
                front.append(tok)
                i += 1
                hoisted = True
                break
        if not hoisted:
            rest.append(tok)
            i += 1
    return front + rest


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="agent-bus",
        description="Strictly local, auditable cross-harness agent communication & coordination bus.",
    )
    p.add_argument("--version", action="version", version=f"agent-bus {__version__}")
    p.add_argument("--bus-dir", help="Override bus directory (default /tmp/agent-bus-$UID)")
    p.add_argument("--harness", help="Harness slug (e.g. pi, claude, agy, opencode)")
    p.add_argument("--session", help="Session ID (<harness>:<native_id> or native_id with --harness)")
    p.add_argument("--json", dest="as_json", action="store_true", help="Emit JSON output")

    sub = p.add_subparsers(dest="cmd", required=True)

    # register
    sp = sub.add_parser("register", help="Register this harness session on the local bus")
    sp.add_argument("--project", help="Project slug (default: git repo name or _global)")
    sp.add_argument("--cwd", help="Working directory (default: current directory)")
    sp.add_argument("--alias", help="Optional human-friendly alias (unique per project)")
    sp.add_argument("--role", default="peer", help="Agent role (orchestrator, worker, reviewer, peer, ...)")
    sp.add_argument("--mode", choices=ALLOWED_MODES, default="peer")
    sp.add_argument("--listen", choices=ALLOWED_LISTEN_MODES, default="normal")
    sp.add_argument("--model", help="Optional model capability slug")
    sp.add_argument("--resume-ttl", type=int, default=DEFAULT_RESUME_TTL, help="Stopped-slot retention seconds")
    sp.add_argument("--pid", type=int, help="Owning harness process PID")
    sp.add_argument("--worktree", help="Explicit worktree path to bind for stall probing (default: auto-detect linked worktree at register)")
    sp.add_argument("--parent", help="Parent session id (<harness>:<native_id>) for spawned child sessions")
    sp.add_argument("--auto-compact", action=argparse.BooleanOptionalAction, default=None, help="Compact after each task.result (pi/opencode/claude-headless only)")
    sp.add_argument("--read-outside-cwd", action=argparse.BooleanOptionalAction, default=None, help="Whether this session can read artifacts outside its cwd (default true; false for restricted sandboxes like agy; stored in session meta)")

    # deregister
    sp = sub.add_parser("deregister", help="Stop/offline this session and release claims")
    sp.add_argument("--keep-leases", action="store_true", help="Keep active leases when deregistering")
    sp.add_argument("--purge", action="store_true", help="Mark offline immediately instead of keeping stopped alias slot")
    sp.add_argument("--prune-worktrees", action="store_true", help="Remove clean worktrees owned by this session")

    # heartbeat
    sp = sub.add_parser("heartbeat", help="Refresh session last_seen and any held master lease")
    sp.add_argument("--status", choices=["online", "idle", "busy"])
    sp.add_argument("--worktree", help="Explicit worktree path to (re)bind for stall probing")
    sp.add_argument("--leader-ttl", type=int, default=DEFAULT_LEADER_TTL)

    # listen
    sp = sub.add_parser("listen", help="Toggle opt-in live delivery mode and optional role/mode/model")
    sp.add_argument("listen_mode", choices=ALLOWED_LISTEN_MODES)
    sp.add_argument("--mode", choices=ALLOWED_MODES)
    sp.add_argument("--role")
    sp.add_argument("--alias")
    sp.add_argument("--model")
    sp.add_argument("--auto-compact", action=argparse.BooleanOptionalAction, default=None, help="Compact after each task.result (pi/opencode/claude-headless only)")

    # quota
    qp = sub.add_parser("quota", help="Manage graceful Quota Pause and resume")
    qsub = qp.add_subparsers(dest="quota_cmd", required=True)
    sp = qsub.add_parser("pause")
    sp.add_argument("--reason")
    sp.add_argument("--resume-after", type=int, help="Auto-resume cooldown seconds")
    sp.add_argument("--requeue-claimed", action="store_true", help="Return in-flight claimed tasks to queued")
    sp = qsub.add_parser("resume")
    sp.add_argument("--model", help="Optional updated model slug on resume")

    # daemon (optional sidecar: human-only start/stop, lockfile status, stdout-only plist)
    dp = sub.add_parser("daemon", help="Optional sidecar daemon: flock lockfile + sweep loop (no socket); CLI works serverless when off")
    dsub = dp.add_subparsers(dest="daemon_cmd", required=True)
    sp = dsub.add_parser("start", help="Start daemon (human terminal only); spawns background child unless --foreground")
    sp.add_argument("--foreground", action="store_true", help="Run sweep loop in this process (used by the background child)")
    sp.add_argument("--sweep-interval", type=int, default=15, help="Seconds between sweeps (default 15)")
    sp.add_argument("--worktree-idle-ttl", type=int, default=1800, help="Worktree inactivity seconds before WORKER_STALLED (default 1800)")
    sp.add_argument("--transcript-idle-ttl", type=int, default=600, help="Transcript inactivity seconds before WORKER_STALLED (default 600)")
    sp.add_argument("--no-probe-logs", action="store_true", help="Disable pi/claude JSONL error tailing")
    sp.add_argument("--allow-leader-reap", action="store_true", help="Opt in: daemon may SIGTERM/SIGKILL a leader-requested peer (3-lock gated)")
    sp.add_argument("--allow-leader-cleanup", action="store_true", help="Opt in: daemon may prune clean/merged worktrees and stale target/ dirs on leader request")
    sp.add_argument("--reap-grace-seconds", type=int, default=10, help="Seconds between reap SIGTERM and SIGKILL decision tick (default 10)")
    sp.add_argument("--stale-target-hours", type=int, default=24, help="Age threshold in hours for prune-targets (default 24)")
    dsub.add_parser("stop", help="Stop daemon recorded in daemon.lock (human terminal only)")
    dsub.add_parser("status", help="Show daemon lockfile status + version drift")
    dsub.add_parser("launchd-plist", help="Print macOS launchd plist to stdout only (never installs)")
    sp = dsub.add_parser("reap-peer", help="Enqueue a 3-lock-gated reap of a peer session (daemon must run with --allow-leader-reap)")
    sp.add_argument("session_id", help="Target session_id to reap")
    sp.add_argument("--epoch", type=int, required=True, help="Your live leader epoch for the project")
    sp.add_argument("--project", help="Project slug (default: detected from cwd)")
    sp.add_argument("--reason", help="Optional reason recorded in the request payload")
    sp = dsub.add_parser("prune-worktree", help="Enqueue removal of a clean, merged linked worktree (daemon must run with --allow-leader-cleanup)")
    sp.add_argument("name", help="Worktree name")
    sp.add_argument("--merged-into", required=True, help="Ref the worktree branch must already be merged into")
    sp.add_argument("--epoch", type=int, required=True, help="Your live leader epoch for the project")
    sp.add_argument("--project", help="Project slug (default: detected from cwd)")
    sp = dsub.add_parser("prune-targets", help="Enqueue pruning of stale target/ dirs in linked worktrees (daemon must run with --allow-leader-cleanup)")
    sp.add_argument("--project", required=True, help="Project slug")
    sp.add_argument("--epoch", type=int, required=True, help="Your live leader epoch for the project")
    sp.add_argument("--dry-run", action="store_true", help="Report stale target/ dirs without deleting")

    # whoami
    sub.add_parser("whoami", help="Show resolved <harness>:<session_id> and registration state")

    # peers
    sp = sub.add_parser(
        "peers",
        help="List registered sessions across harnesses (excludes role=subagent unless --all)",
    )
    sp.add_argument("--project")
    sp.add_argument(
        "--all", dest="include_offline", action="store_true",
        help="Include offline and subagent sessions",
    )

    # stage-artifact
    sp = sub.add_parser("stage-artifact", help="Write stdin or file into <repo-root>/.agent-bus/handoff/ (or /tmp/agent-bus-$UID/artifacts/ with --tmp)")
    sp.add_argument("--name", default=None, help="Short artifact filename/slug (e.g. test-log.txt); defaults to --from-file basename")
    sp.add_argument("--from-file", help="Copy from file path instead of stdin")
    sp.add_argument("--dir", help="Override handoff base dir (default: main git repo root, else cwd)")
    sp.add_argument("--tmp", action="store_true", help="Stage into the legacy bus artifacts dir (/tmp fallback, e.g. sandboxed harnesses)")
    sp.add_argument("--local-exclude", action="store_true", help="Gitignore via <git-common-dir>/info/exclude instead of tracked .gitignore")
    sp.add_argument("--no-gitignore", action="store_true", help="Skip .gitignore ensure for .agent-bus/")

    # handoff-path
    sp = sub.add_parser("handoff-path", help="Print a reserved <repo-root>/.agent-bus/handoff/ path for direct file writes")
    sp.add_argument("name", help="Artifact filename/slug to reserve")
    sp.add_argument("--dir", help="Override handoff base dir (default: main git repo root, else cwd)")
    sp.add_argument("--local-exclude", action="store_true", help="Gitignore via <git-common-dir>/info/exclude instead of tracked .gitignore")
    sp.add_argument("--no-gitignore", action="store_true", help="Skip .gitignore ensure for .agent-bus/")

    # send
    sp = sub.add_parser("send", help="Send a strict typed message envelope")
    sp.add_argument("--to", required=True, help="<harness>:<sid> | @alias | queue:<harness|any>/<role> | board[:<slug>] | project:<slug>")
    sp.add_argument("--kind", choices=ALLOWED_KINDS, required=True)
    sp.add_argument("--priority", choices=ALLOWED_PRIORITIES)
    sp.add_argument("--subject", required=True, help="Single-line subject (<= 160 bytes)")
    sp.add_argument("--body", help="Message body (<= 4096 bytes; <= 8192 for task.result)")
    sp.add_argument("--body-file", help="Read body from path (or '-' for stdin)")
    sp.add_argument("--artifact", dest="artifacts", action="append", default=[], help="Attach verified file path (repeatable)")
    sp.add_argument("--require-model", help="Filter queue claimers/wakes by model (exact or prefix*)")
    sp.add_argument("--fork", dest="fork_ref", help="Attach a Context Pack by pack_id or @alias")
    sp.add_argument("--verifier", dest="verifier_target", help="Verifier target (queue:... or @alias)")
    sp.add_argument("--project")
    sp.add_argument("--thread", dest="thread_id")
    sp.add_argument("--epoch", type=int, help="Master fencing epoch")
    sp.add_argument("--idempotency-key", help="Atomic idempotency key per project")
    sp.add_argument("--compact", action="store_true", help="Ask the worker to compact its context after it replies task.result (pi, opencode, claude-headless only)")
    sp.add_argument("--allow-offline", action="store_true", help="Queue for an offline/stopped/dead-pid direct recipient instead of failing with RECIPIENT_OFFLINE")
    sp.add_argument("--allow-self", action="store_true", help="Allow a direct send to self (SELF_REPLY guard override)")
    sp.add_argument("--allow-unreadable-artifacts", action="store_true", help="Record an explicit bypass for ARTIFACT_OUTSIDE_RECIPIENT_CWD (artifact_guard_bypassed)")
    sp.add_argument("--attest-stdin", action="store_true", help="Read a structured-attestation token from stdin (adapter-minted; needs --body/--body-file)")

    # post (shared project board)
    sp = sub.add_parser("post", help="Publish a canonical Board Post with selective @mention wakeups")
    sp.add_argument("--subject", required=True, help="Single-line subject (<= 160 bytes)")
    sp.add_argument("--body", help="Post body (<= 4096 bytes)")
    sp.add_argument("--body-file", help="Read body from path (or '-' for stdin)")
    sp.add_argument("--kind", choices=ALLOWED_KINDS, default="notice")
    sp.add_argument("--priority", choices=ALLOWED_PRIORITIES)
    sp.add_argument("--mention", dest="mentions", action="append", default=[], help="Explicit @alias or <harness>:<sid> mention")
    sp.add_argument("--allow-unregistered-mentions", action="store_true")
    sp.add_argument("--allow-unreadable-artifacts", action="store_true", help="Record an explicit bypass for ARTIFACT_OUTSIDE_RECIPIENT_CWD (artifact_guard_bypassed)")
    sp.add_argument("--artifact", dest="artifacts", action="append", default=[])
    sp.add_argument("--fork", dest="fork_ref", help="Attach a Context Pack by pack_id or @alias")
    sp.add_argument("--project")
    sp.add_argument("--thread", dest="thread_id")
    sp.add_argument("--epoch", type=int)
    sp.add_argument("--idempotency-key")
    sp.add_argument("--attest-stdin", action="store_true", help="Read a structured-attestation token from stdin (adapter-minted; needs --body/--body-file)")

    # board
    sp = sub.add_parser("board", help="Read paginated shared project board or launch interactive TUI")
    sp.add_argument("--project")
    sp.add_argument("--after-seq", type=int)
    sp.add_argument("--before-seq", type=int)
    sp.add_argument("--thread", dest="thread_id")
    sp.add_argument("--mention")
    sp.add_argument("--kind", choices=ALLOWED_KINDS)
    sp.add_argument("--limit", type=int, default=30)
    sp.add_argument("--tui", action="store_true", help="Launch interactive curses board TUI")
    sp.add_argument("--dump-frame", help="Render non-interactive snapshot frame at WxH (e.g. 100x28)")
    sp.add_argument("--view", choices=ALLOWED_TUI_VIEWS, default="board")

    # reply
    sp = sub.add_parser("reply", help="Reply to an existing message id")
    sp.add_argument("parent_id", help="Message ID to reply to")
    sp.add_argument("--kind", choices=ALLOWED_KINDS, default="reply")
    sp.add_argument("--priority", choices=ALLOWED_PRIORITIES)
    sp.add_argument("--to", help="Override recipient")
    sp.add_argument("--subject")
    sp.add_argument("--body")
    sp.add_argument("--body-file")
    sp.add_argument("--artifact", dest="artifacts", action="append", default=[])
    sp.add_argument("--private", action="store_true", help="Send private direct reply even if parent was a Board Post")
    sp.add_argument("--epoch", type=int)
    sp.add_argument("--allow-offline", action="store_true", help="Queue for an offline/stopped/dead-pid direct recipient instead of failing with RECIPIENT_OFFLINE")
    sp.add_argument("--allow-self", action="store_true", help="Allow a reply that resolves to self (SELF_REPLY guard override)")
    sp.add_argument("--idempotency-key", help="Atomic idempotency key per project")
    sp.add_argument("--allow-unregistered-mentions", action="store_true", help="Skip unknown board mentions instead of failing (board replies only)")
    sp.add_argument("--allow-unreadable-artifacts", action="store_true", help="Record an explicit bypass for ARTIFACT_OUTSIDE_RECIPIENT_CWD (artifact_guard_bypassed)")
    sp.add_argument("--attest-stdin", action="store_true", help="Read a structured-attestation token from stdin (adapter-minted; needs --body/--body-file)")

    # fanout
    sp = sub.add_parser("fanout", help="Atomically fan out sharded task.assign slices + public brief")
    sp.add_argument("--to", required=True, help="queue:<harness|any>/<role> | @alias | <harness>:<sid>")
    sp.add_argument("--subject", required=True)
    sp.add_argument("--slice", dest="slices", action="append", default=[], help="Slice target (repeatable)")
    sp.add_argument("--count", type=int, help="Number of generic slices if --slice is omitted")
    sp.add_argument("--brief", help="Optional shared brief text staged as artifact")
    sp.add_argument("--brief-file", help="Optional brief file path staged as artifact")
    sp.add_argument("--priority", choices=ALLOWED_PRIORITIES)
    sp.add_argument("--require-model")
    sp.add_argument("--fork", dest="fork_ref")
    sp.add_argument("--verifier", dest="verifier_target")
    sp.add_argument("--project")
    sp.add_argument("--epoch", type=int)
    sp.add_argument("--idempotency-key")
    sp.add_argument("--compact", action="store_true", help="Ask the worker to compact its context after it replies task.result (pi, opencode, claude-headless only)")
    sp.add_argument("--wave", dest="wave_id", help="Wave id: tag slices into this wave (needs --worktree-per-slice)")
    sp.add_argument("--worktree-per-slice", action="store_true", help="One branch worktree + glob lease per slice (slice = glob); needs --wave")
    sp.add_argument("--base", help="Base branch for slice worktrees (default: the wave's base; fix rounds pass the integration branch)")

    # cancel
    sp = sub.add_parser("cancel", help="Cancel a task or entire fanout batch with scoped authorization")
    sp.add_argument("target_id", help="Message ID or fanout_id")
    sp.add_argument("--reason", default="cancelled")
    sp.add_argument("--epoch", type=int)

    # handoff-task
    sp = sub.add_parser("handoff-task", help="Hand off an in-progress task + Worktree + Leases + Context Pack")
    sp.add_argument("message_id")
    sp.add_argument("--to", help="Override target (default: original queue/target)")
    sp.add_argument("--require-model")
    sp.add_argument("--worktree", dest="worktree_name", help="Active worktree name to transfer ownership")
    sp.add_argument("--fork", dest="fork_ref", help="Context Pack to attach")

    # context
    cp = sub.add_parser("context", help="Create and inspect firewall-bounded Context Packs")
    csub = cp.add_subparsers(dest="context_cmd", required=True)
    sp = csub.add_parser("create")
    sp.add_argument("--name", required=True)
    sp.add_argument("--summary")
    sp.add_argument("--summary-file")
    sp.add_argument("--files", nargs="*", default=[])
    sp.add_argument("--artifact", dest="artifacts", action="append", default=[])
    sp.add_argument("--project")
    sp = csub.add_parser("show")
    sp.add_argument("pack_id")
    sp = csub.add_parser("list")
    sp.add_argument("--project")
    sp.add_argument("--limit", type=int, default=50)

    # worktree
    wp = sub.add_parser("worktree", help="Manage isolated Git Worktree Workspaces + bound Leases")
    wsub = wp.add_subparsers(dest="worktree_cmd", required=True)
    sp = wsub.add_parser("create")
    sp.add_argument("name")
    sp.add_argument("--mode", choices=ALLOWED_WORKTREE_MODES, default="share")
    sp.add_argument("--base-ref", default="HEAD")
    sp.add_argument("--cwd")
    sp.add_argument("--project")
    sp.add_argument("--glob", dest="globs", action="append", default=[])
    sp.add_argument("--resource", dest="resources", action="append", default=[])
    sp.add_argument("--ttl", type=int, default=DEFAULT_LEASE_TTL)
    sp = wsub.add_parser("list")
    sp.add_argument("--project")
    sp.add_argument("--all", dest="include_removed", action="store_true")
    sp = wsub.add_parser("inspect")
    sp.add_argument("name")
    sp.add_argument("--project")
    sp = wsub.add_parser("conflicts")
    sp.add_argument("--project")
    sp = wsub.add_parser("remove")
    sp.add_argument("name")
    sp.add_argument("--project")
    sp.add_argument("--force", action="store_true")
    sp.add_argument("--merged-into", help="Count unmerged commits against this ref instead of the repo HEAD")

    # wave
    wvp = sub.add_parser("wave", help="Wave playbook: integration branch, slice merges, review, land")
    wvsub = wvp.add_subparsers(dest="wave_cmd", required=True)
    sp = wvsub.add_parser("open")
    sp.add_argument("--base", required=True, help="Base ref (HEAD resolves to the current local branch)")
    sp.add_argument("--branch", help="Integration branch name (default wave-<id>-int)")
    sp.add_argument("--cwd")
    sp.add_argument("--project")
    sp.add_argument("--epoch", type=int)
    sp = wvsub.add_parser("status")
    sp.add_argument("wave_id")
    sp.add_argument("--epoch", type=int)
    sp = wvsub.add_parser("integrate")
    sp.add_argument("wave_id")
    sp.add_argument("--review", action="store_true", help="Create one review task for the integration branch")
    sp.add_argument("--independent", action="store_true", help="With --review: reviewer vendor must differ from every slice vendor")
    sp.add_argument("--verifier", dest="verifier_target")
    sp.add_argument("--cleanup", action="store_true", help="Remove merged slice worktrees")
    sp.add_argument("--epoch", type=int)
    sp = wvsub.add_parser("land")
    sp.add_argument("wave_id")
    sp.add_argument("--force", action="store_true", help="Land despite a pending review")
    sp.add_argument("--keep-worktree", action="store_true")
    sp.add_argument("--epoch", type=int)
    sp = wvsub.add_parser("abandon")
    sp.add_argument("wave_id")
    sp.add_argument("--epoch", type=int)

    # swarm
    swp = sub.add_parser("swarm", help="Manage per-project Swarm Ledger run metadata")
    swsub = swp.add_subparsers(dest="swarm_cmd", required=True)
    sp = swsub.add_parser("init")
    sp.add_argument("--title", required=True)
    sp.add_argument("--goal", default="")
    sp.add_argument("--verifier", dest="verifier_target")
    sp.add_argument("--request-file", help="Original request (file or '-') stored as the run's request Context Pack")
    sp.add_argument(
        "--independent-verify",
        action="store_true",
        help="Reviews must be claimed/verified by a Session of a different model vendor (or a human)",
    )
    sp.add_argument("--project")
    sp = swsub.add_parser("title")
    sp.add_argument("--title")
    sp.add_argument("--goal")
    sp.add_argument("--verifier", dest="verifier_target")
    sp.add_argument("--project")
    sp = swsub.add_parser("close")
    sp.add_argument("--project")
    sp = swsub.add_parser("status")
    sp.add_argument("--project")

    # tasks
    tp = sub.add_parser("tasks", help="Manage Swarm Ledger workstream slices and Verifier Gate")
    tsub = tp.add_subparsers(dest="tasks_cmd", required=True)
    sp = tsub.add_parser("add")
    sp.add_argument("--title", required=True)
    sp.add_argument("--workstream", default="default")
    sp.add_argument("--owner")
    sp.add_argument("--verifier", dest="verifier_target")
    sp.add_argument("--worktree")
    sp.add_argument("--depends-on", dest="depends_on", action="append", default=[], metavar="ID[,ID...]")
    sp.add_argument("--project")
    sp = tsub.add_parser("update")
    sp.add_argument("task_id")
    sp.add_argument("--state", choices=ALLOWED_SWARM_TASK_STATES)
    sp.add_argument("--owner")
    sp.add_argument("--waited-on", dest="waited_on")
    sp.add_argument("--workstream")
    sp.add_argument("--artifact")
    sp.add_argument("--notes")
    sp = tsub.add_parser("verify")
    sp.add_argument("task_id")
    grp = sp.add_mutually_exclusive_group(required=True)
    grp.add_argument("--approve", action="store_true")
    grp.add_argument("--requeue", action="store_true")
    sp.add_argument("--reason")
    sp = tsub.add_parser("list")
    sp.add_argument("--project")
    sp.add_argument("--state", choices=ALLOWED_SWARM_TASK_STATES)
    sp.add_argument("--workstream")

    # monitor
    sp = sub.add_parser("monitor", help="Detect Coordination Stalls and optionally emit single-target nudges")
    sp.add_argument("--project")
    sp.add_argument("--idle-threshold", type=int, default=DEFAULT_STALL_IDLE_THRESHOLD)
    sp.add_argument("--ack-threshold", type=int, default=DEFAULT_STALL_ACK_THRESHOLD)
    sp.add_argument("--queue-threshold", type=int, default=DEFAULT_STALL_QUEUE_THRESHOLD)
    sp.add_argument("--cooldown", type=int, default=DEFAULT_STALL_COOLDOWN)
    sp.add_argument("--notify", action="store_true", help="Post cooldown-deduplicated @mention nudges")

    # inbox
    sp = sub.add_parser("inbox", help="Fetch messages addressed to this session")
    sp.add_argument("--project")
    sp.add_argument("--include-low", action="store_true")
    sp.add_argument("--unread-only", action="store_true")
    sp.add_argument("--urgent-only", action="store_true")
    sp.add_argument("--no-mark", action="store_true", help="Do not transition queued->delivered")
    sp.add_argument("--mark-ids", help="Comma-separated message ids to transition queued->delivered (selective post-answer marking; fetch itself does not mark)")
    sp.add_argument("--auto-ack-info", action="store_true", help="Auto-ack reply/notice messages on drain")
    sp.add_argument("--limit", type=int, default=50)

    # ack
    sp = sub.add_parser("ack", help="Acknowledge handled message id(s)")
    sp.add_argument("message_ids", nargs="+")

    # claim
    sp = sub.add_parser("claim", help="Atomically claim the next queued task from a role queue")
    sp.add_argument("--project")
    sp.add_argument("--queue", dest="queues", action="append", default=[], help="queue:<harness|any>/<role> (repeatable)")
    sp.add_argument("--ttl", type=int, default=DEFAULT_CLAIM_TTL)

    # release-claim
    sp = sub.add_parser("release-claim", help="Return a claimed queue task back to queued")
    sp.add_argument("message_id")

    # thread
    sp = sub.add_parser("thread", help="Show full message thread")
    sp.add_argument("thread_id")

    # wait
    sp = sub.add_parser("wait", help="Zero-token blocking waiter (with heartbeat & coalescing)")
    sp.add_argument("--project")
    sp.add_argument("--once", action="store_true", default=True, help="Exit after delivering one coalesced batch (default)")
    sp.add_argument("--timeout", type=float, default=0.0, help="Seconds before timeout (0 = wait indefinitely)")
    sp.add_argument("--coalesce-ms", type=int, default=DEFAULT_COALESCE_MS)
    sp.add_argument("--heartbeat", action="store_true", help="Renew session & master heartbeat every 30s while waiting")
    sp.add_argument("--heartbeat-interval", type=int, default=DEFAULT_HEARTBEAT_INTERVAL)
    sp.add_argument("--queues", action="store_true", help="Also wake on matching role-queue tasks")
    sp.add_argument("--auto-claim", action="store_true", help="Atomically claim a matching queue task on wake")
    sp.add_argument("--owner-pid", type=int, help="Override parent PID monitored for exit")

    # headless
    sp = sub.add_parser("headless", help="Run a headless worker that executes bus tasks through a harness CLI")
    sp.add_argument("worker_harness", choices=["claude"], help="Harness to drive (only claude today)")
    sp.add_argument("--session-uuid", help="Resume this claude session id instead of starting a new one")
    sp.add_argument("--project")
    sp.add_argument("--cwd", default=None, help="Working directory for claude (default: current directory)")
    sp.add_argument("--alias")
    sp.add_argument("--role", default="worker")
    sp.add_argument("--queues", action="store_true", help="Also claim matching role-queue tasks")
    sp.add_argument("--claude-bin", default="claude")
    sp.add_argument("--permission-mode", default="bypassPermissions", help="Passed to claude --permission-mode")
    sp.add_argument("--timeout", type=float, default=1800.0, help="Per-task claude -p timeout in seconds")
    sp.add_argument(
        "--accept-from", default=None,
        help="Comma-separated sender sessions; only their PID-attested tasks (snapshot tuple still current) run",
    )
    sp.add_argument("extra_args", nargs=argparse.REMAINDER, help="Extra claude args after --")

    # lease
    lp = sub.add_parser("lease", help="Manage atomic file-glob, task, and resource leases")
    lsub = lp.add_subparsers(dest="lease_cmd", required=True)
    sp = lsub.add_parser("acquire")
    sp.add_argument("--project")
    sp.add_argument("--glob", dest="globs", action="append", default=[])
    sp.add_argument("--task", dest="tasks", action="append", default=[])
    sp.add_argument("--resource", dest="resources", action="append", default=[])
    sp.add_argument("--ttl", type=int, default=DEFAULT_LEASE_TTL)
    sp.add_argument("--epoch", type=int)
    sp = lsub.add_parser("check")
    sp.add_argument("--project")
    sp.add_argument("--glob", dest="globs", action="append", default=[])
    sp.add_argument("--task", dest="tasks", action="append", default=[])
    sp.add_argument("--resource", dest="resources", action="append", default=[])
    sp = lsub.add_parser("renew")
    sp.add_argument("--project")
    sp.add_argument("--id", dest="lease_ids", action="append", default=[])
    sp.add_argument("--ttl", type=int, default=DEFAULT_LEASE_TTL)
    sp = lsub.add_parser("release")
    sp.add_argument("--project")
    sp.add_argument("--id", dest="lease_ids", action="append", default=[])
    sp.add_argument("--force", action="store_true", help="Force-release any lease ID (human override)")
    sp = lsub.add_parser("list")
    sp.add_argument("--project")
    sp.add_argument("--kind", choices=ALLOWED_LEASE_KINDS)

    # leader
    mp = sub.add_parser("leader", help="Per-project master election, checkpointing, and failover")
    msub = mp.add_subparsers(dest="leader_cmd", required=True)
    sp = msub.add_parser("status")
    sp.add_argument("--project")
    sp = msub.add_parser("claim")
    sp.add_argument("--project")
    sp.add_argument("--ttl", type=int, default=DEFAULT_LEADER_TTL)
    sp = msub.add_parser("checkpoint")
    sp.add_argument("--project")
    sp.add_argument("--ledger", dest="ledger_path")
    sp.add_argument("--summary")
    sp.add_argument("--epoch", type=int)
    sp = msub.add_parser("release")
    sp.add_argument("--project")
    sp = msub.add_parser("transfer", help="Human force-transfer mastership to another session")
    sp.add_argument("--project")
    sp.add_argument("--to", required=True, help="Target session_id (<harness>:<native_id>)")
    sp.add_argument("--ttl", type=int, default=DEFAULT_LEADER_TTL)

    # escalations / status / watch / gc / archive
    sp = sub.add_parser("escalations", help="List open decision.needed and blocker messages")
    sp.add_argument("--project")

    sp = sub.add_parser("status", help="Show bus overview across projects, sessions, masters, and leases")
    sp.add_argument("--project")
    sp.add_argument("--all", dest="include_offline", action="store_true")

    mp2 = sub.add_parser("model", help="Pi-only fleet model switch (desired-model record + spool wake)")
    msub = mp2.add_subparsers(dest="model_cmd", required=True)
    sp = msub.add_parser("set", help="Record a desired model for pi target(s): <provider>/<model-id>[:thinking]")
    sp.add_argument("model")
    sp.add_argument("--to", help="Explicit session id or @alias (default: whole project fleet)")
    sp.add_argument("--project")
    sp.add_argument("--epoch", type=int)
    sp = msub.add_parser("applied", help="Pi adapter only: confirm this session applied the switch")
    sp.add_argument("--generation", type=int, required=True)
    sp.add_argument("--model")
    sp = msub.add_parser("failed", help="Pi adapter only: confirm this session failed the switch")
    sp.add_argument("--generation", type=int, required=True)
    sp.add_argument("--reason", required=True)
    sp = msub.add_parser("cleared", help="Pi adapter only: local user overrode a pending switch; cancel it")
    sp.add_argument("--generation", type=int, required=True)

    sp = sub.add_parser("watch", help="Tail live audit events across harnesses")
    sp.add_argument("--project")
    sp.add_argument("--poll-ms", type=int, default=500)
    sp.add_argument("--since", type=int, default=0)

    gcp = sub.add_parser("gc", help="Reap dead PIDs, expired leases, and stale queue claims")
    gcp.add_argument("--reap-hung", action="store_true", help="Human-only: SIGTERM peers flagged WORKER_STALLED (probe runs inline)")
    gcp.add_argument("--prune-targets", action="store_true", help="Human-only: delete stale target/ dirs in linked worktrees of --project")
    gcp.add_argument("--project", help="Project slug (required for --prune-targets)")
    gcp.add_argument("--older-than-hours", type=int, default=24, help="Age threshold in hours for --prune-targets (default 24)")
    gcp.add_argument("--dry-run", action="store_true", help="Report only; send no signal and delete nothing")

    tp = sub.add_parser("trust", help="Record trust decisions for peers (PID-attested caller; grants bind sender incarnation)")
    tsub = tp.add_subparsers(dest="trust_cmd", required=True)
    for name in ("add", "deny", "revoke"):
        sp = tsub.add_parser(name)
        sp.add_argument("--from", dest="from_session", required=True, help="Sender session id")
        sp.add_argument("--attest-stdin", action="store_true", help="Read a structured-attestation token from stdin (adapter-minted)")
        sp.add_argument("--confirm-message-id", help="Bind this decision to an evidenced message id; stale sender snapshots are refused")
        if name == "deny":
            sp.add_argument("--block", action="store_true", help="Also block the sender on this session (sender_filters)")
    sp = tsub.add_parser("project", help="Human-only: grant/revoke project-wide trust for a slug")
    sp.add_argument("project", help="Project slug to trust")
    sp.add_argument("--revoke", action="store_true", help="Revoke the project trust grant")
    tsub.add_parser("list")

    bp = sub.add_parser("block", help="Manage this session's sender blocklist (pattern: <harness>:<sid>, @alias, or role:<role>)")
    bsub = bp.add_subparsers(dest="block_cmd", required=True)
    sp = bsub.add_parser("add", help="Block a sender pattern; direct sends get synchronous stop feedback")
    sp.add_argument("pattern")
    sp.add_argument("--reason")
    sp.add_argument("--for", dest="for_recipient", help="Recipient session to edit (default: your own; human terminal may override)")
    sp = bsub.add_parser("remove", help="Remove a blocklist pattern")
    sp.add_argument("pattern")
    sp.add_argument("--for", dest="for_recipient")
    sp = bsub.add_parser("list", help="List blocklist patterns")
    sp.add_argument("--for", dest="for_recipient")

    ap = sub.add_parser("allowlist", help="Manage this session's PID-attested sender allow-list")
    asub = ap.add_subparsers(dest="allowlist_cmd", required=True)
    sp = asub.add_parser("set", help="Replace the allow-list patterns and set mode (reject|mute)")
    sp.add_argument("patterns", nargs="+")
    sp.add_argument("--mode", choices=("reject", "mute"), default="reject")
    sp.add_argument("--for", dest="for_recipient")
    sp = asub.add_parser("add", help="Add one allow-list pattern (activates reject mode when open)")
    sp.add_argument("pattern")
    sp.add_argument("--mode", choices=("reject", "mute"), default=None)
    sp.add_argument("--for", dest="for_recipient")
    sp = asub.add_parser("remove", help="Remove one allow-list pattern")
    sp.add_argument("pattern")
    sp.add_argument("--for", dest="for_recipient")
    asub.add_parser("off", help="Disable the allow-list and clear its patterns").add_argument("--for", dest="for_recipient")
    sp = asub.add_parser("list", help="Show filter mode and rules")
    sp.add_argument("--for", dest="for_recipient")

    atp = sub.add_parser("attest", help="Structured attestation: adapter-minted single-use tokens (direct child of the session owner process only)")
    asub = atp.add_subparsers(dest="attest_cmd", required=True)
    sp = asub.add_parser("mint", help="Mint a token bound to one exact op; printed to stdout only. Requires this CLI to be a direct child of the session owner process")
    sp.add_argument("--op", choices=("send", "trust"), required=True)
    sp.add_argument("--to", required=True, help="Digest target: recipient / queue:... / project:... / board:<slug> for send; recipient session for trust")
    sp.add_argument("--kind", help="Message kind (send op, required)")
    sp.add_argument("--body")
    sp.add_argument("--body-file")
    sp.add_argument("--decision", choices=("trust", "deny", "revoke"), help="Trust decision (trust op, required)")

    up = sub.add_parser("usage", help="Pi child usage reports: report spend per spawn, summarise rollups")
    usub = up.add_subparsers(dest="usage_cmd", required=True)
    sp = usub.add_parser("report", help="Record one usage row for a spawn (idempotent on --spawn-id)")
    sp.add_argument("--spawn-id", required=True, help="Idempotency key for this spawn")
    sp.add_argument("--parent", required=True, help="Parent session id the spend belongs under")
    sp.add_argument("--child", dest="child_session_id", help="Child session id (default: reporter for source=self)")
    sp.add_argument("--agent")
    sp.add_argument("--model")
    sp.add_argument("--input", dest="input_tokens", type=int, default=0)
    sp.add_argument("--output", dest="output_tokens", type=int, default=0)
    sp.add_argument("--cache-read", dest="cache_read", type=int, default=0)
    sp.add_argument("--cache-write", dest="cache_write", type=int, default=0)
    sp.add_argument("--cost", dest="cost_usd", type=float, default=0.0)
    sp.add_argument("--turns", type=int, default=0)
    sp.add_argument("--context-tokens", dest="context_tokens", type=int, default=0)
    sp.add_argument("--source", choices=("self", "parent"), help="Report source (default: inferred from reporter vs --parent)")
    sp = usub.add_parser("summary", help="Roll up usage events (dual metrics) plus unknown/unlogged spawns")
    sp.add_argument("--parent", help="Filter to spawns under this parent session")
    sp.add_argument("--project", help="Filter to this project slug")

    sp = sub.add_parser("archive", help="Snapshot bus DB and audit log to ~/.local/state/agent-bus/archive")
    sp.add_argument("--dest", help="Override archive base directory")

    return p


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(_hoist_global_flags(argv))
    root = Path(args.bus_dir).expanduser() if args.bus_dir else None

    try:
        if args.cmd == "stage-artifact":
            name = args.name or (Path(args.from_file).name if args.from_file else None)
            if not name:
                parser.error("--name is required when reading from stdin")
            data = (
                Path(args.from_file).expanduser().read_bytes()
                if args.from_file
                else sys.stdin.buffer.read()
            )
            gitignore_updated = False
            try:
                if args.tmp:
                    dest = stage_artifact(name, data, root)
                else:
                    dest_dir, gitignore_updated = ensure_handoff_dir(
                        override_dir=args.dir,
                        update_gitignore=not args.no_gitignore,
                        local_exclude=args.local_exclude,
                    )
                    dest = stage_artifact(name, data, dest_dir=dest_dir)
            except PermissionError:
                print(
                    "agent-bus [HANDOFF_PERM]: cannot write .agent-bus/handoff/ "
                    "(sandboxed harness?); retry with --tmp or from an unsandboxed shell",
                    file=sys.stderr,
                )
                return 2
            except OSError as exc:
                print(f"agent-bus [HANDOFF]: {exc}", file=sys.stderr)
                return 2
            if gitignore_updated:
                print("note: added .agent-bus/ to .gitignore (gitignore_updated)", file=sys.stderr)
            _emit({"artifact": str(dest), "path": str(dest), "bytes": len(data), "gitignore_updated": gitignore_updated}, args.as_json, str(dest))
            return 0

        if args.cmd == "handoff-path":
            try:
                dest_dir, gitignore_updated = ensure_handoff_dir(
                    override_dir=args.dir,
                    update_gitignore=not args.no_gitignore,
                    local_exclude=args.local_exclude,
                )
            except PermissionError:
                print(
                    "agent-bus [HANDOFF_PERM]: cannot write .agent-bus/handoff/ "
                    "(sandboxed harness?); retry with stage-artifact --tmp or from an unsandboxed shell",
                    file=sys.stderr,
                )
                return 2
            except OSError as exc:
                print(f"agent-bus [HANDOFF]: {exc}", file=sys.stderr)
                return 2
            if gitignore_updated:
                print("note: added .agent-bus/ to .gitignore (gitignore_updated)", file=sys.stderr)
            dest = dest_dir / staged_filename(args.name)
            _emit({"path": str(dest), "gitignore_updated": gitignore_updated}, args.as_json, str(dest))
            return 0

        if args.cmd == "watch":
            watch_events(
                root=root,
                project=args.project,
                poll_ms=args.poll_ms,
                since_seq=args.since,
                as_json=args.as_json,
            )
            return 0

        if args.cmd == "archive":
            dest_base = Path(args.dest).expanduser() if args.dest else None
            out = archive_bus(root=root, dest_base=dest_base)
            _emit({"archive_dir": str(out)}, args.as_json, str(out))
            return 0

        if args.cmd == "board" and args.tui:
            return run_board_tui(project=args.project, root=root)

        if args.cmd == "headless":
            from .headless import run_worker

            extra = args.extra_args[1:] if args.extra_args[:1] == ["--"] else args.extra_args
            return run_worker(
                session_uuid=args.session_uuid,
                cwd=str(Path(args.cwd).expanduser().resolve()) if args.cwd else os.getcwd(),
                project=args.project,
                alias=args.alias,
                role=args.role,
                claude_bin=args.claude_bin,
                permission_mode=args.permission_mode,
                timeout=args.timeout,
                queues=args.queues,
                extra_args=extra,
                accept_from=[s.strip() for s in args.accept_from.split(",") if s.strip()] if args.accept_from else None,
                root=root,
            )

        if args.cmd == "wait":
            sid = _session_arg(args)
            owner_pid: int | None = None
            owner_start: str | None = None
            if args.owner_pid is not None:
                owner_pid, owner_start = resolve_owner_pid(args.owner_pid)
            res = wait_for_messages(
                session_id=sid,
                project=args.project,
                timeout=args.timeout,
                coalesce_ms=args.coalesce_ms,
                heartbeat_interval=(args.heartbeat_interval if args.heartbeat else 0),
                include_queues=args.queues,
                auto_claim=args.auto_claim,
                owner_pid=owner_pid,
                owner_pid_start=owner_start,
                root=root,
            )
            if res["status"] == "received":
                _emit(res, args.as_json, res["digest"])
                return 0
            if res["status"] == "timeout":
                _emit(res, args.as_json, "")
                return 124
            if res["status"] == "listen_off":
                _emit(res, args.as_json, "(agent-bus listen_mode is off; waiter stopped)")
                return 0
            if res["status"] == "already_waiting":
                _emit(res, args.as_json, "(agent-bus waiter already active for this session)")
                return 0
            _emit(res, args.as_json, "")
            return 3

        conn = open_db(root)
        try:
            if args.cmd == "register":
                sid = _session_arg(args)
                if args.pid and int(args.pid) != os.getpid() and not trust.owns_caller(int(args.pid)):
                    raise FirewallError(
                        "CALLER_UNVERIFIED",
                        "--pid must be this process or an ancestor of it; claiming a foreign pid "
                        "would manufacture PID attestation for a session this process does not own",
                    )
                rec = register_session(
                    conn,
                    session_id=sid,
                    project=args.project,
                    cwd=args.cwd,
                    alias=args.alias,
                    role=args.role,
                    mode=args.mode,
                    listen_mode=args.listen,
                    model=args.model,
                    resume_ttl=args.resume_ttl,
                    pid=args.pid,
                    worktree_path=args.worktree,
                    parent_session_id=args.parent,
                    auto_compact=args.auto_compact,
                    read_outside_cwd=args.read_outside_cwd,
                    root=root,
                )
                for w in rec.get("warnings", []):
                    print(f"warning: {w}", file=sys.stderr)
                extra = f" reclaimed_slot={rec['resume_brief']['reclaimed_from']}" if rec.get("resume_brief") else ""
                _emit(
                    rec,
                    args.as_json,
                    f"registered {rec['session_id']} project={rec['project']} "
                    f"role={rec['role']} mode={rec['mode']} listen={rec['listen_mode']}{extra}",
                )
                return 0

            if args.cmd == "deregister":
                sid = _session_arg(args)
                ok = deregister_session(
                    conn,
                    session_id=sid,
                    release_owned_leases=not args.keep_leases,
                    purge=args.purge,
                    prune_worktrees=args.prune_worktrees,
                    root=root,
                )
                _emit({"deregistered": ok, "session_id": sid}, args.as_json, f"deregistered={ok} {sid}")
                return 0

            if args.cmd == "heartbeat":
                sid = _session_arg(args)
                rec = heartbeat_session(
                    conn, session_id=sid, status=args.status,
                    worktree_path=args.worktree, leader_ttl=args.leader_ttl
                )
                _emit(
                    rec,
                    args.as_json,
                    f"heartbeat {rec['session_id']} status={rec['status']} "
                    f"leaders_renewed={rec['leaders_renewed']}",
                )
                return 0

            if args.cmd == "listen":
                sid = _session_arg(args)
                rec = set_listen_mode(
                    conn,
                    session_id=sid,
                    listen_mode=args.listen_mode,
                    mode=args.mode,
                    role=args.role,
                    alias=args.alias,
                    model=args.model,
                    auto_compact=args.auto_compact,
                    root=root,
                )
                _emit(
                    rec,
                    args.as_json,
                    f"updated {rec['session_id']} listen={rec['listen_mode']} "
                    f"mode={rec['mode']} role={rec['role']}",
                )
                return 0

            if args.cmd == "quota":
                sid = _session_arg(args)
                if args.quota_cmd == "pause":
                    rec = pause_quota(
                        conn,
                        session_id=sid,
                        reason=args.reason,
                        resume_after=args.resume_after,
                        requeue_claimed=args.requeue_claimed,
                    )
                    _emit(
                        rec,
                        args.as_json,
                        f"paused_quota {rec['session_id']} requeued={len(rec.get('requeued_message_ids') or [])}",
                    )
                    return 0
                rec = resume_quota(conn, session_id=sid, model=args.model)
                _emit(rec, args.as_json, f"resumed {rec['session_id']} status={rec['status']}")
                return 0

            if args.cmd == "daemon":
                if args.daemon_cmd == "launchd-plist":
                    print(_daemon.launchd_plist(root), end="")
                    return 0
                if args.daemon_cmd == "status":
                    st = _daemon.daemon_status(root)
                    _emit(
                        st, args.as_json,
                        f"daemon running={st.get('running')} reason={st.get('reason', '')} "
                        f"version_drift={st.get('version_drift', False)}",
                    )
                    return 0
                actor = _session_arg(args, allow_human_fallback=True)
                if args.daemon_cmd == "start":
                    res = _daemon.start_daemon(
                        actor_session=actor,
                        foreground=args.foreground,
                        sweep_interval=args.sweep_interval,
                        worktree_idle_ttl=args.worktree_idle_ttl,
                        transcript_idle_ttl=args.transcript_idle_ttl,
                        probe_logs=not args.no_probe_logs,
                        allow_leader_reap=args.allow_leader_reap,
                        allow_leader_cleanup=args.allow_leader_cleanup,
                        reap_grace_seconds=args.reap_grace_seconds,
                        stale_target_hours=args.stale_target_hours,
                        root=root,
                    )
                    _emit(res, args.as_json, f"daemon start started={res.get('started')} pid={res.get('pid')}")
                    return 0
                if args.daemon_cmd == "reap-peer":
                    res = _daemon.enqueue_request(
                        conn, project=args.project or detect_project(), requester_session=actor,
                        action="reap_peer", leader_epoch=args.epoch,
                        payload={"target_session": args.session_id, "reason": args.reason},
                    )
                    _emit(res, args.as_json, f"queued {res['request_id']}")
                    return 0
                if args.daemon_cmd == "prune-worktree":
                    res = _daemon.enqueue_request(
                        conn, project=args.project or detect_project(), requester_session=actor,
                        action="prune_worktree", leader_epoch=args.epoch,
                        payload={"name": args.name, "merged_into": args.merged_into},
                    )
                    _emit(res, args.as_json, f"queued {res['request_id']}")
                    return 0
                if args.daemon_cmd == "prune-targets":
                    res = _daemon.enqueue_request(
                        conn, project=args.project, requester_session=actor,
                        action="prune_targets", leader_epoch=args.epoch,
                        payload={"dry_run": bool(args.dry_run)},
                    )
                    _emit(res, args.as_json, f"queued {res['request_id']}")
                    return 0
                res = _daemon.stop_daemon(actor_session=actor, root=root)
                _emit(res, args.as_json, f"daemon stop stopped={res.get('stopped')} pid={res.get('pid')}")
                return 0

            if args.cmd == "whoami":
                sid = _session_arg(args)
                row = conn.execute(
                    "SELECT * FROM sessions WHERE session_id = ?", (sid,)
                ).fetchone()
                payload = {
                    "session_id": sid,
                    "registered": row is not None,
                    "session": {k: row[k] for k in row.keys()} if row else None,
                    "detected_project": detect_project(),
                    "waiter_active": is_waiter_active(sid, root),
                }
                if row is not None:
                    payload["session"]["read_outside_cwd"] = read_outside_cwd_of(
                        row["meta_json"], str(row["harness"])
                    )
                _emit(
                    payload,
                    args.as_json,
                    f"{sid} (registered={payload['registered']}, project={payload['detected_project']})",
                )
                return 0

            if args.cmd == "peers":
                rows = list_peers(
                    conn,
                    project=args.project,
                    harness=args.harness,
                    include_offline=args.include_offline,
                )
                lines = [
                    f"{r['session_id']}"
                    + (f" @{r['alias']}" if r.get("alias") else "")
                    + f" [{r['project']}] role={r['role']} mode={r['mode']} "
                    + f"listen={r['listen_mode']} status={r['status']}"
                    + (f" model={r['model']}" if r.get("model") else "")
                    + f" pid={r['pid']}"
                    + (" TOMBSTONED" if r.get("tombstoned_at") else "")
                    for r in rows
                ]
                _emit(rows, args.as_json, "\n".join(lines) if lines else "(no peers)")
                return 0

            if args.cmd == "send":
                sid = _session_arg(args)
                if getattr(args, "attest_stdin", False) and args.body is None and not args.body_file:
                    raise ValueError("--attest-stdin needs --body or --body-file (stdin carries the token)")
                body = _read_body(args.body, args.body_file)
                for _w in check_artifact_discipline(args.artifacts, root=root):
                    print(f"agent-bus [HANDOFF]: {_w}", file=sys.stderr)
                res = send_message(
                    conn,
                    from_session=sid,
                    to_target=args.to,
                    kind=args.kind,
                    subject=args.subject,
                    body=body,
                    project=args.project,
                    priority=args.priority,
                    thread_id=args.thread_id,
                    artifacts=args.artifacts,
                    required_model=args.require_model,
                    fork_ref=args.fork_ref,
                    verifier_target=args.verifier_target,
                    leader_epoch=args.epoch,
                    idempotency_key=args.idempotency_key,
                    compact=args.compact,
                    allow_offline=args.allow_offline,
                    allow_self=args.allow_self,
                    allow_unreadable_artifacts=getattr(args, "allow_unreadable_artifacts", False),
                    caller_verified=trust.verify_caller(conn, sid),
                    attest_token=_read_attest_token(args),
                    root=root,
                )
                if res.get("broadcast"):
                    text = f"broadcast {len(res['message_ids'])} message(s) thread={res['thread_id']}"
                else:
                    text = f"sent {res['id']} thread={res['thread_id']} to={res['to_target']} priority={res['priority']}"
                if res.get("muted_by_allowlist"):
                    print(
                        f"agent-bus: {res['to_target']} is in allow-list mute mode; "
                        "message stored at low priority (no wake sent)",
                        file=sys.stderr,
                    )
                if res.get("duplicate_of"):
                    print(
                        f"agent-bus: DUPLICATE of {res['duplicate_of']} within "
                        f"{res.get('duplicate_window_seconds', 60)}s; not re-delivered",
                        file=sys.stderr,
                    )
                _emit(res, args.as_json, text)
                return 0

            if args.cmd == "post":
                sid = _session_arg(args, allow_human_fallback=True)
                if getattr(args, "attest_stdin", False) and args.body is None and not args.body_file:
                    raise ValueError("--attest-stdin needs --body or --body-file (stdin carries the token)")
                body = _read_body(args.body, args.body_file)
                for _w in check_artifact_discipline(args.artifacts, root=root):
                    print(f"agent-bus [HANDOFF]: {_w}", file=sys.stderr)
                res = post_board_message(
                    conn,
                    from_session=sid,
                    subject=args.subject,
                    body=body,
                    project=args.project,
                    kind=args.kind,
                    priority=args.priority,
                    thread_id=args.thread_id,
                    mentions=args.mentions,
                    allow_unregistered_mentions=args.allow_unregistered_mentions,
                    allow_unreadable_artifacts=getattr(args, "allow_unreadable_artifacts", False),
                    artifacts=args.artifacts,
                    fork_ref=args.fork_ref,
                    leader_epoch=args.epoch,
                    idempotency_key=args.idempotency_key,
                    caller_verified=trust.verify_caller(conn, sid),
                    attest_token=_read_attest_token(args),
                    root=root,
                )
                if res.get("duplicate_of"):
                    print(
                        f"agent-bus: DUPLICATE of {res['duplicate_of']} within "
                        f"{res.get('duplicate_window_seconds', 60)}s; not re-delivered",
                        file=sys.stderr,
                    )
                _emit(
                    res,
                    args.as_json,
                    f"posted {res['id']} board={res['to_target']} mentions={len(res.get('mentioned_sessions') or [])}",
                )
                return 0

            if args.cmd == "board":
                if args.dump_frame:
                    w, h = _parse_frame_size(args.dump_frame)
                    frame = dump_board_frame(
                        conn, project=args.project, width=w, height=h, view=args.view
                    )
                    _emit({"project": args.project or detect_project(), "frame": frame}, args.as_json, frame)
                    return 0
                res = list_board_posts(
                    conn,
                    project=args.project,
                    after_seq=args.after_seq,
                    before_seq=args.before_seq,
                    thread_id=args.thread_id,
                    mention=args.mention,
                    kind=args.kind,
                    limit=args.limit,
                )
                text = (
                    format_coalesced_digest(res["posts"], res["senders"])
                    if res["posts"]
                    else "(board empty)"
                )
                _emit(res, args.as_json, text)
                return 0

            if args.cmd == "reply":
                sid = _session_arg(args, allow_human_fallback=True)
                if getattr(args, "attest_stdin", False) and args.body is None and not args.body_file:
                    raise ValueError("--attest-stdin needs --body or --body-file (stdin carries the token)")
                body = _read_body(args.body, args.body_file)
                for _w in check_artifact_discipline(args.artifacts, root=root):
                    print(f"agent-bus [HANDOFF]: {_w}", file=sys.stderr)
                res = reply_message(
                    conn,
                    from_session=sid,
                    parent_msg_id=args.parent_id,
                    kind=args.kind,
                    subject=args.subject,
                    body=body,
                    to_target=args.to,
                    priority=args.priority,
                    artifacts=args.artifacts,
                    private=args.private,
                    allow_offline=args.allow_offline,
                    allow_self=args.allow_self,
                    idempotency_key=args.idempotency_key,
                    allow_unregistered_mentions=args.allow_unregistered_mentions,
                    allow_unreadable_artifacts=getattr(args, "allow_unreadable_artifacts", False),
                    leader_epoch=args.epoch,
                    caller_verified=trust.verify_caller(conn, sid),
                    attest_token=_read_attest_token(args),
                    root=root,
                )
                if res.get("muted_by_allowlist"):
                    print(
                        f"agent-bus: {res.get('to_target')} is in allow-list mute mode; "
                        "message stored at low priority (no wake sent)",
                        file=sys.stderr,
                    )
                if res.get("duplicate_of"):
                    print(
                        f"agent-bus: DUPLICATE of {res['duplicate_of']} within "
                        f"{res.get('duplicate_window_seconds', 60)}s; not re-delivered",
                        file=sys.stderr,
                    )
                _emit(
                    res,
                    args.as_json,
                    f"replied {res['id']} thread={res['thread_id']} to={res['to_target']}",
                )
                return 0

            if args.cmd == "fanout":
                sid = _session_arg(args, allow_human_fallback=True)
                brief_text: str | None = None
                brief_name = "fanout-brief.md"
                if args.brief and args.brief_file:
                    raise ValueError("Pass either --brief or --brief-file, not both")
                if args.brief_file:
                    bp = Path(args.brief_file).expanduser()
                    brief_text = bp.read_text(encoding="utf-8")
                    brief_name = bp.name
                elif args.brief is not None:
                    brief_text = args.brief
                res = fanout_tasks(
                    conn,
                    from_session=sid,
                    to_target=args.to,
                    subject=args.subject,
                    slices=args.slices or None,
                    count=args.count,
                    brief=brief_text,
                    brief_name=brief_name,
                    project=args.project,
                    priority=args.priority,
                    required_model=args.require_model,
                    fork_ref=args.fork_ref,
                    verifier_target=args.verifier_target,
                    leader_epoch=args.epoch,
                    idempotency_key=args.idempotency_key,
                    compact=args.compact,
                    wave_id=args.wave_id,
                    worktree_per_slice=args.worktree_per_slice,
                    base=args.base,
                    root=root,
                )
                _emit(
                    res,
                    args.as_json,
                    f"fanout {res['fanout_id']} slices={len(res['slice_message_ids'])} board={res['board_post_id']}",
                )
                return 0

            if args.cmd == "cancel":
                sid = _session_arg(args, allow_human_fallback=True)
                res = cancel_tasks(
                    conn,
                    actor_session=sid,
                    target_id=args.target_id,
                    reason=args.reason,
                    leader_epoch=args.epoch,
                    root=root,
                )
                _emit(
                    res,
                    args.as_json,
                    f"cancelled {len(res['cancelled_ids'])} task(s) (interrupts={len(res['interrupt_message_ids'])})",
                )
                return 0

            if args.cmd == "handoff-task":
                sid = _session_arg(args, allow_human_fallback=True)
                res = handoff_task(
                    conn,
                    session_id=sid,
                    message_id=args.message_id,
                    to_target=args.to,
                    required_model=args.require_model,
                    worktree_name=args.worktree_name,
                    fork_ref=args.fork_ref,
                    root=root,
                )
                _emit(res, args.as_json, f"handed off {res['id']} -> {res['to_target']}")
                return 0

            if args.cmd == "context":
                if args.context_cmd == "create":
                    sid = _session_arg(args, allow_human_fallback=True)
                    summary = _read_body(args.summary, args.summary_file)
                    rec = create_context_pack(
                        conn,
                        creator_session=sid,
                        name=args.name,
                        summary=summary,
                        project=args.project,
                        files=args.files,
                        artifacts=args.artifacts,
                        root=root,
                    )
                    _emit(rec, args.as_json, f"context pack {rec['id']} ({rec['name']})")
                    return 0
                if args.context_cmd == "show":
                    rec = get_context_pack(conn, args.pack_id)
                    _emit(
                        rec,
                        args.as_json,
                        f"{rec['id']} {rec['name']} by={rec['creator_session']}\n{rec['summary']}",
                    )
                    return 0
                rows = list_context_packs(conn, project=args.project, limit=args.limit)
                lines = [
                    f"{r['id']} [{r['project']}] {r['name']} by={r['creator_session']} ({r['summary_bytes']}B)"
                    for r in rows
                ]
                _emit(rows, args.as_json, "\n".join(lines) if lines else "(no context packs)")
                return 0

            if args.cmd == "worktree":
                if args.worktree_cmd == "create":
                    sid = _session_arg(args)
                    rec = create_worktree(
                        conn,
                        session_id=sid,
                        name=args.name,
                        mode=args.mode,
                        base_ref=args.base_ref,
                        project=args.project,
                        cwd=args.cwd,
                        globs=args.globs,
                        resources=args.resources,
                        lease_ttl=args.ttl,
                        root=root,
                    )
                    _emit(rec, args.as_json, f"worktree {rec['name']} ({rec['mode']}) path={rec['path']}")
                    return 0
                if args.worktree_cmd == "list":
                    rows = list_worktrees(
                        conn, project=args.project, include_removed=args.include_removed
                    )
                    lines = [
                        f"[{r['project']}] {r['name']} ({r['mode']}) owner={r['owner_session_id']} "
                        f"{'clean' if r['clean'] else 'dirty'} {r['path']}"
                        for r in rows
                    ]
                    _emit(rows, args.as_json, "\n".join(lines) if lines else "(no active worktrees)")
                    return 0
                if args.worktree_cmd == "inspect":
                    rec = inspect_worktree(conn, name=args.name, project=args.project)
                    _emit(
                        rec,
                        args.as_json,
                        f"{rec['name']} ({rec['mode']}) clean={rec['clean']} "
                        f"unmerged={rec['unmerged_commits']} path={rec['path']}",
                    )
                    return 0
                if args.worktree_cmd == "conflicts":
                    conflicts = detect_worktree_conflicts(conn, project=args.project)
                    lines = [
                        f"OVERLAP {c['file']}: {', '.join(c['worktrees'])}" for c in conflicts
                    ]
                    _emit(
                        {"ok": not conflicts, "conflicts": conflicts},
                        args.as_json,
                        "ok (no overlapping worktree files)" if not conflicts else "\n".join(lines),
                    )
                    return 0
                if args.worktree_cmd == "remove":
                    sid = _session_arg(args, allow_human_fallback=True)
                    res = remove_worktree(
                        conn,
                        name=args.name,
                        project=args.project,
                        actor_session=sid,
                        force=args.force,
                        merged_into=args.merged_into,
                    )
                    _emit(res, args.as_json, f"removed worktree {res['name']} (forced={res['forced']})")
                    return 0

            if args.cmd == "wave":
                if args.wave_cmd == "open":
                    sid = _session_arg(args)
                    rec = waves.open_wave(
                        conn,
                        session_id=sid,
                        base=args.base,
                        branch=args.branch,
                        project=args.project,
                        cwd=args.cwd,
                        leader_epoch=args.epoch,
                        root=root,
                    )
                    _emit(
                        rec,
                        args.as_json,
                        f"wave {rec['id']} base={rec['base_ref']} branch={rec['integration_branch']} "
                        f"path={rec['integration_path']}",
                    )
                    return 0
                if args.wave_cmd == "status":
                    rec = waves.wave_status(conn, wave_id=args.wave_id, leader_epoch=args.epoch)
                    lines = [f"wave {rec['id']} [{rec['state']}] base={rec['base_ref']} branch={rec['integration_branch']}"]
                    lines += [
                        f"  {sl['task_id']} {sl['slice']} {sl['state']} wt={sl['worktree_name']} "
                        f"merged_at={sl['merged_at']}"
                        for sl in rec["slices"]
                    ]
                    if rec["review"]:
                        lines.append(f"  review {rec['review']['task_id']} {rec['review']['state']}")
                    _emit(rec, args.as_json, "\n".join(lines))
                    return 0
                if args.wave_cmd == "integrate":
                    sid = _session_arg(args, allow_human_fallback=True)
                    res = waves.integrate_wave(
                        conn,
                        wave_id=args.wave_id,
                        session_id=sid,
                        review=args.review,
                        independent=args.independent,
                        verifier=args.verifier_target,
                        cleanup=args.cleanup,
                        leader_epoch=args.epoch,
                        root=root,
                    )
                    text = f"merged {len(res['merged'])} slice(s)"
                    if res["conflict"]:
                        text += f"; CONFLICT in slice {res['conflict']['slice']} ({res['conflict']['task_id']}), merge aborted"
                    if res["review"]:
                        text += f"; review task {res['review']['task_id']}"
                    _emit(res, args.as_json, text)
                    return 0 if res["ok"] else 3
                if args.wave_cmd == "land":
                    sid = _session_arg(args, allow_human_fallback=True)
                    res = waves.land_wave(
                        conn,
                        wave_id=args.wave_id,
                        session_id=sid,
                        force=args.force,
                        keep_worktree=args.keep_worktree,
                        leader_epoch=args.epoch,
                    )
                    _emit(res, args.as_json, f"landed wave {res['wave_id']} into {res['base_ref']}")
                    return 0
                if args.wave_cmd == "abandon":
                    sid = _session_arg(args, allow_human_fallback=True)
                    res = waves.abandon_wave(
                        conn, wave_id=args.wave_id, session_id=sid, leader_epoch=args.epoch
                    )
                    _emit(res, args.as_json, f"abandoned wave {res['wave_id']}")
                    return 0

            if args.cmd == "swarm":
                if args.swarm_cmd == "init":
                    sid = _session_arg(args, allow_human_fallback=True)
                    rec = init_swarm(
                        conn,
                        project=args.project,
                        title=args.title,
                        goal=args.goal,
                        verifier_target=args.verifier_target,
                        created_by=sid,
                        request_text=_read_body(None, args.request_file) if args.request_file else None,
                        independent_verify=args.independent_verify,
                    )
                    _emit(rec, args.as_json, f"swarm {rec['id']} initialized: {rec['title']}")
                    return 0
                if args.swarm_cmd == "title":
                    sid = _session_arg(args, allow_human_fallback=True)
                    rec = update_swarm_title(
                        conn,
                        project=args.project,
                        title=args.title,
                        goal=args.goal,
                        verifier_target=args.verifier_target,
                        actor_session=sid,
                    )
                    _emit(rec, args.as_json, f"swarm {rec['id']} updated: {rec['title']}")
                    return 0
                if args.swarm_cmd == "close":
                    sid = _session_arg(args, allow_human_fallback=True)
                    rec = close_swarm(conn, project=args.project, actor_session=sid)
                    _emit(rec, args.as_json, f"swarm {rec['id']} closed")
                    return 0
                rec = get_swarm_status(conn, project=args.project)
                if rec is None:
                    _emit({"active": False, "swarm": None}, args.as_json, "(no active swarm)")
                    return 0
                sm = rec["summary"]
                _emit(
                    rec,
                    args.as_json,
                    f"swarm {rec['id']} {rec['title']!r}: {sm['done']}/{sm['active_total']} done "
                    f"(working={sm['working']} in_review={sm['in_review']} blocked={sm['blocked']})",
                )
                return 0

            if args.cmd == "tasks":
                if args.tasks_cmd == "add":
                    sid = _session_arg(args, allow_human_fallback=True)
                    rec = add_task(
                        conn,
                        project=args.project,
                        title=args.title,
                        workstream=args.workstream,
                        owner_ref=args.owner,
                        verifier_target=args.verifier_target,
                        worktree_name=args.worktree,
                        depends_on=[d for chunk in args.depends_on for d in chunk.split(",")],
                        actor_session=sid,
                    )
                    _emit(rec, args.as_json, f"task {rec['id']} [{rec['workstream']}] {rec['title']}")
                    return 0
                if args.tasks_cmd == "update":
                    sid = _session_arg(args, allow_human_fallback=True)
                    rec = update_task(
                        conn,
                        task_id=args.task_id,
                        state=args.state,
                        owner_ref=args.owner,
                        waited_on_ref=args.waited_on,
                        workstream=args.workstream,
                        artifact_path=args.artifact,
                        notes=args.notes,
                        actor_session=sid,
                    )
                    _emit(rec, args.as_json, f"task {rec['id']} state={rec['state']}")
                    return 0
                if args.tasks_cmd == "verify":
                    sid = _session_arg(args, allow_human_fallback=True)
                    rec = verify_task(
                        conn,
                        task_id=args.task_id,
                        approve=args.approve,
                        reason=args.reason,
                        actor_session=sid,
                        root=root,
                    )
                    _emit(rec, args.as_json, f"task {rec['id']} verified -> {rec['state']}")
                    return 0
                rows = list_tasks(
                    conn, project=args.project, state=args.state, workstream=args.workstream
                )
                lines = [
                    f"{r['id']} [{r['workstream']}] {r['state']} owner={r.get('owner_session_id') or '-'} {r['title']} "
                    f"depends={','.join(r.get('depends_on') or []) or '-'}"
                    for r in rows
                ]
                _emit(rows, args.as_json, "\n".join(lines) if lines else "(no swarm tasks)")
                return 0

            if args.cmd == "monitor":
                def _model_diversity() -> tuple[list[dict], str]:
                    _proj_slug = normalize_project(args.project) if args.project else detect_project()
                    _div_rows = conn.execute(
                        "SELECT harness, model, COUNT(*) AS n FROM sessions WHERE project = ? "
                        "AND model IS NOT NULL AND status NOT IN ('offline','stopped') "
                        "AND role != 'subagent' GROUP BY harness, model ORDER BY harness, model",
                        (_proj_slug,),
                    ).fetchall()
                    _div = [
                        {"harness": str(r["harness"]), "model": str(r["model"]), "count": int(r["n"])}
                        for r in _div_rows
                    ]
                    _div_line = (
                        "models: " + ", ".join(f"{d['harness']}={d['model']} ({d['count']})" for d in _div)
                        if _div
                        else ""
                    )
                    return _div, _div_line

                if args.notify:
                    sid = _session_arg(args, allow_human_fallback=True)
                    res = emit_stall_nudges(
                        conn,
                        actor_session=sid,
                        project=args.project,
                        idle_threshold=args.idle_threshold,
                        ack_threshold=args.ack_threshold,
                        queue_threshold=args.queue_threshold,
                        cooldown=args.cooldown,
                        root=root,
                    )
                    findings = res["findings"]
                    _div, _div_line = _model_diversity()
                    if _div:
                        res["model_diversity"] = _div
                    lines = [
                        f"[{f['code']}] {f['summary']} (unstick={f.get('unstick_target')})"
                        for f in findings
                    ]
                    if _div_line:
                        lines.append(_div_line)
                    _emit(
                        res,
                        args.as_json,
                        "\n".join(lines) if lines else "(no coordination stalls)",
                    )
                    return 0
                findings = analyze_stalls(
                    conn,
                    project=args.project,
                    idle_threshold=args.idle_threshold,
                    ack_threshold=args.ack_threshold,
                    queue_threshold=args.queue_threshold,
                )
                _div, _div_line = _model_diversity()
                lines = [
                    f"[{f['code']}] {f['summary']} (unstick={f.get('unstick_target')})"
                    for f in findings
                ]
                if _div_line:
                    lines.append(_div_line)
                _payload: dict = {"count": len(findings), "findings": findings}
                if _div:
                    _payload["model_diversity"] = _div
                _emit(
                    _payload,
                    args.as_json,
                    "\n".join(lines) if lines else "(no coordination stalls)",
                )
                return 0

            if args.cmd == "inbox":
                sid = _session_arg(args)
                _mark_ids = (
                    [x.strip() for x in args.mark_ids.split(",") if x.strip()]
                    if getattr(args, "mark_ids", None) is not None
                    else None
                )
                msgs, senders = fetch_inbox(
                    conn,
                    session_id=sid,
                    project=args.project,
                    include_low=args.include_low,
                    include_delivered=not args.unread_only,
                    urgent_only=args.urgent_only,
                    mark_delivered=False if _mark_ids is not None else not args.no_mark,
                    mark_message_ids=_mark_ids,
                    auto_ack_info=args.auto_ack_info,
                    limit=args.limit,
                )
                for _m in msgs:
                    _m["rendered"] = format_untrusted_message(
                        _m, senders.get(_m["from_session"])
                    )
                digest = format_coalesced_digest(msgs, senders) if msgs else "(inbox empty)"
                _emit({"count": len(msgs), "messages": msgs, "digest": digest}, args.as_json, digest)
                return 0

            if args.cmd == "ack":
                sid = _session_arg(args)
                n = ack_messages(conn, session_id=sid, message_ids=args.message_ids)
                _emit({"acked": n}, args.as_json, f"acked {n} message(s)")
                return 0

            if args.cmd == "claim":
                sid = _session_arg(args)
                proj = args.project or detect_project()
                task, senders = claim_queue_task(
                    conn,
                    session_id=sid,
                    project=proj,
                    queues=args.queues or None,
                    ttl=args.ttl,
                )
                if task is None:
                    _emit({"claimed": False, "task": None}, args.as_json, "(no queued task)")
                    return 1
                text = format_untrusted_message(task, senders.get(task["from_session"]))
                _emit({"claimed": True, "task": task, "formatted": text}, args.as_json, text)
                return 0

            if args.cmd == "release-claim":
                sid = _session_arg(args)
                ok = release_claim(conn, session_id=sid, message_id=args.message_id)
                _emit({"released": ok}, args.as_json, f"released={ok}")
                return 0 if ok else 1

            if args.cmd == "thread":
                try:
                    viewer: str | None = _session_arg(args)
                except ValueError:
                    viewer = None
                msgs, senders = get_thread(conn, args.thread_id, viewer=viewer)
                text = format_coalesced_digest(msgs, senders) if msgs else "(thread not found)"
                _emit({"thread_id": args.thread_id, "messages": msgs}, args.as_json, text)
                return 0

            if args.cmd == "lease":
                if args.lease_cmd == "list":
                    rows = list_leases(conn, project=args.project, kind=args.kind)
                    lines = [
                        f"[{r['project']}] {r['id']} {r['kind']}:{r['pattern']} "
                        f"holder={r['holder_session_id']} ttl={r['ttl_remaining']}s"
                        for r in rows
                    ]
                    _emit(rows, args.as_json, "\n".join(lines) if lines else "(no active leases)")
                    return 0

                sid = _session_arg(args)
                proj = args.project or detect_project()
                if args.lease_cmd == "acquire":
                    granted = acquire_leases(
                        conn,
                        session_id=sid,
                        project=proj,
                        globs=args.globs,
                        tasks=args.tasks,
                        resources=args.resources,
                        ttl=args.ttl,
                        leader_epoch=args.epoch,
                    )
                    lines = [f"leased {g['id']} {g['kind']}:{g['pattern']}" for g in granted]
                    _emit({"granted": granted}, args.as_json, "\n".join(lines))
                    return 0
                if args.lease_cmd == "check":
                    conflicts = check_leases(
                        conn,
                        session_id=sid,
                        project=proj,
                        globs=args.globs,
                        tasks=args.tasks,
                        resources=args.resources,
                    )
                    _emit(
                        {"ok": not conflicts, "conflicts": conflicts},
                        args.as_json,
                        "ok (no conflicts)"
                        if not conflicts
                        else "\n".join(
                            f"CONFLICT {c['kind']}:{c['requested']} vs {c['existing_pattern']} ({c['holder_session_id']})"
                            for c in conflicts
                        ),
                    )
                    return 0 if not conflicts else 4
                if args.lease_cmd == "renew":
                    n = renew_leases(
                        conn,
                        session_id=sid,
                        lease_ids=args.lease_ids or None,
                        project=args.project,
                        ttl=args.ttl,
                    )
                    _emit({"renewed": n}, args.as_json, f"renewed {n} lease(s)")
                    return 0
                if args.lease_cmd == "release":
                    n = release_leases(
                        conn,
                        session_id=sid,
                        lease_ids=args.lease_ids or None,
                        project=args.project,
                        force=args.force,
                    )
                    _emit({"released": n}, args.as_json, f"released {n} lease(s)")
                    return 0

            if args.cmd == "leader":
                proj = args.project or detect_project()
                if args.leader_cmd == "status":
                    st = get_leader_status(conn, proj)
                    text = (
                        f"{proj}: (no master)"
                        if st is None
                        else f"{proj}: {st['holder_session_id']} epoch={st['epoch']} "
                        f"alive={st['alive']} ({st['liveness_reason']}) ttl={st['ttl_remaining']}s"
                    )
                    _emit(st or {"project": proj, "holder_session_id": None}, args.as_json, text)
                    return 0
                if args.leader_cmd == "claim":
                    sid = _session_arg(args)
                    res = claim_leader(conn, session_id=sid, project=proj, ttl=args.ttl, root=root)
                    text = (
                        f"master {proj}: {res['holder_session_id']} epoch={res['epoch']} "
                        f"takeover={res['takeover']} adopted={len(res['adopted_messages'])}"
                    )
                    _emit(res, args.as_json, text)
                    return 0
                if args.leader_cmd == "checkpoint":
                    sid = _session_arg(args)
                    res = checkpoint_leader(
                        conn,
                        session_id=sid,
                        project=proj,
                        ledger_path=args.ledger_path,
                        summary=args.summary,
                        epoch=args.epoch,
                    )
                    _emit(res, args.as_json, f"checkpoint saved epoch={res['epoch']} path={res.get('checkpoint_path')}")
                    return 0
                if args.leader_cmd == "release":
                    sid = _session_arg(args)
                    ok = release_leader(conn, session_id=sid, project=proj)
                    _emit({"released": ok}, args.as_json, f"released={ok}")
                    return 0
                if args.leader_cmd == "transfer":
                    res = claim_leader(
                        conn,
                        session_id=args.to,
                        project=proj,
                        ttl=args.ttl,
                        force=True,
                        root=root,
                    )
                    _emit(
                        res,
                        args.as_json,
                        f"transferred {proj} -> {res['holder_session_id']} epoch={res['epoch']}",
                    )
                    return 0

            if args.cmd == "escalations":
                rows = list_escalations(conn, project=args.project)
                lines = [
                    f"[{r['project']}] {r['id']} ({r['kind']}/{r['state']}) "
                    f"{r['from_session']} -> {r['resolved_to'] or r['to_target']}: {r['subject']}"
                    for r in rows
                ]
                _emit(rows, args.as_json, "\n".join(lines) if lines else "(no open escalations)")
                return 0

            if args.cmd == "status":
                st = build_status(conn, project=args.project, include_offline=args.include_offline)
                _emit(st, args.as_json, format_status_text(st))
                return 0

            if args.cmd == "attest":
                if args.attest_cmd == "mint":
                    sid = _session_arg(args)
                    if args.op == "send":
                        if not args.kind:
                            raise ValueError("attest mint --op send requires --kind")
                        mbody = _read_body(args.body, args.body_file)
                        digest = trust.attest_op_digest_send(sid, args.to, args.kind, mbody)
                    else:
                        if not args.decision:
                            raise ValueError("attest mint --op trust requires --decision")
                        digest = trust.attest_op_digest_trust(args.to, sid, args.decision)
                    token = trust.attest_mint(
                        conn, session_id=sid, op_digest=digest, minter_pid=os.getppid()
                    )
                    print(token)
                    return 0

            if args.cmd == "trust":
                if args.trust_cmd == "project":
                    sid = _session_arg(args, allow_human_fallback=True)
                    res = trust.trust_project_set(
                        conn, actor_session=sid, project=args.project, revoke=args.revoke,
                    )
                    verb = "revoked" if args.revoke else "granted"
                    _emit(res, args.as_json, f"project trust {verb} for {res['project']}")
                    return 0
                sid = _session_arg(args)
                if args.trust_cmd == "list":
                    if not sid.startswith("human:") and not trust.verify_caller(conn, sid):
                        raise FirewallError(
                            "CALLER_UNVERIFIED",
                            f"This process is not running inside session {sid}'s registered owner process",
                        )
                    rows = trust.trust_list(conn, recipient=sid)
                    proj_trust = trust.list_project_trust(conn)
                    lines = [f"{r['sender_session']} {r['decision']}" for r in rows]
                    lines += [
                        f"project {r['project']} trusted granted_by={r['granted_by']} granted_at={r['granted_at']}"
                        for r in proj_trust
                    ]
                    _emit(
                        {"grants": rows, "project_trust": proj_trust}, args.as_json,
                        "\n".join(lines) if lines else "(no grants)",
                    )
                    return 0
                decision = {"add": "trust", "deny": "deny", "revoke": None}[args.trust_cmd]
                res = trust.trust_set(
                    conn, recipient=sid, sender=args.from_session, decision=decision,
                    caller_verified=trust.verify_caller(conn, sid),
                    attest_token=_read_attest_token(args),
                    confirm_message_id=getattr(args, "confirm_message_id", None),
                )
                if args.trust_cmd == "deny" and getattr(args, "block", False):
                    filters.block_add(
                        conn, actor_session=sid, recipient_session=sid,
                        pattern=args.from_session,
                    )
                _emit(res, args.as_json, f"{args.trust_cmd} {args.from_session}: ok")
                return 0

            if args.cmd == "block":
                actor = _session_arg(args, allow_human_fallback=True)
                target = args.for_recipient or actor
                if args.block_cmd == "add":
                    res = filters.block_add(
                        conn, actor_session=actor, recipient_session=target,
                        pattern=args.pattern, reason=args.reason,
                    )
                    _emit(res, args.as_json, f"blocked {res['pattern']} from {target}")
                elif args.block_cmd == "remove":
                    res = filters.block_remove(
                        conn, actor_session=actor, recipient_session=target, pattern=args.pattern,
                    )
                    _emit(res, args.as_json, f"unblocked {res['pattern']} from {target}")
                else:
                    rows = filters.block_list(conn, actor_session=actor, recipient_session=target)
                    lines = [
                        f"{r['pattern']}" + (f" ({r['reason']})" if r.get("reason") else "") for r in rows
                    ]
                    _emit(rows, args.as_json, "\n".join(lines) if lines else "(blocklist empty)")
                return 0

            if args.cmd == "allowlist":
                actor = _session_arg(args, allow_human_fallback=True)
                target = args.for_recipient or actor
                if args.allowlist_cmd == "set":
                    res = filters.allowlist_set(
                        conn, actor_session=actor, recipient_session=target,
                        patterns=args.patterns, mode=args.mode,
                    )
                    _emit(res, args.as_json, f"allowlist ({res['mode']}) for {target}: {', '.join(res['patterns'])}")
                elif args.allowlist_cmd == "add":
                    res = filters.allowlist_add(
                        conn, actor_session=actor, recipient_session=target,
                        pattern=args.pattern, mode=args.mode,
                    )
                    _emit(res, args.as_json, f"allowlisted {res['pattern']} for {target} ({res['mode']})")
                elif args.allowlist_cmd == "remove":
                    res = filters.allowlist_remove(
                        conn, actor_session=actor, recipient_session=target, pattern=args.pattern,
                    )
                    _emit(res, args.as_json, f"removed {res['pattern']} from allowlist of {target}")
                elif args.allowlist_cmd == "off":
                    res = filters.allowlist_off(
                        conn, actor_session=actor, recipient_session=target,
                    )
                    _emit(res, args.as_json, f"allowlist off for {target}")
                else:
                    res = filters.allowlist_list(conn, actor_session=actor, recipient_session=target)
                    lines = [f"mode={res['mode']}"]
                    lines += [f"allow {r['pattern']}" for r in res["allow"]]
                    lines += [
                        f"block {r['pattern']}" + (f" ({r['reason']})" if r.get("reason") else "")
                        for r in res["block"]
                    ]
                    _emit(res, args.as_json, "\n".join(lines))
                return 0

            if args.cmd == "model":
                actor = _session_arg(args, allow_human_fallback=True)
                if args.model_cmd == "set":
                    res = request_model_switch(
                        conn, from_session=actor, model=args.model, project=args.project,
                        to=args.to, epoch=args.epoch,
                        caller_verified=True if actor.startswith("human:") else trust.verify_caller(conn, actor),
                        root=root,
                    )
                    lines = [f"model={res['model']} project={res['project']}"]
                    for t in res["targets"]:
                        code = f" code={t['code']}" if t.get("code") else ""
                        alias = f" @{t['alias']}" if t.get("alias") else ""
                        gen = f" gen={t['generation']}" if t.get("generation") is not None else ""
                        lines.append(f"{t['session']}{alias} status={t['status']}{gen}{code}")
                    _emit(res, args.as_json, "\n".join(lines))
                    accepted = [t for t in res["targets"] if t["status"] in ("queued", "pending_resume")]
                    return 0 if accepted else 2
                if actor.startswith("human:"):
                    raise FirewallError("MODEL_SWITCH_FORBIDDEN", "model confirmations are self-only and PID-attested; human:* cannot confirm")
                verified = trust.verify_caller(conn, actor)
                if args.model_cmd == "applied":
                    res = confirm_model_applied(conn, session_id=actor, generation=args.generation, model=args.model, caller_verified=verified)
                elif args.model_cmd == "failed":
                    res = confirm_model_failed(conn, session_id=actor, generation=args.generation, reason=args.reason, caller_verified=verified)
                else:
                    res = confirm_model_cleared(conn, session_id=actor, generation=args.generation, caller_verified=verified)
                _emit(res, args.as_json, f"model {args.model_cmd} {res.get('session_id')} gen={res.get('generation')} status={res.get('status')}")
                return 0

            if args.cmd == "usage":
                if args.usage_cmd == "report":
                    reporter = _session_arg(args)
                    rec = record_usage(
                        conn,
                        reporter_session=reporter,
                        parent_session_id=args.parent,
                        spawn_id=args.spawn_id,
                        session_id=args.child_session_id,
                        agent=args.agent,
                        model=args.model,
                        input_tokens=args.input_tokens,
                        output_tokens=args.output_tokens,
                        cache_read=args.cache_read,
                        cache_write=args.cache_write,
                        cost_usd=args.cost_usd,
                        turns=args.turns,
                        context_tokens=args.context_tokens,
                        source=args.source,
                    )
                    _emit(rec, args.as_json,
                          f"usage recorded spawn={rec.get('spawn_id')} source={rec.get('source')} "
                          f"id={rec.get('id')} replay={bool(rec.get('idempotent_replay'))}")
                    return 0
                # summary: global --session (when set) is the child-session filter
                res = usage_summary(
                    conn,
                    session_id=args.session,
                    parent_session_id=args.parent,
                    project=args.project,
                )
                text = (
                    f"usage reports={res['reports']} events={res['events']} fresh_output={res['fresh_output']} "
                    f"cost_usd={res['cost_usd']} turns={res['turns']} unknown_spawns={len(res['unknown_spawns'])}"
                )
                for u in res["unknown_spawns"]:
                    text += f"\nunknown_spawn session={u['session_id']} parent={u['parent_session_id']} project={u['project']}"
                _emit(res, args.as_json, text)
                return 0

            if args.cmd == "gc":
                if args.reap_hung or args.prune_targets:
                    actor = _session_arg(args, allow_human_fallback=True)
                    trust._require_human_only(actor)
                    out: dict[str, Any] = {}
                    if args.reap_hung:
                        out["reap_hung"] = _housekeeping.reap_hung(conn, project=args.project, dry_run=args.dry_run, root=root)
                    if args.prune_targets:
                        if not args.project:
                            print("agent-bus [USAGE]: gc --prune-targets requires --project <slug>", file=sys.stderr)
                            return 2
                        out["prune_targets"] = _housekeeping.prune_targets(
                            conn, args.project, stale_hours=args.older_than_hours, dry_run=args.dry_run,
                        )
                    _emit(out, args.as_json, json.dumps(out))
                    return 0
                with immediate_tx(conn):
                    reaped = reap_stale(conn)
                _emit(reaped, args.as_json, json.dumps(reaped))
                return 0

        finally:
            conn.close()

    except FirewallError as exc:
        if args.as_json:
            print(json.dumps({"error": exc.code, "message": str(exc)}), file=sys.stderr)
        else:
            print(f"agent-bus [{exc.code}]: {exc}", file=sys.stderr)
        return 2
    except LeaseConflictError as exc:
        if args.as_json:
            print(json.dumps({"error": "LEASE_CONFLICT", "conflicts": exc.conflicts}), file=sys.stderr)
        else:
            print(f"agent-bus [LEASE_CONFLICT]: {exc}", file=sys.stderr)
        return 4
    except LeaderConflictError as exc:
        if args.as_json:
            print(json.dumps({"error": "LEADER_CONFLICT", "current": exc.current}), file=sys.stderr)
        else:
            print(f"agent-bus [LEADER_CONFLICT]: {exc}", file=sys.stderr)
        return 5
    except StaleEpochError as exc:
        if args.as_json:
            print(
                json.dumps(
                    {
                        "error": "STALE_EPOCH",
                        "project": exc.project,
                        "expected_epoch": exc.expected_epoch,
                        "actual_epoch": exc.actual_epoch,
                        "current_holder": exc.current_holder,
                    }
                ),
                file=sys.stderr,
            )
        else:
            print(f"agent-bus [STALE_EPOCH]: {exc}", file=sys.stderr)
        return 6
    except WorktreeError as exc:
        if args.as_json:
            print(json.dumps({"error": exc.code, "message": str(exc)}), file=sys.stderr)
        else:
            print(f"agent-bus [{exc.code}]: {exc}", file=sys.stderr)
        return 7
    except (ValueError, PermissionError, OSError) as exc:
        if args.as_json:
            print(json.dumps({"error": "ERROR", "message": str(exc)}), file=sys.stderr)
        else:
            print(f"agent-bus [ERROR]: {exc}", file=sys.stderr)
        return 1

    return 0
