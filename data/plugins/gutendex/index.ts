interface GutendexAuthor {
  name?: string;
}

interface GutendexBook {
  id: number;
  title?: string;
  authors?: GutendexAuthor[];
  formats?: Record<string, string>;
  summaries?: string[];
  languages?: string[];
}

interface DownloadOption {
  format: string;
  label?: string;
  url: string;
}

function createSource(ctx: {
  sourceId: string;
  log: { info(m: string): void; warn(m: string): void; error(m: string): void };
  http: { get(url: string, opts?: { headers?: Record<string, string> }): Promise<{ body: string; status: number; url: string }> };
}) {
  return {
    async search(query: { keyword: string; page: number }) {
      const page = Math.max(1, Math.floor(query.page || 1));
      const keyword = String(query.keyword || '').trim();
      const url = `https://gutendex.com/books/?search=${encodeURIComponent(keyword)}&page=${page}`;
      ctx.log.info(`检索 Gutendex：${keyword}（第 ${page} 页）`);
      const res = await ctx.http.get(url, { headers: { Accept: 'application/json' } });
      let data: { count?: number; next?: string | null; results?: GutendexBook[] };
      try {
        data = JSON.parse(res.body) as typeof data;
      } catch {
        throw new Error('Gutendex 返回内容不是有效 JSON（接口可能暂时不可用）');
      }
      const rawList = Array.isArray(data.results) ? data.results : [];
      const books = [];
      for (const b of rawList) {
        if (!b || typeof b.id !== 'number') continue;
        const formats = b.formats || {};
        const downloads: DownloadOption[] = [];
        const add = (format: string, label: string, mime: string) => {
          const u = formats[mime];
          if (typeof u === 'string' && /^https?:\/\//i.test(u)) downloads.push({ format, label, url: u });
        };
        add('epub', 'EPUB', 'application/epub+zip');
        const txt = formats['text/plain; charset=utf-8'] || formats['text/plain'];
        if (typeof txt === 'string' && /^https?:\/\//i.test(txt)) downloads.push({ format: 'txt', label: '纯文本', url: txt });
        add('mobi', 'Kindle', 'application/x-mobipocket-ebook');
        const cover = formats['image/jpeg'];
        const html =
          formats['text/html'] ||
          formats['text/html; charset=utf-8'] ||
          `https://www.gutenberg.org/ebooks/${b.id}.html.images`;
        const authors = (b.authors || []).map((a) => String(a?.name || '').trim()).filter(Boolean);
        const book: Record<string, unknown> = {
          id: `${ctx.sourceId}:${b.id}`,
          sourceId: ctx.sourceId,
          title: String(b.title || `Gutenberg #${b.id}`).trim(),
          authors,
          license: 'public-domain',
          licenseNote: 'Project Gutenberg 公版电子书（版权状态因地区而异，请自行确认）',
          downloads,
          links: [{ label: 'Gutenberg 书目页', url: `https://www.gutenberg.org/ebooks/${b.id}` }],
          onlineReadUrl: html,
          extra: { gutenbergId: b.id },
        };
        if (typeof cover === 'string' && /^https?:\/\//i.test(cover)) book.cover = cover;
        if (Array.isArray(b.languages) && b.languages.length > 0) book.language = b.languages.join(', ');
        if (Array.isArray(b.summaries) && b.summaries[0]) {
          book.description = String(b.summaries[0]).slice(0, 1200);
        }
        books.push(book);
      }
      const total = typeof data.count === 'number' && Number.isFinite(data.count) ? data.count : undefined;
      const hasMore = Boolean(data.next) && books.length > 0;
      const out: Record<string, unknown> = { books, page, hasMore };
      if (total !== undefined) out.total = total;
      return out;
    },
  };
}

export default createSource;
