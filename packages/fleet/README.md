> [!WARNING]
> **Do not install anything here yet.**
>
> This is a fast-moving prototype: the interfaces change without notice, and nothing here
> is stable. Every package in this project is headed for a stable 1.0, but that is still
> some way off. Install one only if you intend to follow the code and expect breakage.

# @tinoy/pi-fleet

The fleet tool: long-lived worker sessions driven by one coordinating session — the
roster, the board, hiring and retirement, steering, bounded project search, batched
fleet actions and the foreman discipline section.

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

The `fleet` and `fleet_search` tools are registered together in every session and remove
themselves unless foreman mode is on, which a launcher signals with `PI_FOREMAN=1`.
Without it the package is inert: nothing is launched and no store file is written.

## Registers

`fleet`, `fleet_search`.

**Foreman read guidance.** context-mode denies a full-file `read` over its byte cap with
a `ctx_execute` hint, and the foreman set has no `ctx_*` tools. Blocked calls skip
`tool_result`, so fleet rewrites the finalized `toolResult` error message in
`message_end` to point at `read` with `offset`/`limit`; the rewrite is foreman-gated,
fail-open, and replaces a message before its first request so no cached prefix re-bills.

**Bounded search.** `fleet_search` is a synchronous registration beside `fleet`: a
literal substring search confined to the project root, with no shell, child process or
network. It defaults to 40 and caps at 100 matches, clips lines at 240 characters, stops
at a 32 KB result budget, 2000 scanned files and 1 MiB per file, and reports counts,
truncation and an explicit no-matches result. It refuses absolute paths, `..` escapes,
symlinks, home itself and XDG/agent/cache/session roots; it skips `.git`,
`node_modules`, `.probe-prefix`, caches, agent/config/SSH directories, `sessions`,
`transcripts`, credential files and binary files. Literal matching only; regex is
deferred until a linear-time matcher is available.

**Batched fleet actions and sequential ordering.** `fleet` is registered with
`executionMode: "sequential"`, and its `batch` action runs 1–8 `ops` in order, stopping on
the first failure. The reply reports `applied`, `failedAt` and `skipped` with no rollback
claim for already-applied side effects. `batch` excludes `batch`, `handoff` and `adopt`,
and counts as one top-level action; a pure refusal releases the one-action-per-turn
stamp while successes and partial failures keep it. A fleet call followed by another
tool such as `subagent_reply` runs sequentially, which orders widen before the reply but
does not make the pair conditionally atomic: a refused widen does not cancel a sibling
reply emitted in the same assistant message.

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

**A claim grows only through a supervisor approval.** The `widen` action extends a worker's
claim with the paths that worker discovered mid-task. It resolves the worker's own
supervisor request by exact id, reply/channel handle, unique id prefix or printed human
label against that worker's run lineage (including prior run ids after a resume or
adoption), reading the files pi-subagents writes under
`<temp root>/supervisor-channels/<run>-<agent>-<childIndex>/requests/` and validating the
channel directory shape, request type, `expectsReply`, `need_decision`/`interview_request`
reason, expiry and run lineage. A progress update, an expired request, a foreign run's
request or an ambiguous label is refused by name. pi-subagents deletes a request when
`subagent_reply` answers it, so fleet snapshots every validated live approval into its own
store (`~/.local/pi/foreman/supervisor-approvals/`) from the `subagent_reply` tool-call hook
before the reply consumes the request; a widen that runs after or beside the reply resolves
that snapshot, and a widen for an approved worker whose run just settled still succeeds
while the request is unexpired. Fleet never writes into pi-subagents' channel directory.
The extension goes through io-guard's `writeClaim` at the generation the claim already
carries, so the running worker's guard accepts its next write, and the roster carries the
added paths so the overlap check sees them. Each extension is logged to the hook log with
the worker, the paths added and the reason. Nothing widens on its own: a write refusal, the
guard and the worker itself extend nothing, and only `owns` grows — `exclusive` is
untouched.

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

**A settled run holds no claim or lease; a warm assign declares its own.** One lifecycle
rule applies in both the roster and the guard: `completed`, `failed`, `stopped`, `retired`
and `not-resumable` rows hold no write claim and no active lease, so a finished lane never
blocks another worker's hire, assign, reassign or lease. On every terminal transition fleet
releases the worker's leases and clears the guard record to empty ownership at the next
generation (without marking it reclaimed), and the roster conflict check skips the row on
the same rule. A warm `assign` to that worker therefore cannot carry a finished run's
ownership: it must declare the follow-up's `owns` (or `exclusive`) explicitly, and an empty
declaration is refused with the declaration to pass. A foreman reclaim (`io_status reclaim`
or retirement) still withdraws ownership with a reclaimed marker that a resume never
restores; reviving a retired name is a fresh `hire`, which moves the old record to
`superseded` and publishes fresh ownership.

