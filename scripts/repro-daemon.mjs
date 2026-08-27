#!/usr/bin/env node
/**
 * Reproduces the Biome LSP daemon live-lock (biomejs/biome#11520).
 *
 * Acts as a minimal LSP client: spawns `biome lsp-proxy` on this project,
 * completes the initialize handshake (answering server->client requests),
 * then holds the session open while sampling the daemon's cumulative CPU
 * time every 10 seconds.
 *
 * With a `types`-domain rule enabled (see biome.json), the daemon's
 * TypeAware project scan should never converge: CPU stays pinned at
 * several hundred percent for the whole run. A healthy scan of a project
 * this size finishes in a few CPU-seconds and then idles at ~0.
 *
 * Usage: node scripts/repro-daemon.mjs [max-seconds]   (default 180)
 */
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";

const MAX_SECONDS = Number(process.argv[2] ?? 180);
const root = process.env.REPRO_ROOT ?? new URL("..", import.meta.url).pathname;
const biomeBin =
  process.env.REPRO_BIN ??
  join(new URL("..", import.meta.url).pathname, "node_modules", ".bin", "biome");
const daemonMatch = process.env.REPRO_MATCH ?? root;

const proxy = spawn(biomeBin, ["lsp-proxy"], {
  cwd: root,
  stdio: ["pipe", "pipe", "ignore"],
});

function send(msg) {
  const body = JSON.stringify(msg);
  proxy.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

// Parse server->client frames and answer every request so the session
// never stalls waiting on us.
let buf = Buffer.alloc(0);
proxy.stdout.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const headerEnd = buf.indexOf("\r\n\r\n");
    if (headerEnd < 0) return;
    const match = buf.subarray(0, headerEnd).toString().match(/Content-Length:\s*(\d+)/i);
    if (!match) {
      buf = buf.subarray(headerEnd + 4);
      continue;
    }
    const length = Number(match[1]);
    if (buf.length < headerEnd + 4 + length) return;
    const body = buf.subarray(headerEnd + 4, headerEnd + 4 + length).toString();
    buf = buf.subarray(headerEnd + 4 + length);
    try {
      const msg = JSON.parse(body);
      if (process.env.REPRO_DEBUG && msg.method) {
        console.log(
          `<- ${msg.method} ${JSON.stringify(msg.params ?? {}).slice(0, 200)}`,
        );
      }
      if (msg.id !== undefined && msg.method) {
        const result =
          msg.method === "workspace/configuration"
            ? (msg.params?.items ?? [null]).map(() => null)
            : null;
        send({ jsonrpc: "2.0", id: msg.id, result });
      }
    } catch {
      // ignore malformed frames
    }
  }
});

send({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    processId: process.pid,
    rootUri: `file://${root.replace(/\/$/, "")}`,
    workspaceFolders: [{ uri: `file://${root.replace(/\/$/, "")}`, name: "repro" }],
    initializationOptions: {},
    capabilities: {
      workspace: { configuration: true, workspaceFolders: true },
      window: { workDoneProgress: true },
    },
  },
});
setTimeout(() => send({ jsonrpc: "2.0", method: "initialized", params: {} }), 500);

// Optional: simulate an editor emitting a burst of configuration-change
// notifications (any settings change in VS Code triggers one), which makes
// the session request a forced project rescan per notification.
const spam = Number(process.env.REPRO_SPAM ?? 0);
if (spam > 0) {
  setTimeout(() => {
    console.log(`sending ${spam} workspace/didChangeConfiguration notifications`);
    for (let i = 0; i < spam; i++) {
      setTimeout(
        () =>
          send({
            jsonrpc: "2.0",
            method: "workspace/didChangeConfiguration",
            params: { settings: null },
          }),
        i * 200,
      );
    }
  }, 5_000);
}

function findDaemonPid() {
  const out = execFileSync("ps", ["ax", "-o", "pid=,args="], { encoding: "utf8" });
  let fallback = null;
  for (const line of out.split("\n")) {
    if (!line.includes("biome") || !line.includes("__run_server")) continue;
    const pid = Number(line.trim().split(/\s+/)[0]);
    // Prefer the daemon spawned from this project's own node_modules, in
    // case another Biome daemon (e.g. your editor's) is already running.
    if (line.includes(daemonMatch)) return pid;
    fallback ??= pid;
  }
  return fallback;
}

function cpuSeconds(pid) {
  // `ps -o cputime` is portable across Linux and macOS: [DD-]HH:MM:SS
  const out = execFileSync("ps", ["-o", "cputime=", "-p", String(pid)], {
    encoding: "utf8",
  }).trim();
  if (!out) return null;
  const [rest, days] = out.includes("-") ? [out.split("-")[1], Number(out.split("-")[0])] : [out, 0];
  const parts = rest.split(":").map(Number);
  const [h, m, s] = parts.length === 3 ? parts : [0, parts[0], parts[1]];
  return days * 86400 + h * 3600 + m * 60 + s;
}

function cleanup(code) {
  try {
    // The stop request may time out while the daemon is busy looping; that's
    // fine, the daemon exits shortly after regardless.
    execFileSync(biomeBin, ["stop"], { cwd: root, stdio: "ignore" });
  } catch {
    // daemon may already be gone
  }
  proxy.kill();
  process.exit(code);
}

setTimeout(async () => {
  let pid = null;
  for (let attempt = 0; attempt < 10 && !pid; attempt++) {
    pid = findDaemonPid();
    if (!pid) await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  if (!pid) {
    console.error("No biome __run_server daemon found; is the proxy running?");
    cleanup(2);
  }
  console.log(`Daemon pid ${pid}. Sampling cumulative CPU every 10s (max ${MAX_SECONDS}s)...`);

  let prev = cpuSeconds(pid) ?? 0;
  let quietWindows = 0;
  for (let elapsed = 5; elapsed <= MAX_SECONDS; elapsed += 5) {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const now = cpuSeconds(pid);
    if (now === null) {
      console.log("Daemon exited.");
      cleanup(0);
    }
    const delta = now - prev;
    prev = now;
    console.log(
      `t=+${elapsed}s  cpu-delta: ${delta}s/5s (~${delta * 20}% CPU)  cumulative: ${now}s`,
    );
    quietWindows = delta < 1 ? quietWindows + 1 : 0;
    if (quietWindows >= 4 && now >= 5) {
      console.log(`\nRESULT: scan CONVERGED after ~${now} CPU-seconds. Bug not reproduced at this scale.`);
      cleanup(0);
    }
    if (quietWindows >= 4 && now < 5) {
      console.log(
        `\nRESULT: daemon idle after ${now} CPU-seconds of total work. ` +
          `With no project/types-domain rules enabled this is the healthy baseline; ` +
          `with one enabled it would mean the scan never started (check the daemon log).`,
      );
      cleanup(0);
    }
  }
  if (prev < 60) {
    console.log(`\nRESULT: inconclusive - only ${prev} CPU-seconds of work in ${MAX_SECONDS}s.`);
    cleanup(2);
  }
  console.log(
    `\nRESULT: NOT CONVERGED after ${MAX_SECONDS}s wall clock and ${prev} CPU-seconds of sustained load. Live-lock reproduced.`,
  );
  cleanup(1);
}, 3_000);
