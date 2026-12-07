// Read-only, no wallet, sends nothing: watch a live table signed out and log every showdown the page shows, in order.
// Usage: [URL=https://apps.swiftbotlab.workers.dev/hushdice/] TABLE=2 [MINUTES=15] node scripts/watch-live.cjs
// Each line: the round in the title, the bid, what the table held, the verdict. Compare with check-showdown (Earlier/Later) afterwards.
const { chromium } = require(process.env.PLAYWRIGHT || "/data/motion/node_modules/playwright");
const URL0 = process.env.URL || "https://apps.swiftbotlab.workers.dev/hushdice/";
const TABLE = process.env.TABLE || "2", MIN = Number(process.env.MINUTES || 15);
(async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROME || "/usr/bin/google-chrome", args: ["--headless=new", "--no-sandbox"] });
  const pg = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  const errs = []; pg.on("pageerror", (e) => errs.push(e.message));
  await pg.goto(`${URL0}?table=${TABLE}`, { waitUntil: "load" });
  const t0 = Date.now(); const seen = [];
  while (Date.now() - t0 < MIN * 60000) {
    await pg.waitForTimeout(1500);
    const sd = (await pg.locator("#showdown").innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    if (!/matches|does not match|ran out of time/.test(sd)) continue;
    const title = (sd.match(/Round \d+/) || ["?"])[0];
    const line = `${title} | ${(sd.match(/bid at least \d+/) || [""])[0]} | ${(sd.match(/held \d+/) || [""])[0]} | ${(sd.match(/The bid was (good|a bluff)|ran out of time/) || [""])[0]} | ${/does not match/.test(sd) ? "MISMATCH" : "matches"}`;
    if (seen[seen.length - 1] !== line) { seen.push(line); console.log(`${new Date().toISOString()} ${line}`); }
    if (/wins the game|last call/.test(sd) && Date.now() - t0 > 60000) break;
  }
  const nums = seen.map((l) => Number((l.match(/Round (\d+)/) || [])[1]));
  const gaps = nums.slice(1).filter((n, i) => n !== nums[i] + 1);
  console.log(`shown ${seen.length} showdowns; out of order or skipped: ${gaps.length}; pageerrors: ${errs.length}`);
  await b.close(); process.exit(gaps.length || errs.length ? 1 : 0);
})();
