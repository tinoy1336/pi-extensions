# AGENTS.md — pi-extensions

An npm workspace of pi extensions plus the libraries they build on. Every package under
`packages/` is published to npm and installed on its own. Nothing in a package may assume
another package of this workspace is present, except the three libraries
(`@tinoy/pi-ext-lib`, `@tinoy/pi-focus-state`, `@tinoy/pi-tariff`), which are declared
dependencies and installed by npm.

Sources are shipped raw: no package has a build step, `main`/`exports`/`pi.extensions`
point at TypeScript files, and `engines.node` is `>=22` throughout. `tsconfig.base.json` is
the compiler contract: strict, `noEmit`, `moduleResolution: Bundler`,
`verbatimModuleSyntax`, `allowImportingTsExtensions`, so relative imports carry the `.ts`
extension.

## Commands

The `check` job of `.github/workflows/ci.yml` runs these six steps, in this order:

```bash
npm ci                # workspace links: @tinoy/* packages and the pi packages
npm run typecheck     # tsc --noEmit -p tsconfig.json over every package
npm run lint          # biome check .
npm run check:pack    # the exact published file list of each package
npm run check:caveats # the README caveat rows a package declares
npm run check:probes  # scripts/check-probes.sh: every package probe under its own bound
```

Three further jobs run surfaces the workspace gates do not read:

```bash
bash test-rigs/canon-prefix/ci.sh        # five harnesses over the system-prompt seam
bash packages/deepseek-cost/rig/run.sh   # the footer label helpers, 44 checks
npm run smoke                            # stranger install in a container
npm run smoke:local                      # the same harness against the same tarballs, no container
npm run smoke:matrix                     # the subset matrix, container; --local and --case ID
```

`smoke` and `smoke:matrix` need a reachable container daemon and use `docker` unless
`CONTAINER_ENGINE` names another one. Both exit `3` when the engine is missing or does not
answer, and the `--local` forms are the substitute on such a machine:

```bash
npm run smoke:local
npm run smoke:matrix -- --local
npm run smoke:matrix -- --local --case A2
```

A check step's status must be read from its exit code, never from a pipe or a summary
line. The probes, the rigs and the matrix stream their own output, and the matrix adds a
verdict of its own: a run that exits `0` having graded nothing is `MATRIX VACUOUS` and exit
`4`, never a pass.

## The check surfaces

`scripts/check-probes.sh` holds the list of 41 probes and runs each with
`node --experimental-strip-types` under `timeout` with `PROBE_TIMEOUT` (default 120
seconds). The header checks `node` (>= 22.6), `timeout`, and the listed probes, then runs
the list in order. A probe:

- sets `XDG_RUNTIME_DIR` and `HOME` into a scratch directory **before importing** its
  module, because paths are computed at import, so no probe reads or writes a real agent
  tree, runtime directory or diagnostics log;
- drives the extension the way pi does (a recorder registered through the API, the captured
  handler invoked), so the module under test is the real one;
- exits non-zero on any failed check, and the runner reports a timeout as its own row.

A new probe must be added to the `PROBES` array. The runner aborts only when a listed probe
is absent (`missing probe <path> — the list and the tree disagree`); nothing scans for a
probe file that was never listed, so an unlisted probe simply never runs.

Packages with no probe are named in that script's header with what they would need:
`sudo-approve` (a live approval window and root), `todo-parent` (a live parent run and the
rpiv-todo reducer); `deepseek-cost` has a probe for pricing and a rig for the footer labels. Parts of probed packages are also
named there: `nf`'s `sheet` branch needs `python3`, Pillow and a Nerd Font file, and
`probe`'s compositor branch needs a running compositor, so only their other branches run.

The rigs follow the same exit-code discipline: `0` pass, `1` a failed check, `2` a
precondition was unmet (no node, no module under test) — `2` must never be read as a pass.
`test-rigs/canon-prefix/run.sh` accepts `RIG_MUTATE=<name>` to run a harness mutated but
unbroken; a mutated run must exit non-zero.

