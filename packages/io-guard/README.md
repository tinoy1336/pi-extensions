> [!WARNING]
> **Do not install anything here yet.**
>
> This is a fast-moving prototype: the interfaces change without notice, and nothing here
> is stable. Every package in this project is headed for a stable 1.0, but that is still
> some way off. Install one only if you intend to follow the code and expect breakage.

# @tinoy/pi-io-guard

Write coordination for a crew of sessions sharing one tree. The worker side runs hooks
only: it records what this worker read, and guards what it writes and what it stages. The
foreman side is a single tool, `io_status`, for inspection and the atomic reclaim of a
claim.

```bash
pi install npm:@tinoy/pi-io-guard
```

## What it needs at call time

A writable store directory — `~/.local/pi/foreman/io` under the home directory, holding
the per-worker claim records, the per-write locks, the parked proposals and the version
stamps. The guard fails closed: an unreadable claim, an untrusted or missing version
record, or a guard error all refuse the write rather than allow it.

A package with no fleet in the session still loads: `io_status` answers for whatever
claim records are on disk, and the write guard simply has nothing to allow.

## What a claim covers

The claim covers two doors out of a worker's scope. The first is a write: the `write` and
`edit` tools are checked against the claim record before they run. The second is the
INDEX, because a staged path is committed under whoever runs the commit rather than under
the worker that wrote it — `git add`, `git stage`, `git commit <paths>` and `git rm
--cached` are checked against the same claim, and an out-of-claim path is refused as a
write is, naming the same route: a scope that genuinely has to grow is extended by the
foreman through the supervisor channel, never by the worker itself.

The trap is what such a check must leave alone. A git verb that names no path stages
nothing here, so a bare `git commit` and `git commit -a` pass, and so does every read-only
verb (`git status`, `git diff`, `git log`). A pathspec the guard cannot resolve — a shell
variable, a command substitution, or a pathspec magic form such as `:!*.log` — is refused
rather than passed: the guard fails closed everywhere else, and a guess here would be the
one place a path is checked by nobody.

## Writing and versions

A whole-file `write` must be based on a trusted version of the path recorded in this
session: the read was taken without a window and was not truncated, and the file's size
and mtime did not move across it. A write against a missing or untrusted record is
refused, and a file that changed since the read is refused with the old and new hash
prefix. If the session has read the file after the last external change, the hashes
match and the write is allowed.

An anchored `edit` needs no prior trusted record: its anchors are checked against the
file's current content, so a missing or ambiguous anchor is refused, while a disjoint
edit still applies after another writer changed a different region.

## Locks and parked edits

Each write takes a per-path lock, held only for the duration of the tool call and
released on `tool_result` or, for a call that is blocked by another extension or aborted
before execution, on `tool_execution_end`; `session_shutdown` and the helper's 120
second TTL are the final backstops.

A lock held by this same worker's own in-flight call (for example two writes to one path
in the same assistant batch) is refused as an own-write collision without parking; the
worker waits for the in-flight write and then re-reads and re-applies. A lock held by
another worker parks the proposal: its proposed content and the hash of the content it
was based on are stored under the store's `pending/` tree, and the holder's release
merges it.

Every parked proposal has a recorded outcome: `merged`, `conflict` (with the attempt
count, kept parked), `escalated` after three failed attempts, `expired` when the reaper
removes an untouched proposal, or a merge failure (`no-base`, `no-target`,
`merge-error`). `io_status inspect` lists pending proposals and their outcomes. A
worker's next write to that path receives the outcome in its tool result or refusal:
after a merge it must re-read the file before a whole-file write because the merged
content is not trusted in its session yet.

## Reaping and the build cap

`io_status reap` (and the start of every foreman session) reclaims state untouched past the age
threshold: spooled read bodies, parked proposals and scratch trees. Per-worker build roots
under `build/<worker>/` age by the root's own mtime, which the build package stamps on every
build, so a warm root survives while it is in use. A retired worker's root is pruned by fleet
on retirement. Pruning removes only `build/<worker>/`; the shared per-user sccache cache
lives outside that tree, so removing a root never leaves the shared sccache daemon pointing
at a deleted directory. Even inside the age window, the build tree is capped at 8 roots and 80 GiB,
evicting the oldest untouched roots first and keeping roots whose worker process is live.

## Registers

`io_status`.

## Works better with

| Neighbour | You gain | You lose without it | Install |
| --- | --- | --- | --- |
| `@tinoy/pi-fleet` | a dispatcher that hires workers against these claims and reclaims them on retirement | the records are written and read by hand, and nothing turns a reclaim into a new hire | `pi install npm:@tinoy/pi-fleet` |

## Dependencies

pi-supplied imports (`@earendil-works/pi-coding-agent`, `typebox`) are peers with a `*`
range. Plain dependency: `@tinoy/pi-ext-lib`, whose `globOverlap` decides what "this
path is inside that claim" means, so the guard and the dispatcher cannot disagree about
a glob.

## Licence

MIT — see the repository [LICENSE](../../LICENSE).
