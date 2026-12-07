// Plays Hushdice through the real web page in headless Chrome, as a player with a game key, and records the screen.
// It clicks the same buttons a person would: open a table, wait for the house, look at the dice, raise or call, watch the showdown.
// Usage: GAME_KEY=0x... [URL=http://127.0.0.1:8896/] [SEATS=3] [STAKE=100|250] [TABLE=<id to resume>] [OUT=/data/zama-s5/film/raw] node scripts/play-web.cjs
// The key must be a funded SEPOLIA TEST key. Writes OUT/play.log, OUT/shot-*.png and OUT/frames (screen recording, see frames-to-mp4.sh).
const PW = process.env.PLAYWRIGHT || "/data/motion/node_modules/playwright";
const { chromium } = require(PW);
const fs = require("fs");
const URL0 = process.env.URL || "http://127.0.0.1:8896/";
const SEATS = String(process.env.SEATS || 3);
const OUT = process.env.OUT || "/data/zama-s5/film/raw";
const MAX_MIN = Number(process.env.MAX_MIN || 40);
if (!process.env.GAME_KEY) { console.error("set GAME_KEY (a funded Sepolia test key)"); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });
const L = fs.createWriteStream(`${OUT}/play.log`, { flags: "a" });
const log = (m) => { const s = `${new Date().toISOString()} ${m}`; console.log(s); L.write(s + "\n"); };
let shotN = 0;
(async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROME || "/usr/bin/google-chrome", args: ["--headless=new", "--no-sandbox", "--autoplay-policy=no-user-gesture-required"] });
  const ctx = await b.newContext({ viewport: { width: 430, height: 932 }, deviceScaleFactor: 2 });
  await ctx.addInitScript((k) => { try { localStorage.setItem("hushdice.gamekey.v1", k); } catch {} }, process.env.GAME_KEY);
  const pg = await ctx.newPage();
  // Screen recording without Playwright's own ffmpeg: CDP screencast frames + their times -> OUT/frames, encode later with ffmpeg
  // (scripts/frames-to-mp4.sh). Frames come only when the screen changes, so the concat list keeps the real timing.
  fs.mkdirSync(`${OUT}/frames`, { recursive: true });
  const cdp = await ctx.newCDPSession(pg);
  const times = fs.createWriteStream(`${OUT}/frames/times.txt`, { flags: "a" });
  let fN = 0;
  cdp.on("Page.screencastFrame", async (f) => {
    const name = `f${String(++fN).padStart(6, "0")}.jpg`;
    fs.writeFileSync(`${OUT}/frames/${name}`, Buffer.from(f.data, "base64"));
    times.write(`${name} ${f.metadata.timestamp}\n`);
    await cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 85, everyNthFrame: 1 });
  pg.on("pageerror", (e) => log(`pageerror ${e.message}`));
  const shot = async (name) => { const f = `${OUT}/shot-${String(++shotN).padStart(2, "0")}-${name}.png`; await pg.screenshot({ path: f }); log(`shot ${f}`); };
  const text = async (sel) => (await pg.locator(sel).innerText().catch(() => "")).replace(/\s+/g, " ").trim();
  await pg.goto(process.env.TABLE ? `${URL0}?table=${process.env.TABLE}` : URL0, { waitUntil: "load" });
  await pg.waitForTimeout(5000);
  await shot("start");
  if (!process.env.TABLE) {
    await pg.click(`.pill.seats[data-seats="${SEATS}"]`);
    if (process.env.STAKE) await pg.click(`.pill.stake[data-stake="${process.env.STAKE}"]`);
    await pg.click("#create");
    await pg.waitForSelector("#table:not([hidden])", { timeout: 120000 });
    log(`table opened: ${await text("#tableNo")}`);
    await shot("table-open");
  }
  const t0 = Date.now();
  let lastBid = "", rounds = new Set(), shotsFor = new Set();
  while (Date.now() - t0 < MAX_MIN * 60000) {
    await pg.waitForTimeout(2500);
    const bidline = await text("#bidline"), status = await text("#status"), tno = await text("#tableNo");
    if (bidline !== lastBid) { log(`${tno} | ${bidline} | ${status}`); lastBid = bidline; }
    if (/wins the game|win the game/.test(bidline)) {
      log("GAME OVER");
      // the game-ending call has a showdown too: wait for its dice to be decrypted and recounted (the decryption network can take ~2 min)
      const t1 = Date.now();
      while (Date.now() - t1 < 300000 && !/That was the last call[\s\S]*(matches|does not match)/.test(await text("#showdown"))) await pg.waitForTimeout(3000);
      const sdx = await text("#showdown");
      if (/That was the last call/.test(sdx)) { log(`showdown: ${sdx}`); if (/does not match/.test(sdx)) log("MISMATCH between recount and contract verdict"); }
      else log(`final showdown NOT shown after ${Math.round((Date.now() - t1) / 1000)} s: ${sdx.slice(0, 200)}`);
      await shot("game-over");
      break;
    }
    const sd = await text("#sdTitle");
    if (sd && !shotsFor.has(sd) && /matches|does not match|ran out of time/.test(await text("#showdown"))) {
      shotsFor.add(sd); log(`showdown: ${await text("#showdown")}`); await shot("showdown");
      if (/does not match/.test(await text("#showdown"))) log("MISMATCH between recount and contract verdict");
    }
    if (await pg.locator("#controls").isVisible()) {
      const mine = await pg.locator("#diceMe .die:not(.cupped)").count();
      const r = (await text("#tableNo")) + (await text("#bidline")).slice(0, 0);
      if (!rounds.has(r + bidline) && mine) { rounds.add(r + bidline); await shot("my-turn"); }
      const hasBid = !/No bid yet/.test(bidline);
      try {
      if (hasBid && Math.random() < 0.38) { log("click Liar!"); await pg.click("#liar", { timeout: 8000 }); }
      else {
        const faces = await pg.locator("#faces [data-face]:not([disabled])").all();
        if (!faces.length) { log("no legal raise: Liar!"); await pg.click("#liar", { timeout: 8000 }); continue; }
        await faces[Math.floor(Math.random() * faces.length)].click({ timeout: 8000 });
        if (Math.random() < 0.3 && await pg.locator("#qPlus").isEnabled()) await pg.click("#qPlus");
        log(`click ${await text("#bid")}`); await pg.click("#bid", { timeout: 8000 });
      }
      } catch (e) { log(`control not ready (${String(e.message || e).split("\n")[0].slice(0, 80)}); re-reading`); }
      await pg.waitForTimeout(4000);
    }
  }
  await ctx.close(); await b.close();
  log(`done; frames in ${OUT}/frames (bash scripts/frames-to-mp4.sh ${OUT})`);
})().catch((e) => { log(`FATAL ${e.stack || e}`); process.exit(1); });
