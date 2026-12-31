#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const SITE = 'https://factzone.online';
const SKIP = new Set(['.git', 'node_modules', '.github', 'templates']);
const files = [];
const htmlFiles = [];
const issues = [];
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else {
      const rel = path.relative(ROOT, full).replace(/\\/g, '/');
      files.push(rel);
      if (/\.html?$/i.test(e.name) && !/^(google[0-9a-f]+|pinterest-[^/]+)\.html$/i.test(e.name) && e.name.toLowerCase() !== '404.html') htmlFiles.push(rel);
    }
  }
}
function add(priority, file, issue, detail) { issues.push({ priority, file, issue, detail: detail || '' }); }
function getAttr(tag, name) {
  const re = new RegExp(name + '\\s*=\\s*["\\x27]([^"\\x27]*)["\\x27]', 'i');
  const m = tag.match(re);
  return m ? m[1] : null;
}
function meta(html, name) {
  const tags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) if ((getAttr(tag, 'name') || '').toLowerCase() === name) return getAttr(tag, 'content') || '';
  return '';
}
function relLink(html, rel) {
  const tags = html.match(/<link\b[^>]*>/gi) || [];
  for (const tag of tags) if ((getAttr(tag, 'rel') || '').toLowerCase() === rel) return getAttr(tag, 'href') || '';
  return '';
}
function resolve(from, raw) {
  let u;
  try { u = new URL(raw, SITE + '/' + from); } catch (_) { return null; }
  if (u.origin !== SITE) return null;
  let p = u.pathname;
  try { p = decodeURIComponent(p); } catch (_) {}
  if (p === '/') p = '/index.html';
  const base = path.join(ROOT, p.replace(/^\/+/, ''));
  const candidates = [base];
  if (!path.extname(base)) candidates.push(base + '.html', path.join(base, 'index.html'));
  for (const c of candidates) if (fs.existsSync(c) && fs.statSync(c).isFile()) return path.relative(ROOT, c).replace(/\\/g, '/');
  return null;
}
function title(html) {
  const m = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim() : '';
}
function dup(map, value, file, type) {
  if (!value) return;
  const key = value.toLowerCase();
  if (map.has(key)) add('MEDIUM', file, 'Duplicate ' + type, 'Also in ' + map.get(key));
  else map.set(key, file);
}
walk(ROOT);
htmlFiles.sort();
const titles = new Map(), descriptions = new Map(), canonicals = new Map(), canonicalByFile = new Map();
let badH1 = 0, badJson = 0, missingAlt = 0, missingDims = 0;
for (const file of htmlFiles) {
  const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const head = (html.match(/<head\b[\s\S]*?<\/head>/i) || [''])[0];
  if (/\bnoindex\b/i.test(meta(html, 'robots'))) continue;
  const visibleHtml = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ');
  if (!head) add('HIGH', file, 'Missing or malformed head');
  if (!/<html\b[^>]*\blang=["\x27][^"\x27]+["\x27]/i.test(html)) add('MEDIUM', file, 'Missing html lang');
  if (!/<meta\b[^>]*charset=["\x27]?utf-8/i.test(head)) add('MEDIUM', file, 'Missing UTF-8 charset');
  if (!/name=["\x27]viewport["\x27]/i.test(head)) add('HIGH', file, 'Missing viewport');
  const t = title(html);
  if (!t) add('HIGH', file, 'Missing title');
  dup(titles, t, file, 'title');
  const d = meta(html, 'description').trim();
  if (!d) add('MEDIUM', file, 'Missing meta description');
  dup(descriptions, d, file, 'meta description');
  const robots = meta(html, 'robots');
  if (!robots) add('MEDIUM', file, 'Missing explicit meta robots');
  else if (!/noindex/i.test(robots) && !/max-image-preview\s*:\s*large/i.test(robots)) add('MEDIUM', file, 'Indexable page missing max-image-preview:large');
  const canonical = relLink(html, 'canonical');
  if (!canonical) add('HIGH', file, 'Missing canonical');
  else {
    let full = '';
    try { full = new URL(canonical, SITE).href; } catch (_) {}
    if (full) {
      dup(canonicals, full, file, 'canonical');
      canonicalByFile.set(file, full);
      if (!resolve(file, full)) add('HIGH', file, 'Canonical does not resolve', full);
    }
  }
  const h1 = (visibleHtml.match(/<h1\b/gi) || []).length;
  if (h1 !== 1) { badH1++; add('MEDIUM', file, 'Expected exactly one H1', 'Found ' + h1); }
  const jsonBlocks = html.match(/<script\b[^>]*type=["\x27]application\/ld\+json["\x27][^>]*>[\s\S]*?<\/script>/gi) || [];
  for (const block of jsonBlocks) {
    const body = block.replace(/^<script\b[^>]*>/i, '').replace(/<\/script>$/i, '').trim();
    try { JSON.parse(body); } catch (e) { badJson++; add('HIGH', file, 'Invalid JSON-LD', e.message); }
  }
  if (!/property=["\x27]og:title["\x27]/i.test(head)) add('MEDIUM', file, 'Missing og:title');
  if (!/property=["\x27]og:description["\x27]/i.test(head)) add('MEDIUM', file, 'Missing og:description');
  if (!/property=["\x27]og:image["\x27]/i.test(head)) add('MEDIUM', file, 'Missing og:image');
  if (!/name=["\x27]twitter:card["\x27][^>]*content=["\x27]summary_large_image["\x27]/i.test(head)) add('LOW', file, 'Twitter card not summary_large_image');
  const imgs = visibleHtml.match(/<img\b[^>]*>/gi) || [];
  imgs.forEach((tag, i) => {
    if (getAttr(tag, 'alt') === null) { missingAlt++; add('MEDIUM', file, 'Image missing alt', 'Image #' + (i + 1)); }
    if (getAttr(tag, 'width') === null || getAttr(tag, 'height') === null) { missingDims++; add('LOW', file, 'Image missing width/height', 'Image #' + (i + 1)); }
    const src = getAttr(tag, 'src');
    if (src && !/^(https?:|data:|blob:)/i.test(src) && !resolve(file, src)) add('HIGH', file, 'Broken local image', src);
    if (src && /^https?:/i.test(src)) {
      try { if (new URL(src).origin === SITE && !resolve(file, src)) add('HIGH', file, 'Broken local image', src); } catch (_) {}
    }
  });
  const refs = visibleHtml.match(/<(?:a|link|source)\b[^>]*>/gi) || [];
  refs.forEach(tag => {
    const name = (tag.match(/^<(\w+)/) || [])[1].toLowerCase();
    const raw = getAttr(tag, (name === 'a' || name === 'link') ? 'href' : 'src');
    if (!raw || /^(#|mailto:|tel:|javascript:|data:|blob:)/i.test(raw)) return;
    let u;
    try { u = new URL(raw, SITE + '/' + file); } catch (_) { return; }
    if (u.origin !== SITE || /^\/detail\.html$/i.test(u.pathname)) return;
    if (!resolve(file, raw)) add('HIGH', file, 'Broken internal link or asset', raw);
  });
}

for (const file of files.filter(name => /\\.css$/i.test(name))) {
  const css = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const urls = [...css.matchAll(/url\\(\\s*(['"]?)([^'")]+)\\1\\s*\\)/gi)].map(m => m[2].trim());
  for (const raw of urls) {
    if (!raw || /^(data:|https?:|#|blob:)/i.test(raw)) continue;
    if (!resolve(file, raw)) add('HIGH', file, 'Broken CSS asset reference', raw);
  }
  const imports = [...css.matchAll(/@import\\s+(?:url\\()?\\s*['"]([^'"]+)['"]/gi)].map(m => m[1]);
  for (const raw of imports) {
    if (/^(https?:|data:)/i.test(raw)) continue;
    if (!resolve(file, raw)) add('HIGH', file, 'Broken CSS import', raw);
  }
}

const robotsPath = path.join(ROOT, 'robots.txt');
if (!fs.existsSync(robotsPath)) add('HIGH', 'robots.txt', 'Missing robots.txt');
else {
  const robotsTxt = fs.readFileSync(robotsPath, 'utf8');
  if (!/^\\s*Sitemap:\\s*https:\\/\\/factzone\\.online\\/sitemap\\.xml\\s*$/im.test(robotsTxt)) add('MEDIUM', 'robots.txt', 'Missing canonical sitemap directive');
  if (/^\\s*Disallow:\\s*\\/\\s*$/im.test(robotsTxt)) add('HIGH', 'robots.txt', 'Root directory is disallowed');
}

const feedPath = path.join(ROOT, 'feed.xml');
if (fs.existsSync(feedPath)) {
  const feed = fs.readFileSync(feedPath, 'utf8');
  if (!/<rss\\b/i.test(feed) || !/<channel>/i.test(feed) || !/<title>[^<]+<\\/title>/i.test(feed)) add('MEDIUM', 'feed.xml', 'RSS feed structure appears incomplete');
} else add('LOW', 'feed.xml', 'RSS feed is not present');

const sitemap = path.join(ROOT, 'sitemap.xml');
if (fs.existsSync(sitemap)) {
  const xml = fs.readFileSync(sitemap, 'utf8');
  const locs = [...xml.matchAll(/<loc>([\s\S]*?)<\/loc>/gi)].map(m => m[1].trim());
  const seen = new Set();
  locs.forEach(loc => {
    if (seen.has(loc)) add('HIGH', 'sitemap.xml', 'Duplicate URL', loc);
    seen.add(loc);
    if (!resolve('sitemap.xml', loc)) add('HIGH', 'sitemap.xml', 'URL does not resolve', loc);
  });
  for (const [file, canonical] of canonicalByFile) {
    const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
    if (/noindex/i.test(meta(html, 'robots'))) continue;
    if (!seen.has(canonical)) add('MEDIUM', file, 'Indexable page missing from sitemap', canonical);
  }
} else add('HIGH', 'sitemap.xml', 'Missing sitemap');
const count = p => issues.filter(x => x.priority === p).length;
const report = [
  '# FactZone SEO Audit Report',
  '',
  '- HTML pages scanned: ' + htmlFiles.length,
  '- Repository files scanned: ' + files.length,
  '- High: ' + count('HIGH') + ' | Medium: ' + count('MEDIUM') + ' | Low: ' + count('LOW'),
  '- Pages with non-single H1: ' + badH1,
  '- Invalid JSON-LD blocks: ' + badJson,
  '- Images missing alt: ' + missingAlt,
  '- Images missing width/height: ' + missingDims,
  '',
  '| Priority | File | Issue | Detail |',
  '|---|---|---|---|',
  ...issues.map(x => '| ' + x.priority + ' | ' + x.file + ' | ' + x.issue.replace(/\|/g, '\\|') + ' | ' + x.detail.replace(/\|/g, '\\|') + ' |')
].join('\n') + '\n';
fs.writeFileSync(path.join(ROOT, 'seo-audit-report.md'), report);
console.log(report);
if (count('HIGH')) process.exitCode = 1;
