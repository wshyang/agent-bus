#!/usr/bin/env python3
"""Optional local web mission control & configurator for agent-bus.

Stdlib-only, loopback-only companion living OUTSIDE ``src/agent_bus/``.
Reads go through existing ``agent-bus <verb> --json`` commands wherever a
verb exists; direct SQLite ``mode=ro`` reads serve only genuine gaps
(swarm canvas join, audit timeline, per-session inspector backlog).
Every mutation runs through the existing CLI as ``human:<user>``.

Security gate: the server REFUSES TO START under any agent/harness
environment (or non-TTY stdin). Nothing is ever scrubbed from the
environment — see ``refuse_agent_env`` and the README threat-model note.

Launch (human terminal only):
    python3 tools/agent-bus-ui/server.py [--port N] [--bus-dir DIR]
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import shutil
import sqlite3
import stat
import subprocess
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

__version__ = "0.1.0"

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
STATIC_DIR = HERE / "static"

# Mirrors trust.HUMAN_ONLY_ENV_KEYS in src/agent_bus/trust.py plus the
# identity-resolution inputs from identity.py. Kept as data (never used
# to mutate the environment).
AGENT_ENV_KEYS = (
    "PI_SESSION_ID",
    "CLAUDE_CODE_SESSION_ID",
    "ANTIGRAVITY_CONVERSATION_ID",
    "OPENCODE_SESSION_ID",
    "AGENT_BUS_SESSION_ID",
    "AGENT_BUS_HARNESS",
    "AGENT_BUS_NATIVE_SESSION_ID",
)

TOKEN_HEADER = "X-AgentBus-UI-Token"
MAX_POST_BYTES = 64 * 1024
PREVIEW_CAP_BYTES = 2 * 1024 * 1024
SSE_CLIENT_CAP = 16
ARTIFACT_EXTENSIONS = {
    ".md", ".txt", ".json", ".py", ".yaml", ".yml", ".log", ".csv",
    ".png", ".jpg", ".jpeg", ".gif", ".webp",
}
LISTEN_MODES = ("off", "normal", "all")

# SQL-gap schema guard (design.md section 3): only the tables/columns the
# verb-less reads depend on. Verb-covered tables are owned by the verbs.
REQUIRED_SCHEMA = {
    "messages": {
        "id", "thread_id", "kind", "visibility", "from_session",
        "resolved_to", "subject", "body", "artifacts_json", "state",
        "created_at", "delivered_at", "acked_at",
    },
    "board_mentions": {"message_id", "session_id", "state"},
    "swarm_runs": {"id", "title", "verifier_target", "status"},
    "swarm_tasks": {
        "id", "run_id", "title", "state", "owner_session_id",
        "verifier_target", "linked_message_id", "worktree_name",
        "artifact_path", "wave_id", "merged_at",
    },
    "worktrees": {
        "id", "name", "mode", "path", "branch_name",
        "owner_session_id", "status",
    },
    "leases": {"id", "kind", "pattern", "holder_session_id", "leased_until"},
    "audit_events": {"seq", "ts", "project", "event_type", "actor_session", "summary"},
}

CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self'; "
    "connect-src 'self'; img-src 'self' data:; object-src 'none'; "
    "frame-ancestors 'none'; base-uri 'none'"
)


def resolve_bus_root(override: str | Path | None = None) -> Path:
    """Mirror src/agent_bus/paths.py:bus_root without importing the core."""
    if override is not None:
        return Path(override).expanduser()
    env_dir = os.environ.get("AGENT_BUS_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser()
    return Path(f"/tmp/agent-bus-{os.getuid()}")


def refuse_agent_env(environ=None, stdin_isatty: bool | None = None) -> None:
    """Refuse to start under an agent environment (never scrub it).

    Raises SystemExit(2) naming the offending variable. A server that
    passed this gate runs in a genuinely human-clean environment, so CLI
    children inherit it unmodified and identity resolves to human:<user>.
    """
    env = os.environ if environ is None else environ
    for key in AGENT_ENV_KEYS:
        if key in env:
            raise SystemExit(
                f"refusing to start: agent environment variable {key} is set; "
                "launch this UI from a human terminal with no harness env "
                "(scrubbing it here would bypass trust._require_human_only)"
            )
    if stdin_isatty is None:
        stdin_isatty = sys.stdin.isatty()
    if not stdin_isatty:
        raise SystemExit(
            "refusing to start: stdin is not a TTY; launch this UI manually "
            "from a human terminal (python3 tools/agent-bus-ui/server.py)"
        )


def check_fs_hardening(root: Path) -> None:
    """lstat-check bus_root / bus.db / daemon.lock; refuse on violation."""
    targets = [root, root / "bus.db"]
    lock = root / "daemon.lock"
    if lock.exists() or lock.is_symlink():
        targets.append(lock)
    for path in targets:
        try:
            st = os.lstat(path)
        except FileNotFoundError:
            raise SystemExit(f"refusing to start: required bus path missing: {path}")
        if stat.S_ISLNK(st.st_mode):
            raise SystemExit(f"refusing to start: bus path is a symlink: {path}")
        if st.st_uid != os.getuid():
            raise SystemExit(
                f"refusing to start: bus path owned by uid {st.st_uid}, "
                f"expected {os.getuid()}: {path}"
            )
        if st.st_mode & 0o022:
            raise SystemExit(
                f"refusing to start: bus path is group/world-writable: {path}"
            )


def connect_ro(root: Path) -> sqlite3.Connection:
    """The UI's sole direct-SQL factory: always read-only."""
    conn = sqlite3.connect(f"file:{root / 'bus.db'}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def check_schema(root: Path) -> int:
    """Verify gap tables/columns; return PRAGMA user_version.

    Raises SystemExit naming the first missing object (fail closed).
    """
    with connect_ro(root) as conn:
        version = int(conn.execute("PRAGMA user_version").fetchone()[0])
        for table, columns in REQUIRED_SCHEMA.items():
            rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
            if not rows:
                raise SystemExit(
                    f"refusing to start: missing required table '{table}' "
                    f"in {root / 'bus.db'} (schema v{version})"
                )
            present = {r[1] for r in rows}
            missing = sorted(columns - present)
            if missing:
                raise SystemExit(
                    f"refusing to start: missing required column "
                    f"'{table}.{missing[0]}' in {root / 'bus.db'} (schema v{version})"
                )
    return version


def agent_bus_bin() -> str:
    found = shutil.which("agent-bus")
    if found:
        return found
    return str(REPO_ROOT / "bin" / "agent-bus")


def run_cli(root: Path, argv: list[str]) -> dict:
    """Run one agent-bus CLI invocation; environment inherited unmodified."""
    full = [agent_bus_bin(), "--bus-dir", str(root), "--json", *argv]
    try:
        proc = subprocess.run(
            full,
            shell=False,
            timeout=30,
            capture_output=True,
            text=True,
            cwd=str(REPO_ROOT),
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {"exit_code": None, "argv": full[1:], "stderr": str(exc)[:500]}
    out = proc.stdout.strip()
    parsed = None
    if out:
        try:
            parsed = json.loads(out)
        except json.JSONDecodeError:
            parsed = None
    return {
        "exit_code": proc.returncode,
        "argv": full[1:],
        "stdout": parsed if parsed is not None else out[:2000],
        "stderr": proc.stderr.strip()[:2000],
    }


def rows_to_dicts(rows) -> list[dict]:
    return [dict(r) for r in rows]


class UIServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, server_address, root: Path, token: str | None = None):
        self.bus_root = Path(root)
        self.token = token or secrets.token_urlsafe(32)
        self.shutdown_event = threading.Event()
        self._sse_lock = threading.Lock()
        self._sse_count = 0
        self.user_version = check_schema(self.bus_root)
        super().__init__(server_address, UIHandler)

    def try_acquire_sse(self) -> bool:
        with self._sse_lock:
            if self._sse_count >= SSE_CLIENT_CAP:
                return False
            self._sse_count += 1
            return True

    def release_sse(self) -> None:
        with self._sse_lock:
            self._sse_count = max(0, self._sse_count - 1)


class UIHandler(BaseHTTPRequestHandler):
    server: UIServer
    protocol_version = "HTTP/1.1"

    # -- plumbing ---------------------------------------------------------
    def log_message(self, fmt, *args):  # keep test output quiet
        pass

    def _send(self, code, body: bytes, content_type: str, extra=None):
        self.send_response(code)
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, code, payload):
        self._send(code, json.dumps(payload).encode(), "application/json")

    def _check_host_origin(self) -> bool:
        port = self.server.server_address[1]
        allowed_hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        if self.headers.get("Host", "") not in allowed_hosts:
            self._json(403, {"error": "bad Host header"})
            return False
        origin = self.headers.get("Origin")
        if origin is not None and origin not in {
            f"http://127.0.0.1:{port}", f"http://localhost:{port}"
        }:
            self._json(403, {"error": "bad Origin header"})
            return False
        return True

    def _check_token(self) -> bool:
        if self.headers.get(TOKEN_HEADER, "") != self.server.token:
            self._json(403, {"error": "missing or wrong UI token"})
            return False
        return True

    def _read_json_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_POST_BYTES:
            self._json(413, {"error": "POST body over 64 KiB cap"})
            return None
        raw = self.rfile.read(length) if length else b"{}"
        try:
            return json.loads(raw.decode() or "{}")
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._json(400, {"error": "body is not valid JSON"})
            return None

    def _query(self, url) -> dict:
        return {k: v[0] for k, v in urllib.parse.parse_qs(url.query).items()}

    # -- routing ----------------------------------------------------------
    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        if not self._check_host_origin():
            return
        if url.path.startswith("/api/"):
            if not self._check_token():
                return
            self._route_get(url)
        elif url.path in ("/", "/index.html"):
            self._serve_static("index.html")
        elif url.path.startswith("/static/"):
            self._serve_static(url.path[len("/static/"):])
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        if not self._check_host_origin():
            return
        if not url.path.startswith("/api/"):
            self._json(404, {"error": "not found"})
            return
        if not self._check_token():
            return
        body = self._read_json_body()
        if body is None:
            return
        self._route_post(url, body)

    def _serve_static(self, name: str):
        candidate = (STATIC_DIR / name).resolve()
        if STATIC_DIR.resolve() not in candidate.parents and candidate != STATIC_DIR.resolve():
            self._json(404, {"error": "not found"})
            return
        if not candidate.is_file():
            self._json(404, {"error": "not found"})
            return
        types = {".html": "text/html", ".js": "text/javascript", ".css": "text/css"}
        self._send(200, candidate.read_bytes(), types.get(candidate.suffix, "application/octet-stream"))

    # -- GET endpoints ------------------------------------------------------
    def _route_get(self, url):
        path = url.path
        q = self._query(url)
        project = q.get("project") or None
        if path == "/api/meta":
            daemon = run_cli(self.server.bus_root, ["daemon", "status"])
            leaders = None
            if project:
                leaders = run_cli(self.server.bus_root, ["leader", "status", "--project", project])["stdout"]
            self._json(200, {
                "bus_root": str(self.server.bus_root),
                "user_version": self.server.user_version,
                "server_version": __version__,
                "daemon": daemon["stdout"],
                "leaders": leaders,
            })
        elif path == "/api/peers":
            argv = ["peers", "--include-offline"]
            if project:
                argv += ["--project", project]
            self._json(200, run_cli(self.server.bus_root, argv))
        elif path == "/api/attention":
            argv = ["monitor"]
            if project:
                argv += ["--project", project]
            monitor = run_cli(self.server.bus_root, argv)
            supplements = {"untrusted_projects": [], "drift": []}
            peers = run_cli(self.server.bus_root, ["peers", "--include-offline"])["stdout"]
            trust = run_cli(self.server.bus_root, ["trust", "list"])["stdout"]
            if isinstance(peers, list) and isinstance(trust, list):
                trusted = {r.get("project") for r in trust if isinstance(r, dict)}
                have = {r.get("project") for r in peers if isinstance(r, dict)}
                wanted = {project} if project else have
                supplements["untrusted_projects"] = sorted(
                    p for p in wanted if p and p not in trusted
                )
            supplements["drift"] = self._ledger_drift(project)
            self._json(200, {"monitor": monitor, "supplements": supplements})
        elif path == "/api/board":
            argv = ["board", "--limit", q.get("limit", "50")]
            if project:
                argv += ["--project", project]
            self._json(200, run_cli(self.server.bus_root, argv))
        elif path == "/api/trust":
            self._json(200, run_cli(self.server.bus_root, ["trust", "list"]))
        elif path == "/api/filters":
            session = q.get("session", "")
            if not session:
                self._json(400, {"error": "session query parameter required"})
                return
            self._json(200, {
                "block": run_cli(self.server.bus_root, ["block", "list", "--for", session]),
                "allowlist": run_cli(self.server.bus_root, ["allowlist", "list", "--for", session]),
            })
        elif path == "/api/runs":
            self._json(200, self._sql_list("swarm_runs", project, q))
        elif path == "/api/tasks":
            self._json(200, self._sql_list("swarm_tasks", project, q, run_id=q.get("run")))
        elif path == "/api/worktrees":
            self._json(200, self._sql_list("worktrees", project, q))
        elif path == "/api/leases":
            self._json(200, self._sql_list("leases", project, q))
        elif path == "/api/audit":
            self._route_audit(q)
        elif path == "/api/artifact":
            self._route_artifact(q)
        elif path == "/api/events":
            self._route_events()
        elif path.startswith("/api/sessions/") and path.endswith("/messages"):
            session_id = urllib.parse.unquote(path[len("/api/sessions/"):-len("/messages")])
            self._route_session_messages(session_id, q)
        else:
            self._json(404, {"error": "not found"})

    def _sql_list(self, table, project, q, run_id=None):
        where, params = [], []
        if project:
            where.append("project = ?")
            params.append(project)
        if run_id:
            where.append("run_id = ?")
            params.append(run_id)
        sql = f"SELECT * FROM {table}"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY rowid DESC LIMIT 500"
        try:
            with connect_ro(self.server.bus_root) as conn:
                return {"rows": rows_to_dicts(conn.execute(sql, params).fetchall())}
        except sqlite3.Error as exc:
            return {"error": str(exc)[:500]}

    def _route_audit(self, q):
        where, params = [], []
        if q.get("project"):
            where.append("project = ?")
            params.append(q["project"])
        if q.get("actor"):
            where.append("actor_session = ?")
            params.append(q["actor"])
        sql = "SELECT seq, ts, project, event_type, actor_session, summary, details_json FROM audit_events"
        if where:
            sql += " WHERE " + " AND ".join(where)
        try:
            limit = max(1, min(int(q.get("limit", "100")), 500))
        except ValueError:
            limit = 100
        sql += " ORDER BY seq DESC LIMIT ?"
        params.append(limit)
        with connect_ro(self.server.bus_root) as conn:
            self._json(200, {"rows": rows_to_dicts(conn.execute(sql, params).fetchall())})

    def _route_session_messages(self, session_id, q):
        try:
            limit = max(1, min(int(q.get("limit", "100")), 500))
        except ValueError:
            limit = 100
        state = q.get("state") or None
        with connect_ro(self.server.bus_root) as conn:
            sql = (
                "SELECT id, thread_id, kind, visibility, from_session, resolved_to,"
                " subject, body, artifacts_json, state, created_at, delivered_at, acked_at"
                " FROM messages WHERE resolved_to = ? OR from_session = ?"
            )
            params = [session_id, session_id]
            if state:
                sql += " AND state = ?"
                params.append(state)
            sql += " ORDER BY created_at DESC LIMIT ?"
            params.append(limit)
            messages = rows_to_dicts(conn.execute(sql, params).fetchall())
            backlog = rows_to_dicts(conn.execute(
                "SELECT id, kind, from_session, subject, state, created_at FROM messages"
                " WHERE resolved_to = ? AND state IN ('queued', 'delivered')"
                " ORDER BY created_at ASC LIMIT 500",
                (session_id,),
            ).fetchall())
            mentions = rows_to_dicts(conn.execute(
                "SELECT bm.message_id, bm.state, bm.delivered_at, m.subject, m.kind, m.created_at"
                " FROM board_mentions bm JOIN messages m ON m.id = bm.message_id"
                " WHERE bm.session_id = ? AND bm.state != 'acked'"
                " ORDER BY m.created_at ASC LIMIT 500",
                (session_id,),
            ).fetchall())
        self._json(200, {"session": session_id, "messages": messages,
                         "backlog": backlog, "board_mentions": backlog and mentions or mentions})

    def _ledger_drift(self, project):
        """Pending tasks named by a board LANDED announcement (heuristic)."""
        try:
            with connect_ro(self.server.bus_root) as conn:
                sql = "SELECT id, project, title, state FROM swarm_tasks WHERE state = 'pending'"
                params = []
                if project:
                    sql += " AND project = ?"
                    params.append(project)
                pending = rows_to_dicts(conn.execute(sql, params).fetchall())
        except sqlite3.Error:
            return []
        if not pending:
            return []
        argv = ["board", "--limit", "200"]
        if project:
            argv += ["--project", project]
        board = run_cli(self.server.bus_root, argv)["stdout"]
        posts = board.get("posts", []) if isinstance(board, dict) else []
        drift = []
        for task in pending:
            title = (task.get("title") or "").strip().lower()
            if not title:
                continue
            for post in posts:
                hay = f"{post.get('subject', '')} {post.get('body', '')}".lower()
                if "landed" in hay and title in hay:
                    drift.append({
                        "task_id": task["id"], "title": task["title"],
                        "post_id": post.get("id"),
                    })
                    break
        return drift

    def _route_artifact(self, q):
        raw = q.get("path", "")
        artifacts = (self.server.bus_root / "artifacts").resolve()
        candidate = (artifacts / raw).resolve() if raw else artifacts
        if not raw or (candidate != artifacts and artifacts not in candidate.parents):
            self._json(404, {"error": "artifact not found"})
            return
        try:
            fd = os.open(candidate, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        except OSError:
            self._json(404, {"error": "artifact not found"})
            return
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid():
                self._json(403, {"error": "artifact refused"})
                return
            ext = candidate.suffix.lower()
            inline = ext in ARTIFACT_EXTENSIONS and st.st_size <= PREVIEW_CAP_BYTES
            disposition = "inline" if inline else "attachment"
            with os.fdopen(fd, "rb") as fh:
                data = fh.read()
            fd = None
            import mimetypes
            ctype = mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
            self._send(200, data, ctype, {
                "Content-Disposition": f'{disposition}; filename="{candidate.name}"',
            })
        finally:
            if fd is not None:
                os.close(fd)

    def _route_events(self):
        if not self.server.try_acquire_sse():
            self._json(503, {"error": "SSE client cap reached"})
            return
        watched = [
            self.server.bus_root / "bus.db",
            self.server.bus_root / "bus.db-wal",
            self.server.bus_root / "bus.db-shm",
            self.server.bus_root / "artifacts",
        ]

        def stamps():
            out = []
            for p in watched:
                try:
                    out.append(p.stat().st_mtime_ns)
                except OSError:
                    out.append(None)
            return tuple(out)

        self.send_response(200)
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        seq = 0
        last = stamps()
        try:
            self.wfile.write(b": connected\n\n")
            self.wfile.flush()
            while not self.server.shutdown_event.is_set():
                time.sleep(0.5)
                now = stamps()
                if now != last:
                    last = now
                    seq += 1
                    payload = json.dumps({"changed": True, "seq": seq})
                    self.wfile.write(f"data: {payload}\n\n".encode())
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            self.close_connection = True
            self.server.release_sse()

    # -- POST endpoints -----------------------------------------------------
    def _route_post(self, url, body):
        root = self.server.bus_root
        path = url.path
        if path == "/api/listen":
            session, mode = body.get("session", ""), body.get("mode", "")
            if not session or mode not in LISTEN_MODES:
                self._json(400, {"error": f"mode must be one of {LISTEN_MODES} and session required"})
                return
            self._json(200, run_cli(root, ["--session", session, "listen", mode]))
        elif path == "/api/filters/block":
            session, pattern = body.get("session", ""), body.get("pattern", "")
            action = body.get("action", "add")
            if not session or not pattern or action not in ("add", "remove"):
                self._json(400, {"error": "session, pattern, action add|remove required"})
                return
            argv = ["block", action, pattern]
            if body.get("reason") and action == "add":
                argv += ["--reason", str(body["reason"])]
            argv += ["--for", session]
            self._json(200, run_cli(root, argv))
        elif path == "/api/filters/allowlist":
            session, action = body.get("session", ""), body.get("action", "")
            patterns = body.get("patterns") or []
            if not session or action not in ("set", "add", "remove", "off"):
                self._json(400, {"error": "session and action set|add|remove|off required"})
                return
            if action == "set":
                argv = ["allowlist", "set", *[str(p) for p in patterns],
                        "--mode", str(body.get("mode", "reject")), "--for", session]
            elif action == "off":
                argv = ["allowlist", "off", "--for", session]
            else:
                if not patterns:
                    self._json(400, {"error": "patterns required"})
                    return
                argv = ["allowlist", action, str(patterns[0]), "--for", session]
            self._json(200, run_cli(root, argv))
        elif path == "/api/trust/project":
            slug = body.get("project", "")
            if not slug:
                self._json(400, {"error": "project required"})
                return
            argv = ["trust", "project", str(slug)]
            if body.get("revoke"):
                argv.append("--revoke")
            self._json(200, run_cli(root, argv))
        elif path == "/api/daemon":
            action = body.get("action", "")
            if action not in ("start", "stop"):
                self._json(400, {"error": "action start|stop required"})
                return
            self._json(200, run_cli(root, ["daemon", action]))
        elif path == "/api/gc":
            argv = ["gc"]
            if body.get("dry_run", True):
                argv.append("--dry-run")
            self._json(200, run_cli(root, argv))
        else:
            self._json(404, {"error": "not found"})


def make_server(root: Path, port: int = 0, host: str = "127.0.0.1") -> UIServer:
    """Build the server (startup checks only; no TTY/env gate — main owns it)."""
    check_fs_hardening(Path(root))
    return UIServer((host, port), Path(root))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="agent-bus local web configurator (loopback only)")
    parser.add_argument("--port", type=int, default=8777)
    parser.add_argument("--bus-dir", default=None, help="override bus root (default: AGENT_BUS_DIR else /tmp/agent-bus-$UID)")
    args = parser.parse_args(argv)
    refuse_agent_env()
    root = resolve_bus_root(args.bus_dir)
    server = make_server(root, port=args.port)
    url = f"http://127.0.0.1:{server.server_address[1]}/#t={server.token}"
    print(f"agent-bus-ui listening on {url}  (token printed once; keep this terminal private)", flush=True)
    try:
        server.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown_event.set()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
