interface HttpResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  url: string;
}

interface PluginContext {
  sourceId: string;
  log: { info(m: string): void; warn(m: string): void; error(m: string): void };
  http: {
    post(
      url: string,
      body?: string,
      opts?: { headers?: Record<string, string>; timeoutMs?: number },
    ): Promise<HttpResult>;
  };
}

interface CatalogUnit {
  structureId: number;
  title: string;
  volumeTitle: string;
  start: number;
  end: number;
  pages?: number[];
}

interface BookCatalog {
  metadataId: number;
  title: string;
  creator: string;
  edition: string;
  collectionUnit: string;
  units: CatalogUnit[];
  loadedAt: number;
}

interface SearchRow {
  [key: string]: unknown;
}

const BASE = 'https://guji.nlc.cn';
const API = `${BASE}/api`;
const READER_BASE = `${BASE}/read/book`;
const DETAIL_BASE = `${BASE}/resource/resourceDetail`;
const CHUNK_PAGES = 8;
const BIBLIO_ROWS = 10;
const FULLTEXT_ROWS = 30;
const FULLTEXT_LIMIT = 6;
const CATALOG_TTL_MS = 10 * 60 * 1000;
const CATALOG_CACHE_LIMIT = 3;
const REQUEST_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/plain, */*',
  Origin: BASE,
  Referer: `${BASE}/`,
};
const LICENSE_NOTE =
  '国家图书馆「中华古籍智慧化服务平台」公开的原文 OCR 全文，古籍原文属公有领域；数字影像与整理成果的使用请以平台说明为准。';

function makeError(code: string, message: string): Error {
  const err = new Error(message) as Error & { code?: string };
  err.code = code;
  return err;
}

function codePointText(code: number): string {
  if (!Number.isFinite(code) || code <= 0) return '';
  try {
    return String.fromCodePoint(code);
  } catch (_e) {
    return '';
  }
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => codePointText(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => codePointText(parseInt(dec, 10)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function collapse(text: string): string {
  return text.replace(/[\s\u00a0]+/g, ' ').trim();
}

function cleanText(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  return collapse(decodeEntities(String(raw).replace(/<[^>]*>/g, '')));
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function toInt(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.floor(raw);
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw.trim());
    if (Number.isFinite(n)) return Math.floor(n);
  }
  return undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function textField(row: SearchRow, keys: string[]): string {
  for (const key of keys) {
    const value = cleanText(row[key]);
    if (value) return value;
  }
  return '';
}

function splitAuthors(raw: string): string[] {
  const text = raw.replace(/^[（(][^）)]{1,4}[）)]\s*/, '').trim();
  if (!text) return [];
  return text
    .split(/\s*[;；]\s*/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 4);
}

