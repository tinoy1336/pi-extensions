/**
 * index.probe — the executable probe for handoff lineage in the cost footer.
 *
 * Run: `node --experimental-strip-types index.probe.ts` from `packages/deepseek-cost`.
 *
 * `HOME`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR` and `PI_TARIFF_CONFIG` point at a
 * scratch directory before the module is imported, so the probe never reads the
 * machine's tariff table or writes outside its own tree. It drives the real
 * extension through `session_start` with fixtures shaped like pi's session files.
 *
 * Cases: a parent session plus its subagent child tree, a handoff successor that
 * folds in its predecessor's own spend and child sessions, reopening that
 * successor without double counting, a forked copy whose shared entry ids are
 * counted once, a subagent child session keeping only its own tree, an in-process
 * handoff that carries only `previousSessionFile`, and a replayed restored
 * message leaving the seeded total unchanged.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "pi-deepseek-cost-probe-"));
process.env.HOME = scratch;
process.env.XDG_STATE_HOME = join(scratch, "state");
process.env.XDG_RUNTIME_DIR = join(scratch, "run");
const tariffPath = join(scratch, "tariff.json");
writeFileSync(
	tariffPath,
	JSON.stringify({
		cny: {
			valley: { cacheHit: 1, cacheMiss: 10, output: 100 },
			peak: { cacheHit: 1, cacheMiss: 10, output: 100 },
		},
		usd: {
			valley: { cacheHit: 1, cacheMiss: 10, output: 100 },
			peak: { cacheHit: 1, cacheMiss: 10, output: 100 },
		},
	}),
);
process.env.PI_TARIFF_CONFIG = tariffPath;

const { default: deepseekCost } = await import("./index.ts");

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

type Entry = {
	type: string;
	id: string;
	timestamp: string;
	message: {
		role: string;
		model: string;
		provider: string;
		timestamp: number;
		usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
	};
};

/** One assistant request costing exactly 10.0000 in both currencies. */
function costMessage(id: string, timestamp: number): Entry {
	return {
		type: "message",
		id,
		timestamp: new Date(timestamp).toISOString(),
		message: {
			role: "assistant",
			model: "deepseek-flash",
			provider: "deepseek",
			timestamp,
			usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
	};
}

function writeSession(
	file: string,
	header: { id: string; parentSession?: string },
	entries: Entry[],
): void {
	mkdirSync(dirname(file), { recursive: true });
	const lines = [
		JSON.stringify({
			type: "session",
			version: 3,
			id: header.id,
			timestamp: new Date(Date.UTC(2026, 5, 7)).toISOString(),
			cwd: scratch,
			...(header.parentSession ? { parentSession: header.parentSession } : {}),
		}),
		...entries.map((entry) => JSON.stringify(entry)),
	];
	writeFileSync(file, `${lines.join("\n")}\n`);
}

function readHeader(file: string): { type?: string; parentSession?: string } {
	const line = readFileSync(file, "utf8").split("\n", 1)[0] ?? "";
	return JSON.parse(line) as { type?: string; parentSession?: string };
}

function readEntries(file: string): Entry[] {
	const lines = readFileSync(file, "utf8").trim().split("\n").slice(1);
	return lines.filter(Boolean).map((line) => JSON.parse(line) as Entry);
}

type RunOptions = {
	reason?: string;
	previousSessionFile?: string;
	replayTimestamp?: number;
};

function runSession(file: string, options: RunOptions = {}): string | undefined {
	let status: string | undefined;
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(event, handler);
			return () => {};
		},
		appendEntry() {},
		registerEntryRenderer() {},
	};
	deepseekCost(pi as never);
	const ctx = {
		mode: "print",
		ui: {
			setStatus(key: string, value: string | undefined) {
				if (key === "cost-cny" && value !== undefined) status = value;
			},
		},
		sessionManager: {
			getSessionFile: () => file,
			getHeader: () => readHeader(file),
			getEntries: () => readEntries(file),
		},
	};
	handlers.get("session_start")?.(
		{
			type: "session_start",
			reason: options.reason ?? "startup",
			...(options.previousSessionFile ? { previousSessionFile: options.previousSessionFile } : {}),
		},
		ctx,
	);
	if (options.replayTimestamp !== undefined) {
		const replay = costMessage("replay", options.replayTimestamp);
		handlers.get("message_end")?.({ type: "message_end", message: replay.message }, ctx);
	}
	handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
	return status;
}

function expectAmount(name: string, actual: string | undefined, amount: number): void {
	const prefix = `$${amount.toFixed(4)} ¥${amount.toFixed(4)} `;
	check(name, typeof actual === "string" && actual.startsWith(prefix), String(actual));
}

const sessions = join(scratch, "sessions");
const base = Date.UTC(2026, 5, 7, 0, 0, 0); // Sunday in Beijing time, valley rate
const parent = join(sessions, "parent.jsonl");
const successor = join(sessions, "successor.jsonl");
const forked = join(sessions, "forked.jsonl");
const live = join(sessions, "live.jsonl");
const childRun = join(sessions, "parent", "run-1", "run-0");
const child = join(childRun, "session.jsonl");
const nested = join(childRun, "session", "run-2", "run-0", "session.jsonl");

const a1 = costMessage("a1", base);
const b1 = costMessage("b1", base + 1);
const n1 = costMessage("n1", base + 2);
const c1 = costMessage("c1", base + 3);
const f1 = costMessage("f1", base + 4);
const d1 = costMessage("d1", base + 5);

writeSession(parent, { id: "parent" }, [a1]);
writeSession(child, { id: "child", parentSession: parent }, [b1]);
writeSession(nested, { id: "nested", parentSession: child }, [n1]);
writeSession(successor, { id: "successor", parentSession: parent }, [c1]);
writeSession(forked, { id: "forked", parentSession: successor }, [a1, c1, f1]);
writeSession(live, { id: "live" }, [d1]);

console.log("parent session plus subagent tree");
expectAmount("parent owns its message and both child files once", runSession(parent), 30);

console.log("handoff lineage");
expectAmount("successor folds parent spend and child spend", runSession(successor), 40);
expectAmount("reopening the successor gives the same total", runSession(successor), 40);
expectAmount("forking shared entry ids counts them once", runSession(forked), 50);

console.log("subagent child session");
expectAmount("child footer keeps only its own tree, not the parent account", runSession(child), 20);

console.log("in-process handoff");
expectAmount(
	"a new session carrying previousSessionFile inherits the predecessor",
	runSession(live, { reason: "new", previousSessionFile: parent }),
	40,
);

console.log("resumed replay guard");
expectAmount(
	"a replayed restored message leaves the seeded total unchanged",
	runSession(parent, { replayTimestamp: a1.message.timestamp }),
	30,
);

rmSync(scratch, { recursive: true, force: true });

console.log("");
if (failures > 0) {
	console.error(`deepseek-cost probe failed: ${failures} of ${checks} checks`);
	process.exit(1);
}
console.log(`deepseek-cost probe passed: ${checks} checks`);
