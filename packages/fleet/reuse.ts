/**
 * fleet/reuse — the warm-reuse advice: is reusing a settled worker cheaper
 * than hiring a fresh one?
 *
 * A warm revive re-sends the worker's whole context on every request at the
 * cached-read price, and — when the rendered prompt has changed — re-bills the
 * carried context once at the miss price. A fresh hire starts from the boot
 * context and pays only its own small first-request miss. The trade-off was
 * measured on 2,233 worker tasks and 810 revives: warm reuse is cheaper while
 * the carried context is small, fresh hiring is cheaper once it is large, and
 * a cold cache (idle past ~30 minutes) tips a high-context reuse to fresh.
 *
 * This module NEVER refuses or resumes a worker. It produces the advice the
 * fleet tool shows at the decision point; `assign` owns the policy decision
 * about whether an assignment proceeds.
 *
 * The constants are calibrated, not derived: `FRESH_THRESHOLD_MISS_TOKENS` is
 * the fitted boundary expressed in miss-token equivalents so the tariff's
 * cacheMiss rate prices it, and `FALLBACK_CLASS_COST_CNY` is the measured mean
 * fresh-task cost per task class for when no baseline entry is available.
 * `warm-advice-log.jsonl` records every assessment so the boundary can be
 * re-scored after live traffic, the same way `retire-log.jsonl` scores K*.
 */
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { loadTariff } from "@tinoy/pi-tariff";
import { CORRECTNESS_CAP_FRACTION } from "./retire.ts";

/** Below this carried context a revive cannot repay a fresh hire's bootstrap. */
export const WARM_FLOOR_TOKENS = 150_000;

/**
 * Fitted expected-fresh-cost boundary, in miss-token equivalents per token of
 * carried context: the rule prices a fresh hire as worthwhile below
 * `1.6 * W * missPrice` — 0.16 CNY per 100k tokens of W at a 1.0 CNY/M miss
 * price. Keeping the boundary in miss-token units means the tariff owns the
 * money, not this module.
 */
export const FRESH_THRESHOLD_MISS_TOKENS = 1.6;

/** Idle past this (30 min) makes a high-context revive's first request re-bill. */
export const COLD_IDLE_MS = 1_800_000;

/** Minimum task-text cosine for a fresh baseline entry to count as a neighbour. */
export const NEIGHBOR_MIN_SIM = 0.05;

/** Measured mean fresh-task cost (CNY) per task class; the no-baseline fallback. */
export const FALLBACK_CLASS_COST_CNY: Record<string, number> = {
	build: 0.524,
	commit: 0.385,
	fix: 0.624,
	impl: 0.407,
	other: 0.28,
	push: 0.709,
	recon: 0.647,
	restart: 0.831,
	review: 0.432,
	test: 0.207,
};

/** Used only when a task text classifies to a class with no fallback row. */
export const DEFAULT_FRESH_COST_CNY = 0.526;

/** One measured fresh-hire task: its class, its brief vector and its cost. */
export interface FreshBaselineEntry {
	cls: string;
	terms: Record<string, number>;
	/** Whole first-segment cost in CNY. */
	cost: number;
	/** Epoch ms of the fresh run's last turn (entries newer than the decision are ignored). */
	at: number;
}

export interface FreshBaseline {
	version: 1;
	entries: FreshBaselineEntry[];
}

/** Tariff rates, CNY per 1M tokens — the shape `@tinoy/pi-tariff` loads. */
export interface ReusePrice {
	cacheHit: number;
	cacheMiss: number;
	output: number;
}

export interface FreshCostEstimate {
	costCny: number;
	/** Count of same-class entries that cleared the similarity floor. */
	neighbours: number;
	fallback: boolean;
}

export interface WarmReuseInput {
	worker: string;
	/** Worker's current carried context in tokens; null when unmeasured. */
	W: number | null;
	/** Milliseconds since the worker's last activity; null when unmeasured. */
	idleMs: number | null;
	taskText: string;
	contextLimit?: number | null;
	entries?: FreshBaselineEntry[];
	price: ReusePrice;
	nowMs?: number;
}