## Package anatomy

| File | Contract |
| --- | --- |
| `index.ts` | the entry pi loads; `package.json` `main` and `pi.extensions` name it |
| `index.probe.ts` | the executable check beside it, listed in `PROBES` |
| `package.json` | `files` is the published list; pi-supplied imports (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `typebox`, `@juicesharp/rpiv-todo`) are peers with a `*` range; `@tinoy/*` dependencies use `*` too |
| `README.md` | carries `## What it needs at call time`, `## Registers`, `## Works better with` when a caveat exists, `## Caveats`, `## Dependencies`, `## Licence` |
| `LICENSE` | MIT, identical in every package |

The libraries (`ext-lib`, `focus-state`, `tariff`) expose their modules from `src/` or a
sibling `.ts` file and set `pi.extensions: []`, so installing one loads nothing. An
extension package sets `pi.extensions: ["./index.ts"]`.

`tsconfig.json` includes `packages/*/*.ts`, `packages/*/src/**/*.ts` and the three
library directories. A new source file outside those patterns is not typechecked at all.

`scripts/check-pack.mjs` pins one expected file list per package name and compares it with
`npm pack --dry-run --json`. It also requires `name`, `version`, `description`, `license`,
`repository` and `files` in every manifest, and fails when `pi.extensions` names a file the
tarball omits.

`scripts/check-caveats.mjs` enforces the README half of the caveat contract: the
`## Works better with` heading, exactly one table, the four columns `Neighbour`, `You gain`,
`You lose without it`, `Install`, one backticked package per neighbour cell, non-empty gain
and loss cells, an install cell that is a `pi install npm:` command or the literal
`not a package`, and every `@tinoy/pi-*` neighbour resolving to a package in this
workspace. The machine-readable mirror inside the `pi` object is compared when a package
declares it, but is not required yet: it is gated on the loader accepting an unknown key
inside `pi`.

## What every package must do

`packages/ext-lib/CONTRACT.md` is the normative text. In short:

- A module body does no work and cannot throw. No I/O, no spawning, no environment
  mutation at module scope; the extension factory registers inside `try/catch`.
- Static imports only for what is guaranteed: node builtins, the package's own modules, the
  `@tinoy/*` libraries, and pi-supplied peers. Anything else goes through
  `optionalNeighbour`, which never throws, resolves each `(source, neighbour)` pair once,
  and emits one `neighbour-absent` line through `hookLog`.
- A missing neighbour is reported by name, never thrown. A callable surface says the same
  thing in prose and marks failure explicitly: never an empty success, never a bare `null`.
- Register only tool names the package owns. A duplicate name is a loader error for the
  later registrant, and the first owner keeps it.
- Touch the active tool set only through the package's own name:
  `pi.setActiveTools(active.filter((name) => name !== TOOL_NAME))`. Never pass a fixed
  list: it reaches the provider, activates names nothing registered, and changes the cached
  prompt prefix.
- Shared paths, locks and claims have one owner that exports the path helper. Consumers
  import the helper, never a path literal.
- Event seams are one-way and order-free. A publisher never requires a subscriber, and a
  subscriber tolerates a publisher that never appears. Cross-extension traffic crosses the
  event bus, never a module import: extensions are separate module instances, so an
  imported registry is a second empty one with no error.
- Machine-bound capability is refused at call time, by name, with the fix. Nothing refuses
  at load time: a missing capability costs one action, not the extension.

## Adding a package

1. `packages/<name>/` with `index.ts`, `README.md`, `LICENSE` and `package.json`. The
   `workspaces: ["packages/*"]` glob links it without an edit to the root manifest.
2. A probe beside the entry, added to `PROBES` in `scripts/check-probes.sh`.
3. An entry in `EXPECTED_FILES` in `scripts/check-pack.mjs`. Without it `check:pack` fails
   with `has no expected file list`.
