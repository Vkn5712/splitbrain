import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import type { Command, Op, Value } from "../kv/machine.ts";
import type { NodeId } from "../raft/types.ts";
import { Replica, type Response } from "../replica.ts";
import { Links, type Address } from "./links.ts";
import { Storage } from "./storage.ts";

export type Member = { id: NodeId; raft: Address; http: Address };

export type ServerOptions = {
  id: NodeId;
  members: Member[];
  dir: string;
  /** Allow POST /faults, which cuts this server off from others. For tests only. */
  allowFaults?: boolean;
};

const TICK_MS = 10;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_BODY = 1024 * 1024;

/** One database server as a real process: the same Replica that the simulator runs, on real disks and sockets. */
export async function serve({ id, members, dir, allowFaults = false }: ServerOptions): Promise<{ close(): Promise<void> }> {
  const storage = await Storage.open<Command>(dir);
  const replica = new Replica({
    id, members: members.map((m) => m.id), random: Math.random, compactAfter: 10_000,
    electionTicks: 30, heartbeatTicks: 5,
  }, storage.state);
  const links = new Links(id, new Map(members.map((m) => [m.id, m.raft])), (from, msg) => {
    replica.receive(from, msg);
    void work();
  });
  const waiting = new Map<number, (r: Response) => void>();
  let nextRequest = 0;
  let working = false;
  let stopped = false;

  /**
   * While one batch is on its way to the disk, everything that arrives joins the next. That is group
   * commit: under load many writes share one fsync, without any timer or tuning.
   */
  async function work(): Promise<void> {
    if (working || stopped) return;
    working = true;
    try {
      for (let out = replica.take(); out && !stopped; out = replica.take()) {
        if (out.disk) await storage.write(out.disk);
        for (const { to, msg } of out.messages) links.send(to, msg);
        for (const { id, response } of replica.finish(out)) waiting.get(id)?.(response);
      }
      working = false;
    } catch (e) {
      // After a failed write or a broken invariant nothing this server says can be trusted. Stop.
      console.error(e);
      process.exit(1);
    }
  }

  const clock = setInterval(() => { replica.tick(); void work(); }, TICK_MS);

  function ask(client: string, seq: number, op: Op): Promise<Response | null> {
    const request = nextRequest++;
    return new Promise((resolve) => {
      const done = (r: Response | null) => { waiting.delete(request); clearTimeout(timer); resolve(r); };
      const timer = setTimeout(() => done(null), REQUEST_TIMEOUT_MS);
      waiting.set(request, done);
      replica.request(request, { client, seq, op });
      void work();
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = (status: number, body: unknown, headers = {}) =>
      void res.writeHead(status, { "content-type": "application/json", ...headers }).end(`${JSON.stringify(body)}\n`);
    const url = new URL(req.url!, "http://localhost");

    if (req.method === "GET" && url.pathname === "/status") {
      const { raft } = replica;
      const data = JSON.stringify(replica.machine.snapshot());
      return json(200, {
        id, role: raft.role, term: raft.term, leader: raft.leader, commit: raft.commit, applied: replica.applied,
        firstIndex: raft.log.base.index + 1, lastIndex: raft.log.lastIndex, digest: createHash("sha256").update(data).digest("hex").slice(0, 16),
      });
    }
    if (allowFaults && req.method === "POST" && url.pathname === "/faults") {
      links.blocked = new Set((await body(req) as { block: NodeId[] }).block);
      return json(200, { blocked: [...links.blocked] });
    }

    const [, root, rawKey, action, extra] = url.pathname.split("/");
    if (root !== "kv" || !rawKey || extra !== undefined) return json(404, { error: "try /status or /kv/<key>" });
    const op = await parse(req, decodeURIComponent(rawKey), action);
    if (!op) return json(400, { error: "that is not an operation on a key; see the README" });

    // With both headers, a retry of the same command runs once. Without them, a retry is a new command.
    const client = String(req.headers["x-client"] ?? "");
    const seq = Number(req.headers["x-seq"] ?? 0);
    if (client && !(Number.isSafeInteger(seq) && seq > 0)) return json(400, { error: "x-client needs a whole number above 0 in x-seq" });

    const answer = await ask(client, seq, op);
    if (!answer) return json(504, { error: "no answer in time; the command may or may not have run" });
    if (answer.status === "ok") return json(answer.result.ok ? 200 : 409, answer.result);
    const leader = members.find((m) => m.id === answer.leader);
    if (!leader) return json(503, { error: "there is no leader at the moment" }, { "retry-after": "1" });
    json(307, { error: `server ${leader.id} is the leader` }, { location: `http://${leader.http.host}:${leader.http.port}${url.pathname}` });
  }

  const http = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
      res.end(`${JSON.stringify({ error: String((e as Error).message) })}\n`);
    });
  });
  const me = members.find((m) => m.id === id)!;
  await new Promise<void>((resolve, reject) => http.once("error", reject).listen(me.http.port, me.http.host, resolve));

  return {
    async close() {
      stopped = true;
      clearInterval(clock);
      links.close();
      http.closeAllConnections();
      http.close();
      while (working) await new Promise((r) => setTimeout(r, 5));
      await storage.close();
    },
  };
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    if ((size += (c as Buffer).length) > MAX_BODY) throw new Error("the body is too large");
    chunks.push(c as Buffer);
  }
  return size ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
}

const isValue = (v: unknown): v is Value => typeof v === "string" || (typeof v === "number" && Number.isFinite(v));

async function parse(req: IncomingMessage, key: string, action: string | undefined): Promise<Op | null> {
  if (req.method === "GET" && !action) return { kind: "get", key };
  if (req.method === "DELETE" && !action) return { kind: "del", key };
  const b = await body(req);
  if (req.method === "PUT" && !action) return isValue(b) ? { kind: "put", key, value: b } : null;
  if (req.method !== "POST" || typeof b !== "object" || !b) return null;
  if (action === "add" && "by" in b && typeof b.by === "number" && Number.isFinite(b.by)) return { kind: "add", key, by: b.by };
  if (action === "cas" && "from" in b && "to" in b && isValue(b.to) && (b.from === null || isValue(b.from))) {
    return { kind: "cas", key, from: b.from, to: b.to };
  }
  return null;
}
