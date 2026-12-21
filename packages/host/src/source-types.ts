import type { BookSource, SearchPage, SessionCheck, SourceManifest } from '../../sdk/src/index.ts';

export interface ResolvedDownloadLike {
  url: string;
  filename?: string;
  headers?: Record<string, string>;
}

export interface SourceRuntime {
  manifest: SourceManifest;
  kind: 'plugin' | 'rule' | 'portal';
  search(query: { keyword: string; page: number }): Promise<SearchPage>;
  resolveDownload?(bookId: string, format: string): Promise<ResolvedDownloadLike>;
  verifySession?(): Promise<SessionCheck>;
  dispose?(): void | Promise<void>;
}

export type AnyBookSource = BookSource;
