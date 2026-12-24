/**
 * tool-args.probe — executable checks for fleet tool argument validation:
 * artifact paths may be existing directories as well as files, and argument
 * refusals name the field to pass.
 *
 * Run: `node --experimental-strip-types tool-args.probe.ts` from `packages/fleet`.
 * HOME and the subagents temp root point at a scratch tree before index.ts loads.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "pi-fleet-tool-args-probe-"));
process.env.HOME = join(scratch, "home");
process.env.XDG_STATE_HOME = join(scratch, "state");
process.env.PI_SUBAGENTS_TEMP_ROOT = join(scratch, "subagents");
process.env.PI_FOREMAN = "1";
process.env.PI_SUBAGENT_CHILD = "";
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.PI_SUBAGENTS_TEMP_ROOT, { recursive: true });
const realDir = join(scratch, "real-dir");
mkdirSync(realDir, { recursive: true });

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
	const handlers: Record<string, Array<(...a: any[]) => any>> = {};
	const tools: any[] = [];
	const events = {
		on(event: string, cb: any) {
			if (!handlers[event]) handlers[event] = [];
			handlers[event].push(cb);
			return () => {};
		},
		emit(event: string, payload: any) {
			if (event === "subagents:rpc:v1:request") {
				setTimeout(() => {
					const replyEvent = `subagents:rpc:v1:reply:${payload.requestId}`;
					for (const cb of handlers[replyEvent] ?? [])
						cb({
							success: false,
							error: { code: "probe", message: "stop after validation" },
						});
				}, 0);
			}
		},
	};
	const pi: any = {
		events,
		on(event: string, cb: any) {
			if (!handlers[event]) handlers[event] = [];
			handlers[event].push(cb);
			return () => {};
		},
		registerTool(tool: any) {
			tools.push(tool);
		},
		registerCommand() {},
		sendMessage() {
			return true;
		},
		getActiveTools: () => tools.map((t) => t.name),
		setActiveTools() {},
		getAllTools: () => tools.map((t) => ({ name: t.name })),
	};
	const fleet = await import("./index.ts");
	fleet.default(pi);
	const ctx = {
		cwd: process.cwd(),
		hasUI: false,
		sessionManager: {
			getSessionId: () => "probe-session",
			getSessionFile: () => undefined,
			buildContextEntries: () => [],
			buildSessionProjection: () => ({ messages: [] }),
			getBranch: () => [],
			appendCustomEntry: () => "",
			appendMessage: () => {},
		},
		ui: { notify() {} },
	};
	for (const h of handlers.session_start ?? []) h({ reason: "startup" }, ctx);
	const tool = tools.find((t) => t.name === "fleet");
	async function call(args: Record<string, unknown>) {
		// Each fleet action is one assistant turn; advance the turn between calls.
		for (const h of handlers.message_start ?? []) h({ message: { role: "assistant" } });
		const result = await tool.execute("probe-call", args, null, null, ctx);
		return String(result?.content?.[0]?.text ?? "");
	}

	const dirHire = await call({
		action: "hire",
		name: "alice",
		scope: "test",
		owns: ["tmp/test/**"],
		exclusive: ["none"],
		task: ["do"],
		artifacts: [realDir],
	});
	check(
		"a real directory is accepted as an artifact path",
		!dirHire.includes("does not exist") && !dirHire.includes("neither a file nor a directory"),
		dirHire.slice(0, 120).replace(/\n/g, " "),
	);
	const missingHire = await call({
		action: "hire",
		name: "bob",
		scope: "missing-artifact",
		owns: ["tmp/missing/**"],
		exclusive: ["none"],
		task: ["do"],
		artifacts: [join(scratch, "not-here")],
	});
	check(
		"a missing artifact path is still refused with its path",
		missingHire.includes("does not exist") && missingHire.includes("not-here"),
		missingHire.slice(0, 160).replace(/\n/g, " "),
	);
	const roster = await import("./roster.ts");
	const r = roster.load("probe-session");
	const carol = roster.newWorker("carol", "test");
	carol.asyncRunId = "00000000-0000-4000-8000-000000000001";
	carol.runIds = [carol.asyncRunId];
	carol.state = "completed";
	carol.authored = [realDir];
	r.crew.push(carol);
	roster.save(r);
	const dirAssign = await call({
		action: "assign",
		name: "carol",
		scope: "test",
		owns: ["tmp/test/**"],
		exclusive: ["none"],
		task: ["again"],
		artifacts: [realDir],
	});
	check(
		"assign accepts a real directory artifact path",
		!dirAssign.includes("does not exist") && !dirAssign.includes("neither a file nor a directory"),
		dirAssign.slice(0, 120).replace(/\n/g, " "),
	);
	const missingAssign = await call({
		action: "assign",
		name: "carol",
		scope: "test",
		owns: ["tmp/test/**"],
		exclusive: ["none"],
		task: ["again"],
		artifacts: [join(scratch, "not-here-assign")],
	});
	check(
		"assign refuses a missing artifact path with its path",
		missingAssign.includes("does not exist") && missingAssign.includes("not-here-assign"),
		missingAssign.slice(0, 160).replace(/\n/g, " "),
	);
	const missingScope = await call({ action: "items", op: "add", itemText: "missing scope" });
	check(
		"items add without scope names the scope field to pass",
		missingScope.includes("items add needs scope") && missingScope.includes("pass the scope field"),
		missingScope.slice(0, 180).replace(/\n/g, " "),
	);

	console.log("");
	if (failures > 0) {
		console.error(`tool-args probe failed: ${failures} of ${checks} checks`);
		process.exitCode = 1;
	} else {
		console.log(`tool-args probe passed: ${checks} checks`);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
