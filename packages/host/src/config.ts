import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(here, '../../..');

export const DATA_DIR = process.env.EBOOK_DATA_DIR
  ? path.resolve(process.env.EBOOK_DATA_DIR)
  : path.join(ROOT_DIR, 'data');
export const DOWNLOAD_DIR = process.env.EBOOK_DOWNLOAD_DIR
  ? path.resolve(process.env.EBOOK_DOWNLOAD_DIR)
  : path.join(ROOT_DIR, 'downloads');
export const PLUGIN_DIR = path.join(DATA_DIR, 'plugins');
export const RULE_DIR = path.join(DATA_DIR, 'rules');
export const PORTAL_DIR = path.join(DATA_DIR, 'portals');
export const SESSION_DIR = path.join(DATA_DIR, 'sessions');
export const PROFILE_DIR = path.join(DATA_DIR, 'profiles');
export const BACKUP_DIR = path.join(DATA_DIR, 'backups');
export const DB_PATH = path.join(DATA_DIR, 'ebook.sqlite');
export const STATE_PATH = path.join(DATA_DIR, 'sources-state.json');
export const POLICY_PATH = path.join(DATA_DIR, 'policy.json');
export const WEB_DIST = process.env.EBOOK_WEB_DIST
  ? path.resolve(process.env.EBOOK_WEB_DIST)
  : path.join(ROOT_DIR, 'packages/web/dist');

export const PORT = Number(process.env.EBOOK_PORT || 8787);
export const HOST = process.env.EBOOK_HOST || '127.0.0.1';
export const ALLOW_PRIVATE = process.env.EBOOK_ALLOW_PRIVATE === '1';
export const SOURCE_TIMEOUT_MS = Number(process.env.EBOOK_SOURCE_TIMEOUT_MS || 8000);
export const PORTAL_TIMEOUT_MS = Number(process.env.EBOOK_PORTAL_TIMEOUT_MS || 30000);
