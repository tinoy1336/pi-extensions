/**
 * fleet/board — the fleet's ONE write to the crew's todo board: closing the open
 * rows a retirement leaves behind.
 *
 * The board belongs to the workers, and a worker that has been retired can no
 * longer close its own rows. An open row left behind is not harmless: the board is
 * the at-a-glance state of the crew, so a row that stays pending for ever makes it
 * lie. Retirement therefore closes them — marked SUPERSEDED where another crew
 * member completed the same scope, and closed as an abandoned row otherwise,
 * because "someone else did it" and "it was dropped" are different facts.
 *
 * The write uses the SAME channel the crew already uses, never a second one. A
 * worker's mutation reaches this board through `todo_parent`, which records it by
 * appending a replay-compatible `rpiv-todo-state` custom entry to the foreman
 * session's branch and emitting `rpiv-todo:external-refresh`; the package's own
 * `replayFromBranch` is the authority for what the board holds. So: replay the
 * branch, apply the closure through the package's own PURE reducer, append the
 * same custom entry, emit the same refresh event. Closures use the custom entry
 * because replay treats custom entries as authoritative once any exists.
 *
 * In the OTHER direction the same rules answer the retire GUARD: a retirement is
 * refused while the worker still owns open rows, because closing them is exactly
 * what would hide the fact that the worker stopped with work unfinished. The guard
 * is a READ (`openRowsFor`) and runs before any reconciliation, so a refusal leaves
 * the board, the roster and the claim exactly as it found them.
 *
 * The rules are pure (`rowWorker`, `sameScope`, `openRowsOf`, `planClosures`,
 * `closedSubject`, `closedDescription`) and take every input as an argument; only
 * `openRowsFor` and `closeRetiredWorkerRows` touch the session manager.
 */

import { globOverlap, optionalNeighbour } from "@tinoy/pi-ext-lib";

/** The board's optional neighbour: its PURE reducer and its branch replay. */
const RPIV = "@juicesharp/rpiv-todo";
/** The board state the neighbour's own replay and reducer pass around. */
interface RpivState {
	tasks?: unknown;
	nextId?: unknown;
}
type RpivReplay = (input: { sessionManager: unknown }) => RpivState;
type RpivApply = (
	state: unknown,
	op: string,
	patch: Record<string, unknown>,
) => { op: { kind: string; message?: string }; state: RpivState };
interface RpivBoard {
	replayFromBranch: RpivReplay;
	applyTaskMutation: RpivApply;
}
let board: RpivBoard | null = null;
let warming: Promise<boolean> | null = null;

/**
 * Resolve the board's neighbour once, at CALL time. A static import would stop pi-fleet
 * loading at all on a machine without @juicesharp/rpiv-todo, and resolving at module scope
 * would put the work in the load path (R1). Both modules come from ONE guarded resolution,
 * so an absent package produces exactly one report rather than one per module.
 */
export function warmBoard(): Promise<boolean> {
	warming ??= (async () => {
		const rpiv = await optionalNeighbour(
			RPIV,
			async () => {
				const [replay, reducer] = await Promise.all([
					import("@juicesharp/rpiv-todo/state/replay.js"),
					import("@juicesharp/rpiv-todo/state/state-reducer.js"),
				]);
				return {
					replayFromBranch: replay.replayFromBranch,
					applyTaskMutation: reducer.applyTaskMutation,
				};
			},
			{
				source: "fleet",
				effect: "the board cannot be read or written, so the crew's row closures stay unapplied",
				hint: "pi install npm:@juicesharp/rpiv-todo",
			},
		);
		if (rpiv) {
			board = {
				replayFromBranch: rpiv.replayFromBranch as RpivReplay,
				applyTaskMutation: rpiv.applyTaskMutation as RpivApply,
			};
		}
		return board !== null;
	})();
	return warming;
}

/** A board row as the branch holds it — the package's own task shape, read back
 *  through `replayFromBranch`. */
export interface BoardRow {
	id: number;
	subject: string;
	status: string;
	description?: string;
}

/** The statuses a row is still OPEN in — the same two the package counts as
 *  active, so "open" means one thing on this board. `deleted` is terminal there
 *  and is not reached from here. */
