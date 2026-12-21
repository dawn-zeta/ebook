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

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cleanText(value: unknown): string {
  if (value === null || value === undefined) return '';
  const s = String(value).trim();
  if (!s || s === 'null' || s === 'undefined') return '';
  return s;
}

function splitList(value: unknown): string[] {
  const s = cleanText(value);
  if (!s) return [];
  return s
    .split(/[;；]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function unsupportedError(message: string): Error {
  const err = new Error(message) as Error & { code?: string };
  err.code = 'UNSUPPORTED';
  return err;
}

interface FounderssTarget {
  origin: string;
  pageUrl: string;
  columnId?: string;
  doi?: string;
}

function parseFounderssTarget(rawUrl: string): FounderssTarget | null {
  const m = /^(https?):\/\/([^/?#]+)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/i.exec(rawUrl.trim());
  if (!m) return null;
  const host = m[2];
  const hostname = host.split(':')[0].toLowerCase();
  if (hostname !== 'publish.founderss.cn' && !hostname.endsWith('.publish.founderss.cn')) return null;
  if (!/^\/thesisDetails$/i.test(m[3] || '')) return null;
  const query = m[4] || '';
  const hashRaw = m[5] || '';
  const qm = /(?:^|&)columnId=(\d+)/i.exec(query);
  const columnId = qm ? qm[1] : '';
  let doi = '';
  if (!columnId && hashRaw) {
    let decoded = hashRaw;
    try {
      decoded = decodeURIComponent(hashRaw);
    } catch {
      decoded = hashRaw;
    }
    const first = decoded.replace(/^#/, '').split('&')[0].split('?')[0].trim();
    if (/^10\.\d{4,9}\//.test(first)) doi = first;
  }
  if (!columnId && !doi) return null;
  return {
    origin: `${m[1].toLowerCase()}://${host}`,
    pageUrl: rawUrl.trim(),
    columnId: columnId || undefined,
    doi: doi || undefined,
  };
}

function quoteAuthors(quote: string): string[] {
  const m = /^(?:\[\d+\])?\s*([^.]+)\./.exec(quote);
  if (!m) return [];
  return m[1]
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function quoteJournal(quote: string): string {
  const m = /\[J\]\.\s*([^,，]+)[,，]\s*\d{4}/.exec(quote);
  return m ? m[1].trim() : '';
}

function quoteIssue(quote: string): string {
  const m = /[,，]\s*\d{4}\s*[,，]\s*\d+\s*\(\s*(\d+)\s*\)/.exec(quote);
  return m ? m[1].replace(/^0+(?=\d)/, '') : '';
}

export default function createSource(ctx: {
  sourceId: string;
  log: { info(m: string): void; warn(m: string): void; error(m: string): void };
  http: {
    get(
      url: string,
      opts?: { headers?: Record<string, string>; timeoutMs?: number; cache?: boolean },
    ): Promise<{ body: string; status: number; url: string }>;
  };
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

    async readOnline(input: { url: string; refresh?: boolean }) {
      const target = parseFounderssTarget(String(input?.url || ''));
      if (!target) {
        throw unsupportedError('该链接不是可识别的前沿出版平台文章页，转用通用网页阅读');
      }
      const headers = { Accept: 'application/json' };
      const api = `${target.origin}/rc-pub/front/front-article`;
      const articleUrl = target.columnId
        ? `${api}/${encodeURIComponent(target.columnId)}`
        : `${api}/getArticleByDoi?doi=${encodeURIComponent(target.doi || '')}`;
      ctx.log.info(`读取前沿出版平台文章：${target.columnId || target.doi}`);
      const res = await ctx.http.get(articleUrl, { headers, timeoutMs: 20000 });
      let payload: { status?: unknown; data?: unknown };
      try {
        payload = JSON.parse(res.body) as { status?: unknown; data?: unknown };
      } catch {
        throw unsupportedError('前沿出版平台接口返回内容不是有效 JSON，转用通用网页阅读');
      }
      if (!payload || Number(payload.status) !== 0 || !payload.data || typeof payload.data !== 'object') {
        throw unsupportedError('前沿出版平台未返回该文章的数据，转用通用网页阅读');
      }
      const data = payload.data as Record<string, unknown>;
      const id = cleanText(data.id) || target.columnId || '';
      if (!id) throw unsupportedError('前沿出版平台文章缺少 ID，转用通用网页阅读');

      const parseJson = (text: string): Record<string, unknown> | null => {
        try {
          const parsed = JSON.parse(text) as unknown;
          return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
        } catch {
          return null;
        }
      };
      const [pubRaw, attachRaw] = await Promise.all([
        ctx.http
          .get(`${api}/getPublicizeInfo?docId=${encodeURIComponent(id)}&info=publish`, { headers, timeoutMs: 15000 })
          .then((r) => parseJson(r.body))
          .catch(() => null),
        ctx.http
          .get(`${api}/getAttachTypesById?id=${encodeURIComponent(id)}&num=8`, { headers, timeoutMs: 15000 })
          .then((r) => parseJson(r.body))
          .catch(() => null),
      ]);
      const pubData =
        pubRaw && Number(pubRaw.status) === 0 && pubRaw.data && typeof pubRaw.data === 'object'
          ? (pubRaw.data as Record<string, unknown>)
          : {};
      const quote = cleanText(pubData.quote);
      const attachList =
        attachRaw && Number(attachRaw.status) === 0 && Array.isArray(attachRaw.data)
          ? (attachRaw.data as Array<Record<string, unknown>>)
          : [];

      const zhTitle = cleanText(data.paralinguisticTitle);
      const resName = cleanText(data.resName);
      const enTitle = cleanText(data.enResName) || (/^[\x20-\x7e]+$/.test(resName) ? resName : '');
      const title = zhTitle || resName || enTitle || '前沿出版平台文章';
      const subtitle = enTitle && enTitle !== title ? enTitle : resName && resName !== title ? resName : '';

      let authors = splitList(data.authors);
      if (!authors.length) authors = splitList(data.enAuthors);
      if (!authors.length && quote) authors = quoteAuthors(quote);

      const journal =
        (quote ? quoteJournal(quote) : '') ||
        cleanText(data.publicationName) ||
        cleanText(data.sourcePublicationName) ||
        cleanText(data.enSourcePublicationName) ||
        cleanText(data.enPublicationName);
      const year = cleanText(data.year);
      const volume = cleanText(data.volume);
      const issue = cleanText(data.issue) || (quote ? quoteIssue(quote) : '');
      const firstPage = cleanText(data.firstPageNum);
      const lastPage = cleanText(data.lastPageNum);
      const pages = firstPage ? (lastPage && lastPage !== firstPage ? `${firstPage}-${lastPage}` : firstPage) : '';
      let volIssue = volume;
      if (issue) volIssue = volIssue ? `${volIssue}(${issue})` : `(${issue})`;
      const detailLine = [year, volIssue, pages].filter(Boolean).join('，');
      const journalLine = journal && detailLine ? `${journal}，${detailLine}` : journal || detailLine;

      const doi = cleanText(data.doi) || cleanText(pubData.doi) || target.doi || '';
      const summary = cleanText(data.summary);
      const enSummary = cleanText(data.enSummary);
      const keywords = splitList(data.keyword);
      const enKeywords = splitList(data.enKeyword);
      const companies = splitList(data.authorCompany);
      if (!companies.length) companies.push(...splitList(data.enAuthorCompany));
      const fund =
        cleanText(data.fund) ||
        cleanText(data.fundFullName) ||
        cleanText(pubData.fund) ||
        cleanText(data.enFund);

      let pdfCode = '';
      if (attachList.length) {
        const candidates = attachList.filter((x) => x && /pdf/i.test(`${cleanText(x.code)} ${cleanText(x.name)}`));
        const chosen = candidates.find((x) => cleanText(x.code) === 'lowqualitypdf') || candidates[0];
        if (chosen) pdfCode = cleanText(chosen.code);
      }
      const downloads: Array<Record<string, string>> = [];
      if (pdfCode) {
        const siteId = cleanText(data.siteId);
        const dlUrl = `${target.origin}/rc-pub/front/front-article/download?id=${encodeURIComponent(id)}${
          siteId ? `&siteId=${encodeURIComponent(siteId)}` : ''
        }&attachType=${encodeURIComponent(pdfCode)}&language=zh`;
        downloads.push({ format: 'pdf', label: 'PDF', url: dlUrl });
      }

      const blocks: string[] = [];
      blocks.push(`<h1>${escapeHtml(title)}</h1>`);
      if (subtitle) blocks.push(`<p><em>${escapeHtml(subtitle)}</em></p>`);
      if (authors.length) blocks.push(`<p><strong>作者：</strong>${escapeHtml(authors.join('、'))}</p>`);
      if (journalLine) blocks.push(`<p><strong>刊名与卷期：</strong>${escapeHtml(journalLine)}</p>`);
      if (doi) blocks.push(`<p><strong>DOI：</strong>${escapeHtml(doi)}</p>`);
      if (companies.length) blocks.push(`<p><strong>作者单位：</strong>${escapeHtml(companies.join('；'))}</p>`);
      if (fund) blocks.push(`<p><strong>基金：</strong>${escapeHtml(fund)}</p>`);
      if (summary || enSummary) {
        blocks.push('<h2>摘要</h2>');
        blocks.push(`<p>${escapeHtml(summary || enSummary)}</p>`);
      }
      if (summary && enSummary && enSummary !== summary) {
        blocks.push('<h2>Abstract</h2>');
        blocks.push(`<p>${escapeHtml(enSummary)}</p>`);
      }
      if (keywords.length) {
        blocks.push('<h2>关键词</h2>');
        blocks.push(`<p>${escapeHtml(keywords.join('；'))}</p>`);
      }
      if (enKeywords.length && enKeywords.join(';') !== keywords.join(';')) {
        blocks.push('<h2>Keywords</h2>');
        blocks.push(`<p>${escapeHtml(enKeywords.join('; '))}</p>`);
      }
      if (quote) {
        blocks.push('<h2>引用格式</h2>');
        blocks.push(`<p>${escapeHtml(quote)}</p>`);
      }
      blocks.push('<h2>下载</h2>');
      blocks.push(
        pdfCode
          ? '<p>官网提供 PDF 附件，可点击顶部「下载 PDF」按钮保存到本地。</p>'
          : '<p>官网该文章未提供 PDF 附件，仅提供摘要与出版信息，因此无法下载全文。</p>',
      );

      return {
        url: target.pageUrl,
        title,
        authors: authors.join(' / '),
        html: `<article>${blocks.join('\n')}</article>`,
        downloads,
      };
    },
  };
}
