import { Invariants, type Violation } from "../check/invariants.ts";
import { checkLinearizable, type Observed, type Verdict } from "../check/linearizable.ts";
import { step, type Command, type Op } from "../kv/machine.ts";
import type { Output } from "../raft/raft.ts";
import { ALL_RULES, SafetyError, type DiskWrite, type Durable, type Message, type NodeId, type Rules } from "../raft/types.ts";
import { applyWrite } from "../raft/durable.ts";
import { Replica, type Request, type Response } from "../replica.ts";
import { EventQueue } from "./queue.ts";
import { Rng } from "./rng.ts";

/** "leader" is worked out when the fault happens: whoever leads in the highest term. */
export type Target = NodeId | "leader";

/**
 * The moments when losing power is most dangerous. They last a millisecond or two, so faults at random
 * times nearly always miss them:
 *   vote     just after a server has given its vote
 *   ack      just after a follower has told the leader that it stored something
 *   elected  just after winning an election, before anybody has been told
 *   commit   just after a leader has committed something and answered the client
 */
export type Moment = "vote" | "ack" | "elected" | "commit";

/** Something going wrong, or being put right, at a moment in time (milliseconds). */
export type Fault = { at: number } & (
  | { kind: "crash" | "restart" | "pause" | "resume"; node: Target }
  | { kind: "cut" | "join"; a: NodeId; b: NodeId; oneWay?: boolean }
  /** Servers in `side` can only reach each other, and so can the rest. */
  | { kind: "split"; side: Target[] }
  | { kind: "heal" }
  | { kind: "loss"; rate: number }
  /** The next server to reach this moment loses power, and comes back after `down` milliseconds. */
  | { kind: "trap"; on: Moment; down: number }
  | { kind: "write"; op: Op; client: string }
);
export type FaultKind = Fault["kind"];

export type WorldConfig = {
  seed: number;
  nodes: number;
  faults?: Fault[];
  rules?: Partial<Rules>;
  /** Built-in clients that send random operations until `workUntil`. */
  clients?: number;
  keys?: string[];
  workUntil?: number;
  /** Stop starting new operations after this many. */
  maxOps?: number;
  think?: [number, number];
  latency?: [number, number];
  fsync?: [number, number];
  loss?: number;
  duplicate?: number;
  tickMs?: number;
  electionMs?: number;
  heartbeatMs?: number;
  compactAfter?: number;
  maxBatch?: number;
  /** Share of the built-in clients' operations that are reads. */
  reads?: number;
  /** Off: only report what a client can see, and let the inside of the cluster go wrong unnoticed. */
  watchInside?: boolean;
  clientTimeout?: number;
  /** Keep messages and events for drawing. Off in bulk testing, where nobody is watching. */
  record?: boolean;
};

export type Flight = {
  id: number; from: NodeId | string; to: NodeId | string; sentAt: number; arriveAt: number;
  label: Message<Command>["type"] | "request" | "response"; ok: boolean; entries: number; lost: boolean;
};

export type WorldEvent = { at: number; text: string; tone: "info" | "good" | "bad"; node?: NodeId };

type Client = { name: string; rng: Rng; seq: number; target: NodeId; current: { op: Observed; attempt: number } | null; auto: boolean };

type Disk = { saved: Durable<Command>; waiting: DiskWrite<Command>[]; freeAt: number };

export class SimNode {
  readonly id: NodeId;
  replica: Replica | null = null;
  paused = false;
  disk: Disk = { saved: { term: 0, vote: null, snapshot: null, entries: [] }, waiting: [], freeAt: 0 };
  inbox: (() => void)[] = [];
  /** Waiting for the disk. Anything that arrives meanwhile queues up. */
  busy = false;
  /** Goes up on every start and stop, so that events meant for an earlier life are ignored. */
  life = 0;
  wasLeader = false;
  constructor(id: NodeId) { this.id = id; }
  get up(): boolean { return this.replica !== null; }
}

