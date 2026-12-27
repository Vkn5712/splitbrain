import { Log } from "./log.ts";
import {
  ALL_RULES, SafetyError,
  type DiskWrite, type Durable, type Entry, type Envelope, type Message, type NodeId, type Rules, type Snapshot,
} from "./types.ts";

export type Role = "follower" | "precandidate" | "candidate" | "leader";

export type RaftOptions = {
  id: NodeId;
  /** Every server in the cluster, this one included. */
  members: NodeId[];
  /** Ticks without a leader before standing for election. The real timeout is random, from this to twice this. */
  electionTicks: number;
  heartbeatTicks: number;
  /** From 0 up to 1. Passed in so that a simulation can repeat itself exactly. */
  random: () => number;
  rules?: Rules;
  maxBatch?: number;
};

/** Work the server owes the outside world. `disk` has to be safe before `messages` go out. */
export type Output<C> = {
  disk: DiskWrite<C> | null;
  messages: Envelope<C>[];
  /** A snapshot from the leader that replaces the state machine. Comes before `committed`. */
  install: Snapshot | null;
  committed: Entry<C>[];
  /** Reads that may be answered once the state machine has reached `index`. */
  reads: { id: number; index: number }[];
  /** Reads that this server can no longer answer, because it lost its leadership. */
  failedReads: number[];
};

type PendingRead = { id: number; index: number; round: number };

/**
 * One Raft server as a plain state machine: no clock, no network, no disk and no randomness of its
 * own. Time arrives through tick(), messages through receive(), and everything it wants done comes
 * out of take(). That is what lets the same class run in a real process, a test and a web page.
 *
 * Follows Ongaro and Ousterhout, "In Search of an Understandable Consensus Algorithm", with pre-vote,
 * leader step-down without a majority, fast log backtracking, snapshots and ReadIndex reads.
 */
export class Raft<C> {
  readonly id: NodeId;
  readonly members: readonly NodeId[];
  readonly log: Log<C>;
  term: number;
  vote: NodeId | null;
  role: Role = "follower";
  leader: NodeId | null = null;
  commit: number;
  snapshot: Snapshot | null;
  /** Ticks since a leader was last heard from, and how many are too many. */
  elapsed = 0;
  timeout = 0;

  private readonly opts: RaftOptions;
  private readonly rules: Rules;
  private readonly peers: NodeId[];

  private votes = new Set<NodeId>();
  /** Leader only: the next index to send to each peer, and the last index known to be on it. */
  private next = new Map<NodeId, number>();
  private match = new Map<NodeId, number>();
  /** Leader only: peers heard from since the last check, for stepping down without a majority. */
  private heard = new Set<NodeId>();
  private sinceHeartbeat = 0;
  private sinceCheck = 0;

  /** Every append carries a round number. A majority echoing round r proves we still led when r was sent. */
  private round = 0;
  private echoed = new Map<NodeId, number>();
  private reads: PendingRead[] = [];
  private earlyReads: number[] = [];

  private out: Envelope<C>[] = [];
  private failedReads: number[] = [];
  private install: Snapshot | null = null;
  private delivered: number;
  private hardDirty = false;
  private snapshotDirty = false;
  private logDirtyFrom = Infinity;
  private wantBroadcast = false;

  constructor(opts: RaftOptions, saved?: Durable<C>) {
    this.opts = opts;
    this.rules = opts.rules ?? ALL_RULES;
    this.id = opts.id;
    this.members = [...opts.members];
    this.peers = opts.members.filter((m) => m !== opts.id);
    this.term = saved?.term ?? 0;
    this.vote = saved?.vote ?? null;
    this.snapshot = saved?.snapshot ?? null;
    this.log = new Log<C>(saved);
    // The commit index is not saved: a snapshot is committed by definition, and the leader tells us the rest.
    this.commit = this.delivered = this.log.base.index;
    this.resetTimeout();
  }

  get majority(): number { return Math.floor(this.members.length / 2) + 1; }

  /** Leader only: how far each peer is known to have got. */
  progress(peer: NodeId): number { return this.match.get(peer) ?? 0; }

  // ---- Inputs ---------------------------------------------------------------------------------

  tick(): void {
    if (this.role !== "leader") {
      if (++this.elapsed >= this.timeout) this.campaign(true);
      return;
    }
    if (++this.sinceCheck >= this.opts.electionTicks) {
      // Cut off from the majority, a leader can commit nothing. Stepping down tells its clients so.
      const reachable = this.heard.size + 1;
      this.sinceCheck = 0;
      this.heard.clear();
      if (reachable < this.majority) return this.becomeFollower(this.term, null);
    }
    if (++this.sinceHeartbeat >= this.opts.heartbeatTicks) this.wantBroadcast = true;
  }

