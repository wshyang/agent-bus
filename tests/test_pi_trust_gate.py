"""Pi native trust MCQ gate: real adapter driven by node with a fake ExtensionAPI."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
PI_ADAPTER = REPO_ROOT / "adapters" / "pi" / "index.ts"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.db import open_db  # noqa: E402
from agent_bus.messaging import register_session, send_message  # noqa: E402
from agent_bus.paths import spool_path  # noqa: E402
from agent_bus.trust import trust_set  # noqa: E402

PROJ = "proj-trust-gate"
RECIP = "pi:recipient-pi"
SENDER = "claude:sender-s"
SENDER2 = "claude:sender-t2"
TRUSTED = "opencode:trusted-t"

DRIVER = r"""
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const handlers = {};
const commands = {};
const sent = [];
const prompts = [];
const inputs = [];
const notifies = [];
const plan = JSON.parse(fs.readFileSync(process.argv[6], "utf-8"));
const pi = {
  on: (e, h) => { handlers[e] = h; },
  registerCommand: (name, def) => { commands[name] = def; },
  sendMessage: (msg, opts) => { sent.push({ content: String(msg.content ?? ""), opts }); },
};
let selectIdx = 0;
let inputIdx = 0;
const ctx = {
  hasUI: process.argv[4] === "ui",
  cwd: process.argv[3],
  sessionManager: { getSessionId: () => process.argv[5] },
  isIdle: () => true,
  hasPendingMessages: () => false,
  ui: {
    notify: (msg, kind) => { notifies.push({ msg: String(msg), kind }); },
    select: async (title, options, opts) => {
      prompts.push({ title: String(title), options: [...options], at: Date.now() });
      if (prompts.length === 1 && plan.midPromptSend) {
        setTimeout(() => midPromptSend(), plan.midPromptSend.afterMs ?? 1000);
      }
      if (opts?.signal?.aborted) return undefined;
      if (plan.selectDelayMs) await sleep(plan.selectDelayMs);
      const choice = plan.select?.[selectIdx++];
      if (choice === undefined || choice === "__undefined__") return undefined;
      return choice;
    },
    input: async (title, placeholder, opts) => {
      inputs.push({ title: String(title), placeholder: String(placeholder ?? "") });
      if (opts?.signal?.aborted) return undefined;
      const v = plan.inputs?.[inputIdx++];
      return v === undefined ? undefined : v;
    },
  },
  compact: () => {},
};
function safeName(s) { return s.replace(/[^A-Za-z0-9._-]/g, "_"); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const midPromptSend = () => {
  const a = plan.midPromptSend;
  const sid = process.env.AGENT_BUS_SESSION_ID || "";
  const spool = path.join(process.env.AGENT_BUS_DIR, "spools", `${safeName(sid)}.ndjson`);
  try {
    execFileSync("agent-bus", ["--session", a.from, "send", "--to", a.to, "--kind", "query", "--subject", a.subject, "--body", a.body, "--project", a.project],
      { encoding: "utf-8", timeout: 8000, env: { ...process.env, AGENT_BUS_SESSION_ID: a.from } });
  } catch {}
  try { fs.appendFileSync(spool, JSON.stringify({ id: `wake-sent-${Date.now()}`, priority: "normal", target_type: "direct" }) + String.fromCharCode(10)); } catch {}
};
const mod = await import(pathToFileURL(process.argv[2]).href);
mod.default(pi);
await handlers.session_start({}, ctx);
const sessionId = process.env.AGENT_BUS_SESSION_ID || "";
if (plan.wakeFirst !== false) {
  const spool0 = path.join(process.env.AGENT_BUS_DIR, "spools", `${safeName(sessionId)}.ndjson`);
  fs.appendFileSync(spool0, JSON.stringify({ id: `wake0-${Date.now()}`, priority: "normal", target_type: "direct" }) + "\n");
}
const t0 = Date.now();
const waitMs = plan.waitMs ?? 12000;
let rewoken = false;
while (Date.now() - t0 < waitMs) {
  if (!rewoken && plan.reWakeAfterMs && prompts.length >= 1 && Date.now() - t0 > plan.reWakeAfterMs) {
    rewoken = true;
    const spool = path.join(process.env.AGENT_BUS_DIR, "spools", `${safeName(sessionId)}.ndjson`);
    fs.appendFileSync(spool, JSON.stringify({ id: `wake-${Date.now()}`, priority: "normal", target_type: "direct" }) + "\n");
  }
  if (sent.length >= (plan.expectSends ?? 1) && prompts.length >= (plan.expectPrompts ?? 1)) { await sleep(600); break; }
  if (plan.abortOnly && prompts.length >= 1 && Date.now() - t0 > 6000) break;
  await sleep(200);
}
try { await handlers.session_shutdown?.({}, ctx); } catch {}
console.log(JSON.stringify({ sessionId, sent, prompts, inputs, notifies }));
process.exit(0);
"""


class PiTrustGateTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.root = base / "bus"
        self.conn = open_db(self.root)
        shim_dir = base / "shim"
        shim_dir.mkdir()
        shim = shim_dir / "agent-bus"
        shim.write_text(
            f"#!/bin/sh\nexec {sys.executable} {REPO_ROOT / 'bin' / 'agent-bus'} \"$@\"\n",
            encoding="utf-8",
        )
        os.chmod(shim, 0o755)
        (base / "fakehome").mkdir()
        self.base_env = dict(os.environ)
        self.base_env.update(
            {
                "AGENT_BUS_DIR": str(self.root),
                "PATH": f"{shim_dir}:{os.environ.get('PATH', '')}",
                "HOME": str(base / "fakehome"),
            }
        )
        for key in (
            "AGENT_BUS_SESSION_ID", "AGENT_BUS_SUBAGENT", "AGENT_BUS_LISTEN",
            "AGENT_BUS_ROLE", "AGENT_BUS_MODE", "AGENT_BUS_ALIAS",
            "AGENT_BUS_PASSCODE", "PI_SESSION_ID", "CLAUDE_CODE_SESSION_ID",
            "ANTIGRAVITY_CONVERSATION_ID", "OPENCODE_SESSION_ID",
        ):
            self.base_env.pop(key, None)
        self.driver = base / "pi_gate_driver.mjs"
        self.driver.write_text(DRIVER, encoding="utf-8")
        self.plan_path = base / "plan.json"
        for sid, alias in ((SENDER, "sender-s"), (SENDER2, "sender-t2"), (TRUSTED, "trusted-t"), (RECIP, "recipient-pi")):
            register_session(
                self.conn, session_id=sid, project=PROJ, cwd=str(self.root),
                alias=alias, pid=os.getpid(), root=self.root,
            )

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def _send(self, frm: str, subject: str, body: str, *, verified: bool = True) -> str:
        res = send_message(
            self.conn, from_session=frm, to_target=RECIP, kind="query",
            subject=subject, body=body, project=PROJ,
            caller_verified=verified, root=self.root,
        )
        return str(res["id"])

    def _grant_decision(self) -> str | None:
        row = self.conn.execute(
            "SELECT decision FROM peer_trust WHERE recipient_session = ? AND sender_session = ? "
            "AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1",
            (RECIP, SENDER),
        ).fetchone()
        return str(row["decision"]) if row else None

    def _state(self, msg_id: str) -> str:
        row = self.conn.execute("SELECT state FROM messages WHERE id = ?", (msg_id,)).fetchone()
        return str(row["state"]) if row else "??"

    def _run_driver(self, plan: dict, *, ui: bool = True, extra_env: dict | None = None) -> dict:
        self.plan_path.write_text(json.dumps(plan), encoding="utf-8")
        env = dict(self.base_env)
        if extra_env:
            env.update(extra_env)
        proc = subprocess.run(
            [
                "node", "--experimental-strip-types", str(self.driver),
                str(PI_ADAPTER), str(self.root), "ui" if ui else "headless",
                "recipient-pi", str(self.plan_path),
            ],
            capture_output=True, text=True, timeout=60, env=env, cwd=str(self.root),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr[-2000:])
        lines = [ln for ln in proc.stdout.splitlines() if ln.strip().startswith("{")]
        self.assertTrue(lines, proc.stdout[-1000:])
        return json.loads(lines[-1])

    def _wake(self) -> None:
        spool_path(RECIP, self.root).parent.mkdir(parents=True, exist_ok=True)
        with spool_path(RECIP, self.root).open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"id": f"wake-{os.getpid()}", "priority": "normal", "target_type": "direct"}) + "\n")

    def _establish_trusted(self) -> str:
        msg_id = self._send(TRUSTED, "trusted-one", "trusted body")
        trust_set(
            self.conn, recipient=RECIP, sender=TRUSTED, decision="trust",
            caller_verified=True,
        )
        return msg_id

    def test_mixed_batch_allow_once_fast_paths_trusted(self) -> None:
        trusted_id = self._establish_trusted()
        sender_id = self._send(SENDER, "hello-new", "new sender body")
        self._wake()
        out = self._run_driver({"select": ["Allow once"], "expectPrompts": 1})
        sent_text = "\n".join(s["content"] for s in out["sent"])
        self.assertIn("trusted body", sent_text)
        self.assertIn("[agent-bus ui-decision: user chose Allow once for claude:sender-s]", sent_text)
        self.assertIn("new sender body", sent_text)
        self.assertEqual(len(out["prompts"]), 1)
        self.assertEqual(self._state(trusted_id), "delivered")
        self.assertEqual(self._state(sender_id), "delivered")

    def test_mixed_batch_decline_fast_paths_trusted(self) -> None:
        trusted_id = self._establish_trusted()
        sender_id = self._send(SENDER, "hello-new", "new sender body")
        self._wake()
        out = self._run_driver({"select": ["Decline"], "expectPrompts": 1})
        sent_text = "\n".join(s["content"] for s in out["sent"])
        self.assertIn("trusted body", sent_text)
        self.assertNotIn("new sender body", sent_text)
        self.assertEqual(len(out["prompts"]), 1)
        self.assertEqual(self._state(trusted_id), "delivered")
        self.assertEqual(self._state(sender_id), "delivered")
        self.assertIsNone(self._grant_decision())

    def test_decline_marks_delivered_without_injecting(self) -> None:
        sender_id = self._send(SENDER, "hello-new", "new sender body")
        self._wake()
        out = self._run_driver({"select": ["Decline"], "expectPrompts": 1})
        sent_text = "\n".join(s["content"] for s in out["sent"])
        self.assertNotIn("new sender body", sent_text)
        self.assertEqual(self._state(sender_id), "delivered")
        self.assertIsNone(self._grant_decision())

    def test_attested_two_options_and_terminal_hint(self) -> None:
        sender_id = self._send(SENDER, "hello-new", "new sender body")
        self._wake()
        out = self._run_driver({"select": ["Allow once"], "expectPrompts": 1})
        self.assertEqual(out["prompts"][0]["options"], ["Allow once", "Decline"])
        self.assertIn("agent-bus trust add --from claude:sender-s", out["prompts"][0]["title"])
        self.assertEqual(out["inputs"], [])
        self.assertIsNone(self._grant_decision())
        self.assertEqual(self._state(sender_id), "delivered")

    def test_unverified_sanitized_prompt(self) -> None:
        sender_id = self._send(
            SENDER,
            "RED" + chr(0x202E) + "EVIL",
            "body" + chr(0x200B) + "text" + chr(27) + "[31m",
            verified=False,
        )
        self._wake()
        out = self._run_driver({"select": ["Allow once"], "expectPrompts": 1})
        title = out["prompts"][0]["title"]
        self.assertEqual(out["prompts"][0]["options"], ["Allow once", "Decline"])
        self.assertIn("UNATTESTED", title)
        self.assertIn("RED", title)
        self.assertNotIn(chr(0x202E), title)
        self.assertNotIn(chr(0x200B), title)
        self.assertNotIn(chr(27), title)
        self.assertEqual(self._state(sender_id), "delivered")

    def test_prompt_coalescing_no_stacked_selects(self) -> None:
        id1 = self._send(SENDER, "first-sender", "first body")
        self._wake()
        out = self._run_driver({
            "select": ["Allow once", "Allow once"],
            "expectPrompts": 2,
            "expectSends": 2,
            "selectDelayMs": 3000,
            "waitMs": 25000,
            "midPromptSend": {
                "from": SENDER2, "to": RECIP, "subject": "second-sender",
                "body": "second body", "project": PROJ, "afterMs": 1000,
            },
        })
        self.assertEqual(len(out["prompts"]), 2)
        self.assertIn("claude:sender-s", out["prompts"][0]["title"])
        self.assertIn("claude:sender-t2", out["prompts"][1]["title"])
        self.assertGreater(out["prompts"][1]["at"] - out["prompts"][0]["at"], 2800)
        sent_text = chr(10).join(s_["content"] for s_ in out["sent"])
        self.assertIn("second body", sent_text)
        self.assertEqual(self._state(id1), "delivered")
        row = self.conn.execute(
            "SELECT state FROM messages WHERE subject = 'second-sender'"
        ).fetchone()
        self.assertEqual(row["state"], "delivered")

    def test_abort_skips_then_new_wake_reprompts(self) -> None:
        sender_id = self._send(SENDER, "hello-new", "new sender body")
        self._wake()
        out = self._run_driver({
            "select": ["__undefined__", "Allow once"],
            "expectPrompts": 2,
            "expectSends": 1,
            "selectDelayMs": 2000,
            "waitMs": 30000,
            "reWakeAfterMs": 12000,
        })
        # Prompt 1 aborted. skippedIds must keep sender-s out of the immediate
        # follow-up flush: prompt 2 happens only after the fresh wake at 12s
        # (without the set, the follow-up flush re-prompts within ~2s).
        self.assertEqual(len(out["prompts"]), 2)
        self.assertIn("claude:sender-s", out["prompts"][1]["title"])
        self.assertGreaterEqual(out["prompts"][1]["at"] - out["prompts"][0]["at"], 10000)
        sent_text = chr(10).join(s_["content"] for s_ in out["sent"])
        self.assertIn("new sender body", sent_text)
        self.assertEqual(self._state(sender_id), "delivered")

    def test_headless_leaves_prompting_queued_but_delivers_trusted(self) -> None:
        trusted_id = self._establish_trusted()
        sender_id = self._send(SENDER, "hello-new", "new sender body")
        self._wake()
        out = self._run_driver(
            {"select": [], "expectPrompts": 0, "abortOnly": True, "waitMs": 9000},
            ui=False,
            extra_env={"AGENT_BUS_LISTEN": "normal", "AGENT_BUS_ROLE": "peer", "AGENT_BUS_MODE": "peer"},
        )
        sent_text = "\n".join(s["content"] for s in out["sent"])
        self.assertIn("trusted body", sent_text)
        self.assertNotIn("new sender body", sent_text)
        self.assertEqual(out["prompts"], [])
        self.assertEqual(self._state(trusted_id), "delivered")
        self.assertEqual(self._state(sender_id), "queued")

    def test_trusted_only_no_prompt(self) -> None:
        trusted_id = self._establish_trusted()
        self._wake()
        out = self._run_driver({"select": [], "expectPrompts": 0})
        sent_text = "\n".join(s["content"] for s in out["sent"])
        self.assertIn("trusted body", sent_text)
        self.assertEqual(out["prompts"], [])
        self.assertEqual(self._state(trusted_id), "delivered")


if __name__ == "__main__":
    unittest.main()
