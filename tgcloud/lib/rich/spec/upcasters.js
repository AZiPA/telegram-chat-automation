/**
 * Pure, non-mutating schema upcasters converting historical/legacy Bot API shapes
 * into canonical Bot API 10.5 (`schemaVer = 2`) structures so archived pre-4A rows
 * and newly ingested rows share one uniform shape without destructive DB backfills.
 *
 * Handles:
 * - `RichBlockExpandableBlockQuotation`: legacy `text` (pre-Nov-22, 2026 / Bot API 10.5) -> `blocks`
 * - `RichBlockSectionHeading`: legacy `level` -> `size` (clamped 1..6)
 * - `RichBlockPreformatted`: legacy `type: 'code'` -> `type: 'pre'`, legacy `code` -> `text`
 * - `RichBlockDivider`: legacy `type: 'hr'` -> `type: 'divider'`
 * - `RichTextCode`: legacy `type: 'fixed'` -> `type: 'code'`
 * - Legacy TDLib `RichText` `{ type: 'concat', texts: [...] }` -> flat `Array<RichText>`
 * - Legacy `RichBlockListItem`: `text` -> `blocks`
 * - Preserves cyclic inputs safely without mutating caller objects.
 */

import { MAX_WALK_DEPTH, getRichBlockSpec, getRichTextSpec } from './registry.js';

function clampHeadingSize(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(6, Math.max(1, Math.floor(value)));
}

function upcastButton(btn, ancestors, depth) {
  if (depth > MAX_WALK_DEPTH || !btn || typeof btn !== 'object') return btn;
  if (ancestors.has(btn)) return btn;
  ancestors.add(btn);
  try {
    const out = { ...btn };
    if (btn.text !== undefined) {
      out.text = upcastInlineNode(btn.text, ancestors, depth + 1);
    }
    return out;
  } finally {
    ancestors.delete(btn);
  }
}

function upcastCaption(caption, ancestors, depth) {
  if (depth > MAX_WALK_DEPTH || caption === null || caption === undefined) return caption;
  if (typeof caption === 'string' || Array.isArray(caption)) {
    return upcastInlineNode(caption, ancestors, depth + 1);
  }
  if (typeof caption !== 'object') return caption;
  if (ancestors.has(caption)) return caption;
  if (typeof caption.type === 'string') {
    return upcastInlineNode(caption, ancestors, depth + 1);
  }
  ancestors.add(caption);
  try {
    const out = { ...caption };
    if (caption.text !== undefined) {
      out.text = upcastInlineNode(caption.text, ancestors, depth + 1);
    }
    if (caption.credit !== undefined) {
      out.credit = upcastInlineNode(caption.credit, ancestors, depth + 1);
    }
    return out;
  } finally {
    ancestors.delete(caption);
  }
}

function upcastInlineArray(list, ancestors, depth) {
  const flat = [];
  for (const item of list) {
    const up = upcastInlineNode(item, ancestors, depth + 1);
    if (Array.isArray(up)) {
      for (const nested of up) flat.push(nested);
    } else if (up !== undefined) {
      flat.push(up);
    }
  }
  return flat;
}

function upcastInlineNode(node, ancestors, depth) {
  if (depth > MAX_WALK_DEPTH || node === null || node === undefined) return node;
  if (typeof node !== 'object') return node;
  if (ancestors.has(node)) return node;

  ancestors.add(node);
  try {
    if (Array.isArray(node)) {
      return upcastInlineArray(node, ancestors, depth);
    }

    if (node.type === 'concat') {
      if (Array.isArray(node.texts)) {
        return upcastInlineArray(node.texts, ancestors, depth);
      }
      if (node.text !== undefined) {
        return upcastInlineNode(node.text, ancestors, depth + 1);
      }
      return [];
    }

    const out = { ...node };
    if (out.type === 'fixed') {
      out.type = 'code';
    }

    const spec = getRichTextSpec(out.type);
    if (spec) {
      if (spec.childField && out[spec.childField] !== undefined) {
        out[spec.childField] = upcastInlineNode(out[spec.childField], ancestors, depth + 1);
      }
      if (out.type === 'button' && out.button && typeof out.button === 'object') {
        out.button = upcastButton(out.button, ancestors, depth + 1);
      }
      if (out.type === 'ton_address' && out.address === undefined && typeof out.ton_address === 'string') {
        out.address = out.ton_address;
        delete out.ton_address;
      }
      return out;
    }

    // Unknown future inline type: preserve all fields, recursively upcast known nested keys if present.
    if (out.text !== undefined && typeof out.text === 'object') {
      out.text = upcastInlineNode(out.text, ancestors, depth + 1);
    }
    if (Array.isArray(out.texts)) {
      out.texts = upcastInlineArray(out.texts, ancestors, depth);
    }
    return out;
  } finally {
    ancestors.delete(node);
  }
}

function upcastListItem(item, ancestors, depth) {
  if (depth > MAX_WALK_DEPTH || !item || typeof item !== 'object') return item;
  if (ancestors.has(item)) return item;
  ancestors.add(item);
  try {
    const out = { ...item };
    const blocks = Array.isArray(item.blocks)
      ? item.blocks.map((b) => upcastBlockNode(b, ancestors, depth + 1))
      : [];
    if (item.text !== undefined) {
      blocks.push({
        type: 'paragraph',
        text: upcastInlineNode(item.text, ancestors, depth + 1),
      });
      delete out.text;
    }
    if (Array.isArray(item.blocks) || item.text !== undefined) {
      out.blocks = blocks;
    }
    return out;
  } finally {
    ancestors.delete(item);
  }
}

