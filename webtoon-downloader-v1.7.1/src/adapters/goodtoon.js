/**
 * GoodToon adapter (www.goodtoon013.com, a Korean webtoon site).
 *
 * A WordPress site on the Madara theme with no JSON API, so everything is read
 * from the pages:
 *   GET /?q={query}                        search cards (a.card .subject)
 *   GET /manga/gt-{id}/                    series summary block
 *   GET /manga/gt-{id}/ajax/chapters/      the chapter list (li.wp-manga-chapter)
 *   GET /manga/gt-{id}/{chapter}/          reader images (img.wp-manga-chapter-img)
 *
 * The site moves domain now and then (goodtoon012 -> goodtoon013 -> ...). Any
 * goodtoonNNN.com link is recognised and requests go to the host the link came
 * from, so a new domain only needs adding to host_permissions in manifest.json.
 *
 * All chapters are free to read; images are plain files on a separate CDN
 * (img.goodtoon9001.top) that needs no Referer.
 */

import { FetchError } from '../common/errors.js';

const DEFAULT_SITE = 'https://www.goodtoon013.com';
const HOST = /^(?:www\.)?goodtoon\d*\.com$/i;
const SERIES_ID = /^gt-(\d+)$/i;
const SEARCH_LIMIT = 50;

/* ------------------------------------------------------------------ *
 * Pure helpers (no network)
 * ------------------------------------------------------------------ */

export function isGoodtoonHost(hostname) {
  return HOST.test(String(hostname ?? ''));
}

function siteOf(url) {
  return `https://${url.hostname.toLowerCase()}`;
}

/**
 * Split a GoodToon path into series id and chapter slug.
 * "/manga/gt-22186/70/" -> {seriesId: "gt-22186", chapterSlug: "70"};
 * "/manga/gt-22186/1권/1/" (the site's "first chapter" button) -> slug "1".
 */
export function splitPath(pathname) {
  let path;
  try { path = decodeURIComponent(pathname); } catch { return null; }
  const match = path.match(/^\/manga\/(gt-\d+)(?:\/(.*?))?\/?$/i);
  if (!match) return null;
  const rest = (match[2] ?? '').split('/').filter(Boolean);
  return { seriesId: match[1].toLowerCase(), chapterSlug: rest.length ? rest[rest.length - 1] : null };
}

/**
 * Chapter number for a slug: "70" -> 70, "10.5" -> 10.5, "chapter-55" -> 55.
 * Falls back to "55화" in the link text. NaN when nothing fits.
 */
export function chapterNumber(slug, text = '') {
  const s = String(slug ?? '');
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
  const trailing = s.match(/(\d+(?:\.\d+)?)$/);
  if (trailing) return Number(trailing[1]);
  const hwa = String(text).match(/(\d+(?:\.\d+)?)\s*화/);
  return hwa ? Number(hwa[1]) : NaN;
}

/**
 * Parse a GoodToon series or chapter URL.
 *
 * @returns {{seriesId: string, lang: string, site: string, episodeNo?: number}|null}
 */
export function parseUrl(input) {
  let url;
  try { url = new URL(String(input).trim()); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol) || !isGoodtoonHost(url.hostname)) return null;
  const split = splitPath(url.pathname);
  if (!split) return null;
  const ref = { seriesId: split.seriesId, lang: 'ko', site: siteOf(url) };
  if (split.chapterSlug === null) return ref;
  const episodeNo = chapterNumber(split.chapterSlug);
  return Number.isFinite(episodeNo) ? { ...ref, episodeNo } : ref;
}

export function seriesUrl(seriesId, site = DEFAULT_SITE) {
  return `${site}/manga/${encodeURIComponent(seriesId)}/`;
}

const clean = (node) => String(node?.textContent ?? '').replace(/\s+/g, ' ').trim();
const splitList = (text) => text.split(/[,/]/).map((part) => part.trim()).filter(Boolean);

function httpsUrl(value, base) {
  try {
    const url = new URL(String(value ?? '').trim(), base);
    return url.protocol === 'https:' ? url.href : '';
  } catch {
    return '';
  }
}

/** Search cards from GET /?q=... */
export function parseSearchPage(doc, site = DEFAULT_SITE) {
  const results = [];
  const seen = new Set();
  for (const card of doc.querySelectorAll('a.card[href]')) {
    let url;
    try { url = new URL(card.getAttribute('href'), site); } catch { continue; }
    const split = splitPath(url.pathname);
    if (!split || split.chapterSlug !== null || seen.has(split.seriesId)) continue;
    const title = clean(card.querySelector('.subject'));
    if (!title) continue;
    seen.add(split.seriesId);
    const img = card.querySelector('img.img-responsive') ?? card.querySelector('.thumb img:not(.platform-icon)');
    results.push({
      seriesId: split.seriesId,
      title,
      author: clean(card.querySelector('.genre')),
      thumbnail: httpsUrl(img?.getAttribute('data-src') || img?.getAttribute('src'), site),
      url: seriesUrl(split.seriesId, site),
    });
  }
  return results;
}

