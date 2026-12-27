import type { NodeId } from "../raft/types.ts";
import type { Flight, SimNode, World } from "../sim/world.ts";
import { set, svg, termClass, text } from "./dom.ts";

type Point = { x: number; y: number };

export type StageActions = { node: (id: NodeId) => void; link: (a: NodeId, b: NodeId) => void };

const LINK_WORDS = { ok: "working", cut: "cut", half: "cut in one direction" };

/** Draws the servers, the network between them, the clients, and every message on its way. */
export class Stage {
  readonly el = svg("svg", { class: "stage", role: "group", "aria-label": "The cluster" });
  private readonly links = svg("g");
  private readonly flights = svg("g");
  private readonly servers = svg("g");
  private readonly people = svg("g");
  private readonly dots = new Map<number, SVGGElement>();
  private readonly nodeEls = new Map<NodeId, Record<"g" | "body" | "ring" | "name" | "role" | "badge", SVGElement>>();
  private readonly linkEls = new Map<string, { g: SVGElement; a: NodeId; b: NodeId }>();
  private readonly clientEls = new Map<string, SVGGElement>();
  private readonly actions: StageActions;
  private where = new Map<NodeId | string, Point>();
  private radius = 38;
  private shape = "";
  private interactive = true;

  constructor(actions: StageActions) {
    this.actions = actions;
    this.el.append(this.links, this.flights, this.servers, this.people);
  }

  /** Places everything for a given width, in real pixels so that text keeps its size on a phone. */
  layout(width: number, world: World, clients: string[], interactive: boolean): void {
    const shape = [Math.round(width), world.nodes.length, clients.join(), interactive].join("|");
    if (shape === this.shape) return;
    this.shape = shape;
    this.interactive = interactive;
    const narrow = width < 520;
    this.radius = narrow ? 30 : 38;
    const ring = Math.min(width / 2 - this.radius - 14, narrow ? 122 : 158);
    const n = world.nodes.length;
    const cx = width / 2;
    const cy = this.radius + ring + 22;
    const lowest = Math.max(...world.nodes.map((_, i) => cy - ring * Math.cos((2 * Math.PI * i) / n)));
    const height = lowest + this.radius + (clients.length ? 96 : 24);
    this.where = new Map();
    world.nodes.forEach((node, i) => {
      const angle = (2 * Math.PI * i) / n;
      this.where.set(node.id, { x: cx + ring * Math.sin(angle), y: cy - ring * Math.cos(angle) });
    });
    const gap = Math.min(150, (width - 60) / Math.max(1, clients.length));
    clients.forEach((c, i) => this.where.set(c, { x: cx + (i - (clients.length - 1) / 2) * gap, y: height - 24 }));
    set(this.el, "viewBox", `0 0 ${Math.round(width)} ${Math.round(height)}`);
    set(this.el, "height", Math.round(height));
    this.build(world, clients);
  }

  private build(world: World, clients: string[]): void {
    for (const g of [this.links, this.servers, this.people, this.flights]) g.replaceChildren();
    this.nodeEls.clear(); this.linkEls.clear(); this.clientEls.clear(); this.dots.clear();
    const press = (run: () => void) => this.interactive ? {
      tabindex: 0, role: "button", onclick: run,
      onkeydown: (e: Event) => {
        const { key } = e as KeyboardEvent;
        if (key !== "Enter" && key !== " ") return;
        e.preventDefault();
        run();
      },
    } : { role: "img" };

    for (const a of world.nodes) for (const b of world.nodes) {
      if (a.id >= b.id) continue;
      const [p, q] = [this.where.get(a.id)!, this.where.get(b.id)!];
      const line = { x1: p.x, y1: p.y, x2: q.x, y2: q.y };
      const g = svg("g", { class: "link", ...press(() => this.actions.link(a.id, b.id)) },
        svg("line", { ...line, class: "grab" }), svg("line", { ...line, class: "wire" }),
        svg("path", { class: "gap", d: `M${mid(p, q, -6, -6)}L${mid(p, q, 6, 6)}M${mid(p, q, -6, 6)}L${mid(p, q, 6, -6)}` }));
      this.links.append(g);
      this.linkEls.set(`${a.id}-${b.id}`, { g, a: a.id, b: b.id });
    }

    const r = this.radius;
    for (const { id } of world.nodes) {
      const p = this.where.get(id)!;
      const body = svg("circle", { r, class: "body" });
      const ring = svg("circle", { r: r + 6, class: "ring", pathLength: 100, transform: "rotate(-90)" });
      const name = svg("text", { class: "name", y: -4 }, `Server ${id}`);
      const role = svg("text", { class: "role", y: 13 });
      const badge = svg("text", { class: "badge", y: r + 24 });
      const g = svg("g", { class: "server", transform: `translate(${p.x} ${p.y})`, ...press(() => this.actions.node(id)) }, ring, body, name, " ", role, " ", badge);
      this.servers.append(g);
      this.nodeEls.set(id, { g, body, ring, name, role, badge });
    }
    for (const c of clients) {
      const p = this.where.get(c)!;
      const g = svg("g", { class: "person", transform: `translate(${p.x} ${p.y})` },
        svg("rect", { x: -38, y: -13, width: 76, height: 26, rx: 13 }), svg("text", { y: 4 }, c === "you" ? "You" : `C${c.slice(1)}`));
      this.people.append(g);
      this.clientEls.set(c, g);
    }
  }

