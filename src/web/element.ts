import styles from "inline:styles.css";

import { checkLinearizable } from "../check/linearizable.ts";
import { describe, show, type Op, type Value } from "../kv/machine.ts";
import type { RuleName } from "../raft/types.ts";
import { play } from "../sim/fuzz.ts";
import { explain, type WorldConfig } from "../sim/world.ts";
import { h, set, text } from "./dom.ts";
import type { Finding, HuntEvent } from "./hunt.ts";
import { fromHash, toHash } from "./link.ts";
import { Logs } from "./logs.ts";
import { Player } from "./player.ts";
import { RULES } from "./rules.ts";
import { search } from "./search.ts";
import { Stage } from "./stage.ts";

const HOME = "https://vkn5712.github.io/splitbrain/";

/** Slower than a real data centre, so that a person can follow it. */
const SESSION: Omit<WorldConfig, "seed"> = {
  nodes: 5, clients: 2, keys: ["x", "y"], workUntil: Infinity, think: [250, 1100], latency: [28, 52], fsync: [1, 6],
  electionMs: 300, heartbeatMs: 100, clientTimeout: 600, compactAfter: 40, reads: 0.4,
};
const SESSION_LIMIT = 1_200_000;
const RATES: [number, string][] = [[15, "Very slow"], [40, "Slow"], [150, "Normal"], [250, "Fast"], [1000, "Very fast"]];
const FIRST_HINT = "Press a server to cut its power, or a line to cut that link.";

type Showing = { rule: RuleName; finding: Pick<Finding, "scenario" | "end"> & { text: string; from: number }; withRule: boolean; harmless: boolean | null };

/**
 * <split-brain> runs a replicated database in the page and lets visitors break it.
 *
 *   mode="hunt"   start on "Switch off a safety rule" instead of the cluster
 *   compact       only the cluster, a few buttons and the verdict
 *   paused        do not start by itself
 *   theme         "light" or "dark"; otherwise follows the visitor's system
 *   read-link     open the run in the address bar's #run=... on load
 */
export class SplitBrain extends HTMLElement {
  private player!: Player;
  private showing: Showing | null = null;
  private mode: "session" | "hunt" = "session";
  private rule: RuleName = "majority";
  private stopSearch: (() => void) | null = null;
  private furthest = 0;
  private lastFrame = 0;
  private frame = 0;
  private visible = true;
  private dirty = true;
  private checked = { answers: -1, at: 0, problem: null as string | null };
  private watchers: { disconnect(): void }[] = [];
  private listed = "";
  private ticked = "";

  private readonly stage = new Stage({
    node: (id) => this.act(this.player.world.node(id).up ? { kind: "crash", node: id } : { kind: "restart", node: id }),
    link: (a, b) => {
      const { world } = this.player;
      this.act({ kind: world.isCut(a, b) || world.isCut(b, a) ? "join" : "cut", a, b });
    },
  });
  private readonly logs = new Logs();
  private readonly ui = {
    app: h("section", { class: "app", "aria-label": "Splitbrain, a replicated database" }),
    tabs: h("div", { class: "tabs", role: "group", "aria-label": "What to do" }),
    hunt: h("div", { class: "hunt" }),
    caption: h("p", { class: "caption", "aria-live": "polite" }),
    actions: h("div", { class: "actions" }),
    verdict: h("div", { class: "verdict", role: "status" }),
    ask: h("form", { class: "ask" }),
    answers: h("ol", { class: "answers", "aria-label": "Latest requests" }),
    events: h("ol", { class: "events", "aria-label": "What happened" }),
    play: h("button", { type: "button", class: "play", onclick: () => this.toggle() }),
    range: h("input", { type: "range", min: 0, step: 1, "aria-label": "Time", oninput: () => this.scrub() }),
    ticks: h("div", { class: "ticks", "aria-hidden": "true" }),
    time: h("output", { class: "time" }),
    rate: h("select", { "aria-label": "Speed", onchange: () => { this.player.rate = Number(this.ui.rate.value); } }),
    share: h("button", { type: "button", onclick: () => void this.share() }, "Copy link"),
  };

