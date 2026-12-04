import {
  DEFAULT_VIEW_ONCE_TRIGGER,
  DELETE_TRIGGER_REPLY,
  MAX_TRIGGER_LENGTH,
  SETTINGS_KEYS,
} from '../config.js';
import {
  GLOBAL_SCOPE,
  deleteLegacySettingsByKeys,
  findAppSettingsByKeys,
  findLegacySettingsByKeys,
  upsertAppSetting,
} from './settingsRepo.js';

const APP_KEY_TRIGGER = 'viewOnceTrigger';
const APP_KEY_AUTODELETE = 'viewOnceAutoDelete';

function parseAutoDeleteValue(rawValue) {
  if (typeof rawValue === 'boolean') return rawValue;
  if (rawValue === 'false') return false;
  if (rawValue === 'true') return true;
  return Boolean(DELETE_TRIGGER_REPLY);
}

/**
 * Reads the Hybrid Smart Trigger configuration from `app_settings` (`global` scope) first,
 * falling back to the legacy `settings` table if absent, then to defaults.
 *
 * @returns {Promise<{ trigger: string, autoDelete: boolean }>}
 */
export async function getViewOnceConfig() {
  const appByKey = await findAppSettingsByKeys(
    [APP_KEY_TRIGGER, APP_KEY_AUTODELETE],
    GLOBAL_SCOPE
  );

  const missingLegacyKeys = [];
  if (!appByKey.has(APP_KEY_TRIGGER)) {
    missingLegacyKeys.push(SETTINGS_KEYS.VIEW_ONCE_TRIGGER);
  }
  if (!appByKey.has(APP_KEY_AUTODELETE)) {
    missingLegacyKeys.push(SETTINGS_KEYS.VIEW_ONCE_AUTODELETE);
  }

  const legacyByKey =
    missingLegacyKeys.length > 0
      ? await findLegacySettingsByKeys(missingLegacyKeys)
      : new Map();

  const rawTrigger = appByKey.has(APP_KEY_TRIGGER)
    ? appByKey.get(APP_KEY_TRIGGER)
    : legacyByKey.get(SETTINGS_KEYS.VIEW_ONCE_TRIGGER);
  const trimmedTrigger = typeof rawTrigger === 'string' ? rawTrigger.trim() : '';
  const trigger = trimmedTrigger.length > 0 ? trimmedTrigger : DEFAULT_VIEW_ONCE_TRIGGER;

  const rawAutoDelete = appByKey.has(APP_KEY_AUTODELETE)
    ? appByKey.get(APP_KEY_AUTODELETE)
    : legacyByKey.get(SETTINGS_KEYS.VIEW_ONCE_AUTODELETE);
  const autoDelete = parseAutoDeleteValue(rawAutoDelete);

  return { trigger, autoDelete };
}

/**
 * Validates and saves the configured view-once trigger text in `app_settings` (`global` scope),
 * cleaning up any bridged legacy `settings` row.
 *
 * @param {string} text
 * @returns {Promise<void>}
 */
export async function setViewOnceTrigger(text) {
  if (typeof text !== 'string' || /[\r\n]/.test(text)) {
    throw new Error('Trigger text must be a single-line string');
  }
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_TRIGGER_LENGTH) {
    throw new Error(`Trigger text must be between 1 and ${MAX_TRIGGER_LENGTH} characters`);
  }

  await upsertAppSetting(APP_KEY_TRIGGER, trimmed, GLOBAL_SCOPE);
  await deleteLegacySettingsByKeys([SETTINGS_KEYS.VIEW_ONCE_TRIGGER]);
}

/**
 * Persists whether exact trigger replies to view-once media should be auto-deleted in
 * `app_settings` (`global` scope), cleaning up any bridged legacy `settings` row.
 *
 * @param {boolean} enabled
 * @returns {Promise<void>}
 */
export async function setViewOnceAutoDelete(enabled) {
  await upsertAppSetting(APP_KEY_AUTODELETE, Boolean(enabled), GLOBAL_SCOPE);
  await deleteLegacySettingsByKeys([SETTINGS_KEYS.VIEW_ONCE_AUTODELETE]);
}

/**
 * Checks whether an outgoing reply message text matches the configured trigger (case-insensitive).
 *
 * @param {object|null|undefined} message
 * @param {string|null|undefined} configuredTrigger
 * @returns {boolean}
 */
export function isTriggerReplyMatch(message, configuredTrigger) {
  if (typeof message?.text !== 'string') return false;
  if (typeof configuredTrigger !== 'string') return false;

  const normalizedTrigger = configuredTrigger.trim().toLowerCase();
  if (!normalizedTrigger) return false;

  return message.text.trim().toLowerCase() === normalizedTrigger;
}