export interface WarmReuseAdvice {
	worker: string;
	verdict: "warm" | "fresh";
	reason: string;
	contextTokens: number | null;
	idleMs: number | null;
	class: string;
	/** Approximate cost of one warm request: context fill plus the new task prompt. */
	warmCostCny: number | null;
	/** Approximate tokens of the new prompt (task text at four characters per token). */
	promptTokens: number;
	/** Rate used for the carried context on this request. */
	contextRate: "cacheHit" | "cacheMiss" | null;
	expectedFreshCny: number | null;
	thresholdCny: number | null;
	expectedSavingCny: number | null;
	/** expectedFreshCny / thresholdCny; below 1 means a fresh hire is advised. */
	score: number | null;
	neighbours: number;
	fallback: boolean;
}

export const FOREMAN_DIR = join(process.env.HOME ?? "/root", ".local/pi/foreman");
export const FRESH_BASELINE_PATH = join(FOREMAN_DIR, "fresh-baseline.json");
export const WARM_ADVICE_LOG_PATH = join(FOREMAN_DIR, "warm-advice-log.jsonl");

const STOPWORDS = new Set(
	"the a an and or of to in for on with this that is it as at be by from are was were will not no do does did can you your we our i".split(
		" ",
	),
);

const CLASS_KEYWORDS: ReadonlyArray<readonly [string, string]> = [
	["read-only", "recon"],
	["read only", "recon"],
	["recon", "recon"],
	["investigat", "recon"],
	["implement", "impl"],
	["fix", "fix"],
	["commit", "commit"],
	["push", "push"],
	["build", "build"],
	["restart", "restart"],
	["test", "test"],
	["review", "review"],
];

/** The keyword class the measured baseline was computed under. */
export function classifyTask(text: string): string {
	const lower = text.toLowerCase();
	for (const [keyword, cls] of CLASS_KEYWORDS) {
		if (lower.includes(keyword)) return cls;
	}
	return "other";
}

export function tokenize(text: string): string[] {
	const out: string[] = [];
	for (const match of text.toLowerCase().matchAll(/[a-z0-9_]{2,}/g)) {
		const word = match[0];
		if (!STOPWORDS.has(word)) out.push(word);
	}
	return out;
}

/** Log-tf vector, L2-normalised. Plain tf, not idf, matches the measured rule. */
export function taskVector(text: string): Record<string, number> {
	const counts = new Map<string, number>();
	for (const word of tokenize(text)) counts.set(word, (counts.get(word) ?? 0) + 1);
	const vec: Record<string, number> = {};
	let norm = 0;
	for (const [word, n] of counts) {
		const value = 1 + Math.log(n);
		vec[word] = value;
		norm += value * value;
	}
	norm = Math.sqrt(norm) || 1;
	for (const word of Object.keys(vec)) vec[word] = (vec[word] ?? 0) / norm;
	return vec;
}

export function cosine(a: Record<string, number>, b: Record<string, number>): number {
	let sum = 0;
	const [small, big] = Object.keys(a).length <= Object.keys(b).length ? [a, b] : [b, a];
	for (const [word, value] of Object.entries(small)) sum += value * (big[word] ?? 0);
	return sum;
}

/** Expected fresh-hire cost for a task brief, from past-only baseline entries. */
export function expectedFreshCost(
	entries: FreshBaselineEntry[],
	cls: string,
	vec: Record<string, number>,
	nowMs?: number,
): FreshCostEstimate {
	let weighted = 0;
	let weight = 0;
	let neighbours = 0;
	for (const entry of entries) {
		if (entry.cls !== cls) continue;
		if (typeof nowMs === "number" && Number.isFinite(nowMs) && entry.at > nowMs) continue;
		const sim = cosine(vec, entry.terms);
		if (sim < NEIGHBOR_MIN_SIM) continue;
		weighted += sim * entry.cost;
		weight += sim;
		neighbours += 1;
	}
	if (weight > 0) return { costCny: weighted / weight, neighbours, fallback: false };
	// Class mean from the baseline when it holds usable rows, else the measured constant.
	const classCosts = entries
		.filter((e) => e.cls === cls && Number.isFinite(e.cost) && e.cost > 0)
		.map((e) => e.cost);
	if (classCosts.length > 0) {
		return {
			costCny: classCosts.reduce((a, b) => a + b, 0) / classCosts.length,
			neighbours: 0,
			fallback: true,
		};
	}
	const fallback = FALLBACK_CLASS_COST_CNY[cls] ?? DEFAULT_FRESH_COST_CNY;
	return { costCny: fallback, neighbours: 0, fallback: true };
}

