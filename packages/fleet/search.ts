/**
 * fleet/search — bounded literal file search for a foreman session.
 *
 * A read-only primitive that never spawns a process, never follows symlinks and
 * never leaves the project root. It exists because Pi's built-in grep spawns
 * ripgrep (and may download it), includes hidden files, and has no path or skip
 * policy that keeps a foreman away from home directories, agent state, caches,
 * session transcripts or credential files.
 *
 * Module body is declarations only (ext-lib CONTRACT R1): every environment read
 * and filesystem access happens in the exported functions at call time.
 */
import type { Dirent } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const FLEET_SEARCH_TOOL = "fleet_search";
export const DEFAULT_LIMIT = 40;
export const MAX_RESULTS = 100;
export const MAX_CONTEXT_LINES = 2;
export const MAX_LINE_CHARS = 240;
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_FILES_SCANNED = 2000;
export const MAX_RESULT_BYTES = 32_000;
export const MAX_QUERY_CHARS = 200;

const SKIP_DIRS = new Set([
	".git",
	"node_modules",
	".probe-prefix",
	".cache",
	".context-mode",
	".pi",
	".local",
	".config",
	".ssh",
	"sessions",
	"transcripts",
]);

const SECRET_NAMES = new Set([
	".env",
	"auth.json",
	"credentials.json",
	"models.json",
	"models-store.json",
]);

const SECRET_SUFFIXES = [".pem", ".key", ".p12"];

const BINARY_EXTENSIONS = new Set([
	".png",
	".jpg",
	".jpeg",
	".gif",
	".webp",
	".ico",
	".pdf",
	".zip",
	".gz",
	".tgz",
	".woff",
	".woff2",
	".ttf",
	".otf",
	".so",
	".o",
	".a",
	".wasm",
	".sqlite",
	".db",
]);

export interface SearchMatch {
	path: string;
	line: number;
	text: string;
	context: boolean;
}

export interface SearchResult {
	ok: boolean;
	refused?: boolean;
	message?: string;
	matches: SearchMatch[];
	filesScanned: number;
	filesSkipped: number;
	dirsSkipped: number;
	bytesScanned: number;
	truncated: boolean;
	truncationReason?: string;
	linesClipped: number;
}

export interface SearchOptions {
	query?: unknown;
	path?: unknown;
	ignoreCase?: unknown;
	context?: unknown;
	limit?: unknown;
}

/** Absolute state roots a search must never read. Home itself is exact-refused
 *  while project roots commonly live below it; the other state trees are
 *  subtree-refused. */
export function forbiddenRoots(env: NodeJS.ProcessEnv = process.env): string[] {
	const home = env.HOME?.trim() || homedir();
	const roots = [
		join(home, ".pi"),
		join(home, ".local"),
		join(home, ".config"),
		join(home, ".cache"),
		join(home, ".context-mode"),
		join(home, ".ssh"),
	];
	for (const key of [
		"PI_CODING_AGENT_DIR",
		"XDG_CONFIG_HOME",
		"XDG_STATE_HOME",
		"XDG_DATA_HOME",
		"XDG_CACHE_HOME",
		"XDG_RUNTIME_DIR",
		"PI_SUBAGENTS_TEMP_ROOT",
	]) {
		const value = env[key]?.trim();
		if (value) roots.push(value);
	}
	return [...new Set(roots.map((r) => resolve(r)))];
}

function inside(child: string, parent: string): boolean {
	const rel = relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
}

/** True when a resolved path is a home directory itself or inside an agent,
 *  cache, config, runtime or session root. Project roots below home are allowed
 *  unless they land inside one of those state trees. */
export function isForbiddenPath(candidate: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const abs = resolve(candidate);
	const home = resolve(env.HOME?.trim() || homedir());
	if (abs === home) return true;
	return forbiddenRoots(env).some((root) => inside(abs, root));
}

function isSecretFile(base: string): boolean {
	const lower = base.toLowerCase();
	if (SECRET_NAMES.has(lower) || lower.startsWith(".env.")) return true;
	return SECRET_SUFFIXES.some((s) => lower.endsWith(s));
}

function isBinaryName(base: string): boolean {
	const lower = base.toLowerCase();
	for (const ext of BINARY_EXTENSIONS) if (lower.endsWith(ext)) return true;
	return false;
}