  constructor() {
    super();
    this.attachShadow({ mode: "open" });
  }

  connectedCallback(): void {
    const { ui } = this;
    if (!this.shadowRoot!.childElementCount) this.assemble();
    const link = this.hasAttribute("read-link") ? fromHash(location.hash) : null;
    if (link?.kind === "session") {
      this.start(link.seed, link.actions, link.at);
    } else if (link?.kind === "finding") {
      this.mode = "hunt";
      this.rule = link.rule;
      this.start();
      this.show({ rule: link.rule, finding: link, withRule: false, harmless: null });
    } else {
      this.mode = this.getAttribute("mode") === "hunt" ? "hunt" : "session";
      this.start();
    }
    this.drawChrome();

    const size = new ResizeObserver(() => { this.dirty = true; });
    size.observe(ui.app);
    const seen = new IntersectionObserver(([e]) => { this.visible = e!.isIntersecting; });
    seen.observe(this);
    this.watchers = [size, seen];
    this.lastFrame = performance.now();
    const loop = (now: number) => {
      this.frame = requestAnimationFrame(loop);
      const passed = now - this.lastFrame;
      this.lastFrame = now;
      if (!this.visible) return;                    // costs nothing while it is scrolled out of view
      const moving = this.player.playing;
      this.player.advance(passed);
      if (!moving && !this.dirty) return;
      this.dirty = false;
      this.draw();
    };
    this.frame = requestAnimationFrame(loop);
  }

  disconnectedCallback(): void {
    cancelAnimationFrame(this.frame);
    this.stopSearch?.();
    this.stopSearch = null;
    for (const w of this.watchers) w.disconnect();
  }

  // ---- What is being played -------------------------------------------------------------------

  private get wantsStill(): boolean { return this.hasAttribute("paused") || matchMedia("(prefers-reduced-motion: reduce)").matches; }

  private start(seed = Math.floor(Math.random() * 1e9), actions: Player["actions"] = [], at = 0): void {
    this.showing = null;
    this.player = new Player({ ...SESSION, seed }, { actions, rate: 150 });
    // Skip the first quiet moment, so that the page opens on a cluster with a leader.
    if (at) this.player.seek(at);
    else for (let t = 600; t < 6000 && (t < 900 || !this.player.world.leader); t += 50) this.player.seek(t);
    this.changed();
    this.player.playing = !this.wantsStill && !at;
  }

  private show(s: Showing): void {
    this.showing = s;
    const { scenario, end } = s.finding;
    this.player = new Player({ ...scenario, rules: s.withRule ? {} : scenario.rules }, {
      end, repairAt: scenario.workUntil, rate: Math.max(25, Math.min(150, end / 14)),
    });
    this.changed();
    this.player.playing = !this.wantsStill;
  }

  private changed(): void {
    this.furthest = Math.max(this.player.now, this.player.end === Infinity ? 0 : this.player.end);
    this.checked = { answers: -1, at: 0, problem: null };
    this.listed = this.ticked = "";
    this.dirty = true;
  }

  private act(...actions: Parameters<Player["act"]>[0][]): void {
    if (this.showing) return;
    if (this.player.violation) return;
    for (const a of actions) this.player.act(a);
    this.furthest = this.player.now;
    this.listed = "";
    this.player.playing = true;
    this.dirty = true;
  }

  private toggle(): void {
    const { player } = this;
    if (!player.playing && player.atEnd) player.seek(0);
    player.playing = !player.playing;
    this.dirty = true;
  }

  private scrub(): void { this.jump(Number(this.ui.range.value)); }

  private jump(to: number): void {
    this.player.playing = false;
    this.player.seek(to);
    this.dirty = true;
  }

  private jumpEvent(direction: 1 | -1): void {
    const { now } = this.player;
    if (direction === 1 && this.player.end === Infinity && now >= this.furthest) {
      // Nothing has been played beyond here yet, so run on until something happens.
      const known = this.player.world.events.length;
      for (let t = now; t < now + 5000 && this.player.world.events.length === known; t += 5) this.player.seek(t);
      this.furthest = Math.max(this.furthest, this.player.now);
      return this.jump(this.player.now);
    }
    const times = this.player.eventsUntil(this.furthest).map((e) => e.at);
    this.jump(direction === 1 ? times.find((t) => t > now + 0.5) ?? this.furthest : times.findLast((t) => t < now - 0.5) ?? 0);
  }

