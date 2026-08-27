# Biome LSP daemon: TypeAware project scan never converges

Reproduction for [biomejs/biome#11520](https://github.com/biomejs/biome/issues/11520).

When a Biome configuration enables **any rule with the `types` domain**, the LSP
daemon's TypeAware project scan on a real-world workspaces monorepo never
finishes: it stays pinned at ~350-450% CPU indefinitely and floods
`~/.cache/biome/biome-logs` at a rate of gigabytes per hour. The CLI
(`biome check .`) with the same configuration completes normally; only the
daemon's scan live-locks.

This repository reproduces the live-lock on a **public** monorepo
([midday-ai/midday](https://github.com/midday-ai/midday), pinned commit,
~2,000 TypeScript files in bun workspaces) with a minimal one-rule
configuration, using a small headless LSP client so no editor is needed.

> **Before you conclude "works for me": the outcome depends on the absolute
> path of the checkout.** See
> [the path-length switch](#the-outcome-depends-on-the-absolute-path-length)
> below, and run `npm run sweep` if the default run converges on your machine.

## Requirements

git, bun, node >= 18. Linux or macOS.

## Run it

```bash
npm install
npm run repro
```

`repro.sh` clones midday at a pinned commit into `target-repo/`, installs its
dependencies (`bun install --ignore-scripts`), replaces its `biome.json` with
[`biome.bug.json`](biome.bug.json) — formatter off, linter with exactly one
rule, the `types`-domain `complexity/useArrayFind`:

```json
{
  "formatter": { "enabled": false },
  "linter": {
    "enabled": true,
    "rules": {
      "complexity": { "useArrayFind": "error" }
    }
  }
}
```

…then starts `biome lsp-proxy` (Biome **2.5.10**, the latest release) with a
minimal LSP client and samples the daemon's cumulative CPU time every 5
seconds for 2 minutes.

### Measured output (Linux x86_64, 16 cores)

```
Daemon pid 2567457. Sampling cumulative CPU every 10s (max 120s)...
t=+5s   cpu-delta: 19s/5s (~380% CPU)  cumulative: 30s
t=+10s  cpu-delta: 22s/5s (~440% CPU)  cumulative: 52s
t=+30s  cpu-delta: 20s/5s (~400% CPU)  cumulative: 128s
t=+60s  cpu-delta: 18s/5s (~360% CPU)  cumulative: 238s
t=+90s  cpu-delta: 19s/5s (~380% CPU)  cumulative: 350s
t=+120s cpu-delta: 18s/5s (~360% CPU)  cumulative: 462s

RESULT: NOT CONVERGED after 120s wall clock and 462 CPU-seconds of sustained load.
```

The run is capped at 2 minutes for convenience; nothing changes if you let it
run longer. On the private monorepo where I first hit this (19k TypeScript
files), an undisturbed daemon burned 3,605 CPU-seconds over 17 minutes with
zero convergence trend, and one earlier incident produced 34 GB of daemon
logs over 8 hours.

## The outcome depends on the absolute path length

This is the strangest and most useful finding in this repository. Moving the
**same checkout** (identical tree, identical `node_modules`, identical config,
identical binary) to a parent directory with a different name length flips the
result. Everything else was eliminated one variable at a time: parent
`package.json`, `node_modules`, `.git`, `.gitignore` (alone and all together,
as byte-identical hardlink replicas), fresh directory inodes, lockfile state,
file-watcher state, CPU load, memory pressure, and the daemon binary's own
location. Only the length of the project root's absolute path survived as the
predictor.

Measured on one machine, same tree, `mv`'d between parents whose names set the
root path length exactly (90-second windows; "lock" = sustained ~350-400% CPU
with no convergence trend, "converge" = scan finishes and daemon idles):

| root path length | runs | result |
|---|---|---|
| 40 | 2 | lock 2/2 |
| 41 | 3 | **bistable: 1 converge, 2 lock** |
| 46, 47 | 1 each | lock |
| 48 | 15+ | converge 15+/15+ |
| 49 | 1 | converge |
| 50 | 3 (three different names) | lock 3/3 |
| 51, 52, 56 | 1 each | lock |
| 57 | 3 | converge 3/3 |
| 64, 65 | 1, 2 | lock |
| 66 (this repo's default layout) | 6+ | lock 6+/6+ |

Letters don't matter, only length (three different 50-char roots all lock).
There is no clean modular pattern; together with the bistability at length 41
this looks like the path length biasing a scheduling/ordering race inside one
`Scanner::scan`, hard enough to be effectively deterministic at most lengths.

**The "converge" outcome is not health — it is a silently incomplete scan.**
Comparing the sets of files the daemon opens (from its own logs) between a
converging run and a locking run of the same tree: the converging scan never
opens 2,912 of the dependency files the locking scan visits, including the
entire `googleapis` package (709 files) — which is a *direct import* of
`packages/inbox/src/providers/gmail.ts`. So type-aware rules silently run
without real type information in the "good" mode. The path length only picks
which failure you get: silent under-scanning (~10 CPU-seconds) or the
live-lock (350%+ CPU forever).

To see the switch on your machine:

```bash
npm run sweep
```

This moves `target-repo/` through nine parents whose names grow by one
character each, probing 90 seconds at each of nine consecutive root path
lengths, and prints a per-length table. Narrow converging windows (2 chars
wide here) are crossed by design, so you should see both behaviors in one
sweep regardless of where you cloned this repository. Example output from
this exact script on the machine above (root lengths 74-82):

```
=== sweep summary ===
  length 74: LOCK (not converged)
  length 75: converge
  length 76: LOCK (not converged)
  length 77: LOCK (not converged)
  length 78: converge
  length 79: converge
  length 80: LOCK (not converged)
  length 81: LOCK (not converged)
  length 82: LOCK (not converged)
```

## Control run

```bash
npm run control
```

Same midday checkout, same everything, but the config
([`biome.control.json`](biome.control.json)) enables no `types`/`project`-domain
rule, so the scan degrades to `KnownFiles`:

```
t=+5s   cpu-delta: 0s/5s (~0% CPU)  cumulative: 0s
...
RESULT: daemon idle after 0 CPU-seconds of total work.
```

One config line is the difference between an idle daemon and four cores
pinned forever.

## What the harness does

[`scripts/repro-daemon.mjs`](scripts/repro-daemon.mjs) is a ~150-line LSP
client: it spawns `biome lsp-proxy`, sends `initialize`/`initialized` with the
target repo as the workspace folder, answers every server request
(`workspace/configuration` with nulls, etc.) so the session never stalls, and
then just holds the session open while sampling the daemon's CPU via `ps`.
This takes editors out of the picture entirely — the live-lock is in the
daemon itself. Optionally, `REPRO_SPAM=<n>` makes it emit `n`
`workspace/didChangeConfiguration` notifications 200 ms apart, simulating an
editor settings burst (each one forces a project rescan, see
[#10605](https://github.com/biomejs/biome/issues/10605)).

## Findings that may help narrow it down

- Only the daemon's scan loops. `biome check .` with the same config on the
  same tree completes.
- The loop is in `ScanKind::TypeAware` (and per the code, `Project` shares the
  path). With zero `types`/`project`-domain rules the scan is instant.
- gdb stack snapshots during the loop show the rayon workers inside
  `<ScanContext as TraversalContext>::handle_path` → `biome_service::scanner::open_file`,
  under a single `Scanner::scan` invocation; the watcher thread is idle. One
  initial scan that never drains, not repeated scans.
- The hot set is dependency **manifests**: in a 45-second window of one
  locking run, `node_modules/@langchain/community/package.json` alone was
  opened 11,861 times, `drizzle-orm/package.json` 7,514 times,
  `date-fns/package.json` 6,553 times. Overall: 544,443 opens of only 10,460
  distinct paths in 45 s (52× re-open amplification, still climbing). A
  converging run of the same tree does 27,763 opens of 7,570 distinct paths
  (3.7×) and drains.
- Per-file re-open counts look proportional to fan-in (ordinary files
  100-190×, heavily imported barrel files 3,500+×), consistent with
  dependents being re-resolved every time one of their dependencies is
  indexed.
- Reduction attempts are a dead end: under a clean protocol (stub-pruned
  workspaces so `bun install` stays valid, fresh install before every probe)
  every subset from 1,254 up to 1,936 of the 2,029 TypeScript files converged.
  An earlier apparent "minimal deterministic tree" turned out to be an
  artifact of a broken `node_modules` (dangling workspace symlinks), which is
  itself a hint: node_modules integrity changes the scan's fate, just like
  path length does — both look like reshuffles of the same underlying race.
- Synthetic graphs did **not** reproduce it (generator included in
  [`scripts/generate.mjs`](scripts/generate.mjs) for reference): a 3,000-file
  cyclic barrel graph, an npm/bun-workspaces variant with package-name imports
  through node_modules symlinks, vendored external packages arriving late in
  the dependency scan, and mutually recursive generic types all converge in a
  few CPU-seconds. Real-world monorepos (midday here; my private one; at
  least one other user's per the issue thread) do reproduce it, so the
  triggering ingredient is something the synthetic graphs still lack.

## Cleanup

The harness runs `biome stop` on exit. If anything is left behind:
`pkill -f '__run_server'`, and delete `target-repo/`.
