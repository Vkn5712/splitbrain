type Props = Record<string, string | number | boolean | ((e: Event) => void) | undefined>;
type Child = Node | string | null | undefined;

function build<T extends Element>(el: T, props: Props, children: Child[]): T {
  for (const [k, v] of Object.entries(props)) {
    if (typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else if (v !== false && v !== undefined) el.setAttribute(k, String(v));
  }
  el.append(...children.filter((c) => c !== null && c !== undefined));
  return el;
}

/** Text always goes in as text, never as HTML, so nothing in a shared link can become markup. */
export const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] =>
  build(document.createElement(tag), props, children);

export const svg = <K extends keyof SVGElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): SVGElementTagNameMap[K] =>
  build(document.createElementNS("http://www.w3.org/2000/svg", tag), props, children);

/** Changes an attribute only when it is different, which is what makes redrawing 60 times a second cheap. */
export function set(el: Element, name: string, value: string | number): void {
  const v = String(value);
  if (el.getAttribute(name) !== v) el.setAttribute(name, v);
}

export function text(el: Element, value: string): void {
  if (el.textContent !== value) el.textContent = value;
}

/** Terms are the one thing on the page that is told by colour: same colour, same leader's reign. */
export const termClass = (term: number): string => (term ? `t${(term - 1) % 8}` : "t-none");