  private async share(): Promise<void> {
    const { player, showing } = this;
    const hash = showing
      ? toHash({ kind: "finding", rule: showing.rule, scenario: showing.finding.scenario, end: showing.finding.end, text: showing.finding.text, from: showing.finding.from })
      : toHash({ kind: "session", seed: player.config.seed, at: Math.round(player.now), actions: player.actions.filter((a) => a.at <= player.now) });
    const url = (this.hasAttribute("read-link") ? location.href.split("#")[0]! : HOME) + hash;
    let copied = true;
    try { await navigator.clipboard.writeText(url); } catch { copied = false; }
    if (!copied) prompt("Copy this link:", url);
    text(this.ui.share, copied ? "Copied" : "Copy link");
    setTimeout(() => text(this.ui.share, "Copy link"), 1600);
  }

  // ---- The hunt -------------------------------------------------------------------------------

  private hunt(): void {
    this.stopSearch?.();
    this.player.playing = false;
    const { rule, ui } = this;
    this.progress({ type: "searching", histories: 0 });
    this.stopSearch = search(rule, (e) => {
      if (e.type === "found" || e.type === "nothing") this.stopSearch = null;
      if (e.type !== "found") return this.progress(e);
      const { scenario, violation, end, before } = e.finding;
      this.show({ rule, finding: { scenario, end, text: violation.text, from: before.faults }, withRule: false, harmless: null });
      this.drawChrome();
      this.progress(e);
      ui.actions.parentElement!.scrollIntoView({ block: "nearest", behavior: this.wantsStill ? "auto" : "smooth" });
    });
    this.drawChrome();
  }

  private progress(e: HuntEvent): void {
    const el = this.ui.hunt.querySelector(".progress")!;
    const many = (n: number, one: string) => `${n.toLocaleString("en")} ${one}${n === 1 ? "" : one.endsWith("y") ? "" : "s"}`;
    const runs = (n: number) => `${n.toLocaleString("en")} random ${n === 1 ? "run" : "runs"}`;
    switch (e.type) {
      case "searching": return text(el, `Searching. ${runs(e.histories)} so far, and nothing has gone wrong yet.`);
      case "shrinking": return text(el, `Something broke. Cutting the story down: ${many(e.from, "fault")} at first, ${e.to} now.`);
      case "nothing": return text(el, `Nothing found in ${runs(e.histories)}. This one needs rare bad luck, so try again: every hunt is different.`);
      case "found": {
        const { before, after } = e.finding;
        return text(el, `Found after ${runs(e.histories)} in ${(e.ms / 1000).toFixed(1)} seconds, then cut down from ${many(before.faults, "fault")} to ${after.faults || "none"}. The run is below.`);
      }
    }
  }

  // ---- Drawing --------------------------------------------------------------------------------

