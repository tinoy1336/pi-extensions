/**
 * write.probe — the executable probe for io-guard's write path.
 *
 * Run: `node --experimental-strip-types write.probe.ts` from `packages/io-guard`.
 *
 * The guard runs as pi hooks, so the probe drives the real extension through a
 * recorder that stands in for the API and invokes each event in pi's order
 * (`tool_call`, `tool_result`, `tool_execution_end`, `session_shutdown`). HOME,
 * XDG paths and the working directory all point into a fresh scratch tree before
 * the module is imported, and a real claim record plus real flock locks are used,
 * so nothing reads or writes the machine's own agent tree or shared services.
 *
 * Cases: anchored edits require no prior trusted record while whole-file writes
 * still require one and detect external change; an own in-flight lock refuses
 * without parking while a foreign holder parks with its owner named; a call that
 * is blocked or aborted without a tool_result releases its lock on
 * tool_execution_end, and shutdown releases the rest; parked proposals record
 * merged, conflicted and expired outcomes that reach both the worker and
 * io_status inspect.
 */
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "pi-io-guard-write-probe-"));
const home = join(scratch, "home");
const runtime = join(scratch, "runtime");
const work = join(scratch, "work");
mkdirSync(home, { recursive: true });
mkdirSync(runtime, { recursive: true });
mkdirSync(work, { recursive: true });

process.env.HOME = home;
process.env.XDG_RUNTIME_DIR = runtime;
process.env.XDG_CONFIG_HOME = join(scratch, "xdg-config");
process.env.XDG_STATE_HOME = join(scratch, "xdg-state");
process.env.XDG_DATA_HOME = join(scratch, "xdg-data");
process.env.XDG_CACHE_HOME = join(scratch, "xdg-cache");
const WORKER = "probe-worker";
const BINDING = JSON.stringify({
	"fleet/1": { worker: WORKER, scope: "probe", owns: ["**"], exclusive: [] },
});
process.env.PI_SUBAGENT_CHILD = "1";
process.env.PI_SUBAGENT_EXTENSION_BINDINGS = BINDING;
process.env.PI_SESSION_ID = "probe";
process.chdir(work);

const { default: ioGuard } = await import("./index.ts");
const { buildRootPath, ioRoot, writeClaim } = await import("./claims.ts");
const { readHolder, release, tryAcquire, tryAcquireWithGrace } = await import("./locks.ts");
const { listAllOutcomes, listPending, park, pendingPath } = await import("./pend.ts");
const { pruneBuildRoot, reap } = await import("./reap.ts");
const { hashOf } = await import("./versions.ts");

const root = ioRoot();
writeClaim(
	root,
	{ worker: WORKER, sessionId: "probe", scope: "probe", owns: ["**"], exclusive: [] },
	0,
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Handler = (event: unknown, ctx?: unknown) => unknown;
interface ToolDef {
	execute: (
		id: string,
		params: Record<string, unknown>,
	) => Promise<{ content?: Array<{ text?: string }> }>;
}
interface Recorder {
	api: Record<string, unknown>;
	handlers: Map<string, Handler[]>;
	tools: Map<string, ToolDef>;
}

function recorder(): Recorder {
	const handlers = new Map<string, Handler[]>();
	const tools = new Map<string, ToolDef>();
	const api = {
		on(name: string, handler: Handler) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
			return () => {};
		},
		registerTool(definition: ToolDef & { name: string }) {
			tools.set(definition.name, definition);
		},
		registerCommand() {},
		registerShortcut() {},
		registerFlag() {},
		getFlag: () => false,
		getActiveTools: () => [],
		setActiveTools() {},
		appendEntry() {},
		events: { on() {}, emit() {} },
	};
	return { api, handlers, tools };
}

const worker = recorder();
ioGuard(worker.api as never);

async function fire(rec: Recorder, name: string, event: unknown): Promise<unknown> {
	let last: unknown;
	for (const handler of rec.handlers.get(name) ?? []) {
		const result = await handler(event, {});
		if (result !== undefined) last = result;
	}
	return last;
}

type BlockResult = { block?: boolean; reason?: string } | undefined;

async function toolCall(
	rec: Recorder,
	toolName: string,
	toolCallId: string,
	input: Record<string, unknown>,
): Promise<BlockResult> {
	return (await fire(rec, "tool_call", {
		type: "tool_call",
		toolName,
		toolCallId,
		input,
	})) as BlockResult;
}

