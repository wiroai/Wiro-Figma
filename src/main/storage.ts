import type { Credentials, PendingRun, Preferences, RecentImage, ScaleMode } from '../shared/messages';

// What the plugin keeps in figma.clientStorage. Client storage is local to the
// user's machine and private to this plugin. Every value is checked on the way
// in and out, so a damaged or old value never breaks the plugin.

export const STORAGE_KEYS = {
  credentials: 'credentials',
  owner: 'owner',
  preferences: 'preferences',
  recent: 'recent',
  pending: 'pending',
} as const;

/** How many finished images the plugin remembers. */
export const RECENT_LIMIT = 24;

/** A run older than this is not looked up again when the plugin opens. */
export const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const MAX_TEXT = 4000;
const MAX_KEY = 512;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, max = MAX_TEXT): string | undefined {
  return typeof value === 'string' && value.length <= max ? value : undefined;
}

/** A prompt, cut to MAX_TEXT characters instead of being refused. */
function promptText(value: unknown): string | undefined {
  return typeof value === 'string' ? value.slice(0, MAX_TEXT) : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && isFinite(value) ? value : undefined;
}

function isHttpsUrl(value: string): boolean {
  return /^https:\/\/[^\s/]+\/\S*$/.test(value);
}

export function parseCredentials(value: unknown): Credentials | null {
  if (!isObject(value)) return null;
  const apiKey = text(value.apiKey, MAX_KEY)?.trim();
  if (!apiKey) return null;
  const apiSecret = text(value.apiSecret, MAX_KEY)?.trim();
  return apiSecret ? { apiKey, apiSecret } : { apiKey };
}

function parseScaleMode(value: unknown): ScaleMode | undefined {
  return value === 'FILL' || value === 'FIT' ? value : undefined;
}

const SLUG = /^[^/\s]+\/\S+$/;
const KEY = /^[a-z0-9-]{1,40}$/;

/** A map of short keys to short strings, such as the model or an option per action. */
function stringMap(value: unknown, check: (entry: string) => boolean, max = 400): Record<string, string> | undefined {
  if (!isObject(value)) return undefined;
  const map: Record<string, string> = {};
  for (const key of Object.keys(value).slice(0, 50)) {
    const entry = text(value[key], max);
    if (KEY.test(key) && entry !== undefined && check(entry)) map[key] = entry;
  }
  return map;
}

export function parsePreferences(value: unknown): Preferences {
  if (!isObject(value)) return {};
  const preferences: Preferences = {};
  const models = stringMap(value.models, (slug) => SLUG.test(slug), 200) ?? {};
  // Version 1 kept one model, for image generation.
  const legacy = text(value.model, 200);
  if (legacy && SLUG.test(legacy) && !models.generate) models.generate = legacy;
  if (Object.keys(models).length > 0) preferences.models = models;
  const options = stringMap(value.options, () => true);
  if (options && Object.keys(options).length > 0) preferences.options = options;
  const tab = text(value.tab, 40);
  if (tab && KEY.test(tab)) preferences.tab = tab;
  const scaleMode = parseScaleMode(value.scaleMode);
  if (scaleMode) preferences.scaleMode = scaleMode;
  if (isObject(value.values)) {
    const values: Record<string, Record<string, string>> = {};
    for (const slug of Object.keys(value.values).slice(0, 100)) {
      const entry = value.values[slug];
      if (!isObject(entry)) continue;
      const settings: Record<string, string> = {};
      for (const id of Object.keys(entry).slice(0, 100)) {
        const setting = text(entry[id]);
        if (setting !== undefined) settings[id] = setting;
      }
      values[slug] = settings;
    }
    preferences.values = values;
  }
  return preferences;
}

export function parseRecent(value: unknown): RecentImage[] {
  if (!Array.isArray(value)) return [];
  const recent: RecentImage[] = [];
  for (const item of value) {
    if (!isObject(item)) continue;
    const url = text(item.url, 2000);
    const model = text(item.model, 200);
    const prompt = promptText(item.prompt);
    const createdAt = finite(item.createdAt);
    if (!url || !isHttpsUrl(url) || !model || prompt === undefined || createdAt === undefined) continue;
    const image: RecentImage = { url, model, prompt, createdAt };
    if (item.kind === 'svg') image.kind = 'svg';
    const taskId = text(item.taskId, 64);
    if (taskId) image.taskId = taskId;
    const width = finite(item.width);
    const height = finite(item.height);
    if (width && height) {
      image.width = width;
      image.height = height;
    }
    const cost = finite(item.costUsd);
    if (cost !== undefined) image.costUsd = cost;
    recent.push(image);
    if (recent.length >= RECENT_LIMIT) break;
  }
  return recent;
}

