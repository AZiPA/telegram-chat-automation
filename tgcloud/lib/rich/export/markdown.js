/**
 * Lossless Bot API 10.5 `RichMessage` -> `{ output, warnings }` Markdown exporter.
 *
 * Implements the Phase 4C multi-format exporter contract:
 *   `exportRichToMarkdown(rawRich, options?) -> { output: string, warnings: RichWarning[] }`
 *
 * Design guarantees:
 * - Drives off `spec/registry.js` + `core/walk.js` (zero parallel switches).
 * - Renders all 27 `RichText` and 24 `RichBlock` types with readable Persian/Unicode prose.
 * - Keeps human-readable links, emails, phones, user mentions (`tg://user?id=...` + ID),
 *   and buttons inline; collects opaque forensic IDs (`file_unique_id`, `custom_emoji_id`,
 *   `callback_data`, `anchor` names, `unix_time`) in a compact Embedded Metadata & Targets footer.
 * - Normalizes `#`, `$`, `/`, `@` entity prefixes (case-insensitively for `@username`) to
 *   avoid duplicate suffixes on auto-detected entities.
 * - Surfaces every degraded/unknown feature visibly in a Warnings / Degraded Content footer.
 */

import { formatTimestamp } from '../../config.js';
import { pickLargestPhoto } from '../core/normalize.js';
import {
  buildMarkdownFence,
  cleanMultilineText,
  collapseSpaces,
  entityLabelMatchesValue,
  finiteNum,
  formatInlineCodeMarkdown,
  nonEmptyStr,
  normalizeLineEndings,
  normalizeSafeUrl,
  sanitizeCodeLanguage,
} from '../core/textUtil.js';
import { createWalkState, foldBlocks, foldInline, positiveSpanOrOne } from '../core/walk.js';
import { extractButtonTarget } from '../project/links.js';
import { hasDeliverableRichMedia } from '../project/media.js';
import { projectInlinePlain } from '../project/plain.js';
import { upcastRichMessage, upcastRichText } from '../spec/upcasters.js';

export { buildMarkdownFence };

function escapeLinkLabel(label) {
  return String(label ?? '').replace(/\]/g, '\\]');
}