let sequence = 0;
async function fullRead(path: string): Promise<void> {
	const id = `read-${++sequence}`;
	const blocked = await toolCall(worker, "read", id, { path });
	if (blocked?.block) throw new Error(`probe read refused: ${blocked.reason}`);
	const content = readFileSync(path, "utf8");
	await fire(worker, "tool_result", {
		type: "tool_result",
		toolName: "read",
		toolCallId: id,
		input: { path },
		content: [{ type: "text", text: content }],
		isError: false,
		details: {},
	});
}

async function startWrite(
	toolName: "write" | "edit",
	path: string,
	id: string,
	input: Record<string, unknown>,
): Promise<{ blocked: boolean; reason: string }> {
	const result = await toolCall(worker, toolName, id, { path, ...input });
	return { blocked: result?.block === true, reason: result?.reason ?? "" };
}

async function finishWrite(
	toolName: "write" | "edit",
	path: string,
	id: string,
	isError = false,
): Promise<string> {
	const result = (await fire(worker, "tool_result", {
		type: "tool_result",
		toolName,
		toolCallId: id,
		input: { path },
		content: [{ type: "text", text: "done" }],
		isError,
		details: undefined,
	})) as { content?: Array<{ text?: string }> } | undefined;
	return (result?.content ?? []).map((c) => c.text ?? "").join("\n");
}

function pendingFor(path: string) {
	return listPending(root, path);
}

function outcomesFor(path: string) {
	return listAllOutcomes(root).filter((o) => o.path === path);
}

// ── anchored edits and trusted versions ─────────────────────────────────────
console.log("anchored edits and trusted versions");
const anchors = join(work, "anchors.txt");
writeFileSync(anchors, "alpha\nbeta\ngamma\n");
const firstEdit = await startWrite("edit", anchors, "edit-1", {
	oldText: "beta\n",
	newText: "BETA\n",
});
check("an anchored edit is allowed without any trusted version record", !firstEdit.blocked);
if (!firstEdit.blocked) {
	writeFileSync(anchors, "alpha\nBETA\ngamma\n");
	await finishWrite("edit", anchors, "edit-1");
}
const missingAnchor = await startWrite("edit", anchors, "edit-2", {
	oldText: "not-in-file\n",
	newText: "x\n",
});
check(
	"a missing anchor is refused with re-read guidance",
	missingAnchor.blocked &&
		missingAnchor.reason.includes("anchor is no longer present") &&
		missingAnchor.reason.includes("re-read"),
	missingAnchor.reason.slice(0, 90),
);
await sleep(250);
writeFileSync(anchors, "alpha\nBETA\ngamma\ndelta\n");
const disjoint = await startWrite("edit", anchors, "edit-3", {
	oldText: "alpha\n",
	newText: "ALPHA\n",
});
check("an anchored edit still applies after an external edit to another region", !disjoint.blocked);
if (!disjoint.blocked) {
	writeFileSync(anchors, "ALPHA\nBETA\ngamma\ndelta\n");
	await finishWrite("edit", anchors, "edit-3");
}

const untrusted = join(work, "untrusted.txt");
writeFileSync(untrusted, "v1\n");
const noTrusted = await startWrite("write", untrusted, "write-no-trust", { content: "v2\n" });
check(
	"a whole-file write without a trusted read is refused and says to read",
	noTrusted.blocked &&
		noTrusted.reason.includes("no trusted version") &&
		noTrusted.reason.includes("read"),
	noTrusted.reason.slice(0, 90),
);
check("a version refusal takes no lock", readHolder(root, untrusted) === null);
check("a version refusal parks nothing", pendingFor(untrusted).length === 0);

const trusted = join(work, "trusted.txt");
writeFileSync(trusted, "v1\n");
await fullRead(trusted);
const allowedWrite = await startWrite("write", trusted, "write-1", { content: "v2\n" });
check("a whole-file write after a trusted full read is allowed", !allowedWrite.blocked);
if (!allowedWrite.blocked) {
	writeFileSync(trusted, "v2\n");
	await finishWrite("write", trusted, "write-1");
}
await sleep(200);
writeFileSync(trusted, "v3-external\n");
const stale = await startWrite("write", trusted, "write-2", { content: "v4\n" });
check(
	"a whole-file write after an external change is refused as stale",
	stale.blocked &&
		stale.reason.includes("changed since you read it") &&
		stale.reason.includes("Re-read"),
	stale.reason.slice(0, 100),
);
check("a stale refusal takes no lock", readHolder(root, trusted) === null);
await fullRead(trusted);
const afterReread = await startWrite("write", trusted, "write-3", { content: "v4\n" });
check("reading after the external change allows the write", !afterReread.blocked);
if (!afterReread.blocked) {
	writeFileSync(trusted, "v4\n");
	await finishWrite("write", trusted, "write-3");
}
await sleep(200);

