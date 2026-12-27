import { describe, type Command } from "../kv/machine.ts";
import type { World } from "../sim/world.ts";
import { h, set, termClass, text } from "./dom.ts";

/** Each server's log as a row of cells, lined up by position, so that a missing or different entry stands out. */
export class Logs {
  readonly el = h("div", { class: "logs", role: "img", "aria-label": "The log on each server. The same facts are in the list of events." });
  private signature = "";

  draw(world: World, width: number): void {
    const cell = 26;
    const count = Math.max(6, Math.floor((width - 92) / cell));
    const longest = Math.max(1, ...world.nodes.map((n) => (n.replica ? n.replica.raft.log.lastIndex : lastSaved(n.disk.saved))));
    const first = Math.max(1, longest - count + 1);
    const signature = [first, count, ...world.nodes.map((n) => {
      const log = n.replica?.raft.log;
      return log ? `${log.base.index}.${log.lastIndex}.${log.lastTerm}.${n.replica!.raft.commit}` : `off${lastSaved(n.disk.saved)}`;
    })].join();
    if (signature === this.signature) return;
    this.signature = signature;

    while (this.el.children.length > world.nodes.length) this.el.lastChild!.remove();
    world.nodes.forEach((n, i) => {
      let row = this.el.children[i];
      if (!row) this.el.append(row = h("div", { class: "row" }, h("span", { class: "who" })));
      text(row.firstElementChild!, `Server ${n.id}`);
      const raft = n.replica?.raft;
      const base = raft ? raft.log.base.index : n.disk.saved.snapshot?.index ?? 0;
      const entries = raft ? raft.log.entries : n.disk.saved.entries;
      const commit = raft?.commit ?? 0;
      set(row, "class", raft ? "row" : "row off");
      while (row.children.length > count + 1) row.lastChild!.remove();
      for (let c = 0; c < count; c++) {
        const index = first + c;
        let el = row.children[c + 1];
        if (!el) row.append(el = h("span"));
        const e = entries[index - base - 1];
        if (index <= base) { set(el, "class", "cell folded"); set(el, "title", `Entry ${index}, now part of a snapshot`); text(el, ""); continue; }
        if (!e) { set(el, "class", "cell none"); el.removeAttribute("title"); text(el, ""); continue; }
        set(el, "class", `cell ${termClass(e.term)}${index <= commit ? " safe" : ""}`);
        set(el, "title", `Entry ${index}, term ${e.term}: ${e.data ? describe((e.data as Command).op) : "the start of a leader's term"}${index <= commit ? " (committed)" : ""}`);
        text(el, String(index));
      }
    });
  }
}

const lastSaved = (d: { snapshot: { index: number } | null; entries: unknown[] }) => (d.snapshot?.index ?? 0) + d.entries.length;
