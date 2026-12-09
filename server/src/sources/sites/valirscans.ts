/**
 * ValirScans.
 *
 * A Next.js app with no WordPress theme underneath, so no themed engine fits. It
 * does publish a read-only catalogue API that its terms open to "every direct
 * caller" (llms.txt, robots.txt), which covers everything but the pages
 * themselves:
 *
 *   GET /api/ai/series?type=comic&sort=&page=&limit=  → { data, pagination }
 *   GET /api/ai/search?q=&type=comic&limit=           → { results, total }
 *   GET /api/ai/series/{slug}?chapters=none           → the series
 *   GET /api/ai/series/{slug}/chapters?page=&limit=   → { chapters, pagination }
 *
 * The API is limited to 60 requests a minute, hence the one-second floor in the
 * registry. Pages come from the chapter's own HTML, which the terms open to
 * readers: the image list sits in the React Server Components payload the page
 * streams into `self.__next_f`, one object per page with its number, its kind
 * and whether it is encrypted.
 *
 * The site also hosts novels under the same API. Every request asks for comics
 * only, since a novel has no pages for this reader to show.
 */
import type {
  FilterSpec,
  MangaPage,
  MangaStatus,
  Source,
  SourceDeps,
  SourceDefinition,
  SourceManga,
  SourcePage,
} from '../types.js';
import { NoResultsError } from '../types.js';
import { parseStatus } from '../util.js';

const SITE = 'https://valirscans.org';
const API = `${SITE}/api/ai`;
const ID = '1000000000000000478';
/** The catalogue's own ceiling for one page of series. */
const PAGE_SIZE = 50;
/** The chapter list's ceiling for one page. */
const CHAPTER_PAGE_SIZE = 100;

interface Series {
  slug: string;
  title: string;
  status?: string | null;
  description?: string | null;
  cover_image?: string | null;
  author?: string | null;
  artist?: string | null;
  genres?: string[] | null;
  url?: string | null;
}

interface Pagination {
  page: number;
  total_pages: number;
  has_more: boolean;
}

interface Chapter {
  number: number;
  title?: string | null;
  is_free: boolean;
  published_at?: string | null;
  url: string;
}

interface ReaderPage {
  pageNumber: number;
  kind?: string;
  isRedacted?: boolean;
  isEncrypted?: boolean;
  imageUrl?: string | null;
}

const toManga = (series: Series): SourceManga => ({
  url: `/series/comic/${series.slug}`,
  title: series.title,
  thumbnailUrl: series.cover_image ?? null,
});

