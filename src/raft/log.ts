import type { Durable, Entry } from "./types.ts";

/** The replicated log. Entries up to `base` have been folded into a snapshot and are no longer here. */
export class Log<C> {
  base: { index: number; term: number };
  entries: Entry<C>[];

  constructor(from?: Pick<Durable<C>, "snapshot" | "entries">) {
    this.base = from?.snapshot ? { index: from.snapshot.index, term: from.snapshot.term } : { index: 0, term: 0 };
    this.entries = from ? from.entries.filter((e) => e.index > this.base.index) : [];
  }

  get lastIndex(): number { return this.base.index + this.entries.length; }
  get lastTerm(): number { return this.entries.at(-1)?.term ?? this.base.term; }

  /** The term at an index, or undefined if the log does not reach it or has already dropped it. */
  termAt(index: number): number | undefined {
    if (index === this.base.index) return this.base.term;
    return this.entries[index - this.base.index - 1]?.term;
  }

  /** Entries from `index` on, at most `max` of them. */
  from(index: number, max = Infinity): Entry<C>[] {
    const start = Math.max(0, index - this.base.index - 1);
    return this.entries.slice(start, start + max);
  }

  append(entry: Entry<C>): void {
    if (entry.index !== this.lastIndex + 1) throw new Error(`gap in the log: ${entry.index} after ${this.lastIndex}`);
    this.entries.push(entry);
  }

  /** Drops `index` and everything after it. */
  truncateFrom(index: number): void {
    this.entries.length = Math.max(0, index - this.base.index - 1);
  }

  /** Forgets everything up to `index`, which a snapshot now covers. */
  compact(index: number): void {
    const term = this.termAt(index);
    if (term === undefined) throw new Error(`cannot compact to ${index}`);
    this.entries = this.from(index + 1);
    this.base = { index, term };
  }

  reset(index: number, term: number): void {
    this.entries = [];
    this.base = { index, term };
  }

  /** First index of the run of entries that share the term at `index`. */
  firstOfTerm(index: number): number {
    const term = this.termAt(index);
    let i = index;
    while (i - 1 > this.base.index && this.termAt(i - 1) === term) i--;
    return i;
  }

  /** Last index at or before `index` whose term is `term`, if there is one. */
  lastWithTerm(term: number, index: number): number | undefined {
    for (let i = Math.min(index, this.lastIndex); i >= this.base.index; i--) {
      const t = this.termAt(i)!;
      if (t === term) return i;
      if (t < term) return undefined;
    }
    return undefined;
  }
}
