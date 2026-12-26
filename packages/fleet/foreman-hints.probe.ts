/**
 * foreman-hints.probe — verifies the fleet-owned message_end rewrite for
 * context-mode's foreman read denial, plus tool-set isolation.
 *
 * Run: `node --experimental-strip-types foreman-hints.probe.ts` from packages/fleet.
 * HOME and runtime paths point at a fresh scratch tree before the module loads.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "pi-fleet-foreman-hints-probe-"));
process.env.HOME = join(scratch, "home");
process.env.XDG_STATE_HOME = join(scratch, "state");
process.env.XDG_RUNTIME_DIR = join(scratch, "runtime");
process.env.PI_SUBAGENTS_TEMP_ROOT = join(scratch, "subagents");
process.env.PI_CODING_AGENT_DIR = join(scratch, "agent");
delete process.env.PI_SUBAGENT_CHILD;
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.XDG_STATE_HOME, { recursive: true });
mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
mkdirSync(process.env.PI_SUBAGENTS_TEMP_ROOT, { recursive: true });
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
const modeDir = join(process.env.HOME, ".local/pi/foreman/roster");
mkdirSync(modeDir, { recursive: true });
writeFileSync(
	join(modeDir, "mode-foreman-probe.json"),
	JSON.stringify({ on: true, sessionId: "foreman-probe", since: Date.now() }),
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

type Handler = (event: unknown, ctx?: unknown) => unknown;
const handlers = new Map<string, Handler[]>();
let activeTools = ["fleet", "fleet_search", "read", "subagent"];
const toolNames: string[] = [];
const pi = {
	on(name: string, handler: Handler) {
		handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		return () => {};
	},
	registerTool(tool: { name: string }) {
		toolNames.push(tool.name);
	},
	registerCommand() {},
	events: { on() {}, emit() {} },
	getActiveTools: () => activeTools,
	setActiveTools: (next: string[]) => {
		activeTools = next;
	},
	getAllTools: () => toolNames.map((name) => ({ name })),
};

try {
	const mod = await import("./index.ts");
	mod.default(pi as never);
	const ctx = (sessionId: string) => ({
		sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
		ui: { notify: () => undefined },
	});
	for (const h of handlers.get("session_start") ?? []) h({}, ctx("foreman-probe"));

	const fire = (name: string, event: unknown, sessionId: string) => {
		let last: unknown;
		for (const h of handlers.get(name) ?? []) {
			const result = h(event, ctx(sessionId));
			if (result !== undefined) last = result;
		}
		return last;
	};
	const denial =
		'context-mode: 159068 B file, over the one-read limit. Call ctx_execute({language:"shell",code:"cat \\"$CTX_FILE\\"",file:"/home/x/project/big.ts"})';
	const message = (overrides: Record<string, unknown> = {}) => ({
		role: "toolResult",
		toolName: "read",
		toolCallId: "call-1",
		isError: true,
		content: [{ type: "text", text: denial }],
		details: { preserved: true },
		usage: { totalTokens: 3 },
		timestamp: 123,
		...overrides,
	});

	const rewritten = fire("message_end", { message: message() }, "foreman-probe") as
		| { message?: Record<string, any> }
		| undefined;
	check(
		"foreman read denial is rewritten to offset/limit guidance",
		typeof rewritten?.message?.content?.[0]?.text === "string" &&
			rewritten.message.content[0].text.includes("offset") &&
			rewritten.message.content[0].text.includes("limit") &&
			rewritten.message.content[0].text.includes("read") &&
			!rewritten.message.content[0].text.includes("ctx_execute") &&
			rewritten.message.content[0].text.includes("159068-byte file"),
		String(rewritten?.message?.content?.[0]?.text ?? "no rewrite"),
	);
	check(
		"rewrite preserves message identity and metadata",
		rewritten?.message?.role === "toolResult" &&
			rewritten?.message?.toolName === "read" &&
			rewritten?.message?.toolCallId === "call-1" &&
			rewritten?.message?.isError === true &&
			rewritten?.message?.details?.preserved === true &&
			rewritten?.message?.timestamp === 123,
	);
	check(
		"non-foreman session is untouched",
		fire("message_end", { message: message() }, "other-session") === undefined,
	);
	check(
		"non-read error is untouched",
		fire(
			"message_end",
			{ message: message({ toolName: "bash", content: [{ type: "text", text: denial }] }) },
			"foreman-probe",
		) === undefined,
	);
	check(
		"non-error result is untouched",
		fire("message_end", { message: message({ isError: false }) }, "foreman-probe") === undefined,
	);
	check(
		"range denial is left unchanged",
		fire(
			"message_end",
			{
				message: message({
					content: [
						{
							type: "text",
							text: "context-mode: 20000-byte file, over the one-read limit. Read \"/tmp/a\" in parts with offset and limit, or sed -n '1,200p'.",
						},
					],
				}),
			},
			"foreman-probe",
		) === undefined,
	);
	const twice = fire(
		"message_end",
		{
			message: {
				...message(),
				content: [{ type: "text", text: rewritten?.message?.content?.[0]?.text ?? "" }],
			},
		},
		"foreman-probe",
	);
	check("already-rewritten text is idempotent", twice === undefined);

	check(
		"fleet_search and fleet are synchronously registered",
		toolNames.includes("fleet") && toolNames.includes("fleet_search"),
		toolNames.join(", "),
	);
	check(
		"foreman activation keeps fleet_search active",
		activeTools.includes("fleet_search") && activeTools.includes("fleet"),
		activeTools.join(", "),
	);
	check(
		"message_end changed no tool set",
		activeTools.length === 2 && activeTools.every((n) => n === "fleet" || n === "fleet_search"),
		activeTools.join(", "),
	);

	console.log("");
	if (failures > 0) {
		console.error(`foreman-hints probe failed: ${failures} of ${checks} checks`);
		process.exitCode = 1;
	} else {
		console.log(`foreman-hints probe passed: ${checks} checks`);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
