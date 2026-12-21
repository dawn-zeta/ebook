import type {
  BookSource,
  SearchPage,
  SessionCheck,
  SourceManifest,
  SourceReadInput,
  SourceReadResult,
} from '../../sdk/src/index.ts';

export interface ResolvedDownloadLike {
  url: string;
  filename?: string;
  headers?: Record<string, string>;
}

export interface SourceRuntime {
  manifest: SourceManifest;
  kind: 'plugin' | 'rule' | 'portal';
  search(query: { keyword: string; page: number }): Promise<SearchPage>;
  readOnline?(input: SourceReadInput): Promise<SourceReadResult>;
  supportsReadOnline?(): Promise<boolean>;
  resolveDownload?(bookId: string, format: string): Promise<ResolvedDownloadLike>;
  supportsResolveDownload?(): Promise<boolean>;
  verifySession?(): Promise<SessionCheck>;
  dispose?(): void | Promise<void>;
}

export type AnyBookSource = BookSource;