async function apiPost(ctx: PluginContext, path: string, body?: unknown): Promise<unknown> {
  let res: HttpResult;
  try {
    res = await ctx.http.post(`${API}${path}`, body === undefined ? '{}' : JSON.stringify(body), {
      headers: REQUEST_HEADERS,
    });
  } catch (e) {
    const err = e as Error & { code?: string };
    if (err && err.code) throw err;
    throw makeError('NETWORK', `无法连接国家图书馆古籍平台：${(err && err.message) || String(e)}`);
  }
  if (res.status === 429) throw makeError('RATE_LIMITED', '国家图书馆古籍平台请求限流，请稍后重试');
  if (res.status === 404) throw makeError('NOT_FOUND', '国家图书馆古籍平台未找到对应内容');
  if (res.status >= 400) throw makeError('HTTP', `国家图书馆古籍平台返回 HTTP ${res.status}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body);
  } catch (_e) {
    throw makeError('PARSE', '国家图书馆古籍平台返回的不是有效 JSON（接口可能暂时不可用）');
  }
  const obj = parsed as { code?: unknown; msg?: unknown; data?: unknown } | null;
  if (!obj || typeof obj !== 'object') throw makeError('PARSE', '国家图书馆古籍平台返回格式异常');
  if (obj.code !== undefined && obj.code !== null) {
    const code = Number(obj.code);
    if (code !== 200 && code !== 0) {
      const msg = cleanText(obj.msg) || `接口错误码 ${String(obj.code)}`;
      throw makeError('HTTP', `国家图书馆古籍平台接口错误：${msg}`);
    }
  }
  return obj.data;
}

function unitPages(unit: CatalogUnit): number[] {
  if (unit.pages && unit.pages.length > 0) return unit.pages;
  const out: number[] = [];
  for (let id = unit.start; id < unit.end; id++) out.push(id);
  return out;
}

function flattenCatalog(rawVolumes: unknown): CatalogUnit[] {
  const volumes = Array.isArray(rawVolumes) ? (rawVolumes as SearchRow[]) : [];
  const units: CatalogUnit[] = [];
  const volumeFallbacks: CatalogUnit[] = [];

  const volumeUnit = (volume: SearchRow): CatalogUnit | null => {
    const ids = (Array.isArray(volume.imageIdList) ? volume.imageIdList : [])
      .map((id) => toInt(id))
      .filter((id): id is number => id !== undefined && id > 0);
    if (ids.length === 0) return null;
    const min = Math.min.apply(null, ids);
    const max = Math.max.apply(null, ids);
    return {
      structureId: toInt(volume.structureId) || 0,
      title: cleanText(volume.volumeTitle) || cleanText(volume.volumeName) || '未命名章节',
      volumeTitle: cleanText(volume.volumeTitle),
      start: min,
      end: max + 1,
      pages: ids,
    };
  };

  const walk = (nodes: SearchRow[], volumeTitle: string, fallbackStructureId: number): void => {
    for (const node of nodes) {
      const children = Array.isArray(node.children) ? (node.children as SearchRow[]) : [];
      if (children.length > 0) {
        walk(children, volumeTitle, fallbackStructureId);
        continue;
      }
      const start = toInt(node.imageIdStart);
      const end = toInt(node.imageIdEnd);
      if (start === undefined || end === undefined || end <= start) continue;
      const title =
        cleanText(node.volumeTitleAndArticleTitle) ||
        cleanText(node.volumeTitle) ||
        cleanText(node.articleTitle) ||
        '未命名章节';
      units.push({
        structureId: toInt(node.structureId) || fallbackStructureId,
        title,
        volumeTitle,
        start,
        end,
      });
    }
  };

  for (const volume of volumes) {
    const volumeTitle = cleanText(volume.volumeTitle);
    const structureId = toInt(volume.structureId) || 0;
    const children = Array.isArray(volume.children) ? (volume.children as SearchRow[]) : [];
    if (children.length === 0) {
      const fallback = volumeUnit(volume);
      if (fallback) volumeFallbacks.push(fallback);
      continue;
    }
    const before = units.length;
    walk(children, volumeTitle, structureId);
    if (units.length === before) {
      const fallback = volumeUnit(volume);
      if (fallback) volumeFallbacks.push(fallback);
    }
  }
  if (units.length === 0) return volumeFallbacks;
  for (const fallback of volumeFallbacks) {
    if (!units.some((u) => u.start === fallback.start && u.end === fallback.end)) units.push(fallback);
  }
  return units;
}

const catalogCache = new Map<number, BookCatalog>();

async function fetchBookMeta(
  ctx: PluginContext,
  metadataId: number,
): Promise<{ title: string; creator: string; edition: string; collectionUnit: string }> {
  try {
    const data = (await apiPost(ctx, `/anc/ancMetadataTitleCreatorEdition/${metadataId}`)) as SearchRow | null;
    if (!data || typeof data !== 'object') return { title: '', creator: '', edition: '', collectionUnit: '' };
    return {
      title: cleanText(data.title),
      creator: cleanText(data.creator),
      edition: cleanText(data.edition),
      collectionUnit: cleanText(data.collectionUnit),
    };
  } catch (e) {
    ctx.log.warn(`读取古籍元数据失败（${metadataId}）：${(e as Error).message || String(e)}`);
    return { title: '', creator: '', edition: '', collectionUnit: '' };
  }
}

async function loadCatalog(ctx: PluginContext, metadataId: number, force = false): Promise<BookCatalog> {
  const cached = catalogCache.get(metadataId);
  if (!force && cached && Date.now() - cached.loadedAt < CATALOG_TTL_MS) return cached;

  const meta = await fetchBookMeta(ctx, metadataId);
  const raw = await apiPost(ctx, `/anc/ancStructureAndCatalogListOrderSeq?metadataId=${metadataId}`);
  const units = flattenCatalog(raw);
  if (units.length === 0) throw makeError('PARSE', '该书暂无可读取的目录或 OCR 全文');

  const catalog: BookCatalog = {
    metadataId,
    title: meta.title || `古籍（编号 ${metadataId}）`,
    creator: meta.creator,
    edition: meta.edition,
    collectionUnit: meta.collectionUnit,
    units,
    loadedAt: Date.now(),
  };
  if (catalogCache.size >= CATALOG_CACHE_LIMIT && !catalogCache.has(metadataId)) {
    const oldest = catalogCache.keys().next().value;
    if (oldest !== undefined) catalogCache.delete(oldest);
  }
  catalogCache.set(metadataId, catalog);
  return catalog;
}

async function fetchPageParagraphs(
  ctx: PluginContext,
  metadataId: number,
  unit: CatalogUnit,
  imageId: number,
): Promise<string[]> {
  const data = (await apiPost(
    ctx,
    `/anc/ancImageAndContent?metadataId=${metadataId}&structureId=${unit.structureId}&imageId=${imageId}`,
  )) as SearchRow | null;
  if (!data || typeof data !== 'object') return [];
  const structureHtml = data.structureHtml as { html?: unknown } | undefined;
  const rawHtml = structureHtml && typeof structureHtml.html === 'string' ? structureHtml.html : '';
  if (!rawHtml.trim()) return [];
  const normalized = rawHtml
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|h[1-6]|li|tr|section|article)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  const decoded = decodeEntities(normalized);
  const out: string[] = [];
  for (const line of decoded.split(/\r?\n/)) {
    const text = line.replace(/[ \t\u00a0\u3000]+/g, ' ').trim();
    if (text) out.push(text);
  }
  return out;
}

function parseReaderUrl(raw: string): { metadataId: number; unit?: number; image?: number; part?: number } {
  const url = String(raw || '').trim();
  const qIndex = url.indexOf('?');
  const params: Record<string, string> = {};
  if (qIndex >= 0) {
    const query = url.slice(qIndex + 1).split('#')[0];
    for (const pair of query.split('&')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      const rawKey = eq >= 0 ? pair.slice(0, eq) : pair;
      const rawVal = eq >= 0 ? pair.slice(eq + 1) : '';
      let key = rawKey;
      let val = rawVal;
      try {
        key = decodeURIComponent(rawKey);
      } catch (_e) {
        key = rawKey;
      }
      try {
        val = decodeURIComponent(rawVal);
      } catch (_e) {
        val = rawVal;
      }
      params[key] = val;
    }
  }
  const metadataId = toInt(params.metadataId);
  if (metadataId === undefined || metadataId <= 0) {
    throw makeError('NOT_CONFIGURED', '阅读地址缺少有效的古籍 metadataId');
  }
  const result: { metadataId: number; unit?: number; image?: number; part?: number } = { metadataId };
  const unit = toInt(params.unit);
  if (unit !== undefined && unit >= 0) result.unit = unit;
  const image = toInt(params.image);
  if (image !== undefined && image > 0) result.image = image;
  const part = toInt(params.part);
  if (part !== undefined && part >= 0) result.part = part;
  return result;
}

function readerLink(metadataId: number, unitIndex?: number, partIndex?: number): string {
  let url = `${READER_BASE}?metadataId=${metadataId}`;
  if (unitIndex !== undefined) url += `&unit=${unitIndex}`;
  if (partIndex !== undefined) url += `&part=${partIndex}`;
  return url;
}

function findUnitByImage(units: CatalogUnit[], imageId: number): number {
  for (let i = 0; i < units.length; i++) {
    const unit = units[i];
    if (imageId >= unit.start && imageId < unit.end) return i;
    if (unit.pages && unit.pages.indexOf(imageId) >= 0) return i;
  }
  let nearest = -1;
  let distance = Infinity;
  for (let i = 0; i < units.length; i++) {
    const unit = units[i];
    if (imageId < unit.start) {
      const d = unit.start - imageId;
      if (d < distance) {
        distance = d;
        nearest = i;
      }
    }
  }
  return nearest;
}

function detailLink(metadataId: number): { label: string; url: string } {
  return { label: '官网书目页', url: `${DETAIL_BASE}?id=${metadataId}&type=ziyuan` };
}

function buildBiblioBook(ctx: PluginContext, row: SearchRow): Record<string, unknown> | null {
  const metadataId = toInt(row.metadataId) ?? toInt(row.id);
  if (metadataId === undefined || metadataId <= 0) return null;
  const title = textField(row, ['parallelTitle-title', 'title', 'parallelTitle']) || `古籍（编号 ${metadataId}）`;
  const creatorRaw = textField(row, [
    'parallelTitle-creators-creator',
    'creators',
    'creator',
    'parallelTitle-creator',
  ]);
  const authors = splitAuthors(creatorRaw);
  const reco = textField(row, ['reco_status']);
  const fdc = textField(row, ['subject-fdc']);
  const edition = textField(row, ['edition']);
  const binding = textField(row, ['physicalDescription-binding']);
  const quantity = textField(row, ['physicalDescription-quantity']);
  const collectionUnit = textField(row, ['location-collectionUnit']);
  const publisher = textField(row, [
    'publisher-publishing-issuedGregorian-issuedChineseCalendar',
    'publisher-publishing-issuedGregorianCalendar',
    'publisher',
    'publisherName',
  ]);
  const descParts: string[] = [];
  if (reco) descParts.push(reco);
  if (fdc) descParts.push(fdc);
  if (edition) descParts.push(edition);
  if (binding) descParts.push(binding);
  if (quantity) descParts.push(quantity);
  if (publisher) descParts.push(publisher);
  if (collectionUnit) descParts.push(`${collectionUnit}藏`);
  const description = descParts.join(' · ').slice(0, 320);
  const book: Record<string, unknown> = {
    id: `${ctx.sourceId}:${metadataId}`,
    sourceId: ctx.sourceId,
    title: title.slice(0, 180),
    authors,
    license: 'public-domain',
    licenseNote: LICENSE_NOTE,
    downloads: [],
    links: [detailLink(metadataId)],
    onlineReadUrl: readerLink(metadataId),
    extra: {
      metadataId,
      edition,
      collectionUnit,
      fulltext: false,
    },
  };
  if (description) book.description = description;
  return book;
}

function buildFulltextBooks(
  ctx: PluginContext,
  rows: SearchRow[],
  biblioIds: Set<number>,
  metadataTitleMap: Map<number, string>,
): Record<string, unknown>[] {
  const groups: Array<{ metadataId: number; first: SearchRow; count: number }> = [];
  const seen = new Map<number, { metadataId: number; first: SearchRow; count: number }>();
  for (const row of rows) {
    const metadataId = toInt(row.metadataId);
    if (metadataId === undefined || metadataId <= 0 || biblioIds.has(metadataId)) continue;
    let group = seen.get(metadataId);
    if (!group) {
      group = { metadataId, first: row, count: 0 };
      seen.set(metadataId, group);
      groups.push(group);
    }
    group.count += 1;
  }
  const out: Record<string, unknown>[] = [];
  for (const group of groups.slice(0, FULLTEXT_LIMIT)) {
    const row = group.first;
    const metadataId = group.metadataId;
    const title =
      textField(row, ['parallelTitle', 'title']) ||
      metadataTitleMap.get(metadataId) ||
      `古籍全文（编号 ${metadataId}）`;
    const creatorsRaw = textField(row, ['creators', 'creator']);
    const authors = splitAuthors(creatorsRaw);
    const volumeTitle = textField(row, ['volumeTitle']);
    const edition = textField(row, ['edition']);
    const pageNumber = toInt(row.pageNumber);
    const snippet = cleanText(row.content).slice(0, 180);
    const hitImageId = toInt(row.imageId);
    const hitStructureId = toInt(row.structureId);
    const descParts: string[] = [`全文命中 ${group.count} 页`];
    if (volumeTitle) descParts.push(volumeTitle);
    if (pageNumber !== undefined) descParts.push(`第 ${pageNumber} 页`);
    if (edition) descParts.push(edition);
    let description = descParts.join(' · ');
    if (snippet) description += `：${snippet}`;
    const book: Record<string, unknown> = {
      id: `${ctx.sourceId}:full:${metadataId}`,
      sourceId: ctx.sourceId,
      title: title.slice(0, 180),
      authors,
      description: description.slice(0, 380),
      license: 'public-domain',
      licenseNote: LICENSE_NOTE,
      downloads: [],
      links: [detailLink(metadataId)],
      onlineReadUrl: hitImageId
        ? `${readerLink(metadataId)}&image=${hitImageId}`
        : readerLink(metadataId),
      extra: {
        metadataId,
        hitImageId,
        hitStructureId,
        hitCount: group.count,
        fulltext: true,
      },
    };
    out.push(book);
  }
  return out;
}

function createSource(ctx: PluginContext) {
  return {
    async search(query: { keyword: string; page: number }) {
      const keyword = String(query.keyword || '').trim();
      const page = Math.max(1, Math.floor(query.page || 1));
      if (!keyword) return { books: [], page, hasMore: false, total: 0 };
      ctx.log.info(`检索中华古籍智慧化服务平台：${keyword}（第 ${page} 页）`);

      const biblioRaw = await apiPost(ctx, '/resource/list', {
        advancedRetrievalParams: [],
        type: '1',
        typeList: ['1'],
        sort: '',
        order: '',
        nameIndex: '',
        page,
        rows: BIBLIO_ROWS,
        keyword,
      });
      const biblioData = (biblioRaw && typeof biblioRaw === 'object' ? biblioRaw : {}) as SearchRow;
      const biblioRows = Array.isArray(biblioData.rows) ? (biblioData.rows as SearchRow[]) : [];
      const totalRaw = Number(biblioData.total);
      const total = Number.isFinite(totalRaw) && totalRaw > 0 ? Math.floor(totalRaw) : 0;
      const books: Record<string, unknown>[] = [];
      const biblioIds = new Set<number>();
      const metadataTitleMap = new Map<number, string>();
      for (const row of biblioRows) {
        const book = buildBiblioBook(ctx, row);
        if (!book) continue;
        books.push(book);
        const metadataId = toInt(row.metadataId) ?? toInt(row.id);
        if (metadataId !== undefined) {
          biblioIds.add(metadataId);
          const title = textField(row, ['parallelTitle-title', 'title', 'parallelTitle']);
          if (title) metadataTitleMap.set(metadataId, title);
        }
      }

      if (page === 1) {
        let fullRows: SearchRow[] = [];
        try {
          const fullRaw = await apiPost(ctx, '/resource/list', {
            advancedRetrievalParams: [],
            type: '3',
            typeList: ['3'],
            sort: '',
            order: '',
            nameIndex: '',
            page: 1,
            rows: FULLTEXT_ROWS,
            keyword,
          });
          const fullData = (fullRaw && typeof fullRaw === 'object' ? fullRaw : {}) as SearchRow;
          if (Array.isArray(fullData.rows)) fullRows = fullData.rows as SearchRow[];
        } catch (e) {
          ctx.log.warn(`全文检索失败（已保留书目结果）：${(e as Error).message || String(e)}`);
        }
        if (fullRows.length > 0) {
          const extraBooks = buildFulltextBooks(ctx, fullRows, biblioIds, metadataTitleMap);
          for (const item of extraBooks) books.push(item);
        }
      }

      const hasMore = total > page * BIBLIO_ROWS && biblioRows.length > 0;
      const out: Record<string, unknown> = {
        books,
        page,
        hasMore,
        total: total > 0 ? total : books.length,
      };
      return out;
    },

    async readOnline(input: { url: string; refresh?: boolean }) {
      const parsed = parseReaderUrl(input.url);
      const catalog = await loadCatalog(ctx, parsed.metadataId, input.refresh === true);
      const units = catalog.units;
      if (units.length === 0) throw makeError('PARSE', '该书暂无可读取的目录或 OCR 全文');

      let unitIndex = 0;
      if (parsed.unit !== undefined) {
        unitIndex = clamp(parsed.unit, 0, units.length - 1);
      } else if (parsed.image !== undefined) {
        const found = findUnitByImage(units, parsed.image);
        if (found >= 0) unitIndex = found;
      }
      const unit = units[unitIndex];
      const pages = unitPages(unit);
      if (pages.length === 0) throw makeError('PARSE', '该章节没有可读取的页面');

      const totalParts = Math.max(1, Math.ceil(pages.length / CHUNK_PAGES));
      let partIndex = 0;
      if (parsed.unit === undefined && parsed.image !== undefined) {
        const pageIdx = pages.indexOf(parsed.image);
        if (pageIdx >= 0) partIndex = Math.floor(pageIdx / CHUNK_PAGES);
      }
      if (parsed.part !== undefined) partIndex = clamp(parsed.part, 0, totalParts - 1);

      const sliceStart = partIndex * CHUNK_PAGES;
      const slice = pages.slice(sliceStart, sliceStart + CHUNK_PAGES);
      const paragraphs: string[] = [];
      let fetchedPages = 0;
      for (const imageId of slice) {
        const lines = await fetchPageParagraphs(ctx, parsed.metadataId, unit, imageId);
        if (lines.length > 0) {
          fetchedPages += 1;
          for (const line of lines) paragraphs.push(line);
        }
      }
      if (paragraphs.length === 0) {
        throw makeError('PARSE', '该章节暂无可提取的原文 OCR（页面可能仅有影像或识别未完成）');
      }

      const metaParts: string[] = [];
      if (catalog.creator) metaParts.push(catalog.creator);
      if (unit.volumeTitle) metaParts.push(unit.volumeTitle);
      metaParts.push(`原文 OCR · 第 ${sliceStart + 1}–${sliceStart + slice.length} / ${pages.length} 页`);
      const metaLine = metaParts.join(' · ');
      const bodyHtml = paragraphs.map((line) => `<p>${escapeHtml(line)}</p>`).join('');
      const html = `<h2>${escapeHtml(unit.title)}</h2><p><em>${escapeHtml(metaLine)}</em></p>${bodyHtml}`;

      const result: Record<string, unknown> = {
        url: input.url,
        title: totalParts > 1 ? `${unit.title}（${partIndex + 1}/${totalParts}）` : unit.title,
        html,
        truncated: false,
      };
      if (catalog.creator) result.authors = catalog.creator;

      let prevUrl: string | undefined;
      let prevLabel: string | undefined;
      if (partIndex > 0) {
        prevUrl = readerLink(parsed.metadataId, unitIndex, partIndex - 1);
        prevLabel = `本段上一页（${partIndex}/${totalParts}）`;
      } else if (unitIndex > 0) {
        const prevUnit = units[unitIndex - 1];
        const prevParts = Math.max(1, Math.ceil(unitPages(prevUnit).length / CHUNK_PAGES));
        prevUrl = readerLink(parsed.metadataId, unitIndex - 1, prevParts - 1);
        prevLabel = `上一章：${prevUnit.title}`;
      }
      if (partIndex < totalParts - 1) {
        prevUrl = prevUrl || undefined;
        const nextUrl = readerLink(parsed.metadataId, unitIndex, partIndex + 1);
        result.nextUrl = nextUrl;
        result.nextLabel = `本段下一页（${partIndex + 2}/${totalParts}）`;
      } else if (unitIndex < units.length - 1) {
        const nextUnit = units[unitIndex + 1];
        result.nextUrl = readerLink(parsed.metadataId, unitIndex + 1, 0);
        result.nextLabel = `下一章：${nextUnit.title}`;
      }
      if (prevUrl) {
        result.prevUrl = prevUrl;
        if (prevLabel) result.prevLabel = prevLabel;
      }
      ctx.log.info(
        `阅读 ${catalog.title} · ${unit.title}（第 ${partIndex + 1}/${totalParts} 段，${fetchedPages}/${slice.length} 页有 OCR）`,
      );
      return result;
    },
  };
}

export default createSource;
