#!/usr/bin/env node
'use strict';

/**
 * FactZone repository SEO audit.
 * Run: node scripts/seo-audit.js
 * Uses only Node built-ins; does not make network requests or modify files.
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SITE = 'https://factzone.online';
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const htmlFiles = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.html')) {
      htmlFiles.push(path.relative(ROOT, full).split(path.sep).join('/'));
    }
  }
}
walk(ROOT);

const issues = [];
const pages = [];
const incoming = new Map(htmlFiles.map(file => [file, 0]));
const titleMap = new Map();
const descMap = new Map();

function add(level, file, message) { issues.push({ level, file, message }); }
function decodePath(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}
function resolveLocal(raw, fromFile) {
  let value = raw.trim().replace(/&amp;/g, '&');
  if (!value || value.startsWith('#') || /^(data:|javascript:|mailto:|tel:|blob:)/i.test(value) || /\$\{|\{\{|escapeHtml\s*\(|^['\"]\s*\+/.test(value)) return null;
  if (/^(https?:)?\/\//i.test(value)) {
    if (!value.startsWith(SITE)) return null;
    value = value.slice(SITE.length);
  }
  value = value.split('#')[0].split('?')[0];
  if (value === '/detail.html' || value === 'detail.html') return fs.existsSync(path.join(ROOT, '404.html')) ? '404.html' : null;
  if (!value) value = '/';
  value = decodePath(value);
  let candidate = value.startsWith('/')
    ? path.posix.normalize(value.slice(1))
    : path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), value));
  if (candidate === '.') candidate = 'index.html';
  if (candidate.endsWith('/')) candidate += 'index.html';
  const possibilities = [candidate];
  if (!path.posix.extname(candidate)) {
    if (!candidate.startsWith('posts/')) possibilities.push(candidate + '.html', candidate + '/index.html');
  }
  return possibilities.find(p => fs.existsSync(path.join(ROOT, p)) && fs.statSync(path.join(ROOT, p)).isFile()) || possibilities[0];
}

for (const file of htmlFiles) {
  if (file.startsWith('templates/')) continue; // templates are fragments, not public pages
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const staticSource = source.replace(/<script\b(?![^>]*\bsrc\s*=)[^>]*>[\s\S]*?<\/script>/gi, '');
  const head = (source.match(/<head\b[\s\S]*?<\/head>/i) || [''])[0];
  const get = (re) => ((head.match(re) || [])[1] || '').trim();
  const title = get(/<title\b[^>]*>([\s\S]*?)<\/title>/i).replace(/\s+/g, ' ');
  const description = get(/<meta\b(?=[^>]*\bname=["']description["'])[^>]*\bcontent=["']([^"']*)["'][^>]*>/i);
  const robots = get(/<meta\b(?=[^>]*\bname=["']robots["'])[^>]*\bcontent=["']([^"']*)["'][^>]*>/i).toLowerCase();
  const canonical = get(/<link\b(?=[^>]*\brel=["']canonical["'])[^>]*\bhref=["']([^"']*)["'][^>]*>/i);
  const lang = ((source.match(/<html\b[^>]*\blang=["']([^"']+)/i) || [])[1] || '').toLowerCase();
  const h1Count = (source.match(/<h1\b/gi) || []).length;
  const imageTags = [...staticSource.matchAll(/<img\b[^>]*>/gi)].map(m => m[0]);
  const isNoindex = robots.includes('noindex');
  const page = { file, title, description, robots, canonical, lang, h1Count, imageCount: imageTags.length, isNoindex };
  pages.push(page);

  const exemptVerification = /^(google[0-9a-z]+\.html|pinterest-[^/]+\.html)$/i.test(file);
  if (!title && !isNoindex && !exemptVerification) add('HIGH', file, 'Missing or empty <title>.');
  if (!description && !isNoindex && !exemptVerification) add('MEDIUM', file, 'Missing meta description.');
  if (!isNoindex && !exemptVerification && !canonical) add('HIGH', file, 'Indexable page has no canonical URL.');
  if (file.startsWith('posts/') && canonical) {
    try {
      const canonicalUrl = new URL(canonical);
      const expectedPath = '/' + file;
      if (canonicalUrl.origin !== SITE || decodePath(canonicalUrl.pathname) !== expectedPath) {
        add('HIGH', file, 'Article canonical does not match its actual static file URL: ' + canonical);
      }
    } catch {
      add('HIGH', file, 'Article canonical is not a valid absolute URL: ' + canonical);
    }
  }
  if (!isNoindex && !exemptVerification && !robots) add('MEDIUM', file, 'Indexable page has no explicit meta robots.');
  if (!lang && !exemptVerification) add('LOW', file, 'Missing html lang attribute.');
  if (!exemptVerification && !/<meta\b[^>]*charset=["']?utf-8/i.test(head)) add('LOW', file, 'Missing UTF-8 charset declaration.');
  if (!exemptVerification && !/<meta\b[^>]*name=["']viewport["']/i.test(head)) add('MEDIUM', file, 'Missing mobile viewport.');
  const staticH1Count = (staticSource.match(/<h1\b/gi) || []).length;
  if (!isNoindex && !exemptVerification && staticH1Count !== 1) add('MEDIUM', file, 'Expected exactly one H1; found ' + staticH1Count + '.');
  if (!isNoindex && !exemptVerification && !/max-image-preview\s*:\s*large/i.test(robots)) add('MEDIUM', file, 'Indexable page does not opt into large image previews.');
  if (!isNoindex && !exemptVerification && !/property=["']og:image["']/i.test(head)) add('MEDIUM', file, 'Missing og:image.');
  if (!isNoindex && !exemptVerification && !/(?:name|property)=["']twitter:card["'][^>]*content=["']summary_large_image["']/i.test(head)) add('LOW', file, 'Twitter card is not summary_large_image.');
  if (!isNoindex && !exemptVerification && title) {
    const key = title.toLowerCase().replace(/\s+/g, ' ');
    if (!titleMap.has(key)) titleMap.set(key, []);
    titleMap.get(key).push(file);
  }
  if (!isNoindex && !exemptVerification && description) {
    const key = description.toLowerCase().replace(/\s+/g, ' ');
    if (!descMap.has(key)) descMap.set(key, []);
    descMap.get(key).push(file);
  }

  for (const tag of imageTags) {
    if (isNoindex) continue; // private admin and verification pages are not public SEO targets
    if (!/\balt\s*=/.test(tag)) add('MEDIUM', file, 'Image missing alt attribute: ' + tag.slice(0, 150));
    if (!/\bwidth\s*=/.test(tag) || !/\bheight\s*=/.test(tag)) add('LOW', file, 'Image missing explicit width/height: ' + tag.slice(0, 150));
  }

  const refs = [...staticSource.matchAll(/\b(?:href|src|poster)\s*=\s*(["'])(.*?)\1/gi)];
  for (const match of refs) {
    const raw = match[2];
    const target = resolveLocal(raw, file);
    if (target === null) continue;
    if (!fs.existsSync(path.join(ROOT, target))) {
      add('HIGH', file, 'Broken local reference "' + raw + '" (resolved as ' + target + ').');
    } else if (incoming.has(target)) {
      incoming.set(target, incoming.get(target) + 1);
    }
  }
}

for (const [title, files] of titleMap) if (files.length > 1) add('MEDIUM', files.join(', '), 'Duplicate title: "' + title + '".');
for (const [description, files] of descMap) if (files.length > 1) add('LOW', files.join(', '), 'Duplicate meta description across ' + files.length + ' pages.');

let sitemapUrls = [];
const sitemapPath = path.join(ROOT, 'sitemap.xml');
if (fs.existsSync(sitemapPath)) {
  const xml = fs.readFileSync(sitemapPath, 'utf8');
  sitemapUrls = [...xml.matchAll(/<loc>([\s\S]*?)<\/loc>/gi)].map(m => m[1].trim());
  if (!/<urlset\b/i.test(xml) || !/<\/urlset>/i.test(xml)) add('HIGH', 'sitemap.xml', 'Malformed sitemap root element.');
  const seen = new Set();
  for (const url of sitemapUrls) {
    if (seen.has(url)) add('MEDIUM', 'sitemap.xml', 'Duplicate URL: ' + url);
    seen.add(url);
    if (!url.startsWith(SITE + '/')) add('HIGH', 'sitemap.xml', 'URL is outside canonical site host: ' + url);
  }
  for (const page of pages.filter(p => !p.isNoindex && p.canonical)) {
    const canonicalPath = decodePath(page.canonical.replace(SITE, '')).replace(/^\//, '');
    const expected = canonicalPath || 'index.html';
    const isPost = page.file.startsWith('posts/');
    if (isPost && !sitemapUrls.some(u => decodePath(u.replace(SITE + '/', '')) === expected)) {
      add('MEDIUM', page.file, 'Indexable static post canonical is not present in sitemap.xml (check Firestore publish state before adding).');
    }
  }
} else add('HIGH', 'sitemap.xml', 'Missing sitemap.xml.');

const robotsPath = path.join(ROOT, 'robots.txt');
if (!fs.existsSync(robotsPath)) add('HIGH', 'robots.txt', 'Missing robots.txt.');
else if (!/Sitemap:\s*https:\/\/factzone\.online\/sitemap\.xml/i.test(fs.readFileSync(robotsPath, 'utf8'))) {
  add('MEDIUM', 'robots.txt', 'Sitemap directive is missing or does not point to the canonical sitemap.');
}
const feedPath = path.join(ROOT, 'feed.xml');
if (!fs.existsSync(feedPath)) add('LOW', 'feed.xml', 'RSS feed is missing.');
else {
  const feed = fs.readFileSync(feedPath, 'utf8');
  if (!/<rss\b/i.test(feed) || !/<channel>/i.test(feed) || !/<\/rss>/i.test(feed)) {
    add('MEDIUM', 'feed.xml', 'RSS feed does not contain the expected RSS/channel structure.');
  }
}

for (const [file, count] of incoming) {
  if (count === 0 && !file.startsWith('templates/') && !['404.html', 'google52c17789c51a8372.html', 'pinterest-3901f.html', 'admin.html', 'mpadmin.html', 'instagram-firebase.html'].includes(file)) {
    add('LOW', file, 'No static HTML reference found (possible orphan; runtime-generated links are not counted).');
  }
}

const rank = { HIGH: 0, MEDIUM: 1, LOW: 2 };
issues.sort((a, b) => rank[a.level] - rank[b.level] || a.file.localeCompare(b.file));
const summary = { htmlFiles: htmlFiles.length, sitemapUrls: sitemapUrls.length, high: 0, medium: 0, low: 0 };
for (const issue of issues) summary[issue.level.toLowerCase()]++;
console.log('FactZone SEO repository audit');
console.log(JSON.stringify(summary, null, 2));
for (const issue of issues) console.log('[' + issue.level + '] ' + issue.file + ': ' + issue.message);
