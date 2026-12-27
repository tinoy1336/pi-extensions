/**
 * reuse.probe — the executable probe for the warm-reuse advice.
 *
 * Run: `node --experimental-strip-types reuse.probe.ts` from `packages/fleet`.
 *
 * The advice decides whether a settled worker is reused or replaced by a fresh
 * hire. Everything below drives the exported pure helpers and the file-backed
 * baseline/log, with HOME and the agent directory pointed at a scratch tree
 * before the module is imported, so the crew's real foreman state and tariff
 * table are never read or written.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "pi-reuse-probe-"));
process.env.HOME = join(scratch, "home");
process.env.XDG_STATE_HOME = join(scratch, "state");
process.env.XDG_RUNTIME_DIR = join(scratch, "runtime");
process.env.PI_CODING_AGENT_DIR = join(scratch, "agent");
delete process.env.PI_TARIFF_CONFIG;
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.XDG_STATE_HOME, { recursive: true });
mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
mkdirSync(join(process.env.PI_CODING_AGENT_DIR, "extensions/fleet"), { recursive: true });
writeFileSync(
	join(process.env.PI_CODING_AGENT_DIR, "tariff.json"),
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

const reuse = await import("./reuse.ts");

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
function near(name: string, actual: number, expected: number, eps = 1e-9): void {
	check(name, Math.abs(actual - expected) <= eps, `got ${actual}, want ${expected}`);
}

// ── Task text: class, vector, cosine ──
console.log("task classification and vectors");
check("read-only text is recon", reuse.classifyTask("Read-only recon of the dock") === "recon");
check("build text is build", reuse.classifyTask("Build and restart the shell") === "build");
check("fix text is fix", reuse.classifyTask("Fix the timeout bug") === "fix");
check("unmatched text is other", reuse.classifyTask("check the dock colours") === "other");
const tokens = reuse.tokenize("The dock renders the dock and the panel");
check(
	"tokenize drops stopwords",
	!tokens.includes("the") && !tokens.includes("and") && tokens.includes("dock"),
	tokens.join(","),
);
const v1 = reuse.taskVector("dock panel layout fix");
const v2 = reuse.taskVector("dock panel layout fix");
const v3 = reuse.taskVector("audio device routing map");
near("identical briefs have cosine 1", reuse.cosine(v1, v2), 1, 1e-9);
near("disjoint briefs have cosine 0", reuse.cosine(v1, v3), 0, 1e-9);
const norm = Object.values(v1).reduce((a, b) => a + b * b, 0);
near("vectors are L2-normalised", norm, 1, 1e-9);

// ── Expected fresh cost ──
console.log("expected fresh cost");
const now = 1_800_000_000_000;
const entries = [
	{
		cls: "fix",
		terms: reuse.taskVector("dock panel layout fix"),
		cost: 0.2,
		at: now - 1000,
	},
	{
		cls: "fix",
		terms: reuse.taskVector("dock panel layout fix"),
		cost: 0.4,
		at: now - 500,
	},
	{
		cls: "fix",
		terms: reuse.taskVector("audio device routing map"),
		cost: 9.0,
		at: now - 100,
	},
	{
		cls: "fix",
		terms: reuse.taskVector("dock panel layout fix"),
		cost: 99.0,
		at: now + 100_000,
	},
];
const est = reuse.expectedFreshCost(entries, "fix", reuse.taskVector("dock panel layout fix"), now);
near("weighted mean over matching past neighbours", est.costCny, 0.3, 1e-9);
check(
	"neighbour count excludes disjoint and future entries",
	est.neighbours === 2,
	String(est.neighbours),
);
check("neighbour estimate is not a fallback", est.fallback === false);
const noMatch = reuse.expectedFreshCost(
	[entries[0] as (typeof entries)[number]],
	"recon",
	reuse.taskVector("nothing in common"),
	now,
);
check("no same-class neighbour falls back", noMatch.fallback === true);
near(
	"class mean from the baseline is the fallback",
	reuse.expectedFreshCost(
		[
			{ cls: "recon", terms: reuse.taskVector("alpha"), cost: 0.5, at: now - 1 },
			{ cls: "recon", terms: reuse.taskVector("beta"), cost: 1.5, at: now - 1 },
		],
		"recon",
		reuse.taskVector("different words"),
		now,
	).costCny,
	1.0,
	1e-9,
);
near(
	"empty baseline uses the measured class fallback",
	reuse.expectedFreshCost([], "fix", reuse.taskVector("x y z"), now).costCny,
	reuse.FALLBACK_CLASS_COST_CNY.fix as number,
	1e-9,
);

// ── Advisory rule ──
console.log("advisory rule");
const price = { cacheHit: 0.02, cacheMiss: 1.0, output: 4.0 };
const cheapEntries = [
	{ cls: "fix", terms: reuse.taskVector("dock panel layout fix"), cost: 0.1, at: now - 1000 },
];
const expensiveEntries = [
	{ cls: "fix", terms: reuse.taskVector("dock panel layout fix"), cost: 5.0, at: now - 1000 },
];
const unknown = reuse.warmReuseAdvice({
	worker: "ada",
	W: null,
	idleMs: 0,
	taskText: "fix dock panel layout",
	entries: cheapEntries,
	price,
	nowMs: now,
});
check(
	"unknown context defers warm",
	unknown.verdict === "warm" && unknown.reason.includes("unknown"),
);
const small = reuse.warmReuseAdvice({
	worker: "ada",
	W: 100_000,
	idleMs: 0,
	taskText: "fix dock panel layout",
	entries: cheapEntries,
	price,
	nowMs: now,
});
check(
	"below the warm floor stays warm",
	small.verdict === "warm" && small.reason.includes("floor"),
);
const fresh = reuse.warmReuseAdvice({
	worker: "ada",
	W: 400_000,
	idleMs: 0,
	taskText: "fix dock panel layout",
	entries: cheapEntries,
	price,
	nowMs: now,
});
check("cheap fresh cost at high context advises fresh", fresh.verdict === "fresh");
near("threshold is 1.6 miss-token equivalents per W token", fresh.thresholdCny ?? -1, 0.64, 1e-9);
near("expected fresh cost is reported", fresh.expectedFreshCny ?? -1, 0.1, 1e-9);
check(
	"saving is threshold minus fresh cost",
	Math.abs((fresh.expectedSavingCny ?? 0) - 0.54) < 1e-9,
);
check(
	"score is expected fresh over threshold",
	fresh.score !== null && Math.abs(fresh.score - 0.1 / 0.64) < 1e-3,
	String(fresh.score),
);
const warmOk = reuse.warmReuseAdvice({
	worker: "ada",
	W: 400_000,
	idleMs: 0,
	taskText: "fix dock panel layout",
	entries: expensiveEntries,
	price,
	nowMs: now,
});
check("expensive fresh cost at high context stays warm", warmOk.verdict === "warm");
const cold = reuse.warmReuseAdvice({
	worker: "ada",
	W: 400_000,
	idleMs: reuse.COLD_IDLE_MS,
	taskText: "fix dock panel layout",
	entries: expensiveEntries,
	price,
	nowMs: now,
});
check(
	"cold idle at high context advises fresh",
	cold.verdict === "fresh" && cold.reason.includes("idle"),
);
const cap = reuse.warmReuseAdvice({
	worker: "ada",
	W: 800_000,
	idleMs: 0,
	contextLimit: 1_000_000,
	taskText: "fix dock panel layout",
	entries: expensiveEntries,
	price,
	nowMs: now,
});
check(
	"correctness cap overrides the cost rule",
	cap.verdict === "fresh" && cap.reason.includes("correctness cap"),
);
const twicePrice = reuse.warmReuseAdvice({
	worker: "ada",
	W: 400_000,
	idleMs: 0,
	taskText: "fix dock panel layout",
	entries: expensiveEntries,
	price: { cacheHit: 0.04, cacheMiss: 2.0, output: 8.0 },
	nowMs: now,
});
near("threshold scales with the tariff miss price", twicePrice.thresholdCny ?? -1, 1.28, 1e-9);
const warmReq = reuse.warmRequestCost(400_000, 100, price, 0);
check(
	"warm request prices cached context at the hit rate and the prompt at the miss rate",
	warmReq.contextRate === "cacheHit" && Math.abs(warmReq.costCny - 0.0081) < 1e-9,
	JSON.stringify(warmReq),
);
const coldReq = reuse.warmRequestCost(400_000, 100, price, reuse.COLD_IDLE_MS);
check(
	"cold warm request re-bills the carried context at the miss rate",
	coldReq.contextRate === "cacheMiss" && Math.abs(coldReq.costCny - 0.4001) < 1e-9,
	JSON.stringify(coldReq),
);
check(
	"freshHireCost returns the fallback class estimate",
	reuse.freshHireCost("fix dock panel layout", []).expectedCny ===
		reuse.FALLBACK_CLASS_COST_CNY.fix,
);
check(
	"line names the verdict and worker",
	reuse.adviceLine(fresh).includes("ada") && reuse.adviceLine(fresh).includes("FRESH"),
);
check("warm line names warm reuse", reuse.adviceLine(warmOk).includes("warm reuse"));

// ── Baseline, log and the session building blocks ──
console.log("baseline and log files");
const baselinePath = join(process.env.HOME ?? scratch, ".local/pi/foreman/fresh-baseline.json");
const logPath = join(process.env.HOME ?? scratch, ".local/pi/foreman/warm-advice-log.jsonl");
check(
	"writeFreshBaseline writes the file",
	reuse.writeFreshBaseline(
		[
			{ cls: "fix", terms: { dock: 1 }, cost: 0.5, at: now - 10 },
			{ cls: "fix", terms: { panel: 1 }, cost: 0.25, at: now - 20 },
		],
		baselinePath,
	),
);
const loaded = reuse.loadFreshBaseline(baselinePath);
check(
	"loadFreshBaseline reads back entries sorted by time",
	loaded.length === 2 && loaded[0]?.cost === 0.25 && loaded[1]?.cost === 0.5,
	JSON.stringify(loaded.map((e) => e.cost)),
);
check(
	"malformed baseline falls back to empty",
	reuse.loadFreshBaseline(`${baselinePath}.missing`).length === 0,
);
check(
	"appendWarmAdviceLog writes a JSON line",
	reuse.appendWarmAdviceLog(
		{
			at: now,
			worker: "ada",
			verdict: "fresh",
			reason: "test",
			contextTokens: 400_000,
			idleMs: 0,
			expectedFreshCny: 0.1,
			thresholdCny: 0.64,
			score: 0.156,
			neighbours: 1,
			fallback: false,
		},
		logPath,
	),
);
const logged = JSON.parse(readFileSync(logPath, "utf8").trim());
check(
	"logged row carries the verdict and worker",
	logged.worker === "ada" && logged.verdict === "fresh",
);

console.log("session transcript builder");
const transcript = join(scratch, "session.jsonl");
writeFileSync(
	transcript,
	[
		JSON.stringify({ type: "session", timestamp: "2026-12-01T00:00:00.000Z" }),
		JSON.stringify({
			message: {
				role: "user",
				content: [{ type: "text", text: "Task: Fix the dock panel layout" }],
			},
			timestamp: "2026-12-01T00:00:01.000Z",
		}),
		JSON.stringify({
			message: {
				role: "assistant",
				content: [],
				usage: { input: 10_000, cacheRead: 0, output: 1_000, reasoning: 200 },
			},
			timestamp: "2026-12-01T00:00:02.000Z",
		}),
		JSON.stringify({
			message: {
				role: "assistant",
				content: [],
				usage: { input: 1_000, cacheRead: 100_000, output: 500 },
			},
			timestamp: "2026-12-01T00:00:03.000Z",
		}),
		JSON.stringify({
			message: {
				role: "user",
				content: [
					{ type: "text", text: "Task: You are reviving a previous subagent conversation." },
				],
			},
			timestamp: "2026-12-01T00:10:00.000Z",
		}),
		JSON.stringify({
			message: {
				role: "assistant",
				content: [],
				usage: { input: 999_999, cacheRead: 0, output: 999_999 },
			},
			timestamp: "2026-12-01T00:10:01.000Z",
		}),
	].join("\n"),
);
const built = reuse.sessionFreshEntries([transcript], price);
check("one fresh entry is built from the transcript", built.length === 1, JSON.stringify(built));
if (built[0]) {
	near(
		"cost sums miss, hit and output over the first segment only",
		built[0].cost,
		10_000 * 1e-6 + 1_000 * 4e-6 + 1_000 * 1e-6 + 100_000 * 0.02e-6 + 500 * 4e-6,
		1e-9,
	);
	check("class is taken from the task text", built[0].cls === "fix", built[0].cls);
	check(
		"entry timestamp is the fresh segment's last turn",
		built[0].at === Date.parse("2026-12-01T00:00:03.000Z"),
	);
}

console.log("house tariff price");
const house = reuse.houseReusePrice();
check(
	"houseReusePrice reads the configured tariff table",
	house.ok === true && house.price.cacheMiss === 1 && house.price.cacheHit === 0.02,
	JSON.stringify(house),
);

rmSync(scratch, { recursive: true, force: true });

console.log("");
if (failures > 0) {
	console.error(`reuse probe failed: ${failures} of ${checks} checks`);
	process.exit(1);
}
console.log(`reuse probe passed: ${checks} checks`);