const DEFAULTS = {
  faults: [] as Fault[], clients: 0, keys: ["x", "y"], workUntil: 0, maxOps: Infinity,
  think: [0, 60] as [number, number], latency: [1, 20] as [number, number], fsync: [0, 4] as [number, number],
  loss: 0, duplicate: 0, tickMs: 10, electionMs: 150, heartbeatMs: 40, compactAfter: 40, maxBatch: 128, reads: 0.4, watchInside: true, clientTimeout: 200, record: false,
};

/**
 * A whole cluster, its network, its disks, its clients and its clock, in one object. Nothing here
 * reads the real time or real randomness, so a seed and a list of faults always replay the same way:
 * any failure can be looked at again, as slowly as you like.
 */
export class World {
  now = 0;
  readonly nodes: SimNode[];
  readonly cfg: typeof DEFAULTS & WorldConfig & { rules: Rules };
  readonly history: Observed[] = [];
  readonly events: WorldEvent[] = [];
  readonly flights = new Map<number, Flight>();
  violation: Violation | null = null;
  readonly stats = { messages: 0, lost: 0, elections: 0, crashes: 0, commits: 0, steps: 0 };

  private readonly queue = new EventQueue();
  private readonly cuts = new Set<string>();
  private readonly clients = new Map<string, Client>();
  private readonly requests = new Map<number, { client: Client; op: Observed; attempt: number; node: NodeId }>();
  private readonly links = new Map<string, Rng>();
  private readonly checks: Invariants;
  private ids = 0;
  private loss: number;
  private started = 0;
  private traps: { on: Moment; down: number }[] = [];

  constructor(config: WorldConfig) {
    this.cfg = { ...DEFAULTS, ...config, rules: { ...ALL_RULES, ...config.rules } };
    this.loss = this.cfg.loss;
    this.checks = new Invariants((kind, text, nodes) => { if (this.cfg.watchInside) this.fail(kind, text, nodes); });
    this.nodes = Array.from({ length: this.cfg.nodes }, (_, i) => new SimNode(i + 1));
    for (const n of this.nodes) this.start(n);
    for (const f of this.cfg.faults) this.queue.add(f.at, () => this.apply(f));
    for (let i = 0; i < this.cfg.clients; i++) {
      const c = this.client(`client ${String.fromCharCode(65 + i)}`, true);
      this.queue.add(c.rng.int(...this.cfg.think), () => this.nextOp(c));
    }
  }

  node(id: NodeId): SimNode { return this.nodes[id - 1]!; }

  /** Whoever leads in the highest term. A deposed leader may still think that it leads too. */
  get leader(): SimNode | null {
    let best: SimNode | null = null;
    for (const n of this.nodes) {
      if (n.replica?.raft.role === "leader" && (!best || n.replica.raft.term > best.replica!.raft.term)) best = n;
    }
    return best;
  }

  isCut(from: NodeId, to: NodeId): boolean { return this.cuts.has(`${from}>${to}`); }
  get lossRate(): number { return this.loss; }

  /** Runs the next event. Returns false when there is nothing left or something has gone wrong. */
  step(): boolean {
    if (this.violation) return false;
    const event = this.queue.pop();
    if (!event) return false;
    this.now = event.at;
    this.stats.steps++;
    try {
      event.run();
    } catch (e) {
      if (!(e instanceof SafetyError)) throw e;
      this.fail("unsafe-request", `${e.message[0]!.toUpperCase()}${e.message.slice(1)}.`, []);
    }
    return this.violation === null;
  }

  runUntil(time: number): void {
    while (this.queue.nextAt <= time && this.step());
    if (!this.violation) this.now = Math.max(this.now, time);
  }

  // ---- Faults ---------------------------------------------------------------------------------

