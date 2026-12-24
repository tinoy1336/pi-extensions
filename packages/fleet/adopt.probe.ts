/**
 * adopt.probe — executable checks for adoption sheet v2 carry-over: board
 * snapshot validation/seed/idempotency, closure custom-entry format, item ledger
 * copy/conflict and v1/v2 sheet parsing.
 *
 * Run: `node --experimental-strip-types adopt.probe.ts` from `packages/fleet`.
 * HOME and scratch roots are set before importing path-bound modules.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "pi-fleet-adopt-probe-"));
process.env.HOME = join(scratch, "home");
process.env.PI_SUBAGENTS_TEMP_ROOT = join(scratch, "subagents");
process.env.XDG_STATE_HOME = join(scratch, "state");
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.PI_SUBAGENTS_TEMP_ROOT, { recursive: true });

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

interface BranchEntry {
	type?: string;
	customType?: string;
	data?: unknown;
	message?: { role?: string; toolName?: string; details?: unknown };
	id?: string;
	parentId?: string | null;
	timestamp?: string;
}

function makeSession(entries: BranchEntry[] = []) {
	const branch = [...entries];
	return {
		branch,
		getBranch(): Iterable<unknown> {
			return branch;
		},
		appendCustomEntry(customType: string, data: unknown): string {
			const id = `entry-${branch.length + 1}`;
			branch.push({
				type: "custom",
				customType,
				data,
				id,
				parentId: null,
				timestamp: new Date().toISOString(),
			});
			return id;
		},
		appendMessage(message: unknown): void {
			branch.push({ type: "message", message: message as Record<string, unknown> });
		},
	};
}

try {
	const board = await import("./board.ts");
	const items = await import("./items.ts");
	const adopt = await import("./adopt.ts");

	// ── board snapshot validation and seed payload ───────────────────────────
	console.log("board snapshot and seed");
	const sourceTasks = [
		{
			id: 1,
			subject: "alice: ship adoption",
			status: "in_progress",
			description: "working",
			activeForm: "shipping",
			owner: "alice",
			blockedBy: [0],
			metadata: { tag: "handoff" },
		},
		{ id: 2, subject: "bob: old work", status: "deleted" },
		{ id: 3, subject: "alice: done", status: "completed" },
	];
	const snapshot = board.parseBoardSnapshot({
		action: "update",
		params: { by: "fleet handoff" },
		tasks: sourceTasks,
		nextId: 4,
	});
	check(
		"parseBoardSnapshot keeps tasks including tombstones, nextId and metadata",
		snapshot !== null &&
			snapshot.tasks.length === 3 &&
			snapshot.tasks.some((t) => t.status === "deleted") &&
			snapshot.nextId === 4 &&
			snapshot.tasks[0].blockedBy?.[0] === 0 &&
			snapshot.tasks[0].metadata?.tag === "handoff",
		JSON.stringify(snapshot?.tasks.map((t) => `${t.id}:${t.status}`)),
	);
	check(
		"parseBoardSnapshot round-trips a valid snapshot",
		snapshot !== null &&
			JSON.stringify(board.parseBoardSnapshot(JSON.parse(JSON.stringify(snapshot)))) ===
				JSON.stringify(snapshot),
	);
	check(
		"parseBoardSnapshot rejects a malformed task status",
		board.parseBoardSnapshot({
			action: "update",
			params: {},
			tasks: [{ id: 1, subject: "x", status: "bogus" }],
			nextId: 2,
		}) === null,
	);
	check(
		"parseBoardSnapshot rejects a non-integer nextId",
		board.parseBoardSnapshot({
			action: "update",
			params: {},
			tasks: [],
			nextId: "3",
		}) === null,
	);

	const dest = makeSession();
	const meta = { predecessorSessionId: "pred-session", sheetFile: "sheet.json" };
	const firstSeed = snapshot
		? await board.seedBoard(dest, snapshot, meta)
		: { seeded: false, already: false, reason: "no snapshot" };
	check(
		"seedBoard appends one rpiv-todo-state custom entry",
		firstSeed.seeded &&
			dest.branch.length === 1 &&
			dest.branch[0].type === "custom" &&
			dest.branch[0].customType === "rpiv-todo-state",
		JSON.stringify(firstSeed),
	);
	const seededData = dest.branch[0]?.data as
		| { params?: Record<string, unknown>; tasks?: unknown[]; nextId?: number }
		| undefined;
	check(
		"seeded entry carries the adoption marker and snapshot",
		board.boardAdoptionPresent(dest, meta.sheetFile, meta.predecessorSessionId) &&
			seededData?.nextId === 4 &&
			seededData?.tasks?.length === 3 &&
			(seededData?.params?.fleetAdoption as { sheet?: string } | undefined)?.sheet === "sheet.json",
	);
	const secondSeed = snapshot
		? await board.seedBoard(dest, snapshot, meta)
		: { seeded: false, already: false, reason: "no snapshot" };
	check(
		"seedBoard is idempotent on retry",
		secondSeed.already && !secondSeed.seeded && dest.branch.length === 1,
		JSON.stringify(secondSeed),
	);
	const payload = snapshot ? board.boardSeedPayload(snapshot, meta) : null;
	check(
		"boardSeedPayload keeps params and adds fleetAdoption",
		payload !== null &&
			(payload.params as Record<string, unknown>).by === "fleet handoff" &&
			board.boardAdoptionPresent(
				makeSession([{ type: "custom", customType: "rpiv-todo-state", data: payload }]),
				meta.sheetFile,
				meta.predecessorSessionId,
			),
	);

	// ── board closure custom-entry format ────────────────────────────────────
	console.log("board closure entry format");
	const closureSession = makeSession();
	const closureDetails = {
		action: "update",
		params: { ids: [1], status: "completed", by: "fleet retirement" },
		tasks: [{ id: 1, subject: "alice: leftover [superseded by bob]", status: "completed" }],
		nextId: 2,
	};
	const wrote = board.appendBoardWrite(closureSession, closureDetails, {
		role: "toolResult",
		toolName: "todo",
		details: closureDetails,
	});
	check(
		"board closure writes a rpiv-todo-state custom entry, not a toolResult",
		wrote &&
			closureSession.branch.length === 1 &&
			closureSession.branch[0].type === "custom" &&
			closureSession.branch[0].customType === "rpiv-todo-state" &&
			closureSession.branch[0].data === closureDetails,
		JSON.stringify({
			wrote,
			entries: closureSession.branch.map((e) => `${e.type}:${e.customType ?? e.message?.role}`),
		}),
	);
	const legacySession = {
		getBranch: (): Iterable<unknown> => [],
		appendMessage(message: unknown): void {
			legacySession.message = message;
		},
		message: undefined as unknown,
	};
	const legacyWrote = board.appendBoardWrite(legacySession, closureDetails, {
		role: "toolResult",
		toolName: "todo",
		details: closureDetails,
	});
	check(
		"board closure falls back to toolResult only when appendCustomEntry is absent",
		legacyWrote &&
			(legacySession.message as { role?: string; toolName?: string } | undefined)?.role ===
				"toolResult" &&
			(legacySession.message as { toolName?: string } | undefined)?.toolName === "todo",
	);

	// ── item ledger snapshot and copy ────────────────────────────────────────
	console.log("item ledger copy");
	const added = items.addItem("pred-session", {
		text: "carry the ledger",
		scope: "fleet",
		worker: "alice",
		state: "live",
		claims: { owns: ["packages/fleet/**"], exclusive: ["build"] },
		provenance: "test",
	});
	items.updateItem("pred-session", added.id, { startedTurns: 2, requests: 1 });
	const ledgerSnapshot = items.snapshotLedger("pred-session");
	check(
		"snapshotLedger captures items, nextId and turn metrics",
		ledgerSnapshot.items.length === 1 &&
			ledgerSnapshot.nextId === 2 &&
			ledgerSnapshot.items[0].startedTurns === 2 &&
			ledgerSnapshot.items[0].requests === 1,
		JSON.stringify({ nextId: ledgerSnapshot.nextId, count: ledgerSnapshot.items.length }),
	);
	check(
		"parseLedgerSnapshot round-trips and rejects bad state",
		JSON.stringify(items.parseLedgerSnapshot(JSON.parse(JSON.stringify(ledgerSnapshot)))) ===
			JSON.stringify(ledgerSnapshot) &&
			items.parseLedgerSnapshot({
				nextId: 2,
				items: [{ ...ledgerSnapshot.items[0], state: "bogus" }],
			}) === null,
	);
	const copied = items.copyLedger("pred-session", "succ-session", ledgerSnapshot);
	const succLedger = items.loadLedger("succ-session");
	const predLedger = items.loadLedger("pred-session");
	check(
		"copyLedger writes items-<successor>.json and leaves the predecessor file intact",
		copied.ok &&
			copied.written &&
			succLedger.sessionId === "succ-session" &&
			succLedger.items.length === 1 &&
			predLedger.items.length === 1,
		JSON.stringify(copied),
	);
	const copiedAgain = items.copyLedger("pred-session", "succ-session", ledgerSnapshot);
	check(
		"copyLedger is idempotent for an identical destination",
		copiedAgain.ok && copiedAgain.already && !copiedAgain.written,
		JSON.stringify(copiedAgain),
	);
	items.addItem("succ-session", {
		text: "a conflicting local item",
		scope: "fleet",
		claims: { owns: ["tools/**"] },
	});
	const conflicted = items.copyLedger("pred-session", "succ-session", ledgerSnapshot);
	check(
		"copyLedger refuses a differing non-empty destination",
		!conflicted.ok && items.loadLedger("succ-session").items.length === 2,
		conflicted.ok ? "accepted" : conflicted.reason,
	);

	// ── sheet v1 compatibility and v2 validation ─────────────────────────────
	console.log("adoption sheet versions");
	const predecessor = {
		sessionId: "pred-session",
		sessionFile: "/tmp/pred-session.jsonl",
		pid: 1234,
		processStartIdentity: "linux:1",
		hostname: "host",
	};
	const v1Raw = {
		version: 1,
		writtenAt: 100,
		predecessor,
		crew: [],
	};
	const v1 = adopt.parseSheet(v1Raw);
	check(
		"v1 sheet parses with null carry data",
		v1 !== null && v1.version === 1 && v1.board === null && v1.items === null,
	);
	const v2Raw = {
		version: 2,
		writtenAt: 200,
		predecessor,
		crew: [],
		board: snapshot,
		items: ledgerSnapshot,
	};
	const v2 = adopt.parseSheet(v2Raw);
	check(
		"v2 sheet parses with board and item snapshots",
		v2 !== null && v2.version === 2 && v2.board?.nextId === 4 && v2.items?.nextId === 2,
	);
	check(
		"v2 sheet rejects a malformed board snapshot",
		adopt.parseSheet({
			...v2Raw,
			board: {
				action: "update",
				params: {},
				tasks: [{ id: 1, subject: "x", status: "bad" }],
				nextId: 2,
			},
		}) === null,
	);
	check(
		"v2 sheet rejects a malformed item snapshot",
		adopt.parseSheet({
			...v2Raw,
			items: {
				nextId: 2,
				items: [
					{
						id: "itm-1",
						text: "x",
						scope: "s",
						state: "gone",
						claims: { owns: [], exclusive: [] },
						createdAt: 1,
						updatedAt: 1,
					},
				],
			},
		}) === null,
	);
	const sheetPath = adopt.writeSheet(v2 as never);
	const readV2 = adopt.readSheetAt(sheetPath);
	check(
		"written v2 sheet reads back with carried data",
		!("error" in readV2) &&
			readV2.sheet.board?.tasks.length === 3 &&
			readV2.sheet.items?.items.length === 1,
	);
	const v1Path = join(adopt.ADOPT_DIR, "v1-sheet.json");
	mkdirSync(adopt.ADOPT_DIR, { recursive: true });
	writeFileSync(v1Path, JSON.stringify(v1Raw));
	const readV1 = adopt.readSheetAt(v1Path);
	check("readSheetAt accepts a v1 archive", !("error" in readV1) && readV1.sheet.version === 1);
	const v3Path = join(adopt.ADOPT_DIR, "v3-sheet.json");
	writeFileSync(v3Path, JSON.stringify({ ...v2Raw, version: 3 }));
	const readV3 = adopt.readSheetAt(v3Path);
	check(
		"readSheetAt rejects an unknown sheet version",
		"error" in readV3,
		"error" in readV3 ? readV3.error : "",
	);
	check(
		"written sheet JSON carries version 2",
		JSON.parse(readFileSync(sheetPath, "utf8")).version === 2,
	);

	// ── compact adopt report ─────────────────────────────────────────────────
	console.log("compact adopt report");
	const fullReport = {
		ok: true,
		action: "adopt",
		sheet: "/tmp/adopt/sheet.json",
		sheetVersion: 2,
		successorIdentity: "succ-session",
		pointer: { path: "/tmp/adopt/current.json", cleared: true, reason: "removed" },
		predecessor: { sessionId: "pred-session", sessionFile: "pred-file", liveness: "gone" },
		adopted: [
			{
				name: "alice",
				state: "live",
				asyncRunId: "run-live",
				disposition: "adopted-live",
				lastRun: { runId: "run-live", state: "running" },
			},
			{
				name: "bob",
				state: "completed",
				asyncRunId: "run-idle",
				disposition: "adopted-idle",
				lastRun: { runId: "run-idle", state: "complete" },
			},
			{
				name: "carol",
				state: "live",
				asyncRunId: "run-retry",
				disposition: "already-adopted",
			},
		],
		adoptionTransfer: { method: "adopt-session", predecessors: ["pred-session"] },
		carried: { board: "seeded", items: "copied" },
		reuse: [
			{
				name: "bob",
				reuseWindow: { decision: "warm", measured: "30s", window: "10m" },
				fingerprint: { decision: "match", detail: "long detail", observed: { runId: "run-idle" } },
				resume: "available",
			},
			{
				name: "dave",
				reuseWindow: { decision: "warm", measured: "20s", window: "10m" },
				fingerprint: { decision: "mismatch", detail: "cold", observed: { runId: "run-dave" } },
				resume: "REFUSED as cold",
			},
			{
				name: "erin",
				reuseWindow: { decision: "past-window", measured: "1h", window: "10m" },
				fingerprint: { decision: "unmeasured", detail: "none", observed: null },
				resume: "not attempted",
			},
		],
		unresolved: [{ name: "frank", asyncRunId: null, reason: "no run record" }],
		notice: "adopted by pointer",
		nextLegalActions: ["roster", "steer", "assign", "retire", "hire"],
	};
	const compact = adopt.compactAdoptionReport(fullReport);
	const compactReuse = compact.warmReusable as Array<{ name?: string }>;
	const compactLive = compact.adoptedLive as Array<{ name?: string }>;
	check(
		"compact adopt keeps sheet pointer, successor identity and carried summary",
		compact.detail === "summary" &&
			compact.sheet === fullReport.sheet &&
			compact.sheetVersion === 2 &&
			compact.successorIdentity === "succ-session" &&
			(compact.pointer as { cleared?: boolean } | undefined)?.cleared === true &&
			(compact.carried as { board?: string } | undefined)?.board === "seeded",
		JSON.stringify({ sheet: compact.sheet, detail: compact.detail }),
	);
	check(
		"compact adopt lists live workers and omits full roster/reuse arrays",
		compactLive.map((w) => w.name).join(",") === "alice,carol" &&
			!("adopted" in compact) &&
			!("reuse" in compact) &&
			!("adoptionTransfer" in compact),
		JSON.stringify(compactLive),
	);
	check(
		"compact adopt lists only warm reusable workers inside the reuse window",
		compactReuse.map((w) => w.name).join(",") === "bob",
		JSON.stringify(compactReuse),
	);
	check(
		"compact adopt puts unresolved crew in needsAttention",
		(compact.needsAttention as Array<{ name?: string; reason?: string }>)[0]?.name === "frank" &&
			(compact.counts as { warmReusable?: number }).warmReusable === 1,
		JSON.stringify(compact.needsAttention),
	);
	check(
		"compact adopt points at full detail and is smaller than the full report",
		String(compact.detailHint).includes('detail:"full"') &&
			JSON.stringify(compact).length < JSON.stringify(fullReport).length,
		`${JSON.stringify(compact).length} < ${JSON.stringify(fullReport).length}`,
	);

	console.log("");
	if (failures > 0) {
		console.error(`adopt probe failed: ${failures} of ${checks} checks`);
		process.exitCode = 1;
	} else {
		console.log(`adopt probe passed: ${checks} checks`);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
