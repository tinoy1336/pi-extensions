/**
 * search.probe — deterministic checks for fleet_search's safety, bounds and
 * registration/filtering.
 *
 * Run: `node --experimental-strip-types search.probe.ts` from packages/fleet.
 * Scratch HOME/project roots are created before importing the extension.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "pi-fleet-search-probe-"));
const home = join(scratch, "home");
const project = join(scratch, "project");
const outside = join(scratch, "outside");
process.env.HOME = home;
process.env.XDG_STATE_HOME = join(scratch, "state");
process.env.XDG_RUNTIME_DIR = join(scratch, "runtime");
process.env.XDG_CONFIG_HOME = join(scratch, "xdg-config");
process.env.XDG_CACHE_HOME = join(scratch, "xdg-cache");
process.env.PI_SUBAGENTS_TEMP_ROOT = join(scratch, "subagents");
process.env.PI_CODING_AGENT_DIR = join(scratch, "agent");
delete process.env.PI_SUBAGENT_CHILD;
delete process.env.PI_FOREMAN;
for (const dir of [home, project, outside]) mkdirSync(dir, { recursive: true });
mkdirSync(join(home, "dev/proj"), { recursive: true });
mkdirSync(join(home, ".pi/agent/sessions"), { recursive: true });
writeFileSync(join(home, ".pi/agent/sessions/leak.txt"), "secret-needle-only-in-state\n");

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

try {
	const {
		DEFAULT_LIMIT,
		FLEET_SEARCH_TOOL,
		MAX_LINE_CHARS,
		MAX_RESULTS,
		forbiddenRoots,
		isForbiddenPath,
		searchFiles,
	} = await import("./search.ts");
	const mode = await import("./mode.ts");

	const many = Array.from({ length: 70 }, (_, i) => `needle line ${i}`).join("\n");
	writeFileSync(
		join(project, "main.ts"),
		`${many}\nconst long = "${"x".repeat(300)} needle end";\n`,
	);
	writeFileSync(join(project, "unique.ts"), "only-here token\n");
	writeFileSync(join(project, "none.ts"), "unrelated\n");
	const skippedDirs = [
		".git",
		"node_modules",
		".cache",
		".context-mode",
		".pi",
		".local",
		".config",
		".ssh",
		"sessions",
		"transcripts",
	];
	for (const d of skippedDirs) {
		mkdirSync(join(project, d), { recursive: true });
		writeFileSync(join(project, d, "leak.txt"), "leak-needle\n");
	}
	for (const f of [".env", "auth.json", "credentials.json", "x.pem", "x.key", "x.png"]) {
		writeFileSync(join(project, f), "secret-needle\n");
	}
	writeFileSync(join(project, "binary.dat"), "abc\0needle\n");
	writeFileSync(join(outside, "external.ts"), "outside-needle\n");
	symlinkSync(join(outside, "external.ts"), join(project, "link.ts"));
	symlinkSync(outside, join(project, "linkdir"));

	const env = process.env;
	const roots = forbiddenRoots(env);
	check(
		"forbidden roots include HOME state trees and XDG/agent paths",
		roots.includes(join(home, ".pi")) &&
			roots.includes(join(home, ".local")) &&
			roots.includes(join(home, ".context-mode")) &&
			roots.includes(join(home, ".ssh")) &&
			roots.includes(process.env.XDG_RUNTIME_DIR ?? ""),
		roots.join(", "),
	);
	check(
		"home itself and state trees are refused; a project below home is allowed",
		isForbiddenPath(home, env) &&
			isForbiddenPath(join(home, ".pi/agent/sessions/leak.txt"), env) &&
			!isForbiddenPath(join(home, "dev/proj"), env),
	);

	const limited = await searchFiles(project, { query: "needle" }, env);
	check(
		"limit defaults to DEFAULT_LIMIT and marks truncation",
		limited.ok &&
			limited.truncated &&
			limited.matches.filter((m) => !m.context).length <= DEFAULT_LIMIT,
		`matches=${limited.matches.length} reason=${limited.truncationReason}`,
	);
	check(
		"limit hits stop at the cap",
		limited.matches.filter((m) => !m.context).length === DEFAULT_LIMIT,
	);

	const hard = await searchFiles(project, { query: "needle", limit: 9999 }, env);
	check(
		"limit is clamped to MAX_RESULTS",
		hard.ok && hard.matches.filter((m) => !m.context).length <= MAX_RESULTS,
	);

	const exact = await searchFiles(project, { query: "only-here" }, env);
	check(
		"literal match returns path:line and count",
		exact.ok &&
			exact.matches.some(
				(m) => m.path === "unique.ts" && m.line === 1 && m.text.includes("only-here"),
			) &&
			exact.matches.filter((m) => !m.context).length === 1,
		JSON.stringify(exact.matches),
	);
	const none = await searchFiles(project, { query: "absent-token" }, env);
	check(
		"no matches is an explicit success with zero matches",
		none.ok && none.matches.length === 0,
	);
	const clipped = await searchFiles(project, { query: "needle end", limit: 2 }, env);
	check(
		"long lines are clipped",
		clipped.ok &&
			clipped.matches.some(
				(m) =>
					m.text.length <= MAX_LINE_CHARS + " [line clipped]".length &&
					m.text.endsWith("[line clipped]"),
			) &&
			clipped.linesClipped > 0,
	);
	const ctxResult = await searchFiles(
		project,
		{ query: "needle line 3", context: 1, limit: 1 },
		env,
	);
	check(
		"context lines are bounded and marked",
		ctxResult.ok &&
			ctxResult.matches.some((m) => !m.context) &&
			ctxResult.matches.some((m) => m.context),
		JSON.stringify(ctxResult.matches),
	);

	check(
		"skipped directories and credential/binary/symlink files never yield matches",
		!limited.matches.some(
			(m) =>
				m.path.includes(".git/") ||
				m.path.includes("node_modules/") ||
				m.path.includes(".cache/") ||
				m.path.includes(".context-mode/") ||
				m.path.includes(".pi/") ||
				m.path.includes("sessions/") ||
				m.path === ".env" ||
				m.path === "auth.json" ||
				m.path === "x.pem" ||
				m.path === "x.png" ||
				m.path === "binary.dat" ||
				m.path === "link.ts" ||
				m.path.startsWith("linkdir/"),
		) &&
			limited.filesSkipped > 0 &&
			limited.dirsSkipped > 0,
		`filesSkipped=${limited.filesSkipped} dirsSkipped=${limited.dirsSkipped}`,
	);
	const outsideSearch = await searchFiles(project, { query: "outside-needle" }, env);
	check(
		"symlinked outside content is not searched",
		outsideSearch.ok && outsideSearch.matches.length === 0,
	);

	for (const pathArg of ["../outside", outside, ".git", ".env", "link.ts"]) {
		const refused = await searchFiles(project, { query: "needle", path: pathArg }, env);
		check(
			`path '${pathArg}' is refused`,
			!refused.ok && refused.refused === true,
			String(refused.message),
		);
	}
	const homeRefused = await searchFiles(home, { query: "secret" }, env);
	check("searching HOME itself is refused", !homeRefused.ok && homeRefused.refused === true);
	const stateRefused = await searchFiles(join(home, ".pi"), { query: "secret" }, env);
	check(
		"searching an agent state root is refused",
		!stateRefused.ok && stateRefused.refused === true,
	);

	const source = readFileSync(new URL("./search.ts", import.meta.url), "utf8");
	check(
		"search module uses no shell or child_process",
		!/node:child_process|\bspawn\b|\bexec\b|\bexecFile\b/.test(source),
	);

	check(
		"FOREMAN_TOOLS includes fleet_search",
		(mode.FOREMAN_TOOLS as readonly string[]).includes(FLEET_SEARCH_TOOL),
	);
	check(
		"FLEET_OWNED_TOOLS contains fleet and fleet_search",
		(mode.FLEET_OWNED_TOOLS as readonly string[]).includes("fleet") &&
			(mode.FLEET_OWNED_TOOLS as readonly string[]).includes(FLEET_SEARCH_TOOL),
	);

	// Real extension registration/filter check.
	const handlers = new Map<string, Array<(e: unknown, c?: unknown) => unknown>>();
	const tools = new Map<string, any>();
	let activeTools = ["fleet", "fleet_search", "read", "subagent"];
	const pi = {
		on(name: string, handler: (e: unknown, c?: unknown) => unknown) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
			return () => {};
		},
		registerTool(tool: any) {
			tools.set(tool.name, tool);
		},
		registerCommand() {},
		events: { on() {}, emit() {} },
		getActiveTools: () => activeTools,
		setActiveTools: (next: string[]) => {
			activeTools = next;
		},
		getAllTools: () => [...tools.keys()].map((name) => ({ name })),
	};
	const mod = await import("./index.ts");
	mod.default(pi as never);
	const ctx = (id: string, cwd = project) => ({
		cwd,
		sessionManager: { getSessionId: () => id, getSessionFile: () => undefined },
		ui: { notify: () => undefined },
	});
	for (const h of handlers.get("session_start") ?? []) h({}, ctx("non-foreman"));
	check(
		"non-foreman session_start removes both fleet-owned tools",
		!activeTools.includes("fleet") &&
			!activeTools.includes("fleet_search") &&
			activeTools.includes("read"),
		activeTools.join(", "),
	);
	const modeDir = join(home, ".local/pi/foreman/roster");
	mkdirSync(modeDir, { recursive: true });
	writeFileSync(
		join(modeDir, "mode-search-foreman.json"),
		JSON.stringify({ on: true, sessionId: "search-foreman", since: Date.now() }),
	);
	for (const h of handlers.get("session_start") ?? []) h({}, ctx("search-foreman"));
	check(
		"foreman activation includes fleet_search and fleet",
		activeTools.includes("fleet") && activeTools.includes("fleet_search"),
		activeTools.join(", "),
	);
	check(
		"fleet tool has executionMode sequential",
		tools.get("fleet")?.executionMode === "sequential",
	);
	const searchTool = tools.get(FLEET_SEARCH_TOOL);
	const executed = await searchTool.execute(
		"search-call",
		{ query: "only-here" },
		null,
		null,
		ctx("search-foreman"),
	);
	const text = String(executed?.content?.[0]?.text ?? "");
	check(
		"fleet_search execute returns bounded text with counts",
		text.includes("only-here") && text.includes("unique.ts:1:") && text.includes("files scanned"),
		text.slice(0, 180),
	);
	const empty = await searchTool.execute(
		"search-none",
		{ query: "absent-token" },
		null,
		null,
		ctx("search-foreman"),
	);
	check(
		"fleet_search execute reports no matches explicitly",
		String(empty?.content?.[0]?.text ?? "").includes("(no matches)"),
	);
	const refusedTool = await searchTool.execute(
		"search-refuse",
		{ query: "x", path: "../" },
		null,
		null,
		ctx("search-foreman"),
	);
	check(
		"fleet_search execute reports refusal explicitly",
		String(refusedTool?.content?.[0]?.text ?? "").startsWith("fleet_search refused:"),
	);

	console.log("");
	if (failures > 0) {
		console.error(`search probe failed: ${failures} of ${checks} checks`);
		process.exitCode = 1;
	} else {
		console.log(`search probe passed: ${checks} checks`);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