  /** Adds a command to the log. Returns where it will be if it commits, or null if this is not the leader. */
  propose(data: C): { index: number; term: number } | null {
    if (this.role !== "leader") return null;
    const entry = { index: this.log.lastIndex + 1, term: this.term, data };
    this.appendToLog(entry);
    this.wantBroadcast = true;
    this.advanceCommit();
    return { index: entry.index, term: entry.term };
  }

  /**
   * Asks for a linearizable read without writing to the log (ReadIndex, section 6.4 of Ongaro's thesis).
   * The answer arrives in `reads` or `failedReads`. Returns false if this is not the leader.
   */
  read(id: number): boolean {
    if (this.role !== "leader") return false;
    // Until something from this term commits, the leader does not know how far the log is committed.
    if (this.log.termAt(this.commit) !== this.term) this.earlyReads.push(id);
    else this.startRead(id);
    return true;
  }

  receive(from: NodeId, msg: Message<C>): void {
    switch (msg.type) {
      case "vote": return this.onVote(from, msg);
      case "voteReply": return this.onVoteReply(from, msg);
      case "append": return this.onAppend(from, msg);
      case "appendReply": return this.onAppendReply(from, msg);
      case "snapshot": return this.onSnapshot(from, msg);
    }
  }

  /** Folds the log up to `index` into `state`. The caller must already have applied that far. */
  compact(index: number, state: unknown): void {
    if (index <= this.log.base.index || index > this.delivered) return;
    this.log.compact(index);
    this.snapshot = { index, term: this.log.base.term, state };
    this.snapshotDirty = true;
  }

  // ---- Output ---------------------------------------------------------------------------------

  /** Collects everything that has built up. Returns null if there is nothing to do. */
  take(): Output<C> | null {
    if (this.role === "leader" && this.wantBroadcast) this.broadcast();

    const reads: Output<C>["reads"] = [];
    if (this.role === "leader") {
      this.reads = this.reads.filter((r) => {
        const proven = 1 + this.peers.filter((p) => this.echoed.get(p)! >= r.round).length >= this.majority;
        if (proven) reads.push({ id: r.id, index: r.index });
        return !proven;
      });
    }

    let disk: DiskWrite<C> | null = null;
    if (this.hardDirty || this.snapshotDirty || this.logDirtyFrom !== Infinity) {
      const from = Math.max(this.logDirtyFrom, this.log.base.index + 1);
      disk = {
        hard: this.hardDirty ? { term: this.term, vote: this.rules.rememberVote ? this.vote : null } : null,
        snapshot: this.snapshotDirty ? this.snapshot : null,
        log: this.logDirtyFrom !== Infinity ? { from, entries: this.log.from(from) } : null,
      };
      this.hardDirty = this.snapshotDirty = false;
      this.logDirtyFrom = Infinity;
    }

    const install = this.install;
    const committed = this.delivered < this.commit ? this.log.from(this.delivered + 1, this.commit - this.delivered) : [];
    const messages = this.out;
    const failedReads = this.failedReads;
    this.install = null;
    this.delivered = this.commit;
    this.out = [];
    this.failedReads = [];

    if (!disk && !install && !messages.length && !committed.length && !reads.length && !failedReads.length) return null;
    return { disk, messages, install, committed, reads, failedReads };
  }

  // ---- Elections ------------------------------------------------------------------------------

  /**
   * Pre-vote first: ask whether an election could be won before raising the term. Otherwise a server
   * coming back from a partition with a higher term would force out a leader that is working fine.
   */
  private campaign(pre: boolean): void {
    this.role = pre ? "precandidate" : "candidate";
    this.leader = null;
    if (!pre) this.setHard(this.term + 1, this.id);
    this.votes = new Set([this.id]);
    this.resetTimeout();
    if (this.votes.size >= this.majority) return pre ? this.campaign(false) : this.becomeLeader();
    this.toAll({
      type: "vote", pre, term: pre ? this.term + 1 : this.term,
      lastIndex: this.log.lastIndex, lastTerm: this.log.lastTerm,
    });
  }

