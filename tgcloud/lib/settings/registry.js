import {
  DEFAULT_VIEW_ONCE_TRIGGER,
  DELETE_TRIGGER_REPLY,
  MAX_TRIGGER_LENGTH,
  SETTINGS_KEYS,
  USE_RICH_TEXT_REPORTS,
} from '../config.js';

export const CATEGORY_ORDER = ['reports', 'media', 'view_once'];

export const TRIGGER_PRESETS = ['.', '!', '👀', 'save'];

export const SETTINGS_CATEGORIES = {
  reports: {
    id: 'reports',
    title: '📝 Reports & Format',
    buttonLabel: '📝 Reports & Format',
    description: 'Configure text report formatting and Markdown export behavior.',
  },
  media: {
    id: 'media',
    title: '📦 Media & Batch',
    buttonLabel: '📦 Media & Batch',
    description: 'Configure incoming rich media delivery and batch delete chunking.',
  },
  view_once: {
    id: 'view_once',
    title: '👁 View-Once',
    buttonLabel: '👁 View-Once',
    description: 'Configure Smart Trigger text and automatic reply cleanup.',
  },
};

export const SETTINGS_REGISTRY = {
  textReportFormat: {
    key: 'textReportFormat',
    category: 'reports',
    label: 'Text Report Format',
    type: 'enum',
    default: USE_RICH_TEXT_REPORTS ? 'rich' : 'classic',
    options: [
      { value: 'rich', label: 'Rich' },
      { value: 'classic', label: 'Classic' },
    ],
  },
  markdownFallback: {
    key: 'markdownFallback',
    category: 'reports',
    label: 'Markdown Fallback (.md)',
    type: 'boolean',
    default: true,
    options: [
      { value: true, label: 'On' },
      { value: false, label: 'Off' },
    ],
  },
  markdownButton: {
    key: 'markdownButton',
    category: 'reports',
    label: 'Markdown Export Button',
    type: 'enum',
    default: 'smart',
    options: [
      { value: 'smart', label: 'Smart' },
      { value: 'always', label: 'Always' },
      { value: 'off', label: 'Off' },
    ],
  },
  richIncomingMedia: {
    key: 'richIncomingMedia',
    category: 'media',
    label: 'Incoming Rich Media',
    type: 'enum',
    default: 'native',
    options: [
      { value: 'native', label: 'Native' },
      { value: 'on_demand', label: 'On-Demand' },
      { value: 'text_only', label: 'Text Only' },
    ],
  },
  batchMediaMode: {
    key: 'batchMediaMode',
    category: 'media',
    label: 'Batch Delete Media',
    type: 'enum',
    default: 'auto_chunk',
    options: [
      { value: 'auto_chunk', label: 'Auto-Chunk' },
      { value: 'button_only', label: 'Button Only' },
      { value: 'text_only', label: 'Text Only' },
    ],
  },
  mediaChunkBudget: {
    key: 'mediaChunkBudget',
    category: 'media',
    label: 'Media Chunk Size',
    type: 'number_enum',
    default: 10,
    options: [
      { value: 5, label: '5' },
      { value: 10, label: '10' },
      { value: 15, label: '15' },
    ],
  },
  viewOnceAutoDelete: {
    key: 'viewOnceAutoDelete',
    category: 'view_once',
    label: 'Auto-Delete Trigger Reply',
    type: 'boolean',
    default: Boolean(DELETE_TRIGGER_REPLY),
    legacyKey: SETTINGS_KEYS.VIEW_ONCE_AUTODELETE,
    options: [
      { value: true, label: 'On' },
      { value: false, label: 'Off' },
    ],
  },
  viewOnceTrigger: {
    key: 'viewOnceTrigger',
    category: 'view_once',
    label: 'Smart Trigger Text',
    type: 'trigger_string',
    default: DEFAULT_VIEW_ONCE_TRIGGER,
    legacyKey: SETTINGS_KEYS.VIEW_ONCE_TRIGGER,
    presets: TRIGGER_PRESETS,
  },
};

export function getCategoryDefinition(categoryId) {
  return Object.prototype.hasOwnProperty.call(SETTINGS_CATEGORIES, categoryId)
    ? SETTINGS_CATEGORIES[categoryId]
    : null;
}

export function getSettingDefinition(key) {
  return Object.prototype.hasOwnProperty.call(SETTINGS_REGISTRY, key)
    ? SETTINGS_REGISTRY[key]
    : null;
}

export function getSettingsByCategory(categoryId) {
  return Object.values(SETTINGS_REGISTRY).filter((def) => def.category === categoryId);
}

/**
 * Validates and normalizes a typed value against a registered setting definition.
 *
 * @param {string} key
 * @param {unknown} value
 * @returns {{ ok: true, value: unknown } | { ok: false, error: string }}
 */
export function validateSettingValue(key, value) {
  const def = getSettingDefinition(key);
  if (!def) return { ok: false, error: `Unknown setting key: ${String(key)}` };

  if (def.type === 'boolean') {
    if (typeof value !== 'boolean') {
      return { ok: false, error: `${def.label} must be a boolean` };
    }
    return { ok: true, value };
  }

  if (def.type === 'enum' || def.type === 'number_enum') {
    const match = def.options.find((opt) => opt.value === value);
    if (!match) {
      return { ok: false, error: `Invalid value for ${def.label}` };
    }
    return { ok: true, value: match.value };
  }

  if (def.type === 'trigger_string') {
    if (typeof value !== 'string' || /[\r\n]/.test(value)) {
      return { ok: false, error: 'Trigger text must be a single-line string' };
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > MAX_TRIGGER_LENGTH) {
      return {
        ok: false,
        error: `Trigger text must be between 1 and ${MAX_TRIGGER_LENGTH} characters`,
      };
    }
    return { ok: true, value: trimmed };
  }

  return { ok: false, error: `Unsupported setting type for ${def.label}` };
}

/**
 * Coerces a string input (from callback_data or legacy string storage) and validates it.
 *
 * @param {string} key
 * @param {unknown} rawValue
 * @returns {{ ok: true, value: unknown } | { ok: false, error: string }}
 */
export function coerceSettingInput(key, rawValue) {
  const def = getSettingDefinition(key);
  if (!def) return { ok: false, error: `Unknown setting key: ${String(key)}` };

  if (def.type === 'boolean') {
    if (typeof rawValue === 'boolean') return { ok: true, value: rawValue };
    if (rawValue === 'true') return { ok: true, value: true };
    if (rawValue === 'false') return { ok: true, value: false };
    return { ok: false, error: `${def.label} expects true or false` };
  }

  if (def.type === 'number_enum') {
    const num =
      typeof rawValue === 'number'
        ? rawValue
        : typeof rawValue === 'string' && /^\d+$/.test(rawValue.trim())
          ? Number(rawValue.trim())
          : NaN;
    return validateSettingValue(key, num);
  }

  return validateSettingValue(key, rawValue);
}

/**
 * Returns a concise human-readable label for a setting's current value.
 *
 * @param {string} key
 * @param {unknown} value
 * @returns {string}
 */
export function formatSettingValueLabel(key, value) {
  const def = getSettingDefinition(key);
  if (!def) return String(value ?? '');
  if (Array.isArray(def.options)) {
    const match = def.options.find((opt) => opt.value === value);
    if (match) return match.label;
  }
  return String(value ?? '');
}
