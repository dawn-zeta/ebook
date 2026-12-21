interface WikisourceHit {
  title?: string;
  pageid?: number;
  snippet?: string;
  wordcount?: number;
}

interface WikisourceResponse {
  query?: {
    searchinfo?: { totalhits?: number };
    search?: WikisourceHit[];
  };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function plainText(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function epubUrl(title: string): string {
  return `https://ws-export.wmcloud.org/?lang=zh&format=epub&page=${encodeURIComponent(title)}`;
}

function pageUrl(title: string): string {
  const path = title
    .replace(/ /g, '_')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `https://zh.wikisource.org/wiki/${path}`;
}

export default function createSource(ctx: {
  sourceId: string;
  log: { info(m: string): void; warn(m: string): void; error(m: string): void };
  http: { get(url: string, opts?: { headers?: Record<string, string> }): Promise<{ body: string; status: number; url: string }> };
}) {
  return {
    async search(query: { keyword: string; page: number }) {
      const page = Math.max(1, Math.floor(query.page || 1));
      const keyword = String(query.keyword || '').trim();
      const limit = 20;
      const offset = (page - 1) * limit;
      const url = `https://zh.wikisource.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(keyword)}&srnamespace=0&srlimit=${limit}&sroffset=${offset}&format=json&formatversion=2`;
      ctx.log.info(`检索中文维基文库：${keyword}（第 ${page} 页）`);
      const res = await ctx.http.get(url, { headers: { Accept: 'application/json' } });
      let data: WikisourceResponse;
      try {
        data = JSON.parse(res.body) as WikisourceResponse;
      } catch {
        throw new Error('维基文库返回内容不是有效 JSON（接口可能暂时不可用）');
      }
      const hits = data.query && Array.isArray(data.query.search) ? data.query.search : [];
      const books: Record<string, unknown>[] = [];
      for (const h of hits) {
        if (!h) continue;
        const title = String(h.title || '').trim();
        if (!title) continue;
        const link = pageUrl(title);
        const book: Record<string, unknown> = {
          id: `${ctx.sourceId}:${h.pageid ?? title}`,
          sourceId: ctx.sourceId,
          title,
          authors: [],
          license: 'open-access',
          licenseNote: '维基文库公版与自由许可文献（页面内容通常以 CC BY-SA 协议发布，具体以官网为准）',
          downloads: [{ format: 'epub', label: 'EPUB', url: epubUrl(title) }],
          links: [{ label: '维基文库页面', url: link }],
          onlineReadUrl: link,
          extra: { pageId: h.pageid, wordCount: h.wordcount },
        };
        const snippet = plainText(String(h.snippet || '')).slice(0, 300);
        if (snippet) book.description = snippet;
        books.push(book);
      }
      const rawTotal = data.query?.searchinfo?.totalhits;
      const total = typeof rawTotal === 'number' && Number.isFinite(rawTotal) ? rawTotal : undefined;
      const hasMore = total !== undefined ? offset + hits.length < total && books.length > 0 : hits.length >= limit;
      const out: Record<string, unknown> = { books, page, hasMore };
      if (total !== undefined) out.total = total;
      return out;
    },
  };
}
