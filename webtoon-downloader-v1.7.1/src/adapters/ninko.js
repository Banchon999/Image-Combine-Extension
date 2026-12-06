/**
 * Ninko Comics adapter (ninkocomics.com).
 *
 * A server-rendered comic reader with one JSON endpoint for chapter pages:
 *   GET /comic/{slug}/                      series page (metadata, chapter list)
 *   GET /chapter/{slug}-chapter-{n}/        chapter page; carries data-pages-url
 *   GET /reader/chapter/{id}/pages/         {"pages": [{"id": N, "url": "/reader/page/..."}]}
 *   GET /search/?q=                         HTML search results (/comic/{slug}/ cards)
 *
 * Early-access chapters cost coins: they carry `data-unlock="<id>"` in the
 * series chapter list (with an sr-only coin label) and omit `data-pages-url`
 * on the chapter page. Those chapters are refused before any request.
 */

import { FetchError, ProtectedContentError } from '../common/errors.js';

const SITE = 'https://ninkocomics.com';
const HOSTS = ['ninkocomics.com', 'www.ninkocomics.com'];
const SEARCH_LIMIT = 50;
const CHAPTER_PATH = /^\/chapter\/(.+?)-chapter-(\d+)(?:[-.](\d+))?\/?$/;
const SERIES_PATH = /^\/comic\/([^/]+)\/?$/;

/* ------------------------------------------------------------------ *
 * Pure helpers (no network -- unit tested outside a browser)
 * ------------------------------------------------------------------ */

export function cleanSlug(segment) {
  let slug;
  try { slug = decodeURIComponent(String(segment ?? '')); } catch { return null; }
  slug = slug.trim();
  if (!slug || slug.length > 300 || slug === '.' || slug === '..') return null;
  if (/[/\\?#\s]/.test(slug) || /\p{Cc}/u.test(slug)) return null;
  return slug;
}

/**
 * Parse a series ("/comic/{slug}/") or chapter ("/chapter/{slug}-chapter-{n}/") link.
 *
 * @returns {{seriesId: string, lang: string, episodeNo?: number}|null}
 */
export function parseUrl(input) {
  let url;
  try { url = new URL(String(input).trim()); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol) || !HOSTS.includes(url.hostname.toLowerCase())) return null;
  const chapter = CHAPTER_PATH.exec(url.pathname);
  if (chapter) {
    const seriesId = cleanSlug(chapter[1]);
    if (!seriesId) return null;
    return {
      seriesId,
      lang: 'en',
      episodeNo: Number(chapter[3] === undefined ? chapter[2] : `${chapter[2]}.${chapter[3]}`),
    };
  }
  const series = SERIES_PATH.exec(url.pathname);
  const seriesId = series ? cleanSlug(series[1]) : null;
  return seriesId ? { seriesId, lang: 'en' } : null;
}

export const seriesUrl = (slug) => `${SITE}/comic/${encodeURIComponent(slug)}/`;
/** Following needs a numeric chapter id; unlocked rows do not expose one on the series page. */
export const chapterIdFor = (number) => Math.round(Number(number) * 1000);

export function decodeHtml(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
  return String(text ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
    if (code[0] === '#') {
      const value = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isInteger(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : whole;
    }
    return named[code.toLowerCase()] ?? whole;
  });
}

const plainText = (html) => decodeHtml(String(html ?? '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

function siteUrl(value) {
  let url;
  try { url = new URL(decodeHtml(String(value ?? '')).trim(), SITE); } catch { return ''; }
  return url.protocol === 'https:' && HOSTS.includes(url.hostname.toLowerCase()) ? url.href : '';
}

function formatDate(raw) {
  if (!raw) return '';
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : '';
}

function lockedError(number, price) {
  const cost = Number(price) > 0 ? `costs ${Number(price)} coins` : 'is locked';
  return new ProtectedContentError(
    `Ninko Comics chapter ${number} ${cost}. This extension only downloads free chapters and does not unlock paid ones.`,
    { price: Number(price) || 0 },
  );
}

/** Series metadata and chapter list from the series page HTML. */
export function parseSeriesPage(html, slug) {
  const text = String(html ?? '');
  const heading = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(text);
  const ogTitle = /<meta property="og:title" content="([^"]*)"/i.exec(text);
  const title = (heading ? plainText(heading[1]) : '')
    || decodeHtml(ogTitle?.[1] ?? '').replace(/\s*(?:\(Comic\)\s*)?[–-]\s*Ninko Comics$/i, '').trim()
    || slug;

  const type = /<dt[^>]*>\s*Type\s*<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/i.exec(text);
  if (type && /^novel$/i.test(plainText(type[1]))) {
    throw new FetchError(`"${title}" is a text novel on Ninko Comics, not a comic, so it has no pages to download.`);
  }

  const authorMatch = /<dt[^>]*>\s*Author\s*<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/i.exec(text);
  const summary = /<meta property="og:description" content="([^"]*)"/i.exec(text)
    ?? /<meta name="description" content="([^"]*)"/i.exec(text);
  const cover = /<meta property="og:image" content="([^"]*)"/i.exec(text);

  const chapters = [];
  const seen = new Set();
  for (const match of text.matchAll(/<a\s([^>]*href="(\/chapter\/[^"]+)"[^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = match[1];
    const path = decodeHtml(match[2]);
    const body = match[3];
    // Skip top CTA buttons ("Start reading", "Newest: chapter N") that lack the list-row class.
    if (!/class="[^"]*\bgroup\b/i.test(attrs)) continue;

    const pathMatch = CHAPTER_PATH.exec(path);
    if (!pathMatch || cleanSlug(pathMatch[1]) !== slug) continue;
    const number = Number(pathMatch[3] === undefined ? pathMatch[2] : `${pathMatch[2]}.${pathMatch[3]}`);
    if (!Number.isFinite(number) || number < 0 || seen.has(number)) continue;
    seen.add(number);

    const locked = /\bdata-unlock="/i.test(attrs);
    const priceMatch = /(\d+)\s*coins?\b/i.exec(body);
    const price = locked && priceMatch ? Number(priceMatch[1]) : 0;
    const dateAttr = /data-percent-label[^>]*title="([^"]*)"/i.exec(body)
      ?? /title="([^"]*)"[^>]*data-percent-label/i.exec(body);
    const labelMatch = /<span[^>]*class="[^"]*\btruncate\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(body);
    const rawLabel = labelMatch ? plainText(labelMatch[1]) : '';
    const chTitle = rawLabel.replace(/^chapter\s*[\d.]+\s*[-:–—]?\s*/i, '').trim();

    chapters.push({
      number,
      title: chTitle,
      date: formatDate(dateAttr ? decodeHtml(dateAttr[1]) : ''),
      url: `${SITE}${path}`,
      chapterId: chapterIdFor(number),
      isFree: !locked,
      ...(locked ? { lock: { price } } : {}),
    });
  }

  chapters.sort((a, b) => a.number - b.number);
  return {
    title,
    author: authorMatch ? plainText(authorMatch[1]) : '',
    summary: summary ? decodeHtml(summary[1]).trim() : '',
    cover: cover ? siteUrl(cover[1]) : '',
    chapters,
  };
}