export const OPEN_STATUSES: readonly string[] = ["pending", "in_progress"];

/** The closure markers. They live in the SUBJECT because that is what the compact
 *  board view renders, so the fact is legible without opening the row. */
export const SUPERSEDED_MARK = "[superseded by ";
export const ABANDONED_MARK = "[abandoned: ";

/** The refresh channel `todo_parent` emits on after every branch write. */
export const REFRESH_CHANNEL = "rpiv-todo:external-refresh";

/** What a row can be attributed to, and what a scope match compares. `authored`
 *  is the fleet's own record of the scope and paths a worker declared. */
export interface CrewPeer {
	name: string;
	scope: string;
	authored: string[];
}

// ── Pure: attribution ──

/**
 * The worker a row's subject attributes it to. The crew's convention is
 * `<name>: <imperative subject>` and NOTHING else counts as an attribution: a
 * subject without that prefix belongs to no worker with confidence, and guessing
 * would put a false owner on the board.
 */
export function rowWorker(subject: unknown): string | null {
	if (typeof subject !== "string") return null;
	const found = /^([a-z][a-z0-9-]*):/.exec(subject.trim());
	return found === null ? null : found[1];
}

/** True when the row already carries a closure marker, so a row reopened by hand
 *  never collects a second one. */
export function markedClosed(subject: string): boolean {
	return subject.includes(SUPERSEDED_MARK) || subject.includes(ABANDONED_MARK);
}

/** A row that is still open and attributable to one worker — what the retire
 *  guard refuses on. */
export interface OpenRow {
	id: number;
	subject: string;
	status: string;
}

/**
 * The rows one worker still owns open. Both halves are the rules above: OPEN means
 * the same two statuses the package counts as active, and attribution is the same
 * `<name>:` subject prefix the closure uses, so the guard and the closure can never
 * disagree about which rows are whose.
 *
 * A row this cannot attribute — no prefix, or a prefix naming somebody else — is
 * NOT this worker's row and never blocks its retirement: refusing on a row the
 * board does not attribute would block a legitimate retirement, and the board's
 * own convention (`<name>: <imperative subject>`, written by the worker when it
 * creates the row) is what makes the read sound.
 */
export function openRowsOf(rows: BoardRow[], worker: string): OpenRow[] {
	return rows
		.filter((row) => OPEN_STATUSES.includes(row.status) && rowWorker(row.subject) === worker)
		.map((row) => ({ id: row.id, subject: row.subject, status: row.status }));
}

/**
 * The retire guard's read: this session's board, and the open rows one worker still
 * owns on it. Read-only — it replays the branch and writes nothing, neither to the
 * board nor anywhere else, so a refusal leaves the session exactly as it found it.
 */
export async function rowsFor(session: BoardSession, worker: string): Promise<BoardRow[]> {
	// Await the resolution rather than reading the module handle: the handle is assigned
	// only when the neighbour's import chain settles, so a read taken first sees null and
	// would report a board with no rows while the package is present.
	if (!(await warmBoard()) || !board) return [];
	const state = board.replayFromBranch({ sessionManager: session });
	return ((state.tasks ?? []) as BoardRow[]).filter((row) => rowWorker(row.subject) === worker);
}

export async function openRowsFor(session: BoardSession, worker: string): Promise<OpenRow[]> {
	return openRowsOf(await rowsFor(session, worker), worker);
}

// ── Pure: the scope match ──

/**
 * Two crew members cover the same scope when their declared slice is the same
 * one: the scope strings are identical, or a declared claim of one overlaps a
 * declared claim of the other under the SAME overlap rule the claim guards use
 * (`globOverlap` in `@tinoy/pi-ext-lib`) — the replacement hired for a retired worker's heap
 * carries that worker's scope, and a scope declared as a path family is the same
 * slice whether or not the words match.
 *
 * An empty declaration matches nothing. A worker that declared no scope supplies
 * no evidence, and supersession is a claim about who did what: it is never made
 * on an empty comparison.
 */
export function sameScope(a: CrewPeer, b: CrewPeer): boolean {
	const left = a.scope.trim();
	const right = b.scope.trim();
	if (left !== "" && left === right) return true;
	for (const x of a.authored) {
		for (const y of b.authored) {
			const p = x.trim();
			const q = y.trim();
			if (p !== "" && q !== "" && globOverlap(p, q)) return true;
		}
	}
	return false;
}