/** The house tariff's CNY valley rates, or a refusal that names the missing table. */
export function houseReusePrice(): { ok: true; price: ReusePrice } | { ok: false; reason: string } {
	const tariff = loadTariff();
	if (!tariff.ok) return { ok: false, reason: tariff.reason };
	const row = tariff.table.cny.valley;
	return {
		ok: true,
		price: { cacheHit: row.cacheHit, cacheMiss: row.cacheMiss, output: row.output },
	};
}

/** Approximate tokens in a prompt: four characters per token. */
export function estimatePromptTokens(text: string): number {
	const trimmed = text.trim();
	return trimmed === "" ? 0 : Math.max(1, Math.ceil(trimmed.length / 4));
}

/**
 * Approximate cost of one warm request at the configured tariff rates: the
 * carried context is billed at cacheHit while warm and cacheMiss once idle past
 * the cache breakpoint; the new prompt is always billed at cacheMiss.
 */
export function warmRequestCost(
	contextTokens: number,
	promptTokens: number,
	price: ReusePrice,
	idleMs: number | null,
): {
	costCny: number;
	contextRate: "cacheHit" | "cacheMiss";
	contextCostCny: number;
	promptCostCny: number;
} {
	const cold = typeof idleMs === "number" && Number.isFinite(idleMs) && idleMs >= COLD_IDLE_MS;
	const contextRate = cold ? "cacheMiss" : "cacheHit";
	const contextPrice = cold ? price.cacheMiss : price.cacheHit;
	const contextCostCny = (Math.max(0, contextTokens) * contextPrice) / 1_000_000;
	const promptCostCny = (Math.max(0, promptTokens) * price.cacheMiss) / 1_000_000;
	return {
		costCny: Number((contextCostCny + promptCostCny).toFixed(6)),
		contextRate,
		contextCostCny: Number(contextCostCny.toFixed(6)),
		promptCostCny: Number(promptCostCny.toFixed(6)),
	};
}

/** The fresh-hire estimate for a task brief, from the fresh baseline or fallback. */
export function freshHireCost(
	taskText: string,
	entries: FreshBaselineEntry[] = loadFreshBaseline(),
	nowMs?: number,
): { class: string; expectedCny: number; neighbours: number; fallback: boolean } {
	const cls = classifyTask(taskText);
	const estimate = expectedFreshCost(entries, cls, taskVector(taskText), nowMs ?? Date.now());
	return {
		class: cls,
		expectedCny: Number(estimate.costCny.toFixed(4)),
		neighbours: estimate.neighbours,
		fallback: estimate.fallback,
	};
}

/**
 * The advisory verdict. Guardrails run first in this order: unknown context
 * defers to the existing reuse check; the correctness cap overrides everything;
 * a small context stays warm; then the expected-fresh-cost and cold-idle rules.
 */
