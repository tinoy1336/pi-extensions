/**
 * io-guard/staging — the paths a git command names to the INDEX.
 *
 * The write hook sees `write` and `edit` and nothing else, so the index is the other
 * way a path leaves a worker's claim: `git add`, `git stage`, `git commit <paths>` and
 * `git rm --cached` put a path in the index without any write being checked, and the
 * commit that follows carries it under whoever commits.
 *
 * Only a verb that NAMES a path is reported:
 *   - `git add` / `git stage` operands;
 *   - `git commit` operands — a commit that stages nothing by path (a bare
 *     `git commit`, or `-a`) names none;
 *   - `git rm --cached` operands, the cached-only removal that leaves the worktree
 *     file in place. A plain `git rm` deletes the file and names nothing to the index
 *     on its own, which is why it is not a staging verb here.
 * Every other verb names nothing: `git status`, `git diff` and `git log` are read-only
 * as far as the index is concerned, so they never appear in the returned list.
 *
 * What this module cannot resolve it reports as UNRESOLVED rather than guessing: a
 * shell variable, a command substitution, or a pathspec magic form (`:!*.log`) has no
 * filesystem path until a shell expands it, and the caller refuses an unresolved
 * pathspec instead of passing it. A relative pathspec resolves against `cwd`, through
 * a `git -C <dir>` base when one is given.
 */
import { canonicalPath } from "./predicates.ts";

export interface StageRequest {
	/** the staging verb whose argument this is */
	verb: string;
	/** the pathspec as written */
	pathspec: string;
	/** the absolute path, or null when the guard cannot resolve the pathspec */
	path: string | null;
}

/** Trimmed to the verbs that name a path to the index. */
const STAGING_VERBS = new Set(["add", "stage", "commit", "rm"]);

/** Long options of a staging verb that consume the NEXT token as their value, so the
 *  value is never mistaken for an operand. An inline `--opt=value` is skipped whole. */
const VERB_VALUE: Record<string, Set<string>> = {
	add: new Set(["--chmod", "--pathspec-from-file"]),
	stage: new Set(["--chmod", "--pathspec-from-file"]),
	commit: new Set([
		"--message",
		"--file",
		"--reuse-message",
		"--fixup",
		"--squash",
		"--template",
		"--author",
		"--date",
		"--cleanup",
		"--gpg-sign",
		"--trailer",
		"--pathspec-from-file",
	]),
	rm: new Set(["--pathspec-from-file"]),
};

/**
 * Short options that take a value, per verb: `mFcCtS` on `git commit` are
 * message/file/reuse-commit/... . Tested per LETTER, so a combined token such as
 * `-am "msg"` consumes the next token and a commit message is never read as a path.
 */
const VERB_SHORT_VALUE: Record<string, string> = {
	add: "",
	stage: "",
	commit: "mFcCtS",
	rm: "",
};

/** git global options that consume the next token as their value. */
const GLOBAL_VALUE = new Set([
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--exec-path",
	"--config-env",
]);

/** A dry run reports what it would do and changes no index. */
const DRY_RUN = new Set(["-n", "--dry-run"]);

/** Segments run in sequence; a pipeline's earlier stage still runs. */
const SEPARATORS = /&&|\|\||;|\n|[|&]/;

