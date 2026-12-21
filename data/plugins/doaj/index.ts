interface DoajAuthor {
  name?: string;
}

interface DoajLink {
  type?: string;
  url?: string;
  content_type?: string;
}

interface DoajIdentifier {
  type?: string;
  id?: string;
}

interface DoajArticle {
  id?: string;
  bibjson?: {
    title?: string;
    abstract?: string;
    year?: string;
    author?: DoajAuthor[];
    journal?: { title?: string; volume?: string; number?: string };
    link?: DoajLink[];
    identifier?: DoajIdentifier[];
  };
}

interface DoajResponse {
  total?: number;
  page?: number;
  pageSize?: number;
  results?: DoajArticle[];
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

function urlParts(rawUrl: string): { pathname: string; query: string } {
  const noHash = rawUrl.split('#')[0] || '';
  const qIndex = noHash.indexOf('?');
  const beforeQuery = qIndex >= 0 ? noHash.slice(0, qIndex) : noHash;
  const query = qIndex >= 0 ? noHash.slice(qIndex + 1) : '';
  return { pathname: beforeQuery.replace(/^https?:\/\/[^/]*/i, '').toLowerCase(), query: query.toLowerCase() };
}

function isPdfLink(link: DoajLink): boolean {
  if (!isHttpUrl(link.url)) return false;
  if (/pdf/i.test(String(link.content_type || ''))) return true;
  const { pathname, query } = urlParts(link.url);
  if (/\.pdf$/.test(pathname)) return true;
  if (/(^|\/)(pdf|pdfs)(\/|$)/.test(pathname)) return true;
  return /(^|&)(type|format|output|mode|download)=(pdf|printable)(&|$)/.test(query);
}

function isEpubLink(link: DoajLink): boolean {
  if (!isHttpUrl(link.url)) return false;
  if (/epub/i.test(String(link.content_type || ''))) return true;
  const { pathname, query } = urlParts(link.url);
  if (/\.epub$/.test(pathname)) return true;
  return /(^|&)(type|format)=(epub)(&|$)/.test(query);
}

function isXmlLink(link: DoajLink): boolean {
  if (!isHttpUrl(link.url)) return false;
  if (/xml/i.test(String(link.content_type || ''))) return true;
  const { pathname, query } = urlParts(link.url);
  if (/(^|\/)(xml|jats)(\/|$)/.test(pathname)) return true;
  return /(^|&)(type|format)=(xml|jats)(&|$)/.test(query);
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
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
      const url = `https://doaj.org/api/search/articles/${encodeURIComponent(keyword)}?page=${page}&pageSize=${limit}`;
      ctx.log.info(`检索 DOAJ：${keyword}（第 ${page} 页）`);
      const res = await ctx.http.get(url, { headers: { Accept: 'application/json' } });
      let data: DoajResponse;
      try {
        data = JSON.parse(res.body) as DoajResponse;
      } catch {
        throw new Error('DOAJ 返回内容不是有效 JSON（接口可能暂时不可用）');
      }
      const results = Array.isArray(data.results) ? data.results : [];
      const books: Record<string, unknown>[] = [];
      for (const item of results) {
        if (!item || !item.bibjson) continue;
        const bib = item.bibjson;
        const title = collapse(String(bib.title || ''));
        if (!title) continue;
        const identifiers = Array.isArray(bib.identifier) ? bib.identifier : [];
        const doiEntry = identifiers.find((x) => x && String(x.type || '').toLowerCase() === 'doi' && typeof x.id === 'string');
        const doi = doiEntry ? String(doiEntry.id || '').trim() : '';
        const id = doi || String(item.id || '').trim();
        if (!id) continue;
        const authors = (Array.isArray(bib.author) ? bib.author : [])
          .map((a) => collapse(String(a?.name || '')))
          .filter(Boolean);
        const rawLinks = Array.isArray(bib.link) ? bib.link.filter((l) => l && isHttpUrl(l.url)) : [];
        const downloads: Array<Record<string, string>> = [];
        const seenDownload = new Set<string>();
        for (const l of rawLinks) {
          if (!l.url || seenDownload.has(l.url)) continue;
          if (isPdfLink(l)) {
            seenDownload.add(l.url);
            downloads.push({ format: 'pdf', label: 'PDF', url: l.url });
          } else if (isEpubLink(l)) {
            seenDownload.add(l.url);
            downloads.push({ format: 'epub', label: 'EPUB', url: l.url });
          }
        }
        const links: Array<{ label: string; url: string }> = [];
        const doiUrl = doi ? `https://doi.org/${doi}` : '';
        const recordUrl = `https://doaj.org/article/${String(item.id || id)}`;
        const fulltext = rawLinks.find((l) => String(l.type || '').toLowerCase() === 'fulltext') || rawLinks[0];
        const readableLinks = rawLinks.filter((l) => !isPdfLink(l) && !isEpubLink(l) && !isXmlLink(l));
        const readPage =
          readableLinks.find((l) => String(l.type || '').toLowerCase() === 'fulltext') ||
          readableLinks.find((l) => !doiUrl || l.url !== doiUrl);
        if (fulltext && fulltext.url && fulltext.url !== doiUrl && !isXmlLink(fulltext)) {
          links.push({ label: '全文页面', url: fulltext.url });
        }
        if (doiUrl) links.push({ label: 'DOI', url: doiUrl });
        links.push({ label: 'DOAJ 记录', url: recordUrl });
        const onlineReadUrl = readPage?.url || doiUrl || recordUrl;
        const journal = bib.journal && typeof bib.journal === 'object' ? bib.journal : {};
        const journalTitle = collapse(String(journal.title || ''));
        const abstract = collapse(String(bib.abstract || ''));
        const year = collapse(String(bib.year || ''));
        const book: Record<string, unknown> = {
          id: `${ctx.sourceId}:${id}`,
          sourceId: ctx.sourceId,
          title,
          authors,
          license: 'open-access',
          licenseNote: 'DOAJ 开放获取期刊论文（多为 CC 协议，具体以论文页面为准）',
          downloads,
          links,
          onlineReadUrl,
          extra: { doi, journal: journalTitle, volume: journal.volume || '', issue: journal.number || '' },
        };
        if (year && /^\d{4}/.test(year)) book.year = year.slice(0, 4);
        const desc = [journalTitle ? `【${journalTitle}】` : '', abstract].join(' ').trim();
        if (desc) book.description = desc.slice(0, 1200);
        books.push(book);
      }
      const total = typeof data.total === 'number' && Number.isFinite(data.total) ? data.total : undefined;
      const hasMore = total !== undefined ? page * limit < total && books.length > 0 : results.length >= limit;
      const out: Record<string, unknown> = { books, page, hasMore };
      if (total !== undefined) out.total = total;
      return out;
    },
  };
}
