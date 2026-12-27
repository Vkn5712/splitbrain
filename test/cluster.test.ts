/** Real processes, real sockets, real disks. Slower than the simulator and not repeatable, but nothing is pretended. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { checkLinearizable, type Observed } from "../src/check/linearizable.ts";
import { Client } from "../src/client.ts";
import type { Op } from "../src/kv/machine.ts";
import { explain } from "../src/sim/world.ts";

type Status = { id: number; role: string; term: number; applied: number; digest: string; firstIndex: number };

const SIZE = 5;
const SECONDS = Number(process.env.CLUSTER_SECONDS ?? 15);
const processes: (ChildProcess | null)[] = [];
/** Servers that stopped without being told to. */
const died: string[] = [];
let over = false;
let dir: string, list: string, urls: string[];

/**
 * Not port 0: that gives a port from the range for outgoing connections, and while a server is down any
 * program's connection could take it. The server could then not come back.
 */
async function freePorts(count: number): Promise<number[]> {
  const ports = new Set<number>();
  while (ports.size < count) {
    const port = 10_000 + Math.floor(Math.random() * 20_000);
    const s = createServer();
    const free = await new Promise<boolean>((r) => s.once("error", () => r(false)).listen(port, "127.0.0.1", () => r(true)));
    if (free) { ports.add(port); await new Promise((r) => s.close(r)); }
  }
  return [...ports];
}

const start = (i: number) => {
  if (over) return;
  const p = spawn(process.execPath, ["src/cli.ts", "serve", "--id", String(i + 1), "--cluster", list, "--data", dir, "--allow-faults"],
    { stdio: ["ignore", "ignore", "inherit"] });
  processes[i] = p;
  p.once("exit", (code) => { if (processes[i] === p) died.push(`server ${i + 1} stopped by itself with code ${code}`); });
};
const kill = async (i: number, signal: NodeJS.Signals = "SIGKILL") => {
  const p = processes[i];
  if (!p) return;
  processes[i] = null;
  const gone = new Promise((r) => p.once("exit", r));
  p.kill(signal);
  await gone;
};
const status = (i: number) => fetch(`${urls[i]}/status`, { signal: AbortSignal.timeout(500) }).then((r) => r.json() as Promise<Status>, () => null);
/** Repeats the order until the server has taken it: a server that never hears that a partition is over stays cut off. */
async function block(i: number, ids: number[]): Promise<void> {
  for (let tries = 0; tries < 200 && !over; tries++) {
    const ok = await fetch(`${urls[i]}/faults`, { method: "POST", body: JSON.stringify({ block: ids }), signal: AbortSignal.timeout(500) })
      .then((r) => r.ok, () => false);
    if (ok) return;
    await sleep(50);
  }
  throw new Error(`server ${i + 1} does not answer; ${died.join("; ")}`);
}