  private assemble(): void {
    const { ui } = this;
    const button = (label: string, run: () => void, title?: string) => h("button", { type: "button", onclick: run, title }, label);
    const tab = (mode: "session" | "hunt", label: string) => h("button", {
      type: "button", "data-mode": mode, onclick: () => {
        if (this.mode === mode) return;
        this.stopSearch?.();
        this.stopSearch = null;
        this.mode = mode;
        this.start();
        this.drawChrome();
      },
    }, label);
    ui.tabs.append(tab("session", "Break it yourself"), tab("hunt", "Switch off a safety rule"));

    const input = h("input", { name: "command", placeholder: "set x 5", "aria-label": "A request to the database", autocomplete: "off", spellcheck: "false", maxlength: 60 });
    const problem = h("p", { class: "problem", role: "alert" });
    ui.ask.append(h("label", {}, "Send a request yourself"), h("div", { class: "line" }, input, h("button", {}, "Send")),
      h("p", { class: "hint" }, "Try ", ...["set x 5", "add x 1", "get x"].flatMap((c, i) => [
        i ? ", " : null, h("button", { type: "button", class: "try", onclick: () => { input.value = c; ui.ask.requestSubmit(); } }, c)])), problem);
    ui.ask.addEventListener("submit", (e) => {
      e.preventDefault();
      const op = parse(input.value);
      text(problem, op ? "" : "Use set, get, add, del or cas, for example: set x 5");
      if (!op) return;
      this.act({ kind: "write", client: "you", op });
      input.value = "";
    });

    ui.rate.append(...RATES.map(([r, label]) => h("option", { value: r }, label)));
    const transport = h("div", { class: "transport" }, ui.play,
      button("Back", () => this.jumpEvent(-1), "Back to the previous event"), button("Next", () => this.jumpEvent(1), "On to the next event"),
      h("div", { class: "track" }, ui.ticks, ui.range), ui.time, ui.rate, ui.share,
      h("button", { type: "button", class: "fresh", onclick: () => { this.start(); this.drawChrome(); } }, "Start over"));

    ui.app.append(ui.tabs, ui.hunt,
      h("div", { class: "main" },
        h("div", { class: "left" }, ui.caption, this.stage.el, ui.actions, legend()),
        h("div", { class: "right" }, ui.verdict, ui.ask, ui.answers, ui.events)),
      transport, h("div", { class: "logbox" }, h("p", { class: "heading" }, "The log on each server"), this.logs.el));
    this.shadowRoot!.append(h("style", {}, styles), ui.app);
  }

  /** Everything that only changes when the visitor chooses something. */
  private drawChrome(): void {
    const { ui, mode, showing } = this;
    set(ui.app, "data-mode", mode);
    set(ui.app, "data-replay", showing ? "yes" : "no");
    for (const t of ui.tabs.children) set(t, "aria-pressed", String(t.getAttribute("data-mode") === mode));

    if (mode === "hunt") {
      const info = RULES.find((r) => r.name === this.rule)!;
      const said = ui.hunt.querySelector(".progress")?.textContent ?? "";
      const focus = this.shadowRoot!.activeElement?.getAttribute("data-rule");
      ui.hunt.replaceChildren(
        h("div", { class: "rules", role: "group", "aria-label": "Safety rules" }, ...RULES.map((r) => h("button", {
          type: "button", "data-rule": r.name, "aria-pressed": String(r.name === this.rule), onclick: () => {
            if (r.name === this.rule) return;
            this.stopSearch?.();
            this.stopSearch = null;
            this.rule = r.name;
            text(ui.hunt.querySelector(".progress")!, "");
            if (this.showing) this.start();
            this.drawChrome();
          },
        }, r.title))),
        h("div", { class: "chosen" },
          h("p", {}, h("b", {}, "The rule. "), info.rule), h("p", {}, h("b", {}, "Without it. "), info.off),
          h("button", { type: "button", class: "main-action", disabled: this.stopSearch !== null, onclick: () => this.hunt() },
            this.stopSearch ? "Hunting for a failure" : showing ? "Hunt for another failure" : "Switch it off and hunt for a failure"),
          h("p", { class: "progress", role: "status" }, said)));
      if (focus) ui.hunt.querySelector<HTMLElement>(`[data-rule="${focus}"]`)?.focus();
    }

    const act = (label: string, ...actions: Parameters<Player["act"]>[0][]) => h("button", { type: "button", onclick: () => this.act(...actions) }, label);
    if (showing) {
      const choose = (withRule: boolean, label: string) => h("button", {
        type: "button", "aria-pressed": String(showing.withRule === withRule), onclick: () => { this.show({ ...showing, withRule }); this.drawChrome(); },
      }, label);
      ui.actions.replaceChildren(choose(false, "Without the rule"), choose(true, "Same run with the rule on"));
    } else {
      ui.actions.replaceChildren(
        act("Kill the leader", { kind: "crash", node: "leader" }),
        act("Freeze the leader", { kind: "pause", node: "leader" }),
        h("button", { type: "button", onclick: () => {
          const leader = this.player.world.leader?.id ?? 1;
          this.act({ kind: "split", side: [leader, (leader % 5) + 1] });
        } }, "Split the network"),
        act("Lose 30% of messages", { kind: "loss", rate: 0.3 }),
        h("button", { type: "button", class: "repair", onclick: () => this.act(
          { kind: "heal" }, { kind: "loss", rate: 0 },
          ...this.player.world.nodes.filter((n) => !n.up || n.paused).map((n) => ({ kind: n.up ? "resume" : "restart", node: n.id } as const))) },
        "Repair everything"));
    }
    this.dirty = true;
  }