// ── own lock vs foreign lock, and blocked-call cleanup ──────────────────────
console.log("own in-flight lock vs foreign holder");
const batch = join(work, "batch.txt");
writeFileSync(batch, "one\n");
await fullRead(batch);
const ownFirst = await startWrite("write", batch, "batch-1", { content: "first\n" });
check("the first write in a same-path batch takes the lock", !ownFirst.blocked);
const ownSecond = await startWrite("write", batch, "batch-2", { content: "second\n" });
check(
	"a second same-batch write is refused as this worker's own in-flight write",
	ownSecond.blocked &&
		ownSecond.reason.includes("own write in flight") &&
		ownSecond.reason.includes("NOT parked") &&
		!ownSecond.reason.includes("held by"),
	ownSecond.reason.slice(0, 110),
);
check("an own-lock refusal does not park a bogus proposal", pendingFor(batch).length === 0);
writeFileSync(batch, "first\n");
const ownDone = await finishWrite("write", batch, "batch-1");
check("the first write completes without parked guidance", !ownDone.includes("PARKED"));
await sleep(200);
await fullRead(batch);
const ownRetry = await startWrite("write", batch, "batch-3", { content: "second\n" });
check("after the in-flight write finishes, the retry is allowed", !ownRetry.blocked);
if (!ownRetry.blocked) {
	writeFileSync(batch, "second\n");
	await finishWrite("write", batch, "batch-3");
}
await sleep(200);

const blocked = join(work, "blocked.txt");
writeFileSync(blocked, "base\n");
await fullRead(blocked);
const blockedFirst = await startWrite("write", blocked, "blocked-1", { content: "never\n" });
check("a write that will be blocked later takes the lock in preflight", !blockedFirst.blocked);
const heldByUs = await tryAcquire(root, blocked, { worker: "probe-other", pid: process.pid });
check("the lock really excludes another acquirer while held", !heldByUs.ok);
if (heldByUs.ok) release(heldByUs.lock);
await fire(worker, "tool_execution_end", {
	type: "tool_execution_end",
	toolCallId: "blocked-1",
	toolName: "write",
	result: {},
	isError: true,
});
check(
	"tool_execution_end without tool_result releases the abandoned lock",
	readHolder(root, blocked) === null,
);
const freeAfterBlock = await tryAcquireWithGrace(
	root,
	blocked,
	{ worker: "probe-other", pid: process.pid },
	5,
	100,
);
check("another worker can acquire the path after the blocked call ends", freeAfterBlock.ok);
if (freeAfterBlock.ok) release(freeAfterBlock.lock);
await sleep(200);

// ── parked merge visibility and trust after merge ────────────────────────────
console.log("parked merge visibility and trust");
const mergePath = join(work, "merge.txt");
writeFileSync(mergePath, "l1\nl2\nl3\nl4\nl5\n");
await fullRead(mergePath);
const mergeForeign = await tryAcquire(root, mergePath, {
	worker: "foreign-worker",
	pid: process.pid,
});
if (!mergeForeign.ok) throw new Error("probe could not take the foreign fixture lock");
const parkedMerge = await startWrite("write", mergePath, "park-merge", {
	content: "l1\nl2\nl3\nl4\nPARKED\n",
});
check(
	"a foreign holder refuses as PARKED and names the foreign worker",
	parkedMerge.blocked &&
		parkedMerge.reason.includes("held by foreign-worker") &&
		parkedMerge.reason.includes("PARKED") &&
		!parkedMerge.reason.includes("held by probe-worker"),
	parkedMerge.reason.slice(0, 110),
);
const mergeEntry = pendingFor(mergePath)[0];
check("the foreign refusal stores a pending proposal", mergeEntry !== undefined);