export function warmReuseAdvice(input: WarmReuseInput): WarmReuseAdvice {
	const { worker, W, idleMs, taskText, price } = input;
	const cls = classifyTask(taskText);
	const promptTokens = estimatePromptTokens(taskText);
	const estimate = freshHireCost(taskText, input.entries ?? [], input.nowMs ?? Date.now());
	const base: WarmReuseAdvice = {
		worker,
		verdict: "warm",
		reason: "",
		contextTokens: W,
		idleMs,
		class: cls,
		warmCostCny: null,
		promptTokens,
		contextRate: null,
		expectedFreshCny: estimate.expectedCny,
		thresholdCny: null,
		expectedSavingCny: null,
		score: null,
		neighbours: estimate.neighbours,
		fallback: estimate.fallback,
	};
	if (typeof W !== "number" || !Number.isFinite(W) || W <= 0) {
		return {
			...base,
			reason: "context unknown — no warm-reuse advice; the existing reuse check applies",
		};
	}
	const miss = price.cacheMiss > 0 ? price.cacheMiss : 1;
	const warm = warmRequestCost(W, promptTokens, price, idleMs);
	const thresholdCny = FRESH_THRESHOLD_MISS_TOKENS * W * (miss / 1_000_000);
	const saving = thresholdCny - estimate.expectedCny;
	const score = thresholdCny > 0 ? Number((estimate.expectedCny / thresholdCny).toFixed(4)) : null;
	const measured: WarmReuseAdvice = {
		...base,
		warmCostCny: warm.costCny,
		contextRate: warm.contextRate,
		thresholdCny: Number(thresholdCny.toFixed(4)),
		expectedSavingCny: Number(saving.toFixed(4)),
		score,
	};
	const limit = input.contextLimit;
	if (typeof limit === "number" && limit > 0 && W >= CORRECTNESS_CAP_FRACTION * limit) {
		return {
			...measured,
			verdict: "fresh",
			reason: `correctness cap: context is at or above ${Math.round(CORRECTNESS_CAP_FRACTION * 100)}% of the ${limit}-token limit`,
		};
	}
	if (W <= WARM_FLOOR_TOKENS) {
		return {
			...measured,
			reason: `context at or below the ${WARM_FLOOR_TOKENS}-token warm floor`,
		};
	}
	if (estimate.expectedCny < thresholdCny) {
		return {
			...measured,
			verdict: "fresh",
			reason: "expected fresh-task cost is below the warm-reuse threshold",
		};
	}
	if (typeof idleMs === "number" && Number.isFinite(idleMs) && idleMs >= COLD_IDLE_MS) {
		return {
			...measured,
			verdict: "fresh",
			reason: `idle past the ${Math.round(COLD_IDLE_MS / 60000)}-minute cache breakpoint at a large context`,
		};
	}
	return {
		...measured,
		reason: "expected fresh-task cost is at or above the warm-reuse threshold",
	};
}

function kTokens(v: number): string {
	return `${Math.round(v / 1000)}k`;
}

/** One-line advice for tool replies and notification texts. */
export function adviceLine(advice: WarmReuseAdvice): string {
	if (advice.contextTokens === null) return `${advice.worker} — warm reuse: ${advice.reason}.`;
	const ctx = `context ${kTokens(advice.contextTokens)}`;
	const idle =
		advice.idleMs === null
			? "idle unknown"
			: `idle ${Math.max(0, Math.round(advice.idleMs / 60000))}m`;
	if (advice.verdict === "fresh") {
		const numbers =
			advice.expectedFreshCny === null
				? ""
				: `, expected fresh task ${advice.expectedFreshCny.toFixed(2)} CNY below the ${advice.thresholdCny?.toFixed(2)} CNY threshold (score ${advice.score?.toFixed(2)}; about ${advice.expectedSavingCny?.toFixed(2)} CNY cheaper; warm request ~${advice.warmCostCny?.toFixed(2)} CNY)`;
		return `${advice.worker} — hire FRESH instead of reusing: ${ctx}, ${idle}, ${advice.reason}${numbers}. Retire then hire; pass forceWarm:true only if this item needs the worker's uncommitted state or exact claim.`;
	}
	const numbers =
		advice.expectedFreshCny === null
			? ""
			: `; expected fresh task ${advice.expectedFreshCny.toFixed(2)} CNY vs ${advice.thresholdCny?.toFixed(2)} CNY threshold (score ${advice.score?.toFixed(2)}; warm request ~${advice.warmCostCny?.toFixed(2)} CNY)`;
	return `${advice.worker} — warm reuse is fine: ${ctx}, ${idle}, ${advice.reason}${numbers}.`;
}

// ── IO: baseline, log, and the session-store builder ──

let baselineCache: { path: string; mtimeMs: number; entries: FreshBaselineEntry[] } | null = null;

function validEntry(e: unknown): e is FreshBaselineEntry {
	const v = e as Partial<FreshBaselineEntry> | null;
	return (
		!!v &&
		typeof v.cls === "string" &&
		!!v.terms &&
		typeof v.terms === "object" &&
		typeof v.cost === "number" &&
		Number.isFinite(v.cost) &&
		v.cost > 0 &&
		typeof v.at === "number" &&
		Number.isFinite(v.at)
	);
}

