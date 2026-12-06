import {
  LABELS,
  MAX_DELETE_BATCH,
  formatTimestamp,
  getMediaTypeLabel,
  toTimestampMs,
} from '../config.js';
import {
  MAX_EXTRACT_DEPTH,
  cleanMultilineText,
  collapseSpaces,
  extractBlockCaption,
  extractRichText,
  normalizeLineEndings,
} from './extractText.js';
import { shouldUseExpandableQuote } from './formatBlocks.js';

const SAFE_URL_SCHEME_RE = /^(?:https?:\/\/|mailto:|tel:|tg:)/i;
const CLASSIC_MEDIA_TYPES = new Set([
  'photo',
  'video',
  'voice',
  'document',
  'audio',
  'animation',
  'video_note',
  'sticker',
]);
const RICH_MEDIA_LABELS = {
  photo: 'Photo',
  video: 'Video',
  animation: 'Animation',
  audio: 'Audio',
  voice_note: 'Voice Note',
  document: 'Document',
  map: 'Map',
};
const RICH_FILE_FIELDS = {
  video: 'video',
  animation: 'animation',
  audio: 'audio',
  voice_note: 'voice_note',
  document: 'document',
};

const nonEmptyStr = (v) => (typeof v === 'string' && v.length > 0 ? v : null);
const finiteNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function isRichRow(record) {
  return Boolean(record && (record.mediaType === 'rich_message' || record.extra?.isRichMessage));
}

function isTextLike(record) {
  return Boolean(record && (record.mediaType === 'text' || record.mediaType === 'rich_message'));
}

function getEffectiveType(record) {
  if (!record || typeof record !== 'object') return 'other';
  return isRichRow(record) ? 'rich_message' : record.mediaType || 'other';
}

function normalizeSafeUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return SAFE_URL_SCHEME_RE.test(trimmed) ? trimmed : null;
}