/** Extract the reader pages JSON endpoint from a chapter page. */
export function parseChapterPagesUrl(html, expectedNumber) {
  const text = String(html ?? '');
  if (/\bdata-unlock="/i.test(text) && !/\bdata-pages-url="/i.test(text)) {
    throw lockedError(expectedNumber);
  }
  const pagesAttr = /\bdata-pages-url="([^"]+)"/i.exec(text);
  const url = pagesAttr ? siteUrl(pagesAttr[1]) : '';
  if (!url) {
    throw lockedError(expectedNumber);
  }
  return url;
}

/** Page images from /reader/chapter/{id}/pages/ JSON. */
export function parsePagesJson(json, expectedNumber) {
  if (!json || !Array.isArray(json.pages) || !json.pages.length) {
    throw new FetchError(`Ninko Comics chapter ${expectedNumber} has no pages yet.`);
  }
  const images = [];
  const seen = new Set();
  for (const page of json.pages) {
    const url = siteUrl(page?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    images.push({ url, index: images.length + 1, requirePlainImage: true });
  }
  if (!images.length) throw new FetchError(`Ninko Comics chapter ${expectedNumber} has no pages yet.`);
  return images;
}

/** Search results from /search/?q= HTML. */
export function parseSearchResults(html) {
  const text = String(html ?? '');
  const results = [];
  const seen = new Set();
  for (const match of text.matchAll(/<a\s+href="(\/comic\/[^"]+)"\s+class="rk-poster[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const pathMatch = SERIES_PATH.exec(decodeHtml(match[1]));
    const seriesId = pathMatch ? cleanSlug(pathMatch[1]) : null;
    if (!seriesId || seen.has(seriesId)) continue;
    seen.add(seriesId);

    const body = match[2];
    const titleMatch = /<span[^>]*class="[^"]*\bline-clamp-2\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(body);
    const imgMatch = /<img[^>]*\bsrc="([^"]*)"/i.exec(body);
    results.push({
      seriesId,
      title: (titleMatch ? plainText(titleMatch[1]) : '') || seriesId,
      author: '',
      thumbnail: imgMatch ? siteUrl(imgMatch[1]) : '',
      url: seriesUrl(seriesId),
    });
    if (results.length >= SEARCH_LIMIT) break;
  }
  return results;
}

/* ------------------------------------------------------------------ *
 * Adapter
 * ------------------------------------------------------------------ */

const pageText = async (ctx, url) => (await ctx.fetchRaw(url)).text();

export const ninkoAdapter = {
  id: 'ninko',
  label: 'Ninko Comics',
  hostPatterns: ['ninkocomics.com'],
  capabilities: { search: true, originalQuality: false, download: true, languages: ['en'] },
  parseUrl,

  async search(query, _lang, ctx) {
    const q = String(query ?? '').trim();
    if (!q) return [];
    const html = await pageText(ctx, `${SITE}/search/?q=${encodeURIComponent(q)}`);
    return parseSearchResults(html);
  },

  async getSeries(ref, ctx) {
    let series;
    try {
      series = parseSeriesPage(await pageText(ctx, seriesUrl(ref.seriesId)), ref.seriesId);
    } catch (error) {
      if (error?.status === 404) {
        throw new FetchError(`Ninko Comics has no series "${ref.seriesId}". Check the link opens on ninkocomics.com.`, { status: 404 });
      }
      throw error;
    }
    if (!series.chapters.length) {
      throw new FetchError(`No Ninko Comics chapters found for "${ref.seriesId}".`);
    }
    return series;
  },

  async getChapterImages(_ref, chapter, ctx) {
    if (chapter?.isFree === false) throw lockedError(chapter.number, chapter.lock?.price);
    let url;
    try { url = new URL(chapter?.url ?? ''); } catch { url = null; }
    if (!url || url.protocol !== 'https:' || !HOSTS.includes(url.hostname.toLowerCase()) || !CHAPTER_PATH.test(url.pathname)) {
      throw new FetchError(`Ninko Comics chapter ${chapter?.number} has no valid link; reopen the series and try again.`);
    }
    const pagesUrl = parseChapterPagesUrl(await pageText(ctx, url.href), chapter.number);
    const json = await ctx.fetchJson(pagesUrl);
    return parsePagesJson(json, chapter.number);
  },
};
