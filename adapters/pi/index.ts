/**
 * agent-bus adapter for pi.
 *
 * Implements the 5-point Harness Adapter Contract (strictly local, zero network I/O):
 *  1. Captures native session ID (`ctx.sessionManager.getSessionId()`) and exports
 *     PI_SESSION_ID + AGENT_BUS_OWNER_PID to the session environment.
 *  2. Registers `pi:<sessionId>` on `session_start` and deregisters on `session_shutdown`.
 *     Non-UI sessions (`!ctx.hasUI`) and `AGENT_BUS_SUBAGENT=1` default to
 *     `--role subagent --listen off` (no spool watcher) unless `AGENT_BUS_LISTEN` /
 *     `AGENT_BUS_ROLE` are explicitly set.
 *  3. Renews heartbeat every 30s (also refreshing any held master lease).
 *  4. Watches `/tmp/agent-bus-$UID/spools/pi_<safe_id>.ndjson` when opt-in listening is enabled:
 *     - urgent  -> immediate delivery via `deliverAs: "steer"`
 *     - normal  -> 1.5s coalesced digest via `deliverAs: "followUp"`
 *     - low     -> never auto-injected
 *  5. Adds `/bus-listen`, `/bus-role`, `/bus-status`, and `/bus-compact` commands for live control.
 */

import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

interface SpoolWake {
	id?: string;
	kind?: string;
	priority?: string;
	interrupt?: boolean;
	target_type?: string;
	to_target?: string;
	subject?: string;
	post_action?: string;
}

const HEARTBEAT_MS = 30_000;
const COALESCE_MS = 1_500;
const POLL_MS = 1_000;

function busBin(): string {
	const candidate = path.join(os.homedir(), ".local", "bin", "agent-bus");
	if (fs.existsSync(candidate)) return candidate;
	return "agent-bus";
}

function busRoot(): string {
	const override = (process.env.AGENT_BUS_DIR ?? "").trim();
	if (override) return override;
	const uid = typeof process.getuid === "function" ? process.getuid() : 0;
	return `/tmp/agent-bus-${uid}`;
}

function safeSpoolPath(sessionId: string): string {
	const cleaned = sessionId.trim().replace(/[^A-Za-z0-9._-]+/g, "_");
	return path.join(busRoot(), "spools", `${cleaned}.ndjson`);
}