function upcastTableCells(cells, ancestors, depth) {
  if (!Array.isArray(cells)) return cells;
  return cells.map((row) => {
    if (!Array.isArray(row)) return row;
    return row.map((cell) => {
      if (!cell || typeof cell !== 'object' || ancestors.has(cell)) return cell;
      ancestors.add(cell);
      try {
        const out = { ...cell };
        if (cell.text !== undefined) {
          out.text = upcastInlineNode(cell.text, ancestors, depth + 1);
        }
        return out;
      } finally {
        ancestors.delete(cell);
      }
    });
  });
}

function upcastBlockNode(block, ancestors, depth) {
  if (depth > MAX_WALK_DEPTH || !block || typeof block !== 'object') return block;
  if (ancestors.has(block)) return block;

  ancestors.add(block);
  try {
    const out = { ...block };

    if (out.type === 'code') {
      out.type = 'pre';
    } else if (out.type === 'hr') {
      out.type = 'divider';
    }

    if (out.type === 'pre' && out.text === undefined && out.code !== undefined) {
      out.text = out.code;
      delete out.code;
    }

    if (out.type === 'heading') {
      const explicitSize = clampHeadingSize(out.size);
      const legacyLevel = clampHeadingSize(out.level);
      if (explicitSize !== null) {
        out.size = explicitSize;
      } else if (legacyLevel !== null) {
        out.size = legacyLevel;
      }
      if ('level' in out) {
        delete out.level;
      }
    }

    if (out.type === 'expandable_blockquote' || out.type === 'blockquote') {
      const nextBlocks = Array.isArray(out.blocks)
        ? out.blocks.map((b) => upcastBlockNode(b, ancestors, depth + 1))
        : [];
      if (out.text !== undefined) {
        nextBlocks.push({
          type: 'paragraph',
          text: upcastInlineNode(out.text, ancestors, depth + 1),
        });
        delete out.text;
      }
      out.blocks = nextBlocks;
      if (out.credit !== undefined) {
        out.credit = upcastInlineNode(out.credit, ancestors, depth + 1);
      }
      return out;
    }

    const spec = getRichBlockSpec(out.type);
    if (spec) {
      if (Array.isArray(spec.inlineFields)) {
        for (const field of spec.inlineFields) {
          if (out[field] !== undefined) {
            out[field] = upcastInlineNode(out[field], ancestors, depth + 1);
          }
        }
      }
      if (spec.hasBlocks && Array.isArray(out.blocks)) {
        out.blocks = out.blocks.map((b) => upcastBlockNode(b, ancestors, depth + 1));
      }
      if (spec.hasCaption && out.caption !== undefined) {
        out.caption = upcastCaption(out.caption, ancestors, depth + 1);
      }
      if (spec.captionIsRichText && out.caption !== undefined) {
        out.caption = upcastCaption(out.caption, ancestors, depth + 1);
      }
      if (out.type === 'list' && Array.isArray(out.items)) {
        out.items = out.items.map((item) => upcastListItem(item, ancestors, depth + 1));
      }
      if (out.type === 'table' && Array.isArray(out.cells)) {
        out.cells = upcastTableCells(out.cells, ancestors, depth + 1);
      }
      if (out.type === 'buttons' && Array.isArray(out.buttons)) {
        out.buttons = out.buttons.map((btn) => upcastButton(btn, ancestors, depth + 1));
      }
      if (
        out.type === 'mathematical_expression' &&
        out.expression === undefined &&
        out.text !== undefined
      ) {
        out.expression = out.text;
        delete out.text;
      }
      return out;
    }

    // Unknown future block type: preserve every property verbatim, upcasting recognized nested subtrees.
    if (out.text !== undefined && typeof out.text === 'object') {
      out.text = upcastInlineNode(out.text, ancestors, depth + 1);
    }
    if (Array.isArray(out.blocks)) {
      out.blocks = out.blocks.map((b) => upcastBlockNode(b, ancestors, depth + 1));
    }
    if (out.caption !== undefined && typeof out.caption === 'object') {
      out.caption = upcastCaption(out.caption, ancestors, depth + 1);
    }
    return out;
  } finally {
    ancestors.delete(block);
  }
}

/**
 * Non-mutating upcaster for a standalone `RichText` value (e.g. `TextQuote.rich_texts`).
 *
 * @param {unknown} richText
 * @returns {unknown}
 */
export function upcastRichText(richText) {
  return upcastInlineNode(richText, new Set(), 0);
}

/**
 * Non-mutating upcaster for a single `RichBlock`.
 *
 * @param {unknown} block
 * @returns {unknown}
 */
export function upcastRichBlock(block) {
  return upcastBlockNode(block, new Set(), 0);
}

/**
 * Non-mutating, idempotent upcaster for a full Bot API `RichMessage`.
 * Preserves unknown top-level fields while upgrading all `blocks` to canonical v2 shape.
 *
 * @param {unknown} rawRich
 * @returns {object|null}
 */
export function upcastRichMessage(rawRich) {
  if (!rawRich || typeof rawRich !== 'object' || Array.isArray(rawRich)) {
    return null;
  }
  const ancestors = new Set([rawRich]);
  const out = { ...rawRich };
  if (Array.isArray(rawRich.blocks)) {
    out.blocks = rawRich.blocks.map((block) => upcastBlockNode(block, ancestors, 0));
  }
  return out;
}