  apply(f: Fault): void {
    switch (f.kind) {
      case "crash": case "restart": case "pause": case "resume": {
        const n = f.node === "leader" ? this.leader : this.node(f.node);
        if (n) this[f.kind](n);
        return;
      }
      case "cut": case "join": {
        const change = (a: NodeId, b: NodeId) => f.kind === "cut" ? this.cuts.add(`${a}>${b}`) : this.cuts.delete(`${a}>${b}`);
        change(f.a, f.b);
        if (!f.oneWay) change(f.b, f.a);
        const arrow = f.oneWay ? "to" : "and";
        return this.log(f.kind === "cut" ? `Link from server ${f.a} ${arrow} server ${f.b} cut` : `Link between servers ${f.a} and ${f.b} restored`,
          f.kind === "cut" ? "bad" : "good");
      }
      case "split": {
        const side = new Set(f.side.map((t) => (t === "leader" ? this.leader?.id : t)));
        for (const a of this.nodes) for (const b of this.nodes) {
          if (a.id !== b.id && side.has(a.id) !== side.has(b.id)) this.cuts.add(`${a.id}>${b.id}`);
        }
        const names = (inside: boolean) => this.nodes.filter((n) => side.has(n.id) === inside).map((n) => n.id).join(", ");
        return this.log(`Network split: ${names(true)} on one side, ${names(false)} on the other`, "bad");
      }
      case "heal":
        this.cuts.clear();
        return this.log("Network repaired", "good");
      case "loss":
        this.loss = f.rate;
        return this.log(f.rate ? `Network now drops ${Math.round(f.rate * 100)}% of messages` : "Network stopped dropping messages", f.rate ? "bad" : "good");
      case "trap":
        this.traps.push({ on: f.on, down: f.down });
        return;
      case "write":
        return this.submit(f.client, f.op);
    }
  }

  /** Springs a trap set for this moment, if there is one. Returns whether the server has just died. */
  private reached(n: SimNode, moment: Moment): boolean {
    const i = this.traps.findIndex((t) => t.on === moment);
    if (i < 0) return false;
    const { down } = this.traps.splice(i, 1)[0]!;
    const when = { vote: "right after voting", ack: "right after confirming a write", elected: "the moment it was elected", commit: "right after committing" };
    this.crash(n, when[moment]);
    this.queue.add(this.now + down, () => this.restart(n));
    return true;
  }

  private start(n: SimNode): void {
    n.life++;
    n.paused = n.busy = n.wasLeader = false;
    n.inbox = [];
    const { cfg } = this;
    const rng = new Rng(cfg.seed, `node ${n.id} life ${n.life}`);
    n.replica = new Replica({
      id: n.id, members: this.nodes.map((x) => x.id), rules: cfg.rules, compactAfter: cfg.compactAfter, maxBatch: cfg.maxBatch, random: rng.next,
      electionTicks: Math.round(cfg.electionMs / cfg.tickMs), heartbeatTicks: Math.round(cfg.heartbeatMs / cfg.tickMs),
      onApply: (entry) => {
        this.stats.commits = Math.max(this.stats.commits, entry.index);
        this.checks.onApply(n.id, n.replica!.raft.term, entry);
      },
    }, n.disk.saved);
    const life = n.life;
    // Clocks do not agree: each server's ticks are up to 10% fast or slow, and start at a different moment.
    const period = cfg.tickMs * (0.9 + rng.next() * 0.2);
    const tick = () => {
      if (n.life !== life) return;
      if (!n.paused) this.deliver(n, () => n.replica!.tick());
      this.queue.add(this.now + period, tick);
    };
    this.queue.add(this.now + rng.next() * period, tick);
  }

  private crash(n: SimNode, when = ""): void {
    if (!n.up) return;
    this.stats.crashes++;
    n.life++;
    n.replica = null;
    n.busy = n.paused = false;
    n.inbox = [];
    // A write the server had not been told was safe may still have made it to the disk. Either can happen.
    const rng = new Rng(this.cfg.seed, `power ${n.id} ${n.life}`);
    for (const w of n.disk.waiting) {
      if (rng.chance(0.5)) break;
      n.disk.saved = applyWrite(n.disk.saved, w);
    }
    n.disk.waiting = [];
    n.disk.freeAt = 0;
    this.log(`Server ${n.id} lost power${when && ` ${when}`}`, "bad", n.id);
  }

