function decodeXml(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function cleanText(text: string): string {
  return decodeXml(text.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function tagValue(block: string, name: string): string {
  const m = new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`).exec(block);
  return m ? m[1] : '';
}

function attrValue(tag: string, name: string): string {
  const m = new RegExp(`${name}="([^"]*)"`).exec(tag);
  return m ? m[1] : '';
}

function buildQuery(keyword: string): string {
  const terms = keyword
    .split(/\s+/)
    .map((t) => t.replace(/["'()[\]:]/g, '').trim())
    .filter(Boolean);
  if (terms.length === 0) return `all:${encodeURIComponent(keyword)}`;
  return terms.map((t) => `all:${encodeURIComponent(t)}`).join('+AND+');
}

export default function createSource(ctx: {
  sourceId: string;
  log: { info(m: string): void; warn(m: string): void; error(m: string): void };
  http: {
    get(
      url: string,
      opts?: { headers?: Record<string, string>; timeoutMs?: number },
    ): Promise<{ body: string; status: number; url: string }>;
  };
}) {
  return {
    async search(query: { keyword: string; page: number }) {
      const page = Math.max(1, Math.floor(query.page || 1));
      const keyword = String(query.keyword || '').trim();
      const limit = 20;
      const start = (page - 1) * limit;
      const url = `https://export.arxiv.org/api/query?search_query=${buildQuery(keyword)}&start=${start}&max_results=${limit}&sortBy=relevance&sortOrder=descending`;
      ctx.log.info(`检索 arXiv：${keyword}（第 ${page} 页）`);
      const res = await ctx.http.get(url, { headers: { Accept: 'application/atom+xml' }, timeoutMs: 18000 });
      const body = res.body || '';
      if (!/<feed[\s>]/i.test(body)) {
        throw new Error('arXiv 返回内容不是有效的 Atom 响应（接口可能暂时不可用）');
      }
      const totalMatch = /<opensearch:totalResults[^>]*>(\d+)<\/opensearch:totalResults>/i.exec(body);
      const total = totalMatch ? Number(totalMatch[1]) : undefined;
      const entryRe = /<entry>([\s\S]*?)<\/entry>/g;
      const books: Record<string, unknown>[] = [];
      let m: RegExpExecArray | null;
      while ((m = entryRe.exec(body)) !== null) {
        const block = m[1];
        const rawId = cleanText(tagValue(block, 'id'));
        const title = cleanText(tagValue(block, 'title'));
        if (!rawId || !title) continue;
        const absIdMatch = /\/abs\/([^/?#]+)/.exec(rawId);
        const absId = absIdMatch ? absIdMatch[1] : rawId.replace(/^https?:\/\/[^/]+\//, '');
        const absUrl = `https://arxiv.org/abs/${absId}`;
        const links = block.match(/<link\b[^>]*\/?>/g) || [];
        let pdfUrl = '';
        for (const linkTag of links) {
          const href = decodeXml(attrValue(linkTag, 'href'));
          const type = attrValue(linkTag, 'type');
          const linkTitle = attrValue(linkTag, 'title');
          if (/pdf/i.test(linkTitle) || /application\/pdf/i.test(type)) {
            pdfUrl = href.replace(/^http:\/\//i, 'https://');
            break;
          }
        }
        if (!pdfUrl) pdfUrl = `https://arxiv.org/pdf/${absId}`;
        const authors: string[] = [];
        const authorRe = /<author>([\s\S]*?)<\/author>/g;
        let am: RegExpExecArray | null;
        while ((am = authorRe.exec(block)) !== null) {
          const name = cleanText(tagValue(am[1], 'name'));
          if (name) authors.push(name);
        }
        const published = cleanText(tagValue(block, 'published'));
        const summary = cleanText(tagValue(block, 'summary'));
        const primaryCat = /<arxiv:primary_category[^>]*term="([^"]+)"/.exec(block);
        const book: Record<string, unknown> = {
          id: `${ctx.sourceId}:${absId}`,
          sourceId: ctx.sourceId,
          title,
          authors,
          license: 'open-access',
          licenseNote: 'arXiv 公开预印本（许可因论文而异，以 arXiv 页面为准）',
          downloads: [{ format: 'pdf', label: 'PDF', url: pdfUrl }],
          links: [{ label: 'arXiv 摘要页', url: absUrl }],
          onlineReadUrl: absUrl,
          extra: { arxivId: absId, primaryCategory: primaryCat ? primaryCat[1] : '' },
        };
        if (published) book.year = published.slice(0, 4);
        if (summary) book.description = summary.slice(0, 1200);
        books.push(book);
      }
      const hasMore = total !== undefined ? start + books.length < total && books.length > 0 : books.length >= limit;
      const out: Record<string, unknown> = { books, page, hasMore };
      if (total !== undefined && Number.isFinite(total)) out.total = total;
      return out;
    },
  };
}
