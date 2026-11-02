#!/usr/bin/env node
/**
 * data/linkedin.json: every position on my LinkedIn profile (title, company, dates, location, description).
 * LinkedIn has no API for your own positions, so this drives system Chrome with a saved session in .linkedin/.
 * Local only (not in Actions): the first run needs `npm run linkedin -- --login` to sign in by hand.
 */
import { chromium } from "playwright-core";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const OUT = join(ROOT, "data/linkedin.json");
const USER = process.env.LINKEDIN_USER || "spacedevin";
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const login = process.argv.includes("--login");
const extract = readFileSync(join(ROOT, "scripts/linkedin-extract.js"), "utf8");

const context = await chromium.launchPersistentContext(join(ROOT, ".linkedin"), { executablePath: CHROME, headless: !login, viewport: { width: 1280, height: 900 } });
const page = context.pages()[0] || (await context.newPage());
const url = `https://www.linkedin.com/in/${USER}/details/experience/`;
const POSITIONS = '[componentkey*="_position_"]';
const signedOut = () => /authwall|login|checkpoint|signup/.test(page.url());
await page.goto(url, { waitUntil: "domcontentloaded" });
// LinkedIn bounces signed-out visitors to the authwall from script, after the page has loaded
await page.waitForFunction((sel) => /authwall|login|checkpoint|signup/.test(location.href) || document.querySelector(sel), POSITIONS, { timeout: 30000 });

if (signedOut()) {
  if (!login) { await context.close(); console.error("not signed in to LinkedIn: run `npm run linkedin -- --login` once"); process.exit(1); }
  console.error("sign in to LinkedIn in the Chrome window; waiting...");
  await page.waitForURL((u) => !/authwall|login|checkpoint|signup|uas/.test(u.href) && u.hostname.endsWith("linkedin.com"), { timeout: 10 * 60 * 1000 });
  await page.goto(url, { waitUntil: "domcontentloaded" });
}
await page.waitForSelector(POSITIONS, { timeout: 30000 });
// The experience list lazy-loads: the button only appears once you reach the bottom, and the oldest
// positions arrive last. Scroll and click until the count stops growing, not a fixed number of times.
// The rest of the list renders a few seconds after the click, so stop only once the count has held
// steady with no button left — breaking on the first unchanged pass loses the oldest positions.
await page.waitForTimeout(4000);
let seen = 0, stable = 0;
for (let i = 0; i < 40; i++) {
  await page.mouse.wheel(0, 30000);
  const more = page.getByRole("button", { name: /^(Load more|Show more|Show all)/ });
  if (await more.count()) { await more.last().click().catch(() => {}); }
  await page.waitForTimeout(2000);
  const n = await page.locator(POSITIONS).count();
  stable = n === seen && !(await more.count()) ? stable + 1 : 0;
  seen = n;
  if (stable >= 3) break;
}
process.stderr.write(`position blocks on the page: ${seen}\n`);

const positions = await page.evaluate(`(${extract.replace(/^\/\/.*\n/gm, "").trim()})()`);
await context.close();
if (!positions.length) { console.error("no positions found; LinkedIn's markup may have changed (scripts/linkedin-extract.js)"); process.exit(1); }

writeFileSync(OUT, JSON.stringify({ generatedAt: new Date().toISOString().slice(0, 19) + "Z", profile: `https://www.linkedin.com/in/${USER}/`, positions }, null, 1) + "\n");
console.error(`wrote ${OUT}: ${positions.length} positions`);