  private restart(n: SimNode): void {
    if (n.up) return;
    this.start(n);
    this.log(`Server ${n.id} restarted and read its log back from disk`, "good", n.id);
  }

  private pause(n: SimNode): void {
    if (!n.up || n.paused) return;
    n.paused = true;
    this.log(`Server ${n.id} froze`, "bad", n.id);
  }

  private resume(n: SimNode): void {
    if (!n.paused) return;
    n.paused = false;
    this.log(`Server ${n.id} woke up, unaware that time has passed`, "good", n.id);
    this.drain(n);
  }

  /** Repairs everything, for checking that the cluster then recovers. */
  repair(): void {
    this.cuts.clear();
    this.loss = 0;
    this.traps = [];
    for (const n of this.nodes) { this.resume(n); this.restart(n); }
  }

  // ---- Servers --------------------------------------------------------------------------------

  private deliver(n: SimNode, work: () => void): void {
    if (!n.up) return;
    if (n.busy || n.paused) { n.inbox.push(work); return; }
    work();
    this.drain(n);
  }

  /** Lets a server work until it has nothing to do or has to wait for its disk. */
  private drain(n: SimNode): void {
    while (n.up && !n.busy && !n.paused && !this.violation) {
      const out = n.replica!.take();
      if (!out) {
        const next = n.inbox.shift();
        if (!next) return;
        next();
        continue;
      }
      const elected = this.noticeRole(n);
      if (!out.disk) { this.release(n, out); continue; }

      const { log } = out.disk;
      if (log) this.checks.onWrite(n.id, n.replica!.raft.log.termAt(log.from - 1), log.entries);
      const life = n.life;
      const disk = n.disk;
      disk.waiting.push(out.disk);
      disk.freeAt = Math.max(this.now, disk.freeAt) + this.rngFor(`disk ${n.id}`).int(...this.cfg.fsync);
      const sync = this.cfg.rules.syncBeforeReply;
      n.busy = sync;
      this.queue.add(disk.freeAt, () => {
        if (n.life !== life) return;
        disk.saved = applyWrite(disk.saved, disk.waiting.shift()!);
        if (elected && this.reached(n, "elected")) return;
        if (!sync) return;
        n.busy = false;
        this.release(n, out);
        this.drain(n);
      });
      if (!sync) this.release(n, out);
    }
  }

  private release(n: SimNode, out: Output<Command>): void {
    for (const { to, msg } of out.messages) this.send(n.id, to, msg);
    for (const { id, response } of n.replica!.finish(out)) this.respond(n, id, response);
    if (!this.traps.length) return;
    const said = (test: (m: Message<Command>) => boolean) => out.messages.some(({ msg }) => test(msg));
    if (said((m) => m.type === "voteReply" && !m.pre && m.granted) && this.reached(n, "vote")) return;
    if (out.disk?.log && said((m) => m.type === "appendReply" && m.ok) && this.reached(n, "ack")) return;
    if (out.committed.length && n.replica!.raft.role === "leader") this.reached(n, "commit");
  }

  /** Returns whether this server has just become leader. */
  private noticeRole(n: SimNode): boolean {
    const { raft } = n.replica!;
    const leads = raft.role === "leader";
    if (leads && !n.wasLeader) {
      this.stats.elections++;
      this.log(`Server ${n.id} was elected leader for term ${raft.term}`, "good", n.id);
      this.checks.onLeader(raft);
    } else if (!leads && n.wasLeader) this.log(`Server ${n.id} stepped down`, "info", n.id);
    const elected = leads && !n.wasLeader;
    n.wasLeader = leads;
    return elected;
  }

  // ---- Network --------------------------------------------------------------------------------

  private rngFor(name: string): Rng {
    let r = this.links.get(name);
    if (!r) this.links.set(name, r = new Rng(this.cfg.seed, name));
    return r;
  }