function escapeTableCell(text) {
  return normalizeLineEndings(String(text ?? ''))
    .replace(/\|/g, '\\|')
    .replace(/\n+/g, '<br>')
    .trim();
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

function addMetadata(state, entry) {
  if (!entry || typeof entry !== 'string') return;
  if (!state.metadataSet.has(entry)) {
    state.metadataSet.add(entry);
    state.metadata.push(entry);
  }
}

function pushExporterWarning(state, code, path, type, detail) {
  state.warnings.push({
    code,
    path,
    type: String(type ?? 'unknown'),
    detail: String(detail ?? ''),
  });
}

function formatCaptionMd(capParts) {
  if (!capParts) return '';
  const main = cleanMultilineText(capParts.text || '');
  const credit = cleanMultilineText(capParts.credit || '');
  if (main && credit) return `${main} — ${credit}`;
  return main || credit;
}

function formatListItemPrefixMd(item, index) {
  if (item.has_checkbox) {
    return item.is_checked ? '- [x]' : '- [ ]';
  }
  if (typeof item.label === 'string' && item.label.trim().length > 0) {
    return `- **${item.label.trim()}**`;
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
  return '-';
}

function renderTableAlignToken(align) {
  if (align === 'center') return ':---:';
  if (align === 'right') return '---:';
  if (align === 'left') return ':---';
  return '---';
}

function renderButtonMd(button, label, state, path) {
  const cleanLabel = collapseSpaces(label || '') || 'Button';
  const target = extractButtonTarget(button);

  if (target.style) {
    addMetadata(state, `Button "${cleanLabel}": style \`${target.style}\``);
  }

  switch (target.kind) {
    case 'url':
    case 'web_app':
    case 'login_url': {
      const kindTag =
        target.kind === 'web_app'
          ? ' (Mini App)'
          : target.kind === 'login_url'
            ? ' (Login)'
            : '';
      if (target.extra) {
        const extraBits = Object.entries(target.extra).map(([k, v]) => `${k}=\`${v}\``);
        addMetadata(state, `Button "${cleanLabel}" (${target.kind}): ${extraBits.join(', ')}`);
      }
      if (target.safeUrl) {
        return `[${escapeLinkLabel(cleanLabel)}](${target.safeUrl})${kindTag}`;
      }
      if (target.value) {
        pushExporterWarning(
          state,
          'UNSAFE_URL_SCHEME',
          path,
          `button:${target.kind}`,
          `Non-clickable button URL neutralized: ${target.value}`
        );
        return `[${cleanLabel}] (${formatInlineCodeMarkdown(target.value)})${kindTag}`;
      }
      return `[${cleanLabel}]${kindTag}`;
    }
    case 'callback_data': {
      if (target.value) {
        addMetadata(state, `Button "${cleanLabel}": callback_data ${formatInlineCodeMarkdown(target.value)}`);
      }
      return `[${cleanLabel}]`;
    }
    case 'copy_text': {
      return target.value
        ? `[${cleanLabel}] (copy: ${formatInlineCodeMarkdown(target.value)})`
        : `[${cleanLabel}] (copy)`;
    }
    case 'switch_inline_query':
    case 'switch_inline_query_current_chat':
    case 'switch_inline_query_chosen_chat': {
      if (target.extra?.allow) {
        addMetadata(
          state,
          `Button "${cleanLabel}" (${target.kind}): allow=${target.extra.allow.join(',')}`
        );
      }
      return target.value
        ? `[${cleanLabel}] (inline: ${formatInlineCodeMarkdown(target.value)})`
        : `[${cleanLabel}] (inline)`;
    }
    case 'disabled':
      return `[${cleanLabel}] (disabled)`;
    default:
      return `[${cleanLabel}]`;
  }
}

function recordMediaMetadata(block, spec, indexTag, state) {
  const details = [];
  if (spec.isPhotoArray) {
    const largest = pickLargestPhoto(block.photo);
    if (largest) {
      if (nonEmptyStr(largest.file_unique_id)) {
        details.push(`uid=${formatInlineCodeMarkdown(largest.file_unique_id)}`);
      }
      if (finiteNum(largest.width) !== null && finiteNum(largest.height) !== null) {
        details.push(`${largest.width}×${largest.height}`);
      }
      if (finiteNum(largest.file_size) !== null) {
        details.push(`${largest.file_size} B`);
      }
    }
  } else if (spec.isMap) {
    const zoom = finiteNum(block.zoom ?? block.location?.zoom);
    if (zoom !== null) details.push(`zoom=${zoom}`);
    if (finiteNum(block.width) !== null && finiteNum(block.height) !== null) {
      details.push(`${block.width}×${block.height}`);
    }
  } else {
    const media = block[spec.field];
    if (media && typeof media === 'object') {
      if (nonEmptyStr(media.file_unique_id)) {
        details.push(`uid=${formatInlineCodeMarkdown(media.file_unique_id)}`);
      }
      if (nonEmptyStr(media.title)) details.push(`title="${collapseSpaces(media.title)}"`);
      if (nonEmptyStr(media.performer)) details.push(`performer="${collapseSpaces(media.performer)}"`);
      if (nonEmptyStr(media.mime_type)) details.push(`mime=${formatInlineCodeMarkdown(media.mime_type)}`);
      if (finiteNum(media.duration) !== null) details.push(`${media.duration}s`);
      if (finiteNum(media.width) !== null && finiteNum(media.height) !== null) {
        details.push(`${media.width}×${media.height}`);
      }
      if (finiteNum(media.file_size) !== null) details.push(`${media.file_size} B`);
    }
  }

  if (details.length > 0) {
    addMetadata(state, `${indexTag}: ${details.join(', ')}`);
  }
}

function createMarkdownVisitor() {
  return {
    empty: () => '',
    joinInline: (parts) => parts.join(''),
    joinBlocks: (parts) => parts.filter(Boolean).join('\n\n'),
    onString: (str, { state }) => {
      const normalized = normalizeLineEndings(str);
      if (state.escapeHtmlText) {
        return normalized
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
      }
      return normalized;
    },
    onButton: (button, { label, state, path }) => renderButtonMd(button, label, state, path),
    onInline: (node, ctx) => {
      const { state, path } = ctx;

      switch (node.type) {
        case 'bold': {
          const inner = ctx.recurseInline(node.text, 'text');
          return inner ? `**${inner}**` : '';
        }
        case 'italic': {
          const inner = ctx.recurseInline(node.text, 'text');
          return inner ? `*${inner}*` : '';
        }
        case 'underline': {
          const inner = ctx.recurseInline(node.text, 'text');
          return inner ? `<u>${inner}</u>` : '';
        }
        case 'strikethrough': {
          const inner = ctx.recurseInline(node.text, 'text');
          return inner ? `~~${inner}~~` : '';
        }
        case 'spoiler': {
          const inner = ctx.recurseInline(node.text, 'text');
          return inner ? `||${inner}||` : '';
        }
        case 'marked': {
          const inner = ctx.recurseInline(node.text, 'text');
          return inner ? `==${inner}==` : '';
        }
        case 'subscript': {
          const inner = ctx.recurseInline(node.text, 'text');
          return inner ? `<sub>${inner}</sub>` : '';
        }
        case 'superscript': {
          const inner = ctx.recurseInline(node.text, 'text');
          return inner ? `<sup>${inner}</sup>` : '';
        }
        case 'code': {
          const raw = normalizeLineEndings(
            projectInlinePlain(node.text, { alreadyUpcast: true })
          );
          return formatInlineCodeMarkdown(raw);
        }
        case 'url': {
          const label = ctx.recurseInline(node.text, 'text').trim();
          const plainLabel = collapseSpaces(projectInlinePlain(node.text, { alreadyUpcast: true }));
          const rawUrl = nonEmptyStr(node.url)?.trim() ?? '';
          if (!rawUrl) return label;
          const safeUrl = normalizeSafeUrl(rawUrl);
          if (!safeUrl) {
            pushExporterWarning(
              state,
              'UNSAFE_URL_SCHEME',
              path,
              'url',
              `Non-clickable URL neutralized: ${rawUrl}`
            );
            return label
              ? `${label} (${formatInlineCodeMarkdown(rawUrl)})`
              : formatInlineCodeMarkdown(rawUrl);
          }
          if (!label || plainLabel === safeUrl) return safeUrl;
          return `[${escapeLinkLabel(label)}](${safeUrl})`;
        }
        case 'email_address': {
          const label = ctx.recurseInline(node.text, 'text').trim();
          const plainLabel = collapseSpaces(projectInlinePlain(node.text, { alreadyUpcast: true }));
          const addr = nonEmptyStr(node.email_address)?.trim() ?? '';
          if (!addr) return label;
          if (!label || plainLabel === addr) return addr;
          return `[${escapeLinkLabel(label)}](mailto:${addr})`;
        }
        case 'phone_number': {
          const label = ctx.recurseInline(node.text, 'text').trim();
          const plainLabel = collapseSpaces(projectInlinePlain(node.text, { alreadyUpcast: true }));
          const phone = nonEmptyStr(node.phone_number)?.trim() ?? '';
          if (!phone) return label;
          if (!label || plainLabel === phone) return phone;
          return `[${escapeLinkLabel(label)}](tel:${phone})`;
        }
        case 'text_mention': {
          const label = ctx.recurseInline(node.text, 'text').trim();
          const plainLabel = collapseSpaces(projectInlinePlain(node.text, { alreadyUpcast: true }));
          const user = node.user && typeof node.user === 'object' ? node.user : null;
          const userId = finiteNum(user?.id);
          const username = nonEmptyStr(user?.username)?.trim().replace(/^@/, '') ?? null;
          const fullName = [nonEmptyStr(user?.first_name), nonEmptyStr(user?.last_name)]
            .filter(Boolean)
            .join(' ')
            .trim();

          if (userId !== null) {
            const display = label || fullName || (username ? `@${username}` : `User ${userId}`);
            const includeUsername =
              Boolean(username) && !entityLabelMatchesValue(plainLabel, username, '@', true);
            const suffix = includeUsername ? `@${username}, ID: ${userId}` : `ID: ${userId}`;
            return `[${escapeLinkLabel(display)}](tg://user?id=${userId}) (${suffix})`;
          }
          if (username) {
            if (!label || entityLabelMatchesValue(plainLabel, username, '@', true)) {
              return label || `@${username}`;
            }
            return `${label} (@${username})`;
          }
          return label || fullName || '';
        }
        case 'mention': {
          const label = ctx.recurseInline(node.text, 'text').trim();
          const plainLabel = collapseSpaces(projectInlinePlain(node.text, { alreadyUpcast: true }));
          const rawUname = nonEmptyStr(node.username)?.trim() ?? '';
          if (!rawUname) return label;
          const prefixed = rawUname.startsWith('@') ? rawUname : `@${rawUname}`;
          if (!label) return prefixed;
          if (entityLabelMatchesValue(plainLabel, rawUname, '@', true)) return label;
          return `${label} (${prefixed})`;
        }
        case 'hashtag': {
          const label = ctx.recurseInline(node.text, 'text').trim();
          const plainLabel = collapseSpaces(projectInlinePlain(node.text, { alreadyUpcast: true }));
          const rawTag = nonEmptyStr(node.hashtag)?.trim() ?? '';
          if (!rawTag) return label;
          const prefixed = rawTag.startsWith('#') ? rawTag : `#${rawTag}`;
          if (!label) return prefixed;
          if (entityLabelMatchesValue(plainLabel, rawTag, '#', false)) return label;
          return `${label} (${prefixed})`;
        }
        case 'cashtag': {
          const label = ctx.recurseInline(node.text, 'text').trim();
          const plainLabel = collapseSpaces(projectInlinePlain(node.text, { alreadyUpcast: true }));
          const rawTag = nonEmptyStr(node.cashtag)?.trim() ?? '';
          if (!rawTag) return label;
          const prefixed = rawTag.startsWith('$') ? rawTag : `$${rawTag}`;
          if (!label) return prefixed;
          if (entityLabelMatchesValue(plainLabel, rawTag, '$', false)) return label;
          return `${label} (${prefixed})`;
        }
        case 'bot_command': {
          const label = ctx.recurseInline(node.text, 'text').trim();
          const plainLabel = collapseSpaces(projectInlinePlain(node.text, { alreadyUpcast: true }));
          const rawCmd = nonEmptyStr(node.bot_command)?.trim() ?? '';
          if (!rawCmd) return label;
          const prefixed = rawCmd.startsWith('/') ? rawCmd : `/${rawCmd}`;
          if (!label) return prefixed;
          if (entityLabelMatchesValue(plainLabel, rawCmd, '/', false)) return label;
          return `${label} (${prefixed})`;
        }
        case 'bank_card_number': {
          const label = ctx.recurseInline(node.text, 'text').trim();
          const plainLabel = collapseSpaces(projectInlinePlain(node.text, { alreadyUpcast: true }));
          const card = nonEmptyStr(node.bank_card_number)?.trim() ?? '';
          if (!card) return label;
          if (!label || plainLabel === card) return card;
          return `${label} (${card})`;
        }
        case 'ton_address': {
          const label = ctx.recurseInline(node.text, 'text').trim();
          const plainLabel = collapseSpaces(projectInlinePlain(node.text, { alreadyUpcast: true }));
          const addr = (nonEmptyStr(node.address) ?? nonEmptyStr(node.ton_address))?.trim() ?? '';
          if (!addr) return label;
          if (!label || plainLabel === addr) return addr;
          return `${label} (${formatInlineCodeMarkdown(addr)})`;
        }
        case 'date_time': {
          const label = ctx.recurseInline(node.text, 'text').trim();
          const plainLabel = collapseSpaces(projectInlinePlain(node.text, { alreadyUpcast: true }));
          const unix = finiteNum(node.unix_time);
          const fmt = nonEmptyStr(node.date_time_format)?.trim() ?? null;
          if (unix !== null && unix > 0) {
            const ts = formatTimestamp(unix);
            addMetadata(
              state,
              `Date/time: unix ${formatInlineCodeMarkdown(String(unix))}${fmt ? `, format ${formatInlineCodeMarkdown(fmt)}` : ''}`
            );
            return label && plainLabel !== ts ? `${label} (${ts})` : ts;
          }
          if (fmt) {
            addMetadata(state, `Date/time format: ${formatInlineCodeMarkdown(fmt)}`);
          }
          return label;
        }
        case 'custom_emoji': {
          const alt =
            nonEmptyStr(node.alternative_text) ??
            (node.text !== undefined ? ctx.recurseInline(node.text, 'text') : '');
          const id = nonEmptyStr(node.custom_emoji_id);
          if (id) {
            addMetadata(
              state,
              `Custom emoji ${alt || '(emoji)'}: ${formatInlineCodeMarkdown(id)}`
            );
          }
          return alt || (id ? '[emoji]' : '');
        }
        case 'mathematical_expression': {
          const expr = (
            nonEmptyStr(node.expression) ??
            (node.text !== undefined ? projectInlinePlain(node.text, { alreadyUpcast: true }) : '')
          ).trim();
          return expr ? `$${expr}$` : '';
        }
        case 'button':
          return node.button ? ctx.recurseButton(node.button, 'button') : '';
        case 'anchor': {
          const name = nonEmptyStr(node.name)?.trim();
          if (name) {
            addMetadata(state, `Anchor (inline): ${formatInlineCodeMarkdown(name)}`);
          }
          return '';
        }
        case 'anchor_link': {
          const label = ctx.recurseInline(node.text, 'text').trim();
          const targetName = typeof node.anchor_name === 'string' ? node.anchor_name.trim() : '';
          const href = `#${targetName || 'top'}`;
          return `[${escapeLinkLabel(label || targetName || 'top')}](${href})`;
        }
        case 'reference': {
          const label = ctx.recurseInline(node.text, 'text').trim();
          const plainLabel = collapseSpaces(projectInlinePlain(node.text, { alreadyUpcast: true }));
          const name = nonEmptyStr(node.name)?.trim() ?? '';
          if (name) {
            addMetadata(
              state,
              `Reference ${formatInlineCodeMarkdown(name)}: ${plainLabel || '(empty)'}`
            );
            return label ? `${label} [^${name}]` : `[^${name}]`;
          }
          return label;
        }
        case 'reference_link': {
          const label = ctx.recurseInline(node.text, 'text').trim();
          const refName = nonEmptyStr(node.reference_name)?.trim() ?? '';
          if (!refName) return label;
          return label ? `[${escapeLinkLabel(label)}][^${refName}]` : `[^${refName}]`;
        }
        default:
          return '';
      }
    },
    onUnknownInline: (_node, ctx) => {
      const rendered = ctx.extracted.renderedParts.filter(Boolean).join(' ');
      const extras = ctx.extracted.extras
        .map((e) => `${e.key}=${e.value}`)
        .filter(Boolean);
      if (rendered && extras.length > 0) return `${rendered} (${extras.join(', ')})`;
      return rendered || extras.join(', ');
    },
    onBlock: (block, ctx) => {
      const { spec, state, path } = ctx;

      switch (block.type) {
        case 'anchor': {
          const name = nonEmptyStr(block.name)?.trim();
          if (name) {
            addMetadata(state, `Anchor (block): ${formatInlineCodeMarkdown(name)}`);
          }
          return '';
        }
        case 'divider':
          return '---';
        case 'heading': {
          const text = collapseSpaces(ctx.recurseInline(block.text, 'text'));
          if (!text) return '';
          const rawSize = finiteNum(block.size);
          const level = rawSize !== null ? Math.min(6, Math.max(1, Math.floor(rawSize))) : 2;
          return `${'#'.repeat(level)} ${text}`;
        }
        case 'paragraph':
          return cleanMultilineText(ctx.recurseInline(block.text, 'text'));
        case 'footer': {
          const text = cleanMultilineText(ctx.recurseInline(block.text, 'text'));
          return text ? `*${text}*` : '';
        }
        case 'thinking': {
          const text = cleanMultilineText(ctx.recurseInline(block.text, 'text'));
          return text ? formatBlockquoteMd(`*Thinking:*\n${text}`, '') : '';
        }
        case 'pre': {
          const raw = normalizeLineEndings(
            projectInlinePlain(block.text, { alreadyUpcast: true })
          ).replace(/^\n+|\n+$/g, '');
          const fence = buildMarkdownFence(raw);
          const lang = sanitizeCodeLanguage(block.language);
          return raw.length > 0 ? `${fence}${lang}\n${raw}\n${fence}` : `${fence}${lang}\n${fence}`;
        }
        case 'mathematical_expression': {
          const expr = cleanMultilineText(
            typeof block.expression === 'string'
              ? block.expression
              : projectInlinePlain(block.expression, { alreadyUpcast: true })
          );
          return expr ? `$$\n${expr}\n$$` : '';
        }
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

            const prefix = formatListItemPrefixMd(item, i);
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
        case 'table': {
          const rows = [];
          const aligns = [];
          let maxCols = 0;
          let hasSpans = false;

          const tableFlags = [];
          if (block.is_bordered) tableFlags.push('bordered');
          if (block.is_striped) tableFlags.push('striped');
          if (block.is_compact) tableFlags.push('compact');
          if (tableFlags.length > 0) {
            addMetadata(state, `Table (${path}): ${tableFlags.join(', ')}`);
          }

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
                if (positiveSpanOrOne(cell.colspan) > 1 || positiveSpanOrOne(cell.rowspan) > 1) {
                  hasSpans = true;
                }
                const cellMd = escapeTableCell(
                  ctx.recurseInline(cell.text, `cells[${r}][${c}].text`)
                );
                renderedCells.push(cellMd);
                if (!aligns[c] && typeof cell.align === 'string') {
                  aligns[c] = cell.align;
                }
              }
              if (renderedCells.length > 0) {
                maxCols = Math.max(maxCols, renderedCells.length);
                rows.push(renderedCells);
              }
            }
          }

          if (hasSpans) {
            pushExporterWarning(
              state,
              'TABLE_SPAN_DEGRADED',
              path,
              'table',
              'Table colspan/rowspan flattened for GFM table compatibility'
            );
          }

          const parts = [];
          const caption = formatCaptionMd(ctx.recurseCaption(block.caption, 'caption'));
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
          return formatBlockquoteMd(body, credit);
        }
        case 'details': {
          const prevEscape = state.escapeHtmlText;
          state.escapeHtmlText = true;
          let summary = '';
          try {
            summary = collapseSpaces(ctx.recurseInline(block.summary, 'summary'));
          } finally {
            state.escapeHtmlText = prevEscape;
          }
          const body = ctx.recurseBlocks(block.blocks, 'blocks');
          if (!summary && !body) return '';
          const openAttr = block.is_open === true ? ' open' : '';
          const safeSummary = summary || 'Details';
          return body
            ? `<details${openAttr}>\n<summary>${safeSummary}</summary>\n\n${body}\n\n</details>`
            : `<details${openAttr}>\n<summary>${safeSummary}</summary>\n</details>`;
        }
        case 'collage':
        case 'slideshow': {
          const inner = ctx.recurseBlocks(block.blocks, 'blocks');
          const caption = formatCaptionMd(ctx.recurseCaption(block.caption, 'caption'));
          const parts = [`*[${spec.label}]*`];
          if (inner) parts.push(inner);
          if (caption) parts.push(formatBlockquoteMd(caption, ''));
          return parts.join('\n\n');
        }
        case 'buttons': {
          if (!Array.isArray(block.buttons) || block.buttons.length === 0) return '';
          if (nonEmptyStr(block.align)) {
            addMetadata(state, `Button row (${path}): align=${formatInlineCodeMarkdown(block.align)}`);
          }
          const rendered = [];
          for (let i = 0; i < block.buttons.length; i += 1) {
            const btn = block.buttons[i];
            if (!btn || typeof btn !== 'object') continue;
            const item = ctx.recurseButton(btn, `buttons[${i}]`);
            if (item) rendered.push(item);
          }
          return rendered.join(' ');
        }
        default: {
          if (spec.kind === 'media') {
            const mediaSpec = spec.mediaSpec;
            const deliverable = hasDeliverableRichMedia(block);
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

            recordMediaMetadata(block, mediaSpec, tag, state);
            const caption = formatCaptionMd(ctx.recurseCaption(block.caption, 'caption'));
            return caption ? `${header}\n${formatBlockquoteMd(caption, '')}` : header;
          }
          return '';
        }
      }
    },
    onUnknownBlock: (_block, ctx) => {
      const parts = [];
      for (const p of ctx.extracted.renderedParts) {
        const cleaned = cleanMultilineText(p);
        if (cleaned) parts.push(cleaned);
      }
      if (ctx.extracted.extras.length > 0) {
        parts.push(
          ctx.extracted.extras.map((e) => `- **${e.key}:** ${e.value}`).join('\n')
        );
      }
      return parts.join('\n\n');
    },
  };
}

