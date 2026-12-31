#!/usr/bin/env node
/**
 * FactZone static SEO generator
 * -------------------------------------------------------------------------
 * Reads every document in the Firestore "posts" collection and generates:
 *   - posts/<slug>.html            one flat static file per article
 *   - categories/<cat>/index.html  one listing page per category
 *   - sitemap.xml                  homepage + tools.html + articles + categories
 *   - index.html                   real <a href> links injected between the
 *                                   SSG:CRAWLABLE-LINKS markers (nothing else
 *                                   in the file is touched)
 *
 * Article URL: https://factzone.online/posts/<slug>.html  (flat file, no folder)
 *
 * Any post missing a `slug` field gets one assigned (from its title, made
 * unique) and written back to Firestore once. Existing slugs are never
 * changed.
 *
 * Usage:
 *   node scripts/generate-static.js
 *     Live mode. Requires FIREBASE_SERVICE_ACCOUNT_FACTZONE env var to hold
 *     the full JSON of a Firebase service-account key.
 *
 *   node scripts/generate-static.js --dry-run=scripts/fixtures/sample-posts.json
 *     Test mode. Reads posts from a local JSON file instead of Firestore and
 *     never writes back to Firestore (slug backfill is only logged). Lets
 *     you check the generator's output without touching production data.
 * -------------------------------------------------------------------------
 */

const fs = require('fs');
const path = require('path');
const sanitizeHtml = require('sanitize-html');
const sharp = require('sharp');

const ROOT = path.join(__dirname, '..');
const SITE_URL = 'https://factzone.online';

const CATEGORY_LABELS = {
  science: 'Science / विज्ञान',
  tech:    'Tech / तकनीक',
  history: 'History / इतिहास',
  mystery: 'Mystery / रहस्य',
  viral:   'Viral / रोचक तथ्य'
};
const CATEGORY_ORDER = ['science', 'history', 'tech', 'mystery', 'viral'];

// Keep the older duplicate URL reachable as a redirect, but exclude it from
// generated article listings, homepage links, RSS and sitemap.
const LEGACY_POST_REDIRECTS = {
  'how-website-opens-on-internet': 'how-website-opens-on-internet-in-hindi'
};

const CATEGORY_SEO = {
  science: { title: 'विज्ञान के रोचक तथ्य और सवालों के जवाब | FactZone', description: 'विज्ञान से जुड़े सवालों के आसान हिंदी जवाब पढ़ें। जानें प्रकृति, मानव शरीर, अंतरिक्ष और रोजमर्रा की चीजों के पीछे का वैज्ञानिक कारण।', intro: 'प्रकृति, मानव शरीर, अंतरिक्ष और रोजमर्रा की घटनाओं के पीछे छिपे वैज्ञानिक कारणों को आसान हिंदी में समझें।' },
  tech: { title: 'टेक्नोलॉजी और AI की जानकारी हिंदी में | FactZone', description: 'टेक्नोलॉजी, आर्टिफिशियल इंटेलिजेंस, मोबाइल, इंटरनेट और डिजिटल दुनिया से जुड़ी उपयोगी जानकारी आसान हिंदी में पढ़ें।', intro: 'AI, मोबाइल, इंटरनेट, साइबर सुरक्षा और तेजी से बदलती डिजिटल तकनीक से जुड़ी जानकारी और व्याख्याएँ पढ़ें।' },
  history: { title: 'इतिहास की रोचक घटनाएँ और तथ्य | FactZone', description: 'भारत और दुनिया के इतिहास से जुड़ी महत्वपूर्ण घटनाएँ, सभ्यताएँ और कम-जाने-पहचाने तथ्य सरल हिंदी में जानें।', intro: 'भारत और दुनिया की सभ्यताओं, ऐतिहासिक घटनाओं और अतीत को समझने वाली कहानियों के बारे में पढ़ें।' },
  mystery: { title: 'रहस्य और अनसुलझे सवालों के तथ्य | FactZone', description: 'दुनिया के रहस्यमयी स्थानों, अनसुलझे सवालों और चर्चित घटनाओं के पीछे उपलब्ध तथ्यों को हिंदी में जानें।', intro: 'रहस्यमयी स्थानों और अनसुलझे सवालों को सनसनी से नहीं, उपलब्ध तथ्यों और प्रमाणों के आधार पर समझें।' },
  viral: { title: 'रोचक तथ्य और हैरान करने वाली जानकारियाँ | FactZone', description: 'दुनिया, प्रकृति, विज्ञान और रोजमर्रा की जिंदगी से जुड़े रोचक तथ्य और हैरान करने वाली जानकारियाँ हिंदी में पढ़ें।', intro: 'दुनिया और रोजमर्रा की जिंदगी से जुड़े ऐसे रोचक तथ्य जानें जिनके पीछे वास्तविक जानकारी और तर्क मौजूद हैं।' }
};

