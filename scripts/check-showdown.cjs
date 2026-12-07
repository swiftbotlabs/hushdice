// Read-only check, no wallet, sends nothing: open a finished table signed out and wait until its showdowns recount "matches".
// Usage: [URL=https://apps.swiftbotlab.workers.dev/hushdice/] TABLE=1 [BACK=2] [SHOT=/path.png] node scripts/check-showdown.cjs
// Checks the newest finished round (for a finished game: the game-ending call), then BACK earlier rounds via the Earlier button.
const { chromium } = require(process.env.PLAYWRIGHT || "/data/motion/node_modules/playwright");
const URL0 = process.env.URL || "https://apps.swiftbotlab.workers.dev/hushdice/";
const TABLE = process.env.TABLE || "1", BACK = Number(process.env.BACK || 2);
(async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROME || "/usr/bin/google-chrome", args: ["--headless=new", "--no-sandbox"] });
  const pg = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  const errs = []; pg.on("pageerror", (e) => errs.push(e.message));
  await pg.goto(`${URL0}?table=${TABLE}`, { waitUntil: "load" });
  const text = async () => (await pg.locator("#showdown").innerText().catch(() => "")).replace(/\s+/g, " ").trim();
  let fails = 0;
  for (let k = 0; k <= BACK; k++) {
    const t0 = Date.now();
    while (Date.now() - t0 < 300000 && !/(matches|does not match|ran out of time)/.test(await text())) await pg.waitForTimeout(2000);
    const sd = await text();
    const ok = /matches|ran out of time/.test(sd) && !/does not match/.test(sd);
    if (!ok) fails++;
    console.log(`${ok ? "OK  " : "FAIL"} ${Math.round((Date.now() - t0) / 1000)} s | ${sd.slice(0, 260)}`);
    if (k < BACK) {
      if (await pg.locator("#sdPrev").isDisabled()) break;
      const before = await pg.locator("#sdTitle").innerText();
      await pg.click("#sdPrev");
      const t1 = Date.now();
      while (Date.now() - t1 < 10000 && (await pg.locator("#sdTitle").innerText()) === before) await pg.waitForTimeout(200);
    }
  }
  if (process.env.SHOT) await pg.screenshot({ path: process.env.SHOT, fullPage: true });
  console.log(`pageerrors: ${errs.length}${errs.length ? " " + errs.slice(0, 3).join(" | ") : ""}`);
  await b.close();
  process.exit(fails || errs.length ? 1 : 0);
})();
