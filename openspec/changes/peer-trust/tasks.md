# Tasks: peer-trust (v2.1)

## 0. Attestation
- [x] 0.1 `trust.verify_caller` (ancestry, ignores `AGENT_BUS_OWNER_PID`); CLI passes `caller_verified`; stored as `sender_verified`.
- [x] 0.2 `register_session` `SESSION_IN_USE` guard.

## 1. Schema
- [x] 1.1 v6 migration (`passcodes`, `peer_trust`, `messages.sender_verified|passcode_ok`). Test v5→v6. — SUPERSEDED by structured-attestation-passcode-retirement (schema v12, commit 417fc0d): passcode system removed; PID+start attestation only (2026-12-13 audit).
- [x] 1.2 `open_db` `BUS_SCHEMA_NEWER`.

## 2. Passcodes
- [x] 2.1 `check_passcode_tx` + send/reply rule table (+ alias resolution, queue unverified, mismatch audit without secret). — SUPERSEDED by structured-attestation-passcode-retirement (commit 417fc0d): passcode checks removed; proof now pid/start attestation (2026-12-13 audit).
- [x] 2.2 `passcode reset|list` (caller check; `@trust` reset revokes grants). — SUPERSEDED by structured-attestation-passcode-retirement (commit 417fc0d): no passcode system remains to reset/list (2026-12-13 audit).

## 3. Trust
- [x] 3.1 `trust add|deny|revoke|list` with caller check + `@trust` passcode.
- [x] 3.2 `trust_state` ordering; annotate inbox/wait/claim/thread/board.

## 4. Framing
- [x] 4.1 `> ` quoting, trusted nonce frame, first-contact/reset lines, digest note. — SUPERSEDED in part by structured-attestation-passcode-retirement (SKILL.md attested tier, commit 417fc0d): first-contact prompt replaced by attested tier (2026-12-13 audit).

## 5. Headless
- [x] 5.1 `--accept-from` + pinned generation. — SUPERSEDED by structured-attestation-passcode-retirement (commit 417fc0d): pinned passcode generation replaced by pid/start snapshot-tuple pinning (2026-12-13 audit).

## 6. Docs
- [x] 6.1 SKILL.md trust section; GLOSSARY entries.

Tests: `tests/test_peer_trust.py`.
