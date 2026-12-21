import * as cheerio from 'cheerio';
import { LRUCache } from 'lru-cache';
import type { AnyNode, Element } from 'domhandler';
import type { DownloadOption, SourceManifest } from '../../sdk/src/index.ts';
import type { BrowserManager } from './browser-manager.ts';
import { SourceError, toSourceError } from './errors.ts';
import { looksLikeVerificationText, type HttpClient, type SourceProfile } from './http-client.ts';
import { loadPolicy } from './policy.ts';
import { assertUrlAllowed, isHostInDomains, isReadHostAllowed } from './url-safety.ts';

export interface OnlineReadResult {
  sourceId: string;
  sourceName: string;
  url: string;
  requestedUrl: string;
  title: string;
  authors?: string;
  siteName?: string;
  html: string;
  textLength: number;
  mode: 'static' | 'rendered';
  prevUrl?: string;
  nextUrl?: string;
  prevLabel?: string;
  nextLabel?: string;
  truncated: boolean;
  downloads?: DownloadOption[];
  fetchedAt: number;
}

export interface OnlineReaderDeps {
  http: HttpClient;
  browser: BrowserManager;
}

export const ONLINE_READ_TIMEOUT_MS = 45_000;

const MAX_HTML_BYTES = 5 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 700_000;
const MIN_STATIC_TEXT = 180;
const MIN_USEFUL_TEXT = 40;
const MAX_TEXT_SAMPLE = 4000;
const renderedPageCache = new LRUCache<string, OnlineReadResult>({ max: 40 });

const DROP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'canvas',
  'form',
  'input',
  'button',
  'select',
  'option',
  'optgroup',
  'textarea',
  'dialog',
  'svg',
  'math',
  'video',
  'audio',
  'source',
  'track',
  'map',
  'area',
  'link',
  'meta',
  'base',
  'title',
  'head',
  'slot',
]);

const ALLOWED_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'blockquote',
  'br',
  'hr',
  'img',
  'a',
  'figure',
  'figcaption',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'em',
  'strong',
  'b',
  'i',
  'u',
  's',
  'del',
  'ins',
  'sub',
  'sup',
  'small',
  'code',
  'pre',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'div',
  'span',
  'section',
  'article',
  'main',
  'header',
  'footer',
  'nav',
  'center',
  'ruby',
  'rt',
  'rp',
  'abbr',
  'cite',
  'q',
  'mark',
  'time',
]);

const NOISE_TOKEN_RE =
  /^(site[-_]?)?(header|footer|topbar|navbar|nav|menu|sidebar|side[-_]?bar|breadcrumbs?|crumb|cookie[-_]?(banner|notice|consent|bar)?|advert(isement)?|ads?|ad[-_]?(banner|box|slot)|share|social|related|recommend(ed)?|comments?|comment[-_]?list|reply|login[-_]?(bar|box|modal)|popup|modal|newsletter|subscribe|toolbar|pagination|pager|tag[-_]?list)$/i;

const ROOT_SELECTORS = [
  'main',
  'article',
  '[role="main"]',
  '#main',
  '#content',
  '.content',
  '#chapter',
  '.chapter',
  '.chapter-content',
  '#chapter-content',
  '.read-content',
  '#read-content',
  '.reader-content',
  '.article-content',
  '.post-content',
  '.entry-content',
  '.book-content',
  '#book-content',
  '.booktext',
  '#booktext',
  '.txt-content',
  '.detail-content',
  '.book-detail',
  '.bookinfo',
  '#toc',
  '.toc',
];

const NEXT_TEXT_RE =
  /^(下一页|下一章|下页|下一节|下一回|后一页|下一篇|次页|next(\s+(page|chapter|section|part))?|continue(\s+reading)?|›|»|>|>>)$/i;
const PREV_TEXT_RE =
  /^(上一页|上一章|上页|上一节|上一回|前一页|上一篇|prev(ious)?(\s+(page|chapter|section|part))?|‹|«|<|<<)$/i;

const LOGIN_TEXT_RE =
  /请先登录|请登录后|登录后查看|登录后阅读|请重新登录|扫码登录|login required|sign in to (read|continue|view)|please log in/i;

