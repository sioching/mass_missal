import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import { getStore } from '@netlify/blobs';
// PDF.js expects browser canvas geometry globals that Node.js does not provide.
// @napi-rs/canvas supplies compatible implementations for Netlify's Node runtime.
import { DOMMatrix, ImageData, Path2D } from '@napi-rs/canvas';

globalThis.DOMMatrix ??= DOMMatrix;
globalThis.ImageData ??= ImageData;
globalThis.Path2D ??= Path2D;

// Import PDF.js only after installing the globals above. A static import would
// be evaluated before this module's initialization code and would still crash.
const {
  getDocument,
  GlobalWorkerOptions,
} = await import('pdfjs-dist/legacy/build/pdf.mjs');

// Resolve the worker using Node's ES-module resolver. pdfjs-dist v5 is an
// ESM package; require.resolve() can reject this subpath even when import()
// can load the matching PDF.js module.
const pdfjsEntryUrl = import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs');
GlobalWorkerOptions.workerSrc = new URL('pdf.worker.mjs', pdfjsEntryUrl).href;

// ==================================================
// CONFIGURATION
// ==================================================
const SHARE_URL = 'https://bit.ly/3pXGvvr';
const TIMEOUT = 60_000;
const STORE_NAME = 'pdf-html-cache';
const CACHE_KEY = 'latest.json';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

function log(...args) {
  console.log('[pdf-generator]', ...args);
}

async function fetchWithTimeout(url, options = {}, timeout = TIMEOUT) {
  return fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeout),
    redirect: 'follow',
    headers: {
      'user-agent': USER_AGENT,
      ...(options.headers || {}),
    },
  });
}

// ==================================================
// 1. ACCESS GOOGLE DRIVE FOLDER
// ==================================================
async function getFolder() {
  const response = await fetchWithTimeout(SHARE_URL);
  if (!response.ok) throw new Error(`Unable to access shared folder (HTTP ${response.status}).`);

  const resolvedUrl = response.url;
  log('Resolved folder URL:', resolvedUrl);
  const parsed = new URL(resolvedUrl);
  const match = parsed.pathname.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  const folderId = match?.[1] || parsed.searchParams.get('id');
  if (!folderId) throw new Error('Unable to identify Google Drive folder ID.');

  return {
    folderId,
    resourceKey: parsed.searchParams.get('resourcekey'),
  };
}

// ==================================================
// 2. FIND PDF FILES IN GOOGLE DRIVE HTML
// ==================================================
async function getPdfCandidates(folderId, resourceKey) {
  const url = new URL('https://drive.google.com/embeddedfolderview');
  url.searchParams.set('id', folderId);
  if (resourceKey) url.searchParams.set('resourcekey', resourceKey);

  const response = await fetchWithTimeout(url, {}, 20_000);
  if (!response.ok) throw new Error(`Unable to list Google Drive folder (HTTP ${response.status}).`);

  const html = await response.text();
  const $ = load(html);
  const files = new Map();

  $('a[href]').each((_, element) => {
    const link = $(element);
    const href = link.attr('href') || '';
    let match = href.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
    if (!match) match = href.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if (!match) return;

    const fileId = match[1];
    const name =
      link.attr('aria-label') ||
      link.attr('title') ||
      link.attr('data-tooltip') ||
      link.text().trim();

    if (!name || !name.toLowerCase().endsWith('.pdf')) return;
    files.set(fileId, { id: fileId, name, resourcekey: resourceKey });
  });

  const result = [...files.values()];
  log(`Found ${result.length} PDF files`);
  return result;
}

// ==================================================
// 3. SELECT LATEST PDF BY FILENAME
// ==================================================
function selectLatestPdf(files) {
  if (!files.length) throw new Error('No PDF files found.');
  files.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  const selected = files[files.length - 1];
  log('Selected PDF:', selected.name);
  return selected;
}

