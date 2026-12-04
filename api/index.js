// Satu file untuk semua endpoint: /api?a=settings | run | logs | cron
const RURL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const RTOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

async function redis(cmd) {
  const x = await fetch(RURL, {
    method: "POST",
    headers: { Authorization: `Bearer ${RTOKEN}` },
    body: JSON.stringify(cmd),
  });
  const j = await x.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

const DEFAULTS = {
  enabled: true, dryRun: false, randomPick: true,
  targets: [], messages: ["🔥", "streak jangan putus 🔥"],
  delayMin: 8, delayMax: 20, sessionid: "",
};
const getSettings = async () => {
  const raw = await redis(["GET", "settings"]);
  return { ...DEFAULTS, ...(raw ? JSON.parse(raw) : {}) };
};
const saveSettings = (s) => redis(["SET", "settings", JSON.stringify(s)]);
const addLog = async (e) => {
  await redis(["LPUSH", "logs", JSON.stringify({ t: Date.now(), ...e })]);
  await redis(["LTRIM", "logs", 0, 99]);
};
const getLogs = async () => (await redis(["LRANGE", "logs", 0, 49])).map((x) => JSON.parse(x));

// ---- Bot. Semua selector TikTok ada di SEL; edit di sini kalau UI TikTok berubah ----
const SEL = {
  url: "https://www.tiktok.com/messages?lang=en",
  chatItem: '[data-e2e="chat-list-item"], [data-e2e="chat-item"]',
  input: '[data-e2e="message-input-area"] [contenteditable="true"], [contenteditable="true"]',
};
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a, b) => Math.floor(a + Math.random() * (b - a + 1));

async function runStreak(s, src) {
  if (!s.sessionid) throw new Error("sessionid belum diisi");
  if (!s.targets.length) throw new Error("daftar target kosong");
  if (!s.messages.length) throw new Error("daftar pesan kosong");

  const chromium = (await import("@sparticuz/chromium")).default;
  const puppeteer = (await import("puppeteer-core")).default;
  const browser = await puppeteer.launch({
    args: chromium.args,
    executablePath: await chromium.executablePath(),
    headless: true,
    defaultViewport: { width: 1280, height: 900 },
  });
  const results = [];
  try {
    const page = await browser.newPage();
    await page.setUserAgent(UA);
    await page.setCookie({
      name: "sessionid", value: s.sessionid, domain: ".tiktok.com",
      path: "/", httpOnly: true, secure: true,
    });
    await page.goto(SEL.url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await sleep(6000);
    if (page.url().includes("/login")) throw new Error("sessionid expired / tidak valid");

    let i = 0;
    for (const target of s.targets) {
      const msg = s.randomPick ? s.messages[rnd(0, s.messages.length - 1)] : s.messages[i % s.messages.length];
      i++;
      let r;
      try {
        const opened = await page.evaluate((sel, name) => {
          const el = [...document.querySelectorAll(sel)].find((e) => e.innerText.toLowerCase().includes(name.toLowerCase()));
          if (el) { el.click(); return true; }
          return false;
        }, SEL.chatItem, target);
        if (!opened) throw new Error("chat tidak ketemu di inbox");
        await sleep(2500);
        if (s.dryRun) {
          r = { target, ok: true, note: `uji: chat dibuka, pesan "${msg}" tidak dikirim` };
        } else {
          await page.waitForSelector(SEL.input, { timeout: 10000 });
          await page.click(SEL.input);
          await page.keyboard.type(msg, { delay: rnd(40, 120) });
          await sleep(rnd(500, 1200));
          await page.keyboard.press("Enter");
          await sleep(2000);
          r = { target, ok: true, note: `terkirim: "${msg}"` };
        }
      } catch (e) {
        r = { target, ok: false, note: e.message };
      }
      results.push(r);
      await addLog({ ...r, src });
      await sleep(rnd(s.delayMin, Math.max(s.delayMin, s.delayMax)) * 1000);
    }
  } finally {
    await browser.close();
  }
  return results;
}

async function exec(s, src) {
  try {
    return { ok: true, results: await runStreak(s, src) };
  } catch (e) {
    await addLog({ target: "-", ok: false, note: e.message, src });
    return { ok: false, error: e.message };
  }
}

module.exports = async (req, res) => {
  const a = req.query.a;
  const admin = !!process.env.ADMIN_PASSWORD && req.headers["x-admin-password"] === process.env.ADMIN_PASSWORD;
  const cron = !!process.env.CRON_SECRET && req.headers.authorization === `Bearer ${process.env.CRON_SECRET}`;
  try {
    if (a === "cron") {
      if (!cron) return res.status(401).json({ error: "unauthorized" });
      const s = await getSettings();
      if (!s.enabled) return res.json({ skipped: "nonaktif" });
      return res.json(await exec(s, "jadwal"));
    }
    if (!admin) return res.status(401).json({ error: "unauthorized" });

    if (a === "settings" && req.method === "GET") {
      const { sessionid, ...rest } = await getSettings();
      return res.json({ ...rest, hasSession: !!sessionid });
    }
    if (a === "settings" && req.method === "POST") {
      const b = req.body || {};
      const old = await getSettings();
      await saveSettings({
        enabled: !!b.enabled, dryRun: !!b.dryRun, randomPick: !!b.randomPick,
        targets: (b.targets || []).map((x) => x.trim()).filter(Boolean),
        messages: (b.messages || []).map((x) => x.trim()).filter(Boolean),
        delayMin: Math.max(3, Number(b.delayMin) || 8),
        delayMax: Math.max(3, Number(b.delayMax) || 20),
        sessionid: b.sessionid ? b.sessionid.trim() : old.sessionid,
      });
      return res.json({ ok: true });
    }
    if (a === "logs") return res.json(await getLogs());
    if (a === "run" && req.method === "POST") return res.json(await exec(await getSettings(), "manual"));
    return res.status(404).json({ error: "not found" });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
  
