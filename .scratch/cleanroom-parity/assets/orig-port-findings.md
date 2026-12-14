# Original (Python) vs TS port: divergence findings (follow-up list, out of scope for this map)

From three read-only audit passes, 2026-12-14. Inform clean-room requirements only; fixing orig/port is out of scope.

- P1 option-name abbreviation: orig accepts unambiguous prefixes (argparse); port exact only.
- P2 live pid with NULL pid_start: orig RECIPIENT_OFFLINE ("None" string bug); port delivers, skips start check.
- P3 --json float/non-ASCII text: 0.0 / \u escapes vs 0 / raw UTF-8.
- P4 unexpected errors: orig Python traceback, port JSON {"error":"ERROR"}.
- P5 dash-leading option values: orig rejects, port accepts.
- P6 int argv "+5": orig accepts, port rejects.
- P7 body emptiness/trim: Python strip() vs JS trim() character sets differ.
- P8 error text quoting, gc text spacing: cosmetic; port WAVE2.md "verbatim messages" claim is false.
- P9 gc --project "": orig detects project, port keeps "".
- P10 macOS ancestry/start time: orig libproc "sec.usec"; port `ps` (EPERM in sandbox => all caller checks refuse) and "sec.000000" => cross-runtime sessions never verify.
- P11 is_pid_alive: orig exact start match; port same-second match.
- P12 catalog schema_version 1.0: orig rejects, port accepts.
- P13 printable check: port hand-rolled, accepts private-use/unassigned/format chars Python rejects; TUI output differs.
- P14 handoff-task corrupt artifacts_json: orig refuses+rollback; port silently drops list and commits.
- P15 catalog NaN/Infinity, ints > 2^53: orig accepts/exact; port rejects/rounds.
- P16 cancel whitespace reason, reply explicit subject truncation, stall analysis on queue target without "/": minor divergences.
- P17 port/src/monitor.ts contains raw NUL bytes (lines 81, 335, 336); git/grep treat as binary.
- P18 headless SIGTERM: orig exits immediately; port sets flag only, idle worker in synchronous wait never stops.
- P19 headless keepalive failure: orig leaves claude child running + requeue (double-run risk); port kills child.
- P20 prune dry_run: orig truthy; port `=== true` (string "false" deletes).
- P21 health alert with no live leader: both mark alerted, never retry.
- P22 health classification fallbacks and U+2028 line split differ.
- P23 4096 truncation: orig by code point; port by UTF-16 unit (can split surrogates).
- P24 epoch "3.7": orig rejects; port rounds to 3 and accepts.
- P25 minor leniencies: ~user artifact paths, TUI compose error scope, tar typeflag 7, skill apply_plan catch.
Unchecked: skill_manager sources/commands/ui/manager internals (see ticket "Finish the skill-manager comparison").
- (from git-plumbing scope, 2026-12-14) port headless defaults to bypassPermissions and only warns when --accept-from is missing; port dry-run P20.
