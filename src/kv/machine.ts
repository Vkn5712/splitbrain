export type Value = string | number;

export type Op =
  | { kind: "get"; key: string }
  | { kind: "put"; key: string; value: Value }
  | { kind: "del"; key: string }
  | { kind: "add"; key: string; by: number }
  | { kind: "cas"; key: string; from: Value | null; to: Value };

export type WriteOp = Exclude<Op, { kind: "get" }>;

/** `value` is what the key holds afterwards. `ok: false` means the operation ran and refused to change anything. */
export type Result = { ok: boolean; value: Value | null };

/** A client numbers its commands, so a retry carries the same number as the original. A client with no name gets no such protection. */
export type Command = { client: string; seq: number; op: WriteOp };

/** What one operation does to one key. The database and the linearizability checker share this definition. */
export function step(current: Value | null, op: Op): { next: Value | null; result: Result } {
  const to = (next: Value | null, ok = true) => ({ next, result: { ok, value: next } });
  switch (op.kind) {
    case "get": return to(current);
    case "put": return to(op.value);
    case "del": return to(null, current !== null);
    case "add": return typeof current === "string" ? to(current, false) : to((current ?? 0) + op.by);
    case "cas": return current === op.from ? to(op.to) : to(current, false);
  }
}

export const show = (v: string | number | null) => (v === null ? "nothing" : JSON.stringify(v));

export function describe(op: Op): string {
  switch (op.kind) {
    case "get": return `read ${op.key}`;
    case "put": return `set ${op.key} to ${show(op.value)}`;
    case "del": return `delete ${op.key}`;
    case "add": return `add ${op.by} to ${op.key}`;
    case "cas": return `change ${op.key} from ${show(op.from)} to ${show(op.to)}`;
  }
}

type State = { data: [string, Value][]; sessions: [string, { seq: number; result: Result }][] };

/** The database itself: every server applies the same commands in the same order and so holds the same data. */
export class Machine {
  private data = new Map<string, Value>();
  private sessions = new Map<string, { seq: number; result: Result }>();
  private readonly dedupe: boolean;

  constructor(dedupe = true) { this.dedupe = dedupe; }

  get(key: string): Value | null { return this.data.get(key) ?? null; }
  entries(): [string, Value][] { return [...this.data].sort(([a], [b]) => (a < b ? -1 : 1)); }

  apply({ client, seq, op }: Command): Result {
    const last = this.sessions.get(client);
    // A client waits for each answer before its next command, so only the latest one can be repeated.
    if (this.dedupe && client && last && seq <= last.seq) return last.result;
    const { next, result } = step(this.get(op.key), op);
    if (next === null) this.data.delete(op.key);
    else this.data.set(op.key, next);
    if (client) this.sessions.set(client, { seq, result });
    return result;
  }

  snapshot(): State {
    return { data: this.entries(), sessions: [...this.sessions].sort(([a], [b]) => (a < b ? -1 : 1)) };
  }

  restore(state: unknown): void {
    const s = state as State;
    this.data = new Map(s.data);
    this.sessions = new Map(s.sessions);
  }
}