// ==================================================
// 4. DOWNLOAD PDF USING NORMAL HTTP
// ==================================================
function collectCookies(response, cookieJar) {
  // Node 20+ exposes getSetCookie(); retain a fallback for other implementations.
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);

  for (const cookie of cookies) {
    const firstPart = cookie.split(';', 1)[0];
    const separator = firstPart.indexOf('=');
    if (separator > 0) {
      cookieJar.set(firstPart.slice(0, separator), firstPart.slice(separator + 1));
    }
  }
}

function cookieHeader(cookieJar) {
  return [...cookieJar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

async function downloadPdf(fileInfo) {
  const cookieJar = new Map();
  const params = new URLSearchParams({ id: fileInfo.id, export: 'download' });
  if (fileInfo.resourcekey) params.set('resourcekey', fileInfo.resourcekey);

  let response = await fetchWithTimeout(`https://drive.google.com/uc?${params}`, {
    headers: { 'user-agent': USER_AGENT },
  });
  collectCookies(response, cookieJar);
  let content = Buffer.from(await response.arrayBuffer());
  if (!response.ok) throw new Error(`Google Drive download failed (HTTP ${response.status}).`);
  if (content.subarray(0, 5).toString() === '%PDF-') return content;

  const responseText = content.toString('utf8');
  let confirm = responseText.match(/confirm=([0-9A-Za-z_-]+)/)?.[1];
  if (!confirm) {
    for (const [name, value] of cookieJar) {
      if (name.startsWith('download_warning')) {
        confirm = value;
        break;
      }
    }
  }

  if (confirm) {
    params.set('confirm', confirm);
    const headers = { 'user-agent': USER_AGENT };
    const cookies = cookieHeader(cookieJar);
    if (cookies) headers.cookie = cookies;
    response = await fetchWithTimeout(
      `https://drive.usercontent.google.com/download?${params}`,
      { headers },
    );
    collectCookies(response, cookieJar);
    content = Buffer.from(await response.arrayBuffer());
    if (!response.ok) throw new Error(`Confirmed Google Drive download failed (HTTP ${response.status}).`);
  }

  if (content.subarray(0, 5).toString() !== '%PDF-') {
    const preview = content.toString('utf8').slice(0, 500);
    throw new Error(
      `Google Drive did not return a PDF. Content-Type: ${response.headers.get('content-type') || 'unknown'}. Response: ${preview}`,
    );
  }
  return content;
}

// ==================================================
// 5. EXTRACT PDF TEXT
// ==================================================
async function extractText(pdfContent) {
  const loadingTask = getDocument({
    data: new Uint8Array(pdfContent),
    useSystemFonts: true,
    isEvalSupported: false,
    verbosity: 0,
  });
  const pdf = await loadingTask.promise;
  const pages = [];

  try {
    for (let number = 1; number <= pdf.numPages; number += 1) {
      const page = await pdf.getPage(number);
      const textContent = await page.getTextContent();
      // Reconstruct lines from PDF.js text-item coordinates. This produces
      // a more readable result than simply joining every text item with spaces.
      const lineMap = new Map();
      for (const item of textContent.items) {
        if (typeof item.str !== 'string' || !item.str) continue;
        const x = item.transform?.[4] ?? 0;
        const y = item.transform?.[5] ?? 0;
        const lineKey = Math.round(y / 2) * 2;
        if (!lineMap.has(lineKey)) lineMap.set(lineKey, []);
        lineMap.get(lineKey).push({ x, width: item.width || 0, str: item.str });
      }
      const orderedLines = [...lineMap.entries()].sort((a, b) => b[0] - a[0]);
      const text = orderedLines.map(([, items]) => {
        items.sort((a, b) => a.x - b.x);
        let line = '';
        let previousRight = null;
        for (const item of items) {
          if (previousRight !== null && item.x - previousRight > 1.5) line += ' ';
          line += item.str;
          previousRight = item.x + item.width;
        }
        return line;
      }).join('\n');
      pages.push({ number, text });
      page.cleanup();
    }
  } finally {
    await pdf.destroy();
  }

  return pages;
}

// ==================================================
// 6. CREATE HTML PAGE (same layout and controls)
// ==================================================
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function createHtml(filename, pages) {
  const safeFilename = escapeHtml(filename);
  const pageContents = [];
  const navItems = [];

  for (const page of pages) {
    const number = page.number;
    const text = escapeHtml(page.text);
    pageContents.push(`
      <section class="pdf-page" id="page-${number}">
        <div class="page-content">${text}</div>
      </section>`);
    navItems.push(`
      <a href="#page-${number}" class="nav-item" data-page="${number}">Page ${number}</a>`);
  }

  const documentHtml = pageContents.join('\n');
  const navigationHtml = navItems.join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeFilename}</title>
<style>
:root { --bg:#ffffff; --fg:#222222; --toolbar:#eeeeee; --border:#cccccc; --button:#ffffff; --active:#dceaff; --menu-bottom:60px; }
body.dark { --bg:#181818; --fg:#eeeeee; --toolbar:#292929; --border:#555555; --button:#383838; --active:#34445d; }
* { box-sizing:border-box; }
html { scroll-behavior:smooth; scroll-padding-top:75px; }
body { margin:0; background:var(--bg); color:var(--fg); font-family:Arial,sans-serif; }
.toolbar { position:sticky; top:0; z-index:100; display:flex; justify-content:center; align-items:center; flex-wrap:wrap; gap:8px; padding:10px; background:var(--toolbar); border-bottom:1px solid var(--border); }
button { padding:10px 14px; font-size:15px; color:var(--fg); background:var(--button); border:1px solid var(--border); border-radius:6px; cursor:pointer; touch-action:manipulation; -webkit-tap-highlight-color:transparent; }
button:active { opacity:.7; }
#fontSize { min-width:50px; text-align:center; }
.info { max-width:1000px; margin:20px auto 10px; padding:0 20px; font-size:13px; opacity:.7; overflow-wrap:anywhere; }
.content { max-width:1000px; margin:auto; padding:20px; }
.pdf-page { font-size:18px; line-height:1.65; white-space:pre-wrap; overflow-wrap:anywhere; padding:15px 0 30px; border-bottom:1px solid var(--border); scroll-margin-top:75px; }
.pdf-page:last-child { border-bottom:none; }
.page-content { white-space:pre-wrap; }
.nav-toggle { position:fixed; right:20px; bottom:calc(var(--menu-bottom) + env(safe-area-inset-bottom, 0px)); z-index:1001; width:52px; height:52px; border-radius:50%; font-size:22px; box-shadow:0 3px 12px rgba(0,0,0,.25); background:var(--toolbar); }
.nav-panel { display:none; position:fixed; right:20px; bottom:calc(var(--menu-bottom) + 62px + env(safe-area-inset-bottom, 0px)); z-index:1000; width:190px; max-height:calc(100vh - var(--menu-bottom) - 140px); overflow-y:auto; background:var(--toolbar); border:1px solid var(--border); border-radius:10px; box-shadow:0 4px 15px rgba(0,0,0,.2); padding:8px; }
.nav-panel.show { display:block; }
.nav-title { padding:8px 10px; font-weight:bold; border-bottom:1px solid var(--border); margin-bottom:5px; }
.nav-item { display:block; padding:10px; margin:2px 0; color:var(--fg); text-decoration:none; border-radius:6px; font-size:14px; }
.nav-item:hover,.nav-item.active { background:var(--active); }
@media(max-width:600px) { .toolbar { gap:6px; padding:8px; } button { padding:10px 12px; font-size:14px; } .content { padding:12px; } .nav-toggle { right:15px; } .nav-panel { right:15px; } }
</style>
</head>
<body>
<div class="toolbar">
  <button onclick="changeFont(-10)">A-</button>
  <span id="fontSize">100%</span>
  <button onclick="changeFont(10)">A+</button>
  <button onclick="resetFont()">Reset</button>
  <button onclick="toggleTheme()">Dark / Light</button>
</div>
<div class="info"><strong>PDF:</strong> ${safeFilename}</div>
<div class="content">${documentHtml}</div>
<div class="nav-panel" id="navPanel"><div class="nav-title">Go to page</div>${navigationHtml}</div>
<button class="nav-toggle" onclick="toggleNavigation()" aria-label="Toggle page navigation">☰</button>
<script>
let fontPercent = 100;
function applyFont() {
  document.querySelectorAll('.pdf-page').forEach(el => { el.style.fontSize = (18 * fontPercent / 100) + 'px'; });
  document.getElementById('fontSize').textContent = fontPercent + '%';
}
function changeFont(amount) { fontPercent = Math.max(50, Math.min(200, fontPercent + amount)); applyFont(); }
function resetFont() { fontPercent = 100; applyFont(); }
function toggleTheme() { document.body.classList.toggle('dark'); }
function toggleNavigation() { document.getElementById('navPanel').classList.toggle('show'); }
document.querySelectorAll('.nav-item').forEach(link => link.addEventListener('click', () => document.getElementById('navPanel').classList.remove('show')));
const pageObserver = new IntersectionObserver(entries => {
  entries.forEach(entry => {
    if (entry.isIntersecting) {
      const number = entry.target.id.replace('page-', '');
      document.querySelectorAll('.nav-item').forEach(link => link.classList.toggle('active', link.dataset.page === number));
    }
  });
}, { rootMargin:'-20% 0px -65% 0px' });
document.querySelectorAll('.pdf-page').forEach(page => pageObserver.observe(page));
</script>
</body>
</html>`;
}

// ==================================================
// 7. NETLIFY FUNCTION + PERSISTENT HTML CACHE
// ==================================================
export default async function handler(request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }

  try {
    const { folderId, resourceKey } = await getFolder();
    const files = await getPdfCandidates(folderId, resourceKey);
    const pdfInfo = selectLatestPdf(files);

    // Download and hash the PDF so content changes are detected even if its name is unchanged.
    const pdfContent = await downloadPdf(pdfInfo);
    const sha256 = createHash('sha256').update(pdfContent).digest('hex');
    const store = getStore({ name: STORE_NAME, consistency: 'strong' });
    const cached = await store.get(CACHE_KEY, { type: 'json', consistency: 'strong' });

    if (
      cached &&
      cached.pdfId === pdfInfo.id &&
      cached.sha256 === sha256 &&
      typeof cached.html === 'string' &&
      cached.html.length > 0
    ) {
      log('PDF unchanged; serving cached HTML.');
      return new Response(request.method === 'HEAD' ? null : cached.html, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-PDF-Cache': 'HIT',
          'X-PDF-Filename': encodeURIComponent(pdfInfo.name),
        },
      });
    }

    log('PDF is new or changed; extracting text and generating HTML.');
    const pages = await extractText(pdfContent);
    if (!pages.some((page) => page.text.trim())) {
      throw new Error('PDF has no extractable text. It may require OCR.');
    }

    const generatedHtml = createHtml(pdfInfo.name, pages);
    // Store the complete HTML and its fingerprint together as one persistent object.
    await store.setJSON(CACHE_KEY, {
      pdfId: pdfInfo.id,
      filename: pdfInfo.name,
      sha256,
      generatedAt: new Date().toISOString(),
      html: generatedHtml,
    });
    log('Generated HTML saved to Netlify Blobs.');

    return new Response(request.method === 'HEAD' ? null : generatedHtml, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-PDF-Cache': 'MISS',
        'X-PDF-Filename': encodeURIComponent(pdfInfo.name),
      },
    });
  } catch (error) {
    console.error('[pdf-generator] Processing failed:', error);
    const errorHtml = `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>PDF Error</title></head><body style="font-family:Arial;padding:20px"><h2>Unable to process PDF</h2><pre style="white-space:pre-wrap">${escapeHtml(error?.message || String(error))}</pre></body></html>`;
    return new Response(request.method === 'HEAD' ? null : errorHtml, {
      status: 500,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
}
