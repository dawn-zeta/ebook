interface SeCtx {
  sourceId: string;
  log: { info(m: string): void; warn(m: string): void; error(m: string): void };
  http: {
    get(url: string, opts?: { headers?: Record<string, string>; cache?: boolean }): Promise<{ body: string; status: number; url: string }>;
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

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ');
}

export default function createSource(ctx: SeCtx) {
  const FORMAT_SUFFIX: Record<string, string> = {
    epub: '.epub',
    azw3: '.azw3',
    kepub: '.kepub.epub',
    'epub-advanced': '_advanced.epub',
  };

  return {
    async resolveDownload(bookId: string, format: string) {
      const prefix = `${ctx.sourceId}:`;
      const slug = bookId.startsWith(prefix) ? bookId.slice(prefix.length) : bookId;
      if (!/^[a-z0-9_-]+$/i.test(slug)) throw new Error('无效的图书 ID');
      const suffix = FORMAT_SUFFIX[format];
      if (!suffix) throw new Error(`Standard Ebooks 不支持该格式：${format}`);
      const path = `/ebooks/${slug.split('_').join('/')}`;
      const direct = `https://standardebooks.org${path}/downloads/${slug}${suffix}`;
      ctx.log.info(`解析下载地址：${format} ${slug}`);
      const res = await ctx.http.get(direct, { headers: { Accept: 'text/html' }, cache: false });
      const headers = (res as unknown as { headers?: Record<string, string> }).headers || {};
      const ctype = String(headers['content-type'] || '').toLowerCase();
      if (res.url && res.url.includes('download-token') && !ctype.includes('text/html')) {
        return { url: res.url, filename: `${slug}${suffix}` };
      }
      const html = res.body || '';
      const m =
        /http-equiv=["']?refresh["']?[^>]*content=["'][^"']*url=([^"'\s>]+)/i.exec(html) ||
        /url=([^"'\s>]+download-token=[^"'\s>]+)/i.exec(html);
      if (!m) {
        if (ctype.includes('epub') || ctype.includes('octet-stream')) {
          return { url: direct, filename: `${slug}${suffix}` };
        }
        throw new Error('未能从下载页解析下载链接（页面结构可能已变化）');
      }
      let tokenUrl = m[1].replace(/&amp;/g, '&');
      if (tokenUrl.startsWith('/')) tokenUrl = `https://standardebooks.org${tokenUrl}`;
      return { url: tokenUrl, filename: `${slug}${suffix}` };
    },
    async search(query: { keyword: string; page: number }) {
      const page = Math.max(1, Math.floor(query.page || 1));
      const keyword = String(query.keyword || '').trim();
      const url = `https://standardebooks.org/ebooks?page=${page}&query=${encodeURIComponent(keyword)}`;
      ctx.log.info(`检索 Standard Ebooks：${keyword}（第 ${page} 页）`);
      const res = await ctx.http.get(url, { headers: { Accept: 'text/html' } });
      const html = res.body || '';
      const itemRe = /<li[^>]*typeof="schema:Book"[^>]*about="([^"]+)"[^>]*>([\s\S]*?)<\/li>/g;
      const books = [];
      let m: RegExpExecArray | null;
      while (books.length < 30 && (m = itemRe.exec(html)) !== null) {
        const path = m[1];
        const block = m[2];
        if (!path.startsWith('/ebooks/')) continue;
        const titleMatch = /<span property="schema:name">([\s\S]*?)<\/span>/.exec(block);
        const title = titleMatch ? decodeEntities(stripTags(titleMatch[1])).replace(/\s+/g, ' ').trim() : '';
        if (!title) continue;
        const authorMatch = /<p class="author"[\s\S]*?<span property="schema:name">([\s\S]*?)<\/span>/.exec(block);
        const author = authorMatch ? decodeEntities(stripTags(authorMatch[1])).replace(/\s+/g, ' ').trim() : '';
        const imgMatch = /<img[^>]*\bsrc="([^"]+)"/.exec(block);
        let cover = '';
        if (imgMatch && /^\/images\//.test(imgMatch[1])) cover = `https://standardebooks.org${imgMatch[1]}`;
        const slug = path.replace(/^\/ebooks\//, '').replace(/\//g, '_');
        const base = `https://standardebooks.org${path}/downloads/${slug}`;
        const downloads = [
          { format: 'epub', label: 'EPUB', url: `${base}.epub` },
          { format: 'azw3', label: 'AZW3', url: `${base}.azw3` },
          { format: 'kepub', label: 'Kobo EPUB', url: `${base}.kepub.epub` },
          { format: 'epub-advanced', label: 'EPUB（高级排版）', url: `${base}_advanced.epub` },
        ];
        const book: Record<string, unknown> = {
          id: `${ctx.sourceId}:${slug}`,
          sourceId: ctx.sourceId,
          title,
          authors: author ? [author] : [],
          license: 'public-domain',
          licenseNote: 'Standard Ebooks 公版精校电子书（美国公版范围）',
          downloads,
          links: [{ label: 'Standard Ebooks 书目页', url: `https://standardebooks.org${path}` }],
          onlineReadUrl: `https://standardebooks.org${path}/text`,
          extra: { path, slug },
        };
        if (cover) book.cover = cover;
        books.push(book);
      }
      const hasMore = books.length > 0 && /rel="next"/.test(html);
      return { books, page, hasMore };
    },
  };
}
