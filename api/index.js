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
  delayMin: 8, delayMax: 20, sessionid: "", username: "", password: "",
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
  qrUrl: "https://www.tiktok.com/login/qrcode?lang=en",
  qrBox: '[data-e2e="qr-code"], [class*="QRCode"], [class*="qr-code"], canvas',
  loginUrl: "https://www.tiktok.com/login/phone-or-email/email?lang=en",
  userInput: 'input[name="username"], input[type="text"]',
  passInput: 'input[type="password"]',
  loginBtn: '[data-e2e="login-button"], button[type="submit"]',
  chatItem: '[data-e2e="chat-list-item"], [data-e2e="chat-item"]',
  input: '[data-e2e="message-input-area"] [contenteditable="true"], [contenteditable="true"]',
};
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a, b) => Math.floor(a + Math.random() * (b - a + 1));

async function login(page, s) {
  await page.goto(SEL.loginUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector(SEL.userInput, { timeout: 15000 });
  await page.click(SEL.userInput);
  await page.keyboard.type(s.username, { delay: rnd(50, 130) });
  await page.click(SEL.passInput);
  await page.keyboard.type(s.password, { delay: rnd(50, 130) });
  await sleep(rnd(500, 1200));
  await page.click(SEL.loginBtn);
  await sleep(8000);
  const stuck = await page.evaluate(() => {
    const t = document.body.innerText.toLowerCase();
    return /captcha|verify|verifikasi|puzzle|drag the slider|too many attempts|maximum number of attempts/.test(t);
  });
  if (stuck) throw new Error("TikTok minta captcha/verifikasi, login otomatis diblokir");
  if (page.url().includes("/login")) throw new Error("login gagal: username/password salah atau diblokir");
}

// Login via QR: kirim gambar QR ke panel lewat stream, lalu tunggu discan dari app TikTok.
async function qrLogin(send) {
  const chromium = (await import("@sparticuz/chromium")).default;
  const puppeteer = (await import("puppeteer-core")).default;
  const browser = await puppeteer.launch({
    args: chromium.args,
    executablePath: await chromium.executablePath(),
    headless: true,
    defaultViewport: { width: 1280, height: 900 },
  });
  try {
    const page = await browser.newPage();
    await page.setUserAgent(UA);
    await page.goto(SEL.qrUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await sleep(5000);
    const shot = async () => {
      const el = await page.$(SEL.qrBox);
      return (el ? await el.screenshot({ encoding: "base64", type: "jpeg", quality: 80 })
                 : await page.screenshot({ encoding: "base64", type: "jpeg", quality: 60 }));
    };
    let last = await shot();
    send({ qr: last });
    const end = Date.now() + 40000;
    while (Date.now() < end) {
      await sleep(3000);
      const c = (await page.cookies("https://www.tiktok.com")).find((x) => x.name === "sessionid");
      if (c) {
        const old = await getSettings();
        await saveSettings({ ...old, sessionid: c.value });
        return { ok: true };
      }
      const cur = await shot().catch(() => last);
      if (cur !== last) { last = cur; send({ qr: cur }); } // QR diperbarui TikTok
    }
    const dbg = await page.screenshot({ encoding: "base64", type: "jpeg", quality: 55 }).catch(() => null);
    if (dbg) send({ debug: dbg });
    return { ok: false, error: "QR tidak discan dalam 40 detik (halaman akhir: " + page.url().slice(0, 80) + ")" };
  } finally {
    await browser.close();
  }
}

// Klik elemen (terdalam) yang teksnya cocok regex. Return teks elemen atau null.
const clickText = (page, re) => page.evaluate((src) => {
  const rx = new RegExp(src, "i");
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const all = [...document.querySelectorAll("button, [role=button], a, li, div, span, p")]
    .filter((e) => vis(e) && rx.test(e.innerText || ""));
  const deepest = all.filter((e) => !all.some((o) => o !== e && e.contains(o)));
  const el = deepest[0];
  if (!el) return null;
  el.click();
  return (el.innerText || "").slice(0, 60);
}, re);
const pageText = (page) => page.evaluate(() => document.body.innerText.toLowerCase());
const snap = (page, q = 55) => page.screenshot({ encoding: "base64", type: "jpeg", quality: q }).catch(() => null);

// Login username/password + kode verifikasi yang diketik di panel (lewat Redis).
async function passLogin(s, send) {
  if (!(s.username && s.password)) throw new Error("isi username & password lalu simpan dulu");
  await redis(["DEL", "vcode"]);
  const chromium = (await import("@sparticuz/chromium")).default;
  const puppeteer = (await import("puppeteer-core")).default;
  const browser = await puppeteer.launch({
    args: chromium.args, executablePath: await chromium.executablePath(),
    headless: true, defaultViewport: { width: 1280, height: 900 },
  });
  try {
    const page = await browser.newPage();
    await page.setUserAgent(UA);
    send({ info: "membuka halaman login..." });
    await page.goto(SEL.loginUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector(SEL.userInput, { timeout: 15000 });
    await page.click(SEL.userInput);
    await page.keyboard.type(s.username, { delay: rnd(50, 130) });
    await page.click(SEL.passInput);
    await page.keyboard.type(s.password, { delay: rnd(50, 130) });
    await sleep(rnd(500, 1200));
    await page.click(SEL.loginBtn);
    await sleep(7000);

    const getSession = async () => (await page.cookies("https://www.tiktok.com")).find((x) => x.name === "sessionid");
    const finish = async (c) => { const old = await getSettings(); await saveSettings({ ...old, sessionid: c.value }); return { ok: true }; };
    let c = await getSession(); if (c) return finish(c);

    let t = await pageText(page);
    if (/verify it.s really you|verify your identity|verifikasi/.test(t)) {
      send({ info: "TikTok minta verifikasi, memilih email..." });
      let picked = await clickText(page, "e-?mail|@");
      if (!picked) picked = await clickText(page, "phone|sms|text message|nomor|telepon");
      await sleep(2500);
      await clickText(page, "^\\s*(send code|get code|kirim kode|send)\\s*$"); // kalau ada tombol kirim kode
      await sleep(2500);
      send({ need: "code", shot: await snap(page), info: "Kode dikirim (cek email/SMS). Ketik kodenya di panel." });

      const end = Date.now() + 120000;
      let code = null;
      while (Date.now() < end) { code = await redis(["GET", "vcode"]); if (code) break; await sleep(2000); }
      if (!code) throw new Error("kode verifikasi tidak dimasukkan tepat waktu");
      await redis(["DEL", "vcode"]);

      const inp = await page.$('input[inputmode="numeric"], input[type="tel"], input[maxlength="6"], input[type="text"], input:not([type=hidden]):not([type=password])');
      if (!inp) { send({ debug: await snap(page) }); throw new Error("kolom kode tidak ketemu di halaman verifikasi"); }
      await inp.click();
      await page.keyboard.type(String(code).trim(), { delay: rnd(60, 140) });
      await sleep(600);
      if (!(await clickText(page, "^\\s*(verify|confirm|next|continue|submit|verifikasi|lanjut)\\s*$"))) await page.keyboard.press("Enter");
      await sleep(8000);
      c = await getSession(); if (c) return finish(c);
      t = await pageText(page);
    }
    send({ debug: await snap(page) });
    if (/captcha|puzzle|slider|drag/.test(t)) throw new Error("TikTok minta captcha, tidak bisa otomatis");
    if (/incorrect|wrong|salah|invalid/.test(t)) throw new Error("kode atau password salah");
    throw new Error("login belum berhasil (lihat gambar), URL: " + page.url().slice(0, 80));
  } finally {
    await browser.close();
  }
}

async function runStreak(s, src) {
  if (!s.sessionid && !(s.username && s.password)) throw new Error("belum login: pakai login QR atau isi username/password");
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
    // Sesi hasil login sebelumnya dipakai ulang (otomatis), supaya tidak login tiap hari.
    if (s.sessionid) {
      await page.setCookie({
        name: "sessionid", value: s.sessionid, domain: ".tiktok.com",
        path: "/", httpOnly: true, secure: true,
      });
    }
    await page.goto(SEL.url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await sleep(6000);
    if (page.url().includes("/login")) {
      if (!(s.username && s.password)) throw new Error("sesi habis, login lagi via QR atau isi username/password");
      await login(page, s);
      await page.goto(SEL.url, { waitUntil: "domcontentloaded", timeout: 30000 });
      await sleep(6000);
      if (page.url().includes("/login")) throw new Error("login gagal, sesi tidak terbentuk");
      const c = (await page.cookies("https://www.tiktok.com")).find((x) => x.name === "sessionid");
      if (c) await saveSettings({ ...s, sessionid: c.value });
    }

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
      const { sessionid, password, ...rest } = await getSettings();
      return res.json({ ...rest, hasSession: !!sessionid, hasPassword: !!password });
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
        username: (b.username || "").trim(),
        password: b.password ? b.password : old.password,
        // ganti akun -> buang sesi lama supaya login ulang
        sessionid: (b.username || "").trim() !== old.username ? "" : old.sessionid,
      });
      return res.json({ ok: true });
    }
    if (a === "code" && req.method === "POST") {
      const code = String((req.body || {}).code || "").replace(/\s/g, "");
      if (!code) return res.status(400).json({ error: "kode kosong" });
      await redis(["SET", "vcode", code, "EX", 180]);
      return res.json({ ok: true });
    }
    if (a === "login" && req.method === "POST") {
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      const send = (o) => res.write(JSON.stringify(o) + "\n");
      try { send({ done: await passLogin(await getSettings(), send) }); }
      catch (e) { send({ done: { ok: false, error: e.message } }); }
      return res.end();
    }
    if (a === "qr" && req.method === "POST") {
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      const send = (o) => res.write(JSON.stringify(o) + "\n");
      try { send({ done: await qrLogin(send) }); }
      catch (e) { send({ done: { ok: false, error: e.message } }); }
      return res.end();
    }
    if (a === "logs") return res.json(await getLogs());
    if (a === "run" && req.method === "POST") return res.json(await exec(await getSettings(), "manual"));
    return res.status(404).json({ error: "not found" });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
