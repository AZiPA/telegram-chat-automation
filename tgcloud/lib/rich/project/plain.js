/**
 * Pure flattened plain-text projection for Bot API 10.5 `RichMessage`, `RichText`,
 * and `RichBlockCaption` values. Driven strictly by `spec/registry.js` and `core/walk.js`.
 *
 * Emits 1-based numbered placeholders for deliverable media blocks (`[Photo #1]`,
 * `[Video #2] (spoiler)`, `[Document #3] file.pdf`, `[Map #4] (lat, lon)`).
 */

import { pickLargestPhoto } from '../core/normalize.js';
import {
  cleanMultilineText,
  collapseSpaces,
  finiteNum,
  nonEmptyStr,
  normalizeLineEndings,
} from '../core/textUtil.js';
import { createWalkState, foldBlocks, foldInline, walkCaption } from '../core/walk.js';
import { RICH_MEDIA_BLOCK_SPECS } from '../spec/registry.js';
import { upcastRichMessage, upcastRichText } from '../spec/upcasters.js';

function isDeliverableBlock(block) {
  if (!block || typeof block !== 'object') return false;
  const spec =
    typeof block.type === 'string' &&
    Object.prototype.hasOwnProperty.call(RICH_MEDIA_BLOCK_SPECS, block.type)
      ? RICH_MEDIA_BLOCK_SPECS[block.type]
      : null;
  if (!spec) return false;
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

function formatWithOptionalPrefix(raw, prefix) {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!prefix) return trimmed;
  return trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
}

function formatQuotation(bodyText, creditText) {
  const lines = [];
  if (bodyText) {
    for (const line of bodyText.split('\n')) {
      lines.push(line.length > 0 ? `> ${line}` : '>');
    }
  }
  if (creditText) {
    lines.push(`> — ${creditText}`);
  }
  return lines.join('\n');
}

function formatListItemPrefix(item, index) {
  if (item.has_checkbox) {
    return item.is_checked ? '[x]' : '[ ]';
  }
  if (typeof item.label === 'string' && item.label.trim().length > 0) {
    return item.label.trim();
  }
  const value = finiteNum(item.value);
  if (value !== null) {
    return `${value}.`;
  }
  if (
    item.type === '1' ||
    item.type === 'a' ||
    item.type === 'A' ||
    item.type === 'i' ||
    item.type === 'I'
  ) {
    return `${index + 1}.`;
  }
  return '•';
}

function formatPlainCaptionParts(cap) {
  if (!cap) return '';
  const main = cleanMultilineText(cap.text || '');
  const credit = cleanMultilineText(cap.credit || '');
  if (main && credit) return `${main} — ${credit}`;
  return main || credit;
}