**Claims narrow, release and move without retirement.** `claims` with `op` `set`, `narrow`,
`release` or `list` edits a live worker's owns and exclusive tokens while preserving the
guard generation, so the running worker keeps accepting writes under its new claim.
`narrow` only accepts paths inside the current coverage; `release` removes named tokens and
reports a typo; `reassign` moves owned paths from one live worker to another after checking
the target against every other crew claim. `lease` with `op` `acquire`, `renew`, `release`
or `status` holds an exclusive token for a bounded `ttlSeconds` (default 300, ceiling
86400). A lease conflicts with another worker's lease on the same token, with a lifetime
exclusive claim on that token, and with another worker's lease when a claim takes the token.
Use short tokens such as `build`, `restart` and `screen-input` instead of one composite
`desktop` lifetime claim when the work only needs one window.

**Control actions settle without a queued steer.** `interrupt` asks pi-subagents to pause
a live run while leaving its claim in place. `stop` calls pi-subagents' direct stop; when
the run settles, the worker's claim and leases release, and a still-settling run shows
`retiring` until the next reconcile. `cancel-steer` removes one matching queued steer
request by its `requestId`. `retire` also accepts `direct: true`, which uses stop instead
of the clock-out steer, and `closeRows: true`, which closes open board rows with an audit
line instead of refusing. A worker whose run completed successfully auto-closes its stale
open rows and records the artifact path in the row description. Completion notices
(`fleet-complete` for success and `fleet-failure` for a failed/stopped run) lead with the
outcome and exit state (state, exit code, signal when present), carry an explicit resolved
report path and a bounded final summary that keeps whole sentences, and name the warm
`fleet assign` resume command for a provider/billing fault since its name, claim and
working tree stay in place. Report resolution prefers an existing report file — roster
field, ledger artifact, a report file inside the run's artifacts directory, or a path named
by the final summary or child transcript — and never reports a directory or the run's own
output log as the report path; it is recorded on the worker when a completion resolves it.
`claims set|narrow|release` and `reassign` edit ownership while live only; a settled
worker's claim is empty until its next assign. `status` returns one compact record per
worker (state, current tool, elapsed, context fill (`context`, `contextFill`, `contextLimit`),
idle time (`idleSeconds`, `idleMs`), cumulative spend (`spentTokens`), the approximate cost
of one more warm request (`warmRequestCostCny`, with `warmRequestContextRate`), current
scope and original scope when
changed, claims, leases, open board rows, last report path and queued steer count), `rows`
returns a one-line board summary, and `roster` defaults to a compact per-worker summary with
context fill, idle, spend and warm-request cost plus full records behind `detail: "full"`.

**Warm reuse may relabel a settled worker; mid-run scope changes are refused.** `assign`
to a settled warm worker (`idle`, `completed`, `failed`, `stopped`) may pass a new `scope`:
the roster, handoff sheet and status show the current scope, keep the hired scope as
`originalScope` when it changed, and the resumed task message carries the updated scope.
A live run's scope is immutable: `assign` refuses a mid-run scope change with a message
naming the current scope, and steering never widens or rebuilds a claim. A settled warm
worker also needs an explicit `owns` declaration because its previous run's claim was
released on settlement.

