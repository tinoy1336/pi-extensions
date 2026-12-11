/**
 * staging.probe — the executable probe for the paths a git verb names to the index.
 *
 * Run: `node --experimental-strip-types staging.probe.ts` from `packages/io-guard`.
 *
 * The guard refuses a path outside a worker's claim, and the index is where a path
 * reaches a commit without passing the write hook. Every case here is a shape the
 * parser must read the same way twice: the INDEX-naming forms it reports, the flags
 * whose VALUES are not paths (a commit message is the one that bites), and the verbs
 * that name nothing and must stay untouched. A path it cannot resolve is reported
 * unresolved rather than guessed, because the guard fails closed.
 *
 * The module is pure string work: `cwd` is a literal root, so nothing here reads or
 * writes a real tree, a repository or a claim record.
 */
import { type StageRequest, stagedPaths } from "./staging.ts";

const CWD = "/repo";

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

function paths(command: string): (string | null)[] {
	return stagedPaths(command, CWD).map((r) => r.path);
}

function same(name: string, actual: (string | null)[], want: (string | null)[]): void {
	check(name, JSON.stringify(actual) === JSON.stringify(want), `got ${JSON.stringify(actual)}`);
}

function one(name: string, command: string, want: string | null, verb: string): void {
	const got: StageRequest[] = stagedPaths(command, CWD);
	check(
		name,
		got.length === 1 && got[0]?.path === want && got[0]?.verb === verb,
		`got ${JSON.stringify(got.map((r) => `${r.verb}:${r.path}`))}`,
	);
}

// ── verbs that name nothing to the index ────────────────────────────────────
console.log("untouched commands");
same("a read-only verb names nothing", paths("git status --short"), []);
same("git log names nothing", paths("git log --oneline -5"), []);
same("git diff --cached names nothing", paths("git diff --cached"), []);
same("a bare commit stages nothing by path", paths("git commit"), []);
same("a commit message is not a path", paths('git commit -m "fix: name the index"'), []);
same("a combined -am message is not a path", paths('git commit -am "fix: name the index"'), []);
same("separated -a -m stages nothing by path", paths('git commit -a -m "msg"'), []);
same("--message=inline is not a path", paths('git commit --message="fix: thing"'), []);
same("a message file is a value, not a path", paths("git commit -F /tmp/msg.txt"), []);
same("git add -A names no path", paths("git add -A"), []);
same("git add -u names no path", paths("git add -u"), []);
same("a dry-run add stages nothing", paths("git add -n src/a.ts"), []);
same("a plain rm is not a staging verb", paths("git rm src/a.ts"), []);
same("a non-git program names nothing", paths("echo git add src/a.ts"), []);
same("an unrelated command names nothing", paths("npm run typecheck"), []);

// ── the forms that name a path to the index ─────────────────────────────────
console.log("staging forms");
one("git add names its path", "git add src/a.ts", "/repo/src/a.ts", "add");
one("git stage names its path", "git stage src/a.ts", "/repo/src/a.ts", "stage");
one("git commit names its path", "git commit src/a.ts -m msg", "/repo/src/a.ts", "commit");
one("a path after -- is named", "git commit -m msg -- src/a.ts", "/repo/src/a.ts", "commit");
one("git rm --cached names its path", "git rm --cached src/a.ts", "/repo/src/a.ts", "rm");
one("an absolute path stays absolute", "git add /other/b.ts", "/other/b.ts", "add");
same("both operands are named in order", paths("git add src/a.ts src/b.ts"), [
	"/repo/src/a.ts",
	"/repo/src/b.ts",
]);
same("a quoted path with a space is one path", paths('git add "a b/c.ts"'), ["/repo/a b/c.ts"]);
same("a glob operand is named as written", paths("git add 'src/*.ts'"), ["/repo/src/*.ts"]);

// ── sequencing, wrappers and a changed base ─────────────────────────────────
console.log("command shape");
same("each segment of a chain is read", paths("git add src/a.ts && git add src/b.ts"), [
	"/repo/src/a.ts",
	"/repo/src/b.ts",
]);
same("a piped stage is still read", paths("git add src/a.ts | tee log"), ["/repo/src/a.ts"]);
same("timeout's own operands are skipped", paths("timeout 120 git add src/a.ts"), [
	"/repo/src/a.ts",
]);
same("env's assignments are skipped", paths("env X=1 git add src/a.ts"), ["/repo/src/a.ts"]);
same("git -C rebases the path", paths("git -C packages add a.ts"), ["/repo/packages/a.ts"]);
same("git -c is not a verb", paths("git -c core.pager=cat add src/a.ts"), ["/repo/src/a.ts"]);

// ── what the parser refuses to guess ───────────────────────────────────────
console.log("unresolved pathspecs");
same("a shell variable has no path", paths('git add "$FILE"'), [null]);
same("a command substitution has no path", paths("git add $(ls)"), [null]);
same("pathspec magic has no path", paths("git add ':!*.log'"), [null]);

console.log("");
if (failures > 0) {
	console.error(`staging probe failed: ${failures} of ${checks} checks`);
	process.exit(1);
}
console.log(`staging probe passed: ${checks} checks`);