  private draw(): void {
    const { ui, player, showing } = this;
    const { world } = player;
    if (player.now >= SESSION_LIMIT) player.playing = false;
    this.furthest = Math.max(this.furthest, player.now);
    const width = ui.caption.clientWidth || 600;
    this.stage.layout(width, world, clientsOf(this.player, !showing), !showing);
    this.stage.draw(world, player.atEnd && !showing?.withRule ? player.violation?.nodes ?? [] : []);
    this.logs.draw(world, ui.app.clientWidth - 32);

    const last = world.events.at(-1);
    const untouched = !showing && !player.actions.length;
    text(ui.caption, untouched ? FIRST_HINT : last?.text ?? "The servers are starting up.");
    set(ui.caption, "data-tone", untouched ? "info" : last?.tone ?? "info");

    text(ui.play, player.playing ? "Pause" : showing && player.atEnd ? "Replay" : "Play");
    const max = Math.max(1, Math.round(this.furthest));
    if (Number(ui.range.max) !== max) ui.range.max = String(max);
    ui.range.value = String(Math.round(player.now));
    set(ui.range, "aria-valuetext", `${(player.now / 1000).toFixed(2)} seconds`);
    text(ui.time, `${(player.now / 1000).toFixed(2)} s`);
    const nearest = RATES.reduce((a, b) => (Math.abs(b[0] - player.rate) < Math.abs(a[0] - player.rate) ? b : a))[0];
    if (this.shadowRoot!.activeElement !== ui.rate) ui.rate.value = String(nearest);

    this.drawEvents();
    this.drawAnswers();
    this.drawVerdict();
  }

  private drawEvents(): void {
    const { ui, player } = this;
    const events = player.world.events;
    const recent = events.slice(-60);
    const key = `${events.length}|${player.violation ? 1 : 0}`;
    if (key !== this.listed) {
      this.listed = key;
      ui.events.replaceChildren(...recent.map((e) => h("li", { "data-tone": e.tone },
        h("button", { type: "button", onclick: () => this.jump(e.at) }, h("time", {}, (e.at / 1000).toFixed(2)), h("span", {}, e.text)))));
      ui.events.scrollTop = ui.events.scrollHeight;
    }
    const scale = Math.round(this.furthest / 100);
    const ticks = `${player.now < this.furthest ? "" : events.length}|${scale}`;
    if (ticks === this.ticked) return;
    this.ticked = ticks;
    const all = player.eventsUntil(this.furthest).slice(-200);
    ui.ticks.replaceChildren(...all.map((e) => h("i", { "data-tone": e.tone, style: `left:${((100 * e.at) / this.furthest).toFixed(2)}%` })));
  }

  private drawAnswers(): void {
    const rows = this.player.world.history.slice(-6).reverse();
    const { ui } = this;
    while (ui.answers.children.length > rows.length) ui.answers.lastChild!.remove();
    rows.forEach((o, i) => {
      let li = ui.answers.children[i];
      if (!li) ui.answers.append(li = h("li", {}, h("b"), h("span"), h("em")));
      text(li.children[0]!, o.client === "you" ? "You" : o.client.replace("c", "C"));
      text(li.children[1]!, describe(o.op));
      text(li.children[2]!, !o.result ? "waiting" : o.op.kind === "get" ? show(o.result.value) : o.result.ok ? o.op.kind === "add" ? `now ${show(o.result.value)}` : "done" : "refused");
      set(li, "data-state", !o.result ? "waiting" : "done");
    });
  }