  private send(from: NodeId, to: NodeId, msg: Message<Command>): void {
    const rng = this.rngFor(`${from}>${to}`);
    // Draw the same numbers whatever happens, so that removing one fault does not change all later luck.
    const [latency, unlucky, again, later] = [rng.int(...this.cfg.latency), rng.next(), rng.next(), rng.int(...this.cfg.latency)];
    const lost = this.isCut(from, to) || unlucky < this.loss;
    this.stats.messages++;
    if (lost) this.stats.lost++;
    this.fly(from, to, latency, lost, msg.type, "granted" in msg ? msg.granted : "ok" in msg ? msg.ok : true,
      msg.type === "append" ? msg.entries.length : 0);
    if (lost) return;
    const arrive = () => this.deliver(this.node(to), () => this.node(to).replica!.receive(from, msg));
    this.queue.add(this.now + latency, arrive);
    if (again < this.cfg.duplicate) this.queue.add(this.now + latency + later * 3, arrive);
  }

  private fly(from: NodeId | string, to: NodeId | string, latency: number, lost: boolean, label: Flight["label"], ok = true, entries = 0): void {
    if (!this.cfg.record) return;
    const id = this.ids++;
    this.flights.set(id, { id, from, to, sentAt: this.now, arriveAt: this.now + latency, label, ok, entries, lost });
    this.queue.add(this.now + latency, () => this.flights.delete(id));
  }

  // ---- Clients --------------------------------------------------------------------------------

  private client(name: string, auto: boolean): Client {
    let c = this.clients.get(name);
    if (!c) {
      const rng = new Rng(this.cfg.seed, name);
      this.clients.set(name, c = { name, rng, seq: 0, target: rng.int(1, this.cfg.nodes), current: null, auto });
    }
    return c;
  }

  /** Sends an operation by hand. A client does one thing at a time, so a busy one gives up on what it was doing. */
  submit(name: string, op: Op): void {
    const c = this.client(name, false);
    c.current = null;
    this.begin(c, op);
  }

  private nextOp(c: Client): void {
    if (this.now >= this.cfg.workUntil || this.started >= this.cfg.maxOps) return;
    const key = c.rng.pick(this.cfg.keys);
    const roll = c.rng.next();
    const read = c.rng.chance(this.cfg.reads);
    const unique = ++this.started;
    // Every put stores a new number, so a read shows exactly which write it saw.
    const op: Op = read ? { kind: "get", key }
      : roll < 0.4 ? { kind: "put", key, value: unique * 1000 }
      : roll < 0.75 ? { kind: "add", key, by: 1 }
      : roll < 0.92 ? { kind: "cas", key, from: this.guess(key), to: unique * 1000 + 500 }
      : { kind: "del", key };
    this.begin(c, op);
  }

