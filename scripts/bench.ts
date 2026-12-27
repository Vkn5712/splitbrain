/**
 * Measures a real cluster of processes on this machine:  node scripts/bench.ts [servers]
 * Everything shares one computer and one disk, so this shows how the design behaves, not how fast it could be.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { Agent, request } from "node:http";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { Client } from "../src/client.ts";

const size = Number(process.argv[2] ?? 3);
const dir = await mkdtemp(join(tmpdir(), "splitbrain-bench-"));
const cluster = Array.from({ length: size }, (_, i) => `127.0.0.1:${7301 + i}:${8301 + i}`).join(",");
const urls = Array.from({ length: size }, (_, i) => `http://127.0.0.1:${8301 + i}`);
const start = (id: number) => spawn(process.execPath, ["src/cli.ts", "serve", "--id", String(id), "--cluster", cluster, "--data", dir], { stdio: ["ignore", "ignore", "inherit"] });
const processes: ChildProcess[] = urls.map((_, i) => start(i + 1));
const status = (url: string) => fetch(`${url}/status`, { signal: AbortSignal.timeout(300) }).then((r) => r.json() as Promise<{ id: number; role: string }>, () => null);
const leader = async (): Promise<number> => {
  for (;;) {
    const found = (await Promise.all(urls.map(status))).find((s) => s?.role === "leader");
    if (found) return found.id;
    await sleep(20);
  }
};

const agent = new Agent({ keepAlive: true, maxSockets: 512 });
const send = (port: number, method: string, path: string, body?: string) => new Promise<number>((resolve, reject) => {
  const began = performance.now();
  const req = request({ host: "127.0.0.1", port, method, path, agent }, (res) => {
    res.resume().on("end", () => (res.statusCode === 200 ? resolve(performance.now() - began) : reject(new Error(`status ${res.statusCode}`))));
  });
  req.on("error", reject).end(body);
});

async function load(name: string, clients: number, seconds: number, one: (n: number) => Promise<number>): Promise<void> {
  const times: number[] = [];
  let n = 0;
  const until = performance.now() + seconds * 1000;
  await Promise.all(Array.from({ length: clients }, async () => { while (performance.now() < until) times.push(await one(n++)); }));
  times.sort((a, b) => a - b);
  const at = (p: number) => times[Math.floor(times.length * p)]!.toFixed(1);
  console.log(`| ${name} | ${clients} | ${Math.round(times.length / seconds).toLocaleString("en")} | ${at(0.5)} ms | ${at(0.99)} ms |`);
}

try {
  const port = 8300 + await leader();
  await sleep(500);
  console.log(`${size} servers on one ${cpus()[0]!.model.trim()}, ${process.platform}, Node ${process.version}\n`);
  console.log("| | Clients | Per second | Median | 99th percentile |\n|---|---|---|---|---|");
  for (const clients of [1, 16, 128]) {
    await load("Writes", clients, 4, (n) => send(port, "PUT", `/kv/k${n % 1000}`, `"value ${n}"`));
    await load("Reads", clients, 4, (n) => send(port, "GET", `/kv/k${n % 1000}`));
  }

  const gaps: number[] = [];
  const client = new Client(urls);
  for (let i = 0; i < 8; i++) {
    const victim = await leader();
    await client.set("before", i);
    const began = performance.now();
    processes[victim - 1]!.kill("SIGKILL");
    await client.set("after", i);
    gaps.push(performance.now() - began);
    processes[victim - 1] = start(victim);
    await sleep(1200);
  }
  gaps.sort((a, b) => a - b);
  console.log(`\nLeader killed 8 times: writes worked again after ${Math.round(gaps[4]!)} ms in the median, ${Math.round(gaps.at(-1)!)} ms at worst.`);
} finally {
  agent.destroy();
  await Promise.all(processes.map((p) => new Promise((r) => { if (p.exitCode !== null || p.signalCode) r(0); else { p.once("exit", r); p.kill("SIGKILL"); } })));
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
