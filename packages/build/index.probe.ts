/**
 * index.probe — the executable probe for the bounded build runner.
 *
 * Run: `node --experimental-strip-types index.probe.ts` from `packages/build`.
 *
 * This tool exists so a build's output never lands in the conversation, so its whole
 * value is the summary it returns: the exit code, the line count, the log path, and the
 * error lines it chose to show with the caps that bound them. A silent change to the
 * caps or to the environment it hands the child either floods a context or hides the
 * one line that mattered, and no workspace gate reads either.
 *
 * It drives the registered tool entry, which spawns a real child: every command it runs
 * is `printf`/`sh` against no target, each with a short timeout of its own, and the log
 * file the tool writes is deleted in the same run. The environment case sets a marker
 * the tool is supposed to strip, so the child itself reports whether the strip happened.
 *
 * Cases: a clean run, a failing exit code, the extraction of error lines, the cap on how
 * many are shown, the tail shown when nothing matched, the roots line for a session with
 * no crew store, the environment the child receives, and the shared sccache directory
 * staying outside a worker root that io-guard prunes on retirement.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "pi-build-probe-"));
process.env.HOME = scratch;
process.env.XDG_CACHE_HOME = join(scratch, "xdg-cache");
process.env.TMPDIR = scratch;
// The tool strips this prefix from the child's environment; the child reports it back.
process.env.PI_SUBAGENT = "1";

const {
	default: build,
	buildEnvironment,
	resolveBuildContext,
	sharedSccacheDir,
} = await import("./index.ts");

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

type Tool = {
	name: string;
	execute: (
		id: string,
		params: { command: string; cwd?: string; timeoutMs?: number },
	) => Promise<{
		content: Array<{ type: string; text: string }>;
	}>;
};

let tool: Tool | undefined;
const api = {
	on: () => {},
	registerTool: (registered: unknown) => {
		tool = registered as Tool;
	},
	registerCommand: () => {},
	getActiveTools: () => [],
	setActiveTools: () => {},
	appendEntry: () => {},
	events: { on: () => {}, emit: () => {} },
};
build(api as never);
if (!tool) throw new Error("the extension registered no tool");
const buildTool: Tool = tool;

const logs: string[] = [];
/** The per-worker isolation root the first run reported, when it reported one. */
let isolatedRoot: string | undefined;

/** Run one command through the entry and return the summary text it produced. */
async function run(command: string): Promise<{ text: string; logPath: string }> {
	const result = await buildTool.execute("probe", { command, timeoutMs: 20_000 });
	const text = result.content.map((part) => part.text).join("\n");
	const logPath = /log=(\S+)/.exec(text)?.[1] ?? "";
	if (logPath) logs.push(logPath);
	if (isolatedRoot === undefined) isolatedRoot = /roots out=(\S+)/.exec(text)?.[1];
	return { text, logPath };
}