  private onVote(from: NodeId, m: Extract<Message<C>, { type: "vote" }>): void {
    if (!m.pre && m.term > this.term) this.becomeFollower(m.term, null);
    const upToDate = !this.rules.voteForUpToDate || m.lastTerm > this.log.lastTerm ||
      (m.lastTerm === this.log.lastTerm && m.lastIndex >= this.log.lastIndex);

    let granted: boolean;
    if (m.pre) {
      const leaderIsFine = this.role === "leader" || (this.leader !== null && this.elapsed < this.opts.electionTicks);
      granted = m.term > this.term && upToDate && !leaderIsFine;
    } else {
      granted = m.term === this.term && upToDate && (this.vote === null || this.vote === from);
      if (granted) {
        if (this.vote !== from) this.setHard(this.term, from);
        this.elapsed = 0;
      }
    }
    this.send(from, { type: "voteReply", pre: m.pre, term: granted ? m.term : this.term, granted });
  }

  private onVoteReply(from: NodeId, m: Extract<Message<C>, { type: "voteReply" }>): void {
    if (!m.granted) {
      if (m.term > this.term) this.becomeFollower(m.term, null);
      return;
    }
    const wanted = m.pre ? this.role === "precandidate" && m.term === this.term + 1
      : this.role === "candidate" && m.term === this.term;
    if (!wanted) return;
    this.votes.add(from);
    if (this.votes.size >= this.majority) return m.pre ? this.campaign(false) : this.becomeLeader();
  }

  private becomeFollower(term: number, leader: NodeId | null): void {
    if (this.role === "leader") {
      this.failedReads.push(...this.reads.map((r) => r.id), ...this.earlyReads);
      this.reads = [];
      this.earlyReads = [];
      this.wantBroadcast = false;
    }
    if (this.role !== "follower") this.resetTimeout();
    this.role = "follower";
    this.leader = leader;
    if (term > this.term) this.setHard(term, null);
  }

  private becomeLeader(): void {
    this.role = "leader";
    this.leader = this.id;
    this.sinceHeartbeat = this.sinceCheck = 0;
    this.heard.clear();
    for (const p of this.peers) {
      this.next.set(p, this.log.lastIndex + 1);
      this.match.set(p, 0);
      this.echoed.set(p, 0);
    }
    // An empty entry from this term, so that entries left by earlier leaders can commit (see advanceCommit).
    this.appendToLog({ index: this.log.lastIndex + 1, term: this.term, data: null });
    this.wantBroadcast = true;
    this.advanceCommit();
  }

  // ---- Replication ----------------------------------------------------------------------------

  private broadcast(): void {
    this.wantBroadcast = false;
    this.sinceHeartbeat = 0;
    this.round++;
    for (const p of this.peers) this.sendAppend(p);
  }

  private sendAppend(to: NodeId): void {
    const next = this.next.get(to)!;
    if (next <= this.log.base.index) {
      // What this peer needs next has been compacted away, so it gets the whole state.
      this.send(to, { type: "snapshot", term: this.term, snapshot: this.snapshot!, round: this.round });
      this.next.set(to, this.snapshot!.index + 1);
      return;
    }
    const entries = this.log.from(next, this.opts.maxBatch ?? 128);
    this.send(to, {
      type: "append", term: this.term, prevIndex: next - 1, prevTerm: this.log.termAt(next - 1)!,
      entries, commit: this.commit, round: this.round,
    });
    // Assume it arrives, so that later entries can follow without waiting. A refusal moves this back.
    this.next.set(to, next + entries.length);
  }

  private onAppend(from: NodeId, m: Extract<Message<C>, { type: "append" }>): void {
    const reply = (ok: boolean, index: number, hintIndex = 0, hintTerm: number | null = null) =>
      this.send(from, { type: "appendReply", term: this.term, round: m.round, ok, index, hintIndex, hintTerm });

    if (m.term < this.term) return reply(false, m.prevIndex);   // the higher term tells the old leader to stop
    this.followLeader(from, m.term);

    let { prevIndex, prevTerm, entries } = m;
    const base = this.log.base;
    if (prevIndex < base.index) {
      // A late message. Whatever our snapshot covers is committed, so it matches already.
      entries = entries.filter((e) => e.index > base.index);
      prevIndex = base.index;
      prevTerm = base.term;
    }
    const have = this.log.termAt(prevIndex);
    if (have === undefined) return reply(false, m.prevIndex, this.log.lastIndex + 1);
    if (have !== prevTerm) return reply(false, m.prevIndex, this.log.firstOfTerm(prevIndex), have);

    if (!this.rules.truncateOnConflict && this.log.lastIndex > prevIndex) this.truncate(prevIndex + 1);
    for (const e of entries) {
      const mine = this.log.termAt(e.index);
      if (mine === e.term) continue;                // same index and term: the same entry
      if (mine !== undefined) this.truncate(e.index);
      this.appendToLog(e);
    }
    // Only as far as this message proves. Anything after it could still be a leftover from an old leader.
    const proven = Math.max(prevIndex + entries.length, base.index);
    this.commit = Math.max(this.commit, Math.min(m.commit, proven));
    reply(true, proven);
  }