4. `release/<key>.mjs`, copied from a sibling, and a key in `RELEASE_ORDER` in
   `.github/workflows/release.yml` placed after every package it imports.
5. A row in the root `README.md` install table, and a case in `docker/matrix.json` when the
   package should be covered by the subset matrix.

## Releases

Each package is versioned, tagged and changelogged on its own, by semantic-release driven
by Conventional Commits. The tag prefix is the release key: `release/canon.mjs` declares
`tagFormat canon-v${version}`, and the tag is what the next version is measured from.

`.github/workflows/release.yml` triggers on a successful CI run on `main`, checks out the
exact commit CI verified, and releases in `RELEASE_ORDER`, dependencies first. The order is
mandatory: a dependent's install resolves its dependencies from the registry, so a
dependent published before its dependency cannot be installed at all.

`main` is release-managed: automation tags and publishes it, so `main` is only ever
fast-forwarded and is never rebased or force-pushed. A rewritten head breaks the release
mid-way, because the branch and the tag travel in the same step: on a rebased head the
release computed `0.3.1`, pushed its commit, and then had its tag refused with
`! [remote rejected] io-guard-v0.3.1 -> io-guard-v0.3.1 (missing necessary objects)`,
leaving the branch claiming a version that was never published and no tag naming it on the
remote. Fix local history with a new commit on top, never by rewinding a branch that
automation owns.

Guards worth knowing before touching the flow:

- `scripts/release-relevant.sh <pkg>` skips a package when no commit since its own tag
  touched `packages/<pkg>`, which keeps a `canon`-only push from publishing `ext-lib`.
- A package with no `<key>-v*` tag is skipped, because semantic-release would compute a
  first release of `1.0.0` for a manifest carrying `0.1.0`. The first publish is a hand
  publish, documented in `RELEASING.md`.
- A failed publish withdraws the tag it created, through
  `.github/scripts/withdraw-tag-if-unpublished.sh`, which asks the registry first so a
  release whose publish did succeed keeps its tag.

## Gotchas

- **`check:pack` compares against a pinned list, not against the tree.** A source file
  missing from `files` is silently absent from the published package; a file added to
  `files` without updating the list fails the check with
  `pack contents differ (missing: …; unexpected: …)`.
- **`.probe-prefix/` is a probe scratch prefix that carries symlinks out of the
  repository.** It is gitignored and excluded in `biome.json`, so neither git nor the
  linter follows them into an agent tree.
- **`npm install` rewrites `core.hooksPath`.** The root `prepare` script runs
  `git config core.hooksPath .githooks`, and `.githooks/commit-msg` runs the
  workspace-local commitlint, so a commit that is not a Conventional Commit is refused.
  Body lines are limited to 100 characters by the conventional config.
- **The matrix pins `piVersion` and every version in `requiresInstall`.** A third party's
  next release must not move a verdict, so a bump is deliberate.
- **The smoke script packs only two packages.** `scripts/smoke.sh` packs `@tinoy/pi-ext-lib`
  and `@tinoy/pi-canon`; the matrix packs every workspace package through
  `npm pack --workspaces`, so a package added later is covered without editing the script.
- **The matrix image carries package manifests, not sources.** The runner reads
  `packages/<name>/package.json` to decide which cases are runnable, so the staged context
  must include them; without them every package-naming case is skipped while the runner
  still exits `0`, which is what `MATRIX VACUOUS` exists to catch.
- **The `--local` substitutes are not the image.** Both run the same runner and installer
  against the same tarballs on the host's node and host binaries. Neither reproduces the
  image's own Node 22 build, its minimal userspace with no host tools on `PATH`, or the
  isolation that keeps the checkout unreachable from the app directory, so the image path
  is verified by CI, never by a machine that cannot build the image.
- **The root manifest is private and never published.** Release tags and changelogs are per
  package; the root `package.json` exists to hold the workspace, the scripts and the
  toolchain.