// ── Pure: the plan ──

export type RowOutcome = "superseded" | "abandoned";

export interface RowPlan {
	id: number;
	subject: string;
	outcome: RowOutcome;
	/** The crew member who completed the same scope; null on an abandoned row. */
	by: string | null;
	/** The completed row the supersession rests on. */
	evidence: { id: number; subject: string } | null;
	/** Why this outcome, in the report's own words. */
	why: string;
}

export interface RowSkip {
	id: number;
	subject: string;
	why: string;
}

export interface BoardPlan {
	close: RowPlan[];
	skip: RowSkip[];
}

/**
 * Which of the board's rows this retirement closes, and how. Only the RETIRING
 * worker's own open rows are eligible: a completed row is never touched, and a row
 * that belongs to another worker is never touched. Attribution is by the crew's
 * own `<name>:` prefix, so a row that carries no prefix, or one that names
 * something which is not a crew member of this session, is left alone and logged
 * rather than guessed at.
 */
export function planClosures(rows: BoardRow[], retiring: CrewPeer, crew: CrewPeer[]): BoardPlan {
	const close: RowPlan[] = [];
	const skip: RowSkip[] = [];
	const peers = crew.filter((c) => c.name !== retiring.name);
	// Which crew member covers this scope is a fact about the CREW, so it is
	// settled once, not per row. More than one candidate is ambiguity, and
	// ambiguity closes the row without claiming supersession: a wrong
	// "superseded" is a false statement about who did what.
	const candidates = peers.filter((p) => sameScope(retiring, p));
	const by = candidates.length === 1 ? candidates[0] : null;
	const ambiguous = candidates.length > 1 ? candidates.map((p) => p.name).join(", ") : null;

	for (const row of rows) {
		const owner = rowWorker(row.subject);
		if (!OPEN_STATUSES.includes(row.status)) {
			skip.push({
				id: row.id,
				subject: row.subject,
				why: `already ${row.status} — a closed row is never touched`,
			});
			continue;
		}
		if (owner === null) {
			skip.push({
				id: row.id,
				subject: row.subject,
				why: "no `<name>:` prefix in the subject, so the row cannot be attributed to a worker",
			});
			continue;
		}
		if (owner !== retiring.name) {
			skip.push({
				id: row.id,
				subject: row.subject,
				why: crew.some((c) => c.name === owner)
					? `belongs to ${owner}, who is not the retiring worker`
					: `names '${owner}', which is not a crew member of this session — attribution would be a guess`,
			});
			continue;
		}
		if (markedClosed(row.subject)) {
			skip.push({ id: row.id, subject: row.subject, why: "already carries a closure marker" });
			continue;
		}
		if (by === null) {
			close.push({
				id: row.id,
				subject: row.subject,
				outcome: "abandoned",
				by: null,
				evidence: null,
				why:
					ambiguous === null
						? `no other crew member covers ${retiring.name}'s scope, so no one is recorded as having done it`
						: `more than one crew member covers this scope (${ambiguous}), so which of them did it cannot be said`,
			});
			continue;
		}
		const evidence =
			rows
				.filter((r) => r.status === "completed" && rowWorker(r.subject) === by.name)
				.sort((a, b) => a.id - b.id)[0] ?? null;
		if (evidence === null) {
			close.push({
				id: row.id,
				subject: row.subject,
				outcome: "abandoned",
				by: null,
				evidence: null,
				why: `${by.name} covers the same scope but has completed no board row, so nothing says this work was done`,
			});
			continue;
		}
		close.push({
			id: row.id,
			subject: row.subject,
			outcome: "superseded",
			by: by.name,
			evidence: { id: evidence.id, subject: evidence.subject },
			why: `${by.name} covers ${retiring.name}'s scope and completed row #${evidence.id}`,
		});
	}
	return { close, skip };
}

/** The subject a closed row carries. */
export function closedSubject(row: BoardRow, plan: RowPlan, retiring: CrewPeer): string {
	return plan.outcome === "superseded"
		? `${row.subject} ${SUPERSEDED_MARK}${plan.by}]`
		: `${row.subject} ${ABANDONED_MARK}${retiring.name} retired]`;
}