function isLinky(ex: Extracted): boolean {
  return /<(a|img)\b/.test(ex.html);
}

function isUsable(ex: Extracted): boolean {
  return ex.textLength >= MIN_USEFUL_TEXT || (ex.textLength >= 6 && isLinky(ex));
}

interface Extracted {
  title: string;
  byline?: string;
  siteName?: string;
  html: string;
  textLength: number;
  textSample: string;
  truncated: boolean;
  prevUrl?: string;
  nextUrl?: string;
  prevLabel?: string;
  nextLabel?: string;
}

interface SerializeCtx {
  out: string[];
  size: number;
  truncated: boolean;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function stripHash(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch {
    return url;
  }
}

function resolveUrl(raw: string | undefined, base: string): string | null {
  if (!raw) return null;
  const v = raw.trim();
  if (!v || v.length > 2048) return null;
  if (v.startsWith('#')) return null;
  if (/^(javascript|data|vbscript|file|blob|mailto|tel):/i.test(v)) return null;
  try {
    const u = new URL(v, base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

function attrTokens(el: Element): string[] {
  const out: string[] = [];
  const cls = el.attribs?.class;
  if (cls) out.push(...cls.split(/\s+/));
  const id = el.attribs?.id;
  if (id) out.push(id);
  return out.filter(Boolean);
}

function hasNoiseToken(el: Element): boolean {
  return attrTokens(el).some((t) => NOISE_TOKEN_RE.test(t));
}

function keepNoiseContainer($: cheerio.CheerioAPI, el: Element, textLength = collapse($(el).text()).length): boolean {
  if ($(el).find('h1').length > 0) return true;
  if (textLength <= 600) return false;
  let linkLength = 0;
  $(el)
    .find('a')
    .each((_, node) => {
      linkLength += collapse($(node).text()).length;
    });
  return linkLength < textLength * 0.5;
}

function pickDenseRoot($: cheerio.CheerioAPI): Element | null {
  interface Candidate {
    el: Element;
    len: number;
    depth: number;
  }
  const candidates: Candidate[] = [];
  $('div, section, article, main').each((_, node) => {
    const el = node as Element;
    const len = collapse($(el).text()).length;
    if (len < 200) return;
    let depth = 0;
    let cur: AnyNode | null = el;
    while (cur && cur.parent) {
      depth++;
      cur = cur.parent as AnyNode;
    }
    candidates.push({ el, len, depth });
  });
  if (candidates.length === 0) return null;
  let maxLen = 0;
  for (const c of candidates) if (c.len > maxLen) maxLen = c.len;
  const threshold = Math.max(200, maxLen * 0.65);
  const eligible = candidates.filter((c) => c.len >= threshold);
  eligible.sort((a, b) => b.depth - a.depth || b.len - a.len);
  return eligible[0]?.el ?? null;
}

function navLabel($: cheerio.CheerioAPI, el: Element): string {
  return collapse($(el).text())
    .replace(/^(next|previous|prev)\s*[:：]\s*/i, '')
    .slice(0, 60);
}

function findNav(
  $: cheerio.CheerioAPI,
  rel: 'next' | 'prev',
  base: string,
  currentUrl: string,
): { url: string; label: string } | null {
  const cur = stripHash(currentUrl);
  for (const node of $('a[rel], link[rel]').toArray()) {
    const el = node as Element;
    const rels = (el.attribs?.rel || '').toLowerCase().split(/\s+/);
    if (!rels.includes(rel)) continue;
    const url = resolveUrl(el.attribs?.href, base);
    if (!url || stripHash(url) === cur) continue;
    const label = el.tagName.toLowerCase() === 'a' ? navLabel($, el) : '';
    return { url, label };
  }
  const re = rel === 'next' ? NEXT_TEXT_RE : PREV_TEXT_RE;
  const anchors = $('a[href]').toArray() as Element[];
  const matches = (el: Element): { url: string; label: string } | null => {
    const text = collapse($(el).text());
    if (!text || text.length > 24) return null;
    const bare = text
      .replace(/^[\s«‹<←→»›>]+|[\s«‹<←→»›>]+$/g, '')
      .replace(/[\s:：]+$/g, '');
    if (!re.test(bare)) return null;
    const url = resolveUrl(el.attribs?.href, base);
    if (!url || stripHash(url) === cur) return null;
    return { url, label: navLabel($, el) };
  };
  const scoped = anchors.filter((el) => $(el).closest('main, article, [role="main"], #content, .content, .chapter').length > 0);
  for (const list of [scoped, anchors]) {
    for (const el of list) {
      const hit = matches(el);
      if (hit) return hit;
    }
  }
  return null;
}

function pickImageSrc(el: Element, base: string): string | null {
  const w = Number.parseInt(el.attribs?.width || '', 10);
  const h = Number.parseInt(el.attribs?.height || '', 10);
  if ((Number.isFinite(w) && w > 0 && w <= 32) || (Number.isFinite(h) && h > 0 && h <= 32)) return null;
  const attrs = ['data-src', 'data-original', 'data-lazy-src', 'data-lazy', 'data-url', 'data-echo', 'src'];
  for (const name of attrs) {
    const raw = el.attribs?.[name];
    if (!raw) continue;
    const url = resolveUrl(raw, base);
    if (!url) continue;
    if (name === 'src' && /\/(spacer|blank|pixel|transparent|loading|lazy)[^/]*\.(gif|png|svg|webp)(\?|$)/i.test(url)) continue;
    return url;
  }
  const srcset = el.attribs?.srcset;
  if (srcset) {
    for (const part of srcset.split(',')) {
      const first = part.trim().split(/\s+/)[0];
      const url = resolveUrl(first, base);
      if (url) return url;
    }
  }
  return null;
}

function pushOut(ctx: SerializeCtx, chunk: string): void {
  if (ctx.truncated) return;
  if (ctx.size + chunk.length > MAX_OUTPUT_CHARS) {
    ctx.truncated = true;
    return;
  }
  ctx.out.push(chunk);
  ctx.size += chunk.length;
}

function serializeChildren(nodes: AnyNode[], base: string, ctx: SerializeCtx, preserveWs: boolean): void {
  for (const node of nodes) {
    if (ctx.truncated) return;
    serializeNode(node, base, ctx, preserveWs);
  }
}

function serializeNode(node: AnyNode, base: string, ctx: SerializeCtx, preserveWs: boolean): void {
  if (ctx.truncated) return;
  if (node.type === 'text') {
    const raw = (node as { data?: string }).data ?? '';
    if (!raw) return;
    if (preserveWs) {
      pushOut(ctx, escapeHtml(raw));
      return;
    }
    const collapsed = raw.replace(/\s+/g, ' ');
    if (!collapsed.trim()) {
      pushOut(ctx, ' ');
      return;
    }
    pushOut(ctx, escapeHtml(collapsed));
    return;
  }
  if (node.type !== 'tag') return;
  const el = node as Element;
  const tag = (el.tagName || '').toLowerCase();
  if (DROP_TAGS.has(tag)) return;
  if (tag === 'br') {
    pushOut(ctx, '<br>');
    return;
  }
  if (tag === 'hr') {
    pushOut(ctx, '<hr>');
    return;
  }
  if (tag === 'img') {
    const src = pickImageSrc(el, base);
    if (!src) return;
    const alt = collapse(el.attribs?.alt || '').slice(0, 200);
    pushOut(ctx, `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" loading="lazy">`);
    return;
  }
  if (tag === 'a') {
    const href = resolveUrl(el.attribs?.href, base);
    if (href) pushOut(ctx, `<a href="${escapeHtml(href)}">`);
    serializeChildren(el.children as AnyNode[], base, ctx, preserveWs);
    if (href && !ctx.truncated) pushOut(ctx, '</a>');
    return;
  }
  if (!ALLOWED_TAGS.has(tag)) {
    serializeChildren(el.children as AnyNode[], base, ctx, preserveWs);
    return;
  }
  let open = `<${tag}`;
  if (tag === 'td' || tag === 'th') {
    for (const attr of ['colspan', 'rowspan']) {
      const v = el.attribs?.[attr];
      if (v && /^\d{1,3}$/.test(v)) open += ` ${attr}="${v}"`;
    }
  } else if (tag === 'ol') {
    const start = el.attribs?.start;
    if (start && /^-?\d{1,6}$/.test(start)) open += ` start="${start}"`;
  }
  open += '>';
  pushOut(ctx, open);
  serializeChildren(el.children as AnyNode[], base, ctx, preserveWs || tag === 'pre');
  if (!ctx.truncated) pushOut(ctx, `</${tag}>`);
}

const MAX_DISCOVERED_DOWNLOADS = 4;

function downloadFormatFromUrl(rawUrl: string, hint = ''): 'pdf' | 'epub' | '' {
  let pathname = '';
  let query = '';
  try {
    const u = new URL(rawUrl);
    pathname = decodeURIComponent(u.pathname).toLowerCase();
    query = u.search.toLowerCase();
  } catch {
    return '';
  }
  if (/\.pdf$/.test(pathname)) return 'pdf';
  if (/\.epub$/.test(pathname)) return 'epub';
  if (/(^|[?&])(type|format|attachtype|download)=[^&]*(pdf|printable)(&|$)/.test(query)) return 'pdf';
  if (/(^|[?&])(type|format|attachtype|download)=[^&]*epub(&|$)/.test(query)) return 'epub';
  const h = hint.toLowerCase();
  if (/application\/pdf/.test(h) || /pdf/i.test(h)) return 'pdf';
  if (/application\/epub/.test(h) || /epub/i.test(h)) return 'epub';
  return '';
}

function discoverDownloads(rawHtml: string, baseUrl: string, manifest: SourceManifest): DownloadOption[] {
  const $ = cheerio.load(rawHtml);
  const baseHref = resolveUrl($('base[href]').attr('href'), baseUrl) || baseUrl;
  const found: DownloadOption[] = [];
  const seen = new Set<string>();
  const add = (rawUrl: string | undefined, hint = ''): void => {
    if (found.length >= MAX_DISCOVERED_DOWNLOADS) return;
    const url = resolveUrl(rawUrl, baseHref);
    if (!url) return;
    if (stripHash(url) === stripHash(baseUrl)) return;
    const format = downloadFormatFromUrl(url, hint);
    if (!format) return;
    if (found.some((d) => d.format === format)) return;
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      return;
    }
    if (!isReadHostAllowed(host, manifest)) return;
    const key = `${format}|${url}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ format, label: format === 'pdf' ? 'PDF' : 'EPUB', url });
  };

  for (const sel of [
    'meta[name="citation_pdf_url"]',
    'meta[name="eprints.document_url"]',
    'meta[name="bepress_citation_pdf_url"]',
    'meta[property="og:pdf"]',
  ]) {
    const content = $(sel).attr('content');
    if (content) add(content, 'pdf');
  }
  $('link[rel="alternate"][type]').each((_, node) => {
    const el = node as Element;
    const type = (el.attribs?.type || '').toLowerCase();
    if (/pdf|epub/.test(type)) add(el.attribs?.href, type);
  });
  for (const name of ['data-matomoclick', 'data-download', 'data-download-url', 'data-file', 'data-url', 'data-href', 'data-pdf', 'data-epub']) {
    for (const node of $('[' + name + ']').toArray()) {
      if (found.length >= MAX_DISCOVERED_DOWNLOADS) break;
      const el = node as Element;
      const value = el.attribs?.[name] || '';
      if (!value) continue;
      const hint = `${value} ${collapse($(el).text())}`;
      const urls = value.match(/https?:\/\/[^\s"'<>[\],]+/gi) ?? [];
      if (urls.length > 0) {
        for (const raw of urls) add(raw, hint);
      } else {
        const direct = value.trim();
        if (direct.startsWith('/') || direct.startsWith('./') || direct.startsWith('../')) add(direct, hint);
      }
    }
  }
  $('a[href]').each((_, node) => {
    if (found.length >= MAX_DISCOVERED_DOWNLOADS) return false;
    const el = node as Element;
    const href = el.attribs?.href || '';
    if (!href || href.startsWith('#')) return;
    const url = resolveUrl(href, baseHref);
    if (!url) return;
    const text = collapse($(el).text());
    const extFormat = downloadFormatFromUrl(url);
    if (extFormat) {
      add(url, extFormat);
      return;
    }
    const textFormat = /(^|[^a-z])pdf([^a-z]|$)/i.test(text)
      ? 'pdf'
      : /(^|[^a-z])epub([^a-z]|$)/i.test(text)
        ? 'epub'
        : '';
    if (textFormat && /(download|fulltext|full-text|\/pdf\/|content)/i.test(url)) add(url, textFormat);
  });
  return found;
}

function cleanupHtml(html: string): string {
  let out = html;
  const emptyRe = /<(p|div|span|li|ul|ol|figure|figcaption|blockquote|section|header|footer|nav|main|article|h[1-6])>\s*<\/\1>/g;
  for (let i = 0; i < 3; i++) {
    const next = out.replace(emptyRe, '').replace(/<a href="[^"]*">\s*<\/a>/g, '');
    if (next === out) break;
    out = next;
  }
  return out.trim();
}

function extractReadable(rawHtml: string, baseUrl: string, currentUrl: string): Extracted {
  const $ = cheerio.load(rawHtml);
  const baseHref = resolveUrl($('base[href]').attr('href'), baseUrl) || baseUrl;

  const metaContent = (sel: string): string => collapse($(sel).attr('content') || '');
  const docTitle = collapse($('title').first().text());
  const ogTitle = metaContent('meta[property="og:title"]') || metaContent('meta[name="twitter:title"]');
  const metaTitle = metaContent('meta[name="title"]') || metaContent('meta[property="og:title"]');
  const ogSite = metaContent('meta[property="og:site_name"]');
  const metaAuthor = metaContent('meta[name="author"]') || metaContent('meta[property="article:author"]');
  const prev = findNav($, 'prev', baseHref, currentUrl);
  const next = findNav($, 'next', baseHref, currentUrl);

  $('script, style, noscript, template, iframe, frame, frameset, object, embed, applet, canvas, svg, math, form, dialog, link, meta, base').remove();
  $('body > header, body > footer, body > nav, body > aside').remove();
  $('[role="banner"], [role="contentinfo"], [role="complementary"], [role="search"], [role="dialog"]').remove();
  $('div, section, aside, nav, ul, ol').each((_, node) => {
    const el = node as Element;
    if (!hasNoiseToken(el)) return;
    if (keepNoiseContainer($, el)) return;
    $(el).remove();
  });

  let root: Element | null = null;
  let bestScore = 0;
  for (const sel of ROOT_SELECTORS) {
    let matches: AnyNode[];
    try {
      matches = $(sel).toArray();
    } catch {
      continue;
    }
    const semantic = sel === 'main' || sel === 'article' || sel === '[role="main"]' ? 1.12 : 1;
    for (const node of matches.slice(0, 6)) {
      const el = node as Element;
      const len = collapse($(el).text()).length;
      const score = len * semantic;
      if (score > bestScore) {
        bestScore = score;
        root = el;
      }
    }
  }
  if (!root || bestScore < 80) {
    const scores = new Map<Element, number>();
    $('p, pre, blockquote, td, li').each((_, node) => {
      const el = node as Element;
      const len = collapse($(el).text()).length;
      if (len < 20) return;
      let cur: AnyNode = el;
      for (let depth = 0; depth < 3; depth++) {
        const parent = cur.parent as AnyNode | null | undefined;
        if (!parent || parent.type !== 'tag') break;
        const pEl = parent as Element;
        const tag = (pEl.tagName || '').toLowerCase();
        if (tag === 'html' || tag === 'body') break;
        scores.set(pEl, (scores.get(pEl) ?? 0) + len / (depth + 1));
        cur = pEl;
      }
    });
    let top: Element | null = null;
    let topScore = 0;
    for (const [el, sc] of scores) {
      const tag = (el.tagName || '').toLowerCase();
      const bonus = tag === 'article' || tag === 'main' ? 1.15 : 1;
      if (sc * bonus > topScore) {
        topScore = sc * bonus;
        top = el;
      }
    }
    if (top && collapse($(top).text()).length >= 120) root = top;
    const dense = pickDenseRoot($);
    if (dense) {
      const denseLen = collapse($(dense).text()).length;
      const currentLen = root ? collapse($(root).text()).length : 0;
      if (denseLen > Math.max(200, currentLen * 1.5)) root = dense;
    }
  }

  const rootEl = root ? $(root) : $('body');
  rootEl.find('aside, [hidden], [aria-hidden="true"]').remove();
  rootEl.find('[style]').each((_, node) => {
    const el = node as Element;
    const style = (el.attribs?.style || '').toLowerCase();
    if (/display\s*:\s*none|visibility\s*:\s*hidden/.test(style)) $(el).remove();
  });
  rootEl.find('div, section, ul, ol, span, p, nav').each((_, node) => {
    const el = node as Element;
    if (!hasNoiseToken(el)) return;
    if (collapse($(el).text()).length > 2500) return;
    if ($(el).find('h1').length > 0) return;
    $(el).remove();
  });

  let title = ogTitle || metaTitle || docTitle;
  if (!title || /^(untitled|无标题|首页|home)$/i.test(title)) title = metaTitle || ogTitle || docTitle;
  if (!title) title = collapse(rootEl.find('h1, h2').first().text());
  title = title.slice(0, 200);

  let byline = metaAuthor;
  if (!byline) {
    byline = collapse(rootEl.find('[rel="author"], .author, .byline, .book-author, .article-author').first().text()).slice(0, 120);
  }

  const ctx: SerializeCtx = { out: [], size: 0, truncated: false };
  const rootNode = rootEl[0] as Element | undefined;
  serializeChildren((rootNode?.children ?? []) as AnyNode[], baseHref, ctx, false);
  const html = cleanupHtml(ctx.out.join(''));
  const plain = collapse(rootEl.text());
  const extracted: Extracted = {
    title,
    siteName: ogSite || undefined,
    html,
    textLength: plain.length,
    textSample: plain.slice(0, MAX_TEXT_SAMPLE),
    truncated: ctx.truncated,
  };
  if (byline) extracted.byline = byline;
  if (prev) {
    extracted.prevUrl = prev.url;
    if (prev.label) extracted.prevLabel = prev.label;
  }
  if (next) {
    extracted.nextUrl = next.url;
    if (next.label) extracted.nextLabel = next.label;
  }
  return extracted;
}

function extractPlainText(body: string): Extracted {
  const clean = body.replace(/\r\n/g, '\n');
  const truncated = clean.length > MAX_OUTPUT_CHARS;
  const slice = truncated ? clean.slice(0, MAX_OUTPUT_CHARS) : clean;
  const firstLine = collapse(clean.split('\n').find((l) => l.trim()) || '').slice(0, 120);
  return {
    title: firstLine || '纯文本页面',
    html: `<article><pre>${escapeHtml(slice)}</pre></article>`,
    textLength: collapse(clean).length,
    textSample: collapse(clean).slice(0, MAX_TEXT_SAMPLE),
    truncated,
  };
}

function looksLikeLogin(ex: Extracted, finalUrl: string, manifest: SourceManifest): boolean {
  if (isLoginUrl(finalUrl, manifest)) return true;
  if (ex.textLength < 600 && LOGIN_TEXT_RE.test(ex.textSample)) return true;
  if (ex.textLength < 120 && /^(登录|登陆|sign\s*in|log\s*in|用户登录|扫码登录)/i.test(ex.title)) return true;
  return false;
}

function isLoginUrl(url: string, manifest: SourceManifest): boolean {
  try {
    const u = new URL(url);
    if (/(^|\/)(login|signin|sign-in|passport|auth|oauth|sso)(\/|\.|$)/i.test(u.pathname)) return true;
    const loginDomains = manifest.auth?.loginDomains ?? [];
    const domains = manifest.domains ?? [];
    if (loginDomains.length > 0 && isHostInDomains(u.hostname, loginDomains) && !isHostInDomains(u.hostname, domains)) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function toResult(
  manifest: SourceManifest,
  requestedUrl: string,
  finalUrl: string,
  ex: Extracted,
  mode: 'static' | 'rendered',
  downloads: DownloadOption[] = [],
): OnlineReadResult {
  let site = '';
  try {
    site = new URL(finalUrl).hostname.replace(/^www\./, '');
  } catch {
    site = '';
  }
  const result: OnlineReadResult = {
    sourceId: manifest.id,
    sourceName: manifest.name,
    url: finalUrl,
    requestedUrl,
    title: ex.title || manifest.name,
    html: ex.html,
    textLength: ex.textLength,
    mode,
    siteName: ex.siteName || site,
    truncated: ex.truncated,
    fetchedAt: Date.now(),
  };
  if (ex.byline) result.authors = ex.byline;
  if (ex.prevUrl) result.prevUrl = ex.prevUrl;
  if (ex.nextUrl) result.nextUrl = ex.nextUrl;
  if (ex.prevLabel) result.prevLabel = ex.prevLabel;
  if (ex.nextLabel) result.nextLabel = ex.nextLabel;
  if (downloads.length > 0) result.downloads = downloads;
  return result;
}

async function renderPage(
  browser: BrowserManager,
  manifest: SourceManifest,
  href: string,
): Promise<{ html: string; finalUrl: string; title: string; textSample: string }> {
  try {
    return await browser.runHeadless(manifest.id, async (_context, page) => {
      const safe = await assertUrlAllowed(href);
      await page.goto(safe.href, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForTimeout(1400);
      try {
        await page.waitForLoadState('networkidle', { timeout: 3500 });
      } catch {
        // 慢站点不等待网络完全空闲
      }
      const finalUrl = page.url();
      await assertUrlAllowed(finalUrl);
      const html = await page.content();
      const title = await page.title().catch(() => '');
      const textSample = await page
        .evaluate(() => (document.body?.innerText || '').slice(0, 12000))
        .catch(() => '');
      return { html, finalUrl, title, textSample: textSample || '' };
    });
  } catch (err) {
    const se = toSourceError(err);
    if (se.code === 'TIMEOUT') throw new SourceError('TIMEOUT', '页面渲染超时（站点响应过慢）');
    throw se;
  }
}

export async function readOnlinePage(
  deps: OnlineReaderDeps,
  manifest: SourceManifest,
  rawUrl: string,
  opts: { refresh?: boolean } = {},
): Promise<OnlineReadResult> {
  const requested = String(rawUrl ?? '').trim();
  if (!requested) throw new SourceError('NOT_CONFIGURED', '缺少在线阅读地址');
  let targetUrl: URL;
  try {
    targetUrl = new URL(requested);
  } catch {
    throw new SourceError('URL_BLOCKED', `无效的阅读地址：${requested.slice(0, 120)}`);
  }
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    throw new SourceError('URL_BLOCKED', '阅读地址只允许 http/https 协议');
  }
  const domains = [...(manifest.domains ?? []), ...(manifest.readDomains ?? [])];
  if (domains.length > 0 && !isReadHostAllowed(targetUrl.hostname, manifest)) {
    throw new SourceError('URL_BLOCKED', '阅读地址不属于该书源声明的站点域名');
  }
  const href = targetUrl.href;
  const cacheKey = `${manifest.id}|${href}`;
  if (!opts.refresh) {
    const cached = renderedPageCache.get(cacheKey);
    const cacheTtl = loadPolicy().cacheTtlMs;
    if (cached) {
      if (cacheTtl > 0 && Date.now() - cached.fetchedAt <= cacheTtl) return cached;
      renderedPageCache.delete(cacheKey);
    }
  }
  const profile: SourceProfile = {
    id: manifest.id,
    rps: manifest.rateLimit?.rps,
    headers: manifest.headers,
    proxy: manifest.proxy,
    auth: manifest.auth,
  };

  let staticSource: { result: OnlineReadResult; extract: Extracted } | null = null;
  let staticError: SourceError | null = null;
  let staticPlain = false;
  try {
    const res = await deps.http.request(profile, href, {
      headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      cache: !opts.refresh,
      maxBytes: MAX_HTML_BYTES,
    });
    const ct = (res.headers['content-type'] || '').toLowerCase();
    const finalUrl = res.url || href;
    if (/text\/html|application\/xhtml/.test(ct) || /^\s*<(!doctype|html)/i.test(res.body.slice(0, 200))) {
      const ex = extractReadable(res.body, finalUrl, finalUrl);
      const downloads = discoverDownloads(res.body, finalUrl, manifest);
      staticSource = { extract: ex, result: toResult(manifest, href, finalUrl, ex, 'static', downloads) };
    } else if (/text\/plain/.test(ct)) {
      const ex = extractPlainText(res.body);
      staticSource = { extract: ex, result: toResult(manifest, href, finalUrl, ex, 'static') };
      staticPlain = true;
    } else {
      throw new SourceError('PARSE', `该地址不是网页（${ct || '未知内容类型'}），无法在应用内阅读`);
    }
  } catch (err) {
    staticError = toSourceError(err);
  }

  const staticExtract = staticSource?.extract;
  const staticTextLen = staticExtract?.textLength ?? 0;
  const staticUsable = Boolean(staticSource && staticExtract && isUsable(staticExtract));
  const staticThinPlain = Boolean(staticExtract && staticTextLen < MIN_STATIC_TEXT && !isLinky(staticExtract));
  const browserStatus = deps.browser.availability();
  const browserReady = browserStatus.available;
  const browserHint =
    '请安装任意 Chromium 内核浏览器（如 Edge、Chrome、360、QQ、搜狗、夸克、千问、Brave、Vivaldi 等），或在「书源与登录」页填写浏览器可执行文件路径后重试；也可以直接在浏览器中打开官网原网页阅读。';
  const shouldRender =
    browserReady && !staticPlain && (staticError !== null ? staticError.code === 'FORBIDDEN' : !staticUsable || staticThinPlain);

  if (shouldRender) {
    try {
      await deps.http.waitForHostTurn(href, manifest.rateLimit?.rps);
      const rendered = await renderPage(deps.browser, manifest, href);
      if (looksLikeVerificationText(rendered.title, rendered.textSample)) {
        deps.http.noteExternalRisk(manifest.id, rendered.finalUrl || href, 'verify', '页面返回人机验证');
        throw new SourceError('VERIFY_REQUIRED', '站点要求人机验证，请稍后再试或直接在浏览器中打开官网页面');
      }
      const ex = extractReadable(rendered.html, rendered.finalUrl, href);
      if (ex.textLength < 600 && looksLikeLogin(ex, rendered.finalUrl, manifest)) {
        throw new SourceError('LOGIN_REQUIRED', '页面要求登录后才能阅读，请先打开官网登录');
      }
      if (isUsable(ex)) {
        const downloads = discoverDownloads(rendered.html, rendered.finalUrl, manifest);
        const result = toResult(manifest, href, rendered.finalUrl, ex, 'rendered', downloads);
        renderedPageCache.set(cacheKey, result);
        return result;
      }
      if (staticSource && staticUsable) return staticSource.result;
      throw new SourceError('PARSE', '未能从该页面提取到可读正文：页面可能需要登录、依赖脚本渲染，或结构无法识别');
    } catch (err) {
      const se = toSourceError(err);
      if (se.code === 'LOGIN_REQUIRED' || se.code === 'VERIFY_REQUIRED' || se.code === 'URL_BLOCKED' || se.code === 'TIMEOUT') {
        if (se.code === 'TIMEOUT' && staticSource && staticUsable) return staticSource.result;
        throw se;
      }
      if (se.code === 'UNSUPPORTED') {
        if (staticSource && staticUsable) return staticSource.result;
        throw se;
      }
      if (staticSource && staticUsable) return staticSource.result;
      if (staticError && !staticSource) throw staticError;
      throw se;
    }
  }

  if (staticSource) {
    if (looksLikeLogin(staticSource.extract, staticSource.result.url, manifest)) {
      throw new SourceError('LOGIN_REQUIRED', '页面要求登录后才能阅读，请先打开官网登录');
    }
    if (staticUsable) return staticSource.result;
    if (!browserReady && !staticPlain) {
      throw new SourceError(
        'UNSUPPORTED',
        `该页面可能需要浏览器渲染后才能提取正文，但当前未检测到可用浏览器。${browserHint}`,
      );
    }
    throw new SourceError('PARSE', '未能从该页面提取到可读正文：页面可能需要登录、依赖脚本渲染，或结构无法识别');
  }
  if (staticError && staticError.code === 'FORBIDDEN' && !browserReady) {
    throw new SourceError(
      'UNSUPPORTED',
      `该页面禁止直接访问，需要浏览器渲染，但当前未检测到可用浏览器。${browserHint}`,
    );
  }
  throw staticError ?? new SourceError('PARSE', '未能获取页面内容');
}