/**
 * Formats structured exporter warnings into a visible Markdown footer section.
 *
 * @param {Array<{ code: string, path: string, type: string, detail: string }>} warnings
 * @param {number} [headingLevel=3]
 * @returns {string}
 */
export function formatWarningsFooter(warnings, headingLevel = 3) {
  if (!Array.isArray(warnings) || warnings.length === 0) return '';
  const hashes = '#'.repeat(Math.min(6, Math.max(2, Math.floor(headingLevel))));
  const lines = warnings.map(
    (w) =>
      `- \`${w.code}\` (${formatInlineCodeMarkdown(w.path)}, type \`${w.type}\`): ${w.detail}`
  );
  return `${hashes} Warnings / Degraded Content\n\n${lines.join('\n')}`;
}

function formatMetadataFooter(metadata, headingLevel = 3) {
  if (!Array.isArray(metadata) || metadata.length === 0) return '';
  const hashes = '#'.repeat(Math.min(6, Math.max(2, Math.floor(headingLevel))));
  return `${hashes} Embedded Metadata & Targets\n\n${metadata.map((m) => `- ${m}`).join('\n')}`;
}

/**
 * Exports a standalone `RichText` value (e.g. `TextQuote.rich_texts`) to lossless Markdown.
 *
 * @param {unknown} richText
 * @param {{ alreadyUpcast?: boolean, includeMetadata?: boolean, includeWarnings?: boolean, headingLevel?: number }} [options={}]
 * @returns {{ output: string, warnings: Array<object> }}
 */
