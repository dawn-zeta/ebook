import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(here, '../../..');

function readAppVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(here, '../package.json'), 'utf8')) as { version?: string };
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const APP_VERSION = readAppVersion();

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const rawRepo = (process.env.EBOOK_UPDATE_REPO || 'dawn-zeta/ebook').trim();
export const UPDATE_REPO = REPO_PATTERN.test(rawRepo) ? rawRepo : 'dawn-zeta/ebook';
const rawUpdateApi = (process.env.EBOOK_UPDATE_API || 'https://api.github.com').trim().replace(/\/+$/, '');
export const UPDATE_API_BASE = /^https?:\/\//i.test(rawUpdateApi) ? rawUpdateApi : 'https://api.github.com';

export const DATA_DIR = process.env.EBOOK_DATA_DIR
  ? path.resolve(process.env.EBOOK_DATA_DIR)
  : path.join(ROOT_DIR, 'data');
export const DOWNLOAD_DIR = process.env.EBOOK_DOWNLOAD_DIR
  ? path.resolve(process.env.EBOOK_DOWNLOAD_DIR)
  : path.join(ROOT_DIR, 'downloads');
export const PLUGIN_DIR = path.join(DATA_DIR, 'plugins');
export const RULE_DIR = path.join(DATA_DIR, 'rules');
export const PORTAL_DIR = path.join(DATA_DIR, 'portals');
export const CUSTOM_DIR = path.join(DATA_DIR, 'custom');
export const SEED_DIR = process.env.EBOOK_SEED_DIR ? path.resolve(process.env.EBOOK_SEED_DIR) : '';
export const SESSION_DIR = path.join(DATA_DIR, 'sessions');
export const PROFILE_DIR = path.join(DATA_DIR, 'profiles');
export const BACKUP_DIR = path.join(DATA_DIR, 'backups');
export const UPDATE_DIR = path.join(DATA_DIR, 'updates');
export const DB_PATH = path.join(DATA_DIR, 'ebook.sqlite');
export const STATE_PATH = path.join(DATA_DIR, 'sources-state.json');
export const POLICY_PATH = path.join(DATA_DIR, 'policy.json');
export const SOURCE_POLICY_PATH = path.join(DATA_DIR, 'source-policies.json');
export const BROWSER_CONFIG_PATH = path.join(DATA_DIR, 'browser.json');
export const WEB_DIST = process.env.EBOOK_WEB_DIST
  ? path.resolve(process.env.EBOOK_WEB_DIST)
  : path.join(ROOT_DIR, 'packages/web/dist');

export const PORT = Number(process.env.EBOOK_PORT || 8787);
export const HOST = process.env.EBOOK_HOST || '127.0.0.1';
export const ALLOW_PRIVATE = process.env.EBOOK_ALLOW_PRIVATE === '1';
export const SOURCE_TIMEOUT_MS = Number(process.env.EBOOK_SOURCE_TIMEOUT_MS || 8000);
export const PORTAL_TIMEOUT_MS = Number(process.env.EBOOK_PORTAL_TIMEOUT_MS || 30000);
