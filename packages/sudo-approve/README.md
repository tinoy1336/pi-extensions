> [!WARNING]
> **Do not install anything here yet.**
>
> This is a fast-moving prototype: the interfaces change without notice, and nothing here
> is stable. Every package in this project is headed for a stable 1.0, but that is still
> some way off. Install one only if you intend to follow the code and expect breakage.

# @tinoy/pi-sudo-approve

Run root commands with a user-approved password prompt; audit every batch.

```bash
pi install npm:@tinoy/pi-sudo-approve
```

## What it needs at call time

The desktop approval window (`promptd`) for the primary path, else the TUI/yad fallback; the refusal names which one is missing first. The window is reached through the v2 request router the environment names: `SUDO_APPROVE_ROUTE` when it carries the router's own path, else `TINSHELL_HOME` joined with `scripts/tinshell-route` inside that checkout. The router's route map chooses the live instance hosting promptd (`shell` first, a development instance second). A machine that sets neither gets the refusal by name, never an approval through the fallback.

## Deploying it

This package is installed under `~/.pi/agent/npm/node_modules/@tinoy/pi-sudo-approve/index.ts` and loaded through `packages` in settings. A deploy must also put `SUDO_APPROVE_ROUTE` at the v2 router (`~/.local/bin/tinshell-route`) or `TINSHELL_HOME` at the checkout whose `scripts/tinshell-route` is the router, or the primary approval path refuses by name instead of drawing a dialog.

## Registers

`sudo_approve`

## Checks

`index.probe.ts` runs the extension against a scratch router and sudo and checks the v2 token
argv (`promptd approve <payload-b64>`), the decoded payload and the `error: cancelled` denial
without the TUI fallback. The live approval window, password validation and root command
execution remain machine-bound and are named in `scripts/check-probes.sh`'s header.

## Caveats

No caveat rows declared: this unit's only soft dependency is machine capability, named above, and it refuses by name rather than failing to load.

## Dependencies

pi-supplied imports (`@earendil-works/pi-coding-agent`, `typebox`) are peer dependencies with a `*` range and are never
bundled. Plain dependencies: `@tinoy/pi-ext-lib`.

## Licence

MIT — see the repository [LICENSE](../../LICENSE).
