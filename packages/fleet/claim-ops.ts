/**
 * fleet/claim-ops — pure rules for changing a live claim without retiring its
 * worker: narrowing to a subset, releasing named paths, moving paths between two
 * live workers, and flagging broad directory claims before they block a lane.
 */
import { escapeRe } from "@tinoy/pi-ext-lib";

/** True when `child` addresses only paths that `parent` already covers. */
export function pathWithinClaim(child: string, parent: string): boolean {
	const c = child.replace(/\/+$/, "");
	const p = parent.replace(/\/+$/, "");
	if (c === p) return true;
	if (p.includes("*")) {
		return new RegExp(`^${p.split("*").map(escapeRe).join(".*")}$`).test(c);
	}
	if (c.includes("*")) {
		const prefix = c.split("*")[0].replace(/\/+$/, "");
		if (prefix === "") return false;
		return prefix === p || prefix.startsWith(`${p}/`);
	}
	return c.startsWith(`${p}/`);
}

/** Replace a claim with a subset of its own coverage. Every kept path must be
 *  inside an existing path, so narrowing can tighten a claim but never widen it. */
export function narrowOwns(
	current: string[],
	wanted: string[],
): { ok: true; owns: string[] } | { ok: false; message: string } {
	if (wanted.length === 0) {
		return { ok: false, message: "narrow needs owns:[...] naming the paths to keep." };
	}
	const outside = wanted.filter((w) => !current.some((old) => pathWithinClaim(w, old)));
	if (outside.length > 0) {
		return {
			ok: false,
			message: `narrow cannot add ownership: ${outside.join(", ")} ${outside.length === 1 ? "is" : "are"} outside the current claim (${current.join(", ") || "none"}). Use set to replace it, or widen through the supervisor channel.`,
		};
	}
	return { ok: true, owns: [...new Set(wanted)] };
}

/** Remove named paths from a claim. Exact token match keeps release predictable;
 *  a token that was not claimed is reported so a typo is not silently ignored. */
export function removeClaimPaths(
	current: string[],
	remove: string[],
): { remaining: string[]; removed: string[]; missing: string[] } {
	const wanted = [...new Set(remove)];
	const remaining = current.filter((p) => !wanted.includes(p));
	const removed = current.filter((p) => wanted.includes(p));
	const missing = wanted.filter((p) => !current.includes(p));
	return { remaining, removed, missing };
}

/** Move named paths from one claim list to another. Missing source paths leave
 *  the move refused rather than half-applied. */
export function moveClaimPaths(
	fromOwns: string[],
	toOwns: string[],
	paths: string[],
):
	| { ok: true; sourceOwns: string[]; targetOwns: string[]; moved: string[] }
	| { ok: false; message: string } {
	const wanted = [...new Set(paths)];
	if (wanted.length === 0) {
		return { ok: false, message: "reassign needs owns:[...] naming the paths to move." };
	}
	const missing = wanted.filter((p) => !fromOwns.includes(p));
	if (missing.length > 0) {
		return {
			ok: false,
			message: `reassign refused: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not in the source worker's claim (${fromOwns.join(", ") || "none"}).`,
		};
	}
	return {
		ok: true,
		sourceOwns: fromOwns.filter((p) => !wanted.includes(p)),
		targetOwns: [...new Set([...toOwns, ...wanted])],
		moved: wanted,
	};
}

/** Claims that look like a parent directory or a catch-all. Returned as warnings
 *  so a brief can start tight without a hard refusal for deliberate broad scopes. */
export function broadClaimWarnings(owns: string[]): string[] {
	const out: string[] = [];
	for (const raw of owns) {
		const p = raw.trim();
		if (!p) continue;
		const trimmed = p.replace(/\/+$/, "");
		const segments = trimmed.split("/").filter((s) => s.length > 0);
		if (p === "*" || trimmed === "*" || p === "." || p === "/") {
			out.push(
				`owns '${p}' is a root catch-all — every other lane's files overlap it. Name the directories or files this worker will actually write.`,
			);
		} else if (segments.length <= 1 && !p.includes("*") && p.length > 0) {
			out.push(
				`owns '${p}' covers a whole top-level directory — split it by crate or subsystem so unrelated lanes can work in parallel.`,
			);
		}
	}
	return out;
}
