import assert from "node:assert/strict";
import { test } from "node:test";

import { Raft } from "../src/raft/raft.ts";
import { applyWrite } from "../src/raft/durable.ts";
import type { Durable, Message, NodeId } from "../src/raft/types.ts";

/** A cluster with a perfect, instant network, except where a test says otherwise. */
class Cluster {
  nodes = new Map<NodeId, Raft<string>>();
  disks = new Map<NodeId, Durable<string>>();
  applied = new Map<NodeId, string[]>();
  down = new Set<NodeId>();
  reads: { node: NodeId; id: number; index: number }[] = [];
  failed: number[] = [];
  readonly size: number;

  constructor(size: number) {
    this.size = size;
    for (let id = 1; id <= size; id++) {
      this.disks.set(id, { term: 0, vote: null, snapshot: null, entries: [] });
      this.boot(id);
    }
  }

  boot(id: NodeId): Raft<string> {
    const n = new Raft<string>({
      id, members: Array.from({ length: this.size }, (_, i) => i + 1), electionTicks: 10, heartbeatTicks: 2, random: () => id / 10,
    }, this.disks.get(id));
    this.nodes.set(id, n);
    this.applied.set(id, []);
    return n;
  }

  at(id: NodeId): Raft<string> { return this.nodes.get(id)!; }

  /** Delivers messages until nobody has anything left to say. */
  settle(): void {
    for (let busy = true; busy;) {
      busy = false;
      for (const [id, n] of this.nodes) {
        const out = n.take();
        if (!out) continue;
        busy = true;
        if (out.disk) this.disks.set(id, applyWrite(this.disks.get(id)!, out.disk));
        for (const e of out.committed) if (e.data) this.applied.get(id)!.push(e.data);
        this.reads.push(...out.reads.map((r) => ({ node: id, ...r })));
        this.failed.push(...out.failedReads);
        for (const { to, msg } of out.messages) if (!this.down.has(id) && !this.down.has(to)) this.at(to).receive(id, msg);
      }
    }
  }

  ticks(id: NodeId, count: number): void { for (let i = 0; i < count; i++) { this.at(id).tick(); this.settle(); } }
  elect(id: NodeId): void { this.ticks(id, 20); assert.equal(this.at(id).role, "leader"); }
  write(id: NodeId, data: string): void { assert.ok(this.at(id).propose(data)); this.settle(); }
}

test("a server that hears from no leader is elected, and everybody agrees who it is", () => {
  const c = new Cluster(3);
  c.elect(2);
  assert.deepEqual([1, 2, 3].map((id) => c.at(id).leader), [2, 2, 2]);
});

test("a write is applied everywhere, in the same order", () => {
  const c = new Cluster(3);
  c.elect(1);
  for (const w of ["a", "b", "c"]) c.write(1, w);
  c.ticks(1, 2);
  for (const id of [1, 2, 3]) assert.deepEqual(c.applied.get(id), ["a", "b", "c"]);
});

test("without a majority nothing commits, and the leader steps down", () => {
  const c = new Cluster(3);
  c.elect(1);
  c.down = new Set([2, 3]);
  c.write(1, "lonely");
  assert.deepEqual(c.applied.get(1), []);
  c.ticks(1, 20);
  assert.notEqual(c.at(1).role, "leader");
});

test("a server with an older log cannot win, however often it stands", () => {
  const c = new Cluster(3);
  c.elect(1);
  c.down = new Set([3]);
  c.write(1, "missed by 3");
  c.down = new Set([1]);
  c.ticks(2, 10);                      // long enough that 2 no longer believes in the old leader
  c.ticks(3, 60);
  assert.notEqual(c.at(3).role, "leader");
  c.elect(2);                          // so it was the log that stopped 3, not a lack of votes
});

test("a server cut off for a long time does not force an election when it returns", () => {
  const c = new Cluster(3);
  c.elect(1);
  const { term } = c.at(1);
  c.down = new Set([3]);
  c.ticks(3, 200);
  c.down.clear();
  c.ticks(3, 1);
  c.ticks(1, 4);
  assert.equal(c.at(1).role, "leader");
  assert.equal(c.at(3).term, term);
});

test("entries that never committed are replaced by the new leader's", () => {
  const c = new Cluster(3);
  c.elect(1);
  c.down = new Set([1]);
  for (const w of ["lost 1", "lost 2", "lost 3"]) c.write(1, w);
  c.ticks(2, 10);
  c.elect(3);
  c.write(3, "kept");
  c.down.clear();
  c.ticks(3, 4);
  assert.deepEqual(c.applied.get(1), ["kept"]);
  assert.equal(c.at(1).log.lastIndex, c.at(3).log.lastIndex);
});

test("a long divergence is repaired in one round trip per term, not one per entry", () => {
  const c = new Cluster(3);
  c.elect(1);
  c.down = new Set([1]);
  for (let i = 0; i < 500; i++) c.write(1, `lost ${i}`);
  c.ticks(2, 10);
  c.elect(3);
  c.write(3, "kept");
  c.down.clear();
  let refusals = 0;
  const leader = c.at(3);
  const receive = leader.receive.bind(leader);
  leader.receive = (from: NodeId, m: Message<string>) => { if (m.type === "appendReply" && !m.ok) refusals++; receive(from, m); };
  c.ticks(3, 4);
  assert.equal(c.at(1).log.lastIndex, leader.log.lastIndex);
  assert.ok(refusals <= 3, `${refusals} refusals`);
});

test("a server that is too far behind gets a snapshot, and then the rest of the log", () => {
  const c = new Cluster(3);
  c.elect(1);
  c.down = new Set([3]);
  for (let i = 0; i < 20; i++) c.write(1, `w${i}`);
  c.at(1).compact(15, "state at 15");
  c.write(1, "after");
  c.down.clear();
  c.ticks(1, 6);
  assert.equal(c.at(3).snapshot?.state, "state at 15");
  assert.equal(c.applied.get(3)!.at(-1), "after");
  assert.equal(c.disks.get(3)!.entries[0]!.index, 16);
});

test("a restarted server keeps its term, its vote and its log", () => {
  const c = new Cluster(3);
  c.elect(1);
  c.write(1, "kept");
  const before = c.at(2);
  const after = c.boot(2);
  assert.deepEqual([after.term, after.vote, after.log.lastIndex], [before.term, 1, before.log.lastIndex]);
});

test("a read waits for a majority to confirm the leader, and fails if it has been replaced", () => {
  const c = new Cluster(3);
  c.elect(1);
  c.at(1).read(7);
  c.settle();
  assert.deepEqual(c.reads.map((r) => r.id), [7]);

  c.down = new Set([1]);
  c.at(1).read(8);
  c.settle();
  assert.equal(c.reads.length, 1);
  c.ticks(1, 20);
  assert.deepEqual(c.failed, [8]);
});

test("a cluster of one works alone", () => {
  const c = new Cluster(1);
  c.elect(1);
  c.write(1, "solo");
  c.at(1).read(1);
  c.settle();
  assert.deepEqual([c.applied.get(1), c.reads.length], [["solo"], 1]);
});
