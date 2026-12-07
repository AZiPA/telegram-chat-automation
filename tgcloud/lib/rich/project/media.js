/**
 * Pure media-item projection and multiset diffing for Bot API 10.5 `RichMessage` blocks.
 * Covers all 7 media blocks (`photo`, `video`, `animation`, `audio`, `voice_note`,
 * `document`, `map`) plus `collage`/`slideshow` `groupKey` tracking.
 */

import { pickLargestPhoto } from '../core/normalize.js';
import { finiteNum, nonEmptyStr } from '../core/textUtil.js';
import { createWalkState, foldBlocks } from '../core/walk.js';
import { RICH_MEDIA_BLOCK_SPECS } from '../spec/registry.js';
import { upcastRichMessage } from '../spec/upcasters.js';
import { projectCaptionPlain } from './plain.js';

/**
 * Returns true if a single media `RichBlock` contains deliverable Telegram file/location fields.
 *
 * @param {unknown} block
 * @returns {boolean}
 */
export function hasDeliverableRichMedia(block) {
  if (!block || typeof block !== 'object' || typeof block.type !== 'string') return false;
  if (!Object.prototype.hasOwnProperty.call(RICH_MEDIA_BLOCK_SPECS, block.type)) return false;
  const spec = RICH_MEDIA_BLOCK_SPECS[block.type];

  if (spec.isPhotoArray) {
    return pickLargestPhoto(block.photo) !== null;
  }
  if (spec.isMap) {
    return (
      finiteNum(block.location?.latitude) !== null &&
      finiteNum(block.location?.longitude) !== null
    );
  }
  const media = block[spec.field];
  return Boolean(media && typeof media === 'object' && nonEmptyStr(media.file_id));
}

function buildMediaItem(block, index, caption, groupKey) {
  const spec = RICH_MEDIA_BLOCK_SPECS[block.type];
  if (!spec) return null;

  if (spec.isPhotoArray) {
    const chosen = pickLargestPhoto(block.photo);
    if (!chosen) return null;
    return {
      index,
      mediaType: 'photo',
      fileId: chosen.file_id,
      fileUniqueId: nonEmptyStr(chosen.file_unique_id),
      fileSize: finiteNum(chosen.file_size),
      hasSpoiler: Boolean(block.has_spoiler),
      caption,
      groupKey,
    };
  }

  if (spec.isMap) {
    const loc = block.location;
    const latitude = finiteNum(loc?.latitude);
    const longitude = finiteNum(loc?.longitude);
    if (latitude === null || longitude === null) return null;
    return {
      index,
      mediaType: 'map',
      latitude,
      longitude,
      zoom: finiteNum(block.zoom ?? loc.zoom),
      caption,
      groupKey,
    };
  }

  const media = block[spec.field];
  if (!media || typeof media !== 'object' || !nonEmptyStr(media.file_id)) return null;

  const item = {
    index,
    mediaType: spec.mediaType,
    fileId: media.file_id,
    fileUniqueId: nonEmptyStr(media.file_unique_id),
    fileSize: finiteNum(media.file_size),
  };
  if (spec.fileName) item.fileName = nonEmptyStr(media.file_name);
  if (spec.mimeType) item.mimeType = nonEmptyStr(media.mime_type);
  if (spec.hasSpoiler) item.hasSpoiler = Boolean(block.has_spoiler);
  item.caption = caption;
  item.groupKey = groupKey;
  return item;
}

/**
 * Extracts all deliverable media items in document order from a `RichMessage`,
 * assigning 1-based `index` and preserving `collage:<n>` / `slideshow:<n>` `groupKey`s.
 *
 * @param {unknown} rawRich
 * @param {{ alreadyUpcast?: boolean }} [options={}]
 * @returns {{ items: Array<object>, hasMedia: boolean, warnings: Array<object> }}
 */