// Simulate the holder writing its change before releasing the lock.
writeFileSync(mergePath, "HOLDER\nl2\nl3\nl4\nl5\n");
release(mergeForeign.lock);
await sleep(300);
const mergeTrigger = await startWrite("edit", mergePath, "merge-trigger", {
	oldText: "l3\n",
	newText: "l3\nEXTRA\n",
});
check("the worker's own anchored edit is allowed once the holder releases", !mergeTrigger.blocked);
let mergeGuidance = "";
if (!mergeTrigger.blocked) {
	writeFileSync(mergePath, "HOLDER\nl2\nl3\nEXTRA\nl4\nl5\n");
	mergeGuidance = await finishWrite("edit", mergePath, "merge-trigger");
}
const mergedText = readFileSync(mergePath, "utf8");
check(
	"the parked proposal merged cleanly with the holder's and worker's changes",
	mergedText.includes("HOLDER") && mergedText.includes("EXTRA") && mergedText.includes("PARKED"),
	mergedText.replaceAll("\n", "\\n"),
);
check("the merged pending entry is removed from pending", pendingFor(mergePath).length === 0);
const mergedOutcome = outcomesFor(mergePath).find((o) => o.id === mergeEntry?.id);
check("the drained proposal records a MERGED outcome", mergedOutcome?.status === "merged");
check(
	"the triggering tool_result surfaces the merge and asks for a re-read",
	mergeGuidance.includes("MERGED") &&
		(mergeGuidance.includes("Re-read") || mergeGuidance.includes("re-read")),
	mergeGuidance.slice(0, 120),
);
await sleep(300);
const clobber = await startWrite("write", mergePath, "after-merge", { content: "clobber\n" });
check(
	"after a merge the session has no trusted version and must re-read",
	clobber.blocked &&
		clobber.reason.includes("no trusted version") &&
		clobber.reason.includes("read"),
	clobber.reason.slice(0, 110),
);
await fullRead(mergePath);
const afterMergeRead = await startWrite("write", mergePath, "after-merge-reread", {
	content: "re-read-ok\n",
});
check(
	"a full read after the merge restores the trusted baseline",
	!afterMergeRead.blocked,
	afterMergeRead.reason.slice(0, 80),
);
if (!afterMergeRead.blocked) {
	writeFileSync(mergePath, "re-read-ok\n");
	await finishWrite("write", mergePath, "after-merge-reread");
}
await sleep(200);

console.log("cross-worker parked merge guidance");
const crossPath = join(work, "cross.txt");
writeFileSync(crossPath, "a\nb\nc\nd\n");
await fullRead(crossPath);
const crossEntry = park(root, {
	path: crossPath,
	worker: "other-worker",
	baseHash: hashOf(readFileSync(crossPath)),
	content: "a\nb\nc\nOTHER\n",
});
const crossTrigger = await startWrite("edit", crossPath, "cross-trigger", {
	oldText: "b\n",
	newText: "b\nEXTRA\n",
});
check("the trigger edit for a cross-worker parked proposal is allowed", !crossTrigger.blocked);
let crossGuidance = "";
if (!crossTrigger.blocked) {
	writeFileSync(crossPath, "a\nb\nEXTRA\nc\nd\n");
	crossGuidance = await finishWrite("edit", crossPath, "cross-trigger");
}
const crossText = readFileSync(crossPath, "utf8");
check(
	"the cross-worker parked proposal merges into the current file",
	crossText.includes("EXTRA") && crossText.includes("OTHER"),
	crossText.replaceAll("\n", "\\n"),
);
const crossOutcome = outcomesFor(crossPath).find((o) => o.id === crossEntry.id);
check(
	"the cross-worker merge records a MERGED outcome for its writer",
	crossOutcome?.status === "merged" && crossOutcome?.worker === "other-worker",
);
check(
	"the triggering tool_result names the merged proposal and asks for a re-read",
	crossGuidance.includes("other-worker") &&
		crossGuidance.includes("MERGED") &&
		crossGuidance.includes("re-read"),
	crossGuidance.slice(0, 140),
);
check(
	"a foreign worker's unseen outcome is not marked seen by the triggering worker",
	crossOutcome?.notifiedAt === undefined,
);
await sleep(250);