function isSkippedDir(base: string): boolean {
	return SKIP_DIRS.has(base);
}

function clipLine(line: string): { text: string; clipped: boolean } {
	if (line.length <= MAX_LINE_CHARS) return { text: line, clipped: false };
	return { text: `${line.slice(0, MAX_LINE_CHARS)} [line clipped]`, clipped: true };
}

function toPosix(p: string): string {
	return p.split(sep).join("/");
}

/**
 * Search regular text files under `root` for a literal substring. Every read is
 * bounded by the exported caps; errors per file are counted, never thrown.
 */
export async function searchFiles(
	rootInput: string,
	options: SearchOptions,
	env: NodeJS.ProcessEnv = process.env,
	signal?: AbortSignal,
): Promise<SearchResult> {
	const base: SearchResult = {
		ok: false,
		matches: [],
		filesScanned: 0,
		filesSkipped: 0,
		dirsSkipped: 0,
		bytesScanned: 0,
		truncated: false,
		linesClipped: 0,
	};
	const refuse = (message: string): SearchResult => ({
		...base,
		ok: false,
		refused: true,
		message,
	});

	const query = typeof options.query === "string" ? options.query : "";
	if (query.length === 0 || query.trim().length === 0) {
		return refuse("fleet_search needs a non-empty literal query.");
	}
	if (query.length > MAX_QUERY_CHARS) {
		return refuse(`fleet_search query exceeds ${MAX_QUERY_CHARS} characters.`);
	}
	const limitArg = options.limit;
	let limit = DEFAULT_LIMIT;
	if (limitArg !== undefined) {
		if (typeof limitArg !== "number" || !Number.isFinite(limitArg)) {
			return refuse("fleet_search limit must be a finite integer.");
		}
		limit = Math.max(1, Math.min(MAX_RESULTS, Math.floor(limitArg)));
	}
	const contextArg = options.context;
	let contextLines = 0;
	if (contextArg !== undefined) {
		if (typeof contextArg !== "number" || !Number.isFinite(contextArg)) {
			return refuse("fleet_search context must be a finite integer.");
		}
		contextLines = Math.max(0, Math.min(MAX_CONTEXT_LINES, Math.floor(contextArg)));
	}
	if (options.ignoreCase !== undefined && typeof options.ignoreCase !== "boolean") {
		return refuse("fleet_search ignoreCase must be boolean.");
	}
	const ignoreCase = options.ignoreCase === true;

	const root = resolve(rootInput);
	if (isForbiddenPath(root, env)) {
		return refuse("fleet_search refuses to search home or agent/cache/session state roots.");
	}

	const rawPath = options.path;
	let pathArg = ".";
	if (rawPath !== undefined) {
		if (typeof rawPath !== "string" || rawPath.trim() === "") {
			return refuse("fleet_search path must be a non-empty relative path string.");
		}
		pathArg = rawPath.trim();
		if (isAbsolute(pathArg)) {
			return refuse("fleet_search path must be relative to the project root.");
		}
	}
	const target = resolve(root, pathArg);
	if (!inside(target, root)) {
		return refuse("fleet_search path escapes the project root.");
	}
	if (isForbiddenPath(target, env)) {
		return refuse("fleet_search refuses home, agent, cache, config or session state roots.");
	}

	const relativeTarget = relative(root, target);
	const targetParts = relativeTarget === "" ? [] : relativeTarget.split(sep);
	if (pathArg !== "." && targetParts.some((part) => isSkippedDir(part))) {
		return refuse(
			`fleet_search refuses skipped directory '${targetParts.find((p) => isSkippedDir(p))}'.`,
		);
	}

	const stat0 = await lstat(target).catch(() => null);
	if (!stat0) return refuse("fleet_search path not found.");
	if (stat0.isSymbolicLink()) return refuse("fleet_search does not follow symlinks.");
	if (
		stat0.isFile() &&
		(isSecretFile(targetParts.at(-1) ?? "") || isBinaryName(targetParts.at(-1) ?? ""))
	) {
		return refuse("fleet_search refuses credential or binary files.");
	}

	const result: SearchResult = { ...base, ok: true };
	const needle = ignoreCase ? query.toLowerCase() : query;
	let resultBytes = 0;
	let matchCount = 0;
	let stop = false;

	const checkStop = (): boolean => {
		if (signal?.aborted) {
			result.ok = false;
			result.refused = true;
			result.message = "fleet_search was aborted.";
			stop = true;
		}
		if (resultBytes >= MAX_RESULT_BYTES) {
			result.truncated = true;
			result.truncationReason ??= `result byte cap ${MAX_RESULT_BYTES} reached`;
			stop = true;
		}
		if (result.filesScanned >= MAX_FILES_SCANNED) {
			result.truncated = true;
			result.truncationReason ??= `file scan cap ${MAX_FILES_SCANNED} reached`;
			stop = true;
		}
		return stop;
	};

	const handleFile = async (filePath: string, relPath: string): Promise<void> => {
		if (stop) return;
		const baseName = relPath.split("/").at(-1) ?? "";
		if (isSecretFile(baseName) || isBinaryName(baseName)) {
			result.filesSkipped += 1;
			return;
		}
		const st = await lstat(filePath).catch(() => null);
		if (!st) {
			result.filesSkipped += 1;
			return;
		}
		if (st.isSymbolicLink()) {
			result.filesSkipped += 1;
			return;
		}
		if (!st.isFile()) return;
		if (st.size > MAX_FILE_BYTES) {
			result.filesSkipped += 1;
			return;
		}
		let bytes: Buffer;
		try {
			bytes = await readFile(filePath);
		} catch {
			result.filesSkipped += 1;
			return;
		}
		const head = bytes.subarray(0, Math.min(1024, bytes.length));
		if (head.includes(0)) {
			result.filesSkipped += 1;
			return;
		}
		result.filesScanned += 1;
		result.bytesScanned += bytes.length;
		const text = bytes.toString("utf8");
		const lines = text.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			if (checkStop()) return;
			const line = lines[i] ?? "";
			const haystack = ignoreCase ? line.toLowerCase() : line;
			if (!haystack.includes(needle)) continue;
			if (matchCount >= limit) {
				result.truncated = true;
				result.truncationReason ??= `match limit ${limit} reached`;
				stop = true;
				return;
			}
			const matchLines: Array<{ line: number; text: string; context: boolean }> = [];
			const from = Math.max(0, i - contextLines);
			const to = Math.min(lines.length - 1, i + contextLines);
			for (let j = from; j <= to; j++) {
				const clipped = clipLine(lines[j] ?? "");
				if (clipped.clipped) result.linesClipped += 1;
				matchLines.push({ line: j + 1, text: clipped.text, context: j !== i });
			}
			for (const m of matchLines) {
				const rendered = `${relPath}:${m.line}${m.context ? "-" : ":"} ${m.text}`;
				const renderedBytes = Buffer.byteLength(rendered, "utf8") + 1;
				if (resultBytes + renderedBytes > MAX_RESULT_BYTES) {
					result.truncated = true;
					result.truncationReason ??= `result byte cap ${MAX_RESULT_BYTES} reached`;
					stop = true;
					return;
				}
				result.matches.push({ path: relPath, line: m.line, text: m.text, context: m.context });
				resultBytes += renderedBytes;
			}
			matchCount += 1;
			if (checkStop()) return;
		}
	};

	const walk = async (dir: string): Promise<void> => {
		if (stop) return;
		let entries: Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			result.dirsSkipped += 1;
			return;
		}
		const ordered = [...entries].sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of ordered) {
			if (checkStop()) return;
			const full = join(dir, entry.name);
			const rel = toPosix(relative(root, full));
			if (entry.isSymbolicLink()) {
				result.filesSkipped += 1;
				continue;
			}
			if (entry.isDirectory()) {
				if (isSkippedDir(entry.name) || isForbiddenPath(full, env)) {
					result.dirsSkipped += 1;
					continue;
				}
				await walk(full);
				continue;
			}
			if (entry.isFile()) {
				await handleFile(full, rel);
				continue;
			}
			const st = await lstat(full).catch(() => null);
			if (st?.isSymbolicLink()) {
				result.filesSkipped += 1;
				continue;
			}
			if (st?.isDirectory()) {
				if (isSkippedDir(entry.name) || isForbiddenPath(full, env)) result.dirsSkipped += 1;
				else await walk(full);
			}
		}
	};

	if (stat0.isDirectory()) await walk(target);
	else {
		const rel = toPosix(relative(root, target));
		await handleFile(target, rel);
	}
	return result;
}