function createPlainVisitor() {
  return {
    empty: () => '',
    joinInline: (parts) => parts.join(''),
    joinBlocks: (parts) => parts.filter(Boolean).join('\n\n'),
    onString: (str) => str,
    onButton: (_btn, { label }) => label,
    onInline: (node, ctx) => {
      const { spec } = ctx;
      if (node.type === 'anchor') return '';
      if (node.type === 'button') {
        return node.button ? ctx.recurseButton(node.button, 'button') : '';
      }
      if (node.type === 'custom_emoji') {
        return (
          nonEmptyStr(node.alternative_text) ??
          (node.text !== undefined ? ctx.recurseInline(node.text, 'text') : '')
        );
      }
      if (node.type === 'mathematical_expression') {
        return (
          nonEmptyStr(node.expression) ??
          (node.text !== undefined ? ctx.recurseInline(node.text, 'text') : '')
        );
      }

      const inner =
        spec.childField && node[spec.childField] !== undefined
          ? ctx.recurseInline(node[spec.childField], spec.childField)
          : '';
      if (inner) return inner;

      if (node.type === 'text_mention') {
        const user = node.user;
        if (user && typeof user === 'object') {
          const name = [nonEmptyStr(user.first_name), nonEmptyStr(user.last_name)]
            .filter(Boolean)
            .join(' ')
            .trim();
          if (name) return name;
          if (nonEmptyStr(user.username)) return formatWithOptionalPrefix(user.username, '@');
          if (finiteNum(user.id) !== null) return `tg://user?id=${user.id}`;
        }
        return '';
      }

      if (spec.targetField && typeof node[spec.targetField] === 'string') {
        return formatWithOptionalPrefix(node[spec.targetField], spec.prefix || '');
      }
      if (spec.fallbackTargetField && typeof node[spec.fallbackTargetField] === 'string') {
        return formatWithOptionalPrefix(node[spec.fallbackTargetField], spec.prefix || '');
      }
      return '';
    },
    onUnknownInline: (_node, ctx) => {
      const pieces = [
        ...ctx.extracted.renderedParts.filter(Boolean),
        ...ctx.extracted.extras.map((e) => e.value).filter(Boolean),
      ];
      return pieces.join(' ');
    },
    onBlock: (block, ctx) => {
      const { spec, state } = ctx;
      state.blockCount += 1;

      switch (block.type) {
        case 'anchor':
          return '';
        case 'divider':
          return '---';
        case 'paragraph':
        case 'heading':
        case 'footer':
        case 'thinking':
          return cleanMultilineText(ctx.recurseInline(block.text, 'text'));
        case 'pre':
          return normalizeLineEndings(ctx.recurseInline(block.text, 'text')).replace(
            /^\n+|\n+$/g,
            ''
          );
        case 'mathematical_expression':
          return cleanMultilineText(
            typeof block.expression === 'string'
              ? block.expression
              : ctx.recurseInline(block.expression, 'expression')
          );
        case 'list': {
          if (!Array.isArray(block.items) || block.items.length === 0) return '';
          const rendered = [];
          for (let i = 0; i < block.items.length; i += 1) {
            const item = block.items[i];
            if (!item || typeof item !== 'object') continue;
            let body = Array.isArray(item.blocks)
              ? ctx.recurseBlocks(item.blocks, `items[${i}].blocks`, 1)
              : '';
            if (!body && item.text !== undefined) {
              body = cleanMultilineText(ctx.recurseInline(item.text, `items[${i}].text`));
            }
            if (!body) continue;
            const prefix = formatListItemPrefix(item, i);
            const lines = body.split('\n');
            const out = [`${prefix} ${lines[0]}`];
            for (let j = 1; j < lines.length; j += 1) {
              out.push(lines[j].length > 0 ? `  ${lines[j]}` : '');
            }
            rendered.push(out.join('\n'));
          }
          return rendered.join('\n');
        }
        case 'blockquote':
        case 'expandable_blockquote':
        case 'pullquote': {
          const fromBlocks = Array.isArray(block.blocks)
            ? ctx.recurseBlocks(block.blocks, 'blocks')
            : '';
          const fromText =
            block.text !== undefined
              ? cleanMultilineText(ctx.recurseInline(block.text, 'text'))
              : '';
          const body = [fromBlocks, fromText].filter(Boolean).join('\n\n');
          const credit =
            block.credit !== undefined
              ? collapseSpaces(ctx.recurseInline(block.credit, 'credit'))
              : '';
          return formatQuotation(body, credit);
        }
        case 'table': {
          const rows = [];
          if (Array.isArray(block.cells)) {
            for (let r = 0; r < block.cells.length; r += 1) {
              const row = block.cells[r];
              if (!Array.isArray(row)) continue;
              const cellTexts = [];
              for (let c = 0; c < row.length; c += 1) {
                const cell = row[c];
                if (!cell || typeof cell !== 'object') continue;
                const txt = collapseSpaces(ctx.recurseInline(cell.text, `cells[${r}][${c}].text`));
                if (txt) cellTexts.push(txt);
              }
              if (cellTexts.length > 0) rows.push(cellTexts.join(' | '));
            }
          }
          const caption = formatPlainCaptionParts(ctx.recurseCaption(block.caption, 'caption'));
          return [caption, rows.join('\n')].filter(Boolean).join('\n');
        }
        case 'details': {
          const summary = cleanMultilineText(ctx.recurseInline(block.summary, 'summary'));
          const body = ctx.recurseBlocks(block.blocks, 'blocks');
          return [summary, body].filter(Boolean).join('\n');
        }
        case 'collage':
        case 'slideshow': {
          state.hasMedia = true;
          const inner = ctx.recurseBlocks(block.blocks, 'blocks');
          const caption = formatPlainCaptionParts(ctx.recurseCaption(block.caption, 'caption'));
          const combined = [inner, caption].filter(Boolean).join('\n');
          return combined || `[${spec.label}]`;
        }
        case 'buttons': {
          if (!Array.isArray(block.buttons)) return '';
          const labels = [];
          for (let i = 0; i < block.buttons.length; i += 1) {
            const btn = block.buttons[i];
            if (!btn || typeof btn !== 'object') continue;
            const label = collapseSpaces(ctx.recurseButton(btn, `buttons[${i}]`));
            if (label) labels.push(`[${label}]`);
          }
          return labels.join(' ');
        }
        default: {
          if (spec.kind === 'media') {
            state.hasMedia = true;
            const mediaSpec = spec.mediaSpec;
            const deliverable = isDeliverableBlock(block);
            let tag = `[${mediaSpec.label}]`;
            if (deliverable) {
              state.mediaIndex += 1;
              tag = `[${mediaSpec.label} #${state.mediaIndex}]`;
            }
            let header = tag;
            if (mediaSpec.hasSpoiler && block.has_spoiler === true) {
              header = `${tag} (spoiler)`;
            } else if (block.type === 'document') {
              const name = block.document?.file_name
                ? collapseSpaces(String(block.document.file_name))
                : '';
              if (name) header = `${tag} ${name}`;
            } else if (block.type === 'map') {
              const lat = finiteNum(block.location?.latitude);
              const lon = finiteNum(block.location?.longitude);
              if (lat !== null && lon !== null) header = `${tag} (${lat}, ${lon})`;
            }
            const caption = formatPlainCaptionParts(ctx.recurseCaption(block.caption, 'caption'));
            return caption ? `${header}\n${caption}` : header;
          }
          return '';
        }
      }
    },
    onUnknownBlock: (_block, ctx) => {
      ctx.state.blockCount += 1;
      const parts = [
        ...ctx.extracted.renderedParts.map((p) => cleanMultilineText(p)).filter(Boolean),
        ...ctx.extracted.extras.map((e) => e.value.trim()).filter(Boolean),
      ];
      return parts.join('\n');
    },
  };
}

