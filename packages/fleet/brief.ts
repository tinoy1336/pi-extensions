/**
 * fleet/brief — the generated header every hired worker receives. The protocol
 * line and the board-naming line are joined by the working rules that keep a run
 * bounded and its tests off the live desktop.
 */

export const WORKER_BRIEF_RULES: readonly string[] = [
	"bound every shell command with `timeout` and never run an unbounded tail, watch or loop",
	"use the `read` and `grep` tools for file contents instead of shell `cat`, `head`, `tail` or `grep`",
	"never scan `HOME` directories, session transcripts or another crew's state",
	"tests must not touch the live desktop or shared services: stub `xdg-open`, `notify-send`, `systemctl` and tinshell route/socket clients on `PATH`, or isolate `HOME`, `XDG_*` and runtime paths; a test that would spawn a real desktop command fails loudly instead",
];

export function workerBrief(input: { name: string; scope: string; taskText: string }): string {
	const first = `read ~/.local/pi/foreman/worker.md and follow it; your name is ${input.name}, your scope is ${input.scope}`;
	const board = `your todo entries are written with your own name first — "${input.name}: <imperative subject>", e.g. "${input.name}: extract the shared divider into common/media"`;
	const rules = `working rules: ${WORKER_BRIEF_RULES.join("; ")}.`;
	return `${first}\n${board}\n${rules}\n${input.taskText}`;
}
