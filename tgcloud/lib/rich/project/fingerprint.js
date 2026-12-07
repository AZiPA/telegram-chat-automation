/**
 * Deterministic content and media fingerprinting for Bot API 10.5 `RichMessage`.
 *
 * - `computeMediaFingerprint`: preserves exact legacy `v1:<count>:<16hex>` format
 *   using `file_unique_id` (falling back to `file_id` only if `file_unique_id` is absent)
 *   so existing archived rows never produce spurious diffs.
 * - `computeContentFingerprint`: canonical `v2:<blockCount>:<32hex>` hash over the
 *   upcasted, trimmed AST with unstable `file_id` excluded whenever `file_unique_id`
 *   is present — reliably detecting text, formatting, spoiler, heading-size, hidden
 *   link-target, button, and media edits while ignoring `file_id` rotations.
 */

import {
  hash64Hex,
  hash128Hex,
  normalizeRichMessage,
  stableJsonStringify,
} from '../core/normalize.js';
import { nonEmptyStr } from '../core/textUtil.js';
import { MAX_WALK_DEPTH } from '../spec/registry.js';
import { projectRichMedia } from './media.js';

function stripUnstableFileIds(value, ancestors, depth) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (depth > MAX_WALK_DEPTH || ancestors.has(value)) return value;

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => stripUnstableFileIds(item, ancestors, depth + 1));
    }

    const hasStableUniqueId = nonEmptyStr(value.file_unique_id) !== null;
    const out = {};
    for (const key of Object.keys(value)) {
      if (key === 'file_id' && hasStableUniqueId) continue;
      out[key] = stripUnstableFileIds(value[key], ancestors, depth + 1);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Computes a deterministic compact fingerprint over ordered type, unique ID/coords,
 * spoiler flag, and plain caption.
 *
 * @param {Array<object>|null|undefined} mediaItems
 * @returns {string}
 */
export function computeMediaFingerprint(mediaItems) {
  if (!Array.isArray(mediaItems) || mediaItems.length === 0) return '';
  const canonical = mediaItems
    .map((item) => {
      const id =
        item.mediaType === 'map'
          ? `${item.latitude},${item.longitude}`
          : item.fileUniqueId || item.fileId || '';
      return `${item.mediaType}\x1f${id}\x1f${item.hasSpoiler ? '1' : '0'}\x1f${item.caption ?? ''}`;
    })
    .join('\x1e');

  return `v1:${mediaItems.length}:${hash64Hex(canonical)}`;
}

/**
 * Computes a deterministic canonical content fingerprint (`v2:<blockCount>:<32hex>`)
 * from any raw or canonical `RichMessage`. Never mutates input.
 *
 * @param {unknown} rawRich
 * @param {{ preNormalized?: { canonical: object, stats: { blockCount: number } } }} [options={}]
 * @returns {string}
 */
export function computeContentFingerprint(rawRich, options = {}) {
  const normalized = options.preNormalized ?? normalizeRichMessage(rawRich);
  if (!normalized?.canonical || !Array.isArray(normalized.canonical.blocks)) return '';
  const scrubbed = stripUnstableFileIds(normalized.canonical, new Set(), 0);
  const serialized = stableJsonStringify(scrubbed);
  return `v2:${normalized.stats.blockCount}:${hash128Hex(serialized)}`;
}

/**
 * Convenience helper returning both `contentFingerprint` and `mediaFingerprint`.
 *
 * @param {unknown} rawRich
 * @param {{ preNormalized?: { canonical: object, stats: { blockCount: number } }, mediaItems?: Array<object> }} [options={}]
 * @returns {{ contentFingerprint: string, mediaFingerprint: string }}
 */
export function computeRichFingerprints(rawRich, options = {}) {
  const preNormalized = options.preNormalized ?? normalizeRichMessage(rawRich);
  const items = Array.isArray(options.mediaItems)
    ? options.mediaItems
    : projectRichMedia(preNormalized.canonical, { alreadyUpcast: true }).items;
  return {
    contentFingerprint: computeContentFingerprint(preNormalized.canonical, { preNormalized }),
    mediaFingerprint: computeMediaFingerprint(items),
  };
}
