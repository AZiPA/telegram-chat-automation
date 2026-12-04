import { db } from 'sdk';
import { eq, inArray } from 'sdk/db';
import { appSettings, settings } from '../../schema.js';
import { SETTINGS_KEYS } from '../config.js';

export const GLOBAL_SCOPE = 'global';

const BRIDGED_LEGACY_KEYS = new Set([
  SETTINGS_KEYS.VIEW_ONCE_TRIGGER,
  SETTINGS_KEYS.VIEW_ONCE_AUTODELETE,
]);

function normalizeScope(scope) {
  const s = typeof scope === 'string' ? scope.trim() : '';
  return s.length > 0 ? s : GLOBAL_SCOPE;
}

function filterAllowedLegacyKeys(keys) {
  if (!Array.isArray(keys)) return [];
  return [...new Set(keys.filter((k) => BRIDGED_LEGACY_KEYS.has(k)))];
}

/**
 * Builds the deterministic primary key `${scope}:${key}` for `app_settings`.
 *
 * @param {string} scope
 * @param {string} key
 * @returns {string}
 */
export function makeSettingId(scope, key) {
  const normalizedScope = normalizeScope(scope);
  if (typeof key !== 'string' || key.trim().length === 0) {
    throw new Error('Setting key must be a non-empty string');
  }
  return `${normalizedScope}:${key.trim()}`;
}

/**
 * Reads a single row from `app_settings` by scope and key.
 *
 * @param {string} key
 * @param {string} [scope='global']
 * @returns {Promise<object|null>}
 */
export async function findAppSetting(key, scope = GLOBAL_SCOPE) {
  const id = makeSettingId(scope, key);
  return await db.select().from(appSettings).where(eq(appSettings.id, id)).get();
}

/**
 * Reads a specific set of keys from `app_settings` for a single scope in one query.
 *
 * @param {string[]} keys
 * @param {string} [scope='global']
 * @returns {Promise<Map<string, unknown>>}
 */
export async function findAppSettingsByKeys(keys, scope = GLOBAL_SCOPE) {
  const result = new Map();
  if (!Array.isArray(keys) || keys.length === 0) return result;

  const normalizedScope = normalizeScope(scope);
  const ids = [...new Set(keys)].map((key) => makeSettingId(normalizedScope, key));
  const rows = await db
    .select()
    .from(appSettings)
    .where(inArray(appSettings.id, ids))
    .all();

  for (const row of rows) {
    result.set(row.key, row.value);
  }
  return result;
}

/**
 * Reads all rows from `app_settings` belonging to a given scope.
 *
 * @param {string} [scope='global']
 * @returns {Promise<Map<string, unknown>>}
 */
export async function findAppSettingsByScope(scope = GLOBAL_SCOPE) {
  const normalizedScope = normalizeScope(scope);
  const rows = await db
    .select()
    .from(appSettings)
    .where(eq(appSettings.scope, normalizedScope))
    .all();

  const result = new Map();
  for (const row of rows) {
    result.set(row.key, row.value);
  }
  return result;
}

/**
 * Inserts or updates a setting in `app_settings` using its deterministic `id` primary key.
 *
 * @param {string} key
 * @param {unknown} value
 * @param {string} [scope='global']
 * @returns {Promise<void>}
 */
export async function upsertAppSetting(key, value, scope = GLOBAL_SCOPE) {
  const normalizedScope = normalizeScope(scope);
  const id = makeSettingId(normalizedScope, key);
  const now = new Date();

  await db
    .insert(appSettings)
    .values({
      id,
      scope: normalizedScope,
      key,
      value,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: appSettings.id,
      set: { value, updatedAt: now },
    })
    .run();
}

/**
 * Deletes specific keys from `app_settings` within a scope.
 *
 * @param {string[]} keys
 * @param {string} [scope='global']
 * @returns {Promise<void>}
 */
export async function deleteAppSettingsByKeys(keys, scope = GLOBAL_SCOPE) {
  if (!Array.isArray(keys) || keys.length === 0) return;

  const normalizedScope = normalizeScope(scope);
  const ids = [...new Set(keys)].map((key) => makeSettingId(normalizedScope, key));
  const condition =
    ids.length === 1 ? eq(appSettings.id, ids[0]) : inArray(appSettings.id, ids);

  await db.delete(appSettings).where(condition).run();
}

/**
 * Reads allowlisted bridged keys (`view_once_trigger`, `view_once_autodelete`) from the
 * legacy `settings` table. Never reads system keys such as `owner_id`.
 *
 * @param {string[]} legacyKeys
 * @returns {Promise<Map<string, string>>}
 */
export async function findLegacySettingsByKeys(legacyKeys) {
  const result = new Map();
  const allowed = filterAllowedLegacyKeys(legacyKeys);
  if (allowed.length === 0) return result;

  const condition =
    allowed.length === 1 ? eq(settings.key, allowed[0]) : inArray(settings.key, allowed);
  const rows = await db.select().from(settings).where(condition).all();

  for (const row of rows) {
    result.set(row.key, row.value);
  }
  return result;
}

/**
 * Removes allowlisted bridged keys (`view_once_trigger`, `view_once_autodelete`) from the
 * legacy `settings` table after writing/resetting in `app_settings`.
 * System keys (`owner_id`, `topics_disabled_until`) are strictly excluded.
 *
 * @param {string[]} legacyKeys
 * @returns {Promise<void>}
 */
export async function deleteLegacySettingsByKeys(legacyKeys) {
  const allowed = filterAllowedLegacyKeys(legacyKeys);
  if (allowed.length === 0) return;

  const condition =
    allowed.length === 1 ? eq(settings.key, allowed[0]) : inArray(settings.key, allowed);
  await db.delete(settings).where(condition).run();
}
