type Item = { at: number; order: number; run: () => void };

/** A binary heap of things to do, earliest first. Ties run in the order they were added. */
export class EventQueue {
  private heap: Item[] = [];
  private count = 0;

  get nextAt(): number { return this.heap[0]?.at ?? Infinity; }

  add(at: number, run: () => void): void {
    const h = this.heap;
    let i = h.push({ at, order: this.count++, run }) - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!before(h[i]!, h[parent]!)) break;
      [h[i], h[parent]] = [h[parent]!, h[i]!];
      i = parent;
    }
  }

  pop(): Item | undefined {
    const h = this.heap;
    const top = h[0];
    const last = h.pop();
    if (!top || !last || !h.length) return top;
    h[0] = last;
    for (let i = 0; ;) {
      let least = i;
      for (const child of [2 * i + 1, 2 * i + 2]) if (child < h.length && before(h[child]!, h[least]!)) least = child;
      if (least === i) return top;
      [h[i], h[least]] = [h[least]!, h[i]!];
      i = least;
    }
  }
}

const before = (a: Item, b: Item) => a.at < b.at || (a.at === b.at && a.order < b.order);
