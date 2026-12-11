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
