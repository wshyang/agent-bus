"""Pi-only fleet model switch: pi-only rule, leader fencing, confirms, migration, CLI, adapter statics."""

from __future__ import annotations

import contextlib
import io
import json
import os
import sqlite3
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus import cli, filters, trust  # noqa: E402
from agent_bus.db import SCHEMA_VERSION, open_db  # noqa: E402
from agent_bus.firewall import FirewallError  # noqa: E402
from agent_bus.leader import StaleEpochError, claim_leader  # noqa: E402
from agent_bus.messaging import (  # noqa: E402
    confirm_model_applied,
    confirm_model_cleared,
    confirm_model_failed,
    register_session,
    request_model_switch,
)
from agent_bus.paths import spool_path  # noqa: E402

PROJ = "proj-ms"
LEADER = "pi:leader1"
WORKER = "pi:w1"
AGY = "agy:r1"
MODEL = "openai/gpt-5.4"


class _Case(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.root = self.base / "bus"
        self.conn = open_db(self.root)
        self.t0 = int(time.time())

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _register(self, sid: str, *, project: str = PROJ, **kw) -> None:
        kw.setdefault("project", project)
        kw.setdefault("cwd", str(self.root))
        kw.setdefault("pid", os.getpid())
        kw.setdefault("now", self.t0)
        kw.setdefault("root", self.root)
        register_session(self.conn, session_id=sid, **kw)

    def _seed(self) -> None:
        self._register(LEADER, alias="orch", mode="orchestrator")
        self._register(WORKER, alias="worker")
        self._register(AGY, alias="rev")
        self._register("opencode:o1")
        self._register("claude:c1")
        self._register("claude-headless:ch1")
        self._register("pi:sub1", role="subagent")

    def _row(self, sid: str) -> dict:
        return dict(self.conn.execute("SELECT * FROM sessions WHERE session_id = ?", (sid,)).fetchone())

    def _spool_records(self, sid: str) -> list[dict]:
        p = spool_path(sid, self.root)
        if not p.exists():
            return []
        return [json.loads(line) for line in p.read_text(encoding="utf-8").splitlines() if line.strip()]

    def _human(self, **kw):
        kw.setdefault("from_session", "human:tester")
        kw.setdefault("project", PROJ)
        kw.setdefault("now", self.t0 + 10)
        kw.setdefault("root", self.root)
        with mock.patch.dict(os.environ, {k: "" for k in trust.HUMAN_ONLY_ENV_KEYS}):
            return request_model_switch(self.conn, **kw)

    def _audit(self, event_type: str, actor: str | None = None) -> list[dict]:
        rows = self.conn.execute(
            "SELECT * FROM audit_events WHERE event_type = ?", (event_type,)
        ).fetchall()
        out = [dict(r) for r in rows]
        if actor:
            out = [r for r in out if r["actor_session"] == actor]
        return out

    def _desired(self, sid: str, model: str = MODEL) -> dict:
        self._human(model=model, to=sid)
        return self._row(sid)


class ExplicitRejectionTests(_Case):
    def setUp(self) -> None:
        super().setUp()
        self._seed()

    def test_non_pi_harnesses_rejected_store_nothing(self) -> None:
        for sid in (AGY, "opencode:o1", "claude:c1", "claude-headless:ch1"):
            with self.assertRaises(FirewallError) as cm:
                self._human(model=MODEL, to=sid)
            self.assertEqual(cm.exception.code, "MODEL_SWITCH_UNSUPPORTED", sid)
            row = self._row(sid)
            self.assertIsNone(row["desired_model"])
            self.assertEqual(int(row["desired_model_gen"]), 0)
            self.assertEqual([r for r in self._spool_records(sid) if r.get("post_action") == "set_model"], [])

    def test_pi_subagent_rejected(self) -> None:
        with self.assertRaises(FirewallError) as cm:
            self._human(model=MODEL, to="pi:sub1")
        self.assertEqual(cm.exception.code, "MODEL_SWITCH_UNSUPPORTED")
        self.assertIsNone(self._row("pi:sub1")["desired_model"])

    def test_alias_to_non_pi_rejected(self) -> None:
        with self.assertRaises(FirewallError) as cm:
            self._human(model=MODEL, to="@rev")
        self.assertEqual(cm.exception.code, "MODEL_SWITCH_UNSUPPORTED")
        self.assertIsNone(self._row(AGY)["desired_model"])

    def test_bare_model_invalid_before_any_write(self) -> None:
        with self.assertRaises(FirewallError) as cm:
            self._human(model="gpt-5.4", to=WORKER)
        self.assertEqual(cm.exception.code, "INVALID_MODEL")
        row = self._row(WORKER)
        self.assertIsNone(row["desired_model"])
        self.assertEqual(int(row["desired_model_gen"]), 0)
        self.assertEqual(self._spool_records(WORKER), [])

    def test_unknown_target_unreachable(self) -> None:
        with self.assertRaises(FirewallError) as cm:
            self._human(model=MODEL, to="pi:nope")
        self.assertEqual(cm.exception.code, "MODEL_SWITCH_UNREACHABLE")

    def test_explicit_pi_records_desired_spool_audit_model_unchanged(self) -> None:
        res = self._human(model="openai/gpt-5.4:high", to=WORKER)
        entry = res["targets"][0]
        self.assertEqual((entry["session"], entry["status"], entry["generation"]), (WORKER, "queued", 1))
        row = self._row(WORKER)
        self.assertEqual(row["desired_model"], "openai/gpt-5.4:high")
        self.assertIsNone(row["model"])  # sessions.model only via confirmed applied
        recs = [r for r in self._spool_records(WORKER) if r.get("post_action") == "set_model"]
        self.assertEqual(len(recs), 1)
        self.assertEqual(recs[0]["id"], f"{WORKER}:modelset:1")
        self.assertEqual(recs[0]["model"], "openai/gpt-5.4:high")
        self.assertTrue(self._audit("model.set_requested", "human:tester"))

    def test_second_request_supersedes_by_generation(self) -> None:
        self._human(model=MODEL, to=WORKER)
        self._human(model="openai/gpt-5.5", to=WORKER)
        row = self._row(WORKER)
        self.assertEqual(row["desired_model"], "openai/gpt-5.5")
        self.assertEqual(int(row["desired_model_gen"]), 2)


class FleetTests(_Case):
    def setUp(self) -> None:
        super().setUp()
        self._seed()

    def test_human_fleet_mixed_project(self) -> None:
        res = self._human(model=MODEL)
        by_sid = {t["session"]: t for t in res["targets"]}
        self.assertEqual(by_sid[WORKER]["status"], "queued")
        self.assertEqual(by_sid[LEADER]["status"], "queued")
        for sid in (AGY, "opencode:o1", "claude:c1", "claude-headless:ch1", "pi:sub1"):
            self.assertEqual(by_sid[sid]["status"], "rejected", sid)
            self.assertEqual(by_sid[sid]["code"], "MODEL_SWITCH_UNSUPPORTED", sid)
            self.assertIsNone(self._row(sid)["desired_model"])

    def test_pending_resume_stopped_and_listen_off(self) -> None:
        self._register("pi:stopped1", alias="stop1")
        self.conn.execute("UPDATE sessions SET status = 'stopped' WHERE session_id = 'pi:stopped1'")
        self._register("pi:quiet1")
        self.conn.execute("UPDATE sessions SET listen_mode = 'off' WHERE session_id = 'pi:quiet1'")
        self.conn.commit()
        res = self._human(model=MODEL)
        by_sid = {t["session"]: t for t in res["targets"]}
        self.assertEqual(by_sid["pi:stopped1"]["status"], "pending_resume")
        self.assertEqual(by_sid["pi:quiet1"]["status"], "pending_resume")
        self.assertEqual(self._row("pi:stopped1")["desired_model"], MODEL)

    def test_offline_pi_rejected(self) -> None:
        self._register("pi:off1")
        self.conn.execute("UPDATE sessions SET status = 'offline' WHERE session_id = 'pi:off1'")
        self.conn.commit()
        res = self._human(model=MODEL)
        by_sid = {t["session"]: t for t in res["targets"]}
        self.assertEqual(by_sid["pi:off1"]["status"], "rejected")
        self.assertEqual(by_sid["pi:off1"]["code"], "MODEL_SWITCH_UNREACHABLE")
        with self.assertRaises(FirewallError) as cm:
            self._human(model=MODEL, to="pi:off1")
        self.assertEqual(cm.exception.code, "MODEL_SWITCH_UNREACHABLE")

    def test_zero_pi_fleet_all_rejected(self) -> None:
        res = self._human(model=MODEL, project="proj-empty")
        self.assertEqual(res["targets"], [])


class AuthTests(_Case):
    def setUp(self) -> None:
        super().setUp()
        self._seed()

    def _agent(self, **kw):
        kw.setdefault("now", self.t0 + 10)
        kw.setdefault("root", self.root)
        return request_model_switch(self.conn, **kw)

    def test_unattested_caller_refused(self) -> None:
        with self.assertRaises(FirewallError) as cm:
            self._agent(from_session=WORKER, model=MODEL, to=WORKER, caller_verified=False)
        self.assertEqual(cm.exception.code, "MODEL_SWITCH_FORBIDDEN")
        self.assertIsNone(self._row(WORKER)["desired_model"])

    def test_attested_self_switch_without_leader(self) -> None:
        res = self._agent(from_session=WORKER, model=MODEL, to=WORKER, caller_verified=True)
        self.assertEqual(res["targets"][0]["status"], "queued")
        self.assertEqual(self._row(WORKER)["desired_model"], MODEL)

    def test_orchestrator_mode_without_lease_refused_for_others(self) -> None:
        # LEADER is registered mode='orchestrator' but holds no lease: grants nothing.
        with self.assertRaises(FirewallError) as cm:
            self._agent(from_session=LEADER, model=MODEL, caller_verified=True)
        self.assertEqual(cm.exception.code, "MODEL_SWITCH_FORBIDDEN")
        with self.assertRaises(FirewallError) as cm:
            self._agent(from_session=LEADER, model=MODEL, to=WORKER, caller_verified=True)
        self.assertEqual(cm.exception.code, "MODEL_SWITCH_FORBIDDEN")
        self.assertIsNone(self._row(WORKER)["desired_model"])

    def test_stale_and_missing_epoch_under_leader(self) -> None:
        claim = claim_leader(self.conn, session_id=LEADER, project=PROJ, ttl=3600, now=self.t0, root=self.root)
        epoch = int(claim["epoch"])
        with self.assertRaises(StaleEpochError):
            self._agent(from_session=LEADER, model=MODEL, epoch=epoch + 9, caller_verified=True)
        with self.assertRaises(StaleEpochError):
            self._agent(from_session=LEADER, model=MODEL, caller_verified=True)
        self.assertIsNone(self._row(WORKER)["desired_model"])

    def test_leader_with_correct_epoch_fleet_ok(self) -> None:
        claim = claim_leader(self.conn, session_id=LEADER, project=PROJ, ttl=3600, now=self.t0, root=self.root)
        res = self._agent(from_session=LEADER, model=MODEL, epoch=int(claim["epoch"]), caller_verified=True)
        by_sid = {t["session"]: t for t in res["targets"]}
        self.assertEqual(by_sid[WORKER]["status"], "queued")
        self.assertEqual(by_sid[AGY]["status"], "rejected")

    def test_non_leader_with_live_leader_elsewhere_stale_epoch(self) -> None:
        claim = claim_leader(self.conn, session_id=LEADER, project=PROJ, ttl=3600, now=self.t0, root=self.root)
        with self.assertRaises(StaleEpochError):
            self._agent(from_session=WORKER, model=MODEL, epoch=int(claim["epoch"]), caller_verified=True)

    def test_human_bypasses_leader_gate(self) -> None:
        claim_leader(self.conn, session_id=LEADER, project=PROJ, ttl=3600, now=self.t0, root=self.root)
        res = self._human(model=MODEL)  # no epoch, succeeds while agent holds lease
        by_sid = {t["session"]: t for t in res["targets"]}
        self.assertEqual(by_sid[WORKER]["status"], "queued")

    def test_cross_project_agent_refused(self) -> None:
        self._register("pi:other1", project="proj-other")
        with self.assertRaises(FirewallError) as cm:
            self._agent(from_session=WORKER, model=MODEL, project="proj-other", caller_verified=True)
        self.assertEqual(cm.exception.code, "CROSS_PROJECT")

    def test_blocked_sender_target_untouched_in_fleet(self) -> None:
        filters.block_add(self.conn, actor_session=WORKER, recipient_session=WORKER, pattern=LEADER)
        claim = claim_leader(self.conn, session_id=LEADER, project=PROJ, ttl=3600, now=self.t0, root=self.root)
        res = self._agent(from_session=LEADER, model=MODEL, epoch=int(claim["epoch"]), caller_verified=True)
        by_sid = {t["session"]: t for t in res["targets"]}
        self.assertEqual(by_sid[WORKER]["status"], "rejected")
        self.assertEqual(by_sid[WORKER]["code"], "FILTERED")
        self.assertIsNone(self._row(WORKER)["desired_model"])
        self.assertEqual(by_sid[LEADER]["status"], "queued")


class ConfirmTests(_Case):
    def setUp(self) -> None:
        super().setUp()
        self._seed()
        self._desired(WORKER)  # gen 1

    def test_apply_sets_model_clears_desired_audits(self) -> None:
        out = confirm_model_applied(self.conn, session_id=WORKER, generation=1, model="openai/gpt-5.4", caller_verified=True, now=self.t0 + 20)
        self.assertEqual(out["status"], "applied")
        row = self._row(WORKER)
        self.assertEqual(row["model"], "openai/gpt-5.4")
        self.assertIsNone(row["desired_model"])
        self.assertTrue(self._audit("model.applied", WORKER))

    def test_apply_without_model_uses_desired_base(self) -> None:
        self._desired(WORKER, model="openai/gpt-5.4:high")  # gen 2
        confirm_model_applied(self.conn, session_id=WORKER, generation=2, caller_verified=True, now=self.t0 + 20)
        self.assertEqual(self._row(WORKER)["model"], "openai/gpt-5.4")

    def test_stale_generation_noop(self) -> None:
        self._human(model="openai/gpt-5.5", to=WORKER)  # gen 2
        out = confirm_model_applied(self.conn, session_id=WORKER, generation=1, caller_verified=True, now=self.t0 + 20)
        self.assertEqual(out["status"], "stale")
        self.assertEqual(self._row(WORKER)["desired_model"], "openai/gpt-5.5")

    def test_future_generation_errors(self) -> None:
        with self.assertRaises(FirewallError) as cm:
            confirm_model_applied(self.conn, session_id=WORKER, generation=9, caller_verified=True, now=self.t0 + 20)
        self.assertEqual(cm.exception.code, "MODEL_SWITCH_STALE")
        self.assertEqual(self._row(WORKER)["desired_model"], MODEL)

    def test_failed_retains_desired_records_failed_gen(self) -> None:
        out = confirm_model_failed(self.conn, session_id=WORKER, generation=1, reason="MODEL_NOT_FOUND", caller_verified=True, now=self.t0 + 20)
        self.assertEqual(out["status"], "failed")
        row = self._row(WORKER)
        self.assertEqual(row["desired_model"], MODEL)
        self.assertEqual(int(row["desired_model_failed_gen"]), 1)
        audits = self._audit("model.failed", WORKER)
        self.assertTrue(audits)
        self.assertIn("MODEL_NOT_FOUND", json.dumps(audits))

    def test_cleared_clears_desired_audits_manual_override(self) -> None:
        out = confirm_model_cleared(self.conn, session_id=WORKER, generation=1, caller_verified=True, now=self.t0 + 20)
        self.assertEqual(out["status"], "cleared")
        row = self._row(WORKER)
        self.assertIsNone(row["desired_model"])
        self.assertEqual(int(row["desired_model_gen"]), 1)  # generation stays monotonic
        self.assertTrue(self._audit("model.manual_override", WORKER))

    def test_unattested_confirm_refused(self) -> None:
        for fn, kw in (
            (confirm_model_applied, {}),
            (confirm_model_failed, {"reason": "MODEL_NOT_FOUND"}),
            (confirm_model_cleared, {}),
        ):
            with self.assertRaises(FirewallError) as cm:
                fn(self.conn, session_id=WORKER, generation=1, caller_verified=False, now=self.t0 + 20, **kw)
            self.assertEqual(cm.exception.code, "CALLER_UNVERIFIED")
        self.assertEqual(self._row(WORKER)["desired_model"], MODEL)


class MigrationPreserveTests(_Case):
    def test_fresh_db_columns(self) -> None:
        cols = {r[1] for r in self.conn.execute("PRAGMA table_info(sessions)")}
        self.assertTrue({"desired_model", "desired_model_gen", "desired_model_failed_gen"} <= cols)
        self.assertEqual(SCHEMA_VERSION, 11)

    def test_pre_change_db_migrates_rows_intact(self) -> None:
        self._register(WORKER, alias="worker")
        self.conn.execute("ALTER TABLE sessions DROP COLUMN desired_model")
        self.conn.execute("ALTER TABLE sessions DROP COLUMN desired_model_gen")
        self.conn.execute("ALTER TABLE sessions DROP COLUMN desired_model_failed_gen")
        self.conn.execute("PRAGMA user_version = 9")
        self.conn.close()
        self.conn = open_db(self.root)
        cols = {r[1] for r in self.conn.execute("PRAGMA table_info(sessions)")}
        self.assertTrue({"desired_model", "desired_model_gen", "desired_model_failed_gen"} <= cols)
        row = self._row(WORKER)
        self.assertIsNone(row["desired_model"])
        self.assertEqual(int(row["desired_model_gen"]), 0)
        self.assertEqual(int(self.conn.execute("PRAGMA user_version").fetchone()[0]), SCHEMA_VERSION)

    def test_reregister_preserves_desired_state(self) -> None:
        self._seed()
        self._desired(WORKER)
        confirm_model_failed(self.conn, session_id=WORKER, generation=1, reason="NO_AUTH", caller_verified=True, now=self.t0 + 20)
        self._register(WORKER, alias="worker")  # re-register upsert
        row = self._row(WORKER)
        self.assertEqual(row["desired_model"], MODEL)
        self.assertEqual(int(row["desired_model_gen"]), 1)
        self.assertEqual(int(row["desired_model_failed_gen"]), 1)

    def test_alias_reclaim_carries_desired_state(self) -> None:
        self._register("pi:old1", alias="slot1")
        self._desired("pi:old1")
        self.conn.execute("UPDATE sessions SET status = 'stopped' WHERE session_id = 'pi:old1'")
        self.conn.commit()
        self._register("pi:new1", alias="slot1")
        row = self._row("pi:new1")
        self.assertEqual(row["desired_model"], MODEL)
        self.assertEqual(int(row["desired_model_gen"]), 1)


class CliTests(_Case):
    def setUp(self) -> None:
        super().setUp()
        self._seed()

    def _cli(self, *argv: str, env: dict[str, str] | None = None) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(os.environ, env or {}):
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = cli.main(["--bus-dir", str(self.root), *argv])
        return code, out.getvalue(), err.getvalue()

    @staticmethod
    def _human_env() -> dict[str, str]:
        return {k: "" for k in trust.HUMAN_ONLY_ENV_KEYS}

    def test_cli_explicit_agy_exit2_unsupported(self) -> None:
        code, _, err = self._cli(
            "--session", "human:tester", "model", "set", MODEL, "--to", AGY, "--project", PROJ,
            env=self._human_env(),
        )
        self.assertEqual(code, 2)
        self.assertIn("MODEL_SWITCH_UNSUPPORTED", err)
        self.assertIsNone(self._row(AGY)["desired_model"])

    def test_cli_pi_target_exit0_report(self) -> None:
        code, out, err = self._cli(
            "--session", "human:tester", "model", "set", MODEL, "--to", WORKER, "--project", PROJ,
            env=self._human_env(),
        )
        self.assertEqual(code, 0, err)
        self.assertIn(WORKER, out)
        self.assertIn("queued", out)

    def test_cli_fleet_exit0_with_rejected_entries(self) -> None:
        code, out, err = self._cli(
            "--session", "human:tester", "--json", "model", "set", MODEL, "--project", PROJ,
            env=self._human_env(),
        )
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        by_sid = {t["session"]: t for t in payload["targets"]}
        self.assertEqual(by_sid[WORKER]["status"], "queued")
        self.assertEqual(by_sid[AGY]["code"], "MODEL_SWITCH_UNSUPPORTED")

    def test_cli_zero_pi_fleet_exit2(self) -> None:
        code, out, err = self._cli(
            "--session", "human:tester", "model", "set", MODEL, "--project", "proj-empty",
            env=self._human_env(),
        )
        self.assertEqual(code, 2, err)
        self.assertIn("model=", out)  # report still printed

    def test_cli_stale_epoch_exit6(self) -> None:
        claim = claim_leader(self.conn, session_id=LEADER, project=PROJ, ttl=3600, now=self.t0, root=self.root)
        code, _, err = self._cli(
            "--session", LEADER, "model", "set", MODEL, "--epoch", str(int(claim["epoch"]) + 5),
        )
        self.assertEqual(code, 6)
        self.assertIn("STALE_EPOCH", err)

    def test_cli_confirm_by_other_session_refused(self) -> None:
        self._desired(WORKER)  # pi:w1 gen 1 pending; pi:leader1 confirms its own (gen 0) -> future-gen error
        code, _, err = self._cli("--session", LEADER, "model", "applied", "--generation", "1")
        self.assertEqual(code, 2)
        self.assertIn("MODEL_SWITCH_STALE", err)
        self.assertEqual(self._row(WORKER)["desired_model"], MODEL)

    def test_cli_human_confirm_refused(self) -> None:
        self._desired(WORKER)
        code, _, err = self._cli(
            "--session", "human:tester", "model", "applied", "--generation", "1", env=self._human_env(),
        )
        self.assertEqual(code, 2)
        self.assertIn("MODEL_SWITCH_FORBIDDEN", err)

    def test_cli_self_apply_exit0(self) -> None:
        self._desired(WORKER)
        code, out, err = self._cli("--session", WORKER, "model", "applied", "--generation", "1", "--model", "openai/gpt-5.4")
        self.assertEqual(code, 0, err)
        self.assertEqual(self._row(WORKER)["model"], "openai/gpt-5.4")
        self.assertIsNone(self._row(WORKER)["desired_model"])


class AdapterStaticTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.text = (REPO_ROOT / "adapters" / "pi" / "index.ts").read_text(encoding="utf-8")

    def test_handles_set_model_and_setmodel(self) -> None:
        self.assertIn('"set_model"', self.text)
        self.assertIn("setModel(", self.text)
        self.assertIn("modelRegistry.find", self.text)
        self.assertIn("setThinkingLevel", self.text)

    def test_latest_generation_guard_and_failed_attempt(self) -> None:
        self.assertIn("pendingModel.generation", self.text)
        self.assertIn("failedModelGen", self.text)
        self.assertIn("MODEL_NOT_FOUND", self.text)
        self.assertIn("NO_AUTH", self.text)

    def test_reconcile_on_session_start_and_bus_listen(self) -> None:
        self.assertIn("reconcileDesiredModel", self.text)
        start = self.text.index('pi.on("session_start"')
        self.assertGreater(self.text.index("reconcileDesiredModel(ctx)", start), start)
        listen = self.text.index('"bus-listen"')
        self.assertGreater(self.text.index("reconcileDesiredModel(ctx)", listen), listen)

    def test_manual_override_sends_cleared(self) -> None:
        self.assertIn('pi.on("model_select"', self.text)
        self.assertIn('"model", "cleared"', self.text)
        self.assertIn("modelSwitchInFlight", self.text)

    def test_register_prefers_live_ctx_model(self) -> None:
        self.assertIn("ctx.model.provider", self.text)


MODEL_SWITCH_DRIVER = r"""
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import path from "node:path";
const handlers = {};
const setModelCalls = [];
const notifies = [];
const plan = JSON.parse(fs.readFileSync(process.argv[6], "utf-8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pi = {
  on: (e, h) => { handlers[e] = h; },
  registerCommand: (name, def) => {},
  sendMessage: (msg, opts) => {},
  setModel: async (found) => {
    setModelCalls.push({ id: found.provider + "/" + found.id, at: Date.now() });
    await sleep(plan.setModelDelayMs ?? 3000);
    return true;
  },
  setThinkingLevel: (lvl) => {},
};
const ctx = {
  hasUI: true,
  cwd: process.argv[3],
  sessionManager: { getSessionId: () => process.argv[5] },
  isIdle: () => true,
  hasPendingMessages: () => false,
  model: { provider: "prov", id: "model-0" },
  modelRegistry: { find: (provider, id) => ({ provider, id }) },
  ui: { notify: (msg, kind) => { notifies.push({ msg: String(msg), kind }); }, select: async () => undefined, input: async () => undefined },
  compact: () => {},
};
const mod = await import(pathToFileURL(process.argv[2]).href);
mod.default(pi);
await handlers.session_start({}, ctx);
const sessionId = process.env.AGENT_BUS_SESSION_ID || "";
function safeName(s) { return s.replace(/[^A-Za-z0-9._-]/g, "_"); }
const spool = path.join(process.env.AGENT_BUS_DIR, "spools", safeName(sessionId) + ".ndjson");
const t0 = Date.now();
let sent1 = false, sent2 = false;
while (Date.now() - t0 < (plan.waitMs ?? 15000)) {
  const el = Date.now() - t0;
  if (!sent1 && el > 300) {
    sent1 = true;
    fs.appendFileSync(spool, JSON.stringify({ id: "ms-1", post_action: "set_model", model: "prov/model-a", generation: 1 }) + "\n");
  }
  if (!sent2 && el > 900) {
    sent2 = true;
    fs.appendFileSync(spool, JSON.stringify({ id: "ms-2", post_action: "set_model", model: "prov/model-b", generation: 2 }) + "\n");
  }
  if (setModelCalls.length >= 2) { await sleep(800); break; }
  await sleep(150);
}
try { await handlers.session_shutdown?.({}, ctx); } catch {}
console.log(JSON.stringify({ sessionId, setModelCalls, notifies }));
process.exit(0);
"""


class PiModelSwitchDriverTests(unittest.TestCase):
    def test_newer_generation_applies_after_inflight_settles(self) -> None:
        # Regression: gen2 queues while gen1's pi.setModel is still awaited.
        # The gen1 finally must re-drain gen2 (idle guards re-checked) or the
        # idle peer stalls until some later agent turn.
        import subprocess as _sp
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / "bus"
            conn = open_db(root)
            recip = "pi:recipient-pi"
            register_session(conn, session_id=recip, project=PROJ, cwd=str(root), alias="recipient-pi", pid=os.getpid(), root=root)
            conn.execute("UPDATE sessions SET desired_model='prov/model-a', desired_model_gen=1 WHERE session_id=?", (recip,))
            conn.close()
            shim_dir = base / "shim"; shim_dir.mkdir()
            shim = shim_dir / "agent-bus"
            shim.write_text(f"#!/bin/sh\nexec {sys.executable} {REPO_ROOT / 'bin' / 'agent-bus'} \"$@\"\n", encoding="utf-8")
            os.chmod(shim, 0o755)
            (base / "fakehome").mkdir()
            driver = base / "ms_driver.mjs"
            driver.write_text(MODEL_SWITCH_DRIVER, encoding="utf-8")
            plan_path = base / "plan.json"
            plan_path.write_text(json.dumps({"setModelDelayMs": 3000, "waitMs": 15000}), encoding="utf-8")
            env = dict(os.environ)
            env.update({"AGENT_BUS_DIR": str(root), "PATH": f"{shim_dir}:{os.environ.get('PATH', '')}", "HOME": str(base / "fakehome")})
            for k in ("AGENT_BUS_SESSION_ID", "AGENT_BUS_SUBAGENT", "AGENT_BUS_LISTEN", "AGENT_BUS_ROLE", "AGENT_BUS_MODE", "AGENT_BUS_ALIAS", "AGENT_BUS_PASSCODE", "PI_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID", "OPENCODE_SESSION_ID"):
                env.pop(k, None)
            proc = _sp.run(["node", "--experimental-strip-types", str(driver), str(REPO_ROOT / "adapters" / "pi" / "index.ts"), str(root), "ui", "recipient-pi", str(plan_path)], capture_output=True, text=True, timeout=90, env=env, cwd=str(root))
            self.assertEqual(proc.returncode, 0, proc.stderr[-2000:])
            lines = [ln for ln in proc.stdout.splitlines() if ln.strip().startswith("{")]
            self.assertTrue(lines, proc.stdout[-1000:])
            out = json.loads(lines[-1])
            calls = [c["id"] for c in out["setModelCalls"]]
            self.assertEqual(calls, ["prov/model-a", "prov/model-b"])


if __name__ == "__main__":
    unittest.main()
