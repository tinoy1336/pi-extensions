> [!WARNING]
> **Do not install anything here yet.**
>
> This is a fast-moving prototype: the interfaces change without notice, and nothing here
> is stable. Every package in this project is headed for a stable 1.0, but that is still
> some way off. Install one only if you intend to follow the code and expect breakage.

# @tinoy/pi-fleet

The fleet tool: long-lived worker sessions driven by one coordinating session — the
roster, the board, hiring and retirement, steering, and the foreman discipline
section.

```bash
pi install npm:@tinoy/pi-fleet
```

The write coordination those workers rely on — per-worker path claims, locks and
version checks, and the `io_status` tool — ships separately as `@tinoy/pi-io-guard`,
which this package depends on.

## What it needs at call time

A writable store directory — `~/.local/pi/foreman/` under the home directory, holding
the per-session roster, the item ledger and the adoption sheets — and pi-subagents for
the transports. `@juicesharp/rpiv-todo` supplies the board, whose reducer the fleet
applies rather than reimplementing; it is an OPTIONAL peer, reached through a guarded
dynamic import, so the package loads without it and says so by name.

The `fleet` tool is registered in every session and removes itself unless foreman mode
is on, which a launcher signals with `PI_FOREMAN=1`. Without it the package is inert:
nothing is launched and no store file is written.

## Registers

`fleet`.

## The board

The crew's board is written through `@juicesharp/rpiv-todo`'s own replay and reducer, so the
package's own replay is the authority for what the board holds.

**The board is awaited, never sampled.** The neighbour is resolved lazily, once, and the
module handle is assigned only when that resolution settles. `openRowsFor` (the retire
guard's read) and `closeRetiredWorkerRows` therefore await the warm-up before reading the
handle. The trap is the other ordering: a call that samples the handle first sees `null`
and reports the package as not installed while it is present and healthy, so a retirement
answers that the worker's rows stay open. The `the board needs @juicesharp/rpiv-todo, which
is not installed` text is produced only when the resolution itself reports the neighbour
absent, and a new caller of the board awaits the warm-up rather than sampling it.

## Works better with

| Neighbour | You gain | You lose without it | Install |
| --- | --- | --- | --- |
| `@tinoy/pi-canon` | the fleet discipline section reaches the system prompt | the section is offered over the event bus and nothing appends it | `pi install npm:@tinoy/pi-canon` |

## Dependencies

pi-supplied imports (`@earendil-works/pi-coding-agent`, `typebox`) are peers with a `*`
range. `@juicesharp/rpiv-todo` is an optional peer. Plain dependencies:
`@tinoy/pi-ext-lib`, `@tinoy/pi-io-guard`, `@tinoy/pi-tariff`.

`@tinoy/pi-tariff` is what the retirement economics read: the cache-read ratios come
from the configured price table, so a machine with no configured table gets the
refusal instead of a retirement recommendation.

## Licence

MIT — see the repository [LICENSE](../../LICENSE).