/** The row's description with the closure note appended. The worker's own note is
 *  kept, never replaced: the row is closed, not rewritten. */
export function closedDescription(row: BoardRow, plan: RowPlan, retiring: CrewPeer): string {
	const note =
		plan.outcome === "superseded"
			? `closed when ${retiring.name} was retired: ${plan.by} had already completed the same scope (row #${plan.evidence?.id} "${plan.evidence?.subject}").`
			: `closed when ${retiring.name} was retired: no other crew member completed this scope, so the row closed without being done.`;
	const existing = typeof row.description === "string" ? row.description.trim() : "";
	return existing === "" ? note : `${existing}\n${note}`;
}

// ── I/O: the branch write ──

/** The session-manager surface this module needs: branch replay plus the custom
 *  entry and toolResult seams `todo_parent` and pi sessions already provide. */
export interface BoardSession {
	getBranch(): Iterable<unknown>;
	appendCustomEntry?(customType: string, data: unknown): string | undefined;
	appendMessage?(message: unknown): void;
}

/** rpiv-todo's persisted snapshot custom entry type. */
export const STATE_ENTRY_TYPE = "rpiv-todo-state";
/** The marker inside an adoption-seeded snapshot's params, used to detect a
 *  retried adoption without duplicating the board. */
export const ADOPTION_PARAM_KEY = "fleetAdoption";

/** One persisted rpiv-todo task, validated in the same shape its replay reads. */
export interface BoardTask {
	id: number;
	subject: string;
	status: string;
	description?: string;
	activeForm?: string;
	owner?: string;
	blockedBy?: number[];
	metadata?: Record<string, unknown>;
}

/** The complete board snapshot carried in an adoption sheet. */
export interface BoardSnapshot {
	action: string;
	params: Record<string, unknown>;
	tasks: BoardTask[];
	nextId: number;
}

const BOARD_STATUSES: readonly string[] = ["pending", "in_progress", "completed", "deleted"];

function cleanBoardTask(raw: unknown): BoardTask | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const t = raw as Record<string, unknown>;
	if (
		!Number.isSafeInteger(t.id) ||
		typeof t.subject !== "string" ||
		typeof t.status !== "string" ||
		!BOARD_STATUSES.includes(t.status)
	)
		return null;
	if (t.description !== undefined && typeof t.description !== "string") return null;
	if (t.activeForm !== undefined && typeof t.activeForm !== "string") return null;
	if (t.owner !== undefined && typeof t.owner !== "string") return null;
	if (
		t.blockedBy !== undefined &&
		(!Array.isArray(t.blockedBy) || !t.blockedBy.every((id) => Number.isSafeInteger(id)))
	)
		return null;
	if (
		t.metadata !== undefined &&
		(!t.metadata || typeof t.metadata !== "object" || Array.isArray(t.metadata))
	)
		return null;
	return {
		id: t.id as number,
		subject: t.subject,
		status: t.status,
		...(t.description !== undefined ? { description: t.description as string } : {}),
		...(t.activeForm !== undefined ? { activeForm: t.activeForm as string } : {}),
		...(t.owner !== undefined ? { owner: t.owner as string } : {}),
		...(t.blockedBy !== undefined ? { blockedBy: [...(t.blockedBy as number[])] } : {}),
		...(t.metadata !== undefined
			? { metadata: { ...(t.metadata as Record<string, unknown>) } }
			: {}),
	};
}

/** Validate a board snapshot carried by a sheet. Malformed tasks or nextId make
 *  the snapshot invalid rather than being silently dropped. */
export function parseBoardSnapshot(raw: unknown): BoardSnapshot | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	if (!Array.isArray(r.tasks) || !Number.isSafeInteger(r.nextId)) return null;
	const tasks: BoardTask[] = [];
	for (const item of r.tasks) {
		const task = cleanBoardTask(item);
		if (!task) return null;
		tasks.push(task);
	}
	const action = typeof r.action === "string" && r.action.trim() ? r.action.trim() : "update";
	const params =
		r.params && typeof r.params === "object" && !Array.isArray(r.params)
			? { ...(r.params as Record<string, unknown>) }
			: {};
	return { action, params, tasks, nextId: r.nextId as number };
}

