import {
  GLOBAL_SCOPE,
  deleteAppSettingsByKeys,
  deleteLegacySettingsByKeys,
  findAppSetting,
  findAppSettingsByScope,
  findLegacySettingsByKeys,
  upsertAppSetting,
} from '../db/settingsRepo.js';
import {
  SETTINGS_REGISTRY,
  coerceSettingInput,
  getCategoryDefinition,
  getSettingDefinition,
  getSettingsByCategory,
  validateSettingValue,
} from './registry.js';

function normalizeScope(scope) {
  const s = typeof scope === 'string' ? scope.trim() : '';
  return s.length > 0 ? s : GLOBAL_SCOPE;
}

function resolveValidatedValue(def, scopedMap, globalMap, legacyMap) {
  if (scopedMap && scopedMap.has(def.key)) {
    const checked = validateSettingValue(def.key, scopedMap.get(def.key));
    if (checked.ok) return checked.value;
  }

  if (globalMap && globalMap.has(def.key)) {
    const checked = validateSettingValue(def.key, globalMap.get(def.key));
    if (checked.ok) return checked.value;
  }

  if (def.legacyKey && legacyMap && legacyMap.has(def.legacyKey)) {
    const coerced = coerceSettingInput(def.key, legacyMap.get(def.legacyKey));
    if (coerced.ok) return coerced.value;
  }

  return def.default;
}

/**
 * Reads a single validated setting directly from SQLite (never cached in isolate memory).
 * Resolves `scope` -> `'global'` -> bridged legacy `settings` -> registry default.
 *
 * @param {string} key
 * @param {string} [scope='global']
 * @returns {Promise<unknown>}
 */
export async function getSetting(key, scope = GLOBAL_SCOPE) {
  const def = getSettingDefinition(key);
  if (!def) throw new Error(`Unknown setting key: ${String(key)}`);

  const normalizedScope = normalizeScope(scope);
  const scopedRow = await findAppSetting(key, normalizedScope);
  if (scopedRow) {
    const checked = validateSettingValue(key, scopedRow.value);
    if (checked.ok) return checked.value;
  }

  if (normalizedScope !== GLOBAL_SCOPE) {
    const globalRow = await findAppSetting(key, GLOBAL_SCOPE);
    if (globalRow) {
      const checked = validateSettingValue(key, globalRow.value);
      if (checked.ok) return checked.value;
    }
  }

  if (def.legacyKey) {
    const legacyMap = await findLegacySettingsByKeys([def.legacyKey]);
    if (legacyMap.has(def.legacyKey)) {
      const coerced = coerceSettingInput(key, legacyMap.get(def.legacyKey));
      if (coerced.ok) return coerced.value;
    }
  }

  return def.default;
}

/**
 * Reads all registered settings directly from SQLite for the given scope,
 * falling back to `'global'`, bridged legacy `settings`, and registry defaults.
 *
 * @param {string} [scope='global']
 * @returns {Promise<Record<string, unknown>>}
 */
export async function getAllSettings(scope = GLOBAL_SCOPE) {
  const normalizedScope = normalizeScope(scope);
  const globalMap = await findAppSettingsByScope(GLOBAL_SCOPE);
  const scopedMap =
    normalizedScope !== GLOBAL_SCOPE
      ? await findAppSettingsByScope(normalizedScope)
      : null;

  const missingLegacyKeys = [];
  for (const def of Object.values(SETTINGS_REGISTRY)) {
    if (!def.legacyKey) continue;
    const hasAppValue =
      (scopedMap && scopedMap.has(def.key)) || globalMap.has(def.key);
    if (!hasAppValue) {
      missingLegacyKeys.push(def.legacyKey);
    }
  }

  const legacyMap =
    missingLegacyKeys.length > 0
      ? await findLegacySettingsByKeys(missingLegacyKeys)
      : new Map();

  const resolved = {};
  for (const def of Object.values(SETTINGS_REGISTRY)) {
    resolved[def.key] = resolveValidatedValue(def, scopedMap, globalMap, legacyMap);
  }
  return resolved;
}

/**
 * Validates and persists a setting in `app_settings`, cleaning up any bridged legacy
 * `settings` row when updating `'global'` scope.
 *
 * @param {string} key
 * @param {unknown} value
 * @param {string} [scope='global']
 * @returns {Promise<unknown>}
 */
export async function setSetting(key, value, scope = GLOBAL_SCOPE) {
  const def = getSettingDefinition(key);
  if (!def) throw new Error(`Unknown setting key: ${String(key)}`);

  const checked = validateSettingValue(key, value);
  if (!checked.ok) throw new Error(checked.error);

  const normalizedScope = normalizeScope(scope);
  await upsertAppSetting(key, checked.value, normalizedScope);

  if (normalizedScope === GLOBAL_SCOPE && def.legacyKey) {
    await deleteLegacySettingsByKeys([def.legacyKey]);
  }

  return checked.value;
}

/**
 * Resets all settings within a category back to defaults by removing stored rows
 * (and allowlisted bridged legacy rows in `'global'` scope so old values cannot resurrect).
 *
 * @param {string} categoryId
 * @param {string} [scope='global']
 * @returns {Promise<Record<string, unknown>>}
 */
export async function resetCategorySettings(categoryId, scope = GLOBAL_SCOPE) {
  const category = getCategoryDefinition(categoryId);
  if (!category) throw new Error(`Unknown settings category: ${String(categoryId)}`);

  const normalizedScope = normalizeScope(scope);
  const defs = getSettingsByCategory(categoryId);
  const keys = defs.map((def) => def.key);
  await deleteAppSettingsByKeys(keys, normalizedScope);

  if (normalizedScope === GLOBAL_SCOPE) {
    const legacyKeys = defs.map((def) => def.legacyKey).filter(Boolean);
    if (legacyKeys.length > 0) {
      await deleteLegacySettingsByKeys(legacyKeys);
    }
  }

  return await getAllSettings(normalizedScope);
}

/**
 * Returns whether Rich text reports are currently enabled for the given scope.
 *
 * @param {string} [scope='global']
 * @returns {Promise<boolean>}
 */
export async function isRichTextReportsEnabled(scope = GLOBAL_SCOPE) {
  const format = await getSetting('textReportFormat', scope);
  return format === 'rich';
}