  private onAppendReply(from: NodeId, m: Extract<Message<C>, { type: "appendReply" }>): void {
    if (m.term > this.term) return this.becomeFollower(m.term, null);
    if (this.role !== "leader" || m.term < this.term) return;
    this.heard.add(from);
    this.echoed.set(from, Math.max(this.echoed.get(from)!, m.round));

    if (m.ok) {
      if (m.index > this.match.get(from)!) {
        this.match.set(from, m.index);
        this.advanceCommit();
      }
      if (this.next.get(from)! <= m.index) this.next.set(from, m.index + 1);
      if (this.next.get(from)! <= this.log.lastIndex) this.sendAppend(from);
      return;
    }
    if (m.index <= this.match.get(from)!) return;   // an old refusal, overtaken by a later success
    // Skip a whole term per round trip instead of one entry.
    const shared = m.hintTerm === null ? undefined : this.log.lastWithTerm(m.hintTerm, m.index);
    const next = shared === undefined ? m.hintIndex : shared + 1;
    this.next.set(from, Math.max(this.match.get(from)! + 1, Math.min(next, m.index)));
    this.sendAppend(from);
  }

  private onSnapshot(from: NodeId, m: Extract<Message<C>, { type: "snapshot" }>): void {
    const reply = (ok: boolean, index: number) =>
      this.send(from, { type: "appendReply", term: this.term, round: m.round, ok, index, hintIndex: 0, hintTerm: null });
    if (m.term < this.term) return reply(false, m.snapshot.index);
    this.followLeader(from, m.term);

    const { index, term } = m.snapshot;
    if (index <= this.commit) return reply(true, this.commit);
    if (this.log.termAt(index) === term) this.log.compact(index);   // keep what follows it
    else {
      this.log.reset(index, term);
      this.logDirtyFrom = index + 1;
    }
    this.snapshot = this.install = m.snapshot;
    this.snapshotDirty = true;
    this.commit = this.delivered = index;
    reply(true, index);
  }

  private followLeader(from: NodeId, term: number): void {
    if (term === this.term && this.role === "leader") throw new SafetyError(`two leaders in term ${term}: ${this.id} and ${from}`);
    if (term > this.term || this.role !== "follower") this.becomeFollower(term, from);
    this.leader = from;
    this.elapsed = 0;
  }

  /**
   * Commits up to the highest index that a majority has. Only an entry from the leader's own term may
   * be counted this way; earlier ones commit along with it. A majority holding an old entry is not
   * proof, because a server without it can still win an election and overwrite it.
   */
  private advanceCommit(): void {
    const copies = [this.log.lastIndex, ...this.peers.map((p) => this.match.get(p)!)].sort((a, b) => b - a);
    const needed = this.rules.majority ? this.majority : Math.min(2, this.majority);
    const index = copies[needed - 1]!;
    if (index <= this.commit) return;
    if (this.rules.commitOwnTerm && this.log.termAt(index) !== this.term) return;
    this.commit = index;
    if (this.earlyReads.length && this.log.termAt(index) === this.term) {
      for (const id of this.earlyReads.splice(0)) this.startRead(id);
    }
  }

  private startRead(id: number): void {
    if (!this.rules.confirmReads) {
      this.reads.push({ id, index: this.commit, round: 0 });
      return;
    }
    this.reads.push({ id, index: this.commit, round: this.round + 1 });
    this.wantBroadcast = true;
  }

  // ---- Small helpers --------------------------------------------------------------------------

  private appendToLog(entry: Entry<C>): void {
    this.log.append(entry);
    this.logDirtyFrom = Math.min(this.logDirtyFrom, entry.index);
  }

  private truncate(from: number): void {
    if (from <= this.commit) throw new SafetyError(`server ${this.id} was told to erase entry ${from}, which is already committed`);
    this.log.truncateFrom(from);
    this.logDirtyFrom = Math.min(this.logDirtyFrom, from);
  }

  private setHard(term: number, vote: NodeId | null): void {
    this.term = term;
    this.vote = vote;
    this.hardDirty = true;
  }

  private resetTimeout(): void {
    this.elapsed = 0;
    this.timeout = this.opts.electionTicks + Math.floor(this.opts.random() * this.opts.electionTicks);
  }

  private send(to: NodeId, msg: Message<C>): void { this.out.push({ to, msg }); }
  private toAll(msg: Message<C>): void { for (const p of this.peers) this.send(p, msg); }
}