/** The fresh baseline, cached by file mtime. Missing or malformed file → empty list. */
export function loadFreshBaseline(path: string = FRESH_BASELINE_PATH): FreshBaselineEntry[] {
	try {
		const mtimeMs = statSync(path).mtimeMs;
		if (baselineCache && baselineCache.path === path && baselineCache.mtimeMs === mtimeMs) {
			return baselineCache.entries;
		}
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<FreshBaseline>;
		if (parsed.version !== 1 || !Array.isArray(parsed.entries)) return [];
		const entries = parsed.entries.filter(validEntry);
		baselineCache = { path, mtimeMs, entries };
		return entries;
	} catch {
		return [];
	}
}

/** Atomically write a baseline file; the builder script and tests use this. */
export function writeFreshBaseline(
	entries: FreshBaselineEntry[],
	path: string = FRESH_BASELINE_PATH,
): boolean {
	try {
		mkdirSync(dirname(path), { recursive: true });
		const payload: FreshBaseline = {
			version: 1,
			entries: [...entries].sort((a, b) => a.at - b.at),
		};
		const tmp = `${path}.tmp-${process.pid}`;
		writeFileSync(tmp, `${JSON.stringify(payload)}\n`);
		renameSync(tmp, path);
		return true;
	} catch {
		return false;
	}
}

export interface WarmAdviceLogRow {
	at: number;
	worker: string;
	verdict: "warm" | "fresh";
	reason: string;
	contextTokens: number | null;
	idleMs: number | null;
	warmCostCny?: number | null;
	expectedFreshCny: number | null;
	thresholdCny: number | null;
	score: number | null;
	neighbours: number;
	fallback: boolean;
	forced?: boolean;
	outcome?: string;
}

export function appendWarmAdviceLog(
	row: WarmAdviceLogRow,
	path: string = WARM_ADVICE_LOG_PATH,
): boolean {
	try {
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, `${JSON.stringify(row)}\n`);
		return true;
	} catch {
		return false;
	}
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) =>
			part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
				? (part as { text: string }).text
				: "",
		)
		.join(" ");
}

/**
 * Fresh-hire task entries from run session transcripts: the first segment of a
 * worker's session file, before any revive prompt, with its cost summed from the
 * assistant usage lines using the supplied tariff rates. Files with no Task text
 * or no usage are skipped.
 */
export function sessionFreshEntries(
	sessionFiles: string[],
	price: ReusePrice,
): FreshBaselineEntry[] {
	const out: FreshBaselineEntry[] = [];
	const miss = price.cacheMiss / 1_000_000;
	const hit = price.cacheHit / 1_000_000;
	const outPrice = price.output / 1_000_000;
	for (const file of sessionFiles) {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		let task: string | null = null;
		let cost = 0;
		let lastAt = 0;
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			let entry: {
				timestamp?: string;
				message?: { role?: string; content?: unknown; usage?: Record<string, unknown> };
			};
			try {
				entry = JSON.parse(line) as typeof entry;
			} catch {
				continue;
			}
			const msg = entry.message;
			if (!msg) continue;
			if (msg.role === "user") {
				const body = contentText(msg.content);
				if (body.includes("reviving a previous subagent conversation")) break;
				if (task === null && body.trim()) {
					const m = body.match(/Task:\s*([\s\S]*)/);
					task = (m ? m[1] : body).trim();
				}
				continue;
			}
			if (msg.role !== "assistant") continue;
			const u = msg.usage;
			if (!u) continue;
			const input = typeof u.input === "number" ? u.input : 0;
			const cacheRead = typeof u.cacheRead === "number" ? u.cacheRead : 0;
			const output = typeof u.output === "number" ? u.output : 0;
			cost += input * miss + cacheRead * hit + output * outPrice;
			const ts = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
			if (Number.isFinite(ts)) lastAt = ts;
		}
		if (!task || !(cost > 0)) continue;
		out.push({ cls: classifyTask(task), terms: taskVector(task), cost, at: lastAt || Date.now() });
	}
	return out;
}