try {
	console.log("a clean run");
	const clean = await run("printf 'hello\\n'");
	check("the exit code is reported", clean.text.includes("exit=0"), clean.text.split("\n")[0]);
	check("the line count is reported", /lines=\d+/.test(clean.text), clean.text.split("\n")[0]);
	check("the duration is reported", /duration=[\d.]+s/.test(clean.text));
	check("the log path is reported", clean.logPath !== "", clean.logPath);
	check("and the log was written", existsSync(clean.logPath), clean.logPath);
	check(
		"a crew root, when one is reported, is one this probe owns",
		isolatedRoot === undefined || isolatedRoot.startsWith(scratch),
		clean.text.split("\n")[1] ?? "",
	);
	check(
		"the roots line says which shape it is",
		(clean.text.split("\n")[1] ?? "").startsWith("roots "),
		clean.text.split("\n")[1],
	);
	check(
		"a clean run shows the tail rather than nothing",
		clean.text.includes("no error/warning lines matched") && clean.text.includes("hello"),
		clean.text.split("\n").slice(-2).join(" | "),
	);

	console.log("a failing command");
	const failing = await run("printf 'done\\n'; exit 3");
	check(
		"the non-zero exit is reported",
		failing.text.includes("exit=3"),
		failing.text.split("\n")[0],
	);

	console.log("error lines, and the cap on them");
	const few = await run('for i in 1 2 3 4 5; do echo "error $i"; done; echo fine');
	check(
		"the matched lines are counted",
		few.text.includes("5 error/warning line(s), showing 5:"),
		few.text.split("\n").slice(-6)[0],
	);
	check("and shown", few.text.includes("error 5"));
	const many = await run('for i in $(seq 1 40); do echo "error $i"; done');
	check(
		"past the cap only the cap is shown",
		many.text.includes("40 error/warning line(s), showing 30:"),
		many.text.split("\n").slice(-31)[0],
	);
	check(
		"with the remainder counted",
		many.text.includes("(+10 matched lines"),
		many.text.split("\n").slice(-1)[0],
	);

	console.log("the environment the child receives");
	const env = await run("printenv PI_SUBAGENT || echo STRIPPED");
	check(
		"a subagent marker is stripped before the build",
		env.text.includes("STRIPPED"),
		env.text.split("\n").slice(-1)[0],
	);
	const session = await run("printenv PI_SESSION_ID || echo STRIPPED");
	check(
		"so is the session id",
		session.text.includes("STRIPPED"),
		session.text.split("\n").slice(-1)[0],
	);
	const kept = await run("printenv HOME");
	check(
		"the rest of the environment is kept",
		kept.text.includes(scratch),
		kept.text.split("\n").slice(-1)[0],
	);

	console.log("crew roots, shared sccache and root pruning");
	process.env.PI_SUBAGENT_CHILD = "1";
	process.env.PI_SUBAGENT_EXTENSION_BINDINGS = JSON.stringify({
		"fleet/1": { worker: "probe-build-worker", scope: "probe", owns: ["**"], exclusive: [] },
	});
	const crew = await resolveBuildContext();
	if (!crew.roots || !crew.ioRoot) throw new Error("probe expected a crew build context");
	const workerRoot = join(crew.ioRoot, "build", crew.roots.worker ?? "");
	const inside = (parent: string, child: string): boolean => {
		const rel = relative(parent, child);
		return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
	};
	const crewEnv = buildEnvironment(crew.roots);
	const sharedCachePath = crewEnv.SCCACHE_DIR;
	if (!sharedCachePath) throw new Error("probe expected a shared sccache directory");
	const expectedSccache = join(scratch, "xdg-cache", "sccache");
	check(
		"a crew build keeps its private output, cache and temp roots",
		crew.roots.crew &&
			inside(workerRoot, crew.roots.output) &&
			inside(workerRoot, crew.roots.cache) &&
			inside(workerRoot, crew.roots.tmp),
		workerRoot,
	);
	check(
		"the build environment keeps private caches and temp inside the worker root",
		crewEnv.CARGO_TARGET_DIR === crew.roots.output &&
			crewEnv.XDG_CACHE_HOME === crew.roots.cache &&
			crewEnv.CCACHE_DIR === join(crew.roots.cache, "ccache") &&
			crewEnv.npm_config_cache === join(crew.roots.cache, "npm") &&
			crewEnv.TMPDIR === crew.roots.tmp,
	);
	check(
		"sccache points at the stable per-user cache, not the worker root",
		crewEnv.SCCACHE_DIR === expectedSccache &&
			sharedSccacheDir(process.env) === expectedSccache &&
			!inside(workerRoot, crewEnv.SCCACHE_DIR) &&
			!inside(crew.ioRoot, crewEnv.SCCACHE_DIR),
		String(crewEnv.SCCACHE_DIR),
	);
	const otherRoots = {
		output: join(crew.ioRoot, "build", "other-worker", "out"),
		cache: join(crew.ioRoot, "build", "other-worker", "cache"),
		tmp: join(crew.ioRoot, "build", "other-worker", "tmp"),
		crew: true,
		worker: "other-worker",
	};
	const otherEnv = buildEnvironment(otherRoots);
	check(
		"every worker's build environment names the same shared sccache directory",
		otherEnv.SCCACHE_DIR === crewEnv.SCCACHE_DIR && otherEnv.TMPDIR === otherRoots.tmp,
	);
	const fallbackEnv = buildEnvironment(crew.roots, { HOME: join(scratch, "home") });
	check(
		"the shared sccache directory falls back to HOME/.cache when XDG_CACHE_HOME is unset",
		fallbackEnv.SCCACHE_DIR === join(scratch, "home", ".cache", "sccache"),
		String(fallbackEnv.SCCACHE_DIR),
	);
	mkdirSync(join(crew.roots.output, "prune-fixture"), { recursive: true });
	writeFileSync(join(crew.roots.output, "prune-fixture", "blob.bin"), "x".repeat(1024));
	mkdirSync(sharedCachePath, { recursive: true });
	writeFileSync(join(sharedCachePath, "probe-marker"), "shared");
	const { pruneBuildRoot } = await import("@tinoy/pi-io-guard/reap.ts");
	const prunedBytes = pruneBuildRoot(crew.ioRoot, crew.roots.worker ?? "");
	check(
		"pruneBuildRoot removes the retired worker's build root",
		prunedBytes >= 1024 && !existsSync(workerRoot),
		`${prunedBytes} bytes`,
	);
	check(
		"pruning a worker root leaves the shared sccache cache intact",
		existsSync(join(sharedCachePath, "probe-marker")),
	);
	const afterPrune = await run(
		"printf '%s\\n' \"$SCCACHE_DIR\"; mkdir -p \"$SCCACHE_DIR/tmp\" && printf 'ok\\n'",
	);
	check(
		"a build after prune still reports the shared sccache directory",
		afterPrune.text.includes(sharedCachePath),
		afterPrune.text.split("\n").slice(-3)[0],
	);
	check(
		"so sccache can recreate its own temp directory",
		afterPrune.text.includes("ok") && existsSync(join(sharedCachePath, "tmp")),
	);
} finally {
	for (const log of logs) {
		try {
			unlinkSync(log);
		} catch {
			/* already gone */
		}
	}
	rmSync(scratch, { recursive: true, force: true });
}

console.log("");
if (failures > 0) {
	console.error(`build probe failed: ${failures} of ${checks} checks`);
	process.exit(1);
}
console.log(`build probe passed: ${checks} checks`);