// Normalize legacy/admin category labels so every post lands on the correct static category page.
function normalizeCategory(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase();
  if (!raw) return '';
  if (raw === 'science' || raw.includes('science') || raw.includes('विज्ञान')) return 'science';
  if (raw === 'tech' || raw.includes('technology') || raw.includes('tech') || raw.includes('तकनीक') || raw.includes('टेक')) return 'tech';
  if (raw === 'history' || raw.includes('history') || raw.includes('इतिहास')) return 'history';
  if (raw === 'mystery' || raw.includes('mystery') || raw.includes('रहस्य')) return 'mystery';
  if (raw === 'viral' || raw.includes('viral') || raw.includes('रोचक तथ्य') || raw === 'रोचक') return 'viral';
  return raw;
}

const DRY_RUN_ARG = process.argv.find(a => a.startsWith('--dry-run='));
const DRY_RUN_FIXTURE = DRY_RUN_ARG ? DRY_RUN_ARG.split('=')[1] : null;

// ---------------------------------------------------------------------------
// Slug helpers - byte-identical logic to admin.html's slugify()/makeUniqueSlug()
// so a slug the generator assigns looks exactly like one the admin panel would.
// ---------------------------------------------------------------------------
function slugify(str) {
  let s = String(str == null ? '' : str).trim().toLowerCase();
  s = s.replace(/[^\p{L}\p{N}\p{M}]+/gu, '-');
  s = s.replace(/^-+|-+$/g, '');
  return s;
}

function makeUniqueSlug(baseSlug, existingSlugs) {
  if (!baseSlug) baseSlug = 'post';
  if (!existingSlugs.has(baseSlug)) return baseSlug;
  let i = 2;
  while (existingSlugs.has(`${baseSlug}-${i}`)) i++;
  return `${baseSlug}-${i}`;
}

// ---------------------------------------------------------------------------
// Date / text helpers - mirror detail.html's toSafeDate()/formatDate()/readingTime()
// ---------------------------------------------------------------------------
function toSafeDate(val) {
  if (val === undefined || val === null || val === '') return null;
  if (val && typeof val.toDate === 'function') {
    // Firestore Admin SDK Timestamp instance
    const d = val.toDate();
    return isNaN(d.getTime()) ? null : d;
  }
  let d;
  if (typeof val === 'number') {
    d = new Date(val);
  } else if (typeof val === 'string' && /^\d+$/.test(val)) {
    let num = Number(val);
    if (val.length <= 10) num = num * 1000;
    d = new Date(num);
  } else {
    d = new Date(val);
  }
  return isNaN(d.getTime()) ? null : d;
}

function formatDate(iso) {
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  } catch (e) { return ''; }
}

function readingTime(text) {
  const words = (text || '').trim().split(/\s+/).filter(Boolean).length;
  const mins = Math.max(1, Math.round(words / 200));
  return mins + ' min read';
}

function stripHtml(html) {
  return (html || '').replace(/<[^>]*>/g, '').replace(/\n/g, ' ');
}

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function sanitizeContent(html, fallbackAlt = 'FactZone article image') {
  return sanitizeHtml(html || '', {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat(['img', 'span', 'u', 's', 'h2']),
    transformTags: {
      h1: 'h2',
      img: (tagName, attribs) => ({
        tagName: 'img',
        attribs: { ...attribs, alt: String(attribs.alt || fallbackAlt), loading: attribs.loading || 'lazy', decoding: attribs.decoding || 'async' }
      })
    },
    allowedAttributes: Object.assign({}, sanitizeHtml.defaults.allowedAttributes, {
      a: ['href', 'name', 'target', 'rel'],
      img: ['src', 'srcset', 'alt', 'title', 'width', 'height', 'loading', 'decoding'],
      span: ['style'],
      p: ['style'],
      div: ['style']
    }),
    allowedSchemes: ['http', 'https', 'mailto', 'tel']
  });
}

// ---------------------------------------------------------------------------
// Template helpers
// ---------------------------------------------------------------------------
function readTemplate(name) {
  return fs.readFileSync(path.join(ROOT, 'templates', name), 'utf8');
}

// Write generated output only when its bytes actually change. This keeps unchanged
// static pages untouched across builds and avoids needless GitHub commits/deploys.
function writeIfChanged(filePath, content) {
  let previous = null;
  try { previous = fs.readFileSync(filePath, 'utf8'); } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (previous === content) {
    console.log('Unchanged, kept existing file: ' + path.relative(ROOT, filePath));
    return false;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  console.log('Updated generated file: ' + path.relative(ROOT, filePath));
  return true;
}

function fillTemplate(tpl, data) {
  return tpl.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in data ? String(data[k]) : ''));
}



// ---------------------------------------------------------------------------
// Image optimization: download remote post images and save local WebP copies.
// If a source cannot be fetched/converted, preserve its original URL.
// ---------------------------------------------------------------------------
const ASSETS_DIR = path.join(ROOT, 'assets');
const imageCache = new Map();

function isLocalAsset(url) {
  return typeof url === 'string' && (url.startsWith('/assets/') || url.startsWith('assets/'));
}

