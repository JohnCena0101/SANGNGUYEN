#!/usr/bin/env node
// cf-bypass.mjs — Cloudflare Managed Challenge / Turnstile / JS Challenge solver (2026 stack)
//
// Stack:
//   puppeteer-real-browser  -> real Chrome + rebrowser patches (no Runtime.Enable / CDP leak), built-in Turnstile click
//   fingerprint-generator   -> coherent Chrome/Win fingerprint (UA, navigator, WebGL, canvas, timezone, ...)
//   fingerprint-injector    -> applies it on every new document before page scripts run
//
// Install:
//   npm i puppeteer-real-browser fingerprint-generator fingerprint-injector
//   npx puppeteer browsers install chrome@stable
//   # Linux server:
//   sudo apt-get install -y xvfb libnss3 libatk-bridge2.0-0 libx11-xcb1 libxcomposite1 \
//     libxcursor1 libxdamage1 libxi6 libxtst6 libxrandr2 libgbm1 libasound2 libpangocairo-1.0-0
//
// Run once (CLI):
//   xvfb-run -a node cf-bypass.mjs "https://target.tld" proxies.txt --head true --auth true
//
// Import:
//   import { getClearance } from './cf-bypass.mjs';
//   const c = await getClearance('https://target.tld', { proxy: '1.2.3.4:8080:user:pass' });
//   // c.cookieHeader + c.userAgent + c.proxy -> exactly what the flooder wants
//   //   (--cookie, --agent, and the same exit IP)

import { connect } from 'puppeteer-real-browser';
import { FingerprintGenerator } from 'fingerprint-generator';
import { FingerprintInjector } from 'fingerprint-injector';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import timers from 'node:timers/promises';

const CHALLENGE_TITLE = [
  'just a moment', 'attention required', 'security check', 'one more step',
  'checking your browser', 'please stand by', 'ddos-guard', 'verify you are human',
];
const CHALLENGE_TEXT = [
  'verify you are human', 'checking your browser', 'just a moment',
  'enable javascript and cookies', 'security check', 'ddos-guard',
  'checking if the site connection is secure', 'please stand by',
];
const WIDGET_SELECTOR = [
  '#challenge-stage', '#cf-challenge-running', '#challenge-form',
  '.cf-turnstile', 'iframe[src*="challenges.cloudflare.com"]',
].join(', ');

export function parseProxy(raw) {
  if (!raw) return null;
  const line = String(raw).trim();
  if (!line) return null;
  const p = line.split(':');
  if (p.length >= 4) {
    return { host: p[0], port: parseInt(p[1], 10), username: p[2], password: p[3] };
  }
  return { host: p[0], port: parseInt(p[1], 10) };
}

function pickHeaders(fp) {
  const headers = fp?.headers || {};
  const find = (name) => {
    const k = Object.keys(headers).find((x) => x.toLowerCase() === name.toLowerCase());
    return k ? headers[k] : undefined;
  };
  const ua =
    find('user-agent') ||
    fp?.fingerprint?.navigator?.userAgent ||
    '';
  const languages = fp?.fingerprint?.navigator?.languages || ['en-US', 'en'];
  const lang = find('accept-language') || languages.join(',');
  return { ua, lang };
}

async function readState(page) {
  try {
    return await page.evaluate(
      (titles, texts, widgetSel) => {
        const title = document.title || '';
        const tl = title.toLowerCase();
        const body = (document.body?.innerText || '').slice(0, 1500).toLowerCase();
        return {
          title,
          href: location.href,
          titleHit: titles.some((s) => tl.includes(s)),
          textHit: texts.some((s) => body.includes(s)),
          urlHit: /\/cdn-cgi\/(challenge-platform|challenge|bot)/.test(location.href),
          widget: !!document.querySelector(widgetSel),
        };
      },
      CHALLENGE_TITLE,
      CHALLENGE_TEXT,
      WIDGET_SELECTOR,
    );
  } catch {
    return null; // document mid-navigation
  }
}

// Human-shaped click on the Turnstile checkbox: approach in steps, tiny hover pause, press, release.
async function clickTurnstile(page) {
  const box = await (async () => {
    const el = await page.$('iframe[src*="challenges.cloudflare.com"]').catch(() => null);
    if (!el) return null;
    return el.boundingBox().catch(() => null);
  })();

  if (box && box.width > 0 && box.height > 0) {
    // The checkbox sits inside the widget's left gutter, vertically centred.
    const x = box.x + Math.min(30, Math.max(12, box.width * 0.12));
    const y = box.y + box.height / 2;
    await page.mouse.move(x - 120, y - 40, { steps: 8 });
    await timers.setTimeout(120);
    await page.mouse.move(x, y, { steps: 14 });
    await timers.setTimeout(80);
    await page.mouse.down();
    await timers.setTimeout(60);
    await page.mouse.up();
    return true;
  }

  // Fallback: element inside the challenges.cloudflare.com frame directly.
  for (const frame of page.frames()) {
    if (!/challenges\.cloudflare\.com/i.test(frame.url())) continue;
    try {
      const el = await frame.$('input[type="checkbox"], .ctp-checkbox-label, label');
      if (!el) continue;
      const b = await el.boundingBox();
      if (!b || !b.width || !b.height) continue;
      await page.mouse.move(b.x + b.width / 2 - 60, b.y + b.height / 2 - 20, { steps: 6 });
      await timers.setTimeout(90);
      await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
      return true;
    } catch {
      /* try next frame */
    }
  }
  return false;
}

