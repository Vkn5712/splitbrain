export type NodeId = number;

/** One slot in the replicated log. `data: null` is the empty entry a new leader writes to start its term. */
export type Entry<C> = { readonly index: number; readonly term: number; readonly data: C | null };

/** Everything up to and including `index`, folded into one value so the log can be cut short. */
export type Snapshot = { readonly index: number; readonly term: number; readonly state: unknown };

export type Message<C> =
  | { type: "vote"; pre: boolean; term: number; lastIndex: number; lastTerm: number }
  | { type: "voteReply"; pre: boolean; term: number; granted: boolean }
  | { type: "append"; term: number; prevIndex: number; prevTerm: number; entries: Entry<C>[]; commit: number; round: number }
  | {
      type: "appendReply"; term: number; round: number; ok: boolean;
      /** ok: the last index known to match. Not ok: the prevIndex that was refused. */
      index: number;
      /** Not ok: where the leader should look next. */
      hintIndex: number; hintTerm: number | null;
    }
  | { type: "snapshot"; term: number; snapshot: Snapshot; round: number };

export type Envelope<C> = { to: NodeId; msg: Message<C> };

/** What a server must still know after losing power. */
export type Durable<C> = { term: number; vote: NodeId | null; snapshot: Snapshot | null; entries: Entry<C>[] };

/** One atomic write to disk. `log` means: from `from` onwards, the log is exactly `entries`. */
export type DiskWrite<C> = {
  hard: { term: number; vote: NodeId | null } | null;
  snapshot: Snapshot | null;
  log: { from: number; entries: Entry<C>[] } | null;
};

/**
 * The safety rules this project lets you switch off, one at a time, to see what each one is for.
 * Real servers always run with all of them on.
 */
export type Rules = {
  /** A write is committed once more than half of the servers have it. Off: two copies are enough. */
  majority: boolean;
  /** A server writes to disk before it answers. Off: it answers first. */
  syncBeforeReply: boolean;
  /** A server remembers its vote across a restart. Off: it can vote twice in one term. */
  rememberVote: boolean;
  /** Voters refuse a candidate whose log is behind theirs. Off: anybody can win. */
  voteForUpToDate: boolean;
  /** A leader only counts copies of entries from its own term. Off: older entries count too (Raft paper, figure 8). */
  commitOwnTerm: boolean;
  /** A follower only cuts its log where it conflicts. Off: a late message can erase newer entries. */
  truncateOnConflict: boolean;
  /** A leader checks that it still leads before it answers a read. Off: a deposed leader answers from old data. */
  confirmReads: boolean;
  /** A retried request is recognised and runs once. Off: a retry after a lost reply runs again. */
  dedupeRetries: boolean;
};

export type RuleName = keyof Rules;

export const ALL_RULES: Readonly<Rules> = Object.freeze({
  majority: true, syncBeforeReply: true, rememberVote: true, voteForUpToDate: true,
  commitOwnTerm: true, truncateOnConflict: true, confirmReads: true, dedupeRetries: true,
});

/** Thrown when a server is asked to do something that a correct cluster never asks for. */
export class SafetyError extends Error {}