async function imageToWebp(sourceUrl, outputName) {
  if (!sourceUrl || typeof sourceUrl !== 'string') return sourceUrl;
  const source = sourceUrl.trim();
  if (!/^https?:\/\//i.test(source) || isLocalAsset(source) || source.startsWith('data:')) return source;
  const cacheKey = source + '|' + outputName;
  if (imageCache.has(cacheKey)) return imageCache.get(cacheKey);

  const task = (async () => {
    try {
      // Reuse an existing WebP for this post/image slot instead of downloading and
      // recompressing it on every scheduled generator run.
      const outputPath = path.join(ASSETS_DIR, outputName);
      if (fs.existsSync(outputPath)) {
        console.log('WebP already exists; reused: /assets/' + outputName);
        return '/assets/' + outputName;
      }

      const response = await fetch(source, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'FactZone-Image-Optimizer/1.0' } });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const type = (response.headers.get('content-type') || '').toLowerCase();
      if (type && !type.startsWith('image/')) throw new Error('Source is not an image');
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length || bytes.length > 15 * 1024 * 1024) throw new Error('Image is empty or larger than 15 MB');
      fs.mkdirSync(ASSETS_DIR, { recursive: true });
      await sharp(bytes, { failOn: 'none' }).rotate().webp({ quality: 82, effort: 4 }).toFile(outputPath);
      console.log('WebP saved: /assets/' + outputName);
      return '/assets/' + outputName;
    } catch (err) {
      console.warn('WebP conversion skipped for ' + source + ': ' + err.message);
      return source;
    }
  })();
  imageCache.set(cacheKey, task);
  return task;
}

// Keep known replacement images for posts whose old external image hosts returned 404.
const RECOVERED_COVER_IMAGES = {
  'why-sky-appears-blue-scientific-reason-hindi': '/assets/why-sky-appears-blue.webp',
  'why-honey-never-spoils-expiration-date-science-hindi': '/assets/why-honey-never-spoils.webp',
  'neuralink-brain-chip-जानिए-इंसान-कैसे-बनेगा-superhuman': '/assets/neuralink-brain-chip.webp',
  'why-face-looks-weird-in-mirror-science-in-hindi': '/assets/why-face-looks-weird-in-mirror.webp'
};

