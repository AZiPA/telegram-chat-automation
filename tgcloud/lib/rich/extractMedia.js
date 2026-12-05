import { collapseSpaces, extractBlockCaption } from './extractText.js';

const PLACEHOLDER_LABELS = {
  photo: 'Photo',
  video: 'Video',
  animation: 'Animation',
  audio: 'Audio',
  voice_note: 'Voice Note',
  document: 'Document',
  map: 'Map',
};

const FILE_BLOCK_SPECS = {
  video: { field: 'video', mediaType: 'video', fileName: true, mimeType: true, spoiler: true },
  animation: { field: 'animation', mediaType: 'animation', fileName: true, mimeType: true, spoiler: true },
  audio: { field: 'audio', mediaType: 'audio', fileName: true, mimeType: true, spoiler: false },
  voice_note: { field: 'voice_note', mediaType: 'voice', fileName: false, mimeType: true, spoiler: false },
  document: { field: 'document', mediaType: 'document', fileName: true, mimeType: true, spoiler: false },
};

const nonEmptyStr = (v) => (typeof v === 'string' && v.length > 0 ? v : null);
const finiteNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function pickLargestPhoto(photoList) {
  if (!Array.isArray(photoList)) return null;
  for (let i = photoList.length - 1; i >= 0; i -= 1) {
    const p = photoList[i];
    if (p && typeof p === 'object' && nonEmptyStr(p.file_id)) return p;
  }
  return null;
}

function buildMediaItem(block, index, caption, groupKey) {
  if (block.type === 'photo') {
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

  if (block.type === 'map') {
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

  const spec = FILE_BLOCK_SPECS[block.type];
  if (!spec) return null;
  const media = block[spec.field];
  if (!media || !nonEmptyStr(media.file_id)) return null;

  const item = {
    index,
    mediaType: spec.mediaType,
    fileId: media.file_id,
    fileUniqueId: nonEmptyStr(media.file_unique_id),
    fileSize: finiteNum(media.file_size),
  };
  if (spec.fileName) item.fileName = nonEmptyStr(media.file_name);
  if (spec.mimeType) item.mimeType = nonEmptyStr(media.mime_type);
  if (spec.spoiler) item.hasSpoiler = Boolean(block.has_spoiler);
  item.caption = caption;
  item.groupKey = groupKey;
  return item;
}

function formatPlaceholderHeader(block, item) {
  const label = PLACEHOLDER_LABELS[block.type] || 'Media';
  const tag = item ? `[${label} #${item.index}]` : `[${label}]`;
  if (item?.hasSpoiler) return `${tag} (spoiler)`;
  if (block.type === 'document') {
    const rawName = item?.fileName ?? block.document?.file_name;
    const name = rawName ? collapseSpaces(String(rawName)) : '';
    return name ? `${tag} ${name}` : tag;
  }
  if (block.type === 'map') {
    const lat = item ? item.latitude : finiteNum(block.location?.latitude);
    const lon = item ? item.longitude : finiteNum(block.location?.longitude);
    return lat !== null && lon !== null ? `${tag} (${lat}, ${lon})` : tag;
  }
  return tag;
}

/** Extracts a media-bearing `RichBlock`, pushing deliverable items and returning its numbered placeholder. */
export function extractRichMediaBlock(block, state, depth) {
  state.hasMedia = true;
  const caption = extractBlockCaption(block.caption, state, depth + 1) || null;
  const item = buildMediaItem(block, state.mediaItems.length + 1, caption, state.activeGroupKey ?? null);
  if (item) state.mediaItems.push(item);
  const header = formatPlaceholderHeader(block, item);
  return caption ? `${header}\n${caption}` : header;
}

function getMediaIdentityKey(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.mediaType === 'map') return `map:${item.latitude},${item.longitude}`;
  return `${item.mediaType || 'other'}:${item.fileUniqueId || item.fileId || ''}`;
}

function hash32Hex(str, seed, multiplier) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, multiplier) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Computes a deterministic compact fingerprint over ordered type, unique ID/coords, spoiler, and caption. */
export function computeMediaFingerprint(mediaItems) {
  if (!Array.isArray(mediaItems) || mediaItems.length === 0) return '';
  const canonical = mediaItems
    .map((item) => {
      const id = item.mediaType === 'map' ? `${item.latitude},${item.longitude}` : item.fileUniqueId || item.fileId || '';
      return `${item.mediaType}\x1f${id}\x1f${item.hasSpoiler ? '1' : '0'}\x1f${item.caption ?? ''}`;
    })
    .join('\x1e');

  const h1 = hash32Hex(canonical, 0x811c9dc5, 0x01000193);
  const h2 = hash32Hex(canonical, 0x9e3779b1, 0x85ebca6b);
  return `v1:${mediaItems.length}:${h1}${h2}`;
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

/** Computes an order-preserving multiset diff matched by `(mediaType, fileUniqueId)` or map coords + counts. */
export function diffRichMediaItems(oldItems, newItems) {
  const prev = Array.isArray(oldItems) ? oldItems : [];
  const next = Array.isArray(newItems) ? newItems : [];
  const removed = filterUnmatched(prev, countByKey(next));
  const added = filterUnmatched(next, countByKey(prev));
  return { changed: removed.length > 0 || added.length > 0, removed, added };
}

/** Formats a concise summary line for rich media additions/removals in edit headers. */
export function formatRichMediaDiffSummary(diff) {
  if (!diff?.changed) return null;
  const parts = [];
  if (diff.removed?.length > 0) parts.push(`-${diff.removed.length} removed`);
  if (diff.added?.length > 0) parts.push(`+${diff.added.length} added`);
  return parts.length > 0 ? `📎 Media changed: ${parts.join(', ')}` : null;
}
