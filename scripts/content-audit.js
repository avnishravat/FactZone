#!/usr/bin/env node
'use strict';

// Editorial quality audit for generated article pages.
// This is intentionally advisory: keyword overlap is a review signal, not proof
// that an article is irrelevant. It never changes or unpublishes content.

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const POSTS_DIR = path.join(ROOT, 'posts');
const REPORT_PATH = path.join(ROOT, 'content-audit-report.md');

const STOP_WORDS = new Set([
  'में', 'क्यों', 'क्या', 'कैसे', 'है', 'हैं', 'था', 'थे', 'हो', 'होता',
  'होती', 'होते', 'का', 'की', 'के', 'और', 'एक', 'यह', 'इस', 'उस',
  'से', 'पर', 'को', 'भी', 'तो', 'लिए', 'तक', 'द्वारा', 'अपना', 'अपने',
  'अपनी', 'क्या', 'किस', 'किसी', 'कौन', 'कब', 'जहां', 'जब', 'जो',
  'the', 'what', 'why', 'how', 'when', 'where', 'is', 'are', 'was',
  'were', 'a', 'an', 'of', 'to', 'and', 'or', 'in', 'on', 'for', 'with'
]);

function decodeEntities(value) {
  return String(value || '')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function textOnly(html) {
  return decodeEntities(String(html || '')
    .replace(/<!--([\s\S]*?)-->/g, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function words(value) {
  return value.match(/[\p{L}\p{N}]+/gu) || [];
}

function tokens(value) {
  return words(value.toLocaleLowerCase('hi')).filter(token =>
    token.length >= 2 && !STOP_WORDS.has(token)
  );
}

function extract(html, pattern) {
  const match = html.match(pattern);
  return match ? match[1] : '';
}

function auditFile(file) {
  const html = fs.readFileSync(file, 'utf8');
  const title = textOnly(extract(html, /<h1\b[^>]*>([\s\S]*?)<\/h1>/i)) ||
    textOnly(extract(html, /<title\b[^>]*>([\s\S]*?)<\/title>/i));
  const contentHtml = extract(html, /<div\b[^>]*class=["'][^"']*\bcontent\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  const contentText = textOnly(contentHtml);
  const contentWords = words(contentText);
  const opening = textOnly((contentHtml.match(/^(?:[\s\S]*?<p\b[^>]*>)([\s\S]*?)<\/p>/i) || [])[1] || contentText.slice(0, 900));
  const titleTokens = [...new Set(tokens(title))];
  const openingTokens = new Set(tokens(opening));
  const matched = titleTokens.filter(token => openingTokens.has(token));
  const overlap = titleTokens.length ? matched.length / titleTokens.length : 1;
  const issues = [];

  if (!contentHtml || contentWords.length === 0) issues.push('Article body missing or empty');
  else if (contentWords.length < 450) issues.push('Short article body (<450 words)');
  else if (contentWords.length < 650) issues.push('Below current 650-word publishing target');
  if (titleTokens.length >= 2 && matched.length === 0) {
    issues.push('Review title/topic alignment: no distinctive title term appears in the opening paragraph');
  }

  return {
    file: path.relative(ROOT, file).replace(/\\/g, '/'),
    title,
    count: contentWords.length,
    overlap: titleTokens.length ? matched.length + '/' + titleTokens.length : 'n/a',
    titleKey: title.toLocaleLowerCase('hi').replace(/[\\p{P}\\p{S}\\s]+/gu, ' ').trim(),
    bodyKey: contentText.toLocaleLowerCase('hi').replace(/[^\\p{L}\\p{N}]+/gu, ' ').trim().slice(0, 1400),
    issues
  };
}

function main() {
  if (!fs.existsSync(POSTS_DIR)) {
    fs.writeFileSync(REPORT_PATH, '# FactZone Content Quality Audit\n\nNo posts/ directory found.\n');
    console.log('No posts/ directory found; wrote an empty content audit report.');
    return;
  }

  const files = fs.readdirSync(POSTS_DIR)
    .filter(name => name.toLowerCase().endsWith('.html'))
    .sort()
    .map(name => path.join(POSTS_DIR, name));
  const results = files.map(auditFile);
  const flagged = results.filter(result => result.issues.length);
  const short = results.filter(result => result.count < 450);
  const underTarget = results.filter(result => result.count >= 450 && result.count < 650);
  const mismatch = results.filter(result => result.issues.some(issue => issue.startsWith('Review title/topic')));
  const groupsByKey = (key) => {
    const groups = new Map();
    for (const result of results) {
      const value = result[key];
      if (!value || value.length < 50) continue;
      if (!groups.has(value)) groups.set(value, []);
      groups.get(value).push(result.file);
    }
    return [...groups.values()].filter(group => group.length > 1);
  };
  const duplicateTitles = groupsByKey('titleKey');
  const duplicateBodies = groupsByKey('bodyKey');

  const lines = [
    '# FactZone Content Quality Audit',
    '',
    '- Article pages scanned: ' + results.length,
    '- Below 450 words: ' + short.length,
    '- 450–649 words (below current publishing target): ' + underTarget.length,
    '- Title/opening alignment reviews: ' + mismatch.length,
    '- Duplicate title groups: ' + duplicateTitles.length,
    '- Near-identical opening/body groups: ' + duplicateBodies.length,
    '- Total articles flagged for manual review: ' + flagged.length,
    '',
    '> Word count and title-term overlap are screening signals only. A low overlap does not prove an article is inaccurate; manually review flagged pages before editing, redirecting, or changing indexability.',
    '',
    '| File | Article words | Title terms found in opening | Review notes |',
    '|---|---:|---:|---|'
  ];
  for (const result of results) {
    if (!result.issues.length) continue;
    lines.push('| ' + result.file.replace(/\|/g, '\\|') + ' | ' + result.count + ' | ' +
      result.overlap + ' | ' + result.issues.join('; ').replace(/\|/g, '\\|') + ' |');
  }
  if (!flagged.length) lines.push('| No flagged articles | — | — | All scanned pages passed these basic screening checks. |');
  lines.push('', '## Duplicate title groups', '');
  if (!duplicateTitles.length) lines.push('No exact normalized duplicate titles detected.');
  for (const group of duplicateTitles) lines.push('- ' + group.join('; '));
  lines.push('', '## Near-identical body groups', '',
    '> These groups share the same normalized first 1,400 characters; they need human review before merging or redirecting.');
  if (!duplicateBodies.length) lines.push('No matching opening/body fingerprints detected.');
  for (const group of duplicateBodies) lines.push('- ' + group.join('; '));
  lines.push('', '## Full inventory', '', '| File | Article words |', '|---|---:|');
  for (const result of results) lines.push('| ' + result.file + ' | ' + result.count + ' |');

  const report = lines.join('\n') + '\n';
  fs.writeFileSync(REPORT_PATH, report);
  console.log(report);
}

main();