async function optimizePostImages(posts) {
  for (const post of posts) {
    const recoveredImage = RECOVERED_COVER_IMAGES[String(post.slug || '')];
    if (recoveredImage) {
      post.image = recoveredImage;
      console.log('Using recovered local cover image for: ' + post.slug + ' -> ' + recoveredImage);
    }
    const slug = String(post.slug || post.id || 'post').replace(/[^\p{L}\p{N}\p{M}-]+/gu, '-').slice(0, 140) || 'post';
    const matches = typeof post.content === 'string'
      ? [...post.content.matchAll(/(<img\b[^>]*?\bsrc\s*=\s*)(["'])(https?:\/\/[^"']+)\2/gi)]
      : [];

    // Convert embedded images first, so a working article image can repair a missing/broken cover.
    let firstUsableInlineImage = '';
    let index = 0;
    for (const match of matches) {
      index++;
      const converted = await imageToWebp(match[3], slug + '-inline-' + index + '.webp');
      if (converted !== match[3] && !firstUsableInlineImage) firstUsableInlineImage = converted;
      if (converted !== match[3]) {
        const replacement = match[1] + match[2] + converted + match[2];
        post.content = post.content.replace(match[0], replacement);
      }
    }

    if (post.image) {
      const originalCover = post.image;
      post.image = await imageToWebp(originalCover, slug + '.webp');
      // If the cover link cannot be downloaded, use the first article image that converted successfully.
      if (post.image === originalCover && firstUsableInlineImage) post.image = firstUsableInlineImage;
    } else if (firstUsableInlineImage) {
      // Admin article content already has an image link; reuse it as the cover.
      post.image = firstUsableInlineImage;
      console.log('Cover image recovered from article content for: ' + slug);
    } else {
      console.warn('No image URL found in admin post or article content for: ' + slug);
    }
  }
}

// ---------------------------------------------------------------------------
// Firestore access (live) / fixture access (dry run)
// ---------------------------------------------------------------------------
async function loadPosts() {
  if (DRY_RUN_FIXTURE) {
    const fixturePath = path.isAbsolute(DRY_RUN_FIXTURE) ? DRY_RUN_FIXTURE : path.join(ROOT, DRY_RUN_FIXTURE);
    const raw = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
    console.log(`[dry-run] loaded ${raw.length} posts from ${fixturePath}`);
    return { db: null, posts: raw };
  }

  const admin = require('firebase-admin');
  const rawCred = process.env.FIREBASE_SERVICE_ACCOUNT_FACTZONE;
  if (!rawCred) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_FACTZONE env var is not set. ' +
      'Pass --dry-run=<fixture.json> to test without Firestore access.');
  }
  const serviceAccount = JSON.parse(rawCred);
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  const db = admin.firestore();

  const snap = await db.collection('posts').get();
  const posts = [];
  snap.forEach(doc => posts.push({ id: doc.id, ...doc.data() }));
  return { db, posts };
}

async function backfillSlugs(db, posts) {
  const existingSlugs = new Set(posts.map(p => p.slug).filter(Boolean));
  const toWrite = [];

  for (const post of posts) {
    if (post.slug) continue;
    const base = slugify(post.title || '') || `post-${post.id}`;
    const unique = makeUniqueSlug(base, existingSlugs);
    existingSlugs.add(unique);
    post.slug = unique;
    toWrite.push(post);
  }

  if (!toWrite.length) {
    console.log('Slug backfill: nothing to do, every post already has a slug.');
    return;
  }

  if (!db) {
    console.log(`[dry-run] would backfill ${toWrite.length} slug(s):`);
    toWrite.forEach(p => console.log(`  - ${p.id} -> "${p.slug}"`));
    return;
  }

  const batch = db.batch();
  toWrite.forEach(p => batch.update(db.collection('posts').doc(p.id), { slug: p.slug }));
  await batch.commit();
  console.log(`Slug backfill: assigned and saved ${toWrite.length} new slug(s).`);
}

// ---------------------------------------------------------------------------
// Per-post rendering
// ---------------------------------------------------------------------------
function buildJsonLd(post, ctx) {
  const url = ctx.canonicalUrl;
  const graph = [
    {
      '@type': 'Organization',
      '@id': `${SITE_URL}/#organization`,
      name: 'FactZone',
      url: `${SITE_URL}/`,
      logo: { '@type': 'ImageObject', url: `${SITE_URL}/logo.png`, width: 512, height: 512 },
      sameAs: ['https://www.instagram.com/avnish__1203/', 'https://www.youtube.com/@DirectionNews08'],
      contactPoint: {
        '@type': 'ContactPoint', contactType: 'customer support',
        email: 'avnishravat20@gmail.com', areaServed: 'IN', availableLanguage: ['Hindi', 'English']
      }
    },
    {
      '@type': 'WebSite', '@id': `${SITE_URL}/#website`, name: 'FactZone', url: `${SITE_URL}/`,
      inLanguage: 'hi', publisher: { '@id': `${SITE_URL}/#organization` }
    },
    {
      '@type': 'BreadcrumbList', '@id': `${url}#breadcrumb`,
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE_URL}/` },
        { '@type': 'ListItem', position: 2, name: ctx.categoryLabel, item: ctx.categoryUrl },
        { '@type': 'ListItem', position: 3, name: ctx.title, item: url }
      ]
    },
    {
      '@type': 'WebPage', '@id': `${url}#webpage`, url, name: ctx.title, description: ctx.desc,
      inLanguage: 'hi', isPartOf: { '@id': `${SITE_URL}/#website` },
      primaryImageOfPage: { '@type': 'ImageObject', '@id': `${url}#primaryimage`, url: ctx.image, caption: ctx.title },
      breadcrumb: { '@id': `${url}#breadcrumb` }, mainEntity: { '@id': `${url}#article` }
    },
    {
      '@type': ['Article', 'BlogPosting'], '@id': `${url}#article`, mainEntityOfPage: { '@id': `${url}#webpage` },
      headline: ctx.title, description: ctx.desc, image: [ctx.image], inLanguage: 'hi',
      articleSection: ctx.categoryLabel, wordCount: ctx.wordCount,
      datePublished: ctx.publishedISO, dateModified: ctx.updatedISO,
      author: { '@type': 'Person', '@id': `${SITE_URL}/#person-awaneesh`, name: 'Awaneesh', url: `${SITE_URL}/author.html` },
      publisher: { '@id': `${SITE_URL}/#organization` }
    }
  ];
  return JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }, null, 2);
}

function buildRelatedHtml(relatedPosts) {
  if (!relatedPosts.length) return '';
  return relatedPosts.map(p => {
    const img = escapeHtml(p.image || '/logo.png');
    const ttl = escapeHtml(p.title || '');
    return `<a href="/posts/${encodeURIComponent(p.slug)}.html" class="rc" aria-label="Read: ${ttl}">` +
           `<img src="${img}" loading="lazy" width="55" height="55" alt="${ttl}" onerror="this.style.display='none'">` +
           `<h3>${ttl}</h3></a>`;
  }).join('');
}

function buildPopularHtml(posts) {
  const seen = new Set();
  return posts.filter(p => {
    if (!p.slug || seen.has(p.slug)) return false;
    seen.add(p.slug);
    return true;
  }).slice(0, 5).map(p => {
    const img = escapeHtml(p.image || '/logo.png');
    const ttl = escapeHtml(p.title || 'FactZone Article');
    return `<a class="popular-card" href="/posts/${encodeURIComponent(p.slug)}.html"><img src="${img}" loading="lazy" width="78" height="62" alt="${ttl}" onerror="this.style.display='none'"><strong>${ttl}</strong></a>`;
  }).join('');
}

