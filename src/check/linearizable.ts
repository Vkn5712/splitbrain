import { step, type Op, type Result, type Value } from "../kv/machine.ts";

/** One client operation as the client saw it. `result: null` means no answer ever came, so it may or may not have run. */
export type Observed = { id: number; client: string; op: Op; start: number; end: number; result: Result | null };

export type Verdict =
  | { ok: true }
  | {
      ok: false; key: string;
      /** The longest run of operations that does make sense in some order. */
      explained: Observed[];
      /** The operation that no order can account for. */
      culprit: Observed;
      /** What the key could have held at that point, in the best attempt. */
      state: Value | null;
    };

type Mark = { op: Observed; isReturn: boolean; at: number; pair: Mark | null; prev: Mark | null; next: Mark | null };

/**
 * Is there one order of these operations, consistent with real time, in which a single ordinary map
 * would have given the same answers? That is linearizability: the cluster is indistinguishable from
 * one machine that never fails.
 *
 * The search is Wing and Gong's, with Lowe's memory of (operations done, state) pairs that have
 * already led nowhere. Keys are independent, so each is checked by itself.
 */
export function checkLinearizable(history: readonly Observed[]): Verdict {
  const byKey = new Map<string, Observed[]>();
  for (const o of history) {
    if (o.result === null && o.op.kind === "get") continue;     // an unanswered read tells us nothing
    const list = byKey.get(o.op.key);
    if (list) list.push(o);
    else byKey.set(o.op.key, [o]);
  }
  for (const [key, ops] of byKey) {
    const verdict = checkKey(key, ops);
    if (!verdict.ok) return verdict;
  }
  return { ok: true };
}

function checkKey(key: string, ops: Observed[]): Verdict {
  const marks: Mark[] = [];
  for (const op of ops) {
    const call: Mark = { op, isReturn: false, at: op.start, pair: null, prev: null, next: null };
    // With no answer, the operation may take effect at any later time, or, placed last, not matter at all.
    const ret: Mark = { op, isReturn: true, at: op.result ? op.end : Infinity, pair: null, prev: null, next: null };
    call.pair = ret;
    marks.push(call, ret);
  }
  // At the same instant a call counts as before a return: overlapping, so either order is allowed.
  marks.sort((a, b) => a.at - b.at || Number(a.isReturn) - Number(b.isReturn));
  const head: Mark = { op: ops[0]!, isReturn: false, at: -1, pair: null, prev: null, next: null };
  let tail = head;
  for (const m of marks) { tail.next = m; m.prev = tail; tail = m; }

  const bit = new Map(ops.map((o, i) => [o, i]));
  const done = new Uint32Array(Math.ceil(ops.length / 32));
  const seen = new Set<string>();
  const stack: { call: Mark; before: Value | null }[] = [];
  let state: Value | null = null;
  let remaining = ops.filter((o) => o.result).length;
  let best: { explained: Observed[]; culprit: Observed; state: Value | null } | null = null;

  let m = head.next;
  while (remaining > 0) {
    if (m && !m.isReturn) {
      const { op } = m;
      const { next, result } = step(state, op.op);
      if (!op.result || (result.ok === op.result.ok && result.value === op.result.value)) {
        const i = bit.get(op)!;
        done[i >> 5]! |= 1 << (i & 31);
        const memo = `${typeof next}${next}|${done.join()}`;
        if (!seen.has(memo)) {
          seen.add(memo);
          stack.push({ call: m, before: state });
          state = next;
          if (op.result) remaining--;
          unlink(m);
          m = head.next;
          continue;
        }
        done[i >> 5]! &= ~(1 << (i & 31));
      }
      m = m.next;
      continue;
    }
    // Reached the return of an operation that has not been placed: this attempt is stuck.
    if (m && (!best || stack.length > best.explained.length)) {
      best = { explained: stack.map((s) => s.call.op), culprit: m.op, state };
    }
    const top = stack.pop();
    if (!top) return { ok: false, key, ...best! };
    const i = bit.get(top.call.op)!;
    done[i >> 5]! &= ~(1 << (i & 31));
    state = top.before;
    if (top.call.op.result) remaining++;
    relink(top.call);
    m = top.call.next;
  }
  return { ok: true };
}

function unlink(call: Mark): void {
  for (const m of [call, call.pair!]) {
    m.prev!.next = m.next;
    if (m.next) m.next.prev = m.prev;
  }
}

function relink(call: Mark): void {
  for (const m of [call.pair!, call]) {
    m.prev!.next = m;
    if (m.next) m.next.prev = m;
  }
}
