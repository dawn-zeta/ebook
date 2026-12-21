interface OpenStaxAuthor {
  value?: { name?: string };
}

interface OpenStaxBook {
  title?: string;
  description?: string;
  cover_url?: string;
  publish_date?: string;
  authors?: OpenStaxAuthor[];
  license_name?: string;
  license_version?: string;
  pdf_url?: string;
  webview_rex_link?: string;
  meta?: { slug?: string; html_url?: string };
}

interface OpenStaxResponse {
  meta?: { total_count?: number };
  items?: OpenStaxBook[];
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

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

export default function createSource(ctx: {
  sourceId: string;
  log: { info(m: string): void; warn(m: string): void; error(m: string): void };
  http: { get(url: string, opts?: { headers?: Record<string, string> }): Promise<{ body: string; status: number; url: string }> };
}) {
  const FIELDS = [
    'title',
    'authors',
    'description',
    'cover_url',
    'publish_date',
    'license_name',
    'license_version',
    'pdf_url',
    'webview_rex_link',
  ].join(',');

  return {
    async search(query: { keyword: string; page: number }) {
      const page = Math.max(1, Math.floor(query.page || 1));
      const keyword = String(query.keyword || '').trim();
      const limit = 20;
      const offset = (page - 1) * limit;
      const url = `https://openstax.org/apps/cms/api/v2/pages/?type=books.Book&fields=${FIELDS}&limit=${limit}&offset=${offset}&search=${encodeURIComponent(keyword)}`;
      ctx.log.info(`检索 OpenStax：${keyword}（第 ${page} 页）`);
      const res = await ctx.http.get(url, { headers: { Accept: 'application/json' } });
      let data: OpenStaxResponse;
      try {
        data = JSON.parse(res.body) as OpenStaxResponse;
      } catch {
        throw new Error('OpenStax 返回内容不是有效 JSON（接口可能暂时不可用）');
      }
      const items = Array.isArray(data.items) ? data.items : [];
      const books: Record<string, unknown>[] = [];
      for (const b of items) {
        if (!b) continue;
        const slug = String(b.meta?.slug || '').trim();
        const title = String(b.title || '').trim();
        if (!slug || !title) continue;
        const authors = (b.authors || []).map((a) => String(a?.value?.name || '').trim()).filter(Boolean);
        const detailUrl = isHttpUrl(b.meta?.html_url) ? b.meta!.html_url! : `https://openstax.org/details/books/${slug}`;
        const readerUrl = isHttpUrl(b.webview_rex_link) ? b.webview_rex_link : detailUrl;
        const downloads: Array<Record<string, string>> = [];
        if (isHttpUrl(b.pdf_url)) downloads.push({ format: 'pdf', label: 'PDF', url: b.pdf_url });
        const licenseName = [b.license_name, b.license_version].filter(Boolean).join(' ');
        const book: Record<string, unknown> = {
          id: `${ctx.sourceId}:${slug}`,
          sourceId: ctx.sourceId,
          title,
          authors,
          license: 'open-access',
          licenseNote: licenseName ? `OpenStax 开放获取教材（${licenseName}）` : 'OpenStax 开放获取教材（具体许可以官网为准）',
          downloads,
          links: [{ label: 'OpenStax 书目页', url: detailUrl }],
          onlineReadUrl: readerUrl,
          extra: { slug },
        };
        if (isHttpUrl(b.cover_url)) book.cover = b.cover_url;
        if (typeof b.publish_date === 'string' && b.publish_date) book.year = b.publish_date.slice(0, 4);
        const desc = plainText(String(b.description || ''));
        if (desc) book.description = desc.slice(0, 600);
        books.push(book);
      }
      const total = typeof data.meta?.total_count === 'number' && Number.isFinite(data.meta.total_count) ? data.meta.total_count : undefined;
      const hasMore = total !== undefined ? offset + items.length < total && books.length > 0 : items.length >= limit;
      const out: Record<string, unknown> = { books, page, hasMore };
      if (total !== undefined) out.total = total;
      return out;
    },
  };
}