  private guess(key: string) {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const o = this.history[i]!;
      if (o.op.key === key && o.result) return o.result.value;
    }
    return null;
  }

  private begin(c: Client, op: Op): void {
    c.seq++;
    const observed: Observed = { id: this.history.length, client: c.name, op, start: this.now, end: Infinity, result: null };
    this.history.push(observed);
    c.current = { op: observed, attempt: 0 };
    this.attempt(c);
  }

  private attempt(c: Client): void {
    const { current } = c;
    if (!current) return;
    const attempt = ++current.attempt;
    const id = this.ids++;
    const node = c.target;
    this.requests.set(id, { client: c, op: current.op, attempt, node });
    const latency = c.rng.int(...this.cfg.latency);
    const request: Request = { client: c.name, seq: c.seq, op: current.op.op };
    this.fly(c.name, node, latency, false, "request");
    this.queue.add(this.now + latency, () => this.deliver(this.node(node), () => this.node(node).replica!.request(id, request)));
    this.queue.add(this.now + this.cfg.clientTimeout, () => {
      // The request stays valid: if the server was only slow, its answer is still an answer.
      if (c.current === current && current.attempt === attempt) this.tryAnother(c, null);
    });
  }

  private tryAnother(c: Client, hint: NodeId | null): void {
    c.target = hint ?? (c.target % this.cfg.nodes) + 1;
    this.attempt(c);
  }

  private respond(n: SimNode, id: number, response: Response): void {
    const r = this.requests.get(id);
    if (!r) return;
    this.requests.delete(id);
    const { client: c, op, attempt } = r;
    const latency = this.rngFor(`replies to ${c.name}`).int(...this.cfg.latency);
    // Replies go missing too. The client then cannot tell whether its command ran.
    const lost = this.rngFor(`lost replies to ${c.name}`).next() < this.loss;
    this.fly(n.id, c.name, latency, lost, "response", response.status === "ok");
    if (lost) return;
    this.queue.add(this.now + latency, () => {
      if (c.current?.op !== op) return;
      if (response.status === "retry") {
        if (c.current.attempt !== attempt) return;
        // With no leader to go to, wait a little instead of asking round in circles.
        if (response.leader !== null) return this.tryAnother(c, response.leader);
        return void this.queue.add(this.now + this.cfg.heartbeatMs, () => {
          if (c.current?.op === op && c.current.attempt === attempt) this.tryAnother(c, null);
        });
      }
      op.result = response.result;
      op.end = this.now;
      c.current = null;
      if (c.auto) this.queue.add(this.now + c.rng.int(...this.cfg.think), () => this.nextOp(c));
    });
  }

  // ---- Verdicts -------------------------------------------------------------------------------

  /** Checks everything clients have seen so far. */
  checkHistory(): Verdict {
    const verdict = checkLinearizable(this.history);
    if (!verdict.ok) this.fail("not-linearizable", explain(verdict), []);
    return verdict;
  }

  /** After repair() and some time: is every request answered, and does every server hold the same data? */
  checkRecovered(): void {
    const waiting = [...this.clients.values()].filter((c) => c.current).length;
    if (waiting) return this.fail("stuck", `${waiting} request${waiting > 1 ? "s" : ""} still had no answer long after everything was repaired.`, []);
    const [first, ...rest] = this.nodes.map((n) => JSON.stringify([n.replica!.applied, n.replica!.machine.snapshot()]));
    const odd = rest.findIndex((s) => s !== first);
    if (odd >= 0) this.fail("different-data", `Servers 1 and ${odd + 2} hold different data after everything was repaired.`, [1, odd + 2]);
  }

  fail(kind: Violation["kind"], text: string, nodes: NodeId[]): void {
    if (this.violation) return;
    this.violation = { kind, text, at: this.now, nodes };
    this.log(text, "bad", nodes[0]);
  }

  private log(text: string, tone: WorldEvent["tone"], node?: NodeId): void {
    if (!this.cfg.record) return;
    this.events.push({ at: this.now, text, tone, node });
  }
}

const show = (v: string | number | null) => (v === null ? "nothing" : JSON.stringify(v));

export function describe(op: Op): string {
  switch (op.kind) {
    case "get": return `read ${op.key}`;
    case "put": return `set ${op.key} to ${show(op.value)}`;
    case "del": return `delete ${op.key}`;
    case "add": return `add ${op.by} to ${op.key}`;
    case "cas": return `change ${op.key} from ${show(op.from)} to ${show(op.to)}`;
  }
}

/** Says in one or two sentences why no single machine could have given these answers. */
export function explain(v: Extract<Verdict, { ok: false }>): string {
  const { culprit: { client, op, result }, state, key } = v;
  const who = `${client[0]!.toUpperCase()}${client.slice(1)}`;
  if (op.kind === "get") return `${who} read ${key} and got ${show(result!.value)}, but it should have been ${show(state)}.`;
  const { result: expected } = step(state, op);
  if (expected.ok !== result!.ok) {
    return `${who} asked to ${describe(op)} and was told it ${result!.ok ? "worked" : "failed"}, but ${key} held ${show(state)} at the time.`;
  }
  return `${who} asked to ${describe(op)} and got ${show(result!.value)} back, but ${key} should then have been ${show(expected.value)}.`;
}
