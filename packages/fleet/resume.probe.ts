/**
 * resume.probe — the executable probe for the claim a resumed run carries.
 *
 * Run: `node --experimental-strip-types resume.probe.ts` from `packages/fleet`.
 *
 * Assigning a follow-up to a finished worker resumes that worker, and the guard reads
 * the claim RECORD on every write. So the decision here decides whether the resumed run
 * can write at all: a record rebuilt from a task that names no paths leaves an empty
 * scope, and the guard then refuses every write of the new run, its own report
 * included, while the reply says nothing about it. The other half is the record that
 * must NOT be restored — a reclaimed claim — because the write rebuilds the record and
 * would drop the marker that withdrew it.
 *
 * The function is pure: it reads no claim tree, no roster and no run record.
 */
import { type HeldClaim, resumeClaim } from "./predicates.ts";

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

function held(owns: string[], exclusive: string[] = [], extra: Partial<HeldClaim> = {}): HeldClaim {
	return { owns, exclusive, generation: 0, ...extra };
}

const DECLARED = { owns: ["/tmp/follow-up-report.md"], exclusive: [] };
const NAMED_NOTHING = { owns: [], exclusive: [] };

// ── the defect: a follow-up that names no paths must not empty the claim ────
console.log("carrying the claim");
const carried = resumeClaim(held(["/repo/pkg/a.ts", "/tmp/first/**"]), NAMED_NOTHING, "wren");
check(
	"a follow-up naming no paths carries the record's paths",
	!("error" in carried) && carried.owns.join(",") === "/repo/pkg/a.ts,/tmp/first/**",
	JSON.stringify(carried),
);
check("a carried claim is marked carried", !("error" in carried) && carried.carried === true);
const carriedExclusive = resumeClaim(held(["/repo/pkg/a.ts"], ["desktop"]), NAMED_NOTHING, "wren");
check(
	"a follow-up naming no paths carries the record's exclusive claim",
	!("error" in carriedExclusive) &&
		carriedExclusive.owns.join(",") === "/repo/pkg/a.ts" &&
		carriedExclusive.exclusive.join(",") === "desktop",
	JSON.stringify(carriedExclusive),
);

// ── a follow-up that does name paths uses its own declaration ───────────────
console.log("declaring a new claim");
const declared = resumeClaim(held(["/repo/pkg/a.ts"]), DECLARED, "wren");
check(
	"a declared path is the claim",
	!("error" in declared) && declared.owns.join(",") === "/tmp/follow-up-report.md",
	JSON.stringify(declared),
);
check(
	"a declared claim is not marked carried",
	!("error" in declared) && declared.carried === false,
);
const fresh = resumeClaim(null, DECLARED, "wren");
check(
	"a worker with no record runs under its declaration",
	!("error" in fresh) && fresh.owns.join(",") === "/tmp/follow-up-report.md",
	JSON.stringify(fresh),
);

// ── a record the dispatcher cannot trust refuses the resume ─────────────────
console.log("refusals");
const reclaimed = resumeClaim(
	held(["/repo/pkg/a.ts"], [], { reclaimedAt: 1, generation: 3 }),
	DECLARED,
	"wren",
);
check(
	"a reclaimed record refuses the resume",
	"error" in reclaimed && reclaimed.error.includes("RECLAIMED") && reclaimed.error.includes("3"),
	"error" in reclaimed ? reclaimed.error : JSON.stringify(reclaimed),
);
const nothing = resumeClaim(null, NAMED_NOTHING, "wren");
check(
	"nothing declared and nothing to carry refuses the resume",
	"error" in nothing && nothing.error.includes("owns"),
	"error" in nothing ? nothing.error : JSON.stringify(nothing),
);
const empty = resumeClaim(held([], []), NAMED_NOTHING, "wren");
check(
	"an empty record with nothing declared refuses the resume",
	"error" in empty,
	"error" in empty ? empty.error : JSON.stringify(empty),
);
const lockOnly = resumeClaim(held([], ["desktop"]), NAMED_NOTHING, "wren");
check(
	"an exclusive-only record is carried as it stands",
	!("error" in lockOnly) &&
		lockOnly.owns.length === 0 &&
		lockOnly.exclusive.join(",") === "desktop",
	JSON.stringify(lockOnly),
);

console.log("");
if (failures > 0) {
	console.error(`resume probe failed: ${failures} of ${checks} checks`);
	process.exit(1);
}
console.log(`resume probe passed: ${checks} checks`);