**Warm reuse is advised against when a fresh hire is cheaper.** A warm revive re-sends the
worker's whole context on every request, so a large-context worker can cost more to reuse
than to replace. `assign` runs the warm-reuse advice before resuming: a worker whose
context is at or above 75% of the model window, or above the 150k warm floor and either
expected to be cheaper as a fresh hire (same-class past fresh-task costs weighted by brief
similarity below the fitted miss-token threshold) or idle past the 30-minute cache
breakpoint, is refused with the numbers and the next step (retire, then hire).
`forceWarm: true` overrides the refusal only when the item needs that worker's uncommitted
state or exact claim. Warm assigns carry a `warmAdvice` field, and `roster`/`status` show
the same advice for settled workers. The advice figures are derived at runtime from the
configured tariff table: `warmCostCny` is the approximate cost of the warm request
(carried context plus the new prompt, with context billed at the cache-hit rate while warm
and the cache-miss rate past the 30-minute breakpoint), `expectedFreshCny` is the fresh-hire
estimate, `thresholdCny` is the fitted fresh-cost boundary, `expectedSavingCny` is
`thresholdCny - expectedFreshCny`, `score` is `expectedFreshCny / thresholdCny`, and
`promptTokens`/`contextRate` state the pricing basis. Numeric fields are omitted only when
the context itself is unmeasured; measured replies never carry null cost fields. `steer`
reports the worker's `contextFill` and `idleMs`, a `steerCost` block with `promptTokens`,
`costCny`, `freshHireCny`, `freshMinusSteerCny` and the tariff `contextRate`, the same
`warmAdvice` field, and a `warmAdviceWarning` above the 150k warm floor because steering a
large-context worker re-sends its whole context. `hire` reports `freshHire` (expected cost,
class and baseline neighbour count) and lists up to three settled warm workers under
`warmReuseCandidates` when their scope text or prior claims already cover part of the new
`owns`, each with its `claimsOverlap`, verdict, `warmCostCny`, `expectedFreshCny`,
`thresholdCny`, `savingCny` (fresh cost minus warm-request cost) and advice line. The
foreman receives the score without asking: a
completion notice (`fleet-complete`/`fleet-failure`) for a settled worker whose context is
above the warm floor appends its warm-reuse line, and `items add` lists up to three matching
settled workers under `warmReuseCandidates` with their verdict, `score` (expected fresh
cost divided by the threshold, below 1 means fresh), context and advice line. Every
assessment appends to
`~/.local/pi/foreman/warm-advice-log.jsonl` for rescoring; the task-class fresh baseline
lives at `~/.local/pi/foreman/fresh-baseline.json` and is built from the session store with
`node --experimental-strip-types scripts/fresh-baseline.mjs`, falling back to measured
per-class fresh costs when the file is absent. The advice reads the configured house
tariff table; without one it emits no advice and the existing reuse check applies.

**Terminal names are reusable.** A fresh `hire` under a name whose record is `retired`,
`handed-off` or `not-resumable` revives that name: it replaces the old worker with a new
process and fresh claims, and the old record moves to `superseded`. Live, idle and
resumable records still refuse reuse. `assign` and `steer` refuse a retired worker and name
that revive path explicitly, so retirement is not a dead end and is not silently undone by
an assign. Every generated worker brief carries the bounded-command rule, the read/grep
file-tool rule, the no-home-scan rule and the test-isolation rule for stubbing `xdg-open`,
`notify-send`, `systemctl` and route/socket clients.

**Adoption carries board and ledger state.** `fleet handoff` writes sheet version 2 with
the crew plus the complete rpiv-todo board snapshot (tasks including tombstones, `nextId`,
`blockedBy`, metadata and owners) and the foreman item ledger snapshot. `fleet adopt`
reads version 1 sheets too (reporting that no carry data exists), validates every carried
task and item, and preflights the successor's board and ledger before any mutation: a
non-empty conflicting destination refuses adoption and leaves the sheet and pointer
untouched. An already-seeded board marker or an identical destination ledger makes a
crash-retried adoption idempotent. Adoption appends one `rpiv-todo-state` custom entry to
the successor branch and emits `rpiv-todo:external-refresh`, then copies the ledger to
`items-<successorSessionId>.json` while leaving the predecessor's files intact. The
default adopt reply is compact: sheet path and pointer state, successor identity,
adopted live workers, warm/reusable workers inside the reuse window, a carried
board/items summary, needs-attention entries, counts and a hint; pass `detail:"full"`
for the complete per-worker roster, reuse, predecessor, transfer and notice data. Board
row closures written by retire or completion use the same `rpiv-todo-state` custom entry
format so replay never ignores them after any custom entry exists.

Run ownership moves through pi-subagents, not by rewriting run files. `fleet adopt` calls
its `adopt-session` RPC with the predecessor identities from the sheet and adopted run
records; pi-subagents records a durable successor-to-predecessor alias consumed by
`ownerSessionIds`/`ownsRun`, so live and settled adopted workers appear in FleetView and
the inspector and remain steerable and stoppable. `todo_parent` and pi-subagents' supervisor channel consult the same alias, so a
live adopted worker's `contact_supervisor` request becomes a pending successor request,
can be answered through `subagent_reply` (aliased alongside `subagent_status` in the
foreman tool set), and has its child wait deadline renewed across the transition.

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