export function exportRichTextToMarkdown(richText, options = {}) {
  const input = options.alreadyUpcast ? richText : upcastRichText(richText);
  const state = createWalkState({
    mediaIndex: 0,
    escapeHtmlText: false,
    metadata: [],
    metadataSet: new Set(),
  });
  const body = normalizeLineEndings(foldInline(input, createMarkdownVisitor(), state, 0, 'text'))
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const headingLevel = options.headingLevel ?? 3;
  const sections = [];
  if (body) sections.push(body);
  if (options.includeMetadata !== false && state.metadata.length > 0) {
    sections.push(formatMetadataFooter(state.metadata, headingLevel));
  }
  if (options.includeWarnings !== false && state.warnings.length > 0) {
    sections.push(formatWarningsFooter(state.warnings, headingLevel));
  }
  return {
    output: sections.join('\n\n'),
    warnings: state.warnings,
  };
}

/**
 * Exports a Bot API `RichMessage` to lossless Markdown, returning `{ output, warnings }`.
 *
 * @param {unknown} rawRich
 * @param {{ alreadyUpcast?: boolean, includeMetadata?: boolean, includeWarnings?: boolean, headingLevel?: number }} [options={}]
 * @returns {{ output: string, warnings: Array<{ code: string, path: string, type: string, detail: string }> }}
 */
export function exportRichToMarkdown(rawRich, options = {}) {
  const canonical = options.alreadyUpcast ? rawRich : upcastRichMessage(rawRich);
  if (!canonical || typeof canonical !== 'object' || !Array.isArray(canonical.blocks)) {
    return { output: '', warnings: [] };
  }

  const state = createWalkState({
    mediaIndex: 0,
    escapeHtmlText: false,
    metadata: [],
    metadataSet: new Set(),
  });

  if (canonical.is_rtl === true) {
    addMetadata(state, 'Direction: RTL (`is_rtl: true`)');
  }

  const body = normalizeLineEndings(
    foldBlocks(canonical.blocks, createMarkdownVisitor(), state, 0, 'blocks')
  )
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const headingLevel = options.headingLevel ?? 3;
  const sections = [];
  if (body) sections.push(body);
  if (options.includeMetadata !== false && state.metadata.length > 0) {
    sections.push(formatMetadataFooter(state.metadata, headingLevel));
  }
  if (options.includeWarnings !== false && state.warnings.length > 0) {
    sections.push(formatWarningsFooter(state.warnings, headingLevel));
  }

  return {
    output: sections.join('\n\n'),
    warnings: state.warnings,
  };
}