async function waitForClearance(page, { timeout, debug }) {
  const deadline = Date.now() + timeout;
  let clicks = 0;
  let lastTitle = '';

  while (Date.now() < deadline) {
    const state = await readState(page);

    if (state) {
      const cookies = await page.cookies().catch(() => []);
      const hasClearance = cookies.some((c) => c.name === 'cf_clearance');
      const challenged = state.titleHit || state.textHit || state.urlHit || state.widget;
      const settled = !!state.title && !challenged;

      if (settled) {
        if (hasClearance) await timers.setTimeout(400); // let Set-Cookie flush
        return { ok: true, state, hasClearance };
      }

      if (challenged && state.widget && clicks < 12) {
        const clicked = await clickTurnstile(page).catch(() => false);
        if (clicked) clicks++;
      }

      if (debug && state.title !== lastTitle) {
        lastTitle = state.title;
        const ts = new Date().toTimeString().slice(0, 8);
        console.log(
          `[cf ${ts}] title="${state.title.replace(/\s+/g, ' ').slice(0, 60)}" widget=${state.widget} urlHit=${state.urlHit} clicks=${clicks}`,
        );
      }
    }

    await timers.setTimeout(1500);
  }

  return { ok: false, reason: `timeout after ${timeout}ms` };
}

export async function getClearance(target, opts = {}) {
  const {
    proxy = null,
    headless = false,
    timeout = 120_000,
    debug = true,
    userAgent = null,
    viewport = { width: 1920, height: 1080 },
  } = opts;

  const generator = new FingerprintGenerator({
    devices: ['desktop'],
    operatingSystems: ['windows'],
    browsers: ['chrome'],
  });
  const fp = generator.getFingerprint(userAgent ? { userAgent } : undefined);
  const { ua, lang } = pickHeaders(fp);
  const injector = new FingerprintInjector();

  const args = [
    '--disable-blink-features=AutomationControlled',
    '--lang=en-US,en',
    '--window-size=1920,1080',
    '--start-maximized',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (process.platform === 'linux' && process.getuid?.() === 0) args.push('--no-sandbox');

  let browser;
  let page;
  try {
    const res = await connect({
      turnstile: true,
      headless,
      args,
      customConfig: process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {},
      connectOption: { defaultViewport: viewport },
      ignoreAllFlags: false,
      proxy: proxy || undefined,
    });
    browser = res.browser;
    page = res.page;

    await injector.attachFingerprintToPuppeteer(page, fp);
    await page.setUserAgent(ua);
    await page.setExtraHTTPHeaders({ 'Accept-Language': lang });

    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    const result = await waitForClearance(page, { timeout, debug });
    const cookies = await page.cookies().catch(() => []);
    const clearance = cookies.find((c) => c.name === 'cf_clearance');
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');

    return {
      ok: result.ok,
      reason: result.reason || null,
      target,
      url: page.url(),
      userAgent: ua,
      acceptLanguage: lang,
      cf_clearance: clearance?.value || null,
      cookies,
      cookieHeader,
      proxy,
    };
  } finally {
    if (page) await page.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
}

// ---------------- CLI ----------------
function flag(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function cli() {
  const target = process.argv[2];
  if (!target || !/^https:\/\//.test(target)) {
    console.error('Usage: node cf-bypass.mjs "https://target.tld" [proxies.txt] [--head true] [--auth true] [--timeout 120000] [--tries 10] [--save clearance.json]');
    process.exit(1);
  }

  const arg3 = process.argv[3];
  const proxyFile = arg3 && !arg3.startsWith('--') ? arg3 : null;
  let pool = [];
  if (proxyFile && fs.existsSync(proxyFile)) {
    const lines = fs.readFileSync(proxyFile, 'utf8').replace(/\r/g, '').split('\n').filter((l) => l.trim());
    pool = lines.map((l) => parseProxy(l)).filter(Boolean);
  }

  const auth = flag('--auth') === 'true';
  const tries = parseInt(flag('--tries') || '1', 10);
  const headless = flag('--head') === 'true';
  const timeout = parseInt(flag('--timeout') || '120000', 10);
  const candidates = pool.length ? shuffle(pool).slice(0, Math.max(1, tries)) : [null];

  let result = null;
  for (let i = 0; i < candidates.length; i++) {
    const chosen = candidates[i];
    const proxy = chosen && !auth ? { host: chosen.host, port: chosen.port } : chosen;
    console.log(`\n[try ${i + 1}/${candidates.length}] proxy=${chosen ? `${chosen.host}:${chosen.port}` : 'direct'}`);
    try {
      result = await getClearance(target, { proxy, headless, timeout, debug: true });
    } catch (err) {
      console.log(`[try ${i + 1}/${candidates.length}] error: ${err?.message || err}`);
      continue;
    }
    if (result.ok) break;
    console.log(`[try ${i + 1}/${candidates.length}] failed: ${result.reason}`);
  }

  if (!result) {
    console.error('all attempts errored out');
    process.exit(2);
  }

  console.log('\n=== RESULT ===');
  console.log(JSON.stringify({
    ok: result.ok,
    reason: result.reason,
    url: result.url,
    userAgent: result.userAgent,
    cf_clearance: result.cf_clearance,
    cookieHeader: result.cookieHeader,
    proxy: result.proxy,
  }, null, 2));

  if (flag('--save')) {
    fs.writeFileSync(flag('--save'), JSON.stringify(result, null, 2));
    console.log(`saved -> ${flag('--save')}`);
  }
  process.exit(result.ok ? 0 : 2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli();
}
