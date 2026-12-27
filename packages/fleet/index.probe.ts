/**
 * index.probe — drives the real fleet extension through a fake pi host for the
 * supervisor-widen, warm-scope, retire/revive, claim-lifetime and completion-notice
 * contracts.
 *
 * Every store path, runtime directory and subagent temp root is pointed at a
 * scratch directory before the extension module is imported, so no live foreman
 * state, channel or desktop command is touched.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ioRoot, readClaim } from "@tinoy/pi-io-guard/claims.ts";

const scratch = mkdtempSync(join(tmpdir(), "pi-fleet-index-probe-"));
process.env.HOME = join(scratch, "home");
process.env.XDG_STATE_HOME = join(scratch, "state");
process.env.XDG_RUNTIME_DIR = join(scratch, "runtime");
process.env.PI_SUBAGENTS_TEMP_ROOT = join(scratch, "subagents");
process.env.PI_CODING_AGENT_DIR = join(scratch, "agent");
delete process.env.PI_SUBAGENT_CHILD;
delete process.env.PI_SUBAGENT_EXTENSION_BINDINGS;
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.XDG_STATE_HOME, { recursive: true });
mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
mkdirSync(process.env.PI_SUBAGENTS_TEMP_ROOT, { recursive: true });
mkdirSync(join(process.env.PI_CODING_AGENT_DIR, "extensions/fleet"), { recursive: true });
writeFileSync(
	join(process.env.PI_CODING_AGENT_DIR, "extensions/fleet/config.json"),
	JSON.stringify({ reuseWindowSeconds: 3600 }),
);
process.env.PI_TARIFF_CONFIG = join(scratch, "tariff.json");
writeFileSync(
	process.env.PI_TARIFF_CONFIG,
	JSON.stringify({
		cny: {
			valley: { cacheHit: 0.02, cacheMiss: 1.0, output: 4.0 },
			peak: { cacheHit: 0.04, cacheMiss: 2.0, output: 8.0 },
		},
		usd: {
			valley: { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 },
			peak: { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 },
		},
	}),
);
const modeDir = join(process.env.HOME, ".local/pi/foreman/roster");
mkdirSync(modeDir, { recursive: true });
writeFileSync(
	join(modeDir, "mode-s1.json"),
	JSON.stringify({ on: true, sessionId: "s1", since: Date.now() }),
);

let failures = 0;
let checks = 0;
function check(name: string, condition: boolean, detail = ""): void {
	checks += 1;
	if (condition) {
		console.log(`  ok    ${name}${detail ? ` — ${detail}` : ""}`);
		return;
	}
	failures += 1;
	console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

try {
	const rows: Array<Record<string, unknown>> = [];
	let runSeq = 0;
	const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
	const messages: Array<{ customType?: string; content?: string; details?: unknown }> = [];
	const notifications: Array<{ message: string; level?: string }> = [];
	const hooks = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
	const bus = new Map<string, Array<(payload: unknown) => void>>();
	interface ToolDef {
		executionMode?: string;
		execute: (
			id: string,
			params: Record<string, unknown>,
			signal: unknown,
			onUpdate: unknown,
			ctx: unknown,
		) => Promise<{ content: Array<{ text: string }>; details?: Record<string, unknown> }>;
	}
	const tools = new Map<string, ToolDef>();
	let activeTools = ["fleet", "subagent"];
	const ctx = {
		sessionManager: {
			getSessionId: () => "s1",
			getSessionFile: () => join(scratch, "session.jsonl"),
			getBranch: () => [],
			appendCustomEntry: () => undefined,
			appendMessage: () => undefined,
			buildContextEntries: () => [],
		},
		ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) },
	};
	const handleRpc = (method: string, params: Record<string, unknown>): unknown => {
		rpcCalls.push({ method, params });
		if (method === "status") return { asyncSnapshot: { runs: rows } };
		if (method === "spawn") {
			runSeq += 1;
			const id = `${String(runSeq).padStart(4, "0")}abcdef012345`;
			rows.push({
				id,
				index: 0,
				state: "running",
				startedAt: Date.now(),
				activity: { lastActivityAt: Date.now(), currentTool: "read" },
				label: params.label,
			});
			return { runId: id, childIndex: 0 };
		}
		if (method === "resume") {
			runSeq += 1;
			const id = `${String(runSeq).padStart(4, "0")}abcdef012345`;
			rows.push({
				id,
				index: typeof params.index === "number" ? params.index : 0,
				state: "running",
				startedAt: Date.now(),
				activity: { lastActivityAt: Date.now(), currentTool: "read" },
				label: params.label,
			});
			return { asyncId: id, childIndex: typeof params.index === "number" ? params.index : 0 };
		}
		return { ok: true };
	};
	const pi = {
		on(event: string, cb: (e: unknown, ctx?: unknown) => unknown) {
			hooks.set(event, [...(hooks.get(event) ?? []), cb]);
		},
		registerTool(def: unknown) {
			const d = def as ToolDef & { name: string };
			tools.set(d.name, d);
		},
		registerCommand() {
			/* the escape hatch is not exercised here */
		},
		events: {
			on(channel: string, cb: (payload: unknown) => void) {
				bus.set(channel, [...(bus.get(channel) ?? []), cb]);
				return () => {
					bus.set(
						channel,
						(bus.get(channel) ?? []).filter((c) => c !== cb),
					);
				};
			},
			emit(channel: string, payload: unknown) {
				if (channel === "subagents:rpc:v1:request") {
					const req = payload as {
						requestId: string;
						method: string;
						params?: Record<string, unknown>;
					};
					const reply = handleRpc(req.method, req.params ?? {});
					for (const cb of [...(bus.get(`subagents:rpc:v1:reply:${req.requestId}`) ?? [])])
						cb({ success: true, data: reply });
					return;
				}
				for (const cb of [...(bus.get(channel) ?? [])]) cb(payload);
			},
		},
		getActiveTools: () => activeTools,
		setActiveTools: (next: string[]) => {
			activeTools = next;
		},
		getAllTools: () => [...tools.keys()].map((name) => ({ name })),
		sendMessage: (message: { customType?: string; content?: string; details?: unknown }) => {
			messages.push(message);
		},
	};

	const mod = await import("./index.ts");
	mod.default(pi as never);
	for (const h of hooks.get("session_start") ?? []) h({}, ctx);
	check(
		"re-arm warning never names the retired subagent_supervisor tool",
		notifications.every((n) => !n.message.includes("subagent_supervisor")),
		notifications.map((n) => n.message).join(" | "),
	);
	const tool = tools.get("fleet");
	if (!tool) throw new Error("fleet did not register its tool");
	const registeredTool = tool as unknown as ToolDef;

	let callSeq = 0;
	const fleet = async (params: Record<string, unknown>): Promise<Record<string, unknown>> => {
		for (const h of hooks.get("message_start") ?? []) h({ message: { role: "assistant" } }, ctx);
		const res = await registeredTool.execute(`call-${++callSeq}`, params, null, null, ctx);
		return JSON.parse(res.content[0].text) as Record<string, unknown>;
	};
	const trigger = async (channel: string, payload: unknown): Promise<void> => {
		for (const cb of [...(bus.get(channel) ?? [])]) cb(payload);
		await sleep(30);
	};

	// ── hire, mid-run scope refusal, completion claim release and notice ──────
	console.log("warm scope and completion");
	const aFile = join(scratch, "a.ts");
	const bFile = join(scratch, "b.ts");
	const cFile = join(scratch, "c.ts");
	const dFile = join(scratch, "d.ts");
	const eFile = join(scratch, "e.ts");
	const reportFile = join(scratch, "report.md");
	writeFileSync(reportFile, "final report\n");
	const childSession = join(scratch, "child-session.jsonl");
	writeFileSync(
		childSession,
		`${JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: `Done. Report: ${reportFile}\nShort summary.` }] } })}\n`,
	);
	const hired = await fleet({
		action: "hire",
		name: "dora",
		scope: "old scope",
		task: ["first task"],
		owns: [aFile],
		exclusive: ["none"],
	});
	check("hire succeeds", hired.ok === true && hired.worker === "dora", JSON.stringify(hired));
	const firstRun = (hired.handle as { asyncRunId?: string } | undefined)?.asyncRunId ?? "";
	const midRunScope = await fleet({
		action: "assign",
		name: "dora",
		scope: "new scope",
		task: ["change scope"],
		owns: [bFile],
		exclusive: ["none"],
	});
	check(
		"a mid-run scope change is refused with a clear message",
		midRunScope.ok === false && String(midRunScope.message).includes("mid-run scope change"),
		String(midRunScope.message),
	);

	const longSummary = `First sentence is done. ${"Second sentence keeps adding detail about the run ".repeat(24)}`;
	const doraRow = rows.find((r) => r.id === firstRun);
	if (doraRow) {
		doraRow.state = "completed";
		doraRow.activity = { lastActivityAt: Date.now(), currentTool: undefined };
	}
	await trigger("subagent:async-complete", {
		runId: firstRun,
		state: "completed",
		success: true,
		exitCode: 0,
		summary: longSummary,
		results: [{ sessionFile: childSession, exitCode: 0 }],
	});
	const settledClaim = readClaim(ioRoot(), "dora");
	check(
		"completion withdraws the guard claim and releases ownership",
		settledClaim !== null &&
			settledClaim.owns.length === 0 &&
			settledClaim.exclusive.length === 0 &&
			settledClaim.reclaimedAt === undefined,
		JSON.stringify(settledClaim),
	);
	const completeNotice = messages.find((m) => m.customType === "fleet-complete");
	const completeContent = completeNotice?.content ?? "";
	check(
		"completion notice leads with report path, outcome and a bounded summary",
		completeContent.includes(`Report: ${reportFile}`) &&
			completeContent.includes("state: completed") &&
			completeContent.includes("exit code: 0") &&
			completeContent.includes("Summary: First sentence is done.") &&
			completeContent.length < longSummary.length,
		completeContent || "no fleet-complete notice",
	);
	const noOwnsFollowUp = await fleet({
		action: "assign",
		name: "dora",
		scope: "new scope",
		task: ["warm follow-up"],
		exclusive: ["none"],
	});
	check(
		"a warm assign after settlement must declare its own owns",
		noOwnsFollowUp.ok === false && String(noOwnsFollowUp.message).includes("owns"),
		String(noOwnsFollowUp.message),
	);
	const assigned = await fleet({
		action: "assign",
		name: "dora",
		scope: "new scope",
		task: ["warm follow-up"],
		owns: [cFile],
		exclusive: ["none"],
	});
	check(
		"a settled warm worker takes a new scope and explicit owns",
		assigned.ok === true &&
			assigned.scope === "new scope" &&
			assigned.previousScope === "old scope" &&
			assigned.originalScope === "old scope",
		JSON.stringify(assigned),
	);
	const resumeCall = rpcCalls.filter((c) => c.method === "resume").pop();
	check(
		"the warm resume carries the updated scope to the worker",
		typeof resumeCall?.params.message === "string" &&
			resumeCall.params.message.includes("your scope is new scope"),
		String(resumeCall?.params.message ?? ""),
	);
	const rosterView = await fleet({ action: "roster" });
	const doraRoster = (rosterView.crew as Array<Record<string, unknown>>).find(
		(w) => w.name === "dora",
	);
	check(
		"roster shows current scope with the original kept",
		doraRoster?.scope === "new scope" && doraRoster?.originalScope === "old scope",
		JSON.stringify(doraRoster),
	);
	const statusView = await fleet({ action: "status", name: "dora" });
	const doraStatus = statusView.worker as Record<string, unknown>;
	check(
		"status shows current scope with the original kept",
		doraStatus.scope === "new scope" && doraStatus.originalScope === "old scope",
		JSON.stringify(doraStatus),
	);

	// ── widen by label from a pre-reply snapshot, then after settlement ───────
	console.log("widen reply race and aliases");
	const secondRun = (assigned.handle as { asyncRunId?: string } | undefined)?.asyncRunId ?? "";
	const channelDir = join(
		process.env.PI_SUBAGENTS_TEMP_ROOT,
		"supervisor-channels",
		`${secondRun}-worker-0`,
	);
	mkdirSync(join(channelDir, "requests"), { recursive: true });
	mkdirSync(join(channelDir, "replies"), { recursive: true });
	const requestPath = join(channelDir, "requests", "req-human.json");
	const requestBody = {
		type: "subagent.supervisor.request",
		id: "req-human",
		runId: secondRun,
		agent: "worker",
		childIndex: 0,
		childTarget: `subagent-worker-${secondRun}-1`,
		reason: "need_decision",
		message: "may I widen?",
		expectsReply: true,
		expiresAt: Date.now() + 300_000,
	};
	writeFileSync(requestPath, JSON.stringify(requestBody));
	for (const h of hooks.get("tool_call") ?? [])
		h({ toolName: "subagent_reply", input: { replyTo: "req-human", message: "yes" } }, ctx);
	const snapshotFile = join(
		process.env.HOME,
		".local/pi/foreman/supervisor-approvals/req-human.json",
	);
	check("subagent_reply tool_call snapshots validated approval evidence", existsSync(snapshotFile));
	// pi-subagents deletes the request file as subagent_reply writes the reply.
	rmSync(requestPath, { force: true });
	const widenedByLabel = await fleet({
		action: "widen",
		name: "dora",
		requestId: "dora",
		reason: "discovered shared file",
		owns: [dFile],
	});
	check(
		"widen resolves the printed label from the retained snapshot",
		widenedByLabel.ok === true &&
			widenedByLabel.added !== undefined &&
			Array.isArray(widenedByLabel.added) &&
			widenedByLabel.added.includes(dFile),
		JSON.stringify(widenedByLabel),
	);
	// A second approval snapshotted before settlement remains widen-able even
	// after the run settles, without touching pi-subagents' channel directory.
	const requestLate = join(channelDir, "requests", "req-late.json");
	writeFileSync(
		requestLate,
		JSON.stringify({
			...requestBody,
			id: "req-late",
			message: "one more path after settling",
			expiresAt: Date.now() + 300_000,
		}),
	);
	for (const h of hooks.get("tool_call") ?? [])
		h({ toolName: "subagent_reply", input: { replyTo: "req-late", message: "yes" } }, ctx);
	rmSync(requestLate, { force: true });
	const rowNow = rows.find((r) => r.id === secondRun);
	if (rowNow) {
		rowNow.state = "completed";
		rowNow.activity = { lastActivityAt: Date.now(), currentTool: undefined };
	}
	await trigger("subagent:async-complete", {
		runId: secondRun,
		state: "completed",
		success: true,
		exitCode: 0,
		summary: "Second pass complete.",
		results: [{ sessionFile: childSession, exitCode: 0 }],
	});
	const settledWiden = await fleet({
		action: "widen",
		name: "dora",
		requestId: "req-late",
		reason: "approval predates settlement",
		owns: [eFile],
	});
	check(
		"widen succeeds for an approved request after the run just settled",
		settledWiden.ok === true &&
			Array.isArray(settledWiden.added) &&
			settledWiden.added.includes(eFile),
		JSON.stringify(settledWiden),
	);
	check(
		"widen wrote no file into pi-subagents' requests or replies directories",
		!existsSync(join(channelDir, "requests", "req-human.json")) &&
			!existsSync(join(channelDir, "requests", "req-late.json")),
	);

	// ── conflict names the actual wanted token, retired/revive lifecycle ──────
	console.log("conflict wording and retire/revive");
	const conflictRoot = join(scratch, "conflict");
	const eveHire = await fleet({
		action: "hire",
		name: "eve",
		scope: "conflict scope",
		task: ["hold conflict"],
		owns: [`${conflictRoot}/**`],
		exclusive: ["none"],
	});
	check("second hire succeeds", eveHire.ok === true, JSON.stringify(eveHire));
	const conflictHire = await fleet({
		action: "hire",
		name: "frank",
		scope: "other scope",
		task: ["collide"],
		owns: [join(scratch, "unrelated.ts"), join(conflictRoot, "inside.ts")],
		exclusive: ["none"],
	});
	check(
		"overlap refusal names the actually conflicting wanted token",
		conflictHire.ok === false &&
			String(conflictHire.message).includes(join(conflictRoot, "inside.ts")) &&
			!String(conflictHire.message).includes(join(scratch, "unrelated.ts")),
		String(conflictHire.message),
	);
	const eveRun = (eveHire.handle as { asyncRunId?: string } | undefined)?.asyncRunId ?? "";
	const eveRow = rows.find((r) => r.id === eveRun);
	if (eveRow) {
		eveRow.state = "completed";
		eveRow.activity = { lastActivityAt: Date.now(), currentTool: undefined };
	}
	await fleet({ action: "roster" });
	const retired = await fleet({ action: "retire", name: "eve" });
	check(
		"retire settles a finished worker",
		retired.ok === true && retired.state === "retired",
		JSON.stringify(retired),
	);
	const assignRetired = await fleet({
		action: "assign",
		name: "eve",
		scope: "conflict scope",
		task: ["again"],
		owns: [join(scratch, "again.ts")],
		exclusive: ["none"],
	});
	check(
		"assign to a retired worker names the revive path clearly",
		assignRetired.ok === false &&
			String(assignRetired.message).includes('fleet hire name:"eve"') &&
			String(assignRetired.message).includes("retired"),
		String(assignRetired.message),
	);
	const revived = await fleet({
		action: "hire",
		name: "eve",
		scope: "conflict scope",
		task: ["revived task"],
		owns: [join(scratch, "revived.ts")],
		exclusive: ["none"],
	});
	check(
		"hire with the same name revives the retired worker",
		revived.ok === true && revived.revived === true,
		JSON.stringify(revived),
	);
	const rosterAfterRevive = await fleet({ action: "roster" });
	const eveRoster = (rosterAfterRevive.crew as Array<Record<string, unknown>>).find(
		(w) => w.name === "eve",
	);
	check(
		"revived worker has fresh ownership",
		Array.isArray(eveRoster?.owns) &&
			(eveRoster.owns as string[]).includes(join(scratch, "revived.ts")),
	);

	// ── batch and one-action guard ──────────────────────────────────────────
	console.log("batch and one-action guard");
	const fleetDef = tools.get("fleet");
	check("fleet tool declares sequential execution", fleetDef?.executionMode === "sequential");
	const fleetRaw = async (params: Record<string, unknown>): Promise<Record<string, unknown>> => {
		const res = await registeredTool.execute(`raw-${++callSeq}`, params, null, null, ctx);
		return JSON.parse(res.content[0].text) as Record<string, unknown>;
	};
	const batched = await fleet({
		action: "batch",
		ops: [
			{
				action: "items",
				op: "add",
				itemText: "batch one",
				scope: "batch-scope",
				owns: [join(scratch, "batch1.ts")],
				exclusive: ["none"],
			},
			{
				action: "items",
				op: "add",
				itemText: "batch two",
				scope: "batch-scope",
				owns: [join(scratch, "batch2.ts")],
				exclusive: ["none"],
			},
		],
	});
	check(
		"batch applies sequential valid ops",
		batched.ok === true && Array.isArray(batched.applied) && batched.applied.length === 2,
		JSON.stringify(batched),
	);
	const partial = await fleet({
		action: "batch",
		ops: [
			{
				action: "items",
				op: "add",
				itemText: "batch three",
				scope: "batch-scope",
				owns: [join(scratch, "batch3.ts")],
				exclusive: ["none"],
			},
			{ action: "items", op: "add", itemText: "missing scope" },
			{
				action: "items",
				op: "add",
				itemText: "batch four",
				scope: "batch-scope",
				owns: [join(scratch, "batch4.ts")],
				exclusive: ["none"],
			},
		],
	});
	const failedAt = partial.failedAt as { index?: number } | undefined;
	check(
		"batch stops on first failure and reports applied/failedAt/skipped without rollback claim",
		partial.ok === false &&
			Array.isArray(partial.applied) &&
			partial.applied.length === 1 &&
			failedAt?.index === 1 &&
			Array.isArray(partial.skipped) &&
			partial.skipped.length === 1 &&
			String(partial.notice).includes("no rollback"),
		JSON.stringify(partial),
	);
	for (const [label, bad] of [
		["empty ops", { action: "batch", ops: [] }],
		[
			"oversized batch",
			{ action: "batch", ops: Array.from({ length: 9 }, () => ({ action: "items", op: "list" })) },
		],
		[
			"nested batch",
			{ action: "batch", ops: [{ action: "batch", ops: [{ action: "items", op: "list" }] }] },
		],
		["handoff in batch", { action: "batch", ops: [{ action: "handoff" }] }],
		["adopt in batch", { action: "batch", ops: [{ action: "adopt" }] }],
	] as const) {
		const res = await fleet(bad as Record<string, unknown>);
		check(
			`batch preflight refuses ${label} without mutation`,
			res.ok === false && res.refused === true,
			JSON.stringify(res),
		);
	}

	for (const h of hooks.get("message_start") ?? []) h({ message: { role: "assistant" } }, ctx);
	const refusal = await fleetRaw({
		action: "reassign",
		from: "nobody",
		to: "nobody2",
		owns: ["x"],
	});
	const afterRefusal = await fleetRaw({ action: "items", op: "list" });
	check(
		"a pure refusal releases the one-action-per-turn stamp",
		refusal.ok === false && refusal.refused === true && afterRefusal.ok === true,
		`${String(refusal.message)} / ${JSON.stringify(afterRefusal)}`,
	);
	const secondSameTurn = await fleetRaw({ action: "items", op: "list" });
	check(
		"a successful action keeps the turn consumed",
		secondSameTurn.ok === false &&
			String(secondSameTurn.message).includes("one fleet action per turn"),
		String(secondSameTurn.message),
	);
	for (const h of hooks.get("message_start") ?? []) h({ message: { role: "assistant" } }, ctx);
	const partialAgain = await fleet({
		action: "batch",
		ops: [
			{
				action: "items",
				op: "add",
				itemText: "batch five",
				scope: "batch-scope",
				owns: [join(scratch, "batch5.ts")],
				exclusive: ["none"],
			},
			{ action: "items", op: "add", itemText: "missing scope two" },
		],
	});
	const afterPartial = await fleetRaw({ action: "items", op: "list" });
	check(
		"a partial batch failure keeps the turn consumed",
		partialAgain.ok === false &&
			afterPartial.ok === false &&
			String(afterPartial.message).includes("one fleet action per turn"),
		String(afterPartial.message),
	);

	// ── warm-reuse advice ──
	console.log("warm-reuse advice");
	const foremanDir = join(process.env.HOME ?? scratch, ".local/pi/foreman");
	mkdirSync(foremanDir, { recursive: true });
	writeFileSync(
		join(foremanDir, "fresh-baseline.json"),
		JSON.stringify({
			version: 1,
			entries: [{ cls: "fix", terms: { fix: 1 }, cost: 0.1, at: Date.now() - 1000 }],
		}),
	);
	const setupUsage = async (
		name: string,
		scope: string,
		windowTokens: number,
	): Promise<{ runId: string; session: string } | null> => {
		const hired = await fleet({
			action: "hire",
			name,
			scope,
			task: [scope],
			owns: [join(scratch, `${name}.ts`)],
			exclusive: ["none"],
		});
		const runId = (hired.handle as { asyncRunId?: string } | undefined)?.asyncRunId ?? "";
		if (!hired.ok || !runId) return null;
		const session = join(scratch, `advice-${runId}.jsonl`);
		writeFileSync(
			session,
			`${JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: "Done." }], usage: { input: windowTokens, cacheRead: 0, output: 10 } }, timestamp: new Date().toISOString() })}\n`,
		);
		const dir = join(
			process.env.PI_SUBAGENTS_TEMP_ROOT ?? join(scratch, "subagents"),
			"async-subagent-runs",
			runId,
		);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "status.json"),
			JSON.stringify({
				totalTokens: {
					input: windowTokens,
					output: 10,
					total: windowTokens + 10,
					window: windowTokens,
					windowPeak: windowTokens,
				},
				sessionFile: session,
				steps: [{ contextLimit: 1_000_000 }],
			}),
		);
		const row = rows.find((r) => r.id === runId);
		if (row) {
			row.state = "completed";
			row.activity = { lastActivityAt: Date.now(), currentTool: undefined };
		}
		await trigger("subagent:async-complete", {
			runId,
			state: "completed",
			success: true,
			exitCode: 0,
			summary: "done.",
			results: [{ sessionFile: session, exitCode: 0 }],
		});
		return { runId, session };
	};

	const fay = await setupUsage("fay", "fix dock panel layout", 400_000);
	check("advice fixture worker hired", fay !== null);
	const fayStatus = await fleet({ action: "status", name: "fay" });
	const fayAdvice = (fayStatus.worker as Record<string, unknown> | undefined)?.warmAdvice as
		| Record<string, unknown>
		| undefined;
	check(
		"status carries the fresh-hire advice for a large-context worker",
		fayAdvice?.verdict === "fresh",
		JSON.stringify(fayAdvice),
	);
	check(
		"measured warm advice fills real tariff cost figures and no null cost fields",
		["warmCostCny", "expectedFreshCny", "thresholdCny", "expectedSavingCny", "score"].every(
			(k) => typeof fayAdvice?.[k] === "number",
		),
		JSON.stringify(fayAdvice),
	);
	const fayComplete = messages.find(
		(m) => m.customType === "fleet-complete" && String(m.content).includes("fay"),
	);
	check(
		"the completion notice carries the warm-reuse advice for a large-context worker",
		String(fayComplete?.content).includes("Warm reuse:") &&
			String(fayComplete?.content).includes("FRESH"),
		String(fayComplete?.content ?? "no fay completion notice"),
	);
	const fayItem = await fleet({
		action: "items",
		op: "add",
		itemText: "fix dock panel layout",
		scope: "fix dock panel layout",
		owns: [join(scratch, "fay-item.ts")],
		exclusive: ["none"],
	});
	const candidates = (fayItem.warmReuseCandidates ?? []) as Array<Record<string, unknown>>;
	check(
		"item intake carries warm-reuse candidate scores for matching settled workers",
		candidates.some(
			(c) =>
				c.worker === "fay" &&
				c.verdict === "fresh" &&
				typeof c.score === "number" &&
				Number(c.score) < 1,
		),
		JSON.stringify(candidates),
	);
	const fayAssign = await fleet({
		action: "assign",
		name: "fay",
		scope: "fix dock panel layout v2",
		task: ["fix dock panel layout"],
		owns: [join(scratch, "fay2.ts")],
		exclusive: ["none"],
	});
	check(
		"assign refuses a fresh-advised reuse with the numbers and forceWarm guidance",
		fayAssign.ok === false &&
			String(fayAssign.message).includes("FRESH") &&
			String(fayAssign.message).includes("forceWarm"),
		String(fayAssign.message),
	);
	const fayForced = await fleet({
		action: "assign",
		name: "fay",
		scope: "fix dock panel layout v2",
		task: ["fix dock panel layout"],
		owns: [join(scratch, "fay2.ts")],
		exclusive: ["none"],
		forceWarm: true,
	});
	const fayForcedAdvice = fayForced.warmAdvice as Record<string, unknown> | undefined;
	check(
		"forceWarm proceeds and records the forced fresh advice",
		fayForced.ok === true &&
			fayForcedAdvice?.forced === true &&
			fayForcedAdvice?.verdict === "fresh",
		JSON.stringify(fayForcedAdvice),
	);
	const faySteer = await fleet({
		action: "steer",
		name: "fay",
		message: "fix dock panel layout",
	});
	const faySteerCost = faySteer.steerCost as Record<string, unknown> | undefined;
	check(
		"steer reports context fill, added cost, fresh-hire comparison and a warm-floor warning",
		faySteer.ok === true &&
			faySteer.contextFill === 400_000 &&
			typeof faySteerCost?.costCny === "number" &&
			Number(faySteerCost.costCny) > 0 &&
			typeof faySteerCost?.freshHireCny === "number" &&
			Number(faySteerCost.freshHireCny) > 0 &&
			(faySteer.warmAdvice as Record<string, unknown> | undefined)?.verdict === "fresh" &&
			String(faySteer.warmAdviceWarning).includes("warm floor"),
		JSON.stringify(faySteer),
	);

	const gus = await setupUsage("gus", "fix dock panel layout", 80_000);
	check("small-context fixture worker hired", gus !== null);
	const gusStatus = await fleet({ action: "status", name: "gus" });
	const gusAdvice = (gusStatus.worker as Record<string, unknown> | undefined)?.warmAdvice as
		| Record<string, unknown>
		| undefined;
	check(
		"small-context worker gets a warm verdict",
		gusAdvice?.verdict === "warm",
		JSON.stringify(gusAdvice),
	);
	check(
		"small-context warm advice also carries real cost figures",
		["warmCostCny", "expectedFreshCny", "thresholdCny", "expectedSavingCny", "score"].every(
			(k) => typeof gusAdvice?.[k] === "number",
		) && Object.values(gusAdvice ?? {}).every((v) => v !== null),
		JSON.stringify(gusAdvice),
	);
	const gusCompact = gusStatus.worker as Record<string, unknown> | undefined;
	check(
		"compact status reports context fill, idle, spend and one warm request cost",
		gusCompact?.contextFill === 80_000 &&
			String(gusCompact?.context).includes("80k/1.0M") &&
			typeof gusCompact?.idleSeconds === "number" &&
			typeof gusCompact?.spentTokens === "number" &&
			typeof gusCompact?.warmRequestCostCny === "number" &&
			Number(gusCompact.warmRequestCostCny) > 0,
		JSON.stringify(gusCompact),
	);
	const gusAssign = await fleet({
		action: "assign",
		name: "gus",
		scope: "fix dock panel layout v2",
		task: ["fix dock panel layout"],
		owns: [join(scratch, "gus2.ts")],
		exclusive: ["none"],
	});
	const gusAssignedAdvice = gusAssign.warmAdvice as Record<string, unknown> | undefined;
	check(
		"warm assign proceeds and carries the warm advice",
		gusAssign.ok === true && gusAssignedAdvice?.verdict === "warm",
		JSON.stringify(gusAssignedAdvice),
	);
	const ivy = await setupUsage("ivy", "dock panel layout", 80_000);
	check("settled overlap fixture worker hired", ivy !== null);
	const overlapHire = await fleet({
		action: "hire",
		name: "jack",
		scope: "unrelated calendar widget",
		task: ["build calendar widget"],
		owns: [join(scratch, "ivy.ts")],
		exclusive: ["none"],
	});
	const hireCandidates = (overlapHire.warmReuseCandidates ?? []) as Array<Record<string, unknown>>;
	const ivyCandidate = hireCandidates.find((c) => c.worker === "ivy");
	const freshHire = overlapHire.freshHire as Record<string, unknown> | undefined;
	check(
		"hire reports the fresh-hire cost and names a settled warm worker covering part of the owns with its saving",
		overlapHire.ok === true &&
			typeof freshHire?.expectedCny === "number" &&
			Number(freshHire.expectedCny) > 0 &&
			ivyCandidate !== undefined &&
			Array.isArray(ivyCandidate.claimsOverlap) &&
			(ivyCandidate.claimsOverlap as string[]).includes(join(scratch, "ivy.ts")) &&
			typeof ivyCandidate.savingCny === "number",
		JSON.stringify({ freshHire, hireCandidates }),
	);
	const scopeHire = await fleet({
		action: "hire",
		name: "kate",
		scope: "fix dock panel layout again",
		task: ["fix dock panel layout"],
		owns: [join(scratch, "kate.ts")],
		exclusive: ["none"],
	});
	const scopeCandidates = (scopeHire.warmReuseCandidates ?? []) as Array<Record<string, unknown>>;
	check(
		"hire names a settled warm candidate by scope match too",
		scopeHire.ok === true && scopeCandidates.some((c) => c.worker === "ivy"),
		JSON.stringify(scopeCandidates),
	);
	const adviceLog = join(foremanDir, "warm-advice-log.jsonl");
	const logRows = existsSync(adviceLog)
		? readFileSync(adviceLog, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l) as Record<string, unknown>)
		: [];
	check(
		"every assessment is logged, including the refusal and the forced reuse",
		logRows.some((r) => r.worker === "fay" && r.outcome === "refused") &&
			logRows.some((r) => r.worker === "fay" && r.forced === true) &&
			logRows.some((r) => r.worker === "gus"),
		`${logRows.length} rows`,
	);

	console.log("");
	if (failures > 0) {
		console.error(`index probe failed: ${failures} of ${checks} checks`);
		process.exitCode = 1;
	} else {
		console.log(`index probe passed: ${checks} checks`);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
