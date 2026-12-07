/**
 * Lossless ingest normalization, media preview trimming, official Bot API limit stats,
 * and deterministic key-sorted hashing primitives for `RichMessage`.
 *
 * Guarantees:
 * - Zero mutation of caller inputs (always clones touched structures).
 * - Zero CPU-heavy compression (linear single-pass operations).
 * - Preserves every semantic field and unknown future Bot API property verbatim.
 */

import {
  CURRENT_RICH_SCHEMA_VER,
  MAX_WALK_DEPTH,
  RICH_MEDIA_BLOCK_SPECS,
} from '../spec/registry.js';
import { upcastRichMessage } from '../spec/upcasters.js';
import {
  finiteNum,
  nonEmptyStr,
  utf8ByteLength,
  utf8CodePointLength,
} from './textUtil.js';
import { createWalkState, foldBlocks, positiveSpanOrOne } from './walk.js';

function finiteNonNeg(value) {
  const n = finiteNum(value);
  return n !== null && n >= 0 ? n : null;
}

/**
 * Selects the valid `PhotoSize` (`file_id` present) with the largest pixel area
 * (`width * height`), breaking ties by `file_size`, then highest array index.
 * Never mutates `photoList`.
 *
 * @param {unknown} photoList
 * @returns {object|null}
 */
export function pickLargestPhoto(photoList) {
  if (!Array.isArray(photoList) || photoList.length === 0) return null;

  let best = null;
  let bestArea = -1;
  let bestSize = -1;

  for (let i = 0; i < photoList.length; i += 1) {
    const candidate = photoList[i];
    if (!candidate || typeof candidate !== 'object' || !nonEmptyStr(candidate.file_id)) {
      continue;
    }
    const w = finiteNonNeg(candidate.width) ?? 0;
    const h = finiteNonNeg(candidate.height) ?? 0;
    const area = w * h;
    const size = finiteNonNeg(candidate.file_size) ?? -1;

    if (
      best === null ||
      area > bestArea ||
      (area === bestArea && size >= bestSize)
    ) {
      best = candidate;
      bestArea = area;
      bestSize = size;
    }
  }

  return best;
}

/**
 * Returns a shallow clone of a media object with un-resendable preview fields
 * (`thumbnail`, `thumb`, `cover`, `qualities`) omitted. Never mutates input.
 *
 * @param {unknown} mediaObj
 * @param {readonly string[]} trimKeys
 * @returns {unknown}
 */
export function trimMediaObject(mediaObj, trimKeys = []) {
  if (!mediaObj || typeof mediaObj !== 'object' || Array.isArray(mediaObj)) {
    return mediaObj;
  }
  const omit = new Set(trimKeys);
  const out = {};
  for (const key of Object.keys(mediaObj)) {
    if (omit.has(key)) continue;
    out[key] = mediaObj[key];
  }
  return out;
}

function trimBlocksRecursive(blocks, ancestors, depth) {
  if (!Array.isArray(blocks) || depth > MAX_WALK_DEPTH) return blocks;
  if (ancestors.has(blocks)) return blocks;
  ancestors.add(blocks);
  try {
    return blocks.map((block) => trimBlockRecursive(block, ancestors, depth + 1));
  } finally {
    ancestors.delete(blocks);
  }
}

function trimBlockRecursive(block, ancestors, depth) {
  if (!block || typeof block !== 'object' || depth > MAX_WALK_DEPTH) return block;
  if (ancestors.has(block)) return block;
  ancestors.add(block);
  try {
    const out = { ...block };
    const mediaSpec =
      typeof out.type === 'string' &&
      Object.prototype.hasOwnProperty.call(RICH_MEDIA_BLOCK_SPECS, out.type)
        ? RICH_MEDIA_BLOCK_SPECS[out.type]
        : null;

    if (mediaSpec) {
      if (mediaSpec.isPhotoArray && Array.isArray(out.photo)) {
        const largest = pickLargestPhoto(out.photo);
        out.photo = largest ? [{ ...largest }] : [];
      } else if (!mediaSpec.isMap && out[mediaSpec.field] && typeof out[mediaSpec.field] === 'object') {
        out[mediaSpec.field] = trimMediaObject(out[mediaSpec.field], mediaSpec.trimKeys);
      }
      return out;
    }

    if (Array.isArray(out.blocks)) {
      out.blocks = trimBlocksRecursive(out.blocks, ancestors, depth);
    }
    if (out.type === 'list' && Array.isArray(out.items)) {
      out.items = out.items.map((item) => {
        if (!item || typeof item !== 'object' || ancestors.has(item)) return item;
        const copy = { ...item };
        if (Array.isArray(item.blocks)) {
          copy.blocks = trimBlocksRecursive(item.blocks, ancestors, depth + 1);
        }
        return copy;
      });
    }
    return out;
  } finally {
    ancestors.delete(block);
  }
}

