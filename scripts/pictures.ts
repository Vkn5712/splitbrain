/** Takes the pictures for the README and for link previews, from the built page (npm run preview has to be running). */
import { chromium } from "playwright";

const browser = await chromium.launch();
const open = async (width: number, height: number) => {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: "light", deviceScaleFactor: 1.5 });
  await page.goto("http://127.0.0.1:4173/");
  return page;
};
const session = await open(1200, 630);
await session.getByLabel("Speed").selectOption({ label: "Fast" });
await session.waitForTimeout(4000);
await session.getByRole("button", { name: "Split the network" }).click();
await session.waitForTimeout(3300);
await session.locator("split-brain").evaluate((e) => window.scrollTo(0, e.getBoundingClientRect().top + scrollY - 12));
await session.screenshot({ path: "docs/preview.png" });

const hunt = await open(1160, 1000);
await hunt.getByRole("button", { name: "Switch off a safety rule" }).click();
await hunt.getByRole("button", { name: "Remember your vote" }).click();
await hunt.getByRole("button", { name: "Switch it off and hunt" }).click();
await hunt.getByText("The run is below").waitFor({ timeout: 60_000 });
await hunt.getByLabel("Speed").selectOption({ label: "Very fast" });
await hunt.locator('.verdict[data-tone="bad"]').waitFor();
await hunt.locator("split-brain").screenshot({ path: "docs/hunt.png" });
await browser.close();
