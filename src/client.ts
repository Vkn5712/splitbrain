import type { Op, Result, Value } from "./kv/machine.ts";

/**
 * Talks to a cluster. Finds the leader, and retries through crashes and elections with the same
 * command number, so a write runs once however often it had to be sent.
 */
export class Client {
  private readonly servers: string[];
  private readonly name: string;
  private readonly timeoutMs: number;
  private seq = 0;
  private current: string;
  private last: Promise<unknown> = Promise.resolve();

  /** `servers` are base URLs such as http://127.0.0.1:8001. `timeoutMs` is how long to keep trying one command. */
  constructor(servers: string[], { name = crypto.randomUUID() as string, timeoutMs = 10_000 } = {}) {
    this.servers = servers;
    this.name = name;
    this.timeoutMs = timeoutMs;
    this.current = servers[0]!;
  }

  async get(key: string): Promise<Value | null> { return (await this.run({ kind: "get", key })).value; }
  set(key: string, value: Value): Promise<Result> { return this.run({ kind: "put", key, value }); }
  delete(key: string): Promise<Result> { return this.run({ kind: "del", key }); }
  add(key: string, by = 1): Promise<Result> { return this.run({ kind: "add", key, by }); }
  compareAndSet(key: string, from: Value | null, to: Value): Promise<Result> { return this.run({ kind: "cas", key, from, to }); }

  /** Commands go one at a time: the servers only remember each client's latest one. */
  run(op: Op): Promise<Result> {
    const mine = this.last.then(() => this.send(op));
    this.last = mine.catch(() => {});
    return mine;
  }

  private async send(op: Op): Promise<Result> {
    const headers = { "x-client": this.name, "x-seq": String(++this.seq), "content-type": "application/json" };
    const [method, action, body] = wire(op);
    const deadline = performance.now() + this.timeoutMs;
    let why = "";
    while (performance.now() < deadline) {
      try {
        const res = await fetch(`${this.current}/kv/${encodeURIComponent(op.key)}${action}`, {
          method, headers, body, redirect: "manual", signal: AbortSignal.timeout(Math.min(1000, deadline - performance.now())),
        });
        const answer = await res.json() as Result & { error?: string };
        if (res.status === 200 || res.status === 409) return { ok: answer.ok, value: answer.value };
        if (res.status === 307) { this.current = new URL(res.headers.get("location")!).origin; continue; }
        if (res.status === 400) throw new TypeError(answer.error);
        why = answer.error ?? `status ${res.status}`;
      } catch (e) {
        if (e instanceof TypeError && e.message !== "fetch failed" && e.message !== "terminated") throw e;
        why = (e as Error).message;
      }
      this.current = this.servers[(this.servers.indexOf(this.current) + 1) % this.servers.length]!;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`no answer after ${this.timeoutMs} ms (${why}); the command may or may not have run`);
  }
}

function wire(op: Op): [method: string, action: string, body?: string] {
  switch (op.kind) {
    case "get": return ["GET", ""];
    case "del": return ["DELETE", ""];
    case "put": return ["PUT", "", JSON.stringify(op.value)];
    case "add": return ["POST", "/add", JSON.stringify({ by: op.by })];
    case "cas": return ["POST", "/cas", JSON.stringify({ from: op.from, to: op.to })];
  }
}
