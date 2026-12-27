import { Machine, type Command, type Op, type Result, type WriteOp } from "./kv/machine.ts";
import { Raft, type Output, type RaftOptions } from "./raft/raft.ts";
import type { Durable, Entry, Message, NodeId } from "./raft/types.ts";

export type Request = { client: string; seq: number; op: Op };

export type Response =
  | { status: "ok"; result: Result }
  /** Try the server named here, or any other if it is null. The command may or may not have run. */
  | { status: "retry"; leader: NodeId | null };

export type Reply = { id: number; response: Response };

export type ReplicaOptions = RaftOptions & {
  /** Take a snapshot once this many applied entries have built up in the log. */
  compactAfter: number;
  onApply?: (entry: Entry<Command>) => void;
};

/**
 * One database server: Raft, the data, and the clients waiting for an answer. The simulator, the web
 * page and the real process all drive this class the same way:
 *
 *   work = take()         what has to happen
 *   save work.disk        and wait until it is on the disk
 *   send work.messages
 *   finish(work)          apply committed commands and collect the replies
 */
export class Replica {
  readonly raft: Raft<Command>;
  readonly machine: Machine;
  applied: number;
  private readonly opts: ReplicaOptions;
  private writes = new Map<number, { id: number; term: number }>();
  private waiting = new Map<number, string>();
  private readable: { id: number; index: number }[] = [];
  private replies: Reply[] = [];

  constructor(opts: ReplicaOptions, saved?: Durable<Command>) {
    this.opts = opts;
    this.raft = new Raft(opts, saved);
    this.machine = new Machine(opts.rules?.dedupeRetries ?? true);
    if (saved?.snapshot) this.machine.restore(saved.snapshot.state);
    this.applied = this.raft.commit;
  }

  tick(): void { this.raft.tick(); }
  receive(from: NodeId, msg: Message<Command>): void { this.raft.receive(from, msg); }

  /** `id` is the caller's own, and comes back with the reply. */
  request(id: number, { client, seq, op }: Request): void {
    if (op.kind === "get") {
      if (this.raft.read(id)) this.waiting.set(id, op.key);
      else this.retry(id);
      return;
    }
    const slot = this.raft.propose({ client, seq, op: op as WriteOp });
    if (slot) this.writes.set(slot.index, { id, term: slot.term });
    else this.retry(id);
  }

  take(): Output<Command> | null {
    const out = this.raft.take();
    if (out || !this.replies.length) return out;
    return { disk: null, messages: [], install: null, committed: [], reads: [], failedReads: [] };
  }

  finish(work: Output<Command>): Reply[] {
    if (work.install) {
      this.machine.restore(work.install.state);
      this.applied = work.install.index;
    }
    for (const entry of work.committed) {
      const result = entry.data && this.machine.apply(entry.data);
      this.applied = entry.index;
      this.opts.onApply?.(entry);
      const write = this.writes.get(entry.index);
      if (!write) continue;
      this.writes.delete(entry.index);
      // A different term means another leader's entry took this slot, so ours is gone.
      if (write.term === entry.term) this.replies.push({ id: write.id, response: { status: "ok", result: result! } });
      else this.retry(write.id);
    }
    for (const id of work.failedReads) {
      this.waiting.delete(id);
      this.retry(id);
    }
    this.readable.push(...work.reads);
    this.readable = this.readable.filter(({ id, index }) => {
      if (index > this.applied) return true;
      const value = this.machine.get(this.waiting.get(id)!);
      this.waiting.delete(id);
      this.replies.push({ id, response: { status: "ok", result: { ok: true, value } } });
      return false;
    });
    if (this.raft.role !== "leader" && this.writes.size) {
      for (const { id } of this.writes.values()) this.retry(id);
      this.writes.clear();
    }
    if (this.applied - this.raft.log.base.index >= this.opts.compactAfter) {
      this.raft.compact(this.applied, this.machine.snapshot());
    }
    return this.replies.splice(0);
  }

  private retry(id: number): void {
    const leader = this.raft.leader === this.raft.id ? null : this.raft.leader;
    this.replies.push({ id, response: { status: "retry", leader } });
  }
}
