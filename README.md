> [!WARNING]
> **Do not install anything here yet.**
>
> This is a fast-moving prototype: interfaces change without notice, and nothing here is
> stable. Every package is headed for a stable 1.0, but that is still some way off. Install
> one only if you intend to follow the code and expect breakage.

# pi-extensions

[![CI](https://github.com/tinoy1336/pi-extensions/actions/workflows/ci.yml/badge.svg)](https://github.com/tinoy1336/pi-extensions/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@tinoy/pi-canon?label=pi-canon)](https://www.npmjs.com/package/@tinoy/pi-canon)

pi extensions, and the shared libraries they are built on, in one npm workspace.

Source, releases and issue tracker: <https://github.com/tinoy1336/pi-extensions>.

Every package under `packages/` is published to npm on its own and installed on its own.
Three are libraries (`@tinoy/pi-ext-lib`, `@tinoy/pi-focus-state`, `@tinoy/pi-tariff`);
the rest are pi extensions, each one entry that registers its own tools, hooks or footer
rows. Nothing assumes a sibling package is present: a missing neighbour is reported by
name, and a capability that depends on the machine refuses at call time.

## Install

Install one, or several. Nothing here requires another package: an extension's hard
dependencies are its own entry and the library packages, which npm installs for you.

```bash
pi install npm:@tinoy/pi-read-staleness
```

| Package | What it does | Needs | Works better with |
| --- | --- | --- | --- |
| `@tinoy/pi-ext-lib` | shared helpers: the hook-log envelope, TUI tool headers, the system-prompt block seam, and the transport between pi processes | — | — |
| `@tinoy/pi-canon` | durable system-prompt rules: the canon store, its four tools, `/canon`, and the tail-section registry other extensions contribute through | — | — |
| `@tinoy/pi-ipc` | the `ipc` tool: list local pi processes, send to one, ask one and wait, or broadcast | a writable `$XDG_RUNTIME_DIR` | `@tinoy/pi-canon` and `@tinoy/pi-focus-gate`, whose notices travel over its bus |
| `@tinoy/pi-focus-state` | the focus-mode state contract: the state file, the per-process ledgers, their paths | — | `@tinoy/pi-focus-gate`, which toggles the mode the file carries |
| `@tinoy/pi-tariff` | the price table's shape, validation and refusal | a tariff table with your own rates (`tariff.json`); no rate ships | — |
| `@tinoy/pi-read-staleness` | a repeat full-file read keeps its one-line stub instead of the body | — | — |
| `@tinoy/pi-orphan-repair` | an orphaned tool result is dropped from the outbound request | — | — |
| `@tinoy/pi-pause` | pi's loop is parked until a deadline or an explicit resume: `/pause`, `/unpause` and a footer row | a writable runtime directory | — |
| `@tinoy/pi-cache-prefix-log` | one JSONL row per cache-prefix change | a writable state directory | `@tinoy/pi-canon` records tail-section ids with each row |
| `@tinoy/pi-child-request-dump` | a structure-only JSONL record of each child run's request | a child run and a writable state directory | — |
| `@tinoy/pi-desktop-notify` | the `desktop_notify` tool and the settled-response ping | a notification daemon reachable as `notify-send` | — |
| `@tinoy/pi-probe` | one bounded status probe for a unit, a process or a compositor query | systemd `--user` with `journalctl` and `pgrep`; `hyprctl` for the opt-in branch | — |
| `@tinoy/pi-no-subagent-fork` | a spawn's `context: "fork"` is rewritten to `"fresh"` | — | — |
| `@tinoy/pi-image-read` | `image_read`: downscale or crop an image, return it inline, report the token estimate | ImageMagick (`magick`) | — |
| `@tinoy/pi-command-guard` | destructive shell commands are blocked with the safe alternative named | — | — |
| `@tinoy/pi-status-metrics` | footer counters: calls blocked, bytes kept out of context, anchors, gated actions | — | `@tinoy/pi-command-guard` and `@tinoy/pi-read-staleness` feed two of its rows |
| `@tinoy/pi-nf` | `nf`: glyph search, contact sheet, escape audit | `python3` with Pillow and a Nerd Font file for `sheet`; `search` and `audit` need nothing | — |
| `@tinoy/pi-build` | the bounded `build` tool for a compile, lint or typecheck command | a shell with the toolchain the command uses | `@tinoy/pi-io-guard` for claim-guarded isolation |
| `@tinoy/pi-child-prompt-freeze` | a child run's rewritten system prompt is pinned and restored | a child run; inert in a parent run | — |
| `@tinoy/pi-todo-parent` | a child run's todo tool, applied to the spawning run's list | `@juicesharp/rpiv-todo` and the supervisor channel to carry the mutation | — |
| `@tinoy/pi-focus-gate` | machine-global focus mode: pi works but cannot touch the desktop | `$XDG_RUNTIME_DIR`, plus `hyprctl`, the inject wrapper and `grim` for the actions it gates | — |
| `@tinoy/pi-drift-anchor` | reasoning-register drift is detected and re-anchored with a tail line | — | `@tinoy/pi-canon`, whose block the anchor texts name |
| `@tinoy/pi-deepseek-cost` | the footer priced from the configured tariff | a tariff table with your own rates | — |
| `@tinoy/pi-cli-keys` | provider API keys hydrated into the environment from a local cache | a credential script and its cache, found through `CLI_KEYS_SCRIPT` | — |
| `@tinoy/pi-sudo-approve` | root commands behind an approved prompt, with an audit log | the approval window, reached through a router named by `SUDO_APPROVE_ROUTE` or `TINSHELL_HOME` | — |
| `@tinoy/pi-fleet` | a set of long-lived pi processes driven by one coordinating process: roster, board, hiring and retirement | pi-subagents for the transports, `@juicesharp/rpiv-todo` for the board, and a writable store directory | `@tinoy/pi-canon`, whose fleet section reaches the system prompt |
| `@tinoy/pi-io-guard` | write coordination for one shared tree: path claims, locks, version checks and the `io_status` tool | a writable store directory for claims, locks and version stamps | `@tinoy/pi-fleet`, which dispatches against those claims |

**Install everything.** The full set above is the known-good set; matrix case `A2`
installs all of it from the tarballs and fails unless every package loads and registers
exactly the tools its own single-package case names. A loop over the workspace
manifests installs it:

```bash
for d in packages/*/; do pi install "npm:$(node -p "require('./$d/package.json').name")"; done
```

Installing a subset never produces a fatal error. A missing neighbour is reported by name
on the diagnostics log, and a capability that depends on the machine refuses at call time
with the reason. The `Needs` column names the capability, not the package, for everything
outside npm.

**Two settings that are not packages.** Both configure the run that hosts these
extensions, and neither ships in a package:

- the `context` setting of `subagent/config.json` is the default a spawn resolves to.
  `@tinoy/pi-no-subagent-fork` rewrites a requested `fork` at call time, but a machine that
  should never fork starts from this setting (`fresh`).
- the `subagents.defaultExtensions` setting is a route: a child run is its own process and
  loads the extensions listed there, which is how the child-side packages
  (`@tinoy/pi-child-prompt-freeze`, `@tinoy/pi-child-request-dump`, and `@tinoy/pi-pause`
  when it should park with its parent) reach a child at all.

## Layout

| Path | Purpose |
| --- | --- |
| `packages/` | one directory per npm package: the pi extensions and the three libraries they share |
| `tsconfig.base.json` | the compiler options every package typechecks under |
| `tsconfig.json` | the workspace typecheck program: every package under one `tsc --noEmit` |
| `biome.json` | lint and format for the whole workspace |
| `commitlint.config.mjs` | Conventional Commits, run from `.githooks/commit-msg` |
| `.githooks/commit-msg` | the commit-msg hook, wired by the root `prepare` script |
| `cliff.toml` | `git-cliff` changelog configuration for a local preview |
| `release/` | semantic-release configuration, one file per package |
| `scripts/` | the checks and release helpers CI runs: pack contents, caveats, probes, the stranger install, the matrix, the release gate and tag withdrawal |
| `test-rigs/` | the harness rigs CI runs as their own jobs; `canon-prefix/` drives the system-prompt seam with a fake pi, no provider and no pi install |
| `docker/` | the stranger-install smoke test and the subset matrix: the image stages, the runner inside and the case file |
| `.github/workflows/` | `ci.yml` (checks, smoke, rigs, matrix), `release.yml` (semantic-release on merge), `live-turn.yml` (manual model turn) |
| `RELEASING.md` | how a release happens: the bootstrap, the credential, forcing and skipping, rollback |
| `LICENSE` | MIT |

## Development

```bash
npm install           # toolchain, workspace links, and the commit-msg hook
npm run typecheck     # tsc --noEmit over every package
npm run lint          # biome check .
npm run lint:fix      # biome check --write .
npm run format        # biome format --write .
npm run check:pack    # the exact published file list of each package
npm run check:caveats # the README caveat rows agree with what the package declares
npm run check:probes  # every package probe beside its module
npm run smoke         # stranger-install smoke test in a container
npm run smoke:local   # the same harness against the same tarball install, no container
npm run smoke:matrix  # the subset matrix; --local and --case ID
npm run release:dry   # what the next release would publish (needs an npm login)
npm run changelog     # git-cliff preview of a changelog
bash scripts/headless-pi.sh --help  # bounded headless pi helper with isolated HOME/XDG/temp and stubbed desktop tools
```

The `check` job runs `typecheck`, `lint`, `check:pack`, `check:caveats` and
`check:probes`, in that order, after `npm ci`. A separate `smoke` job runs `npm run smoke`
in a container, and two jobs run the rigs:

```bash
bash test-rigs/canon-prefix/ci.sh          # five harnesses over the system-prompt seam
bash packages/deepseek-cost/rig/run.sh     # the footer label helpers, 44 checks
```

The `smoke-matrix` job builds the matrix image and runs every case. Read a check's status
from its exit code, never from a summary line: the probes, the rigs and the matrix stream
their own output, and the matrix wrapper has a vacuous-pass verdict of its own.

Commits follow Conventional Commits (`feat(canon): …`), enforced where the commit is
written by the local `commit-msg` hook.

Releases are automated, package by package, each with its own tag and changelog. See
[RELEASING.md](RELEASING.md).

## Licence

MIT. See [LICENSE](LICENSE).