/** A pathspec holding either of these has no path until a shell expands it. */
const UNRESOLVED = /[$`]/;

/** Split one shell segment into argv, honouring single and double quotes and a
 *  backslash escape, so a quoted argument stays ONE token. */
function tokens(segment: string): string[] {
	const out: string[] = [];
	let cur = "";
	let started = false;
	let quote: string | null = null;
	for (let i = 0; i < segment.length; i += 1) {
		const ch = segment[i] as string;
		if (quote) {
			if (ch === quote) quote = null;
			else if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
				i += 1;
				cur += segment[i] as string;
			} else cur += ch;
			started = true;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			started = true;
			continue;
		}
		if (ch === "\\" && i + 1 < segment.length) {
			i += 1;
			cur += segment[i] as string;
			started = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (started) {
				out.push(cur);
				cur = "";
				started = false;
			}
			continue;
		}
		cur += ch;
		started = true;
	}
	if (started) out.push(cur);
	return out;
}

/** Skip a leading wrapper and its own operands, so `timeout 120 git …` and
 *  `env X=1 git …` still name git as the program. */
function program(argv: string[]): string[] {
	let i = 0;
	while (i < argv.length) {
		const t = argv[i] as string;
		if (t === "timeout") {
			i += 1;
			while (
				i < argv.length &&
				(/^-/.test(argv[i] as string) || /^[0-9]+[smhd]?$/.test(argv[i] as string))
			)
				i += 1;
			continue;
		}
		if (t === "env") {
			i += 1;
			while (
				i < argv.length &&
				(/^-/.test(argv[i] as string) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i] as string))
			)
				i += 1;
			continue;
		}
		if (t === "sudo") {
			i += 1;
			continue;
		}
		break;
	}
	return argv.slice(i);
}

/** The operands of a staging verb: everything that is not a flag, nor a flag's value. */
function operands(args: string[], verb: string): string[] {
	const longValue = VERB_VALUE[verb] ?? new Set<string>();
	const shortValue = VERB_SHORT_VALUE[verb] ?? "";
	const out: string[] = [];
	let literal = false;
	for (let i = 0; i < args.length; i += 1) {
		const a = args[i] as string;
		if (literal) {
			out.push(a);
			continue;
		}
		if (a === "--") {
			literal = true;
			continue;
		}
		if (a.startsWith("--")) {
			if (!a.includes("=") && longValue.has(a)) i += 1;
			continue;
		}
		if (a.startsWith("-") && a.length > 1) {
			const letters = a.slice(1);
			const at = [...letters].findIndex((ch) => shortValue.includes(ch));
			// The value is the rest of the token, or the next one when the letter ends it.
			if (at !== -1 && at === letters.length - 1) i += 1;
			continue;
		}
		out.push(a);
	}
	return out;
}

/** The absolute path a pathspec names, or null when the guard cannot resolve it. */
function resolve(pathspec: string, base: string): string | null {
	if (pathspec === "" || UNRESOLVED.test(pathspec)) return null;
	if (pathspec.startsWith(":")) return null; // pathspec magic, not a path
	return canonicalPath(pathspec, base);
}

/** One shell segment's staging requests, resolved against `cwd` and any `-C` base. */
function segmentRequests(segment: string, cwd: string): StageRequest[] {
	const argv = program(tokens(segment));
	if (argv[0] !== "git") return [];
	let base = cwd;
	let i = 1;
	while (i < argv.length) {
		const t = argv[i] as string;
		if (!t.startsWith("-")) break;
		if (t === "-C" && i + 1 < argv.length) {
			i += 1;
			base = canonicalPath(argv[i] as string, base);
			i += 1;
			continue;
		}
		if (t.startsWith("-C") && t.length > 2) {
			base = canonicalPath(t.slice(2), base);
			i += 1;
			continue;
		}
		i += GLOBAL_VALUE.has(t) ? 2 : 1;
	}
	const verb = argv[i];
	if (verb === undefined || !STAGING_VERBS.has(verb)) return [];
	const rest = argv.slice(i + 1);
	if (rest.some((a) => DRY_RUN.has(a))) return [];
	// A cached-only removal is an index operation; a plain `git rm` is not.
	if (verb === "rm" && !rest.includes("--cached")) return [];
	return operands(rest, verb).map((pathspec) => ({
		verb,
		pathspec,
		path: resolve(pathspec, base),
	}));
}

/** Every path this command names to the index, in the order it names them. */
export function stagedPaths(command: string, cwd: string): StageRequest[] {
	return command
		.split(SEPARATORS)
		.map((segment) => segment.trim())
		.filter(Boolean)
		.flatMap((segment) => segmentRequests(segment, cwd));
}
