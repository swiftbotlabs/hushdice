// Post-deploy check of "Play a round now" on the live page, as a first-time visitor (fresh browser, no key, no wallet).
// It SENDS Sepolia transactions through the page (the gas sponsor's drip, the table, a bid), so only the operator runs it.
// Usage: [URL=https://hushdice.swiftbotlab.workers.dev/] [OUT=/tmp/hushdice-quick] node scripts/quick-check.cjs
// Passes when: every one-click step turns done, the player's five dice show, no page error, and no relayer retry text
// ("not authorized", "retry") ever appears on screen. Writes OUT/quick.log and OUT/q-*.png (390 px wide, like a phone).
const PW = process.env.PLAYWRIGHT || "/data/motion/node_modules/playwright";
const { chromium } = require(PW);
const fs = require("fs");
const URL0 = process.env.URL || "https://hushdice.swiftbotlab.workers.dev/";
const OUT = process.env.OUT || "/tmp/hushdice-quick";
fs.mkdirSync(OUT, { recursive: true });
const L = fs.createWriteStream(`${OUT}/quick.log`, { flags: "a" });
const log = (m) => { const s = `${new Date().toISOString()} ${m}`; console.log(s); L.write(s + "\n"); };
(async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROME || "/usr/bin/google-chrome", args: ["--headless=new", "--no-sandbox"] });
  const pg = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  const errs = [];
  pg.on("pageerror", (e) => errs.push(String(e)));
  let bad = "";
  const t0 = Date.now();
  const secs = () => ((Date.now() - t0) / 1000).toFixed(1);
  await pg.goto(URL0);
  await pg.click("#quickPlay");
  log("clicked Play a round now");
  const seen = new Set();
  let ok = false;
  for (let i = 0; i < 300; i++) {
    await pg.waitForTimeout(1000);
    const steps = await pg.evaluate(() => [...document.querySelectorAll("#quick li")].map((l) => [l.dataset.q, l.className, l.innerText.replace(/\s+/g, " ")]));
    for (const [id, cls, text] of steps) { const k = `${id}:${cls}`; if (!seen.has(k) && cls) { seen.add(k); log(`${secs()} s  ${id} ${cls}: ${text}`); } }
    const screen = await pg.evaluate(() => document.body.innerText);
    if (/not authori[sz]ed|retry|retries/i.test(screen.replace(/Activity[\s\S]*$/, ""))) { bad = "relayer retry text on screen"; break; }
    if (steps.some(([, cls]) => cls === "fail")) { bad = "a step failed"; break; }
    const dice = await pg.locator("#diceMe .die:not(.cupped)").count();
    if (steps.length && steps.every(([, cls]) => cls === "done") && dice > 0) { ok = true; break; }
  }
  await pg.screenshot({ path: `${OUT}/q-dice.png`, fullPage: false });
  log(`result: ${ok ? "PASS" : "FAIL"} after ${secs()} s${bad ? ` (${bad})` : ""}; page errors: ${errs.length ? errs.slice(0, 3).join(" | ") : "none"}`);
  if (ok) {
    // one move, to prove the controls work: the cheapest legal bid if it is our turn, then a minute to watch the house answer
    const bid = pg.locator("#bid");
    if (await bid.isVisible()) { await bid.click(); log(`${secs()} s  bid sent: ${await bid.innerText()}`); }
    await pg.waitForTimeout(60000);
    await pg.screenshot({ path: `${OUT}/q-after.png`, fullPage: true });
    log(`${secs()} s  table: ${(await pg.locator("#tableNo").innerText())} · ${(await pg.locator("#bidline").innerText()).replace(/\s+/g, " ")} · ${(await pg.locator("#status").innerText())}`);
  }
  await b.close();
  process.exit(ok && !errs.length ? 0 : 1);
})();
