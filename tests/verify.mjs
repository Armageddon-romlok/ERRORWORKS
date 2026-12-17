/**
 * ERRORWORKS — Automated Black-Box Acceptance & Performance Verification Suite
 *
 * Usage:
 *   node tests/verify.mjs
 *   (Resolves Playwright from NODE_PATH, local node_modules, npm global root, or npx cache)
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKSPACE_DIR = path.resolve(__dirname, '..');
const INDEX_HTML = path.join(WORKSPACE_DIR, 'index.html');
const SCREENSHOT_DIR = path.join(__dirname, 'screenshots');

// ---------------------------------------------------------------------------
// Playwright Resolution (zero repo node_modules needed)
// ---------------------------------------------------------------------------
function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = [];

  if (process.env.NODE_PATH) {
    for (const dir of process.env.NODE_PATH.split(path.delimiter)) {
      if (dir) candidates.push(path.join(dir, 'playwright'));
    }
  }
  candidates.push('playwright');

  const localAppData = process.env.LOCALAPPDATA || '';
  if (localAppData) {
    const npxRoot = path.join(localAppData, 'npm-cache', '_npx');
    if (fs.existsSync(npxRoot)) {
      for (const entry of fs.readdirSync(npxRoot)) {
        candidates.push(path.join(npxRoot, entry, 'node_modules', 'playwright'));
      }
    }
  }
  const appData = process.env.APPDATA || '';
  if (appData) {
    candidates.push(path.join(appData, 'npm', 'node_modules', 'playwright'));
  }

  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      // try next
    }
  }
  throw new Error('Could not locate Playwright module. Install or set NODE_PATH.');
}

const { chromium } = loadPlaywright();

// ---------------------------------------------------------------------------
// Minimal Synthetic PNG Builder (for upload / drag-and-drop tests)
// ---------------------------------------------------------------------------
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeTestPng(width = 128, height = 96) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < width; x++) {
      const idx = rowStart + 1 + x * 4;
      const checker = ((x >> 4) + (y >> 4)) & 1;
      raw[idx] = Math.round((x / width) * 255);
      raw[idx + 1] = Math.round((y / height) * 255);
      raw[idx + 2] = checker ? 220 : 40;
      raw[idx + 3] = 255;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function parsePngDimensions(buf) {
  assert.ok(buf.length >= 24, 'PNG buffer too short');
  assert.deepEqual(buf.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), 'Invalid PNG signature');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

// ---------------------------------------------------------------------------
// Embedded Static HTTP Server
// ---------------------------------------------------------------------------
function startStaticServer(rootDir) {
  const mimeMap = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
  };
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
      const fullPath = path.resolve(rootDir, rel);
      if (!fullPath.startsWith(rootDir)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
      fs.createReadStream(fullPath).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/index.html` });
    });
  });
}

// ---------------------------------------------------------------------------
// Canvas & Download Helpers
// ---------------------------------------------------------------------------
async function readCanvasSignature(page, testId = 'main-canvas') {
  return page.evaluate((tid) => {
    const canvas = document.querySelector(`[data-testid="${tid}"]`);
    if (!canvas) return null;
    const w = canvas.width;
    const h = canvas.height;
    if (w === 0 || h === 0) return { width: w, height: h, nonBlank: false, hash: '0' };

    const scratch = document.createElement('canvas');
    scratch.width = Math.min(w, 160);
    scratch.height = Math.min(h, 120);
    const ctx = scratch.getContext('2d');
    ctx.drawImage(canvas, 0, 0, scratch.width, scratch.height);
    const data = ctx.getImageData(0, 0, scratch.width, scratch.height).data;

    let hash = 2166136261;
    let nonZeroAlpha = 0;
    const seen = new Set();
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];
      if (a > 0) nonZeroAlpha++;
      const packed = (r << 16) | (g << 8) | b;
      if (seen.size < 16) seen.add(packed);
      hash ^= r; hash = Math.imul(hash, 16777619);
      hash ^= g; hash = Math.imul(hash, 16777619);
      hash ^= b; hash = Math.imul(hash, 16777619);
    }
    return {
      width: w,
      height: h,
      nonBlank: nonZeroAlpha > 0 && seen.size >= 2,
      distinctSampleColors: seen.size,
      hash: (hash >>> 0).toString(16),
    };
  }, testId);
}

async function waitFrames(page, count = 2) {
  await page.evaluate(
    (n) => new Promise((resolve) => {
      let rem = n;
      const step = () => (--rem <= 0 ? resolve() : requestAnimationFrame(step));
      requestAnimationFrame(step);
    }),
    count
  );
}

async function captureDownloadBuffer(page, triggerFn) {
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 20000 }),
    triggerFn(),
  ]);
  const dlPath = await download.path();
  assert.ok(dlPath, 'Download path was null');
  const buf = fs.readFileSync(dlPath);
  return { filename: download.suggestedFilename(), buffer: buf };
}

async function assertViewportFits(page, label) {
  const dims = await page.evaluate(() => ({
    scrollW: document.documentElement.scrollWidth,
    innerW: window.innerWidth,
    scrollH: document.documentElement.scrollHeight,
    innerH: window.innerHeight,
  }));
  assert.ok(
    dims.scrollW <= dims.innerW,
    `${label}: horizontal overflow detected (scrollWidth=${dims.scrollW} > innerWidth=${dims.innerW})`
  );
  assert.ok(
    dims.scrollH <= dims.innerH,
    `${label}: vertical overflow detected (scrollHeight=${dims.scrollH} > innerHeight=${dims.innerH})`
  );
}

async function setRangeValue(page, testId, value) {
  const loc = page.getByTestId(testId);
  await loc.waitFor({ state: 'visible' });
  await loc.evaluate((el, val) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, String(val));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
}

function attachErrorCollectors(page, label) {
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(`[${label} pageerror] ${err.stack || err.message}`);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(`[${label} console.error] ${msg.text()}`);
    }
  });
  return { pageErrors, consoleErrors };
}

// ---------------------------------------------------------------------------
// Main Verification Runner
// ---------------------------------------------------------------------------
async function main() {
  if (!fs.existsSync(INDEX_HTML)) {
    throw new Error(`Missing deliverable: ${INDEX_HTML}`);
  }
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  const results = [];
  const logPass = (name, detail = '') => {
    const line = `[PASS] ${name}${detail ? ` — ${detail}` : ''}`;
    console.log(line);
    results.push({ name, status: 'PASS', detail });
  };

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
    ],
  });

  const { server, url: httpUrl } = await startStaticServer(WORKSPACE_DIR);
  const fileUrl = pathToFileURL(INDEX_HTML).href;

  try {
    // =========================================================================
    // 1. Smoke Check: file:// load (Online Google Fonts + True Offline mode)
    // =========================================================================
    {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      const { pageErrors, consoleErrors } = attachErrorCollectors(page, 'file://');

      await page.goto(fileUrl, { waitUntil: 'load' });
      await page.getByTestId('main-canvas').waitFor({ state: 'visible' });
      await page.waitForFunction(() => typeof window.__ERRORWORKS_DEBUG__ === 'function');
      await page.waitForTimeout(350);

      const fontLinkHref = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="google-fonts-link"]');
        return el ? el.getAttribute('href') : null;
      });
      assert.ok(
        fontLinkHref && fontLinkHref.includes('IBM+Plex+Mono'),
        `Expected non-blocking Google Fonts link on file:// when online, got ${fontLinkHref}`
      );

      const sig = await readCanvasSignature(page);
      assert.ok(sig && sig.nonBlank, `file:// main-canvas should be non-blank, got ${JSON.stringify(sig)}`);
      await assertViewportFits(page, 'file:// 1440x900');

      assert.equal(pageErrors.length, 0, `file:// pageerrors:\n${pageErrors.join('\n')}`);
      assert.equal(consoleErrors.length, 0, `file:// console.errors:\n${consoleErrors.join('\n')}`);
      logPass('file:// online boot + Google Fonts link', `canvas ${sig.width}x${sig.height}, hash=${sig.hash}`);
      await context.close();
    }

    {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, offline: true });
      const page = await context.newPage();
      const { pageErrors, consoleErrors } = attachErrorCollectors(page, 'file://-offline');

      const t0 = Date.now();
      await page.goto(fileUrl, { waitUntil: 'load' });
      const loadElapsed = Date.now() - t0;
      assert.ok(loadElapsed < 5000, `Offline file:// stalled during load (${loadElapsed}ms)`);
      await page.getByTestId('main-canvas').waitFor({ state: 'visible' });
      await page.waitForFunction(() => typeof window.__ERRORWORKS_DEBUG__ === 'function');
      await page.waitForTimeout(200);

      const fontLinkCount = await page.locator('[data-testid="google-fonts-link"]').count();
      assert.equal(fontLinkCount, 0, 'Offline file:// should not inject external Google Fonts request');
      const sig = await readCanvasSignature(page);
      assert.ok(sig && sig.nonBlank, 'Offline file:// main-canvas should be non-blank');
      assert.equal(pageErrors.length, 0, `file:// offline pageerrors:\n${pageErrors.join('\n')}`);
      assert.equal(consoleErrors.length, 0, `file:// offline console.errors:\n${consoleErrors.join('\n')}`);
      logPass('file:// true offline boot (no stall, 0 errors)', `${loadElapsed}ms`);
      await context.close();
    }

    // =========================================================================
    // 2. Compact Viewport Screenshot & Fit Check (1280x800)
    // =========================================================================
    {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const { pageErrors, consoleErrors } = attachErrorCollectors(page, '1280x800');

      await page.goto(httpUrl, { waitUntil: 'load' });
      await page.getByTestId('main-canvas').waitFor({ state: 'visible' });
      await page.waitForFunction(() => typeof window.__ERRORWORKS_DEBUG__ === 'function');
      await page.waitForTimeout(350);

      await assertViewportFits(page, 'HTTP 1280x800');
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'compact-1280x800.png') });

      assert.equal(pageErrors.length, 0, `1280x800 pageerrors:\n${pageErrors.join('\n')}`);
      assert.equal(consoleErrors.length, 0, `1280x800 console.errors:\n${consoleErrors.join('\n')}`);
      logPass('Compact 1280x800 layout & screenshot');
      await context.close();
    }

    // =========================================================================
    // 3. Full Functional, Export & Performance Suite (HTTP 1440x900)
    // =========================================================================
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      acceptDownloads: true,
    });
    const page = await context.newPage();
    const { pageErrors, consoleErrors } = attachErrorCollectors(page, 'HTTP-1440x900');

    await page.goto(httpUrl, { waitUntil: 'load' });
    await page.getByTestId('main-canvas').waitFor({ state: 'visible' });
    await page.waitForFunction(() => typeof window.__ERRORWORKS_DEBUG__ === 'function');
    await page.waitForTimeout(400);

    // Pause timeline initially for deterministic still-state diffs when switching params
    const initSig = await readCanvasSignature(page);
    assert.ok(initSig && initSig.nonBlank, 'HTTP main-canvas should be non-blank on first load');
    await assertViewportFits(page, 'HTTP 1440x900');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'default-1440x900.png') });
    logPass('HTTP 1440x900 initial render & screenshot', `hash=${initSig.hash}`);

    // -------------------------------------------------------------------------
    // Zone 1: Header Bar (import, gallery, presets + JSON, export..., menu)
    // -------------------------------------------------------------------------
    const brandText = await page.getByTestId('brand-logo').innerText();
    assert.match(brandText, /ERRORWORKS/i);

    // Pause playback before comparing static gallery samples
    const playBtn = page.getByTestId('btn-play-pause');
    if (await playBtn.isVisible()) {
      const label = (await playBtn.innerText()).toLowerCase();
      if (label.includes('pause')) await playBtn.click();
    }

    // Gallery: all 4 samples
    const galleryIds = [
      'gallery-item-anime',
      'gallery-item-portrait',
      'gallery-item-sphere',
      'gallery-item-loop',
    ];
    const galleryHashes = new Set();
    for (const gid of galleryIds) {
      await page.getByTestId('btn-gallery').click();
      await page.getByTestId('popover-gallery').waitFor({ state: 'visible' });
      await page.getByTestId(gid).click();
      await page.waitForTimeout(120);
      const s = await readCanvasSignature(page);
      assert.ok(s.nonBlank, `Gallery ${gid} rendered blank`);
      galleryHashes.add(s.hash);
    }
    assert.ok(galleryHashes.size >= 3, `Expected distinct renders across 4 gallery items, got ${galleryHashes.size}`);
    logPass('Zone 1 gallery (all 4 samples)', `${galleryHashes.size} distinct renders`);

    // Import PNG upload
    const testPng = makeTestPng(128, 96);
    await page.getByTestId('file-input').setInputFiles({
      name: 'test-upload.png',
      mimeType: 'image/png',
      buffer: testPng,
    });
    await page.waitForTimeout(150);
    const fname = await page.getByTestId('header-filename').innerText();
    const fdims = await page.getByTestId('header-dimensions').innerText();
    assert.match(fname, /test-upload\.png/i);
    assert.match(fdims, /128\s*[×x]\s*96/);
    logPass('Zone 1 import PNG', `${fname} (${fdims})`);

    // Presets: built-ins + Save JSON + Load JSON (valid & malformed)
    await page.getByTestId('btn-presets').click();
    await page.getByTestId('popover-presets').waitFor({ state: 'visible' });
    const presetSlugs = [
      'preset-item-swiss-mono',
      'preset-item-risograph',
      'preset-item-gameboy',
      'preset-item-halftone-zine',
      'preset-item-cyber-ascii',
      'preset-item-newspaper',
    ];
    for (const ps of presetSlugs) {
      await page.getByTestId(ps).waitFor({ state: 'visible' });
    }
    await page.getByTestId('preset-item-gameboy').click();
    await page.waitForTimeout(100);
    const afterPresetDebug = await page.evaluate(() => window.__ERRORWORKS_DEBUG__());

    // Save JSON
    await page.getByTestId('btn-presets').click();
    const exportedJsonDl = await captureDownloadBuffer(page, () =>
      page.getByTestId('btn-preset-export-json').click()
    );
    const parsedPreset = JSON.parse(exportedJsonDl.buffer.toString('utf8'));
    assert.ok(parsedPreset.algoId && Array.isArray(parsedPreset.palette?.colors), 'Exported preset JSON schema invalid');

    // Load valid modified JSON
    const customPreset = structuredClone(parsedPreset);
    customPreset.algoId = 'atkinson';
    customPreset.palette = { name: 'Custom JSON Test', colors: ['#101010', '#D95D39', '#F4F4F2'], mode: 'colour', depth: 3 };
    await page.getByTestId('preset-json-input').setInputFiles({
      name: 'valid-preset.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(customPreset), 'utf8'),
    });
    await page.waitForTimeout(120);
    const afterLoadJson = await page.evaluate(() => window.__ERRORWORKS_DEBUG__());
    assert.equal(afterLoadJson.algoId, 'atkinson', 'Valid Load JSON did not apply algoId');
    assert.equal(afterLoadJson.paletteSize, 3, 'Valid Load JSON did not apply palette colors');

    // Load malformed JSON -> non-blocking status-banner, state intact
    await page.getByTestId('preset-json-input').setInputFiles({
      name: 'corrupt.json',
      mimeType: 'application/json',
      buffer: Buffer.from('{ invalid json !!!', 'utf8'),
    });
    await page.getByTestId('status-banner').waitFor({ state: 'visible' });
    await page.locator('#status-banner-close').click();
    const afterCorrupt = await page.evaluate(() => window.__ERRORWORKS_DEBUG__());
    assert.equal(afterCorrupt.algoId, 'atkinson', 'Corrupt JSON mutated state!');
    logPass('Zone 1 presets (6 built-ins, Save/Load JSON, corrupt guard)', `preset algo=${afterPresetDebug.algoId}`);

    // Menu ≡ & Theme toggle (light -> dark -> light)
    await page.getByTestId('btn-menu').click();
    await page.getByTestId('popover-menu').waitFor({ state: 'visible' });
    const menuItems = page.getByTestId('popover-menu').locator('button');
    const themeBtn = menuItems.filter({ hasText: /theme|dark|light/i }).first();
    await themeBtn.click();
    await page.waitForTimeout(80);
    const isDark = await page.evaluate(() => {
      const t = document.documentElement.getAttribute('data-theme') || document.body.getAttribute('data-theme');
      const bg = getComputedStyle(document.body).backgroundColor;
      return t === 'dark' || bg === 'rgb(20, 20, 20)' || bg === 'rgb(12, 12, 11)';
    });
    assert.ok(isDark, 'Theme toggle did not switch to dark mode');
    await themeBtn.click(); // restore light
    await page.keyboard.press('Escape');
    logPass('Zone 1 menu & theme toggle');

    // Restore Kinetic Loop gallery item (paused) for rich visual tests
    await page.getByTestId('btn-gallery').click();
    await page.getByTestId('gallery-item-loop').click();
    await page.waitForTimeout(120);
    if ((await playBtn.innerText()).toLowerCase().includes('pause')) await playBtn.click();

    // -------------------------------------------------------------------------
    // Zone 2: Left Collapsible Drawer & All 4 Algorithm Categories
    // -------------------------------------------------------------------------
    const drawer = page.getByTestId('algo-drawer');
    const collapsedBox = await drawer.boundingBox();
    assert.ok(collapsedBox && collapsedBox.width <= 36, `Drawer should start collapsed (~26px), got ${collapsedBox?.width}`);

    await page.getByTestId('btn-drawer-toggle').click();
    await page.waitForTimeout(80);
    assert.equal(await drawer.getAttribute('data-open'), 'true');
    const openBox = await drawer.boundingBox();
    assert.ok(openBox && openBox.width >= 200, `Drawer should expand (~230px), got ${openBox?.width}`);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'drawer-open-1440x900.png') });

    // Pin drawer
    await page.getByTestId('btn-drawer-pin').click();
    await page.getByTestId('main-canvas').click({ position: { x: 40, y: 40 } });
    assert.equal(await drawer.getAttribute('data-open'), 'true', 'Pinned drawer collapsed on viewport click');

    // Test algorithms across all 4 categories
    const algoList = [
      'random-threshold',
      'blue-noise',
      'bayer-8',
      'floyd-steinberg',
      'atkinson',
      'dot-grid',
      'ascii-glyph',
    ];
    const algoMainHashes = new Set();
    const algoPrevHashes = new Set();
    for (const algoId of algoList) {
      const btn = page.getByTestId(`algo-item-${algoId}`);
      await btn.scrollIntoViewIfNeeded();
      await btn.click();
      await page.waitForTimeout(100);
      assert.equal(await btn.getAttribute('aria-pressed'), 'true', `${algoId} not aria-pressed`);
      const dbg = await page.evaluate(() => window.__ERRORWORKS_DEBUG__());
      assert.equal(dbg.algoId, algoId, `Debug algoId mismatch for ${algoId}`);
      const mainSig = await readCanvasSignature(page, 'main-canvas');
      const prevSig = await readCanvasSignature(page, 'algo-preview-canvas');
      assert.ok(mainSig.nonBlank, `${algoId} rendered blank main-canvas`);
      assert.ok(prevSig.nonBlank, `${algoId} rendered blank algo-preview-canvas`);
      algoMainHashes.add(mainSig.hash);
      algoPrevHashes.add(prevSig.hash);
    }
    assert.ok(algoMainHashes.size >= 5, `Expected distinct renders across algorithms, got ${algoMainHashes.size}`);
    logPass('Zone 2 drawer & 4 algorithm categories', `${algoMainHashes.size} distinct main renders, ${algoPrevHashes.size} previews`);

    // Unpin and collapse drawer for clean canvas interactions
    await page.getByTestId('btn-drawer-pin').click();
    await page.getByTestId('btn-drawer-collapse').click();

    // -------------------------------------------------------------------------
    // Zone 3: Center Viewport (Zoom, Pan, Before/After, Loupe, Drag & Drop)
    // -------------------------------------------------------------------------
    const canvasBox = await page.getByTestId('main-canvas').boundingBox();
    assert.ok(canvasBox, 'main-canvas boundingBox missing');
    const cx = canvasBox.x + canvasBox.width / 2;
    const cy = canvasBox.y + canvasBox.height / 2;

    // Wheel zoom
    await page.mouse.move(cx, cy);
    await page.mouse.wheel(0, -300);
    await page.waitForTimeout(80);
    const zoomedDbg = await page.evaluate(() => window.__ERRORWORKS_DEBUG__());
    assert.ok(zoomedDbg.zoom > 1.05, `Expected zoom > 1.05 after wheel, got ${zoomedDbg.zoom}`);

    // Space + drag pan
    await page.keyboard.down('Space');
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 40, cy + 25, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up('Space');

    // Reset zoom via footer button
    await page.getByTestId('btn-zoom-reset').click();
    await page.waitForTimeout(80);
    const resetDbg = await page.evaluate(() => window.__ERRORWORKS_DEBUG__());
    assert.ok(Math.abs(resetDbg.zoom - 1) < 0.05, `Expected zoom reset to ~1, got ${resetDbg.zoom}`);

    // Before/After split + drag
    await page.getByTestId('btn-before-after').click();
    await page.getByTestId('before-after-overlay').waitFor({ state: 'visible' });
    const handle = page.getByTestId('before-after-handle');
    const hBox1 = await handle.boundingBox();
    assert.ok(hBox1, 'before-after-handle missing boundingBox');
    await page.mouse.move(hBox1.x + hBox1.width / 2, hBox1.y + hBox1.height / 2);
    await page.mouse.down();
    await page.mouse.move(hBox1.x + 80, hBox1.y + hBox1.height / 2, { steps: 5 });
    await page.mouse.up();
    const hBox2 = await handle.boundingBox();
    assert.ok(hBox2.x > hBox1.x + 20, `Before/after handle did not move on drag (${hBox1.x} -> ${hBox2.x})`);

    // Loupe hover + hex readout + 4x..8x zoom verification
    await page.getByTestId('btn-loupe').click();
    await page.mouse.move(cx - 20, cy - 10);
    await page.getByTestId('loupe-lens').waitFor({ state: 'visible' });
    await page.waitForTimeout(60);
    const loupeText = await page.getByTestId('loupe-lens').innerText();
    assert.match(loupeText, /#[0-9a-f]{6}\s+6x/i, `Loupe missing 6x hex readout, got: ${loupeText}`);

    await page.getByTestId('loupe-zoom-select').selectOption('4');
    await page.mouse.move(cx - 18, cy - 10);
    await page.waitForTimeout(50);
    const loupe4xText = await page.getByTestId('loupe-lens').innerText();
    assert.match(loupe4xText, /#[0-9a-f]{6}\s+4x/i, `Loupe 4x readout mismatch: ${loupe4xText}`);
    const loupe4xHash = await page.evaluate(() => {
      const c = document.getElementById('loupe-canvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let h = 2166136261;
      for (let i = 0; i < d.length; i += 4) { h ^= d[i]; h = Math.imul(h, 16777619); }
      return (h >>> 0).toString(16);
    });

    await page.getByTestId('loupe-zoom-select').selectOption('8');
    await page.mouse.move(cx - 18, cy - 10);
    await page.waitForTimeout(50);
    const loupe8xText = await page.getByTestId('loupe-lens').innerText();
    assert.match(loupe8xText, /#[0-9a-f]{6}\s+8x/i, `Loupe 8x readout mismatch: ${loupe8xText}`);
    const loupe8xHash = await page.evaluate(() => {
      const c = document.getElementById('loupe-canvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let h = 2166136261;
      for (let i = 0; i < d.length; i += 4) { h ^= d[i]; h = Math.imul(h, 16777619); }
      return (h >>> 0).toString(16);
    });
    assert.notEqual(loupe4xHash, loupe8xHash, 'Loupe 4x vs 8x canvas magnification did not change pixels');
    await page.getByTestId('loupe-zoom-select').selectOption('6');

    await page.getByTestId('btn-loupe').click();
    await page.getByTestId('btn-before-after').click();

    // Drag & Drop PNG simulation + unsupported file check
    const pngBytes = Array.from(makeTestPng(64, 64));
    await page.evaluate((bytes) => {
      const vp = document.querySelector('[data-testid="viewport"]');
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(bytes)], 'dropped.png', { type: 'image/png' }));
      vp.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
      vp.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      vp.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    }, pngBytes);
    await page.waitForTimeout(150);
    assert.match(await page.getByTestId('header-filename').innerText(), /dropped\.png/i);

    await page.evaluate(() => {
      const vp = document.querySelector('[data-testid="viewport"]');
      const dt = new DataTransfer();
      dt.items.add(new File(['bad'], 'readme.txt', { type: 'text/plain' }));
      vp.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    await page.getByTestId('status-banner').waitFor({ state: 'visible' });
    await page.locator('#status-banner-close').click();

    // Restore Kinetic Loop (paused)
    await page.getByTestId('btn-gallery').click();
    await page.getByTestId('gallery-item-loop').click();
    await page.waitForTimeout(120);
    if ((await playBtn.innerText()).toLowerCase().includes('pause')) await playBtn.click();
    logPass('Zone 3 viewport (zoom/pan, before-after, loupe, drag-and-drop)');

    // -------------------------------------------------------------------------
    // Zone 4: Inspector (Layers, Protect Zone, Params, Dot Grid, Palette)
    // -------------------------------------------------------------------------
    // 4.1 Layers (with pixel-change assertions)
    await waitFrames(page, 2);
    const sigBeforeLayers = await readCanvasSignature(page);
    await page.getByTestId('btn-add-layer').click();
    await page.getByTestId('menu-add-layer').waitFor({ state: 'visible' });
    await page.getByTestId('add-layer-halftone').click();
    await page.getByTestId('btn-add-layer').click();
    await page.getByTestId('add-layer-duotone').click();
    await waitFrames(page, 2);
    const sigAddedLayers = await readCanvasSignature(page);
    assert.notEqual(sigAddedLayers.hash, sigBeforeLayers.hash, 'Adding layers did not change main-canvas pixels');

    const visBtns = page.locator('[data-testid^="layer-vis-"]');
    assert.ok((await visBtns.count()) >= 2, 'Expected added layer visibility controls');
    await visBtns.first().click(); // toggle visibility off
    await waitFrames(page, 2);
    const sigLayerHidden = await readCanvasSignature(page);
    assert.notEqual(sigLayerHidden.hash, sigAddedLayers.hash, 'Toggling layer visibility did not change pixels');
    await visBtns.first().click(); // toggle visibility back on
    await waitFrames(page, 2);

    const opacitySliders = page.locator('[data-testid^="layer-opacity-"]');
    const firstOpTestId = await opacitySliders.first().getAttribute('data-testid');
    await setRangeValue(page, firstOpTestId, 20);
    await waitFrames(page, 2);
    const sigLayerOpacity = await readCanvasSignature(page);
    assert.notEqual(sigLayerOpacity.hash, sigAddedLayers.hash, 'Changing layer opacity did not change pixels');

    const blendSelects = page.locator('[data-testid^="layer-blend-"]');
    await blendSelects.first().selectOption('difference');
    await waitFrames(page, 2);
    const sigLayerBlend = await readCanvasSignature(page);
    assert.notEqual(sigLayerBlend.hash, sigLayerOpacity.hash, 'Changing layer blend mode did not change pixels');

    const delBtns = page.locator('[data-testid^="layer-del-"]');
    while ((await delBtns.count()) > 0) {
      await delBtns.first().click();
      await page.waitForTimeout(40);
    }
    await waitFrames(page, 2);
    const sigLayersCleared = await readCanvasSignature(page);
    assert.equal(sigLayersCleared.hash, sigBeforeLayers.hash, 'Deleting added layers did not restore base pixels');

    // 4.2 Protect Zone (visible 'protect zone...' button, brush, box, color, invert, feather, dual-zone subject vs bg palette/effect, clear)
    const protectBtnText = await page.getByTestId('btn-protect-zone').innerText();
    assert.match(protectBtnText, /protect zone\.\.\./i, `Expected visible 'protect zone...' button, got "${protectBtnText}"`);
    await page.getByTestId('btn-layers-more').waitFor({ state: 'visible' });

    // Set base palette to Errorworks Teal-Cream ('true' mode) so unmasked background renders teal & red
    await page.getByTestId('select-palette').selectOption('Errorworks Teal-Cream');
    await page.getByTestId('palmode-true').click();
    await waitFrames(page, 2);

    const sigBeforeProtect = await readCanvasSignature(page);
    await page.getByTestId('btn-protect-zone').click();
    await page.getByTestId('protect-zone-panel').waitFor({ state: 'visible' });
    const protectActive = page.getByTestId('protect-active-toggle');
    if (await protectActive.isVisible()) {
      const checked = await protectActive.isChecked().catch(() => false);
      if (!checked) await protectActive.click();
    }
    await page.getByTestId('protect-tool-brush').click();
    await page.mouse.move(cx - 50, cy - 30);
    await page.mouse.down();
    await page.mouse.move(cx + 30, cy + 20, { steps: 6 });
    await page.mouse.up();
    await waitFrames(page, 2);
    const sigProtectBrush = await readCanvasSignature(page);
    assert.notEqual(sigProtectBrush.hash, sigBeforeProtect.hash, 'Protect Zone brush stroke did not change pixels');

    await page.getByTestId('protect-tool-box').click();
    await page.mouse.move(cx - 80, cy - 50);
    await page.mouse.down();
    await page.mouse.move(cx - 10, cy + 10, { steps: 4 });
    await page.mouse.up();

    await page.getByTestId('protect-tool-color').click();
    await page.mouse.click(cx + 40, cy);
    await waitFrames(page, 2);
    const sigBeforeInvert = await readCanvasSignature(page);

    await page.getByTestId('protect-invert').click();
    await waitFrames(page, 2);
    const sigAfterInvert = await readCanvasSignature(page);
    assert.notEqual(sigAfterInvert.hash, sigBeforeInvert.hash, 'Protect Zone invert did not change pixels');

    await page.getByTestId('protect-feather').click();
    await page.getByTestId('protect-mask-mode').selectOption('alt-tint');
    await page.getByTestId('protect-alt-palette').waitFor({ state: 'visible' });
    await page.getByTestId('protect-alt-algo').waitFor({ state: 'visible' });
    await waitFrames(page, 2);
    const sigAfterAltTint = await readCanvasSignature(page);
    assert.notEqual(sigAfterAltTint.hash, sigAfterInvert.hash, 'Protect Zone alt-tint did not change pixels');

    // Verify changing Zone Palette & Zone Effect genuinely alters masked subject dither output
    await page.getByTestId('protect-alt-palette').selectOption('Cyber Acid');
    await waitFrames(page, 2);
    const sigAfterAltPalChange = await readCanvasSignature(page);
    assert.notEqual(sigAfterAltPalChange.hash, sigAfterAltTint.hash, 'Changing Protect Zone alt palette did not change pixels');

    await page.getByTestId('protect-alt-algo').selectOption('dot-grid');
    await waitFrames(page, 2);
    const sigAfterAltAlgoChange = await readCanvasSignature(page);
    assert.notEqual(sigAfterAltAlgoChange.hash, sigAfterAltPalChange.hash, 'Changing Protect Zone alt effect did not change pixels');

    await page.getByTestId('protect-alt-palette').selectOption('1-Bit Classic Mac');
    await page.getByTestId('protect-alt-algo').selectOption('atkinson');
    await waitFrames(page, 2);

    // Screenshot with Protect Zone (Black-Cream subject vs Teal-Red background) + Before/After active
    await page.getByTestId('btn-before-after').click();
    await page.waitForTimeout(80);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'protect-beforeafter-1440x900.png') });
    await page.getByTestId('btn-before-after').click();

    await page.getByTestId('protect-clear').click();
    await waitFrames(page, 2);
    const sigAfterProtectClear = await readCanvasSignature(page);
    assert.notEqual(sigAfterProtectClear.hash, sigAfterAltTint.hash, 'Protect Zone clear did not restore pixels');
    await page.getByTestId('btn-protect-zone').click(); // close protect panel
    logPass('Zone 4 layers & protect zone (visible button + dual-zone palette/effect)');

    // 4.3 Dynamic Algorithm Parameters + shuffle + reset
    await page.getByTestId('btn-drawer-toggle').click();
    await page.getByTestId('algo-item-random-threshold').click();
    await page.getByTestId('param-how-random').waitFor({ state: 'visible' });
    const seedBefore = await page.getByTestId('param-seed').inputValue();
    await page.getByTestId('btn-shuffle').click();
    const seedAfter = await page.getByTestId('param-seed').inputValue();
    assert.notEqual(seedBefore, seedAfter, 'Shuffle did not change seed');

    await page.getByTestId('algo-item-floyd-steinberg').click();
    await page.getByTestId('param-serpentine').waitFor({ state: 'visible' });
    await setRangeValue(page, 'param-diffusion', 50);
    await setRangeValue(page, 'param-contrast', 40);
    await page.getByTestId('btn-reset-settings').click();
    assert.equal(await page.getByTestId('param-contrast').inputValue(), '10', 'reset settings did not reset contrast to default (10)');
    assert.equal(await page.getByTestId('param-diffusion').inputValue(), '100', 'reset settings did not reset diffusion to default (100)');

    await page.getByTestId('algo-item-bayer-8').click();
    await page.getByTestId('param-bias').waitFor({ state: 'visible' });
    await page.getByTestId('param-angle').waitFor({ state: 'visible' });
    await page.getByTestId('btn-drawer-collapse').click();

    // 4.4 Dot Grid (4 modes, stretch dot, 6 shapes + custom glyph)
    const gridOutputs = new Set();
    for (const dm of ['dotmode-px', 'dotmode-pct', 'dotmode-across', 'dotmode-dpi']) {
      await page.getByTestId(dm).click();
      await page.waitForTimeout(60);
      gridOutputs.add(await page.getByTestId('telemetry-grid').innerText());
    }
    assert.ok(gridOutputs.size >= 2, `Expected telemetry-grid to vary across dot modes: ${[...gridOutputs]}`);
    await page.getByTestId('dotmode-px').click();
    await setRangeValue(page, 'slider-dot-size', 6);

    await page.getByTestId('toggle-stretch-dot').click();
    await page.getByTestId('slider-dot-width').waitFor({ state: 'visible' });
    await page.getByTestId('slider-dot-height').waitFor({ state: 'visible' });
    await setRangeValue(page, 'slider-dot-width', 10);
    await setRangeValue(page, 'slider-dot-height', 4);
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const stretchedDbg = await page.evaluate(() => window.__ERRORWORKS_DEBUG__());
    assert.ok(stretchedDbg.gridH > stretchedDbg.gridW, 'Stretch dot width=10/height=4 should produce gridH > gridW');
    await page.getByTestId('toggle-stretch-dot').click();
    await setRangeValue(page, 'slider-dot-size', 4);

    // Test all 6 dot shapes at dotSize=8 for clear pixel geometry diffs
    await setRangeValue(page, 'slider-dot-size', 8);
    const dotShapeHashes = new Set();
    for (const shape of ['dotshape-square', 'dotshape-circle', 'dotshape-diamond', 'dotshape-cross', 'dotshape-ring']) {
      await page.getByTestId(shape).click();
      await waitFrames(page, 2);
      const s = await readCanvasSignature(page);
      assert.ok(s.nonBlank, `${shape} rendered blank`);
      dotShapeHashes.add(s.hash);
    }
    await page.getByTestId('dotshape-glyph').click();
    await page.getByTestId('input-custom-glyph').fill('<>&"');
    await waitFrames(page, 2);
    const sigGlyphShape = await readCanvasSignature(page);
    assert.ok(sigGlyphShape.nonBlank, 'dotshape-glyph rendered blank');
    dotShapeHashes.add(sigGlyphShape.hash);
    assert.equal(dotShapeHashes.size, 6, `Expected 6 distinct pixel renders across dot shapes, got ${dotShapeHashes.size}`);

    await page.getByTestId('dotshape-square').click();
    await setRangeValue(page, 'slider-dot-size', 4);
    await waitFrames(page, 2);
    logPass('Zone 4 dynamic params, dot grid modes, stretch & 6 dot shapes', '6 distinct dot shape renders');

    // 4.5 Palette (exact curated hex colors, >=13 palettes, search, prev/next, modes, depth, swatch CRUD, extract)
    const paletteCount = await page.getByTestId('select-palette').locator('option').count();
    assert.ok(paletteCount >= 13, `Expected >= 13 curated palettes, found ${paletteCount}`);

    // Verify exact user-specified hex codes for all 7 named curated palettes
    const expectedPalettes = {
      'Errorworks Teal-Cream': ['#F5F2E6', '#141414', '#2E9E8F', '#E04F3E'],
      '1-Bit Classic Mac': ['#F5F4EE', '#111111'],
      'Risograph Red/Blue': ['#FAF7F0', '#1D3557', '#E63946'],
      'Game Boy DMG': ['#9BBC0F', '#8BAC0F', '#306230', '#0F380F'],
      'Warm Newspaper': ['#EDE6D6', '#24211E', '#8A8175'],
      'Cyber Acid': ['#0B0C10', '#C5F82A', '#FF2A85', '#00F0FF'],
      'Manga Ink & Screentone': ['#FFFFFF', '#B0B0B0', '#555555', '#0A0A0A'],
    };
    for (const [pName, expectedHexes] of Object.entries(expectedPalettes)) {
      await page.getByTestId('select-palette').selectOption(pName);
      const actualHexes = await page.evaluate(() =>
        Array.from(document.querySelectorAll('[data-testid^="swatch-item-"]')).map((el) => el.getAttribute('title').toUpperCase())
      );
      assert.deepEqual(actualHexes, expectedHexes, `Curated palette "${pName}" hex mismatch`);
    }

    // Verify 'true' mode strictly quantizes rendered pixels to active palette colors (both WebGL2 & CPU Error Diffusion)
    await page.getByTestId('select-palette').selectOption('Errorworks Teal-Cream');
    await page.getByTestId('palmode-true').click();
    await waitFrames(page, 2);
    const webglTrueColors = await page.evaluate(() => {
      const c = Array.from(document.querySelectorAll('canvas')).find((el) => el.getAttribute('aria-hidden') === 'true');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      const set = new Set();
      for (let i = 0; i < d.length; i += 16) {
        const hex = '#' + [d[i], d[i + 1], d[i + 2]].map((v) => v.toString(16).padStart(2, '0').toUpperCase()).join('');
        set.add(hex);
      }
      return [...set];
    });
    const allowedTealCream = new Set(expectedPalettes['Errorworks Teal-Cream']);
    for (const col of webglTrueColors) {
      assert.ok(allowedTealCream.has(col), `WebGL2 'true' mode emitted non-palette color ${col}`);
    }

    // Verify CPU Error Diffusion 'true' vs 'colour' vs 'tone' all produce distinct palette-quantized renders
    await page.getByTestId('btn-drawer-toggle').click();
    await page.getByTestId('algo-item-floyd-steinberg').click();
    await page.getByTestId('btn-drawer-collapse').click();
    const cpuModeHashes = new Set();
    for (const pm of ['palmode-true', 'palmode-colour', 'palmode-tone']) {
      await page.getByTestId(pm).click();
      await waitFrames(page, 2);
      const cpuColors = await page.evaluate(() => {
        const c = Array.from(document.querySelectorAll('canvas')).find((el) => el.getAttribute('aria-hidden') === 'true');
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        const set = new Set();
        for (let i = 0; i < d.length; i += 16) {
          const hex = '#' + [d[i], d[i + 1], d[i + 2]].map((v) => v.toString(16).padStart(2, '0').toUpperCase()).join('');
          set.add(hex);
        }
        return [...set];
      });
      for (const col of cpuColors) {
        assert.ok(allowedTealCream.has(col), `CPU '${pm}' emitted non-palette color ${col}`);
      }
      cpuModeHashes.add((await readCanvasSignature(page)).hash);
    }
    assert.equal(cpuModeHashes.size, 3, `Expected 3 distinct CPU renders across tone/true/colour, got ${cpuModeHashes.size}`);

    // Restore bayer-8 and select starter (10) so WebGL2 tone/true/colour & depth produce distinct renders
    await page.getByTestId('btn-drawer-toggle').click();
    await page.getByTestId('algo-item-bayer-8').click();
    await page.getByTestId('btn-drawer-collapse').click();
    await page.getByTestId('select-palette').selectOption({ index: 0 });
    await waitFrames(page, 2);
    const palModeHashes = new Set();
    for (const pm of ['palmode-true', 'palmode-colour', 'palmode-tone']) {
      await page.getByTestId(pm).click();
      await waitFrames(page, 2);
      palModeHashes.add((await readCanvasSignature(page)).hash);
    }
    assert.equal(palModeHashes.size, 3, `Expected 3 distinct renders across palette modes tone/true/colour, got ${palModeHashes.size}`);

    await setRangeValue(page, 'slider-depth', 2);
    await waitFrames(page, 2);
    const sigDepth2 = await readCanvasSignature(page);
    await setRangeValue(page, 'slider-depth', 256);
    await waitFrames(page, 2);
    const sigDepthAll = await readCanvasSignature(page);
    assert.notEqual(sigDepth2.hash, sigDepthAll.hash, 'Adjusting palette depth (2 vs 256) did not change rendered pixels');

    await page.getByTestId('input-palette-search').fill('Game Boy');
    await page.waitForTimeout(50);
    await page.getByTestId('input-palette-search').fill('');
    await page.getByTestId('btn-palette-next').click();
    await page.getByTestId('btn-palette-prev').click();

    const swatchesBefore = await page.locator('[data-testid^="swatch-item-"]').count();
    await page.getByTestId('btn-swatch-add').click();
    const swatchesAfterAdd = await page.locator('[data-testid^="swatch-item-"]').count();
    assert.equal(swatchesAfterAdd, swatchesBefore + 1, 'Swatch add did not increase swatch count');

    // Edit swatch-item-0 color and verify pixels change
    await waitFrames(page, 2);
    const sigBeforeSwatchEdit = await readCanvasSignature(page);
    await page.getByTestId('swatch-item-0').locator('input[type="color"]').evaluate((el) => {
      el.value = '#ff22aa';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFrames(page, 2);
    const sigAfterSwatchEdit = await readCanvasSignature(page);
    assert.notEqual(sigAfterSwatchEdit.hash, sigBeforeSwatchEdit.hash, 'Editing swatch color did not change rendered pixels');

    // Also test direct hex text input editing
    await page.getByTestId('input-swatch-hex').fill('#12AB56');
    await page.getByTestId('input-swatch-hex').dispatchEvent('change');
    await waitFrames(page, 2);
    const sigAfterHexTextEdit = await readCanvasSignature(page);
    assert.notEqual(sigAfterHexTextEdit.hash, sigAfterSwatchEdit.hash, 'Direct hex text input did not update rendered pixels');

    const removeBtns = page.locator('[data-testid^="btn-swatch-remove-"]');
    await removeBtns.last().click();
    const swatchesAfterRemove = await page.locator('[data-testid^="swatch-item-"]').count();
    assert.equal(swatchesAfterRemove, swatchesBefore, 'Swatch remove did not decrease swatch count');

    await page.getByTestId('btn-extract-palette').click();
    await page.waitForTimeout(100);
    const extractedCount = await page.locator('[data-testid^="swatch-item-"]').count();
    assert.ok(extractedCount >= 4 && extractedCount <= 8, `Extracted palette size expected 4..8, got ${extractedCount}`);
    logPass('Zone 4 palette (>=13 palettes, search, swatch edit, Extract from Image)', `${paletteCount} palettes, extracted ${extractedCount}`);

    // -------------------------------------------------------------------------
    // Zone 5: Timeline Bar (play/pause, scrubber, arrow keys, sound, motion)
    // -------------------------------------------------------------------------
    const timeline = page.getByTestId('timeline-bar');
    if ((await timeline.getAttribute('data-expanded')) === 'false') {
      await page.getByTestId('btn-toggle-timeline').click();
    }
    await timeline.waitFor({ state: 'visible' });

    const tcText = await page.getByTestId('timeline-timecode').innerText();
    assert.match(
      tcText,
      /^\d{2}:\d{2}\.\d{2}\s*\/\s*\d{2}:\d{2}\.\d{2}$/,
      `Timeline timecode must include current and total duration (MM:SS.CC / MM:SS.CC), got: "${tcText}"`
    );
    const framesText = await page.getByTestId('timeline-frames').innerText();
    assert.match(framesText, /^\d+\/\d+$/, `Timeline frame counter format mismatch: "${framesText}"`);

    // Play & verify frame advances
    await playBtn.click();
    const f0 = (await page.evaluate(() => window.__ERRORWORKS_DEBUG__())).frameIndex;
    await page.waitForTimeout(300);
    const f1 = (await page.evaluate(() => window.__ERRORWORKS_DEBUG__())).frameIndex;
    await playBtn.click(); // pause
    assert.notEqual(f0, f1, 'Timeline play did not advance frameIndex');

    // Scrubber drag + ArrowRight / ArrowLeft 1-frame step
    const scrubber = page.getByTestId('timeline-scrubber');
    const scBox = await scrubber.boundingBox();
    await page.mouse.click(scBox.x + scBox.width * 0.4, scBox.y + scBox.height / 2);
    await page.waitForTimeout(50);
    const fScrub = (await page.evaluate(() => window.__ERRORWORKS_DEBUG__())).frameIndex;
    await scrubber.focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(40);
    const fStepRight = (await page.evaluate(() => window.__ERRORWORKS_DEBUG__())).frameIndex;
    assert.equal(fStepRight, fScrub + 1, `ArrowRight expected ${fScrub + 1}, got ${fStepRight}`);
    await page.keyboard.press('ArrowLeft');
    await page.waitForTimeout(40);
    const fStepLeft = (await page.evaluate(() => window.__ERRORWORKS_DEBUG__())).frameIndex;
    assert.equal(fStepLeft, fScrub, `ArrowLeft expected ${fScrub}, got ${fStepLeft}`);

    // Sound toggle & Motion popover (static vs animated noise pixel diff + frameSkip verification)
    await page.getByTestId('btn-sound').click();
    await page.getByTestId('btn-drawer-toggle').click();
    await page.getByTestId('algo-item-random-threshold').click();
    await page.getByTestId('btn-drawer-collapse').click();
    await scrubber.focus();
    // Ensure we are on a non-zero frame so animated seed (seed + frameIndex * 37) differs from static
    await page.keyboard.press('ArrowRight');
    await waitFrames(page, 2);

    await page.getByTestId('btn-motion').click();
    await page.getByTestId('popover-motion').waitFor({ state: 'visible' });
    await page.getByTestId('motion-noise-mode').selectOption('static');
    await waitFrames(page, 2);
    const sigStaticNoise = await readCanvasSignature(page);

    await page.getByTestId('motion-noise-mode').selectOption('animated');
    await waitFrames(page, 2);
    const sigAnimatedNoise = await readCanvasSignature(page);
    assert.notEqual(sigAnimatedNoise.hash, sigStaticNoise.hash, 'Motion animated noise mode did not alter stochastic output vs static mode');

    await page.getByTestId('motion-audio-reactive').click();
    await setRangeValue(page, 'motion-audio-sens', 70);

    // Verify frameSkip=12 skips intermediate canvas renders while frameIndex advances
    await setRangeValue(page, 'motion-frame-skip', 12);
    await page.keyboard.press('Escape');
    await playBtn.click(); // play
    const sigInitialPlay = await readCanvasSignature(page);
    let sigAfterSkipRender = sigInitialPlay;
    const deadline = Date.now() + 1200;
    while (Date.now() < deadline) {
      await page.waitForTimeout(25);
      const cur = await readCanvasSignature(page);
      if (cur.hash !== sigInitialPlay.hash) {
        sigAfterSkipRender = cur;
        break;
      }
    }
    const frameAtRender = (await page.evaluate(() => window.__ERRORWORKS_DEBUG__())).frameIndex;
    await page.waitForTimeout(120); // ~3-4 frames advance while frameSkip=12 holds render steady
    const frameDuringSkip = (await page.evaluate(() => window.__ERRORWORKS_DEBUG__())).frameIndex;
    const sigDuringSkip = await readCanvasSignature(page);
    await playBtn.click(); // pause
    assert.notEqual(frameDuringSkip, frameAtRender, 'Playback did not advance frames during frameSkip check');
    assert.equal(sigDuringSkip.hash, sigAfterSkipRender.hash, 'frameSkip=12 re-rendered during skipped frames');

    // Reset frameSkip back to 1 and bayer-8 for perf check
    await page.getByTestId('btn-motion').click();
    await setRangeValue(page, 'motion-frame-skip', 1);
    await page.keyboard.press('Escape');
    await page.getByTestId('btn-drawer-toggle').click();
    await page.getByTestId('algo-item-bayer-8').click();
    await page.getByTestId('btn-drawer-collapse').click();
    logPass('Zone 5 timeline (play/pause, scrub, arrow step, sound, motion pixel/skip checks)');

    // -------------------------------------------------------------------------
    // Zone 6: Footer & History (Ctrl+Z / Ctrl+Shift+Z, randomize, ? modal)
    // -------------------------------------------------------------------------
    await page.getByTestId('btn-history').click();
    await page.getByTestId('popover-history').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');

    const beforeRand = await page.evaluate(() => window.__ERRORWORKS_DEBUG__());
    await page.getByTestId('btn-randomize').click();
    await page.waitForTimeout(80);
    const afterRand = await page.evaluate(() => window.__ERRORWORKS_DEBUG__());
    assert.ok(afterRand.historyLength >= beforeRand.historyLength, 'Randomize did not push history');

    await page.keyboard.press('Control+z');
    await page.waitForTimeout(80);
    const afterUndo = await page.evaluate(() => window.__ERRORWORKS_DEBUG__());
    assert.equal(afterUndo.algoId, beforeRand.algoId, 'Ctrl+Z did not undo algoId');

    await page.keyboard.press('Control+Shift+z');
    await page.waitForTimeout(80);
    const afterRedo = await page.evaluate(() => window.__ERRORWORKS_DEBUG__());
    assert.equal(afterRedo.algoId, afterRand.algoId, 'Ctrl+Shift+Z did not redo algoId');

    await page.getByTestId('btn-shortcuts').click();
    await page.getByTestId('modal-shortcuts').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');

    const telMs = await page.getByTestId('telemetry-ms').innerText();
    assert.match(telMs, /\d+(\.\d+)?\s*ms/i, `Telemetry readout invalid: ${telMs}`);
    const telGrid = await page.getByTestId('telemetry-grid').innerText();
    assert.match(telGrid, /^\d+×\d+\s+dots$/, `Footer dot-grid readout must include "dots", got: "${telGrid}"`);
    logPass('Zone 6 footer, history undo/redo, randomize, shortcuts modal', `telemetry=${telMs}, grid=${telGrid}`);

    // -------------------------------------------------------------------------
    // Export Verification (PNG 1x/2x, JPG, SVG + XML escaping, MediaRecorder)
    // -------------------------------------------------------------------------
    // Use known 128x96 PNG or 640x480 loop at dotSize=8 for fast deterministic SVG
    await setRangeValue(page, 'slider-dot-size', 8);
    await page.getByTestId('dotshape-circle').click();
    await page.waitForTimeout(60);

    await page.getByTestId('btn-export').click();
    await page.getByTestId('modal-export').waitFor({ state: 'visible' });
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'export-modal-1440x900.png') });

    const dbgExp = await page.evaluate(() => window.__ERRORWORKS_DEBUG__());

    // PNG 1x
    await page.getByTestId('export-fmt-png').click();
    await page.getByTestId('export-scale-1x').click();
    const png1x = await captureDownloadBuffer(page, () => page.getByTestId('btn-export-download').click());
    const dim1x = parsePngDimensions(png1x.buffer);
    assert.equal(dim1x.width, dbgExp.srcW);
    assert.equal(dim1x.height, dbgExp.srcH);

    // PNG 2x
    await page.getByTestId('export-scale-2x').click();
    const png2x = await captureDownloadBuffer(page, () => page.getByTestId('btn-export-download').click());
    const dim2x = parsePngDimensions(png2x.buffer);
    assert.equal(dim2x.width, dbgExp.srcW * 2);
    assert.equal(dim2x.height, dbgExp.srcH * 2);

    // JPG
    await page.getByTestId('export-fmt-jpg').click();
    await setRangeValue(page, 'export-quality', 85);
    const jpgDl = await captureDownloadBuffer(page, () => page.getByTestId('btn-export-download').click());
    assert.equal(jpgDl.buffer[0], 0xff);
    assert.equal(jpgDl.buffer[1], 0xd8);

    // SVG (circle -> <ellipse> foreground dot elements)
    await page.getByTestId('export-fmt-svg').click();
    const svgCircleDl = await captureDownloadBuffer(page, () => page.getByTestId('btn-export-download').click());
    const svgCircleTxt = svgCircleDl.buffer.toString('utf8');
    assert.match(svgCircleTxt, /<svg[\s>]/);
    assert.match(svgCircleTxt, /<\/svg>\s*$/);
    const ellipseCount = (svgCircleTxt.match(/<ellipse\b/g) || []).length;
    assert.ok(ellipseCount > 4, `Expected > 4 <ellipse> foreground dots in circle SVG export, got ${ellipseCount}`);

    // SVG XML escaping with multi-char custom glyph '<>&"'
    await page.getByTestId('btn-export-cancel').click();
    await page.getByTestId('dotshape-glyph').click();
    await page.getByTestId('input-custom-glyph').fill('<>&"');
    await waitFrames(page, 2);
    await page.getByTestId('btn-export').click();
    await page.getByTestId('export-fmt-svg').click();
    const svgGlyphDl = await captureDownloadBuffer(page, () => page.getByTestId('btn-export-download').click());
    const svgGlyphTxt = svgGlyphDl.buffer.toString('utf8');
    const escapedTextMatches = (svgGlyphTxt.match(/<text\b[^>]*>&lt;&gt;&amp;&quot;<\/text>/g) || []).length;
    assert.ok(
      escapedTextMatches > 4,
      `Expected > 4 XML-escaped <text>&lt;&gt;&amp;&quot;</text> elements in SVG export, got ${escapedTextMatches}`
    );

    // Video MediaRecorder
    await page.getByTestId('export-fmt-video').click();
    await page.getByTestId('export-fps').selectOption('24');
    await setRangeValue(page, 'export-duration', 1.2);
    const vidDl = await captureDownloadBuffer(page, () => page.getByTestId('btn-export-download').click());
    assert.ok(vidDl.buffer.length > 1000, `Video export blob too small (${vidDl.buffer.length} bytes)`);
    await page.getByTestId('btn-export-cancel').click();
    logPass('Exports (PNG 1x/2x, JPG, SVG + XML escaping, MediaRecorder WebM)', `vid=${vidDl.buffer.length}B`);

    // -------------------------------------------------------------------------
    // Performance & Zero-Allocation Verification
    // -------------------------------------------------------------------------
    await setRangeValue(page, 'slider-dot-size', 4);
    await page.getByTestId('dotshape-square').click();
    await page.getByTestId('btn-drawer-toggle').click();

    // WebGL2 timing across 30 animated frames
    await page.getByTestId('algo-item-bayer-8').click();
    await page.getByTestId('btn-drawer-collapse').click();
    await playBtn.click(); // start playing
    await page.waitForTimeout(150);
    const glSamples = [];
    for (let i = 0; i < 30; i++) {
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      const d = await page.evaluate(() => window.__ERRORWORKS_DEBUG__());
      assert.equal(d.engine, 'webgl');
      glSamples.push({ lastRenderMs: d.lastRenderMs, gpuRenderMs: d.gpuRenderMs });
    }
    const sortedCpu = glSamples.map((s) => s.lastRenderMs).sort((a, b) => a - b);
    const medianGlMs = sortedCpu[Math.floor(sortedCpu.length / 2)];
    const sortedGpu = glSamples.map((s) => s.gpuRenderMs).sort((a, b) => a - b);
    const medianGpuQueryMs = sortedGpu[Math.floor(sortedGpu.length / 2)];
    assert.ok(Number.isFinite(medianGlMs) && medianGlMs >= 0, 'Invalid WebGL2 renderMs telemetry');

    // Error Diffusion zero-allocation check across 30 consecutive animated frames
    await page.getByTestId('btn-drawer-toggle').click();
    await page.getByTestId('algo-item-floyd-steinberg').click();
    await page.getByTestId('btn-drawer-collapse').click();
    await page.waitForTimeout(150); // warmup initial dimension allocation
    const allocStart = (await page.evaluate(() => window.__ERRORWORKS_DEBUG__())).allocationCount;
    const edTimings = [];
    for (let i = 0; i < 30; i++) {
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      const d = await page.evaluate(() => window.__ERRORWORKS_DEBUG__());
      assert.equal(d.engine, 'cpu');
      assert.equal(
        d.allocationCount,
        allocStart,
        `ErrorDiffusionEngine reallocated on frame ${i} (${allocStart} -> ${d.allocationCount})`
      );
      edTimings.push(d.lastRenderMs);
    }
    await playBtn.click(); // pause
    const medianEdMs = edTimings.slice().sort((a, b) => a - b)[15];
    logPass(
      'Performance & Zero-Allocation',
      `WebGL2 cpuMedian=${medianGlMs.toFixed(2)}ms gpuQueryMedian=${medianGpuQueryMs.toFixed(2)}ms (SwiftShader), Floyd-Steinberg median=${medianEdMs.toFixed(2)}ms, allocationCount=${allocStart} (0 reallocs/30 frames)`
    );

    assert.equal(pageErrors.length, 0, `HTTP pageerrors:\n${pageErrors.join('\n')}`);
    assert.equal(consoleErrors.length, 0, `HTTP console.errors:\n${consoleErrors.join('\n')}`);

    console.log(`\nALL ${results.length} VERIFICATION CHECKS PASSED`);
    console.log(`Screenshots saved to: ${SCREENSHOT_DIR}`);
  } finally {
    server.close();
    await browser.close();
  }
}

main().catch((err) => {
  console.error('\n[FAIL]', err?.stack || err);
  process.exit(1);
});
