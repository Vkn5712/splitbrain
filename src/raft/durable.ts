import type { DiskWrite, Durable } from "./types.ts";

/** What the disk holds after one more write. */
export function applyWrite<C>(d: Durable<C>, w: DiskWrite<C>): Durable<C> {
  let { term, vote, snapshot, entries } = d;
  if (w.hard) ({ term, vote } = w.hard);
  if (w.snapshot) {
    snapshot = w.snapshot;
    entries = entries.filter((e) => e.index > w.snapshot!.index);
  }
  if (w.log) {
    const { from } = w.log;
    const keep = entries.length ? from - entries[0]!.index : 0;
    entries = [...entries.slice(0, Math.max(0, keep)), ...w.log.entries];
  }
  return { term, vote, snapshot, entries };
}