  private drawVerdict(): void {
    const { ui, player, showing, checked } = this;
    const { world } = player;
    const say = (tone: string, title: string, detail: string) => {
      set(ui.verdict, "data-tone", tone);
      if (ui.verdict.childElementCount !== 2) ui.verdict.replaceChildren(h("strong"), h("p"));
      text(ui.verdict.children[0]!, title);
      text(ui.verdict.children[1]!, detail);
    };
    if (showing) {
      const { finding, withRule } = showing;
      const info = RULES.find((r) => r.name === showing.rule)!;
      if (!player.atEnd) {
        return say("info", withRule ? "The same bad luck, with the rule on" : `Without “${info.title.toLowerCase()}”`,
          withRule ? "Same seed, same faults, same requests. Watch where it goes differently." : `${finding.scenario.faults.length ? `Only ${plural(finding.scenario.faults.length, "fault")} left of the ${finding.from} it started with.` : "No faults are needed at all, only an ordinary slow or repeated message."} Watch what happens.`);
      }
      if (!withRule) return say("bad", finding.text, info.why);
      showing.harmless ??= play({ ...finding.scenario, rules: {} }).violation === null;
      return showing.harmless
        ? say("good", "Nothing went wrong", "With the rule on, the same run ends with every server agreeing and every answer correct. It was checked to the end just now.")
        : say("bad", "This run fails even with the rule on", "That would be a real bug in the database. Please report it, with the link.");
    }

    const answers = world.history.filter((o) => o.result).length;
    const time = performance.now();
    if (answers !== checked.answers && (time - checked.at > 300 || answers < checked.answers)) {
      const v = checkLinearizable(world.history);
      this.checked = { answers, at: time, problem: v.ok ? null : explain(v) };
    } else if (answers !== checked.answers) this.dirty = true;
    const problem = world.violation?.text ?? this.checked.problem;
    if (problem) return say("bad", "You broke it", `${problem} That is a real bug: please report it, with the link.`);
    const working = world.nodes.filter((n) => n.up && !n.paused).length;
    const { leader } = world;
    const waiting = world.history.filter((o) => !o.result && world.now - o.start > 1500).length;
    const tail = working < 3 ? " Fewer than three servers are working, so it refuses to answer rather than risk being wrong."
      : !leader ? " There is no leader just now, so requests wait." : waiting ? " Some requests are still waiting." : "";
    say("good", "Nothing lost, nothing stale", `${plural(Math.max(0, this.checked.answers), "answer")} checked against what one perfect machine would have said.${tail}`);
  }
}

const plural = (n: number, word: string) => `${n.toLocaleString("en")} ${word}${n === 1 ? "" : "s"}`;

function clientsOf(player: Player, session: boolean): string[] {
  const names = Array.from({ length: player.config.clients ?? 0 }, (_, i) => `client ${String.fromCharCode(65 + i)}`);
  return session ? [...names, "you"] : names;
}

export function parse(line: string): Op | null {
  const [word = "", key, a, b, extra] = line.trim().split(/\s+/);
  if (!key || key.length > 20 || extra !== undefined) return null;
  const value = (s: string): Value => (Number.isFinite(Number(s)) ? Number(s) : s.slice(0, 40));
  switch (word.toLowerCase()) {
    case "get": case "read": return a === undefined ? { kind: "get", key } : null;
    case "del": case "delete": return a === undefined ? { kind: "del", key } : null;
    case "set": case "put": return a !== undefined && b === undefined ? { kind: "put", key, value: value(a) } : null;
    case "add": return b === undefined && Number.isFinite(Number(a ?? 1)) ? { kind: "add", key, by: Number(a ?? 1) } : null;
    case "cas": return a !== undefined && b !== undefined ? { kind: "cas", key, from: a === "nothing" ? null : value(a), to: value(b) } : null;
    default: return null;
  }
}

function legend(): HTMLElement {
  const item = (cls: string, label: string) => h("li", {}, h("i", { class: cls }), label);
  return h("ul", { class: "legend", "aria-label": "Key" }, item("beat", "heartbeat or reply"), item("data", "log entries"), item("vote", "election"), item("client", "client"));
}

if (!customElements.get("split-brain")) customElements.define("split-brain", SplitBrain);