async function leader(): Promise<number> {
  for (let tries = 0; tries < 200; tries++) {
    const all = (await Promise.all(urls.map((_, i) => status(i)))).filter((s) => s !== null);
    const best = all.filter((s) => s.role === "leader").sort((a, b) => b.term - a.term)[0];
    if (best) return best.id - 1;
    await sleep(50);
  }
  throw new Error("no leader after 10 seconds");
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "splitbrain-cluster-"));
  const ports = await freePorts(SIZE * 2);
  list = Array.from({ length: SIZE }, (_, i) => `127.0.0.1:${ports[2 * i]}:${ports[2 * i + 1]}`).join(",");
  urls = Array.from({ length: SIZE }, (_, i) => `http://127.0.0.1:${ports[2 * i + 1]}`);
  for (let i = 0; i < SIZE; i++) start(i);
  await leader();
});
after(async () => {
  over = true;
  await Promise.all(urls.map((_, i) => kill(i)));
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test("the HTTP API", async () => {
  const url = urls[(await leader() + 1) % SIZE]!;      // not the leader, so this follows a redirect as well
  const send = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(url + path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    return [r.status, await r.json()];
  };
  assert.deepEqual(await send("GET", "/kv/api"), [200, { ok: true, value: null }]);
  assert.deepEqual(await send("PUT", "/kv/api", "hello"), [200, { ok: true, value: "hello" }]);
  assert.deepEqual(await send("POST", "/kv/api/cas", { from: "hello", to: 41 }), [200, { ok: true, value: 41 }]);
  assert.deepEqual(await send("POST", "/kv/api/cas", { from: "hello", to: 0 }), [409, { ok: false, value: 41 }]);
  assert.deepEqual(await send("POST", "/kv/api/add", { by: 1 }), [200, { ok: true, value: 42 }]);
  assert.deepEqual(await send("GET", "/kv/api"), [200, { ok: true, value: 42 }]);
  assert.deepEqual(await send("DELETE", "/kv/api"), [200, { ok: true, value: null }]);
  for (const [method, path, body] of [["PUT", "/kv/api", { no: 1 }], ["POST", "/kv/api/add", {}], ["POST", "/kv/api/what", {}]] as const) {
    assert.equal((await send(method, path, body))[0], 400);
  }
  assert.equal((await fetch(`${url}/kv/api`, { method: "PUT", body: "not json" })).status, 400);
});

test(`${SECONDS} seconds of killing, cutting off and restarting servers loses nothing and shows nothing stale`, async (t) => {
  const history: Observed[] = [];
  const until = performance.now() + SECONDS * 1000;
  let unique = 0;

  const worker = async (n: number) => {
    const client = new Client(urls, { timeoutMs: 20_000 });
    while (performance.now() < until) {
      // A new pair of keys every second keeps each key's history short enough to check exhaustively.
      const key = `${Math.floor(performance.now() / 1000)}-${unique % 2}`;
      const value = ++unique;
      const roll = Math.random();
      const op: Op = roll < 0.4 ? { kind: "get", key } : roll < 0.6 ? { kind: "put", key, value }
        : roll < 0.9 ? { kind: "add", key, by: 1 } : { kind: "cas", key, from: value - 2, to: value };
      const seen: Observed = { id: history.length, client: `client ${n}`, op, start: performance.now(), end: Infinity, result: null };
      history.push(seen);
      seen.result = await client.run(op);
      seen.end = performance.now();
      await sleep(Math.random() * 10);
    }
  };

  const done = { kills: 0, partitions: 0, freezes: 0 };
  const nemesis = async () => {
    while (performance.now() < until - 1500 && !over) {
      await sleep(300 + Math.random() * 400);
      const victim = Math.random() < 0.7 ? await leader() : Math.floor(Math.random() * SIZE);
      const roll = Math.random();
      if (roll < 0.5) {
        done.kills++;
        await kill(victim);
        await sleep(Math.random() * 1000);
        start(victim);
      } else if (roll < 0.8 || process.platform === "win32") {
        done.partitions++;
        await block(victim, [1, 2, 3, 4, 5]);
        await sleep(400 + Math.random() * 800);
        await block(victim, []);
      } else {
        done.freezes++;                                 // wakes up believing that no time has passed
        processes[victim]!.kill("SIGSTOP");
        await sleep(400 + Math.random() * 800);
        processes[victim]!.kill("SIGCONT");
      }
    }
  };
  await Promise.all([nemesis(), ...Array.from({ length: 8 }, (_, n) => worker(n))]);

  const verdict = checkLinearizable(history);
  assert.ok(verdict.ok, verdict.ok ? "" : explain(verdict));
  t.diagnostic(`${history.length} operations, ${JSON.stringify(done)}`);
  assert.deepEqual(died, []);
  assert.ok(history.length > SECONDS * 20 && done.kills > 0 && done.partitions > 0);

  // Everybody ends up with the same data.
  let all: (Status | null)[] = [];
  for (let tries = 0; tries < 100; tries++) {
    all = await Promise.all(urls.map((_, i) => status(i)));
    if (all.every((s) => s && s.applied === all[0]!.applied && s.digest === all[0]!.digest)) return;
    await sleep(100);
  }
  assert.fail(`still different after 10 seconds: ${JSON.stringify(all)}`);
});

test("losing power everywhere at once loses nothing", async () => {
  const client = new Client(urls);
  for (let i = 1; i <= 50; i++) await client.set(`power-${i}`, i);
  await Promise.all(urls.map((_, i) => kill(i)));
  for (let i = 0; i < SIZE; i++) start(i);
  for (let i = 1; i <= 50; i++) assert.equal(await client.get(`power-${i}`), i);
});
