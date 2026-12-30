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
// Local structural subset of pi's extension API: only the surface this
// extension actually calls. Declared here (instead of a type-only import
// from the pi SDK) so this port has zero dependencies. Signatures mirror
// pi-coding-agent's dist/core/extensions/types.d.ts (ExtensionAPI /
// ExtensionContext / ModelSelectEvent / ToolDefinition / RegisteredCommand).
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

type NotifyLevel = "info" | "warning" | "error";

interface PiModel {
	readonly provider: string;
	readonly id: string;
}

interface PiModelRegistry {
	find(provider: string, modelId: string): PiModel | undefined;
}

interface PiUsageRecord {
	readonly input?: unknown;
	readonly output?: unknown;
	readonly cacheRead?: unknown;
	readonly cacheWrite?: unknown;
	readonly cost?: unknown;
}

interface PiSessionEntry {
	readonly message?: { readonly usage?: PiUsageRecord | undefined } | undefined;
	readonly usage?: PiUsageRecord | undefined;
}

interface PiSessionManager {
	getSessionId(): string;
	getEntries(): readonly PiSessionEntry[];
}

interface PiContextUsage {
	readonly tokens: number | null;
}

interface PiUIContext {
	notify(message: string, level?: NotifyLevel): void;
	confirm(title: string, message: string): Promise<boolean>;
}

interface ExtensionContext {
	readonly hasUI: boolean;
	readonly cwd: string;
	readonly sessionManager: PiSessionManager;
	readonly modelRegistry: PiModelRegistry;
	readonly model: PiModel | undefined;
	readonly thinkingLevel?: ThinkingLevel | undefined;
	readonly ui: PiUIContext;
	isIdle(): boolean;
	hasPendingMessages(): boolean;
	getContextUsage(): PiContextUsage | undefined;
	compact(options?: { onError?: ((error: Error) => void) | undefined }): void;
}

interface PiToolContent {
	readonly type: string;
	readonly text: string;
}

interface PiToolResult {
	readonly content: readonly PiToolContent[];
	readonly details: Readonly<Record<string, unknown>>;
}

type PiToolExecute = (
	toolCallId: string,
	params: Record<string, unknown>,
	signal: AbortSignal | undefined,
	onUpdate: ((partial: PiToolResult) => void) | undefined,
	ctx: ExtensionContext,
) => Promise<PiToolResult>;

interface PiToolDefinition {
	readonly name: string;
	readonly label: string;
	readonly description: string;
	readonly parameters: Readonly<Record<string, unknown>>;
	readonly execute: PiToolExecute;
}

interface PiCommandOptions {
	readonly description?: string | undefined;
	readonly handler: (args: string, ctx: ExtensionContext) => Promise<void>;
}

interface PiLifecycleEvent {
	readonly type: string;
}

interface PiModelSelectEvent {
	readonly type: "model_select";
	readonly model: PiModel;
	readonly source: "set" | "cycle" | "restore";
}

type PiEventHandler<E> = (event: E, ctx: ExtensionContext) => Promise<void> | void;

interface PiCustomMessage {
	readonly customType: string;
	readonly content: string;
	readonly display: boolean;
	readonly details: Readonly<Record<string, unknown>>;
}

interface PiSendMessageOptions {
	readonly triggerTurn?: boolean | undefined;
	readonly deliverAs?: "steer" | "followUp" | "nextTurn" | undefined;
}

interface ExtensionAPI {
	on(event: "session_start", handler: PiEventHandler<PiLifecycleEvent>): void;
	on(event: "agent_start", handler: PiEventHandler<PiLifecycleEvent>): void;
	on(event: "agent_settled", handler: PiEventHandler<PiLifecycleEvent>): void;
	on(event: "model_select", handler: PiEventHandler<PiModelSelectEvent>): void;
	on(event: "session_shutdown", handler: PiEventHandler<PiLifecycleEvent>): void;
	sendMessage(message: PiCustomMessage, options?: PiSendMessageOptions): void;
	getThinkingLevel(): ThinkingLevel;
	setModel(model: PiModel): Promise<boolean>;
	setThinkingLevel(level: ThinkingLevel): void;
	registerTool(tool: PiToolDefinition): void;
	registerCommand(name: string, options: PiCommandOptions): void;
}