// ── parked conflict visibility ───────────────────────────────────────────────
console.log("parked conflict visibility");
const conflictPath = join(work, "conflict.txt");
writeFileSync(conflictPath, "one\ntwo\nthree\n");
await fullRead(conflictPath);
const conflictForeign = await tryAcquire(root, conflictPath, {
	worker: "foreign-worker",
	pid: process.pid,
});
if (!conflictForeign.ok) throw new Error("probe could not take the conflict fixture lock");
const parkedConflict = await startWrite("write", conflictPath, "park-conflict", {
	content: "one\nTWO-WORKER\nthree\n",
});
check("a conflicting proposal is parked while the foreign lock is held", parkedConflict.blocked);
const conflictEntry = pendingFor(conflictPath)[0];
writeFileSync(conflictPath, "one\nTWO-FOREIGN\nthree\n");
release(conflictForeign.lock);
await sleep(300);
const conflictTrigger = await startWrite("edit", conflictPath, "conflict-trigger", {
	oldText: "three\n",
	newText: "three\nFOUR\n",
});
check("the anchored edit that triggers the drain is allowed", !conflictTrigger.blocked);
let conflictGuidance = "";
if (!conflictTrigger.blocked) {
	writeFileSync(conflictPath, "one\nTWO-FOREIGN\nthree\nFOUR\n");
	conflictGuidance = await finishWrite("edit", conflictPath, "conflict-trigger");
}
const conflictPending = pendingFor(conflictPath);
check(
	"a conflicting proposal stays pending with its attempt counted",
	conflictEntry !== undefined && conflictPending.length === 1 && conflictPending[0]?.attempts === 1,
	`attempts=${conflictPending[0]?.attempts ?? "none"}`,
);
const conflictOutcome = outcomesFor(conflictPath).find((o) => o.id === conflictEntry?.id);
check("the conflict records a CONFLICT outcome", conflictOutcome?.status === "conflict");
check(
	"the tool_result warns that the parked proposal conflicted and stays parked",
	conflictGuidance.includes("CONFLICTED") && conflictGuidance.includes("PARKED"),
	conflictGuidance.slice(0, 120),
);

// ── expired parked outcome ───────────────────────────────────────────────────
console.log("expired parked outcome");
const expiredPath = join(work, "expired.txt");
writeFileSync(expiredPath, "e1\n");
await fullRead(expiredPath);
const expiredForeign = await tryAcquire(root, expiredPath, {
	worker: "foreign-worker",
	pid: process.pid,
});
if (!expiredForeign.ok) throw new Error("probe could not take the expiry fixture lock");
const parkedExpired = await startWrite("write", expiredPath, "park-expire", {
	content: "e2-parked\n",
});
check("a proposal can be parked for the expiry case", parkedExpired.blocked);
const expiredEntry = pendingFor(expiredPath)[0];
release(expiredForeign.lock);
await sleep(200);
if (expiredEntry) {
	const old = Date.now() / 1000 - 7200;
	utimesSync(pendingPath(root, expiredPath, expiredEntry.id), old, old);
}
const reapReport = reap(root, 3600 * 1000);
check("the reaper removes the old pending proposal", reapReport.pendingEntries >= 1);
check("the expired proposal is no longer pending", pendingFor(expiredPath).length === 0);
const expiredOutcome = outcomesFor(expiredPath).find((o) => o.id === expiredEntry?.id);
check("the reaped proposal records an EXPIRED outcome", expiredOutcome?.status === "expired");

