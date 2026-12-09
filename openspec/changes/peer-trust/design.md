# Design: peer-trust (v2.1)

## Threat model
In scope: a prompt-injected or confused local agent using the agent-bus CLI to (a) impersonate another session as sender, (b) forge or hijack trust on another session's behalf, (c) forge a trusted frame or smuggle instructions inside a body.
Layers, both required for `trusted`:
- **PID attestation** — "is the caller inside the registered session's owner process tree".
- **Passcode** — "does the caller know the secret the real sender chose for this recipient". Covers what PID cannot: sessions sharing an owner process (agy siblings under one language_server, child subagents).
Out of scope (documented): same-UID native code writing `bus.db` directly; reading/draining another session's inbox; secrets leaking from an agent's own context, shell history or harness transcript (passcodes are passed by env per command and live in the agent's context); a sibling that shares A's PID *and* wins first use of A→X (TOFU race; mitigated by the real A's next send failing loudly with `PASSCODE_MISMATCH`).

## 0. PID attestation (`trust.verify_caller`)
- True iff the session row exists, is not tombstoned, its `(pid, pid_start)` is alive, and that pid is the calling process or one of its ancestors. `AGENT_BUS_OWNER_PID` is ignored, so it cannot be spoofed.
- Computed by the CLI per command and passed down as `caller_verified`; stored as `messages.sender_verified` (1/0, NULL for legacy writers and library callers that do not attest).
- `register_session` refuses `SESSION_IN_USE` when re-registering a session whose current owner pid is alive, different, and not this process or an ancestor (otherwise re-register would repoint attestation).
- No `human:*` heuristic; no `owner` trust state.

## 1. Passcodes (v6)

    passcodes(owner_session, target, salt BLOB, hash BLOB, generation, created_at, updated_at,
              PRIMARY KEY(owner_session, target))   -- target = recipient session id, or '@trust'

- `hmac(sha256, salt=16 random bytes, passcode)`, compared with `hmac.compare_digest`. Min 16 chars (`PASSCODE_TOO_SHORT`). Fast enough to run inside the write tx; a slow KDF adds nothing for random ≥16-char secrets.
- Input only via env `AGENT_BUS_PASSCODE`. Never in argv, output, audit rows or messages.

## 2. Send rules (direct recipient after `@alias` resolution; `send` and direct `reply`)

| Row (A, X) | passcode | Result |
|---|---|---|
| none | set | insert (first use), `passcode_ok=1` |
| none | unset | `passcode_ok=NULL` (unverified, today's behaviour) |
| exists | correct | `passcode_ok=1` |
| exists | unset/wrong | `PASSCODE_MISMATCH`, nothing stored, `passcode.mismatch` audit row (no secret) |

Queue, board, broadcast, fanout and handoff messages are always `passcode_ok=NULL`. Board replies stay on the board, so they are unverified too.

## 3. Reset (no rotate in v1)
`passcode reset --to <X|@trust>` (needs `caller_verified`): sets a new passcode, `generation += 1`.
- For a recipient X: X's grant for A no longer matches → `first-contact` with `reset=true` and a warning line. The real A's next send fails `PASSCODE_MISMATCH`, so a hijack shows.
- For `@trust`: revokes all of the owner's live grants (whoever knew the old `@trust` passcode may have forged them).
`passcode list` (needs `caller_verified`) shows targets and generations only.

## 4. Grants

    peer_trust(id, recipient_session, sender_session, decision trust|deny, passcode_generation NULL,
               created_at, revoked_at)  -- unique live row per (recipient, sender)

`trust add|deny|revoke --from A` require `caller_verified` (`CALLER_UNVERIFIED`) **and** the recipient's own `@trust` passcode in `AGENT_BUS_PASSCODE` (`PASSCODE_REQUIRED`; first use sets it; mismatch → `PASSCODE_MISMATCH`). The grant binds to A's current passcode generation (NULL if A has none yet; deny works regardless). `trust list` shows live grants.
`@trust` stays even though `verify_caller` exists: a sibling sharing X's PID passes attestation but does not know X's `@trust` passcode.

## 5. Delivery trust state (`trust.trust_state`, from the recipient = `resolved_to`)
1. `unverified` — `sender_verified != 1`, `passcode_ok != 1`, no recipient, or sender unknown/tombstoned.
2. `declined` — live deny grant.
3. `trusted` — live trust grant with `passcode_generation == current generation`.
4. `first-contact` — otherwise; `reset=true` iff a live trust grant has an older generation.
Every reader annotates messages with a `trust` object (`state, sender_verified, passcode_ok, grant, generation, reset`): inbox, wait (inbox + queue), claim, thread, board. JSON output carries it; text output uses it for framing.

## 6. Framing (`firewall.format_untrusted_message`)
- Every body line is emitted as `> line` (after normalising `\r\n`/`\r`). No body line can open/close a frame or fake a digest header. Subjects are already single-line.
- Untrusted header unchanged for `unverified`; ` trust=<state>` appended otherwise. `first-contact` adds a `FIRST-CONTACT:` instruction line (and a `WARNING` line when `reset`).
- Trusted: `[agent-bus trusted-message … nonce=<16 hex> grant=<id>]` … `[/agent-bus nonce=<same>]`, fresh nonce per render.
- Coalesced digest note: bodies are untrusted unless framed as trusted-message with a matching closing nonce.
- Adapters consume CLI text/digests, so they need no change.

## 7. Headless (`agent-bus headless --accept-from <sid>[,…]`)
- With the flag: run only messages with `sender_verified=1`, `passcode_ok=1` and a listed sender; else reply `blocker` `UNTRUSTED_SENDER`, never invoke claude. The first verified generation per sender is pinned; a later generation replies `PASSCODE_RESET_REJECTED` (restart the worker to accept a reset). Queue tasks are unverified, so they are blocked under the flag.
- Without the flag: legacy behaviour (runs anything), with the existing `bypassPermissions` warning, which now recommends `--accept-from`.
- Board posts are still never run.

## 8. Schema and versions
- v6 migration: guarded `ALTER`s for `messages.sender_verified`, `messages.passcode_ok` (NULL default); new tables via `CREATE … IF NOT EXISTS`.
- `open_db` raises `BUS_SCHEMA_NEWER` when the DB is newer than the build.
- Legacy writers leave both columns NULL → unverified (never trusted, no false alarm) and bypass the reject rule; accepted.
- Deploy: upgrade the installed CLI before the live DB migrates; all harnesses must run ≥ v6 code for trust to work.

## 9. Harness flow (SKILL.md)
Sender: pick a random passcode per recipient (`python3 -c 'import secrets;print(secrets.token_urlsafe(18))'`), keep it in working memory, send with `AGENT_BUS_PASSCODE=… agent-bus send …`. Lost it → `passcode reset --to X` (recipient re-prompts).
Recipient on `first-contact`: native MCQ — Trust this peer → `AGENT_BUS_PASSCODE=<own @trust> agent-bus trust add --from A`; Trust once → act, no grant; Decline → `trust deny`. Show the reset warning prominently.

## 10. Code-review hardening (applied)
- Every header line (thread, targets, artifacts, reply_to, mentions, subject…) is escaped with `firewall.one_line` (non-printables → `\x{..}`), so a sender-controlled value cannot start a new line or forge a frame. Body quoting uses `str.splitlines()` (also splits `\v \f \x1c-\x1e \x85 \u2028 \u2029`).
- `passcode_ok` is cleared whenever a message's recipient changes (handoff, queue claim, leader adoption, alias reclaim): the proof only covers the original (sender, recipient). `trusted` also requires a non-NULL current generation.
- An unattested caller (`caller_verified` not True) never registers a first-use passcode, so it cannot squat (A, X).
- Replies auto-routed to the master skip the passcode check (the env passcode belongs to the original requester) and are unverified.
- `thread` frames only the viewer's own mail as trusted/first-contact; everyone else's is shown `unverified`.
- `SESSION_IN_USE` fires whenever the live owner is not the caller's tree, even if the claimed pid is identical.
- The idempotency hash includes `from_session`; headless never passes `AGENT_BUS_PASSCODE` to its `claude -p` child; `BUS_SCHEMA_NEWER` is a `FirewallError` (clean CLI exit 2).
- Fanout slices are always unverified, so a headless `--accept-from` worker never runs them.