function runBusSync(args: string[]): string | null {
	try {
		return execFileSync(busBin(), args, {
			encoding: "utf-8",
			timeout: 5_000,
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	} catch {
		return null;
	}
}

function runBusAsync(args: string[], cb?: (out: string | null) => void): void {
	execFile(
		busBin(),
		args,
		{ encoding: "utf-8", timeout: 5_000 },
		(err, stdout) => {
			if (!cb) return;
			cb(err ? null : stdout.trim());
		},
	);
}

function runBus(args: string[], extraEnv?: Record<string, string>): Promise<string | null> {
	return new Promise((resolve) => {
		execFile(
			busBin(),
			args,
			{ encoding: "utf-8", timeout: 5_000, env: extraEnv ? { ...process.env, ...extraEnv } : process.env },
			(err, stdout) => resolve(err ? null : stdout.trim()),
		);
	});
}

function sanitizePreview(text: string, max: number): string {
	const cleaned = text
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function isPromptingState(state: unknown): boolean {
	return state === "first-contact" || state === "unverified";
}

export default function (pi: ExtensionAPI) {
	let sessionId = "";
	let listenMode: "off" | "normal" | "all" = "off";
	let autoCompact = false;
	let sessionMode: "orchestrator" | "peer" | "subagent-host" = "peer";
	let spoolFile = "";
	let offset = 0;
	let carry = "";
	let watcher: fs.FSWatcher | undefined;
	let pollTimer: ReturnType<typeof setInterval> | undefined;
	let hbTimer: ReturnType<typeof setInterval> | undefined;
	let coalesceTimer: ReturnType<typeof setTimeout> | undefined;
	let pendingUrgent = false;
	let pendingQueueWakes: SpoolWake[] = [];
	let promptPending = false;
	let promptDirty = false;
	let promptAbort: AbortController | undefined;
	const skippedIds = new Set<string>();
	const PROMPT_TIMEOUT_MS = 120_000;
	const seenIds = new Set<string>();
	let busy = false;
	let pendingCompact = false;
	let lastCtx: ExtensionContext | undefined;

	function refreshListenState(): void {
		if (!sessionId) return;
		const out = runBusSync(["--session", sessionId, "--json", "whoami"]);
		if (!out) return;
		try {
			const parsed = JSON.parse(out);
			const sess = parsed?.session;
			if (sess) {
				if (sess.listen_mode === "off" || sess.listen_mode === "normal" || sess.listen_mode === "all") {
					listenMode = sess.listen_mode;
				}
				if (sess.mode === "orchestrator" || sess.mode === "peer" || sess.mode === "subagent-host") {
					sessionMode = sess.mode;
				}
				if (typeof sess.auto_compact === "number") {
					autoCompact = sess.auto_compact === 1;
				}
			}
		} catch {
			// Ignore malformed status output.
		}
	}

	function deliverContent(content: string, count: number, urgent: boolean): void {
		pi.sendMessage(
			{ customType: "agent-bus", content, display: true, details: { count, urgent, sessionId } },
			{ triggerTurn: true, deliverAs: urgent ? "steer" : "followUp" },
		);
	}

	async function markIds(ids: string[]): Promise<void> {
		if (!ids.length) return;
		await runBus(["--session", sessionId, "--json", "inbox", "--unread-only", "--no-mark", "--mark-ids", ids.join(",")]);
	}

	async function collectPasscode(ctx: ExtensionContext): Promise<{ ok: boolean; aborted: boolean; passcode?: string }> {
		const opts = { signal: promptAbort?.signal, timeout: PROMPT_TIMEOUT_MS };
		let a: string | undefined;
		let b: string | undefined;
		try {
			a = await ctx.ui.input("Trust this peer: enter your @trust passcode (pi input cannot mask typing)", "passcode", opts);
			if (a === undefined) return { ok: false, aborted: true };
			b = await ctx.ui.input("Trust this peer: re-enter the passcode to confirm", "passcode again", opts);
			if (b === undefined) return { ok: false, aborted: true };
		} catch {
			return { ok: false, aborted: true };
		}
		if (!a || a !== b) return { ok: false, aborted: false };
		return { ok: true, aborted: false, passcode: a };
	}

	async function processFlush(hadUrgent: boolean, queueWakes: SpoolWake[]): Promise<void> {
		const unread = ["--session", sessionId, "--json", "inbox", "--unread-only"];
		const parseInbox = (raw: string | null): { count: number; digest: string; messages: any[] } => {
			let count = 0;
			let digest = "";
			let messages: any[] = [];
			if (raw) {
				try {
					const parsed = JSON.parse(raw);
					count = Number(parsed?.count ?? 0);
					if (typeof parsed?.digest === "string") digest = parsed.digest;
					if (Array.isArray(parsed?.messages)) messages = parsed.messages;
				} catch {
					// Ignore JSON parse errors.
				}
			}
			return { count, digest, messages };
		};
		const renderedOf = (m: any): string => (typeof m?.rendered === "string" ? m.rendered : "");
		const idOf = (m: any): string => String(m?.id ?? "");

		const first = parseInbox(await runBus([...unread, "--no-mark"]));
		const msgs = first.messages;
		const promptingAll = msgs.filter((m) => isPromptingState(m?.trust?.state));
		const prompting = promptingAll.filter((m) => !skippedIds.has(idOf(m)));
		const hasUI = !!lastCtx?.hasUI;
		let content = "";
		let count = 0;

		if (!hasUI) {
			// Headless: inject only non-prompting mail; prompting mail stays queued.
			const fast = msgs.filter((m) => !isPromptingState(m?.trust?.state) && renderedOf(m));
			if (fast.length) {
				content = fast.map(renderedOf).join("\n\n");
				count = fast.length;
				if (content) {
					deliverContent(content, count, hadUrgent);
					content = "";
					await markIds(fast.map(idOf).filter(Boolean));
				}
			}
		} else if (promptingAll.length === 0) {
			// No prompting mail: today's digest path, byte-identical.
			const second = parseInbox(await runBus([...unread, "--auto-ack-info"]));
			if (second.count > 0 && second.digest && second.digest !== "(inbox empty)") {
				content = second.digest;
				count = second.count;
			}
		} else {
			// Fast-path non-prompting mail first so prompts never block it.
			const fast = msgs.filter((m) => !isPromptingState(m?.trust?.state) && renderedOf(m));
			if (fast.length) {
				deliverContent(fast.map(renderedOf).join("\n\n"), fast.length, hadUrgent);
				await markIds(fast.map(idOf).filter(Boolean));
			}
			const bySender = new Map<string, any[]>();
			for (const m of prompting) {
				const sender = String(m?.from_session ?? "?");
				const arr = bySender.get(sender) ?? [];
				arr.push(m);
				bySender.set(sender, arr);
			}
			promptAbort = new AbortController();
			const acceptedBlocks: string[] = [];
			const acceptedIds: string[] = [];
			const declinedIds: string[] = [];
			for (const [sender, smsgs] of bySender) {
				const ctx = lastCtx;
				if (!ctx?.ui) break;
				const firstContact = smsgs.some((m) => m?.trust?.state === "first-contact");
				const attested = smsgs.some((m) => Number(m?.sender_verified) === 1);
				const sample: any = smsgs[0];
				const title = [
					`agent-bus: untrusted mail from ${sanitizePreview(sender, 80)} (${attested ? "attested" : "UNATTESTED"})`,
					`Subject: ${sanitizePreview(String(sample?.subject ?? ""), 100)}`,
					`Preview: ${sanitizePreview(String(sample?.body ?? ""), 160)}`,
					`${smsgs.length} message(s) from this sender. Choose how to proceed:`,
				].join("\n");
				const canTrust = firstContact && typeof ctx.ui.input === "function";
				const options = canTrust ? ["Allow once", "Decline", "Trust this peer"] : ["Allow once", "Decline"];
				let choice: string | undefined;
				try {
					choice = await ctx.ui.select(title, options, { signal: promptAbort.signal, timeout: PROMPT_TIMEOUT_MS });
				} catch {
					choice = undefined;
				}
				if (choice === undefined) {
					for (const m of smsgs) skippedIds.add(idOf(m));
					break;
				}
				if (choice === "Decline") {
					for (const m of smsgs) declinedIds.push(idOf(m));
					continue;
				}
				let label = "Allow once";
				if (choice === "Trust this peer") {
					const got = await collectPasscode(ctx);
					if (got.aborted) {
						for (const m of smsgs) skippedIds.add(idOf(m));
						break;
					}
					if (got.ok && got.passcode) {
						const out = await runBus(
							["--session", sessionId, "trust", "add", "--from", sender],
							{ AGENT_BUS_PASSCODE: got.passcode },
						);
						if (out !== null) label = "Trust this peer";
						else notify(ctx, `agent-bus: could not record trust for ${sender}; allowing once`, "warning");
					} else {
						notify(ctx, "agent-bus: passcodes did not match; allowing once", "warning");
					}
				}
				acceptedBlocks.push(`[agent-bus ui-decision: user chose ${label} for ${sender}]`);
				for (const m of smsgs) {
					acceptedIds.push(idOf(m));
					const r = renderedOf(m);
					if (r) acceptedBlocks.push(r);
				}
			}
			promptAbort = undefined;
			if (acceptedBlocks.length) {
				content = acceptedBlocks.join("\n\n");
				count = acceptedIds.length;
			}
			const toMark = [...acceptedIds, ...declinedIds].filter(Boolean);
			if (content) {
				deliverContent(content, count, hadUrgent);
				content = "";
			}
			if (toMark.length) await markIds(toMark);
		}

		if (!content && queueWakes.length > 0 && sessionMode === "subagent-host") {
			const summaryLines = queueWakes.map(
				(q) => `- [${q.priority ?? "normal"}] ${q.to_target}: ${q.subject ?? "(task)"} (id=${q.id})`,
			);
			content = [
				`[agent-bus queue-wake count=${queueWakes.length}]`,
				"New queued task(s) match your subagent-host role. Run `agent-bus claim` to claim one atomically and delegate to a fresh native subagent.",
				...summaryLines,
				"[/agent-bus]",
			].join("\n");
			count = queueWakes.length;
		}
		if (content) deliverContent(content, count, hadUrgent);
	}

	function flushDeliveries(urgent: boolean): void {
		if (coalesceTimer) {
			clearTimeout(coalesceTimer);
			coalesceTimer = undefined;
		}
		if (promptPending) {
			promptDirty = true;
			return;
		}
		const hadUrgent = urgent || pendingUrgent;
		pendingUrgent = false;
		const queueWakes = pendingQueueWakes;
		pendingQueueWakes = [];

		refreshListenState();
		if (listenMode === "off" && !hadUrgent) return;
		if (listenMode === "off" && sessionMode !== "subagent-host") return;

		promptPending = true;
		void processFlush(hadUrgent, queueWakes)
			.catch(() => {
				// Bus errors leave mail queued for the next flush.
			})
			.finally(() => {
				promptPending = false;
				if (promptDirty) {
					promptDirty = false;
					flushDeliveries(false);
				}
			});
	}

	function scheduleDelivery(rec: SpoolWake): void {
		if (rec.priority === "low") return;
		if (rec.id) {
			if (seenIds.has(rec.id)) return;
			seenIds.add(rec.id);
			if (!skippedIds.has(rec.id)) skippedIds.clear();
		}
		if (rec.target_type === "queue") {
			pendingQueueWakes.push(rec);
		}
		if (rec.interrupt || rec.priority === "urgent") {
			pendingUrgent = true;
			flushDeliveries(true);
			return;
		}
		if (!coalesceTimer) {
			coalesceTimer = setTimeout(() => flushDeliveries(false), COALESCE_MS);
		}
	}

	// Compaction requested by the bus after this session replied task.result; run only when idle.
	function requestCompact(rec: SpoolWake): void {
		if (rec.id) {
			if (seenIds.has(rec.id)) return;
			seenIds.add(rec.id);
		}
		pendingCompact = true;
		if (!busy && lastCtx) runPendingCompact(lastCtx);
	}

	function runPendingCompact(ctx: ExtensionContext): void {
		// Stay pending if another turn is queued; the next agent_settled retries.
		if (!pendingCompact || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		pendingCompact = false;
		ctx.compact({
			onError: (error) => notify(ctx, `agent-bus: compaction failed: ${error.message}`, "warning"),
		});
	}

	function drainSpool(): void {
		if (!spoolFile) return;
		let stat: fs.Stats;
		try {
			stat = fs.statSync(spoolFile);
		} catch {
			return;
		}
		if (stat.size < offset) {
			offset = 0;
			carry = "";
		}
		if (stat.size === offset) return;
		let chunk = "";
		try {
			const fd = fs.openSync(spoolFile, "r");
			try {
				const len = stat.size - offset;
				const buf = Buffer.alloc(len);
				const n = fs.readSync(fd, buf, 0, len, offset);
				chunk = buf.subarray(0, n).toString("utf-8");
				offset += n;
			} finally {
				fs.closeSync(fd);
			}
		} catch {
			return;
		}

		const data = carry + chunk;
		const lines = data.split("\n");
		carry = lines.pop() ?? "";
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const rec = JSON.parse(trimmed) as SpoolWake;
				if (rec.post_action === "compact") requestCompact(rec);
				else scheduleDelivery(rec);
			} catch {
				// Skip malformed lines.
			}
		}
	}

	function startSpoolWatching(): void {
		if (listenMode === "off" || pollTimer) return;
		try {
			watcher = fs.watch(spoolFile, () => drainSpool());
		} catch {
			// Poll timer covers late creation or missed fs events.
		}
		pollTimer = setInterval(drainSpool, POLL_MS);
	}

	function stopSpoolWatching(): void {
		if (pollTimer) {
			clearInterval(pollTimer);
			pollTimer = undefined;
		}
		try {
			watcher?.close();
		} catch {
			// Ignore close errors.
		}
		watcher = undefined;
	}

	function cleanup(): void {
		if (coalesceTimer) {
			clearTimeout(coalesceTimer);
			coalesceTimer = undefined;
		}
		if (pollTimer) {
			clearInterval(pollTimer);
			pollTimer = undefined;
		}
		if (hbTimer) {
			clearInterval(hbTimer);
			hbTimer = undefined;
		}
		try {
			watcher?.close();
		} catch {
			// Ignore close error.
		}
		watcher = undefined;
	}

	function notify(ctx: ExtensionContext, msg: string, level: "info" | "warning" = "info"): void {
		if (ctx.hasUI) ctx.ui.notify(msg, level);
	}

	pi.on("session_start", async (_event, ctx) => {
		cleanup();
		busy = false;
		pendingCompact = false;
		lastCtx = ctx;
		const nativeId = ctx.sessionManager.getSessionId?.();
		if (!nativeId) return;

		sessionId = `pi:${nativeId}`;
		process.env.PI_SESSION_ID = nativeId;
		process.env.AGENT_BUS_SESSION_ID = sessionId;
		process.env.AGENT_BUS_OWNER_PID = String(process.pid);

		const isSubagent =
			/^(1|true|yes)$/i.test(process.env.AGENT_BUS_SUBAGENT ?? "") || !ctx.hasUI;
		const explicitListen = (process.env.AGENT_BUS_LISTEN ?? "").trim().toLowerCase();
		listenMode =
			explicitListen === "off" || explicitListen === "normal" || explicitListen === "all"
				? explicitListen
				: isSubagent
					? "off"
					: "normal";
		const explicitRole = (process.env.AGENT_BUS_ROLE ?? "").trim();
		const envRole = explicitRole || (isSubagent ? "subagent" : "peer");
		const envMode = (process.env.AGENT_BUS_MODE ?? "peer").trim();
		sessionMode =
			envMode === "orchestrator" || envMode === "subagent-host" ? envMode : "peer";

		const regArgs = [
			"--session",
			sessionId,
			"register",
			"--cwd",
			ctx.cwd,
			"--role",
			envRole,
			"--mode",
			sessionMode,
			"--listen",
			listenMode,
			"--pid",
			String(process.pid),
		];
		const envAlias = (process.env.AGENT_BUS_ALIAS ?? "").trim();
		if (envAlias) regArgs.push("--alias", envAlias);
		const envModel = (process.env.AGENT_BUS_MODEL ?? "").trim();
		if (envModel) regArgs.push("--model", envModel);
		const envAutoCompact = (process.env.AGENT_BUS_AUTO_COMPACT ?? "").trim().toLowerCase();
		autoCompact = envAutoCompact === "1" || envAutoCompact === "true" || envAutoCompact === "on" || envAutoCompact === "yes";
		if (autoCompact) regArgs.push("--auto-compact");
		runBusSync(regArgs);

		spoolFile = safeSpoolPath(sessionId);
		try {
			offset = fs.statSync(spoolFile).size;
		} catch {
			offset = 0;
		}
		startSpoolWatching();
		hbTimer = setInterval(() => {
			if (sessionId) runBusAsync(["--session", sessionId, "heartbeat"]);
		}, HEARTBEAT_MS);
		// Offset starts at spool end: on resume/fork, push unread mail that arrived while away.
		flushDeliveries(false);
	});

	pi.on("agent_start", async (_event, ctx) => {
		skippedIds.clear();
		busy = true;
		lastCtx = ctx;
		if (sessionId) runBusAsync(["--session", sessionId, "heartbeat", "--status", "busy"]);
	});

	pi.on("agent_settled", async (_event, ctx) => {
		busy = false;
		lastCtx = ctx;
		if (sessionId) runBusAsync(["--session", sessionId, "heartbeat", "--status", "idle"]);
		drainSpool(); // pick up a compact record written during the final turn
		runPendingCompact(ctx);
	});

	pi.on("session_shutdown", async () => {
		try { promptAbort?.abort(); } catch { /* ignore */ }
		cleanup();
		if (sessionId) {
			runBusSync(["--session", sessionId, "deregister"]);
		}
	});

	pi.registerCommand("bus-listen", {
		description: "Toggle local agent-bus live delivery: /bus-listen [off|normal|all]",
		handler: async (args, ctx) => {
			if (!sessionId) {
				notify(ctx, "agent-bus: session not initialized", "warning");
				return;
			}
			const target = args.trim().toLowerCase() || "normal";
			if (target !== "off" && target !== "normal" && target !== "all") {
				notify(ctx, "Usage: /bus-listen [off|normal|all]", "warning");
				return;
			}
			const out = runBusSync(["--session", sessionId, "listen", target]);
			if (!out) {
				notify(ctx, "agent-bus: failed to update listen mode", "warning");
				return;
			}
			listenMode = target;
			if (target === "off") stopSpoolWatching();
			else startSpoolWatching();
			notify(ctx, `agent-bus: ${out}`);
		},
	});

	pi.registerCommand("bus-compact", {
		description: "Toggle auto-compact after task.result: /bus-compact [on|off]",
		handler: async (args, ctx) => {
			if (!sessionId) {
				notify(ctx, "agent-bus: session not initialized", "warning");
				return;
			}
			refreshListenState();
			const target = args.trim().toLowerCase() || (autoCompact ? "off" : "on");
			if (target !== "on" && target !== "off") {
				notify(ctx, "Usage: /bus-compact [on|off]", "warning");
				return;
			}
			const out = runBusSync([
				"--session",
				 sessionId,
				"listen",
				listenMode,
				target === "on" ? "--auto-compact" : "--no-auto-compact",
			]);
			if (!out) {
				notify(ctx, "agent-bus: failed to update auto-compact", "warning");
				return;
			}
			autoCompact = target === "on";
			notify(ctx, `agent-bus: ${out}`);
		},
	});

	pi.registerCommand("bus-role", {
		description: "Set agent-bus role/mode/alias: /bus-role <role> [peer|orchestrator|subagent-host] [@alias]",
		handler: async (args, ctx) => {
			if (!sessionId) {
				notify(ctx, "agent-bus: session not initialized", "warning");
				return;
			}
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts.length < 1) {
				notify(ctx, "Usage: /bus-role <role> [peer|orchestrator|subagent-host] [@alias]", "warning");
				return;
			}
			const role = parts[0];
			const cmdArgs = ["--session", sessionId, "listen", listenMode, "--role", role];
			for (const tok of parts.slice(1)) {
				if (tok === "peer" || tok === "orchestrator" || tok === "subagent-host") {
					cmdArgs.push("--mode", tok);
					sessionMode = tok;
				} else if (tok.startsWith("@")) {
					cmdArgs.push("--alias", tok.slice(1));
				}
			}
			const out = runBusSync(cmdArgs);
			notify(ctx, out ? `agent-bus: ${out}` : "agent-bus: failed to update role", out ? "info" : "warning");
		},
	});

	pi.registerCommand("bus-status", {
		description: "Show local agent-bus sessions, masters, leases, and escalations",
		handler: async (_args, ctx) => {
			const out = runBusSync(["status"]);
			notify(ctx, out || "agent-bus: unavailable");
		},
	});

	pi.registerCommand("bus-board", {
		description: "Show snapshot of shared project board (--tui available in terminal)",
		handler: async (_args, ctx) => {
			const out = runBusSync(["board", "--dump-frame", "100x28"]);
			notify(ctx, out || "agent-bus: unavailable");
		},
	});
}