function renderArticle(post, allPosts, articleTpl) {
  const titleRaw = post.title || 'FactZone Educational Article';
  const contentRaw = post.content || '';
  const imageRaw = post.image || '/logo.png';
  const image = /^https?:\/\//i.test(imageRaw)
    ? imageRaw
    : SITE_URL + (String(imageRaw).startsWith('/') ? '' : '/') + imageRaw;
  const descRaw = stripHtml(contentRaw);
  const firstParagraphMatch = contentRaw.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
  const firstParagraph = firstParagraphMatch ? stripHtml(firstParagraphMatch[1]) : descRaw;
  const descriptionSource = String(post.desc || post.description || post.excerpt || firstParagraph).replace(/\s+/g, ' ').trim();
  const desc = descriptionSource.length > 160
    ? descriptionSource.slice(0, 157).replace(/\s+\S*$/, '') + '...'
    : descriptionSource;

  const createdDate = toSafeDate(post.createdAt);
  const publishedISO = createdDate ? createdDate.toISOString() : new Date().toISOString();
  const updatedDate = toSafeDate(post.updatedAt);
  const updatedISO = updatedDate ? updatedDate.toISOString() : publishedISO;

  const cleanText = stripHtml(contentRaw);
  const wordCount = cleanText.trim().split(/\s+/).filter(Boolean).length;

  const categorySlug = normalizeCategory(post.category);
  const categoryLabel = CATEGORY_LABELS[categorySlug] || post.category || 'Amazing Facts';
  const categoryUrl = categorySlug && CATEGORY_ORDER.includes(categorySlug) ? `${SITE_URL}/categories/${categorySlug}/` : `${SITE_URL}/`;
  const canonicalUrl = `${SITE_URL}/posts/${encodeURIComponent(post.slug)}.html`;

  const title = escapeHtml(titleRaw);
  const content = replaceLegacyArticleLinks(sanitizeContent(contentRaw, titleRaw), allPosts);
  const minsRead = readingTime(cleanText);
  const author = 'Awaneesh';

  const metaBits = [`<strong>Author:</strong> ${author}`, `<strong>Date:</strong> ${formatDate(publishedISO)}`];
  if (updatedISO !== publishedISO) metaBits.push(`<strong>Updated:</strong> ${formatDate(updatedISO)}`);
  metaBits.push(`<strong>Read Time:</strong> ${minsRead}`);
  const metaLine = metaBits.join(' &nbsp;•&nbsp; ');

  const shareUrl = encodeURIComponent(canonicalUrl);
  const shareText = encodeURIComponent(titleRaw + ' - Read more on FactZone:\n');

  const newestFirst = (a, b) =>
    (toSafeDate(b.createdAt) || 0) - (toSafeDate(a.createdAt) || 0);

  // Generate 15 unique related cards: 3 are used inside the article and 12 remain below it.
  // Prefer the same category, then fill from the newest posts in other categories.
  const sameCategory = allPosts
    .filter(p => p.slug && p.slug !== post.slug && p.category === post.category)
    .sort(newestFirst);
  const otherCategories = allPosts
    .filter(p => p.slug && p.slug !== post.slug && p.category !== post.category)
    .sort(newestFirst);
  const related = sameCategory.concat(otherCategories).slice(0, 15);

  const jsonLd = buildJsonLd(post, {
    canonicalUrl, title: titleRaw, desc, image, categoryLabel, categoryUrl,
    wordCount, publishedISO, updatedISO
  });

  const html = fillTemplate(articleTpl, {
    TITLE: title,
    META_DESCRIPTION: escapeHtml(desc),
    CANONICAL_URL: canonicalUrl,
    OG_IMAGE: escapeHtml(image),
    PUBLISHED_ISO: publishedISO,
    MODIFIED_ISO: updatedISO,
    CATEGORY_LABEL: escapeHtml(categoryLabel),
    CATEGORY_URL: categoryUrl,
    JSONLD: jsonLd,
    META_LINE: metaLine,
    CONTENT_HTML: content,
    SHARE_WHATSAPP_URL: `https://api.whatsapp.com/send?text=${shareText}${shareUrl}`,
    SHARE_FACEBOOK_URL: `https://www.facebook.com/sharer/sharer.php?u=${shareUrl}`,
    SHARE_TWITTER_URL: `https://twitter.com/intent/tweet?text=${shareText}&url=${shareUrl}`,
    RELATED_HTML: buildRelatedHtml(related),
    SIDEBAR_HTML: buildPopularHtml(allPosts.filter(p => p.slug && p.slug !== post.slug).slice().sort(newestFirst).slice(0, 5)),
    RELATED_SECTION_HIDDEN: related.length ? '' : ' style="display:none"',
    POST_ID: escapeHtml(post.id)
  });

  return { html, canonicalUrl, publishedISO, updatedISO };
}