function longestBacktickRun(str) {
  let maxRun = 0;
  const matches = str.match(/`+/g);
  if (!matches) return 0;
  for (const m of matches) {
    if (m.length > maxRun) maxRun = m.length;
  }
  return maxRun;
}

/**
 * Returns a dynamic backtick fence guaranteed longer than any contiguous backtick run
 * inside `codeText` (minimum 3 backticks).
 *
 * @param {unknown} codeText
 * @returns {string}
 */
export function buildMarkdownFence(codeText) {
  const str = codeText === null || codeText === undefined ? '' : String(codeText);
  return '`'.repeat(Math.max(3, longestBacktickRun(str) + 1));
}

function formatInlineCodeMarkdown(raw) {
  const str = raw === null || raw === undefined ? '' : String(raw);
  if (str.length === 0) return '';
  const delim = '`'.repeat(longestBacktickRun(str) + 1);
  const needsPad = str.startsWith('`') || str.endsWith('`') || (/^\s/.test(str) && /\s$/.test(str) && str.trim().length > 0);
  return needsPad ? `${delim} ${str} ${delim}` : `${delim}${str}${delim}`;
}

function sanitizeCodeLanguage(lang) {
  if (typeof lang !== 'string') return '';
  return lang.trim().replace(/[^A-Za-z0-9_+#.-]/g, '');
}

function escapeTableCell(text) {
  return normalizeLineEndings(String(text ?? ''))
    .replace(/\|/g, '\\|')
    .replace(/\n+/g, '<br>')
    .trim();
}

function lookupMediaIndex(mediaIndexByRowId, rowId) {
  if (!mediaIndexByRowId || rowId == null) return null;
  if (mediaIndexByRowId instanceof Map) {
    const v = mediaIndexByRowId.get(rowId);
    return typeof v === 'number' ? v : null;
  }
  if (typeof mediaIndexByRowId === 'object') {
    const v = mediaIndexByRowId[rowId] ?? mediaIndexByRowId[String(rowId)];
    return typeof v === 'number' ? v : null;
  }
  return null;
}

/**
 * Formats a `messages.extra.viaBot` object (`{ id, username, firstName }`) into a readable label.
 *
 * @param {object|null|undefined} viaBot
 * @returns {string|null}
 */
export function formatViaBot(viaBot) {
  if (!viaBot || typeof viaBot !== 'object') return null;
  const username =
    typeof viaBot.username === 'string' && viaBot.username.trim().length > 0
      ? `@${viaBot.username.trim().replace(/^@/, '')}`
      : null;
  const firstName =
    typeof viaBot.firstName === 'string' && viaBot.firstName.trim().length > 0
      ? viaBot.firstName.trim()
      : null;
  const id = typeof viaBot.id === 'number' && Number.isSafeInteger(viaBot.id) ? viaBot.id : null;

  if (firstName && username) return `${firstName} (${username})`;
  if (username) return id !== null ? `${username} [${id}]` : username;
  if (firstName) return id !== null ? `${firstName} [${id}]` : firstName;
  if (id !== null) return `Bot [${id}]`;
  return null;
}

/**
 * Builds privacy-safe ASCII filenames containing zero sender/chat names or message text.
 *
 * @param {'delete'|'edit'|'unarchived_edit'|'batch'} kind
 * @param {{ messageId?: number|string, deletedAt?: unknown }} [meta={}]
 * @returns {string}
 */
export function buildMarkdownFilename(kind, meta = {}) {
  if (kind === 'batch') {
    const ms = toTimestampMs(meta.deletedAt);
    if (ms !== null && ms > 0) {
      const d = new Date(ms);
      const pad = (n) => String(n).padStart(2, '0');
      const stamp =
        `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-` +
        `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
      return `deleted-batch-${stamp}.md`;
    }
    return 'deleted-batch-unknown.md';
  }

  const rawId = meta.messageId;
  const safeId =
    typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0
      ? String(rawId)
      : typeof rawId === 'string' && /^[1-9]\d{0,15}$/.test(rawId)
        ? rawId
        : 'unknown';

  if (kind === 'edit' || kind === 'unarchived_edit') {
    return `edited-msg-${safeId}.md`;
  }
  return `deleted-msg-${safeId}.md`;
}

/**
 * Evaluates whether a `📄 .md` inline button should be attached based on the live
 * `markdownButton` setting (`'smart' | 'always' | 'off'`).
 * Never attaches when `context.deliveredAsMarkdown === true`.
 * For archived edits under `'smart'`, checks per-side (`oldText` OR `newText`).
 *
 * @param {'smart'|'always'|'off'|string} setting
 * @param {{
 *   kind: 'delete'|'edit'|'unarchived_edit'|'batch',
 *   deliveredAsMarkdown?: boolean,
 *   claimedCount?: number,
 *   isRichMessage?: boolean,
 *   text?: string|null,
 *   oldText?: string|null,
 *   newText?: string|null,
 * }} context
 * @returns {boolean}
 */
export function shouldAttachMarkdownButton(setting, context = {}) {
  if (context?.deliveredAsMarkdown === true) return false;
  if (setting === 'off') return false;
  if (setting === 'always') return true;

  // Default / 'smart'
  if (context?.kind === 'batch') {
    return (Number(context.claimedCount) || 0) >= 2;
  }
  if (context?.isRichMessage === true) return true;
  if (context?.kind === 'edit') {
    return (
      shouldUseExpandableQuote(context.oldText ?? '') ||
      shouldUseExpandableQuote(context.newText ?? '')
    );
  }
  return shouldUseExpandableQuote(context?.text ?? '');
}

function hasDeliverableRichMedia(block) {
  if (block.type === 'photo') {
    if (!Array.isArray(block.photo)) return false;
    return block.photo.some((p) => p && typeof p === 'object' && nonEmptyStr(p.file_id));
  }
  if (block.type === 'map') {
    return (
      finiteNum(block.location?.latitude) !== null &&
      finiteNum(block.location?.longitude) !== null
    );
  }
  const field = RICH_FILE_FIELDS[block.type];
  if (!field) return false;
  return Boolean(block[field] && nonEmptyStr(block[field].file_id));
}

function richTextToMarkdown(node, state, depth) {
  if (depth > MAX_EXTRACT_DEPTH || node === null || node === undefined) return '';
  if (typeof node === 'string') return normalizeLineEndings(node);
  if (typeof node !== 'object') return '';

  if (state.ancestors.has(node)) return '';
  state.ancestors.add(node);

  try {
    if (Array.isArray(node)) {
      return node.map((item) => richTextToMarkdown(item, state, depth + 1)).join('');
    }

    switch (node.type) {
      case 'anchor':
        return '';
      case 'concat':
        return richTextToMarkdown(node.texts, state, depth + 1);
      case 'bold': {
        const inner = richTextToMarkdown(node.text, state, depth + 1);
        return inner ? `**${inner}**` : '';
      }
      case 'italic': {
        const inner = richTextToMarkdown(node.text, state, depth + 1);
        return inner ? `*${inner}*` : '';
      }
      case 'underline': {
        const inner = richTextToMarkdown(node.text, state, depth + 1);
        return inner ? `<u>${inner}</u>` : '';
      }
      case 'strikethrough': {
        const inner = richTextToMarkdown(node.text, state, depth + 1);
        return inner ? `~~${inner}~~` : '';
      }
      case 'fixed':
      case 'code': {
        const raw = normalizeLineEndings(extractRichText(node.text, state, depth + 1));
        return formatInlineCodeMarkdown(raw);
      }
      case 'spoiler': {
        const inner = richTextToMarkdown(node.text, state, depth + 1);
        return inner ? `||${inner}||` : '';
      }
      case 'subscript': {
        const inner = richTextToMarkdown(node.text, state, depth + 1);
        return inner ? `<sub>${inner}</sub>` : '';
      }
      case 'superscript': {
        const inner = richTextToMarkdown(node.text, state, depth + 1);
        return inner ? `<sup>${inner}</sup>` : '';
      }
      case 'url': {
        const label = richTextToMarkdown(node.text, state, depth + 1).trim();
        const safeUrl = normalizeSafeUrl(node.url);
        if (!safeUrl) return label;
        if (!label || label === safeUrl) return safeUrl;
        return `[${label.replace(/\]/g, '\\]')}](${safeUrl})`;
      }
      case 'email_address': {
        const label = richTextToMarkdown(node.text, state, depth + 1).trim();
        const addr = nonEmptyStr(node.email_address)?.trim() || '';
        if (!addr) return label;
        return label && label !== addr ? `[${label}](mailto:${addr})` : addr;
      }
      case 'mention': {
        const label = richTextToMarkdown(node.text, state, depth + 1).trim();
        if (label) return label;
        const uname = nonEmptyStr(node.username)?.trim();
        return uname ? (uname.startsWith('@') ? uname : `@${uname}`) : '';
      }
      case 'custom_emoji':
        return (
          extractRichText(node.alternative_text, state, depth + 1) ||
          extractRichText(node.text, state, depth + 1)
        );
      case 'mathematical_expression': {
        const expr = (
          extractRichText(node.expression, state, depth + 1) ||
          extractRichText(node.text, state, depth + 1)
        ).trim();
        return expr ? `$${expr}$` : '';
      }
      case 'date_time': {
        const unix = finiteNum(node.unix_time);
        if (unix !== null && unix > 0) return formatTimestamp(unix);
        return richTextToMarkdown(node.text, state, depth + 1);
      }
      case 'button':
        return node.button ? richTextToMarkdown(node.button.text, state, depth + 1) : '';
      default:
        return normalizeLineEndings(extractRichText(node, state, depth + 1));
    }
  } finally {
    state.ancestors.delete(node);
  }
}

function renderListItemPrefixMd(item, index) {
  if (item.has_checkbox) {
    return item.is_checked ? '- [x]' : '- [ ]';
  }
  if (typeof item.label === 'string' && item.label.trim().length > 0) {
    return `- **${item.label.trim()}**`;
  }
  if (typeof item.value === 'number' && Number.isFinite(item.value)) {
    return `${item.value}.`;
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
  return '-';
}

function renderListBlockMd(block, state, depth) {
  if (!Array.isArray(block.items) || block.items.length === 0) return '';
  const rendered = [];

  for (let i = 0; i < block.items.length; i += 1) {
    const item = block.items[i];
    if (!item || typeof item !== 'object') continue;

    let body = Array.isArray(item.blocks)
      ? renderRichBlocksMd(item.blocks, state, depth + 1)
      : '';
    if (!body && item.text !== undefined) {
      body = cleanMultilineText(richTextToMarkdown(item.text, state, depth + 1));
    }
    if (!body) continue;

    const prefix = renderListItemPrefixMd(item, i);
    const indent = prefix.endsWith('.') ? '   ' : '  ';
    const lines = body.split('\n');
    const out = [`${prefix} ${lines[0]}`];
    for (let j = 1; j < lines.length; j += 1) {
      out.push(lines[j].length > 0 ? `${indent}${lines[j]}` : '');
    }
    rendered.push(out.join('\n'));
  }

  return rendered.join('\n');
}

function renderTableAlignToken(align) {
  if (align === 'center') return ':---:';
  if (align === 'right') return '---:';
  if (align === 'left') return ':---';
  return '---';
}

function renderTableBlockMd(block, state, depth) {
  const rows = [];
  const aligns = [];
  let maxCols = 0;

  if (Array.isArray(block.cells)) {
    for (let r = 0; r < block.cells.length; r += 1) {
      const row = block.cells[r];
      if (!Array.isArray(row)) continue;
      const renderedCells = [];
      for (let c = 0; c < row.length; c += 1) {
        const cell = row[c];
        if (!cell || typeof cell !== 'object') {
          renderedCells.push('');
          continue;
        }
        const cellMd = escapeTableCell(richTextToMarkdown(cell.text, state, depth + 1));
        renderedCells.push(cellMd);
        if (r === 0 && typeof cell.align === 'string') {
          aligns[c] = cell.align;
        }
      }
      if (renderedCells.length > 0) {
        maxCols = Math.max(maxCols, renderedCells.length);
        rows.push(renderedCells);
      }
    }
  }

  const parts = [];
  const caption = extractBlockCaption(block.caption, state, depth + 1);
  if (caption) parts.push(`*${caption}*`);

  if (rows.length > 0 && maxCols > 0) {
    const padRow = (cells) => {
      const padded = [...cells];
      while (padded.length < maxCols) padded.push('');
      return `| ${padded.map((c) => c || ' ').join(' | ')} |`;
    };
    const sep = `| ${Array.from({ length: maxCols }, (_, c) => renderTableAlignToken(aligns[c])).join(' | ')} |`;
    parts.push([padRow(rows[0]), sep, ...rows.slice(1).map(padRow)].join('\n'));
  }

  return parts.join('\n\n');
}

function renderMediaBlockMd(block, state, depth) {
  const label = RICH_MEDIA_LABELS[block.type] || 'Media';
  const deliverable = hasDeliverableRichMedia(block);
  let tag = `[${label}]`;
  if (deliverable) {
    state.mediaIndex += 1;
    tag = `[${label} #${state.mediaIndex}]`;
  }

  let header = tag;
  if (block.has_spoiler && (block.type === 'photo' || block.type === 'video' || block.type === 'animation')) {
    header = `${tag} (spoiler)`;
  } else if (block.type === 'document') {
    const name = block.document?.file_name ? collapseSpaces(String(block.document.file_name)) : '';
    if (name) header = `${tag} ${name}`;
  } else if (block.type === 'map') {
    const lat = finiteNum(block.location?.latitude);
    const lon = finiteNum(block.location?.longitude);
    if (lat !== null && lon !== null) header = `${tag} (${lat}, ${lon})`;
  }

  const caption = extractBlockCaption(block.caption, state, depth + 1);
  return caption ? `${header}\n> ${caption.split('\n').join('\n> ')}` : header;
}

function formatBlockquoteMd(body, credit) {
  const lines = [];
  if (body) {
    for (const line of body.split('\n')) {
      lines.push(line.length > 0 ? `> ${line}` : '>');
    }
  }
  if (credit) {
    lines.push(`> — ${credit}`);
  }
  return lines.join('\n');
}

function renderRichBlockMd(block, state, depth) {
  if (depth > MAX_EXTRACT_DEPTH || !block || typeof block !== 'object') return '';
  if (state.ancestors.has(block)) return '';
  state.ancestors.add(block);

  try {
    switch (block.type) {
      case 'anchor':
        return '';
      case 'divider':
        return '---';
      case 'heading': {
        const text = collapseSpaces(richTextToMarkdown(block.text, state, depth + 1));
        if (!text) return '';
        const rawLevel = finiteNum(block.level);
        const level = rawLevel !== null ? Math.min(6, Math.max(1, Math.floor(rawLevel))) : 2;
        return `${'#'.repeat(level)} ${text}`;
      }
      case 'paragraph':
        return cleanMultilineText(richTextToMarkdown(block.text, state, depth + 1));
      case 'footer': {
        const text = cleanMultilineText(richTextToMarkdown(block.text, state, depth + 1));
        return text ? `*${text}*` : '';
      }
      case 'thinking': {
        const text = cleanMultilineText(richTextToMarkdown(block.text, state, depth + 1));
        return text ? formatBlockquoteMd(`*Thinking:*\n${text}`, '') : '';
      }
      case 'pre':
      case 'code': {
        const raw = normalizeLineEndings(
          extractRichText(block.text ?? block.code, state, depth + 1)
        ).replace(/^\n+|\n+$/g, '');
        const fence = buildMarkdownFence(raw);
        const lang = sanitizeCodeLanguage(block.language);
        return raw.length > 0 ? `${fence}${lang}\n${raw}\n${fence}` : `${fence}${lang}\n${fence}`;
      }
      case 'mathematical_expression': {
        const expr = cleanMultilineText(
          extractRichText(block.expression ?? block.text, state, depth + 1)
        );
        return expr ? `$$\n${expr}\n$$` : '';
      }
      case 'list':
        return renderListBlockMd(block, state, depth);
      case 'table':
        return renderTableBlockMd(block, state, depth);
      case 'blockquote':
      case 'expandable_blockquote':
      case 'pullquote': {
        const fromBlocks = Array.isArray(block.blocks)
          ? renderRichBlocksMd(block.blocks, state, depth + 1)
          : '';
        const fromText =
          block.text !== undefined
            ? cleanMultilineText(richTextToMarkdown(block.text, state, depth + 1))
            : '';
        const body = [fromBlocks, fromText].filter(Boolean).join('\n\n');
        const credit =
          block.credit !== undefined
            ? collapseSpaces(richTextToMarkdown(block.credit, state, depth + 1))
            : '';
        return formatBlockquoteMd(body, credit);
      }
      case 'details': {
        const summary = collapseSpaces(richTextToMarkdown(block.summary, state, depth + 1));
        const body = renderRichBlocksMd(block.blocks, state, depth + 1);
        if (!summary && !body) return '';
        const safeSummary = (summary || 'Details')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
        return body
          ? `<details>\n<summary>${safeSummary}</summary>\n\n${body}\n\n</details>`
          : `<details>\n<summary>${safeSummary}</summary>\n</details>`;
      }
      case 'collage':
      case 'slideshow': {
        const kindLabel = block.type === 'collage' ? '[Collage]' : '[Slideshow]';
        const inner = renderRichBlocksMd(block.blocks, state, depth + 1);
        const caption = extractBlockCaption(block.caption, state, depth + 1);
        const parts = [`*${kindLabel}*`];
        if (inner) parts.push(inner);
        if (caption) parts.push(`> ${caption.split('\n').join('\n> ')}`);
        return parts.join('\n\n');
      }
      case 'photo':
      case 'video':
      case 'audio':
      case 'voice_note':
      case 'animation':
      case 'document':
      case 'map':
        return renderMediaBlockMd(block, state, depth);
      case 'buttons': {
        if (!Array.isArray(block.buttons)) return '';
        const labels = block.buttons
          .map((btn) => (btn ? collapseSpaces(extractRichText(btn.text, state, depth + 1)) : ''))
          .filter(Boolean)
          .map((label) => `[${label}]`);
        return labels.join(' ');
      }
      default: {
        const fallbackParts = [];
        if (block.text !== undefined) {
          fallbackParts.push(cleanMultilineText(richTextToMarkdown(block.text, state, depth + 1)));
        }
        if (block.expression !== undefined) {
          fallbackParts.push(
            cleanMultilineText(extractRichText(block.expression, state, depth + 1))
          );
        }
        if (Array.isArray(block.blocks)) {
          fallbackParts.push(renderRichBlocksMd(block.blocks, state, depth + 1));
        }
        if (block.caption !== undefined) {
          fallbackParts.push(extractBlockCaption(block.caption, state, depth + 1));
        }
        return fallbackParts.filter(Boolean).join('\n\n');
      }
    }
  } finally {
    state.ancestors.delete(block);
  }
}

function renderRichBlocksMd(blocks, state, depth) {
  if (depth > MAX_EXTRACT_DEPTH || !Array.isArray(blocks) || blocks.length === 0) return '';
  const parts = [];
  for (const block of blocks) {
    const rendered = renderRichBlockMd(block, state, depth);
    if (rendered) parts.push(rendered);
  }
  return parts.join('\n\n');
}

/**
 * Converts a preserved Bot API `RichMessage` (`rawRich`) into clean, readable Markdown
 * with dynamic code fences (supporting both `pre` and `code` blocks), GFM tables, nested
 * lists, `<details>`, collage/slideshow containers, and numbered media placeholders.
 * Preserves Unicode/Persian prose verbatim without over-escaping punctuation.
 *
 * @param {object|null|undefined} rawRich
 * @returns {string}
 */
export function richMessageToMarkdown(rawRich) {
  if (!rawRich || typeof rawRich !== 'object' || !Array.isArray(rawRich.blocks)) return '';
  const state = { mediaIndex: 0, ancestors: new Set() };
  const rendered = renderRichBlocksMd(rawRich.blocks, state, 0);
  return normalizeLineEndings(rendered).replace(/\n{3,}/g, '\n\n').trim();
}

function renderRecordBodyMarkdown(record, rawRich, mediaIndex = null) {
  if (rawRich && typeof rawRich === 'object' && Array.isArray(rawRich.blocks)) {
    const md = richMessageToMarkdown(rawRich);
    if (md.length > 0) return md;
  }

  if (isTextLike(record)) {
    const txt = typeof record.text === 'string' ? normalizeLineEndings(record.text) : '';
    return txt.length > 0 ? txt : `*${LABELS.emptyText}*`;
  }

  if (CLASSIC_MEDIA_TYPES.has(record?.mediaType)) {
    const label = getMediaTypeLabel(record.mediaType);
    const idxPart = typeof mediaIndex === 'number' ? ` #${mediaIndex}` : '';
    const unavail = !record.fileId ? ' — unavailable' : '';
    const docName =
      record.mediaType === 'document' && typeof record.fileName === 'string' && record.fileName.trim()
        ? `: ${record.fileName.trim()}`
        : '';
    const albumTag = record.mediaGroupId ? ' (album)' : '';
    const tag = `[${label}${idxPart}${docName}${unavail}]${albumTag}`;
    const cap = typeof record.caption === 'string' ? normalizeLineEndings(record.caption) : '';
    return cap.length > 0 ? `${tag}\n\n${cap}` : tag;
  }

  if (record?.mediaType === 'view_once_placeholder') {
    const cap = typeof record.caption === 'string' ? normalizeLineEndings(record.caption) : '';
    return cap.length > 0
      ? `${LABELS.viewOnceUnavailable}\n\n${cap}`
      : LABELS.viewOnceUnavailable;
  }

  const other = [record?.extra?.summary, record?.caption].filter(Boolean).join('\n\n');
  return other.length > 0 ? normalizeLineEndings(other) : LABELS.otherContent;
}

function buildMetaList(entries) {
  return entries
    .filter(([, value]) => value !== null && value !== undefined && String(value).length > 0)
    .map(([key, value]) => `- **${key}:** ${value}`)
    .join('\n');
}

/**
 * Formats a complete Markdown document for a single deleted message.
 *
 * @param {{ row: object, rawRich?: object|null, chatLabel?: string, deletedAt?: unknown }} params
 * @returns {string}
 */
export function formatSingleDeleteMarkdown({ row, rawRich = null, chatLabel, deletedAt }) {
  const safeChat = chatLabel || row?.senderName || (row?.chatId != null ? `Chat ${row.chatId}` : 'Unknown');
  const sender = row?.senderName || safeChat;
  const viaBot = formatViaBot(row?.extra?.viaBot);
  const metaBlock = buildMetaList([
    ['Sender', sender],
    ['Chat', safeChat],
    ['Message ID', row?.messageId != null ? `\`${row.messageId}\`` : 'Unknown'],
    ['Type', getMediaTypeLabel(getEffectiveType(row))],
    ['Sent', formatTimestamp(row?.createdAt)],
    ['Deleted', formatTimestamp(deletedAt ?? row?.notifiedDeleteAt)],
    ['Forwarded From', row?.extra?.forwardOrigin || null],
    ['Via Bot', viaBot],
  ]);

  const body = renderRecordBodyMarkdown(row, rawRich);
  return `# Message Deleted\n\n${metaBlock}\n\n---\n\n${body}\n`;
}

/**
 * Formats a complete Markdown document for an archived message edit diff.
 *
 * @param {{
 *   row: object,
 *   before: object,
 *   after: object,
 *   oldRawRich?: object|null,
 *   newRawRich?: object|null,
 *   chatLabel?: string,
 *   editedAt?: unknown,
 *   mediaSummary?: string|null,
 *   revisionNumber?: number|null,
 * }} params
 * @returns {string}
 */
export function formatEditDiffMarkdown({
  row,
  before,
  after,
  oldRawRich = null,
  newRawRich = null,
  chatLabel,
  editedAt,
  mediaSummary = null,
  revisionNumber = null,
}) {
  const safeChat = chatLabel || row?.senderName || (row?.chatId != null ? `Chat ${row.chatId}` : 'Unknown');
  const sender = row?.senderName || safeChat;
  const oldType = getEffectiveType(before);
  const newType = getEffectiveType(after);
  const typeLabel =
    oldType !== newType
      ? `${getMediaTypeLabel(oldType)} → ${getMediaTypeLabel(newType)}`
      : getMediaTypeLabel(newType);
  const forwardOrigin = after?.extra?.forwardOrigin || before?.extra?.forwardOrigin || null;
  const viaBot = formatViaBot(after?.extra?.viaBot || before?.extra?.viaBot);

  const metaBlock = buildMetaList([
    ['Sender', sender],
    ['Chat', safeChat],
    ['Message ID', row?.messageId != null ? `\`${row.messageId}\`` : 'Unknown'],
    ['Type', typeLabel],
    ['Revision', typeof revisionNumber === 'number' && revisionNumber > 0 ? `#${revisionNumber}` : null],
    ['Edited', formatTimestamp(editedAt)],
    ['Forwarded From', forwardOrigin],
    ['Via Bot', viaBot],
    ['Media Changes', mediaSummary || null],
  ]);

  const prevBody = renderRecordBodyMarkdown(before, oldRawRich);
  const nextBody = renderRecordBodyMarkdown(after, newRawRich);
  return `# Message Edited\n\n${metaBlock}\n\n---\n\n## Previous\n\n${prevBody}\n\n## New\n\n${nextBody}\n`;
}

/**
 * Formats a complete Markdown document for an edit to a previously unarchived message.
 *
 * @param {{
 *   row: object,
 *   version?: object|null,
 *   rawRich?: object|null,
 *   chatLabel?: string,
 *   editedAt?: unknown,
 * }} params
 * @returns {string}
 */
export function formatUnarchivedEditMarkdown({
  row,
  version = null,
  rawRich = null,
  chatLabel,
  editedAt,
}) {
  const target = version && typeof version === 'object' ? version : row;
  const safeChat = chatLabel || row?.senderName || (row?.chatId != null ? `Chat ${row.chatId}` : 'Unknown');
  const sender = row?.senderName || safeChat;
  const viaBot = formatViaBot(target?.extra?.viaBot);

  const metaBlock = buildMetaList([
    ['Sender', sender],
    ['Chat', safeChat],
    ['Message ID', row?.messageId != null ? `\`${row.messageId}\`` : 'Unknown'],
    ['Type', getMediaTypeLabel(getEffectiveType(target))],
    ['Edited', formatTimestamp(editedAt)],
    ['Forwarded From', target?.extra?.forwardOrigin || null],
    ['Via Bot', viaBot],
  ]);

  const body = renderRecordBodyMarkdown(target, rawRich);
  return `# Message Edited (Previous Version Not Archived)\n\n${metaBlock}\n\n---\n\n## Current Version\n\n${body}\n`;
}

/**
 * Formats a complete Markdown document for a batch of deleted messages (up to 100)
 * in chronological `messageId` order.
 *
 * @param {{
 *   rows: object[],
 *   richDataByMsgId?: Map<number, object>|null,
 *   chatLabel?: string,
 *   deletedAt?: unknown,
 *   unarchivedIds?: number[],
 *   overflowCount?: number,
 *   mediaIndexByRowId?: Map<number, number>|Record<string, number>|null,
 *   prunedCount?: number,
 * }} params
 * @returns {string}
 */
export function formatBatchDeleteMarkdown({
  rows,
  richDataByMsgId = null,
  chatLabel,
  deletedAt,
  unarchivedIds = [],
  overflowCount = 0,
  mediaIndexByRowId = null,
  prunedCount = 0,
}) {
  const sorted = Array.isArray(rows)
    ? [...rows].sort((a, b) => (a?.messageId ?? 0) - (b?.messageId ?? 0))
    : [];
  const safeChat =
    chatLabel ||
    sorted[0]?.senderName ||
    (sorted[0]?.chatId != null ? `Chat ${sorted[0].chatId}` : 'Unknown');

  let textCount = 0;
  let richCount = 0;
  let mediaCount = 0;
  let otherCount = 0;
  const senders = new Set();

  for (const row of sorted) {
    if (row?.senderName) senders.add(row.senderName);
    if (isRichRow(row)) richCount += 1;
    else if (row?.mediaType === 'text') textCount += 1;
    else if (CLASSIC_MEDIA_TYPES.has(row?.mediaType)) mediaCount += 1;
    else otherCount += 1;
  }

  const safeUnarchived = Array.isArray(unarchivedIds)
    ? [...new Set(unarchivedIds.filter((id) => typeof id === 'number'))].sort((a, b) => a - b)
    : [];
  const safeOverflow =
    typeof overflowCount === 'number' && overflowCount > 0 ? Math.floor(overflowCount) : 0;
  const safePruned =
    typeof prunedCount === 'number' && prunedCount > 0 ? Math.floor(prunedCount) : 0;

  const summaryParts = [`${sorted.length} exported`];
  if (textCount > 0) summaryParts.push(`${textCount} text`);
  if (richCount > 0) summaryParts.push(`${richCount} rich`);
  if (mediaCount > 0) summaryParts.push(`${mediaCount} media`);
  if (otherCount > 0) summaryParts.push(`${otherCount} other`);
  if (safeUnarchived.length > 0) summaryParts.push(`${safeUnarchived.length} unarchived`);
  if (safeOverflow > 0) summaryParts.push(`${safeOverflow} skipped`);

  const idRange =
    sorted.length === 0
      ? 'None'
      : sorted[0].messageId === sorted[sorted.length - 1].messageId
        ? `#${sorted[0].messageId}`
        : `#${sorted[0].messageId}–#${sorted[sorted.length - 1].messageId}`;

  const metaBlock = buildMetaList([
    ['Chat', safeChat],
    ['Sender', senders.size === 1 ? [...senders][0] : senders.size > 1 ? `${senders.size} senders` : safeChat],
    ['Deleted', formatTimestamp(deletedAt)],
    ['Summary', summaryParts.join(' • ')],
    ['Message Range', idRange],
  ]);

  const sections = [`# Messages Deleted (${sorted.length})\n\n${metaBlock}`];

  for (const row of sorted) {
    const richEntry = richDataByMsgId instanceof Map ? richDataByMsgId.get(row.messageId) : null;
    const rawRich = richEntry?.rawRich ?? null;
    const mediaIdx = lookupMediaIndex(mediaIndexByRowId, row.id);
    const viaBot = formatViaBot(row?.extra?.viaBot);
    const entryMeta = buildMetaList([
      ['Sender', senders.size > 1 ? row.senderName || safeChat : null],
      ['Type', getMediaTypeLabel(getEffectiveType(row))],
      ['Forwarded From', row?.extra?.forwardOrigin || null],
      ['Via Bot', viaBot],
    ]);
    const body = renderRecordBodyMarkdown(row, rawRich, mediaIdx);
    const heading = `## #${row.messageId ?? '?'} — ${formatTimestamp(row.createdAt)}`;
    sections.push(entryMeta ? `${heading}\n\n${entryMeta}\n\n${body}` : `${heading}\n\n${body}`);
  }

  const footerNotes = [];
  if (safeUnarchived.length > 0) {
    const idsText = safeUnarchived.map((id) => `#${id}`).join(', ');
    footerNotes.push(`- **Unarchived deleted messages (${safeUnarchived.length}):** ${idsText}`);
  }
  if (safeOverflow > 0) {
    footerNotes.push(
      `- **Batch limit overflow:** ${safeOverflow} additional deleted message${safeOverflow === 1 ? '' : 's'} skipped (limit: ${MAX_DELETE_BATCH} per update).`
    );
  }
  if (safePruned > 0) {
    footerNotes.push(
      `- **Retention notice:** ${safePruned} message${safePruned === 1 ? '' : 's'} from this batch had already been pruned by retention.`
    );
  }
  if (footerNotes.length > 0) {
    sections.push(`## Notes\n\n${footerNotes.join('\n')}`);
  }

  return `${sections.join('\n\n---\n\n')}\n`;
}
