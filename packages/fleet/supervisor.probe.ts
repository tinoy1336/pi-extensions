/**
 * supervisor.probe — checks for the supervisor channel read side and the foreman
 * tool set's reply/status tools.
 *
 * Run: `node --experimental-strip-types supervisor.probe.ts` from `packages/fleet`.
 * Uses a scratch PI_SUBAGENTS_TEMP_ROOT and HOME so no live channel or mode file is
 * touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalFor } from "./supervisor.ts";

const scratch = mkdtempSync(join(tmpdir(), "pi-fleet-supervisor-probe-"));
process.env.HOME = join(scratch, "home");
process.env.PI_SUBAGENTS_TEMP_ROOT = join(scratch, "subagents");
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.PI_SUBAGENTS_TEMP_ROOT, { recursive: true });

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
	const channelDir = join(
		process.env.PI_SUBAGENTS_TEMP_ROOT,
		"supervisor-channels",
		"run-1-worker-0",
	);
	const requests = join(channelDir, "requests");
	mkdirSync(requests, { recursive: true });
	writeFileSync(
		join(requests, "req-ok.json"),
		JSON.stringify({
			type: "subagent.supervisor.request",
			id: "req-ok",
			runId: "run-1",
			reason: "need_decision",
			message: "may I widen?",
			expectsReply: true,
			expiresAt: 2_000,
		}),
	);
	writeFileSync(
		join(requests, "req-old.json"),
		JSON.stringify({
			type: "subagent.supervisor.request",
			id: "req-old",
			runId: "run-1",
			reason: "need_decision",
			message: "expired",
			expectsReply: true,
			expiresAt: 1_000,
		}),
	);
	writeFileSync(
		join(requests, "req-progress.json"),
		JSON.stringify({
			type: "subagent.supervisor.request",
			id: "req-progress",
			runId: "run-1",
			reason: "progress_update",
			message: "update",
			expectsReply: false,
		}),
	);
	const ok = approvalFor("run-1", "req-ok", 1_500);
	check("approvalFor reads a live decision request", ok.ok && ok.request.id === "req-ok");
	const expired = approvalFor("run-1", "req-old", 1_500);
	check("approvalFor refuses an expired request", !expired.ok);
	const wrongRun = approvalFor("run-2", "req-ok", 1_500);
	check("approvalFor refuses a request from another run", !wrongRun.ok);
	const progress = approvalFor("run-1", "req-progress", 1_500);
	check("approvalFor refuses a progress update", !progress.ok);

	const mode = await import("./mode.ts");
	const names = mode.FOREMAN_TOOLS as readonly string[];
	check(
		"foreman tool set includes subagent_reply and subagent_status",
		names.includes("subagent_reply") && names.includes("subagent_status"),
	);
	const registered = [
		"fleet",
		"read",
		"image_read",
		"todo",
		"io_status",
		"write",
		"subagent_reply",
		"subagent_status",
		"ipc",
	];
	let active: string[] = ["subagent", ...registered];
	const applied = mode.activate(
		{
			getActiveTools: () => active,
			setActiveTools: (next: string[]) => {
				active = next;
			},
			getAllTools: () => registered.map((name) => ({ name })),
		},
		"probe-session",
	);
	check(
		"foreman activation keeps reply and status active",
		applied.ok && active.includes("subagent_reply") && active.includes("subagent_status"),
		JSON.stringify(active),
	);

	console.log("");
	if (failures > 0) {
		console.error(`supervisor probe failed: ${failures} of ${checks} checks`);
		process.exitCode = 1;
	} else {
		console.log(`supervisor probe passed: ${checks} checks`);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