function renderCategoryPage(category, posts, categoryTpl) {
  const label = CATEGORY_LABELS[category] || category;
  const seo = CATEGORY_SEO[category] || {
    title: label + ' से जुड़े रोचक लेख | FactZone',
    description: label + ' से जुड़े लेख और उपयोगी जानकारी आसान हिंदी में पढ़ें।',
    intro: label + ' से जुड़े लेख और जानकारी पढ़ें।'
  };
  const canonicalUrl = `${SITE_URL}/categories/${category}/`;
  const sorted = posts.slice().sort((a, b) => (toSafeDate(b.createdAt) || 0) - (toSafeDate(a.createdAt) || 0));

  const cards = sorted.map(p => {
    const img = escapeHtml(p.image || '/logo.png');
    const ttl = escapeHtml(p.title || 'Untitled');
    const cardText = String(p.desc || p.description || p.excerpt || stripHtml(p.content || '')).replace(/\s+/g, ' ').trim();
    const desc = escapeHtml(cardText.substring(0, 140));
    const d = toSafeDate(p.createdAt);
    const dateStr = d ? formatDate(d.toISOString()) : '';
    return `    <a class="post-card" href="/posts/${encodeURIComponent(p.slug)}.html">
      <img src="${img}" alt="${ttl}" loading="lazy" width="640" height="360" onerror="if(!this.dataset.fallbackApplied){this.dataset.fallbackApplied='true';this.src='/logo.png';}else{this.style.display='none';}">
      <div class="body">
        <div class="title">${ttl}</div>
        <div class="desc">${desc}</div>
        ${dateStr ? `<div class="date">${escapeHtml(dateStr)}</div>` : ''}
      </div>
    </a>`;
  }).join('\n');

  const jsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'BreadcrumbList', '@id': `${canonicalUrl}#breadcrumb`, itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE_URL}/` },
        { '@type': 'ListItem', position: 2, name: label, item: canonicalUrl }
      ] },
      { '@type': 'CollectionPage', '@id': canonicalUrl, url: canonicalUrl, name: seo.title,
        description: seo.description, inLanguage: 'hi', numberOfItems: sorted.length,
        breadcrumb: { '@id': `${canonicalUrl}#breadcrumb` },
        isPartOf: { '@id': `${SITE_URL}/#website` } }
    ]
  }, null, 2);

  const html = fillTemplate(categoryTpl, {
    CATEGORY_LABEL: escapeHtml(label),
    SEO_TITLE: escapeHtml(seo.title),
    META_DESCRIPTION: escapeHtml(seo.description),
    CATEGORY_INTRO: escapeHtml(seo.intro),
    ROBOTS: sorted.length ? 'index,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1' : 'noindex,follow',
    CANONICAL_URL: canonicalUrl,
    JSONLD: jsonLd,
    POST_COUNT: String(sorted.length),
    POST_CARDS_HTML: cards || '    <p class="empty">अभी इस श्रेणी में कोई लेख प्रकाशित नहीं है।</p>'
  });

  const latest = sorted[0];
  const lastmodDate = sorted.reduce((latestDate, post) => {
    const date = toSafeDate(post.updatedAt) || toSafeDate(post.createdAt);
    return date && (!latestDate || date > latestDate) ? date : latestDate;
  }, null);
  return { html, canonicalUrl, lastmod: lastmodDate ? lastmodDate.toISOString().slice(0, 10) : null };
}
// ---------------------------------------------------------------------------
// Homepage crawlable-links injection (index.html, between the SSG markers only)
// ---------------------------------------------------------------------------
function updateHomepageLinks(posts) {
  const indexPath = path.join(ROOT, 'index.html');
  const raw = fs.readFileSync(indexPath); // read as Buffer - index.html uses CRLF line endings
  const text = raw.toString('utf8');

  const startMarker = '<!-- SSG:CRAWLABLE-LINKS:START (do not edit by hand between these two markers - generator owns this block) -->';
  const endMarker = '<!-- SSG:CRAWLABLE-LINKS:END -->';
  const startIdx = text.indexOf(startMarker);
  const endIdx = text.indexOf(endMarker);

  if (startIdx === -1 || endIdx === -1) {
    console.warn('WARNING: SSG:CRAWLABLE-LINKS markers not found in index.html - homepage links were NOT updated.');
    return;
  }

  const sorted = posts.slice().sort((a, b) => (toSafeDate(b.createdAt) || 0) - (toSafeDate(a.createdAt) || 0));
  const linksHtml = sorted.map(p => {
    const ttl = escapeHtml(p.title || 'Untitled');
    const desc = escapeHtml(stripHtml(p.content || '').substring(0, 140));
    const img = escapeHtml(p.image || `${SITE_URL}/logo.png`);
    return `    <a href="/posts/${encodeURIComponent(p.slug)}.html" data-category="${escapeHtml(p.category || '')}">\r\n` +
           `      <img src="${img}" alt="${ttl}" width="300" height="120">\r\n` +
           `      <h2>${ttl}</h2>\r\n` +
           `      <p>${desc}</p>\r\n` +
           `    </a>`;
  }).join('\r\n');

  const before = text.slice(0, startIdx + startMarker.length);
  const after = text.slice(endIdx);
  const updated = `${before}\r\n${linksHtml}\r\n  ${after}`;

  if (updated === text) {
    console.log('index.html: crawlable links unchanged; homepage file left untouched.');
    return;
  }
  fs.writeFileSync(indexPath, updated, 'utf8');
  console.log(`index.html: injected ${sorted.length} crawlable article link(s) between the SSG markers.`);
}

// ---------------------------------------------------------------------------
// Sitemap
// ---------------------------------------------------------------------------

function buildLegacyPostMap(posts) {
  const byId = {};
  const bySlug = {};
  posts.forEach(post => {
    if (!post.slug) return;
    const url = '/posts/' + encodeURIComponent(post.slug) + '.html';
    if (post.id) byId[String(post.id)] = url;
    bySlug[String(post.slug)] = url;
  });
  return JSON.stringify({ version: 1, byId, bySlug }, null, 2) + '\n';
}