// ── build roots: retirement prune and the bounded cap ───────────────────────
console.log("build-root prune and cap");
const pruned = buildRootPath(root, "probe-retired");
mkdirSync(join(pruned, "out"), { recursive: true });
writeFileSync(join(pruned, "out", "blob.bin"), "x".repeat(4096));
const prunedBytes = pruneBuildRoot(root, "probe-retired");
check(
	"pruneBuildRoot removes a retired worker's build root and reports freed bytes",
	prunedBytes >= 4096 && !existsSync(pruned),
	`${prunedBytes} bytes`,
);
const oldRoot = buildRootPath(root, "probe-old");
const midRoot = buildRootPath(root, "probe-mid");
const liveRoot = buildRootPath(root, "probe-live");
for (const p of [oldRoot, midRoot, liveRoot]) mkdirSync(join(p, "out"), { recursive: true });
writeFileSync(join(oldRoot, "out", "blob.bin"), "a".repeat(4096));
writeFileSync(join(midRoot, "out", "blob.bin"), "b".repeat(4096));
writeFileSync(join(liveRoot, "out", "blob.bin"), "c".repeat(4096));
const oldTime = Date.now() / 1000 - 3600;
utimesSync(oldRoot, oldTime, oldTime);
utimesSync(midRoot, oldTime + 60, oldTime + 60);
mkdirSync(join(root, "runtime"), { recursive: true });
writeFileSync(
	join(root, "runtime", "probe-live.json"),
	JSON.stringify({ pid: process.pid, procStart: null, at: Date.now() }),
);
const capped = reap(root, 7 * 24 * 3600 * 1000, {
	maxBuildRoots: 2,
	maxBuildBytes: 1024 * 1024 * 1024,
});
check(
	"the cap pass evicts the oldest untouched build root",
	!existsSync(oldRoot) && capped.buildRoots >= 1,
	`evicted=${capped.buildRoots}`,
);
check("the cap pass keeps a newer build root", existsSync(midRoot));
check("the cap pass keeps a live worker's build root", existsSync(liveRoot));
const afterExpire = await startWrite("write", expiredPath, "after-expire", {
	content: "e3\n",
});
check("the path is writable after the pending proposal expired", !afterExpire.blocked);
let expireGuidance = "";
if (!afterExpire.blocked) {
	writeFileSync(expiredPath, "e3\n");
	expireGuidance = await finishWrite("write", expiredPath, "after-expire");
}
check(
	"the worker's next tool_result surfaces the expired parked proposal",
	expireGuidance.includes("EXPIRED") && expireGuidance.includes("Re-apply"),
	expireGuidance.slice(0, 120),
);
await sleep(200);

// ── io_status inspect shows outcomes, and shutdown releases leftovers ───────
console.log("io_status inspect and shutdown");
const savedChild = process.env.PI_SUBAGENT_CHILD;
const savedBinding = process.env.PI_SUBAGENT_EXTENSION_BINDINGS;
delete process.env.PI_SUBAGENT_CHILD;
delete process.env.PI_SUBAGENT_EXTENSION_BINDINGS;
const foreman = recorder();
ioGuard(foreman.api as never);
if (savedChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
else process.env.PI_SUBAGENT_CHILD = savedChild;
if (savedBinding === undefined) delete process.env.PI_SUBAGENT_EXTENSION_BINDINGS;
else process.env.PI_SUBAGENT_EXTENSION_BINDINGS = savedBinding;

const statusTool = foreman.tools.get("io_status");
check("the foreman instance registers io_status", statusTool !== undefined);
let statusText = "";
if (statusTool) {
	const status = await statusTool.execute("probe-status", { action: "inspect" });
	statusText = (status.content ?? []).map((c) => c.text ?? "").join("\n");
}
check(
	"io_status inspect lists merged, conflict and expired outcomes",
	statusText.includes("parked write outcomes") &&
		statusText.includes("MERGED") &&
		statusText.includes("CONFLICT") &&
		statusText.includes("EXPIRED"),
	statusText.slice(0, 160).replaceAll("\n", " | "),
);

const logPath = join(home, ".local", "share", "pi-hooks", "log.jsonl");
let logText = "";
try {
	logText = readFileSync(logPath, "utf8");
} catch {
	/* absence fails the check below */
}
check(
	"hook log records the park merge and conflict events",
	logText.includes('"park-merged"') && logText.includes('"park-conflict"'),
);

const shutdownPath = join(work, "shutdown.txt");
const shutdownStart = await startWrite("write", shutdownPath, "shutdown-1", {
	content: "held\n",
});
check("a write takes a lock before shutdown", !shutdownStart.blocked);
writeFileSync(shutdownPath, "held\n");
const beforeShutdown = readHolder(root, shutdownPath);
check("the shutdown fixture lock has a holder sidecar", beforeShutdown !== null);
await fire(worker, "session_shutdown", { type: "session_shutdown" });
check(
	"session_shutdown releases every lock this process still holds",
	readHolder(root, shutdownPath) === null,
);
const afterShutdown = await tryAcquireWithGrace(
	root,
	shutdownPath,
	{ worker: "probe-other", pid: process.pid },
	5,
	100,
);
check("the lock is free after shutdown", afterShutdown.ok);
if (afterShutdown.ok) release(afterShutdown.lock);

await sleep(200);
check(
	"scratch fixture file exists before cleanup",
	existsSync(shutdownPath) && lstatSync(shutdownPath).isFile(),
);
rmSync(scratch, { recursive: true, force: true });

console.log("");
if (failures > 0) {
	console.error(`write probe failed: ${failures} of ${checks} checks`);
	process.exit(1);
}
console.log(`write probe passed: ${checks} checks`);