/**
 * Computes canonical Bot API Rich Message statistics aligned with Telegram's
 * official limits (32,768 UTF-8 chars, 500 blocks incl. list items & table rows,
 * 16 nesting levels, 50 media attachments, 20 table columns).
 *
 * @param {object|null|undefined} canonicalRich
 * @returns {{ blockCount: number, maxDepth: number, charCount: number, utf8Bytes: number, mediaCount: number, maxTableCols: number, warnings: Array<object> }}
 */
export function computeRichStats(canonicalRich) {
  if (!canonicalRich || typeof canonicalRich !== 'object' || !Array.isArray(canonicalRich.blocks)) {
    return {
      blockCount: 0,
      maxDepth: 0,
      charCount: 0,
      utf8Bytes: 0,
      mediaCount: 0,
      maxTableCols: 0,
      warnings: [],
    };
  }

  let blockCount = 0;
  let charCount = 0;
  let utf8Bytes = 0;
  let mediaCount = 0;
  let maxTableCols = 0;

  const addText = (str) => {
    if (typeof str !== 'string' || str.length === 0) return;
    charCount += utf8CodePointLength(str);
    utf8Bytes += utf8ByteLength(str);
  };

  const visitor = {
    empty: () => '',
    joinInline: () => '',
    joinBlocks: () => '',
    onString: (str) => {
      addText(str);
      return '';
    },
    onInline: (node, ctx) => {
      const { spec } = ctx;
      if (spec.childField && node[spec.childField] !== undefined) {
        ctx.recurseInline(node[spec.childField], spec.childField);
        return '';
      }
      if (node.type === 'button' && node.button) {
        ctx.recurseButton(node.button, 'button');
        return '';
      }
      if (node.type === 'custom_emoji') {
        addText(nonEmptyStr(node.alternative_text) ?? nonEmptyStr(node.text) ?? '');
        return '';
      }
      if (node.type === 'mathematical_expression') {
        addText(nonEmptyStr(node.expression) ?? nonEmptyStr(node.text) ?? '');
        return '';
      }
      return '';
    },
    onUnknownInline: (_node, ctx) => {
      for (const extra of ctx.extracted.extras) addText(extra.value);
      return '';
    },
    onBlock: (block, ctx) => {
      blockCount += 1;
      const { spec } = ctx;

      if (spec.kind === 'media') {
        mediaCount += 1;
      }

      if (Array.isArray(spec.inlineFields)) {
        for (const field of spec.inlineFields) {
          if (block[field] !== undefined) ctx.recurseInline(block[field], field);
        }
      }
      if (block.type === 'mathematical_expression') {
        if (typeof block.expression === 'string') {
          addText(block.expression);
        } else if (block.expression !== undefined) {
          ctx.recurseInline(block.expression, 'expression');
        }
      }
      if (spec.hasBlocks && Array.isArray(block.blocks)) {
        ctx.recurseBlocks(block.blocks, 'blocks');
      }
      if ((spec.hasCaption || spec.captionIsRichText) && block.caption !== undefined) {
        ctx.recurseCaption(block.caption, 'caption');
      }
      if (block.type === 'list' && Array.isArray(block.items)) {
        for (let i = 0; i < block.items.length; i += 1) {
          const item = block.items[i];
          if (!item || typeof item !== 'object') continue;
          blockCount += 1;
          if (typeof item.label === 'string') addText(item.label);
          if (Array.isArray(item.blocks)) {
            ctx.recurseBlocks(item.blocks, `items[${i}].blocks`, 1);
          }
        }
      }
      if (block.type === 'table' && Array.isArray(block.cells)) {
        for (let r = 0; r < block.cells.length; r += 1) {
          const row = block.cells[r];
          if (!Array.isArray(row)) continue;
          blockCount += 1;
          let rowCols = 0;
          for (let c = 0; c < row.length; c += 1) {
            const cell = row[c];
            if (!cell || typeof cell !== 'object') {
              rowCols += 1;
              continue;
            }
            rowCols += positiveSpanOrOne(cell.colspan);
            if (cell.text !== undefined) {
              ctx.recurseInline(cell.text, `cells[${r}][${c}].text`);
            }
          }
          if (rowCols > maxTableCols) maxTableCols = rowCols;
        }
      }
      if (block.type === 'buttons' && Array.isArray(block.buttons)) {
        for (let i = 0; i < block.buttons.length; i += 1) {
          if (block.buttons[i] && typeof block.buttons[i] === 'object') {
            ctx.recurseButton(block.buttons[i], `buttons[${i}]`);
          }
        }
      }
      return '';
    },
    onUnknownBlock: (_block, ctx) => {
      blockCount += 1;
      for (const extra of ctx.extracted.extras) addText(extra.value);
      return '';
    },
  };

  const state = createWalkState();
  foldBlocks(canonicalRich.blocks, visitor, state, 0, 'blocks');

  return {
    blockCount,
    maxDepth: state.maxDepthSeen,
    charCount,
    utf8Bytes,
    mediaCount,
    maxTableCols,
    warnings: state.warnings,
  };
}