function replaceLegacyArticleLinks(content, posts) {
  const byId = new Map(posts.filter(p => p.id && p.slug).map(p => [String(p.id), '/posts/' + encodeURIComponent(p.slug) + '.html']));
  const bySlug = new Map(posts.filter(p => p.slug).map(p => [String(p.slug), '/posts/' + encodeURIComponent(p.slug) + '.html']));
  return content
    .replace(/(?:https?:\/\/factzone\.online)?\/detail\.html\?id=([^&"'\s<>]+)/gi, (match, rawId) => {
      let id = rawId;
      try { id = decodeURIComponent(rawId); } catch (_) {}
      return byId.get(id) || match;
    })
    .replace(/(?:https?:\/\/factzone\.online)?\/detail\.html\?slug=([^&"'\s<>]+)/gi, (match, rawSlug) => {
      let slug = rawSlug;
      try { slug = decodeURIComponent(rawSlug); } catch (_) {}
      return bySlug.get(slug) || match;
    });
}

function buildSitemap(posts, categoryLastmods) {
  const entries = [];
  const seen = new Set();
  const add = (loc, lastmod = null) => {
    if (!loc) return;
    if (seen.has(loc)) {
      // A canonical static-page scan may discover the URL before Firestore
      // provides its authoritative publication/update date. Preserve that date.
      if (lastmod) {
        const existing = entries.find(entry => entry.loc === loc);
        if (existing && !existing.lastmod) existing.lastmod = lastmod;
      }
      return;
    }
    seen.add(loc);
    entries.push({ loc, lastmod });
  };

  // Add every indexable root-level static page using its own canonical URL.
  // This includes utilities, product pages, guides and policy pages, while
  // naturally excluding admin/noindex pages and duplicate canonical aliases.
  fs.readdirSync(ROOT, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.html') && entry.name.toLowerCase() !== '404.html')
    .map(entry => entry.name)
    .sort()
    .forEach(name => {
      let html = '';
      try { html = fs.readFileSync(path.join(ROOT, name), 'utf8'); } catch (_) { return; }
      const robots = (html.match(/<meta\s+[^>]*name=["']robots["'][^>]*content=["']([^"']*)["']/i) || [])[1] || '';
      if (/\bnoindex\b/i.test(robots)) return;
      const canonical = (html.match(/<link\s+[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["']/i) || [])[1];
      if (!canonical) return;
      try {
        const parsed = new URL(canonical, SITE_URL);
        if (parsed.origin === SITE_URL && !parsed.search && !parsed.hash) add(parsed.href);
      } catch (_) {}
    });

  // Keep older, still-published static article files discoverable even when
  // their Firestore source record has been archived. Only self-canonical,
  // indexable pages are eligible; stale/non-canonical pages are not promoted.
  const staticPostsDir = path.join(ROOT, 'posts');
  if (fs.existsSync(staticPostsDir)) {
    fs.readdirSync(staticPostsDir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.html'))
      .forEach(entry => {
        let html = '';
        try { html = fs.readFileSync(path.join(staticPostsDir, entry.name), 'utf8'); } catch (_) { return; }
        const robots = (html.match(/<meta\s+[^>]*name=["']robots["'][^>]*content=["']([^"']*)["']/i) || [])[1] || '';
        if (/\bnoindex\b/i.test(robots)) return;
        const canonical = (html.match(/<link\s+[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["']/i) || [])[1];
        if (!canonical) return;
        try {
          const parsed = new URL(canonical, SITE_URL);
          if (parsed.origin === SITE_URL && !parsed.search && !parsed.hash) add(parsed.href);
        } catch (_) {}
      });
  }

  add(SITE_URL + '/');

  CATEGORY_ORDER.forEach(cat => {
    if (categoryLastmods[cat]) add(SITE_URL + '/categories/' + cat + '/', categoryLastmods[cat]);
  });

  posts.forEach(p => {
    if (!p.slug) return;
    const d = toSafeDate(p.updatedAt) || toSafeDate(p.createdAt);
    add(SITE_URL + '/posts/' + encodeURIComponent(p.slug) + '.html', d ? d.toISOString().slice(0, 10) : null);
  });

  const body = entries.map(e => {
    const lines = ['  <url>', '    <loc>' + e.loc + '</loc>'];
    if (e.lastmod) lines.push('    <lastmod>' + e.lastmod + '</lastmod>');
    lines.push('  </url>');
    return lines.join('\n');
  }).join('\n\n');

  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n\n' + body + '\n\n</urlset>\n';
}

// ---------------------------------------------------------------------------
// RSS 2.0 feed - always includes the 10 newest published articles.
// Uses the same Firestore post records and dates as the static article generator.
// ---------------------------------------------------------------------------
function buildRss(posts) {
  const xmlEscape = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

  const newest = posts
    .filter(post => post.slug && post.title)
    .map(post => ({ post, date: toSafeDate(post.createdAt) }))
    .filter(item => item.date)
    .sort((a, b) => b.date - a.date)
    .slice(0, 10);

  const items = newest.map(({ post, date }) => {
    const url = `${SITE_URL}/posts/${encodeURIComponent(post.slug)}.html`;
    const summary = stripHtml(post.content || '').replace(/\s+/g, ' ').trim().slice(0, 280);
    return [
      '    <item>',
      `      <title>${xmlEscape(post.title)}</title>`,
      `      <link>${xmlEscape(url)}</link>`,
      `      <guid isPermaLink="true">${xmlEscape(url)}</guid>`,
      `      <pubDate>${date.toUTCString()}</pubDate>`,
      `      <description>${xmlEscape(summary)}</description>`,
      '    </item>'
    ].join('\n');
  }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">\n` +
    `  <channel>\n` +
    `    <title>FactZone - रोचक तथ्य और विज्ञान</title>\n` +
    `    <link>${SITE_URL}/</link>\n` +
    `    <description>FactZone पर विज्ञान, तकनीक, इतिहास और रोचक तथ्यों की जानकारी आसान हिंदी में पढ़ें।</description>\n` +
    `    <language>hi</language>\n` +
    `    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>\n` +
    `    <atom:link href="${SITE_URL}/feed.xml" rel="self" type="application/rss+xml" />\n` +
    (items ? items + '\n' : '') +
    `  </channel>\n</rss>\n`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const { db, posts } = await loadPosts();
  console.log(`Loaded ${posts.length} post(s) from ${DRY_RUN_FIXTURE ? 'fixture' : 'Firestore'}.`);

  await backfillSlugs(db, posts);

  // Create local WebP assets for post thumbnails and embedded article images.
  await optimizePostImages(posts);

  const usablePosts = posts.filter(p =>
    p.slug && !Object.prototype.hasOwnProperty.call(LEGACY_POST_REDIRECTS, String(p.slug))
  );
  const skipped = posts.length - usablePosts.length;
  if (skipped > 0) console.warn(`WARNING: ${skipped} post(s) still have no slug and were skipped.`);

  const articleTpl = readTemplate('article.html');
  const categoryTpl = readTemplate('category.html');

  // 1. Article pages: posts/<slug>.html (flat file, no folder)
  const postsDir = path.join(ROOT, 'posts');
  fs.mkdirSync(postsDir, { recursive: true });
  let articleCount = 0;
  for (const post of usablePosts) {
    const { html } = renderArticle(post, usablePosts, articleTpl);
    const outPath = path.join(postsDir, `${post.slug}.html`);
    if (writeIfChanged(outPath, html)) articleCount++;
  }
  console.log(`Updated ${articleCount} article page(s); unchanged pages were left untouched.`);

  // Preserve legacy URLs with an immediate redirect to the consolidated article.
  for (const [legacySlug, targetSlug] of Object.entries(LEGACY_POST_REDIRECTS)) {
    const targetUrl = `${SITE_URL}/posts/${encodeURIComponent(targetSlug)}.html`;
    const redirectHtml = `<!doctype html>
<html lang="hi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="robots" content="noindex,follow">
  <link rel="canonical" href="${targetUrl}">
  <meta http-equiv="refresh" content="0;url=${targetUrl}">
  <title>लेख पर भेजा जा रहा है | FactZone</title>
  <script>window.location.replace(${JSON.stringify(targetUrl)});</script>
</head>
<body>
  <p>यह लेख नए पते पर उपलब्ध है। <a href="${targetUrl}">यहाँ क्लिक करके लेख पढ़ें</a>.</p>
</body>
</html>
`;
    writeIfChanged(path.join(postsDir, `${legacySlug}.html`), redirectHtml);
  }

  // 2. Category pages: categories/<cat>/index.html
  const categoryLastmods = {};
  let categoryCount = 0;
  for (const cat of CATEGORY_ORDER) {
    const inCat = usablePosts.filter(p => normalizeCategory(p.category) === cat);
    const { html, lastmod } = renderCategoryPage(cat, inCat, categoryTpl);
    if (lastmod) categoryLastmods[cat] = lastmod;
    const catDir = path.join(ROOT, 'categories', cat);
    fs.mkdirSync(catDir, { recursive: true });
    if (writeIfChanged(path.join(catDir, 'index.html'), html)) categoryCount++;
  }
  console.log(`Updated ${categoryCount} category page(s); unchanged pages were left untouched.`);

  // 3. Homepage crawlable links
  updateHomepageLinks(usablePosts);

  // 4. Build a lookup for legacy Firebase document-ID URLs.
  const legacyMap = buildLegacyPostMap(usablePosts);
  writeIfChanged(path.join(ROOT, 'legacy-post-map.json'), legacyMap);

  // 5. Sitemap
  const sitemapXml = buildSitemap(usablePosts, categoryLastmods);
  writeIfChanged(path.join(ROOT, 'sitemap.xml'), sitemapXml);

  // 6. RSS feed (latest 10 posts; regenerated whenever static posts are generated)
  const rssXml = buildRss(usablePosts);
  writeIfChanged(path.join(ROOT, 'feed.xml'), rssXml);
  const populatedCategories = Object.keys(categoryLastmods).length;
  console.log(`sitemap.xml checked: ${usablePosts.length + populatedCategories + 2} URLs.`);

  console.log('\nDone.');
}

main().catch(err => {
  console.error('Generator failed:', err);
  process.exit(1);
});
