> [!WARNING]
> **Do not install anything here yet.**
>
> This is a fast-moving prototype: the interfaces change without notice, and nothing here
> is stable. Every package in this project is headed for a stable 1.0, but that is still
> some way off. Install one only if you intend to follow the code and expect breakage.

# @tinoy/pi-command-guard

Block destructive shell commands before they run, and name the safe alternative in the block reason.

```bash
pi install npm:@tinoy/pi-command-guard
```

## What it needs at call time

nothing. The rule tables are data, and every check is a pure function over the tool call's
own text, so the guard works in any session shape. Its block reasons name tools (the grep
tool, the build tool) only when `getActiveTools()` says the calling session has them, and
always carry a shell form that satisfies the rule on its own.

## Registers

no tool — a `tool_call` hook.

## Caveats

No caveat rows declared: this unit has no soft dependency on another package in this repository. It reads the calling session's own tool list, never another package's API, so no neighbour changes what it can do.

Inspection reads the shell text of a call and covers four tool names: `bash`, `ctx_execute`,
`ctx_execute_file` and `ctx_batch_execute`. A tool that runs commands under another name is
outside every rule here, and the installed context-mode registers `ctx_batch` where those two
older `ctx_*` names were expected, so its commands reach no check. A tool allowlist may name
only tools a loaded extension registers, and it must leave out an exec tool this guard does not
name, or the session it belongs to can run exactly the commands the guard exists to block.

## Dependencies

pi-supplied imports (`@earendil-works/pi-coding-agent`) are peer dependencies with a `*` range and are
never bundled. Plain dependencies: `@tinoy/pi-ext-lib`.

## Licence

MIT — see the repository [LICENSE](../../LICENSE).