/** At most this many unfinished runs are kept. */
export const PENDING_LIMIT = 10;

function parsePendingRun(value: unknown, now: number): PendingRun | null {
  if (!isObject(value)) return null;
  const tasktoken = text(value.tasktoken, 256);
  const model = text(value.model, 200);
  const prompt = promptText(value.prompt);
  const startedAt = finite(value.startedAt);
  if (!tasktoken || !model || prompt === undefined || startedAt === undefined) return null;
  if (now - startedAt > PENDING_MAX_AGE_MS) return null;
  const pending: PendingRun = { tasktoken, model, prompt, startedAt };
  const taskId = text(value.taskId, 64);
  if (taskId) pending.taskId = taskId;
  return pending;
}

/** Runs that were going, newest first. A single run (version 1) still reads. */
export function parsePending(value: unknown, now = Date.now()): PendingRun[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const runs: PendingRun[] = [];
  const tokens = new Set<string>();
  for (const item of list) {
    const run = parsePendingRun(item, now);
    if (!run || tokens.has(run.tasktoken)) continue;
    tokens.add(run.tasktoken);
    runs.push(run);
    if (runs.length >= PENDING_LIMIT) break;
  }
  return runs;
}

/** The part of figma.clientStorage the plugin uses. */
export interface Storage {
  getAsync(key: string): Promise<unknown>;
  setAsync(key: string, value: unknown): Promise<void>;
  deleteAsync(key: string): Promise<void>;
}

export async function loadState(storage: Storage, now = Date.now()) {
  const [credentials, preferences, recent, pending] = await Promise.all([
    storage.getAsync(STORAGE_KEYS.credentials),
    storage.getAsync(STORAGE_KEYS.preferences),
    storage.getAsync(STORAGE_KEYS.recent),
    storage.getAsync(STORAGE_KEYS.pending),
  ]);
  return {
    credentials: parseCredentials(credentials),
    preferences: parsePreferences(preferences),
    recent: parseRecent(recent),
    pending: parsePending(pending, now),
  };
}

/** A short hash (32-bit FNV-1a) that tells one API key from another without keeping the key. */
function keyHash(apiKey: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < apiKey.length; index += 1) {
    hash = Math.imul(hash ^ apiKey.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

/** Whose key the recent results and unfinished runs belong to: the saved one, or the last one disconnected. */
async function ownerHash(storage: Storage): Promise<unknown> {
  const saved = parseCredentials(await storage.getAsync(STORAGE_KEYS.credentials));
  return saved ? keyHash(saved.apiKey) : storage.getAsync(STORAGE_KEYS.owner);
}

/**
 * Saves a key after checking it, or removes the saved one when it is not valid.
 * The recent results and unfinished runs stay only for the key they belong to.
 */
export async function saveCredentials(storage: Storage, value: unknown): Promise<void> {
  const credentials = parseCredentials(value);
  if (!credentials) return clearCredentials(storage);
  if ((await ownerHash(storage)) !== keyHash(credentials.apiKey)) {
    await storage.deleteAsync(STORAGE_KEYS.recent);
    await storage.deleteAsync(STORAGE_KEYS.pending);
  }
  await storage.setAsync(STORAGE_KEYS.credentials, credentials);
  await storage.deleteAsync(STORAGE_KEYS.owner);
}

/** Removes the saved key and notes, as a hash, whose results and runs are left. */
export async function clearCredentials(storage: Storage): Promise<void> {
  const owner = await ownerHash(storage);
  if (owner !== undefined) await storage.setAsync(STORAGE_KEYS.owner, owner);
  await storage.deleteAsync(STORAGE_KEYS.credentials);
}

export async function savePreferences(storage: Storage, value: unknown): Promise<void> {
  await storage.setAsync(STORAGE_KEYS.preferences, parsePreferences(value));
}

export async function saveRecent(storage: Storage, value: unknown): Promise<void> {
  await storage.setAsync(STORAGE_KEYS.recent, parseRecent(value));
}

export async function savePending(storage: Storage, value: unknown, now = Date.now()): Promise<void> {
  const pending = parsePending(value, now);
  if (pending.length > 0) await storage.setAsync(STORAGE_KEYS.pending, pending);
  else await storage.deleteAsync(STORAGE_KEYS.pending);
}