/** Replay this session's branch into a complete snapshot, tombstones and nextId
 *  included. Null when rpiv-todo is not installed. */
export async function snapshotBoard(session: BoardSession): Promise<BoardSnapshot | null> {
	if (!(await warmBoard()) || !board) return null;
	const state = board.replayFromBranch({ sessionManager: session });
	const tasks: BoardTask[] = [];
	for (const raw of (state.tasks ?? []) as unknown[]) {
		const task = cleanBoardTask(raw);
		if (task) tasks.push(task);
	}
	const nextId =
		typeof state.nextId === "number" && Number.isSafeInteger(state.nextId)
			? state.nextId
			: tasks.reduce((max, task) => Math.max(max, task.id), 0) + 1;
	return { action: "update", params: { by: "fleet handoff" }, tasks, nextId };
}

/** True when this branch already carries an adoption-seeded board snapshot for
 *  the named sheet and predecessor, so a retried adopt does not append a second. */
export function boardAdoptionPresent(
	session: BoardSession,
	sheetFile: string,
	predecessorSessionId: string,
): boolean {
	for (const entry of session.getBranch() ?? []) {
		const e = entry as {
			type?: string;
			customType?: string;
			data?: { params?: Record<string, unknown> };
		};
		if (e.type !== "custom" || e.customType !== STATE_ENTRY_TYPE) continue;
		const mark = e.data?.params?.[ADOPTION_PARAM_KEY] as
			| { sheet?: unknown; predecessor?: unknown }
			| undefined;
		if (mark?.sheet === sheetFile && mark?.predecessor === predecessorSessionId) return true;
	}
	return false;
}

export interface SeedBoardResult {
	seeded: boolean;
	already: boolean;
	reason?: string;
}

/** The replay-compatible custom-entry payload for an adopted board snapshot;
 *  the adoption marker in params makes a crash retry detect the seeded board. */
export function boardSeedPayload(
	snapshot: BoardSnapshot,
	meta: { predecessorSessionId: string; sheetFile: string },
): Record<string, unknown> {
	return {
		action: snapshot.action,
		params: {
			...snapshot.params,
			[ADOPTION_PARAM_KEY]: {
				predecessor: meta.predecessorSessionId,
				sheet: meta.sheetFile,
			},
		},
		tasks: snapshot.tasks,
		nextId: snapshot.nextId,
	};
}

/** Append one replay-compatible rpiv-todo-state custom entry carrying the adopted
 *  snapshot. The marker in params makes a crash-retry idempotent. */
export async function seedBoard(
	session: BoardSession,
	snapshot: BoardSnapshot,
	meta: { predecessorSessionId: string; sheetFile: string },
): Promise<SeedBoardResult> {
	if (snapshot.tasks.length === 0 && snapshot.nextId <= 1) {
		return { seeded: false, already: false };
	}
	if (boardAdoptionPresent(session, meta.sheetFile, meta.predecessorSessionId)) {
		return { seeded: false, already: true };
	}
	if (typeof session.appendCustomEntry !== "function") {
		return {
			seeded: false,
			already: false,
			reason:
				"this session manager has no appendCustomEntry: the carried board snapshot cannot be seeded",
		};
	}
	session.appendCustomEntry(STATE_ENTRY_TYPE, boardSeedPayload(snapshot, meta));
	return { seeded: true, already: false };
}

export function appendBoardWrite(
	session: BoardSession,
	details: Record<string, unknown>,
	fallback: unknown,
): boolean {
	if (typeof session.appendCustomEntry === "function") {
		session.appendCustomEntry(STATE_ENTRY_TYPE, details);
		return true;
	}
	if (typeof session.appendMessage === "function") {
		session.appendMessage(fallback);
		return true;
	}
	return false;
}

export interface BoardCtx {
	session: BoardSession;
	/** The session whose board this is — the refresh event names it, so a peer
	 *  process's board is never moved. */
	sid: string;
	/** The whole crew, as declared. */
	crew: CrewPeer[];
	emit?: (channel: string, payload: unknown) => void;
}