interface SpoolWake {
	id?: string | undefined;
	kind?: string | undefined;
	priority?: string | undefined;
	interrupt?: boolean | undefined;
	target_type?: string | undefined;
	to_target?: string | undefined;
	subject?: string | undefined;
	post_action?: string | undefined;
	model?: string | undefined;
	generation?: number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrUndefined(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
	return typeof value === "number" ? value : undefined;
}

function booleanOrUndefined(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function spoolWakeFromRecord(rec: Record<string, unknown>): SpoolWake {
	return {
		id: stringOrUndefined(rec["id"]),
		kind: stringOrUndefined(rec["kind"]),
		priority: stringOrUndefined(rec["priority"]),
		interrupt: booleanOrUndefined(rec["interrupt"]),
		target_type: stringOrUndefined(rec["target_type"]),
		to_target: stringOrUndefined(rec["to_target"]),
		subject: stringOrUndefined(rec["subject"]),
		post_action: stringOrUndefined(rec["post_action"]),
		model: stringOrUndefined(rec["model"]),
		generation: numberOrUndefined(rec["generation"]),
	};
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
	const override = (process.env["AGENT_BUS_DIR"] ?? "").trim();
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
			timeout: 10_000,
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
		{ encoding: "utf-8", timeout: 10_000 },
		(err, stdout) => {
			if (!cb) return;
			cb(err ? null : stdout.trim());
		},
	);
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
	const seenIds = new Set<string>();
	let busy = false;
	let pendingCompact = false;
	let pendingModel: { model: string; generation: number } | undefined;
	let modelSwitchInFlight = false;
	let failedModelGen = 0;
	let lastCtx: ExtensionContext | undefined;

	function refreshListenState(): void {
		if (!sessionId) return;
		const out = runBusSync(["--session", sessionId, "--json", "whoami"]);
		if (!out) return;
		try {
			const parsed: unknown = JSON.parse(out);
			const sess: Record<string, unknown> | undefined = isRecord(parsed) && isRecord(parsed["session"]) ? parsed["session"] : undefined;
			if (sess) {
				const listenRaw = sess["listen_mode"];
				if (listenRaw === "off" || listenRaw === "normal" || listenRaw === "all") {
					listenMode = listenRaw;
				}
				const modeRaw = sess["mode"];
				if (modeRaw === "orchestrator" || modeRaw === "peer" || modeRaw === "subagent-host") {
					sessionMode = modeRaw;
				}
				if (typeof sess["auto_compact"] === "number") {
					autoCompact = sess["auto_compact"] === 1;
				}
			}
		} catch {
			// Ignore malformed status output.
		}
	}

	function flushDeliveries(urgent: boolean): void {
		if (coalesceTimer) {
			clearTimeout(coalesceTimer);
			coalesceTimer = undefined;
		}
		const hadUrgent = urgent || pendingUrgent;
		pendingUrgent = false;
		const queueWakes = pendingQueueWakes;
		pendingQueueWakes = [];

		refreshListenState();
		if (listenMode === "off" && !hadUrgent) return;
		if (listenMode === "off" && sessionMode !== "subagent-host") return;

		runBusAsync(
			["--session", sessionId, "--json", "inbox", "--unread-only", "--auto-ack-info"],
			(raw) => {
				let content = "";
				let count = 0;
				if (raw) {
					try {
						const parsed: unknown = JSON.parse(raw);
						if (isRecord(parsed)) {
							count = Number(parsed["count"] ?? 0);
							const digest = parsed["digest"];
							if (count > 0 && typeof digest === "string") {
								content = digest;
							}
						}
					} catch {
						// Ignore JSON parse errors.
					}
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

				if (!content) return;
				pi.sendMessage(
					{
						customType: "agent-bus",
						content,
						display: true,
						details: { count, urgent: hadUrgent, sessionId },
					},
					{
						triggerTurn: true,
						deliverAs: hadUrgent ? "steer" : "followUp",
					},
				);
			},
		);
	}

	function scheduleDelivery(rec: SpoolWake): void {
		if (rec.priority === "low") return;
		if (rec.id) {
			if (seenIds.has(rec.id)) return;
			seenIds.add(rec.id);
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

	const THINKING_LEVELS: ReadonlySet<string> = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

	function isThinkingLevel(value: string): value is ThinkingLevel {
		return THINKING_LEVELS.has(value);
	}

	// Split a trailing :thinking level only when it is a known pi thinking level.
	function splitThinking(ref: string): { base: string; thinking?: ThinkingLevel | undefined } {
		const cut = ref.lastIndexOf(":");
		const level = ref.slice(cut + 1);
		if (cut > 0 && isThinkingLevel(level)) {
			return { base: ref.slice(0, cut), thinking: level };
		}
		return { base: ref };
	}

	function currentThinking(ctx: ExtensionContext): string | undefined {
		try {
			return pi.getThinkingLevel() ?? ctx.thinkingLevel;
		} catch {
			return ctx.thinkingLevel;
		}
	}

	function confirmModelFailed(generation: number, reason: string): void {
		failedModelGen = Math.max(failedModelGen, generation);
		runBusAsync(["--session", sessionId, "model", "failed", "--generation", String(generation), "--reason", reason]);
	}

	// Bus-requested model switch: keep only the highest generation pending; apply at idle.
	function requestModelSwitch(rec: SpoolWake): void {
		if (rec.id) {
			if (seenIds.has(rec.id)) return;
			seenIds.add(rec.id);
		}
		if (!rec.model || typeof rec.generation !== "number") return;
		if (rec.generation <= failedModelGen) return;
		if (pendingModel && rec.generation < pendingModel.generation) return;
		pendingModel = { model: rec.model, generation: rec.generation };
		if (!busy && lastCtx) void applyPendingModel(lastCtx);
	}

	async function applyPendingModel(ctx: ExtensionContext): Promise<void> {
		if (modelSwitchInFlight || !pendingModel) return;
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return; // retries on agent_settled
		const { model, generation } = pendingModel;
		if (generation <= failedModelGen) {
			pendingModel = undefined;
			return;
		}
		const { base, thinking } = splitThinking(model);
		const slash = base.indexOf("/");
		const found = slash > 0 ? ctx.modelRegistry.find(base.slice(0, slash), base.slice(slash + 1)) : undefined;
		if (!found) {
			pendingModel = pendingModel?.generation === generation ? undefined : pendingModel;
			confirmModelFailed(generation, "MODEL_NOT_FOUND");
			notify(ctx, `agent-bus: model ${model} not found in pi registry (gen ${generation})`, "warning");
			return;
		}
		modelSwitchInFlight = true;
		try {
			const ok = await pi.setModel(found);
			if (!ok) {
				if (pendingModel?.generation === generation) pendingModel = undefined;
				confirmModelFailed(generation, "NO_AUTH");
				notify(ctx, `agent-bus: pi.setModel failed (no auth?) for ${model} (gen ${generation})`, "warning");
				return;
			}
			if (thinking) pi.setThinkingLevel(thinking);
			const applied = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : base;
			runBusAsync(["--session", sessionId, "model", "applied", "--generation", String(generation), "--model", applied]);
			notify(ctx, `agent-bus: applied model ${applied}${thinking ? ` thinking=${thinking}` : ""} (gen ${generation})`);
		} finally {
			modelSwitchInFlight = false;
			if (pendingModel?.generation === generation) pendingModel = undefined;
		}
	}

	// Reconcile desired-model state (whoami) after register / listen toggle: covers
	// records missed while listen=off (no spool watcher) or while stopped.
	function reconcileDesiredModel(ctx: ExtensionContext): void {
		if (!sessionId) return;
		const out = runBusSync(["--session", sessionId, "--json", "whoami"]);
		if (!out) return;
		let sess: Record<string, unknown> | undefined;
		try {
			const parsed: unknown = JSON.parse(out);
			sess = isRecord(parsed) && isRecord(parsed["session"]) ? parsed["session"] : undefined;
		} catch {
			return;
		}
		if (!sess) return;
		const failedGen = Number(sess["desired_model_failed_gen"] ?? 0);
		if (Number.isFinite(failedGen)) failedModelGen = Math.max(failedModelGen, failedGen);
		const desiredRaw = sess["desired_model"];
		const desired = typeof desiredRaw === "string" ? desiredRaw : "";
		const gen = Number(sess["desired_model_gen"] ?? 0);
		if (!desired || !Number.isFinite(gen) || gen <= failedModelGen) return;
		if (pendingModel && pendingModel.generation >= gen) return;
		const { base, thinking } = splitThinking(desired);
		const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
		const differs =
			current !== base || (thinking !== undefined && thinking !== currentThinking(ctx));
		if (!differs) return;
		pendingModel = { model: desired, generation: gen };
		if (!busy) void applyPendingModel(ctx);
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
				const rawRec: unknown = JSON.parse(trimmed);
				if (!isRecord(rawRec)) continue;
				const rec: SpoolWake = spoolWakeFromRecord(rawRec);
				if (rec.post_action === "compact") requestCompact(rec);
				else if (rec.post_action === "set_model") requestModelSwitch(rec);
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
		pendingModel = undefined;
		modelSwitchInFlight = false;
		failedModelGen = 0;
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
		process.env["PI_SESSION_ID"] = nativeId;
		process.env["AGENT_BUS_SESSION_ID"] = sessionId;
		process.env["AGENT_BUS_OWNER_PID"] = String(process.pid);

		const envParent = (process.env["AGENT_BUS_PARENT_SESSION"] ?? "").trim();
		const isSubagent =
			/^(1|true|yes|on)$/i.test(process.env["AGENT_BUS_SUBAGENT"] ?? "") ||
			Boolean(envParent) ||
			!ctx.hasUI;
		const explicitListen = (process.env["AGENT_BUS_LISTEN"] ?? "").trim().toLowerCase();
		listenMode =
			explicitListen === "off" || explicitListen === "normal" || explicitListen === "all"
				? explicitListen
				: isSubagent
					? "off"
					: "normal";
		const explicitRole = (process.env["AGENT_BUS_ROLE"] ?? "").trim();
		const envRole = explicitRole || (isSubagent ? "subagent" : "peer");
		const envMode = (process.env["AGENT_BUS_MODE"] ?? "peer").trim();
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
		if (envParent) regArgs.push("--parent", envParent);
		const envAlias = (process.env["AGENT_BUS_ALIAS"] ?? "").trim();
		if (envAlias) regArgs.push("--alias", envAlias);
		const envModel = (process.env["AGENT_BUS_MODEL"] ?? "").trim();
		const liveModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
		const regModel = liveModel || envModel;
		if (regModel) regArgs.push("--model", regModel);
		const envAutoCompact = (process.env["AGENT_BUS_AUTO_COMPACT"] ?? "").trim().toLowerCase();
		autoCompact = envAutoCompact === "1" || envAutoCompact === "true" || envAutoCompact === "on" || envAutoCompact === "yes";
		if (autoCompact) regArgs.push("--auto-compact");
		runBusSync(regArgs);
		reconcileDesiredModel(ctx);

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
		busy = true;
		lastCtx = ctx;
		if (sessionId) runBusAsync(["--session", sessionId, "heartbeat", "--status", "busy"]);
	});

	// Best-effort child usage self-report (spawned children only): scan session
	// entries for usage records; fire-and-forget, never throws/blocks. Missing
	// stats simply produce no row (child then shows in usage unknown_spawns).
	// shortcut: spawn_id idempotency is first-wins, so an agent_settled report
	// freezes totals until the parent-spawn report path exists; upgrade if
	// settled-then-shutdown double reporting ever needs last-wins.
	function reportUsage(ctx: ExtensionContext | undefined): void {
		try {
			if (!sessionId || !ctx) return;
			const parent = (process.env["AGENT_BUS_PARENT_SESSION"] ?? "").trim();
			if (!parent) return;
			const spawnId = (process.env["AGENT_BUS_SPAWN_ID"] ?? "").trim() || sessionId;
			const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0);
			let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, turns = 0, cost = 0, seen = false;
			const entries: readonly PiSessionEntry[] = ctx.sessionManager.getEntries();
			for (const e of entries) {
				const usages: PiUsageRecord[] = [];
				if (e.message?.usage) usages.push(e.message.usage);
				if (e.usage) usages.push(e.usage);
				for (const u of usages) {
					seen = true;
					input += num(u.input); output += num(u.output);
					cacheRead += num(u.cacheRead); cacheWrite += num(u.cacheWrite);
					const costRaw: unknown = u.cost;
					let c: number | undefined;
					if (typeof costRaw === "number") c = costRaw;
					else if (isRecord(costRaw)) {
						const total: unknown = costRaw["total"];
						c = typeof total === "number" ? total : undefined;
					}
					if (typeof c === "number" && Number.isFinite(c) && c > 0) cost += c;
					turns += 1;
				}
			}
			if (!seen) return;
			const args = ["--session", sessionId, "usage", "report", "--spawn-id", spawnId, "--parent", parent, "--source", "self",
				"--input", String(input), "--output", String(output), "--cache-read", String(cacheRead),
				"--cache-write", String(cacheWrite), "--cost", String(cost), "--turns", String(turns)];
			try { const ct = ctx.getContextUsage()?.tokens; if (typeof ct === "number" && ct > 0) args.push("--context-tokens", String(Math.trunc(ct))); } catch { /* ignore */ }
			const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
			if (model) args.push("--model", model);
			runBusAsync(args);
		} catch {
			// Best-effort telemetry: never break the agent loop or shutdown.
		}
	}

	pi.on("agent_settled", async (_event, ctx) => {
		busy = false;
		lastCtx = ctx;
		reportUsage(ctx);
		if (sessionId) runBusAsync(["--session", sessionId, "heartbeat", "--status", "idle"]);
		drainSpool(); // pick up compact/model records written during the final turn
		runPendingCompact(ctx);
		void applyPendingModel(ctx);
	});

	pi.on("model_select", async (event, ctx) => {
		lastCtx = ctx;
		if (!sessionId || modelSwitchInFlight) return; // bus-applied switch owns the tag write
		const ref = `${event.model.provider}/${event.model.id}`;
		runBusAsync(["--session", sessionId, "listen", listenMode, "--model", ref]);
		// Manual /model wins: cancel a pending bus switch the user never asked for.
		if (pendingModel && event.source !== "restore") {
			const gen = pendingModel.generation;
			pendingModel = undefined;
			runBusAsync(["--session", sessionId, "model", "cleared", "--generation", String(gen)]);
			notify(ctx, `agent-bus: manual model change cancelled pending model switch (gen ${gen})`);
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		reportUsage(ctx ?? lastCtx);
		cleanup();
		if (sessionId) {
			runBusSync(["--session", sessionId, "deregister"]);
		}
	});

	// ---- structured attestation tools (schema v11) ----
	// The model never sees a token: this extension runs as a direct parent of the
	// `agent-bus attest mint` child (ppid == owner pid), captures the token from its
	// stdout pipe, and pipes it to the real send/reply/trust CLI via stdin. Shell
	// descendants cannot mint (their ppid is the shell, not the owner). Sends fall
	// back to a plain (unattested) send when minting is unavailable; trust decisions
	// never fall back -- they require UI confirmation plus a minted token.
	function runBusStdin(args: string[], stdin: string, timeoutMs = 10_000): { ok: boolean; out: string } {
		try {
			const out = execFileSync(busBin(), args, {
				encoding: "utf-8",
				timeout: timeoutMs,
				input: stdin,
				stdio: ["pipe", "pipe", "pipe"],
			});
			return { ok: true, out: out.trim() };
		} catch (e) {
			const err: Record<string, unknown> | undefined = isRecord(e) ? e : undefined;
			const errOut = err && typeof err["stdout"] === "string" ? err["stdout"] : "";
			const errText = err && typeof err["stderr"] === "string" ? err["stderr"] : "";
			return { ok: false, out: `${errOut}${errText}`.trim() };
		}
	}

	function mintSendToken(session: string, toTarget: string, kind: string, body: string): string | null {
		const r = runBusStdin(
			["--session", session, "attest", "mint", "--op", "send", "--to", toTarget, "--kind", kind, "--body-file", "-"],
			body,
		);
		return r.ok && r.out ? (r.out.split(/\s+/)[0] ?? null) : null;
	}

	function mintTrustToken(session: string, decision: string): string | null {
		// trust digest = (recipient = minting session, sender = minting session, decision)
		const r = runBusStdin(
			["--session", session, "attest", "mint", "--op", "trust", "--to", session, "--decision", decision],
			"",
		);
		return r.ok && r.out ? (r.out.split(/\s+/)[0] ?? null) : null;
	}

	function toolText(text: string, attested: boolean): PiToolResult {
		return { content: [{ type: "text", text }], details: { attested } };
	}

	if (typeof pi.registerTool === "function") {
	pi.registerTool({
		name: "bus_send",
		label: "Bus Send (attested)",
		description:
			"Send a typed agent-bus message as this session with structured attestation (single-use adapter-minted token bound to recipient+kind+body; falls back to a plain unattested send if minting is unavailable). Prefer this over shelling out to `agent-bus send`.",
		parameters: {
			type: "object",
			properties: {
				to: { type: "string", description: "Recipient: <harness>:<sid> | @alias | queue:<harness|any>/<role> | board[:<slug>] | project:<slug>" },
				kind: { type: "string", description: "Message kind: notice, task.assign, task.result, decision.needed, blocker, query, ..." },
				subject: { type: "string" },
				body: { type: "string" },
				priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
				project: { type: "string" },
				thread: { type: "string" },
				allow_offline: { type: "boolean" },
			},
			required: ["to", "kind", "subject", "body"],
		},
		async execute(_toolCallId: string, params: Record<string, unknown>): Promise<PiToolResult> {
			if (!sessionId) return toolText("bus_send: no active agent-bus session in this pi process", false);
			const p: Record<string, unknown> = params ?? {};
			const to = String(p["to"] ?? "");
			const kind = String(p["kind"] ?? "notice");
			const body = String(p["body"] ?? "");
			const argv = ["--session", sessionId, "send", "--to", to, "--kind", kind, "--subject", String(p["subject"] ?? ""), "--body", body];
			if (p["priority"]) argv.push("--priority", String(p["priority"]));
			if (p["project"]) argv.push("--project", String(p["project"]));
			if (p["thread"]) argv.push("--thread", String(p["thread"]));
			if (p["allow_offline"]) argv.push("--allow-offline");
			const token = mintSendToken(sessionId, to, kind, body);
			const r = token ? runBusStdin([...argv, "--attest-stdin"], token) : runBusStdin(argv, "");
			return toolText(r.out || (r.ok ? "sent" : "bus_send failed"), !!token && r.ok);
		},
	});

	pi.registerTool({
		name: "bus_reply",
		label: "Bus Reply (attested)",
		description:
			"Reply to an existing agent-bus message id as this session. Mints an attestation token bound to the resolved parent sender (direct) or board project when the parent can be read; otherwise sends a plain unattested reply.",
		parameters: {
			type: "object",
			properties: {
				parent_id: { type: "string" },
				body: { type: "string" },
				kind: { type: "string" },
				subject: { type: "string" },
				private: { type: "boolean" },
				priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
			},
			required: ["parent_id", "body"],
		},
		async execute(_toolCallId: string, params: Record<string, unknown>): Promise<PiToolResult> {
			if (!sessionId) return toolText("bus_reply: no active agent-bus session in this pi process", false);
			const p: Record<string, unknown> = params ?? {};
			const parentId = String(p["parent_id"] ?? "");
			const kind = String(p["kind"] ?? "reply");
			const body = String(p["body"] ?? "");
			let token: string | null = null;
			const th = runBusSync(["--json", "thread", parentId]);
			if (th) {
				try {
					const parsed: unknown = JSON.parse(th);
					const msgsRaw: unknown = isRecord(parsed) ? (parsed["messages"] ?? parsed["thread"]) : undefined;
					const msgs: unknown[] = Array.isArray(msgsRaw) ? msgsRaw : [];
					const parentFound: unknown = msgs.find((m) => isRecord(m) && m["id"] === parentId) ?? msgs[0];
					const parent: Record<string, unknown> | undefined = isRecord(parentFound) ? parentFound : undefined;
					if (parent) {
						const isBoard = String(parent["to_target"] ?? "").startsWith("board:") || parent["visibility"] === "board";
						const project: unknown = parent["project"];
						if (isBoard && !p["private"] && project) token = mintSendToken(sessionId, `board:${String(project)}`, kind, body);
						else if (parent["from_session"]) token = mintSendToken(sessionId, String(parent["from_session"]), kind, body);
					}
				} catch { /* plain reply fallback */ }
			}
			const argv = ["--session", sessionId, "reply", parentId, "--body", body, "--kind", kind];
			if (p["subject"]) argv.push("--subject", String(p["subject"]));
			if (p["priority"]) argv.push("--priority", String(p["priority"]));
			if (p["private"]) argv.push("--private");
			const r = token ? runBusStdin([...argv, "--attest-stdin"], token) : runBusStdin(argv, "");
			return toolText(r.out || (r.ok ? "replied" : "bus_reply failed"), !!token && r.ok);
		},
	});

	pi.registerTool({
		name: "bus_trust_confirm",
		label: "Bus Trust Confirm",
		description:
			"Record a trust decision (trust/deny/revoke) for a peer sender, bound to an optional evidenced message id. Requires interactive human confirmation in this terminal and a single-use adapter-minted token; never falls back to a plain grant.",
		parameters: {
			type: "object",
			properties: {
				from_session: { type: "string", description: "Sender session to trust/deny/revoke, e.g. claude:<sid>" },
				decision: { type: "string", enum: ["trust", "deny", "revoke"] },
				confirm_message_id: { type: "string", description: "Message id evidencing this sender; stale sender snapshots are refused" },
			},
			required: ["from_session", "decision"],
		},
		async execute(_toolCallId: string, params: Record<string, unknown>, _signal: AbortSignal | undefined, _onUpdate: ((partial: PiToolResult) => void) | undefined, ctx: ExtensionContext): Promise<PiToolResult> {
			if (!sessionId) return toolText("bus_trust_confirm: no active agent-bus session in this pi process", false);
			const p: Record<string, unknown> = params ?? {};
			const from = String(p["from_session"] ?? "");
			const decision = String(p["decision"] ?? "");
			if (!from || !["trust", "deny", "revoke"].includes(decision)) {
				return toolText("bus_trust_confirm: from_session and decision (trust|deny|revoke) are required", false);
			}
			if (!ctx?.hasUI) {
				return toolText("bus_trust_confirm requires an interactive pi terminal (human confirm); refusing in headless context", false);
			}
			const bound = p["confirm_message_id"] ? `\nBound to evidenced message ${String(p["confirm_message_id"])}.` : "";
			const ok = await ctx.ui.confirm("agent-bus trust decision", `${decision} ${from}?\nYou are ${sessionId}.${bound}`);
			if (!ok) return toolText("trust decision cancelled by user", false);
			const token = mintTrustToken(sessionId, decision);
			if (!token) return toolText("bus_trust_confirm: attestation mint failed; grant refused (no plain fallback)", false);
			const sub = decision === "trust" ? "add" : decision;
			const argv = ["--session", sessionId, "trust", sub, "--from", from, "--attest-stdin"];
			if (p["confirm_message_id"]) argv.push("--confirm-message-id", String(p["confirm_message_id"]));
			const r = runBusStdin(argv, token);
			return toolText(r.out || (r.ok ? `${sub} ${from}: ok` : "bus_trust_confirm failed"), r.ok);
		},
	});
	}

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
			else {
				startSpoolWatching();
				reconcileDesiredModel(ctx);
			}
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
			const role: string = parts[0] ?? "";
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