export function projectRichMedia(rawRich, options = {}) {
  const canonical = options.alreadyUpcast ? rawRich : upcastRichMessage(rawRich);
  if (!canonical || typeof canonical !== 'object' || !Array.isArray(canonical.blocks)) {
    return { items: [], hasMedia: false, warnings: [] };
  }

  const state = createWalkState({
    items: [],
    hasMedia: false,
    groupSeq: 0,
    activeGroupKey: null,
  });

  const visitor = {
    empty: () => '',
    joinInline: () => '',
    joinBlocks: () => '',
    onBlock: (block, ctx) => {
      const { spec } = ctx;

      if (block.type === 'collage' || block.type === 'slideshow') {
        state.hasMedia = true;
        state.groupSeq += 1;
        const prevKey = state.activeGroupKey;
        state.activeGroupKey = `${block.type}:${state.groupSeq}`;
        try {
          if (Array.isArray(block.blocks)) {
            ctx.recurseBlocks(block.blocks, 'blocks');
          }
        } finally {
          state.activeGroupKey = prevKey;
        }
        return '';
      }

      if (spec.kind === 'media') {
        state.hasMedia = true;
        const caption = projectCaptionPlain(block.caption) || null;
        const item = buildMediaItem(
          block,
          state.items.length + 1,
          caption,
          state.activeGroupKey ?? null
        );
        if (item) state.items.push(item);
        return '';
      }

      if (spec.hasBlocks && Array.isArray(block.blocks)) {
        ctx.recurseBlocks(block.blocks, 'blocks');
      }
      if (block.type === 'list' && Array.isArray(block.items)) {
        for (let i = 0; i < block.items.length; i += 1) {
          const item = block.items[i];
          if (item && typeof item === 'object' && Array.isArray(item.blocks)) {
            ctx.recurseBlocks(item.blocks, `items[${i}].blocks`, 1);
          }
        }
      }
      return '';
    },
    onUnknownBlock: () => '',
  };

  foldBlocks(canonical.blocks, visitor, state, 0, 'blocks');
  return {
    items: state.items,
    hasMedia: state.hasMedia,
    warnings: state.warnings,
  };
}

function getMediaIdentityKey(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.mediaType === 'map') return `map:${item.latitude},${item.longitude}`;
  return `${item.mediaType || 'other'}:${item.fileUniqueId || item.fileId || ''}`;
}

function countByKey(items) {
  const counts = new Map();
  for (const item of items) {
    const key = getMediaIdentityKey(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function filterUnmatched(source, matchCounts) {
  const unmatched = [];
  for (const item of source) {
    const key = getMediaIdentityKey(item);
    const remaining = matchCounts.get(key) ?? 0;
    if (remaining > 0) matchCounts.set(key, remaining - 1);
    else unmatched.push(item);
  }
  return unmatched;
}

/**
 * Computes an order-preserving multiset diff matched by `(mediaType, fileUniqueId)`
 * or map coordinates + counts.
 *
 * @param {Array<object>|null|undefined} oldItems
 * @param {Array<object>|null|undefined} newItems
 * @returns {{ changed: boolean, removed: Array<object>, added: Array<object> }}
 */
export function diffRichMediaItems(oldItems, newItems) {
  const prev = Array.isArray(oldItems) ? oldItems : [];
  const next = Array.isArray(newItems) ? newItems : [];
  const removed = filterUnmatched(prev, countByKey(next));
  const added = filterUnmatched(next, countByKey(prev));
  return { changed: removed.length > 0 || added.length > 0, removed, added };
}

/**
 * Formats a concise summary line for rich media additions/removals in edit headers.
 *
 * @param {{ changed?: boolean, removed?: Array<object>, added?: Array<object> }|null|undefined} diff
 * @returns {string|null}
 */
export function formatRichMediaDiffSummary(diff) {
  if (!diff?.changed) return null;
  const parts = [];
  if (diff.removed?.length > 0) parts.push(`-${diff.removed.length} removed`);
  if (diff.added?.length > 0) parts.push(`+${diff.added.length} added`);
  return parts.length > 0 ? `📎 Media changed: ${parts.join(', ')}` : null;
}