export interface BoardReport {
	closed: Array<{
		id: number;
		subject: string;
		outcome: RowOutcome;
		by: string | null;
		why: string;
	}>;
	untouched: RowSkip[];
	/** Rows the reducer refused, left open. */
	refused: string[];
	appended: boolean;
	refreshed: boolean;
}

/**
 * Close the retiring worker's open rows on this session's board — durable on the
 * branch first, then the live-view refresh. A row that the reducer refuses stays
 * open and is reported; nothing is ever silently dropped, and a failed append
 * leaves the report saying the rows are still open.
 */
export async function closeRetiredWorkerRows(
	retiring: CrewPeer,
	ctx: BoardCtx,
): Promise<BoardReport> {
	// Resolve before deciding anything: the handle is null until the neighbour's import
	// chain settles, and reading it first made a present package report itself missing.
	const warmed = await warmBoard();
	const api = warmed ? board : null;
	if (!api) {
		return {
			closed: [],
			untouched: [],
			refused: [
				`the board needs ${RPIV}, which is not installed: ${retiring.name}'s rows stay open`,
			],
			appended: false,
			refreshed: false,
		};
	}
	const state = api.replayFromBranch({ sessionManager: ctx.session });
	const rows = (state.tasks ?? []) as BoardRow[];
	const plan = planClosures(rows, retiring, ctx.crew);
	const report: BoardReport = {
		closed: [],
		untouched: plan.skip,
		refused: [],
		appended: false,
		refreshed: false,
	};
	if (plan.close.length === 0) return report;

	let next = state;
	for (const item of plan.close) {
		const row = rows.find((r) => r.id === item.id);
		if (row === undefined) continue;
		const result = api.applyTaskMutation(next, "update", {
			id: item.id,
			status: "completed",
			subject: closedSubject(row, item, retiring),
			description: closedDescription(row, item, retiring),
		});
		if (result.op.kind === "error") {
			report.refused.push(`#${item.id} left open: ${result.op.message}`);
			continue;
		}
		next = result.state;
		report.closed.push({
			id: item.id,
			subject: item.subject,
			outcome: item.outcome,
			by: item.by,
			why: item.why,
		});
	}
	if (report.closed.length === 0) return report;

	// The durable record: one replay-compatible `rpiv-todo-state` custom entry
	// carrying the accumulated board. rpiv-todo replay prefers custom entries over
	// toolResult snapshots once any exists, so closures use the same seam as adopt.
	const details = {
		action: "update",
		params: { ids: report.closed.map((c) => c.id), status: "completed", by: "fleet retirement" },
		tasks: next.tasks,
		nextId: next.nextId,
	};
	try {
		report.appended = appendBoardWrite(ctx.session, details, {
			role: "toolResult",
			toolCallId: `fleet-board-${Date.now()}-${process.pid}`,
			toolName: "todo",
			content: [{ type: "text", text: "fleet retirement closed the retiring worker's board rows" }],
			details,
			isError: false,
			timestamp: Date.now(),
		});
	} catch {
		/* the report says whether the durable write landed */
	}
	if (report.appended) {
		try {
			ctx.emit?.(REFRESH_CHANNEL, { sid: ctx.sid });
			report.refreshed = true;
		} catch {
			/* a refresh fault must never fail a retirement */
		}
	}
	return report;
}

export interface CompletionReport {
	closed: Array<{ id: number; subject: string; reportPath: string | null }>;
	untouched: RowSkip[];
	refused: string[];
	appended: boolean;
	refreshed: boolean;
}

/** Close the open rows a worker left behind when its run COMPLETED successfully.
 *  The row keeps its subject and becomes completed, with the artifact path recorded
 *  in the description; no supersession claim is invented. */