  draw(world: World, marked: readonly NodeId[] = []): void {
    for (const node of world.nodes) this.drawServer(node, world, marked.includes(node.id));
    for (const { g, a, b } of this.linkEls.values()) {
      const cuts = Number(world.isCut(a, b)) + Number(world.isCut(b, a));
      const state = (["ok", "half", "cut"] as const)[cuts]!;
      set(g, "data-state", state);
      set(g, "aria-label", `Link between servers ${a} and ${b}, ${LINK_WORDS[state]}.${this.interactive ? ` Press to ${cuts ? "repair" : "cut"}.` : ""}`);
    }
    for (const [name, g] of this.clientEls) set(g, "data-waiting", world.history.findLast((o) => o.client === name)?.end === Infinity ? "yes" : "no");
    for (const f of world.flights.values()) this.drawFlight(f, world.now);
    for (const [id, dot] of this.dots) {
      if (world.flights.has(id)) continue;
      dot.remove();
      this.dots.delete(id);
    }
  }

  private drawServer(node: SimNode, world: World, marked: boolean): void {
    const e = this.nodeEls.get(node.id);
    if (!e) return;
    const raft = node.replica?.raft;
    const state = !raft ? "off" : node.paused ? "frozen" : raft.role;
    const words = { off: "no power", frozen: "frozen", follower: "follower", precandidate: "asking", candidate: "candidate", leader: "leader" }[state];
    // Two servers can both say "leader" for a moment. Only the one in the newer term is.
    const outdated = raft?.role === "leader" && world.leader !== node;
    set(e.g, "class", `server ${state} ${raft ? termClass(raft.term) : "t-none"}${marked ? " marked" : ""}`);
    text(e.role, outdated && state === "leader" ? "old leader" : words);
    text(e.badge, raft ? `term ${raft.term}` : "");
    const left = raft && raft.role !== "leader" ? Math.max(0, 1 - raft.elapsed / raft.timeout) : 0;
    set(e.ring, "stroke-dasharray", `${(left * 100).toFixed(1)} 100`);
    set(e.g, "aria-label", `Server ${node.id} ${e.role.textContent}${raft ? ` term ${raft.term}` : ""}.${this.interactive ? ` Press to ${raft ? "cut its power" : "start it"}.` : ""}`);
  }

  private drawFlight(f: Flight, now: number): void {
    const from = this.where.get(f.from), to = this.where.get(f.to);
    if (!from || !to) return;
    let dot = this.dots.get(f.id);
    if (!dot) {
      dot = svg("g", { class: `flight ${kindOf(f)} ${f.term ? termClass(f.term) : ""}`, "aria-hidden": "true" }, shapeOf(f));
      this.dots.set(f.id, dot);
      this.flights.append(dot);
    }
    const whole = f.arriveAt > f.sentAt ? (now - f.sentAt) / (f.arriveAt - f.sentAt) : 1;
    const part = f.lost ? Math.min(whole, 0.5) : whole;
    // Keep the two directions of a link apart, and start at the edge of a server, not its centre.
    const dx = to.x - from.x, dy = to.y - from.y, length = Math.hypot(dx, dy) || 1;
    const edge = (this.radius / length) * 0.9;
    const along = edge + part * (1 - 2 * edge);
    dot.setAttribute("transform", `translate(${(from.x + dx * along - (dy / length) * 5).toFixed(1)} ${(from.y + dy * along + (dx / length) * 5).toFixed(1)})`);
    set(dot, "opacity", f.lost && whole > 0.5 ? (2 - 2 * whole).toFixed(2) : 1);
    if (f.lost && whole > 0.5) dot.classList.add("lost");
  }
}

const mid = (p: Point, q: Point, dx: number, dy: number) => `${(p.x + q.x) / 2 + dx} ${(p.y + q.y) / 2 + dy}`;

function kindOf(f: Flight): string {
  if (f.label === "request" || f.label === "response") return "client";
  if (f.label === "vote" || f.label === "voteReply") return "vote";
  if (f.label === "snapshot" || f.entries) return "data";
  return "beat";
}

function shapeOf(f: Flight): SVGElement {
  const no = f.ok ? "" : " no";
  switch (kindOf(f)) {
    case "vote": return svg("path", { d: "M0-7 7 0 0 7-7 0Z", class: `mark${no}` });
    case "data": return svg("rect", { x: -6, y: -6, width: 12, height: 12, rx: 2, class: "mark" });
    case "client": return svg("circle", { r: 5, class: `mark${no}` });
    default: return svg("circle", { r: 3, class: `mark${no}` });
  }
}