/** Series info from GET /manga/gt-{id}/ (the chapter list comes separately). */
export function parseSeriesInfo(doc, seriesId) {
  const title = clean(doc.querySelector('.summary-title'))
    || String(doc.querySelector('meta[property="og:title"]')?.getAttribute('content') ?? '').trim();
  if (!title) throw new FetchError(`GoodToon has no series "${seriesId}". Check the link opens on the site.`, { status: 404 });
  const authors = splitList(clean(doc.querySelector('.author-text')));
  return {
    title,
    author: authors.join(', '),
    summary: clean(doc.querySelector('#manga-desc') ?? doc.querySelector('.manga-summary-desc')),
    cover: httpsUrl(doc.querySelector('meta[property="og:image"]')?.getAttribute('content')),
  };
}

/** Chapters from GET /manga/gt-{id}/ajax/chapters/, oldest first. */
export function parseChapterList(doc, site = DEFAULT_SITE) {
  const byNumber = new Map();
  for (const item of doc.querySelectorAll('li.wp-manga-chapter')) {
    const anchor = item.querySelector('a[href]');
    if (!anchor) continue;
    let url;
    try { url = new URL(anchor.getAttribute('href'), site); } catch { continue; }
    const split = splitPath(url.pathname);
    if (!split?.chapterSlug) continue;
    const badge = clean(anchor.querySelector('.up-badge-inline'));
    let title = clean(anchor);
    if (badge && title.startsWith(badge)) title = title.slice(badge.length).trim();
    const number = chapterNumber(split.chapterSlug, title);
    if (!Number.isFinite(number) || number < 0 || byNumber.has(number)) continue;
    // "26.12.01" -> "2026-12-01"
    const rawDate = clean(item.querySelector('.chapter-release-date'));
    const date = /^\d{2}\.\d{2}\.\d{2}$/.test(rawDate) ? `20${rawDate.replace(/\./g, '-')}` : '';
    byNumber.set(number, {
      number,
      title,
      date,
      url: `${site}/manga/${split.seriesId}/${encodeURIComponent(split.chapterSlug)}/`,
      isFree: true,
    });
  }
  return [...byNumber.values()].sort((a, b) => a.number - b.number);
}

/**
 * Reader images in page order. Only img.wp-manga-chapter-img inside
 * .reading-content, which leaves out the ad banners placed in the same block.
 * The page lazy-loads, so data-src wins over src.
 */
export function parseChapterImages(doc, expectedNumber) {
  const container = doc.querySelector('.reading-content') ?? doc;
  const images = [];
  const seen = new Set();
  for (const img of container.querySelectorAll('img.wp-manga-chapter-img')) {
    const url = httpsUrl(img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('src'));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    images.push({ url, index: images.length + 1 });
  }
  if (!images.length) {
    throw new FetchError(`GoodToon chapter ${expectedNumber} has no pages. Check that it opens in your browser.`);
  }
  return images;
}

/* ------------------------------------------------------------------ *
 * Adapter
 * ------------------------------------------------------------------ */

export const goodtoonAdapter = {
  id: 'goodtoon',
  label: 'GoodToon',
  hostPatterns: ['goodtoon013.com'],
  /** Any goodtoonNNN.com, so links from a new domain still resolve. */
  matchesHost: isGoodtoonHost,
  capabilities: { search: true, originalQuality: false, download: true, languages: ['ko'] },
  parseUrl,

  async search(query, _lang, ctx) {
    const q = String(query ?? '').trim();
    // The site rejects queries shorter than two characters.
    if (q.length < 2) return [];
    const doc = await ctx.fetchDoc(`${DEFAULT_SITE}/?q=${encodeURIComponent(q)}`);
    return parseSearchPage(doc, DEFAULT_SITE).slice(0, SEARCH_LIMIT);
  },

  async getSeries(ref, ctx) {
    const site = ref.site || DEFAULT_SITE;
    const base = seriesUrl(ref.seriesId, site);
    let info;
    try {
      info = parseSeriesInfo(await ctx.fetchDoc(base), ref.seriesId);
    } catch (error) {
      if (error?.status === 404) {
        throw new FetchError(`GoodToon has no series "${ref.seriesId}". Check the link opens on the site.`, { status: 404 });
      }
      throw error;
    }
    const chapters = parseChapterList(await ctx.fetchDoc(`${base}ajax/chapters/`), site);
    if (!chapters.length) throw new FetchError(`No GoodToon chapters found for "${ref.seriesId}".`);
    return { ...info, chapters };
  },

  async getChapterImages(_ref, chapter, ctx) {
    let url;
    try { url = new URL(chapter?.url ?? ''); } catch { url = null; }
    if (!url || url.protocol !== 'https:' || !isGoodtoonHost(url.hostname)) {
      throw new FetchError(`GoodToon chapter ${chapter?.number} has no valid link; reopen the series and try again.`);
    }
    return parseChapterImages(await ctx.fetchDoc(url.href), chapter.number);
  },
};
