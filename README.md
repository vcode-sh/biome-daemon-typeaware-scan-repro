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
daemon itself.

## Findings that may help narrow it down

- Only the daemon's scan loops. `biome check .` with the same config on the
  same tree completes.
- The loop is in `ScanKind::TypeAware` (and per the code, `Project` shares the
  path). With zero `types`/`project`-domain rules the scan is instant.
- gdb stack snapshots during the loop show the rayon workers inside
  `<ScanContext as TraversalContext>::handle_path` → `biome_service::scanner::open_file`,
  under a single `Scanner::scan` invocation; the watcher thread is idle. One
  initial scan that never drains, not repeated scans.
- In the daemon log, per-file `open_file_internal` re-open counts look
  proportional to each file's fan-in (ordinary files 100-190×, heavily
  imported barrel files 3,500+×), consistent with dependents being re-resolved
  every time one of their dependencies is indexed.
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
