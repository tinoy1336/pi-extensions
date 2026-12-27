#!/usr/bin/env node
/**
 * Build the fleet's warm-reuse fresh baseline from the pi session store.
 *
 * Usage:
 *   node --experimental-strip-types scripts/fresh-baseline.mjs [agentDir] [outPath]
 *
 * Defaults: agentDir from PI_CODING_AGENT_DIR or ~/.pi/agent; outPath is the
 * fleet's own fresh-baseline.json in the foreman state directory. Every child
 * run's first segment (before any revive prompt) becomes one entry: task class,
 * brief vector and first-segment cost priced from the configured house tariff.
 */
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	FRESH_BASELINE_PATH,
	houseReusePrice,
	sessionFreshEntries,
	writeFreshBaseline,
} from "../packages/fleet/reuse.ts";

const agentDir = process.argv[2] || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
const outPath = process.argv[3] || FRESH_BASELINE_PATH;

const price = houseReusePrice();
if (!price.ok) {
	console.error(`fresh-baseline: ${price.reason}`);
	process.exit(2);
}

const files = [];
try {
	for (const entry of readdirSync(join(agentDir, "sessions"), {
		recursive: true,
		withFileTypes: true,
	})) {
		if (!entry.isFile()) continue;
		const path = join(entry.parentPath ?? entry.path ?? "", entry.name);
		if (!/\/run-\d+\/session\.jsonl$/.test(path)) continue;
		if (path.includes("subagent-artifacts")) continue;
		files.push(path);
	}
} catch (e) {
	console.error(`fresh-baseline: cannot read ${join(agentDir, "sessions")}: ${String(e)}`);
	process.exit(2);
}
files.sort();

const entries = sessionFreshEntries(files, price.price);
if (entries.length === 0) {
	console.error("fresh-baseline: no fresh segments found in the session store");
	process.exit(2);
}
if (!writeFreshBaseline(entries, outPath)) {
	console.error(`fresh-baseline: could not write ${outPath}`);
	process.exit(2);
}
const classes = new Map();
for (const e of entries) classes.set(e.cls, (classes.get(e.cls) || 0) + 1);
console.log(
	`fresh-baseline: ${entries.length} entries from ${files.length} run transcripts → ${outPath} (${[...classes].map(([c, n]) => `${c}:${n}`).join(" ")})`,
);
