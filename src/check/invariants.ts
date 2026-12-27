import { describe, type Command } from "../kv/machine.ts";
import type { Raft } from "../raft/raft.ts";
import type { Entry, NodeId } from "../raft/types.ts";

export type Violation = {
  kind: "two-leaders" | "lost-commit" | "diverged" | "log-mismatch" | "unsafe-request" | "not-linearizable" | "stuck" | "different-data";
  text: string;
  at: number;
  nodes: NodeId[];
};

const same = (a: Entry<Command>, b: Entry<Command>) =>
  a.term === b.term && a.data?.client === b.data?.client && a.data?.seq === b.data?.seq;

/**
 * The safety properties of figure 3 in the Raft paper, watched from outside with a view of every
 * server at once. They catch a fault when it happens, often long before a client could notice.
 */
export class Invariants {
  private leaders = new Map<number, NodeId>();
  private applied = new Map<number, { entry: Entry<Command>; knownIn: number }>();
  private written = new Map<string, { entry: Entry<Command>; prevTerm: number }>();
  private readonly fail: (kind: Violation["kind"], text: string, nodes: NodeId[]) => void;

  constructor(fail: (kind: Violation["kind"], text: string, nodes: NodeId[]) => void) { this.fail = fail; }

  onLeader(raft: Raft<Command>): void {
    const other = this.leaders.get(raft.term);
    if (other !== undefined && other !== raft.id) {
      this.fail("two-leaders", `Servers ${other} and ${raft.id} were both elected leader in term ${raft.term}.`, [other, raft.id]);
    }
    this.leaders.set(raft.term, raft.id);
    // Leader completeness: whatever has been committed must be in the log of every leader of a later term.
    // Only a later one: a server that froze while winning an election can wake up as leader of an old term.
    for (const [index, { entry, knownIn }] of this.applied) {
      if (index <= raft.log.base.index || raft.term <= knownIn) continue;
      if (raft.log.termAt(index) !== entry.term) {
        const what = entry.data ? `entry ${index} (${describe(entry.data.op)})` : `entry ${index}`;
        this.fail("lost-commit", `Server ${raft.id} became leader without ${what}, which was already committed.`, [raft.id]);
        return;
      }
    }
  }

  onApply(id: NodeId, term: number, entry: Entry<Command>): void {
    const first = this.applied.get(entry.index)?.entry;
    if (!first) this.applied.set(entry.index, { entry, knownIn: term });
    else if (!same(first, entry)) {
      this.fail("diverged", `Server ${id} applied a different command at position ${entry.index} than another server did.`, [id]);
    }
  }

  /**
   * Log matching: if two logs hold an entry with the same index and term, they agree on everything
   * before it. Checking each entry's own content and the term before it is enough, by induction.
   */
  onWrite(id: NodeId, prevTerm: number | undefined, entries: readonly Entry<Command>[]): void {
    for (const entry of entries) {
      const key = `${entry.index}/${entry.term}`;
      const known = this.written.get(key);
      if (!known) {
        if (prevTerm !== undefined) this.written.set(key, { entry, prevTerm });
      } else if (!same(known.entry, entry) || (prevTerm !== undefined && known.prevTerm !== prevTerm)) {
        this.fail("log-mismatch", `Server ${id} wrote an entry ${entry.index} of term ${entry.term} that differs from another server's.`, [id]);
      }
      prevTerm = entry.term;
    }
  }
}
