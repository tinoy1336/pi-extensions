/**
 * index.probe — the executable probe for the sudo_approve promptd request shape.
 *
 * Run: `node --experimental-strip-types index.probe.ts` from `packages/sudo-approve`.
 *
 * The primary approval path must reach v2 promptd through the router's token CLI:
 * `tinshell-route promptd approve <payload-b64>`. A combined second argument, a
 * stale `ags`/`io.Astal` probe or a fallback on `error: cancelled` breaks the
 * desktop approval flow while the tool still loads. This probe drives the real
 * extension in a bounded child against a scratch router and sudo: the router
 * records its argv and answers `error: cancelled` (the approver dismissing the
 * window), so no dialog, password, root command or machine path is touched.
 *
 * Cases: router argv tokens, decoded approve payload, cancelled reply treated as
 * a promptd denial without the TUI fallback, and the scratch tree removed.
 */
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

if (process.argv[2] === "--run") {
	const mod = await import("./index.ts");
	let tool:
		| {
				name: string;
				execute?: (...args: unknown[]) => Promise<
					| {
							content?: Array<{ text?: string }>;
							details?: { decision?: string; channel?: string };
					  }
					| undefined
				>;
		  }
		| undefined;
	const api = {
		registerTool: (registered: typeof tool) => {
			tool = registered;
		},
	};
	mod.default(api as unknown as ExtensionAPI);
	if (!tool?.execute) {
		console.error("sudo_approve did not register");
		process.exit(1);
	}
	let fallbackCalled = false;
	const ctx = {
		ui: {
			confirm: () => {
				fallbackCalled = true;
				return false;
			},
			input: () => "",
		},
	};
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 10_000);
	const result = await tool.execute(
		"probe",
		{
			commands: [{ command: "true", justification: "probe command" }],
			justification: "probe batch",
		},
		controller.signal,
		undefined,
		ctx,
	);
	clearTimeout(timer);
	console.log(
		`fallbackCalled=${fallbackCalled} decision=${result?.details?.decision ?? ""} channel=${result?.details?.channel ?? ""}`,
	);
	console.log(`text=${result?.content?.[0]?.text ?? ""}`);
} else {
	const scratch = mkdtempSync(join(tmpdir(), "pi-sudo-approve-probe-"));
	const home = join(scratch, "home");
	const bin = join(scratch, "bin");
	const runtime = join(scratch, "runtime");
	const logPath = join(scratch, "router-args.log");
	const routerPath = join(scratch, "tinshell-route");
	mkdirSync(home, { recursive: true });
	mkdirSync(bin, { recursive: true });
	mkdirSync(runtime, { recursive: true });
	writeFileSync(
		routerPath,
		"#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$SUDO_APPROVE_PROBE_LOG\"\nprintf 'error: cancelled\\n'\nexit 1\n",
	);
	chmodSync(routerPath, 0o755);
	writeFileSync(join(bin, "sudo"), "#!/bin/sh\nexit 1\n");
	chmodSync(join(bin, "sudo"), 0o755);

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

	const child = spawnSync(
		process.execPath,
		["--experimental-strip-types", fileURLToPath(import.meta.url), "--run"],
		{
			env: {
				...process.env,
				HOME: home,
				XDG_RUNTIME_DIR: runtime,
				SUDO_APPROVE_ROUTE: routerPath,
				SUDO_APPROVE_PROBE_LOG: logPath,
				PATH: `${bin}:${process.env.PATH ?? ""}`,
			},
			stdio: ["ignore", "pipe", "pipe"],
			encoding: "utf8",
			timeout: 20_000,
		},
	);
	const out = child.stdout ?? "";
	const errOut = child.stderr ?? "";
	console.log("the router invocation");
	check(
		"the child ran to completion",
		child.status === 0,
		`exit=${child.status} signal=${child.signal ?? "none"}`,
	);
	const lines = (() => {
		try {
			return readFileSync(logPath, "utf8").trimEnd().split("\n");
		} catch {
			return [];
		}
	})();
	check(
		"the router was invoked once",
		lines.length === 3,
		lines.length ? `${lines.length} arg(s)` : "no log",
	);
	check("the first token is the app namespace", lines[0] === "promptd", lines[0] ?? "(none)");
	check("the second token is the approve command", lines[1] === "approve", lines[1] ?? "(none)");
	let decoded: {
		commands?: Array<{ command?: string; justification?: string }>;
		justification?: string;
		cacheValid?: boolean;
	} = {};
	try {
		decoded = JSON.parse(Buffer.from(lines[2] ?? "", "base64").toString("utf8"));
	} catch {
		// Left empty; the payload check reports the failure.
	}
	check(
		"the payload is base64 JSON with the commands and justification",
		decoded.commands?.[0]?.command === "true" &&
			decoded.commands?.[0]?.justification === "probe command" &&
			decoded.justification === "probe batch" &&
			decoded.cacheValid === false,
		`${JSON.stringify(decoded)}${errOut ? ` stderr=${errOut.slice(0, 120)}` : ""}`,
	);

	console.log("the cancellation reply");
	check(
		"error: cancelled is a promptd denial",
		out.includes("decision=deny channel=promptd"),
		out.trim(),
	);
	check("the TUI fallback is not reached", out.includes("fallbackCalled=false"));
	check("the tool reports the denial", out.includes("Approval denied in the promptd window."));

	rmSync(scratch, { recursive: true, force: true });
	check("the scratch tree was removed", !existsSync(scratch));
	console.log("");
	if (failures > 0) {
		console.error(`sudo-approve probe failed: ${failures} of ${checks} checks`);
		process.exit(1);
	}
	console.log(`sudo-approve probe passed: ${checks} checks`);
}
