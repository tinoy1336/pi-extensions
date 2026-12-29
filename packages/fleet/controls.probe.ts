/**
 * controls.probe — executable checks for claim lifecycle, leaseable exclusive
 * tokens, compact status helpers and the generated worker brief.
 *
 * Run: `node --experimental-strip-types controls.probe.ts` from `packages/fleet`.
 * Every store path is pointed at a scratch directory before its module is imported,
 * so the crew's live roster, claims and run records are never touched.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globOverlap } from "@tinoy/pi-ext-lib";
import { readClaim, writeClaim } from "@tinoy/pi-io-guard/claims.ts";
import { openRowsOf, planClosures, rowWorker } from "./board.ts";
import { workerBrief } from "./brief.ts";
import {
	broadClaimWarnings,
	moveClaimPaths,
	narrowOwns,
	pathWithinClaim,
	removeClaimPaths,
} from "./claim-ops.ts";
import {
	boundedSummary,
	claimConflict,
	completionNotice,
	failureNotice,
	providerBillingFailure,
	resumeClaim,
} from "./predicates.ts";

const scratch = mkdtempSync(join(tmpdir(), "pi-fleet-controls-probe-"));
process.env.HOME = join(scratch, "home");
process.env.PI_SUBAGENTS_TEMP_ROOT = join(scratch, "subagents");
process.env.XDG_STATE_HOME = join(scratch, "state");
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
	// ── generated brief ──────────────────────────────────────────────────────
	console.log("worker brief");
	const brief = workerBrief({ name: "alice", scope: "fleet tooling", taskText: "do the thing" });
	check(
		"names the worker and scope",
		brief.includes("your name is alice, your scope is fleet tooling"),
	);
	check("keeps board naming rule", brief.includes('"alice: <imperative subject>"'));
	check(
		"requires bounded shell commands",
		brief.includes("bound every shell command with `timeout`"),
	);
	check(
		"requires read/grep tools over shell file reads",
		brief.includes("use the `read` and `grep` tools"),
	);
	check(
		"provides test-isolation rule",
		brief.includes("stub `xdg-open`") &&
			brief.includes("`notify-send`") &&
			brief.includes("`systemctl`"),
	);
	check("keeps task after the rules", brief.endsWith("\ndo the thing"));

	// ── failure notices ──────────────────────────────────────────────────────
	console.log("failure notices");
	const billing = failureNotice({
		name: "alice",
		scope: "fleet tooling",
		outcome: "failed",
		reason: "HTTP 402: insufficient balance",
		record: "/tmp/run/status.json",
	});
	check(
		"provider/billing failure names the fault and the warm resume command",
		billing.includes("provider/billing error") &&
			billing.includes('fleet assign name:"alice" scope:"fleet tooling"') &&
			billing.includes("/tmp/run/status.json"),
		billing,
	);
	const worker = failureNotice({
		name: "alice",
		scope: "fleet tooling",
		outcome: "failed",
		reason: "exit code 1",
		record: null,
	});
	check(
		"ordinary worker failure keeps the roster hint",
		worker.includes("fleet roster") &&
			!worker.includes("provider/billing") &&
			worker.includes("(not retained)"),
		worker,
	);
	check(
		"provider detection accepts billing shapes and rejects ordinary output",
		providerBillingFailure("402 Payment Required") &&
			providerBillingFailure("insufficient quota") &&
			providerBillingFailure("credit balance is too low") &&
			!providerBillingFailure("exit code 1") &&
			!providerBillingFailure("printed billing table"),
	);
	const firstSentence = "First sentence is short. ";
	const verbose = `${firstSentence}${"Second sentence keeps going with details ".repeat(30)}`;
	const bounded = boundedSummary(verbose, 160);
	check(
		"bounded summary keeps whole sentences within its limit",
		bounded !== null && bounded.length <= 160 && bounded.endsWith("."),
		bounded ?? "null",
	);
	const longWord = boundedSummary("x".repeat(100), 40);
	check(
		"bounded summary never cuts mid-word",
		longWord !== null && longWord.length <= 40 && longWord.endsWith("…"),
		longWord ?? "null",
	);
	const completedNotice = completionNotice({
		name: "alice",
		scope: "fleet tooling",
		outcome: "completed",
		exitState: "completed",
		exitCode: 0,
		reportPath: "/tmp/report.md",
		summary: verbose,
		record: "/tmp/run/session.jsonl",
	});
	check(
		"completion notice leads with outcome, exit state and report path",
		completedNotice.includes("**alice** completed") &&
			completedNotice.includes("state: completed") &&
			completedNotice.includes("exit code: 0") &&
			completedNotice.includes("Report: /tmp/report.md") &&
			completedNotice.length < verbose.length,
	);
	const failedWithReport = completionNotice({
		name: "alice",
		outcome: "failed",
		reason: "exit code 1",
		reportPath: "/tmp/report.md",
		summary: firstSentence.trim(),
		record: null,
	});
	check(
		"failed completion notice carries report and bounded summary",
		failedWithReport.includes("Report: /tmp/report.md") &&
			failedWithReport.includes("Summary: First sentence is short.") &&
			failedWithReport.includes("(not retained)"),
	);

	// ── conflict names the actual wanted token ──────────────────────────────
	const collision = claimConflict(
		[{ path: "a/**", owner: "alice", since: 1 }],
		["b.ts", "a/inside.ts"],
	);
	check(
		"claimConflict returns the wanted token that actually collided",
		collision !== null && collision.wanted === "a/inside.ts" && collision.owner === "alice",
		JSON.stringify(collision),
	);

	// ── claim narrowing and moves ────────────────────────────────────────────
	console.log("claim operations");
	check(
		"a subpath is inside a directory claim",
		pathWithinClaim("crates/dock/src/a.ts", "crates/"),
	);
	check("a glob subpath is inside a directory claim", pathWithinClaim("crates/dock/**", "crates/"));
	check("a sibling path is outside a claim", !pathWithinClaim("crates/dock/**", "crates/ui/"));
	check(
		"nested glob claims overlap under the shared rule",
		globOverlap("crates/dock/sub/**", "crates/dock/**") &&
			globOverlap("crates/dock/src/a.ts", "crates/dock/**"),
	);
	check("disjoint glob claims do not overlap", !globOverlap("crates/ui/**", "crates/dock/**"));
	check("a parent path is not inside a file claim", !pathWithinClaim("crates/", "crates/dock/**"));

	const narrowed = narrowOwns(
		["crates/dock/**", "crates/ui/**"],
		["crates/dock/src/a.ts", "crates/dock/**"],
	);
	check(
		"narrow keeps the requested subset",
		narrowed.ok && narrowed.owns.join(",") === "crates/dock/src/a.ts,crates/dock/**",
		JSON.stringify(narrowed),
	);
	const widenedByNarrow = narrowOwns(["crates/dock/**"], ["crates/ui/**"]);
	check("narrow refuses a path outside the current claim", !widenedByNarrow.ok);

	const released = removeClaimPaths(["a.ts", "b.ts"], ["a.ts"]);
	check(
		"release removes the named path",
		released.remaining.join(",") === "b.ts" && released.removed.join(",") === "a.ts",
		JSON.stringify(released),
	);
	const missing = removeClaimPaths(["a.ts"], ["typo.ts"]);
	check("release reports a missing path", missing.missing.join(",") === "typo.ts");

	const moved = moveClaimPaths(["a.ts", "b.ts"], ["c.ts"], ["b.ts"]);
	check(
		"reassign moves paths between claims",
		moved.ok && moved.sourceOwns.join(",") === "a.ts" && moved.targetOwns.join(",") === "c.ts,b.ts",
		JSON.stringify(moved),
	);
	const badMove = moveClaimPaths(["a.ts"], ["c.ts"], ["missing.ts"]);
	check("reassign refuses a missing source path", !badMove.ok);

	const warnings = broadClaimWarnings(["crates/", "crates/dock/src/a.ts"]);
	check(
		"broad warning names a directory root only",
		warnings.length === 1 && warnings[0].includes("crates/"),
		JSON.stringify(warnings),
	);
	check(
		"a narrow file claim has no warning",
		broadClaimWarnings(["crates/dock/src/a.ts"]).length === 0,
	);

	// ── claim lifetime and report path resolution ─────────────────────────────
	console.log("claim lifetime and report path");
	const roster = await import("./roster.ts");
	const release = await import("./release.ts");
	const statusModule = await import("./status.ts");
	for (const state of ["completed", "failed", "stopped", "retired", "not-resumable"] as const) {
		const w = roster.newWorker("alice", "fleet");
		w.state = state;
		check(`${state} holds no roster claim`, !roster.holdsClaim(w));
	}
	for (const state of ["live", "idle", "retiring"] as const) {
		const w = roster.newWorker("alice", "fleet");
		w.state = state;
		check(`${state} keeps its roster claim`, roster.holdsClaim(w));
	}
	const ioRootPath = join(scratch, "io");
	writeClaim(
		ioRootPath,
		{ worker: "alice", sessionId: "s1", scope: "fleet", owns: ["a.ts"], exclusive: ["build"] },
		2,
	);
	const leasesModule = await import("./leases.ts");
	leasesModule.acquireLease({ token: "build", worker: "alice", sessionId: "s1", ttlSeconds: 60 });
	const settled = roster.newWorker("alice", "fleet");
	settled.state = "completed";
	settled.owns = ["a.ts"];
	const settledRoster = roster.fresh("s1");
	settledRoster.crew.push(settled);
	check(
		"a completed worker's claim is skipped by roster conflict checks",
		roster.claims(settledRoster).length === 0,
	);
	release.releaseSettledClaim(ioRootPath, settled);
	check(
		"releaseSettledClaim releases the worker's active leases",
		leasesModule.listActiveLeases().filter((l) => l.worker === "alice").length === 0,
	);
	const afterSettle = readClaim(ioRootPath, "alice");
	check(
		"releaseSettledClaim clears guard ownership at the next generation without a reclaim marker",
		afterSettle !== null &&
			afterSettle.owns.length === 0 &&
			afterSettle.exclusive.length === 0 &&
			afterSettle.generation === 3 &&
			afterSettle.reclaimedAt === undefined,
		JSON.stringify(afterSettle),
	);
	const explicitOwns = resumeClaim(afterSettle, { owns: ["b.ts"], exclusive: [] }, "alice");
	check(
		"a warm assign with explicit owns can publish a new claim after release",
		!("error" in explicitOwns) && explicitOwns.owns.join(",") === "b.ts",
	);
	const emptyFollowUp = resumeClaim(afterSettle, { owns: [], exclusive: [] }, "alice");
	check("a warm assign naming no owns after release is refused", "error" in emptyFollowUp);

	// A settled worker stays warm so its build root survives; a retired worker's
	// root is pruned because it never resumes.
	const buildOf = (name: string) => join(ioRootPath, "build", name);
	mkdirSync(join(buildOf("alice"), "out"), { recursive: true });
	writeFileSync(join(buildOf("alice"), "out", "blob.bin"), "x".repeat(2048));
	check(
		"releaseSettledClaim keeps the worker's build root for warm reuse",
		existsSync(buildOf("alice")),
	);
	const retiredWorker = roster.newWorker("bob", "fleet");
	mkdirSync(join(buildOf("bob"), "out"), { recursive: true });
	writeFileSync(join(buildOf("bob"), "out", "blob.bin"), "y".repeat(2048));
	release.releaseClaim(ioRootPath, retiredWorker);
	check("releaseClaim prunes the retired worker's build root", !existsSync(buildOf("bob")));

	const reportDir = join(scratch, "artifacts");
	const reportFile = join(reportDir, "report.md");
	const runLog = join(reportDir, "output-0.log");
	const reportSession = join(scratch, "child-session.jsonl");
	mkdirSync(reportDir, { recursive: true });
	writeFileSync(reportFile, "report body\n");
	writeFileSync(runLog, "run log\n");
	writeFileSync(join(reportDir, "alice_worker_output.md"), "composed output\n");
	writeFileSync(
		reportSession,
		`${JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: `Done. Report: ${reportFile}\nSummary line.` }] } })}\n`,
	);
	check(
		"report resolution rejects a directory and the run log, then finds the report file",
		statusModule.resolveReportPath({
			reportPath: reportDir,
			outputFile: runLog,
			artifactsDir: reportDir,
		}) === reportFile,
	);
	check(
		"report resolution reads a path named in the run's final transcript",
		statusModule.resolveReportPath({
			outputFile: runLog,
			sessionFile: reportSession,
		}) === reportFile,
	);
	check(
		"report resolution returns nothing rather than a directory or run log",
		statusModule.resolveReportPath({
			outputFile: runLog,
			artifactsDir: join(scratch, "empty-artifacts"),
		}) === null,
	);

	// ── leases ───────────────────────────────────────────────────────────────
	console.log("leaseable exclusive tokens");
	const leases = leasesModule;
	const leasePath = join(scratch, "leases.json");
	const t0 = 1_800_000_000_000;
	const first = leases.acquireLease(
		{ token: "build", worker: "alice", sessionId: "s1", ttlSeconds: 60 },
		{ now: t0, path: leasePath },
	);
	check("acquire grants a token", first.ok && first.lease.token === "build" && !first.renewed);
	const second = leases.acquireLease(
		{ token: "build", worker: "bob", sessionId: "s1", ttlSeconds: 60 },
		{ now: t0 + 1000, path: leasePath },
	);
	check(
		"a lease blocks another worker",
		!second.ok && second.conflict?.worker === "alice",
		second.ok ? "granted" : second.message,
	);
	const renewed = leases.acquireLease(
		{ token: "build", worker: "alice", sessionId: "s1", ttlSeconds: 120 },
		{ now: t0 + 2000, path: leasePath },
	);
	check(
		"renew extends the same holder",
		renewed.ok && renewed.renewed && renewed.lease.expiresAt === t0 + 2000 + 120_000,
		renewed.ok ? String(renewed.lease.expiresAt) : renewed.message,
	);
	const expired = leases.listActiveLeases(t0 + 3000 + 120_000, leasePath);
	check("an expired lease is no longer active", expired.length === 0);
	const afterExpiry = leases.acquireLease(
		{ token: "build", worker: "bob", sessionId: "s1", ttlSeconds: 30 },
		{ now: t0 + 3000 + 120_000, path: leasePath },
	);
	check(
		"another worker can acquire after expiry",
		afterExpiry.ok && afterExpiry.lease.worker === "bob",
	);
	const wrongRelease = leases.releaseLease("build", {
		worker: "alice",
		now: t0 + 3000 + 120_000,
		path: leasePath,
	});
	check("release refuses a non-holder", !wrongRelease.ok);
	const releasedLease = leases.releaseLease("build", {
		worker: "bob",
		now: t0 + 3000 + 120_000,
		path: leasePath,
	});
	check("release frees the token", releasedLease.ok);
	const noLease = leases.releaseLease("build", { now: t0 + 4000, path: leasePath });
	check("releasing an absent lease refuses", !noLease.ok);
	leases.acquireLease(
		{ token: "restart", worker: "alice", sessionId: "s1", ttlSeconds: 60 },
		{ now: t0, path: leasePath },
	);
	leases.acquireLease(
		{ token: "screen-input", worker: "alice", sessionId: "s1", ttlSeconds: 60 },
		{ now: t0, path: leasePath },
	);
	const freed = leases.releaseWorkerLeases("alice", { now: t0 + 1000, path: leasePath });
	check(
		"worker release frees all its leases",
		freed.length === 2 && leases.listActiveLeases(t0 + 1000, leasePath).length === 0,
	);

	// ── status helpers ───────────────────────────────────────────────────────
	console.log("compact status helpers");
	const status = await import("./status.ts");
	const runId = "run-status-probe";
	const steerDir = join(
		process.env.PI_SUBAGENTS_TEMP_ROOT,
		"async-subagent-runs",
		runId,
		"control",
		"steer-requests",
	);
	mkdirSync(steerDir, { recursive: true });
	writeFileSync(
		join(steerDir, "0000000000001-abc.json"),
		JSON.stringify({ id: "steer-1", message: "wait" }),
	);
	writeFileSync(
		join(
			process.env.PI_SUBAGENTS_TEMP_ROOT,
			"async-subagent-runs",
			runId,
			"control",
			"stop-inbox-closed.json",
		),
		"{}",
	);
	const control = status.controlState(runId);
	check(
		"control state counts pending steers and closed stop inbox",
		control.steering === 1 &&
			control.stops === 0 &&
			control.stopInboxClosed &&
			!control.steerInboxClosed,
		JSON.stringify(control),
	);
	const cancelled = status.cancelSteerRequest(runId, "steer-1");
	check(
		"cancel-steer removes the matching request",
		cancelled.ok && status.controlState(runId).steering === 0,
	);
	const cancelledAgain = status.cancelSteerRequest(runId, "steer-1");
	check("cancel-steer refuses an absent request", !cancelledAgain.ok);
	check(
		"row current tool reads snapshot activity",
		status.rowCurrentTool({ activity: { currentTool: "bash" } }) === "bash",
	);
	const sessionFile = join(scratch, "session.jsonl");
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ message: { role: "assistant", content: [{ type: "toolCall", name: "edit" }] } })}\n`,
	);
	check("last tool fallback reads transcript tail", status.lastToolName(sessionFile) === "edit");
	check(
		"terminal state maps stopped honestly",
		status.terminalWorkerState("stopped") === "stopped",
	);

	// ── board attribution and closure plan ───────────────────────────────────
	console.log("board rows");
	const rows = [
		{ id: 1, subject: "alice: ship claims", status: "in_progress" },
		{ id: 2, subject: "bob: other work", status: "pending" },
		{ id: 3, subject: "no owner", status: "pending" },
	];
	check("rowWorker attributes a prefixed subject", rowWorker("alice: ship claims") === "alice");
	check("openRowsOf filters by worker and open state", openRowsOf(rows, "alice").length === 1);
	const plan = planClosures(rows, { name: "alice", scope: "fleet", authored: ["fleet"] }, [
		{ name: "alice", scope: "fleet", authored: ["fleet"] },
	]);
	check(
		"planClosures closes alice's open row as abandoned without a successor",
		plan.close.length === 1 && plan.close[0].outcome === "abandoned",
	);

	console.log("");
	if (failures > 0) {
		console.error(`controls probe failed: ${failures} of ${checks} checks`);
		process.exitCode = 1;
	} else {
		console.log(`controls probe passed: ${checks} checks`);
	}
} finally {
	try {
		unlinkSync(join(scratch, "leases.json"));
	} catch {
		/* absent is fine */
	}
	rmSync(scratch, { recursive: true, force: true });
}