const slugOf = (url: string) => url.replace(/^\/series\/comic\//, '').replace(/\/.*$/, '');

/** `DISCONTINUED` and `UPCOMING` are the two this site has that the shared words miss. */
function statusOf(text: string | null | undefined): MangaStatus {
  if (text === 'DISCONTINUED') return 'CANCELLED';
  return parseStatus(text);
}

/**
 * The text of every `self.__next_f.push([1, "..."])` call on the page, unescaped
 * and joined in order — the RSC payload as the browser would assemble it.
 *
 * Each pushed string is a JSON string literal, so `JSON.parse` undoes the
 * escaping exactly; a chunk that fails to parse is skipped rather than allowed
 * to sink the rest of the page.
 */
function flightPayload(html: string): string {
  const chunks: string[] = [];
  for (const match of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
    try {
      chunks.push(JSON.parse(match[1]) as string);
    } catch {
      // A chunk the parser cannot read holds nothing we could use either.
    }
  }
  return chunks.join('');
}

/**
 * The first `"pages":[...]` array in the payload whose entries carry an
 * `imageUrl`, cut out by bracket matching and parsed as JSON.
 */
function readerPages(payload: string): ReaderPage[] {
  let from = 0;
  for (;;) {
    const start = payload.indexOf('"pages":[', from);
    if (start < 0) return [];
    const open = start + '"pages":'.length;
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let i = open; i < payload.length; i++) {
      const ch = payload[i];
      if (inString) {
        if (ch === '\\') i++;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end < 0) return [];
    try {
      const pages = JSON.parse(payload.slice(open, end)) as ReaderPage[];
      if (Array.isArray(pages) && pages.some((page) => typeof page?.imageUrl === 'string')) {
        return pages;
      }
    } catch {
      // Not the array we want; keep looking past it.
    }
    from = end;
  }
}

function build(deps: SourceDeps): Source {
  const http = deps.http;

  const SORTS = ['popular', 'latest', 'rating', 'newest', 'alphabetical'];
  const STATUSES = ['', 'ONGOING', 'COMPLETED', 'HIATUS', 'DROPPED'];
  const filters: FilterSpec[] = [
    { kind: 'select', name: 'Sort', values: ['Popular', 'Latest', 'Rating', 'Newest', 'A-Z'], default: 0 },
    { kind: 'select', name: 'Status', values: ['All', 'Ongoing', 'Completed', 'Hiatus', 'Dropped'], default: 0 },
  ];

  async function browse(page: number, params: URLSearchParams): Promise<MangaPage<SourceManga>> {
    params.set('type', 'comic');
    params.set('page', String(Math.max(1, page)));
    params.set('limit', String(PAGE_SIZE));
    const body = await http.json<{ data: Series[] | null; pagination?: Pagination }>(
      `${API}/series?${params.toString()}`,
    );
    const data = body.data ?? [];
    return {
      items: data.map(toManga),
      hasNextPage: body.pagination?.has_more ?? false,
    };
  }

  return {
    id: ID,
    name: 'ValirScans',
    lang: 'en',
    baseUrl: SITE,
    supportsLatest: true,
    contentWarning: 'MIXED',

    getPopular: (page) => browse(page, new URLSearchParams({ sort: 'popular' })),
    getLatest: (page) => browse(page, new URLSearchParams({ sort: 'latest' })),

    async search(query, page, changes = []) {
      const text = query.trim();
      if (text) {
        // Search answers in one go, with no pages: a second page is always empty.
        if (page > 1) return { items: [], hasNextPage: false };
        const body = await http.json<{ results: Series[] | null }>(
          `${API}/search?${new URLSearchParams({ q: text, type: 'comic', limit: String(PAGE_SIZE) })}`,
        );
        return { items: (body.results ?? []).map(toManga), hasNextPage: false };
      }
      const params = new URLSearchParams({ sort: 'popular' });
      for (const change of changes) {
        const spec = filters[change.position];
        if (!spec || spec.kind !== 'select' || change.selectState === undefined) continue;
        if (spec.name === 'Sort') params.set('sort', SORTS[change.selectState] ?? 'popular');
        if (spec.name === 'Status' && STATUSES[change.selectState]) {
          params.set('status', STATUSES[change.selectState]);
        }
      }
      return browse(page, params);
    },

    getFilters: () => filters,

    async getMangaDetails(manga) {
      const slug = slugOf(manga.url);
      const series = await http.json<Series>(`${API}/series/${slug}?chapters=none`);
      return {
        url: `/series/comic/${series.slug}`,
        title: series.title,
        thumbnailUrl: series.cover_image ?? null,
        author: series.author ?? null,
        artist: series.artist ?? null,
        description: series.description ?? null,
        genre: series.genres ?? [],
        status: statusOf(series.status),
        realUrl: series.url ?? `${SITE}/series/comic/${series.slug}`,
        initialized: true,
      };
    },

    async getChapterList(manga) {
      const slug = slugOf(manga.url);
      const chapters: Chapter[] = [];
      for (let page = 1; ; page++) {
        const body = await http.json<{ chapters: Chapter[] | null; pagination?: Pagination }>(
          `${API}/series/${slug}/chapters?page=${page}&limit=${CHAPTER_PAGE_SIZE}&order=desc`,
        );
        chapters.push(...(body.chapters ?? []));
        if (!body.pagination?.has_more) break;
      }
      // Paid and early-access chapters are listed, but no reader of ours can open
      // them. Leaving them out keeps the update sweep from announcing a chapter
      // that only shows a lock; each one appears once it turns free.
      const readable = chapters.filter((chapter) => chapter.is_free);
      if (readable.length === 0) throw new NoResultsError();
      return readable.map((chapter) => ({
        url: `/series/comic/${slug}/chapter/${chapter.number}`,
        name:
          chapter.title && chapter.title !== `Chapter ${chapter.number}`
            ? `Chapter ${chapter.number} - ${chapter.title}`
            : `Chapter ${chapter.number}`,
        chapterNumber: chapter.number,
        dateUpload: chapter.published_at ? (Date.parse(chapter.published_at) || 0) : 0,
        realUrl: chapter.url,
      }));
    },

    async getPageList(chapter): Promise<SourcePage[]> {
      const html = await http.text(`${SITE}${chapter.url}`);
      const pages = readerPages(flightPayload(html))
        .filter((page) => (page.kind ?? 'CONTENT') === 'CONTENT' && !page.isRedacted)
        .sort((a, b) => a.pageNumber - b.pageNumber);
      if (pages.some((page) => page.isEncrypted)) {
        throw new NoResultsError('ValirScans serves this chapter encrypted, which this reader cannot show');
      }
      const urls = pages.flatMap((page) => (page.imageUrl ? [page.imageUrl] : []));
      if (urls.length === 0) throw new NoResultsError('No pages found');
      return urls.map((url, index) => ({ index, url }));
    },

    imageHeaders: () => ({ Referer: `${SITE}/` }),
  };
}

export const definition: SourceDefinition = {
  pkgName: 'valirscans',
  name: 'ValirScans',
  lang: 'en',
  id: ID,
  contentWarning: 'MIXED',
  versionName: '1.0.0',
  build,
};
