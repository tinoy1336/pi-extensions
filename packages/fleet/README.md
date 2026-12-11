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

## The board and the claims

The crew's board is written through `@juicesharp/rpiv-todo`'s own replay and reducer, and
every worker write is checked against `@tinoy/pi-io-guard`'s claim record for that worker.

**The board is awaited, never sampled.** The neighbour is resolved lazily, once, and the
module handle is assigned only when that resolution settles. `openRowsFor` (the retire
guard's read) and `closeRetiredWorkerRows` therefore await the warm-up before reading the
handle. The trap is the other ordering: a call that samples the handle first sees `null`
and reports the package as not installed while it is present and healthy, so a retirement
answers that the worker's rows stay open. The `the board needs @juicesharp/rpiv-todo, which
is not installed` text is produced only when the resolution itself reports the neighbour
absent, and a new caller of the board awaits the warm-up rather than sampling it.

**A claim grows only through a supervisor approval.** The `widen` action extends a live
worker's claim with the paths that worker discovered mid-task. It requires the id of the
worker's own supervisor request — the file pi-subagents wrote for that run under
`<temp root>/supervisor-channels/<run>-<agent>-<childIndex>/requests/` — and refuses a
request that is missing, belongs to another run, asks for no decision (`progress_update`),
or has expired. The extension goes through io-guard's `writeClaim` at the generation the
claim already carries, so the running worker's guard accepts its next write, and the roster
carries the added paths so the overlap check sees them. Each extension is logged to the hook
log with the worker, the paths added and the reason. Nothing widens on its own: a write
refusal, the guard and the worker itself extend nothing, and only `owns` grows — `exclusive`
is untouched.

**A reclaimed claim is refused before the write.** `writeClaim` rebuilds the record from
its arguments, so it drops `reclaimedAt`, and an extension that reached it would revive
ownership the foreman had withdrawn while leaving the worker's guard reading a claim it no
longer holds. The refusal is therefore part of the extension, not a courtesy: a widening
never restores a reclaimed claim, and a reclaim stays the one thing that ends an ownership.

**A resume carries the claim it left.** An `assign` to a finished worker resumes that
worker, and the follow-up's declaration may only speak for the paths it names: a task that
names none keeps the `owns` and `exclusive` the claim record already holds. The guard reads
that record on every write, so a record rebuilt from an empty declaration refuses the
resumed run's every write, its own report included, and the run can do nothing but report
the refusal. The generation stays the record's own, so a reclaim still ends an ownership
rather than being undone by a resume. What the dispatcher cannot trust refuses the resume:
a reclaimed claim is never restored, and a task naming no paths against a record with
nothing to carry is refused with the declaration to pass, because starting a run that
cannot write is the same failure one step later.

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