export async function closeCompletedWorkerRows(
	worker: { name: string; reportPath?: string | null },
	ctx: BoardCtx,
): Promise<CompletionReport> {
	const warmed = await warmBoard();
	const api = warmed ? board : null;
	if (!api) {
		return {
			closed: [],
			untouched: [],
			refused: [`the board needs ${RPIV}, which is not installed: ${worker.name}'s rows stay open`],
			appended: false,
			refreshed: false,
		};
	}
	const state = api.replayFromBranch({ sessionManager: ctx.session });
	const rows = (state.tasks ?? []) as BoardRow[];
	const report: CompletionReport = {
		closed: [],
		untouched: [],
		refused: [],
		appended: false,
		refreshed: false,
	};
	const open = rows.filter(
		(row) =>
			OPEN_STATUSES.includes(row.status) &&
			rowWorker(row.subject) === worker.name &&
			!markedClosed(row.subject),
	);
	for (const row of rows) {
		if (
			OPEN_STATUSES.includes(row.status) &&
			rowWorker(row.subject) === worker.name &&
			!open.includes(row)
		) {
			report.untouched.push({
				id: row.id,
				subject: row.subject,
				why: "already carries a closure marker",
			});
		}
	}
	if (open.length === 0) return report;
	let next = state;
	const artifact = worker.reportPath?.trim() || null;
	for (const row of open) {
		const note = artifact
			? `closed when ${worker.name}'s run completed: artifact ${artifact}.`
			: `closed when ${worker.name}'s run completed with no artifact path recorded.`;
		const existing = typeof row.description === "string" ? row.description.trim() : "";
		const description = existing === "" ? note : `${existing}\n${note}`;
		const result = api.applyTaskMutation(next, "update", {
			id: row.id,
			status: "completed",
			description,
		});
		if (result.op.kind === "error") {
			report.refused.push(`#${row.id} left open: ${result.op.message}`);
			continue;
		}
		next = result.state;
		report.closed.push({ id: row.id, subject: row.subject, reportPath: artifact });
	}
	if (report.closed.length === 0) return report;
	const details = {
		action: "update",
		params: {
			ids: report.closed.map((c) => c.id),
			status: "completed",
			by: `fleet completion (${worker.name})`,
		},
		tasks: next.tasks,
		nextId: next.nextId,
	};
	try {
		report.appended = appendBoardWrite(ctx.session, details, {
			role: "toolResult",
			toolCallId: `fleet-complete-${Date.now()}-${process.pid}`,
			toolName: "todo",
			content: [{ type: "text", text: "fleet closed stale board rows after the worker completed" }],
			details,
			isError: false,
			timestamp: Date.now(),
		});
	} catch {
		/* the report says whether the durable write landed */
	}
	if (report.appended) {
		try {
			ctx.emit?.(REFRESH_CHANNEL, { sid: ctx.sid });
			report.refreshed = true;
		} catch {
			/* a refresh fault must never fail a completion */
		}
	}
	return report;
}

export function renderCompletion(report: CompletionReport): Record<string, unknown> {
	return {
		closed: report.closed.map(
			(c) =>
				`#${c.id} "${c.subject}" — completed with run${c.reportPath ? ` (${c.reportPath})` : ""}`,
		),
		...(report.untouched.length
			? { untouched: report.untouched.map((s) => `#${s.id} left as-is: ${s.why}`) }
			: {}),
		...(report.refused.length ? { refused: report.refused } : {}),
		board: report.appended
			? report.refreshed
				? "closed on the session branch and the live board was refreshed"
				: "closed on the session branch; the live-view refresh could not be emitted"
			: "NOT closed: the branch append failed, so these rows are still open",
	};
}

/** The report as a tool result carries it: one bounded line per row. */
export function render(report: BoardReport): Record<string, unknown> {
	const capped = (lines: string[], what: string): string[] =>
		lines.length <= 8 ? lines : [...lines.slice(0, 8), `…(+${lines.length - 8} more ${what})`];
	return {
		closed: report.closed.map((c) =>
			c.outcome === "superseded"
				? `#${c.id} "${c.subject}" — SUPERSEDED by ${c.by} (${c.why})`
				: `#${c.id} "${c.subject}" — closed, not done (${c.why})`,
		),
		untouched: capped(
			report.untouched.map((s) => `#${s.id} "${s.subject}" left as-is: ${s.why}`),
			"left as-is",
		),
		...(report.refused.length ? { refused: report.refused } : {}),
		board:
			report.closed.length === 0
				? "nothing to close"
				: report.appended
					? report.refreshed
						? "closed on the session branch and the live board was refreshed"
						: "closed on the session branch; the live-view refresh could not be emitted"
					: "NOT closed: the branch append failed, so these rows are still open",
	};
}