/**
 * Projects a standalone `RichText` value into flattened plain text.
 *
 * @param {unknown} richText
 * @param {{ alreadyUpcast?: boolean }} [options={}]
 * @returns {string}
 */
export function projectInlinePlain(richText, options = {}) {
  const input = options.alreadyUpcast ? richText : upcastRichText(richText);
  const state = createWalkState({ blockCount: 0, hasMedia: false, mediaIndex: 0 });
  return foldInline(input, createPlainVisitor(), state, 0, 'text');
}

/**
 * Projects a `RichBlockCaption` (`{ text, credit }`) or inline `RichText` caption to plain text.
 *
 * @param {unknown} caption
 * @returns {string}
 */
export function projectCaptionPlain(caption) {
  if (caption === null || caption === undefined) return '';
  const state = createWalkState({ blockCount: 0, hasMedia: false, mediaIndex: 0 });
  const parts = walkCaption(caption, createPlainVisitor(), state, 0, 'caption');
  return formatPlainCaptionParts(parts);
}

/**
 * Projects a full `RichMessage` into flattened plain text suitable for search/preview indexing.
 *
 * @param {unknown} rawRich
 * @param {{ alreadyUpcast?: boolean }} [options={}]
 * @returns {{ text: string, blockCount: number, hasMedia: boolean, warnings: Array<object> }}
 */
export function projectRichPlain(rawRich, options = {}) {
  const canonical = options.alreadyUpcast ? rawRich : upcastRichMessage(rawRich);
  if (!canonical || typeof canonical !== 'object' || !Array.isArray(canonical.blocks)) {
    return { text: '', blockCount: 0, hasMedia: false, warnings: [] };
  }

  const state = createWalkState({ blockCount: 0, hasMedia: false, mediaIndex: 0 });
  const raw = foldBlocks(canonical.blocks, createPlainVisitor(), state, 0, 'blocks');
  const text = normalizeLineEndings(raw).replace(/\n{3,}/g, '\n\n').trim();
  return {
    text,
    blockCount: state.blockCount,
    hasMedia: state.hasMedia,
    warnings: state.warnings,
  };
}