/**
 * Upcasts and losslessly trims an incoming Bot API `RichMessage` without mutating
 * the input, returning `{ schemaVer, canonical, stats, warnings }`.
 *
 * @param {unknown} rawRich
 * @returns {{
 *   schemaVer: number,
 *   canonical: object,
 *   stats: { blockCount: number, maxDepth: number, charCount: number, utf8Bytes: number, mediaCount: number, maxTableCols: number },
 *   warnings: Array<object>,
 * }}
 */
export function normalizeRichMessage(rawRich) {
  const upcasted = upcastRichMessage(rawRich);
  if (!upcasted || !Array.isArray(upcasted.blocks)) {
    return {
      schemaVer: CURRENT_RICH_SCHEMA_VER,
      canonical: { blocks: [] },
      stats: {
        blockCount: 0,
        maxDepth: 0,
        charCount: 0,
        utf8Bytes: 0,
        mediaCount: 0,
        maxTableCols: 0,
      },
      warnings: [],
    };
  }

  const trimmed = {
    ...upcasted,
    blocks: trimBlocksRecursive(upcasted.blocks, new Set([upcasted]), 0),
  };

  const { warnings, ...stats } = computeRichStats(trimmed);
  return {
    schemaVer: CURRENT_RICH_SCHEMA_VER,
    canonical: trimmed,
    stats,
    warnings,
  };
}

function stableSerializeNode(value, ancestors, depth) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (t === 'string') return JSON.stringify(value);
  if (t !== 'object') return 'null';

  if (depth > MAX_WALK_DEPTH) return '"[MAX_DEPTH]"';
  if (ancestors.has(value)) return '"[CYCLE]"';

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items = [];
      for (let i = 0; i < value.length; i += 1) {
        const el = value[i];
        items.push(
          el === undefined || typeof el === 'function' || typeof el === 'symbol'
            ? 'null'
            : stableSerializeNode(el, ancestors, depth + 1)
        );
      }
      return `[${items.join(',')}]`;
    }

    const keys = Object.keys(value).sort();
    const pairs = [];
    for (const key of keys) {
      const prop = value[key];
      if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') {
        continue;
      }
      pairs.push(`${JSON.stringify(key)}:${stableSerializeNode(prop, ancestors, depth + 1)}`);
    }
    return `{${pairs.join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Deterministic, key-sorted, cycle-safe JSON serializer for canonical hashing.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function stableJsonStringify(value) {
  return stableSerializeNode(value, new Set(), 0);
}

function hash32Hex(str, seed, multiplier) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, multiplier) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * Pure-JS 64-bit deterministic hex hash (two independent 32-bit FNV/Murmur lanes).
 * Matches legacy `computeMediaFingerprint` hash lanes for backwards compatibility.
 *
 * @param {string} str
 * @returns {string}
 */
export function hash64Hex(str) {
  const s = typeof str === 'string' ? str : String(str ?? '');
  const h1 = hash32Hex(s, 0x811c9dc5, 0x01000193);
  const h2 = hash32Hex(s, 0x9e3779b1, 0x85ebca6b);
  return `${h1}${h2}`;
}

/**
 * Pure-JS 128-bit deterministic hex hash (four independent 32-bit mixing lanes).
 *
 * @param {string} str
 * @returns {string}
 */
export function hash128Hex(str) {
  const s = typeof str === 'string' ? str : String(str ?? '');
  const h1 = hash32Hex(s, 0x811c9dc5, 0x01000193);
  const h2 = hash32Hex(s, 0x9e3779b1, 0x85ebca6b);
  const h3 = hash32Hex(s, 0xc2b2ae35, 0x27d4eb2f);
  const h4 = hash32Hex(s, 0x165667b1, 0x9e3779b9);
  return `${h1}${h2}${h3}${h4}`;
}
