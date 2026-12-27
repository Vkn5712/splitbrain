/** The built page in a real browser. Needs `npm run build` first. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { after, before, test } from "node:test";

import AxeBuilder from "@axe-core/playwright";
import { chromium, type Browser, type Page } from "playwright";

const PORT = 4179;
const URL = `http://127.0.0.1:${PORT}/`;
let server: ChildProcess, browser: Browser;
before(async () => {
  server = spawn(process.execPath, ["scripts/preview.ts", String(PORT)], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((r) => server.stdout!.once("data", r));
  browser = await chromium.launch();
});
after(async () => { await browser.close(); server.kill(); });

async function open(options: Parameters<Browser["newContext"]>[0] = {}, hash = ""): Promise<{ page: Page; errors: string[] }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["clipboard-read", "clipboard-write"], ...options });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(URL + hash);
  await page.getByText("Nothing lost, nothing stale").or(page.locator(".verdict strong")).first().waitFor();
  return { page, errors };
}
const event = (page: Page, text: string | RegExp) => page.locator(".events li").filter({ hasText: text });
const speed = (page: Page, label: string) => page.getByLabel("Speed").selectOption({ label });

test("the leader dies, another takes over, and nothing is lost", async () => {
  const { page, errors } = await open();
  await speed(page, "Very fast");
  await event(page, /elected leader for term 1/).waitFor();
  await page.getByRole("button", { name: "Kill the leader" }).click();
  await event(page, /lost power/).waitFor();
  await event(page, /elected leader for term [2-9]/).first().waitFor();
  await page.getByRole("button", { name: "Repair everything" }).click();
  await event(page, /restarted and read its log/).waitFor();
  await page.getByText(/[1-9]\d answers checked/).waitFor();
  assert.equal(await page.locator(".verdict").getAttribute("data-tone"), "good");
  assert.deepEqual(errors, []);
});

test("a visitor's own request is answered, and a mistake is explained", async () => {
  const { page } = await open();
  await speed(page, "Fast");
  const box = page.getByLabel("A request to the database");
  await box.fill("make tea");
  await box.press("Enter");
  await page.getByText("Use set, get, add, del or cas").waitFor();
  await box.fill("set tea 3");
  await box.press("Enter");
  await page.locator(".answers li").filter({ hasText: "You" }).filter({ hasText: "done" }).waitFor();
});

test("servers and links work from the keyboard", async () => {
  const { page } = await open();
  await page.getByRole("button", { name: /^Server 2 / }).press("Enter");
  await page.getByRole("button", { name: /^Server 2 no power/ }).waitFor();
  await page.getByRole("button", { name: /^Link between servers 1 and 3, working/ }).press(" ");
  await page.getByRole("button", { name: /^Link between servers 1 and 3, cut/ }).waitFor();
});

test("a hunt finds a failure, replays it, shows that the rule prevents it, and can be shared", async () => {
  const { page, errors } = await open();
  await page.getByRole("button", { name: "Switch off a safety rule" }).click();
  await page.getByRole("button", { name: "Remember your vote" }).click();
  await page.getByRole("button", { name: "Switch it off and hunt" }).click();
  await page.getByText("The run is below").waitFor({ timeout: 60_000 });
  await speed(page, "Very fast");
  const verdict = page.locator(".verdict strong");
  await page.locator('.verdict[data-tone="bad"]').waitFor();
  const broken = await verdict.textContent();
  assert.match(broken!, /Server/);

  await page.getByRole("button", { name: "Copy link" }).click();
  await page.getByRole("button", { name: "Copied" }).waitFor();
  const link = await page.evaluate(() => navigator.clipboard.readText());

  await page.getByRole("button", { name: "Same run with the rule on" }).click();
  await speed(page, "Very fast");
  await page.getByText("Nothing went wrong").waitFor();

  const { page: other } = await open({}, link.slice(link.indexOf("#")));
  await speed(other, "Very fast");
  await other.locator('.verdict[data-tone="bad"]').waitFor();
  assert.equal(await other.locator(".verdict strong").textContent(), broken);
  assert.deepEqual(errors, []);
});

test("time can be moved back and forth", async () => {
  const { page } = await open();
  await speed(page, "Very fast");
  await page.getByRole("button", { name: "Kill the leader" }).click();
  await event(page, /elected leader for term [2-9]/).first().waitFor();
  await page.getByRole("button", { name: "Pause" }).click();
  await page.getByLabel("Time").fill("0");
  await page.getByText("0.00 s").waitFor();
  assert.equal(await page.locator(".events li").count(), 0);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await event(page, /elected leader for term 1/).waitFor();
  assert.equal(await page.locator(".events li").count(), 1);
});

test("nothing moves by itself for visitors who ask for less motion", async () => {
  const { page } = await open({ reducedMotion: "reduce" });
  const time = page.locator(".time");
  const at = await time.textContent();
  await page.waitForTimeout(500);
  assert.equal(await time.textContent(), at);
});

for (const colorScheme of ["light", "dark"] as const) for (const width of [1280, 360]) {
  test(`no accessibility problems and no sideways scrolling, ${colorScheme}, ${width} px`, async () => {
    const { page } = await open({ colorScheme, viewport: { width, height: 800 }, reducedMotion: "reduce" });
    for (const tab of ["Break it yourself", "Switch off a safety rule"]) {
      await page.getByRole("button", { name: tab }).click();
      const { violations } = await new AxeBuilder({ page }).analyze();
      assert.deepEqual(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(" | ")}`), [], tab);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "the page scrolls sideways");
    }
  });
}

test("the compact version works inside somebody else's page, and stops when it is removed", async () => {
  const { page, errors } = await open();
  await page.evaluate(() => { document.body.innerHTML = '<p>My portfolio</p><split-brain compact theme="dark" style="max-width: 420px"></split-brain>'; });
  await page.getByRole("button", { name: "Kill the leader" }).click();
  await page.getByText(/lost power/).first().waitFor();
  assert.equal(await page.getByRole("button", { name: "Switch off a safety rule" }).count(), 0);
  await page.evaluate(() => document.querySelector("split-brain")!.remove());
  await page.waitForTimeout(100);
  assert.deepEqual(errors, []);
});
