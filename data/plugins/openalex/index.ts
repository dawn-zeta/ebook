interface OpenAlexAuthor {
  author?: { display_name?: string };
}

interface OpenAlexLocation {
  landing_page_url?: string;
  pdf_url?: string;
  source?: { display_name?: string };
}

interface OpenAlexWork {
  id?: string;
  display_name?: string;
  publication_year?: number;
  type?: string;
  doi?: string;
  authorships?: OpenAlexAuthor[];
  best_oa_location?: OpenAlexLocation;
  primary_location?: OpenAlexLocation;
  open_access?: { is_oa?: boolean; oa_status?: string; oa_url?: string };
  abstract_inverted_index?: Record<string, number[]>;
}

interface OpenAlexResponse {
  meta?: { count?: number; page?: number; per_page?: number };
  results?: OpenAlexWork[];
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

function looksLikePdfUrl(value: unknown): value is string {
  if (!isHttpUrl(value)) return false;
  const noHash = value.split('#')[0] || '';
  const qIndex = noHash.indexOf('?');
  const beforeQuery = qIndex >= 0 ? noHash.slice(0, qIndex) : noHash;
  const query = qIndex >= 0 ? noHash.slice(qIndex + 1) : '';
  const pathname = beforeQuery.replace(/^https?:\/\/[^/]*/i, '').toLowerCase();
  if (/\.pdf$/.test(pathname)) return true;
  if (/(^|\/)(pdf|pdfs)(\/|$)/.test(pathname)) return true;
  return /(^|&)(type|format|output|mode|download)=(pdf|printable)(&|$)/i.test(query);
}

function buildAbstract(inv: Record<string, number[]> | undefined): string {
  if (!inv || typeof inv !== 'object') return '';
  const positions: Array<[number, string]> = [];
  for (const word of Object.keys(inv)) {
    const list = inv[word];
    if (!Array.isArray(list)) continue;
    for (const pos of list) {
      if (typeof pos === 'number') positions.push([pos, word]);
    }
  }
  if (positions.length === 0) return '';
  positions.sort((a, b) => a[0] - b[0]);
  return positions
    .map((p) => p[1])
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export default function createSource(ctx: {
  sourceId: string;
  log: { info(m: string): void; warn(m: string): void; error(m: string): void };
  http: { get(url: string, opts?: { headers?: Record<string, string> }): Promise<{ body: string; status: number; url: string }> };
}) {
  const SELECT = [
    'id',
    'display_name',
    'publication_year',
    'authorships',
    'best_oa_location',
    'primary_location',
    'open_access',
    'doi',
    'type',
    'abstract_inverted_index',
  ].join(',');

  return {
    async search(query: { keyword: string; page: number }) {
      const page = Math.max(1, Math.floor(query.page || 1));
      const keyword = String(query.keyword || '').trim();
      const limit = 20;
      const url = `https://api.openalex.org/works?search=${encodeURIComponent(keyword)}&page=${page}&per-page=${limit}&select=${SELECT}`;
      ctx.log.info(`检索 OpenAlex：${keyword}（第 ${page} 页）`);
      const res = await ctx.http.get(url, { headers: { Accept: 'application/json' } });
      let data: OpenAlexResponse;
      try {
        data = JSON.parse(res.body) as OpenAlexResponse;
      } catch {
        throw new Error('OpenAlex 返回内容不是有效 JSON（接口可能暂时不可用）');
      }
      const items = Array.isArray(data.results) ? data.results : [];
      const books: Record<string, unknown>[] = [];
      for (const w of items) {
        if (!w || !isHttpUrl(w.id)) continue;
        const title = String(w.display_name || '').trim();
        if (!title) continue;
        const shortId = w.id.replace(/^https?:\/\/openalex\.org\//, '');
        const authors = (w.authorships || []).map((a) => String(a?.author?.display_name || '').trim()).filter(Boolean);
        const venue = String(w.primary_location?.source?.display_name || w.best_oa_location?.source?.display_name || '').trim();
        const landing =
          (isHttpUrl(w.best_oa_location?.landing_page_url) && w.best_oa_location!.landing_page_url) ||
          (isHttpUrl(w.primary_location?.landing_page_url) && w.primary_location!.landing_page_url) ||
          (isHttpUrl(w.doi) && w.doi) ||
          w.id;
        let pdf = '';
        const candidates = [
          w.best_oa_location?.pdf_url,
          w.primary_location?.pdf_url,
          w.open_access?.oa_url,
        ];
        for (const c of candidates) {
          if (isHttpUrl(c) && (c === w.best_oa_location?.pdf_url || c === w.primary_location?.pdf_url || looksLikePdfUrl(c))) {
            pdf = c;
            break;
          }
        }
        const downloads: Array<Record<string, string>> = [];
        if (pdf) downloads.push({ format: 'pdf', label: 'PDF', url: pdf });
        const links: Array<{ label: string; url: string }> = [{ label: '论文页面', url: landing }];
        if (isHttpUrl(w.doi) && w.doi !== landing) links.push({ label: 'DOI', url: w.doi });
        links.push({ label: 'OpenAlex 记录', url: w.id });
        const typeLabel = String(w.type || 'work').replace(/-/g, ' ');
        const book: Record<string, unknown> = {
          id: `${ctx.sourceId}:${shortId}`,
          sourceId: ctx.sourceId,
          title,
          authors,
          license: w.open_access?.is_oa ? 'open-access' : 'metadata-only',
          licenseNote: w.open_access?.is_oa
            ? `开放获取论文（${w.open_access?.oa_status || 'oa'}）`
            : '非开放获取文献：仅提供元数据与官网/DOI 入口',
          downloads,
          links,
          onlineReadUrl: landing,
          extra: { openAlexId: shortId, type: w.type || '', venue, oaStatus: w.open_access?.oa_status || '' },
        };
        if (typeof w.publication_year === 'number' && Number.isFinite(w.publication_year)) book.year = String(w.publication_year);
        const abstract = buildAbstract(w.abstract_inverted_index);
        const prefix = [venue, typeLabel].filter(Boolean).join(' · ');
        const desc = [prefix ? `【${prefix}】` : '', abstract].join(' ').trim();
        if (desc) book.description = desc.slice(0, 1200);
        books.push(book);
      }
      const total = typeof data.meta?.count === 'number' && Number.isFinite(data.meta.count) ? data.meta.count : undefined;
      const hasMore = total !== undefined ? page * limit < total && books.length > 0 : items.length >= limit;
      const out: Record<string, unknown> = { books, page, hasMore };
      if (total !== undefined) out.total = total;
      return out;
    },
  };
}
