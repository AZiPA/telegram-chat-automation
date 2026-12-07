/**
 * Pure hidden-target & entity extractor for Bot API 10.5 `RichMessage` trees.
 * Shared by Phase 4A lossless Markdown export and Phase 4B's collapsible Links block.
 */

import { collapseSpaces, finiteNum, nonEmptyStr, normalizeSafeUrl } from '../core/textUtil.js';
import { createWalkState, foldBlocks } from '../core/walk.js';
import { upcastRichMessage } from '../spec/upcasters.js';
import { projectInlinePlain } from './plain.js';

/**
 * Extracts normalized action/target metadata from a `RichMessageButton`.
 * Supports all JSON `RichMessageButton` mutually exclusive action fields plus
 * defensive recognition of HTML-style `type: 'disabled'`.
 *
 * @param {unknown} button
 * @returns {{
 *   kind: string,
 *   value: string|null,
 *   safeUrl: string|null,
 *   style: string|null,
 *   extra: Record<string, unknown>|null,
 * }}
 */
export function extractButtonTarget(button) {
  if (!button || typeof button !== 'object') {
    return { kind: 'unknown', value: null, safeUrl: null, style: null, extra: null };
  }

  const style = nonEmptyStr(button.style)?.trim() ?? null;

  if (typeof button.url === 'string' && button.url.length > 0) {
    const trimmed = button.url.trim();
    return {
      kind: 'url',
      value: trimmed,
      safeUrl: normalizeSafeUrl(trimmed),
      style,
      extra: null,
    };
  }
  if (typeof button.callback_data === 'string' && button.callback_data.length > 0) {
    return {
      kind: 'callback_data',
      value: button.callback_data,
      safeUrl: null,
      style,
      extra: null,
    };
  }
  if (button.copy_text && typeof button.copy_text === 'object' && typeof button.copy_text.text === 'string') {
    return {
      kind: 'copy_text',
      value: button.copy_text.text,
      safeUrl: null,
      style,
      extra: null,
    };
  }
  if (button.web_app && typeof button.web_app === 'object' && typeof button.web_app.url === 'string') {
    const trimmed = button.web_app.url.trim();
    return {
      kind: 'web_app',
      value: trimmed,
      safeUrl: normalizeSafeUrl(trimmed),
      style,
      extra: null,
    };
  }
  if (button.login_url && typeof button.login_url === 'object' && typeof button.login_url.url === 'string') {
    const trimmed = button.login_url.url.trim();
    const extra = {};
    if (nonEmptyStr(button.login_url.forward_text)) extra.forward_text = button.login_url.forward_text;
    if (nonEmptyStr(button.login_url.bot_username)) extra.bot_username = button.login_url.bot_username;
    if (button.login_url.request_write_access === true) extra.request_write_access = true;
    return {
      kind: 'login_url',
      value: trimmed,
      safeUrl: normalizeSafeUrl(trimmed),
      style,
      extra: Object.keys(extra).length > 0 ? extra : null,
    };
  }
  if (typeof button.switch_inline_query === 'string') {
    return {
      kind: 'switch_inline_query',
      value: button.switch_inline_query,
      safeUrl: null,
      style,
      extra: null,
    };
  }
  if (typeof button.switch_inline_query_current_chat === 'string') {
    return {
      kind: 'switch_inline_query_current_chat',
      value: button.switch_inline_query_current_chat,
      safeUrl: null,
      style,
      extra: null,
    };
  }
  if (button.switch_inline_query_chosen_chat && typeof button.switch_inline_query_chosen_chat === 'object') {
    const cc = button.switch_inline_query_chosen_chat;
    const flags = [];
    if (cc.allow_user_chats) flags.push('users');
    if (cc.allow_bot_chats) flags.push('bots');
    if (cc.allow_group_chats) flags.push('groups');
    if (cc.allow_channel_chats) flags.push('channels');
    return {
      kind: 'switch_inline_query_chosen_chat',
      value: typeof cc.query === 'string' ? cc.query : '',
      safeUrl: null,
      style,
      extra: flags.length > 0 ? { allow: flags } : null,
    };
  }
  if (
    (button.disabled !== undefined && button.disabled !== null && button.disabled !== false) ||
    button.type === 'disabled'
  ) {
    return {
      kind: 'disabled',
      value: null,
      safeUrl: null,
      style,
      extra: null,
    };
  }

  return { kind: 'unknown', value: null, safeUrl: null, style, extra: null };
}

/**
 * Extracts all hidden targets, mentions, addresses, card numbers, anchors,
 * references, custom emojis, and button actions from a `RichMessage`.
 *
 * @param {unknown} rawRich
 * @param {{ alreadyUpcast?: boolean }} [options={}]
 * @returns {{ links: Array<object>, warnings: Array<object> }}
 */
export function projectRichLinks(rawRich, options = {}) {
  const canonical = options.alreadyUpcast ? rawRich : upcastRichMessage(rawRich);
  if (!canonical || typeof canonical !== 'object' || !Array.isArray(canonical.blocks)) {
    return { links: [], warnings: [] };
  }

  const links = [];
  const state = createWalkState();

  const recordButton = (btn, label, path, source) => {
    const target = extractButtonTarget(btn);
    links.push({
      kind: `button:${target.kind}`,
      source,
      label: collapseSpaces(label || ''),
      target: target.value,
      safeUrl: target.safeUrl,
      style: target.style,
      extra: target.extra,
      path,
    });
  };

  const visitor = {
    empty: () => '',
    joinInline: (parts) => parts.join(''),
    joinBlocks: () => '',
    onString: (str) => str,
    onButton: (btn, { label, path }) => {
      recordButton(btn, label, path, 'inline_or_row');
      return label;
    },
    onInline: (node, ctx) => {
      const { spec, path } = ctx;
      const inner =
        spec.childField && node[spec.childField] !== undefined
          ? ctx.recurseInline(node[spec.childField], spec.childField)
          : '';
      const label = collapseSpaces(inner);

      switch (node.type) {
        case 'url': {
          const url = nonEmptyStr(node.url)?.trim() ?? null;
          if (url) {
            links.push({
              kind: 'url',
              label: label || url,
              target: url,
              safeUrl: normalizeSafeUrl(url),
              path,
            });
          }
          break;
        }
        case 'email_address': {
          const addr = nonEmptyStr(node.email_address)?.trim() ?? null;
          if (addr) {
            links.push({
              kind: 'email_address',
              label: label || addr,
              target: `mailto:${addr}`,
              email: addr,
              path,
            });
          }
          break;
        }
        case 'phone_number': {
          const phone = nonEmptyStr(node.phone_number)?.trim() ?? null;
          if (phone) {
            links.push({
              kind: 'phone_number',
              label: label || phone,
              target: `tel:${phone}`,
              phone,
              path,
            });
          }
          break;
        }
        case 'text_mention': {
          const userId = finiteNum(node.user?.id);
          const username = nonEmptyStr(node.user?.username)?.trim().replace(/^@/, '') ?? null;
          if (userId !== null || username) {
            links.push({
              kind: 'text_mention',
              label: label || (username ? `@${username}` : `User ${userId}`),
              target: userId !== null ? `tg://user?id=${userId}` : `@${username}`,
              userId,
              username,
              path,
            });
          }
          break;
        }
        case 'mention': {
          const uname = nonEmptyStr(node.username)?.trim().replace(/^@/, '') ?? null;
          if (uname) {
            links.push({
              kind: 'mention',
              label: label || `@${uname}`,
              target: `@${uname}`,
              username: uname,
              path,
            });
          }
          break;
        }
        case 'ton_address': {
          const addr = (nonEmptyStr(node.address) ?? nonEmptyStr(node.ton_address))?.trim() ?? null;
          if (addr) {
            links.push({ kind: 'ton_address', label: label || addr, target: addr, path });
          }
          break;
        }
        case 'bank_card_number': {
          const card = nonEmptyStr(node.bank_card_number)?.trim() ?? null;
          if (card) {
            links.push({ kind: 'bank_card_number', label: label || card, target: card, path });
          }
          break;
        }
        case 'hashtag': {
          const tag = nonEmptyStr(node.hashtag)?.trim() ?? null;
          if (tag) {
            links.push({
              kind: 'hashtag',
              label: label || (tag.startsWith('#') ? tag : `#${tag}`),
              target: tag,
              path,
            });
          }
          break;
        }
        case 'cashtag': {
          const tag = nonEmptyStr(node.cashtag)?.trim() ?? null;
          if (tag) {
            links.push({
              kind: 'cashtag',
              label: label || (tag.startsWith('$') ? tag : `$${tag}`),
              target: tag,
              path,
            });
          }
          break;
        }
        case 'bot_command': {
          const cmd = nonEmptyStr(node.bot_command)?.trim() ?? null;
          if (cmd) {
            links.push({
              kind: 'bot_command',
              label: label || (cmd.startsWith('/') ? cmd : `/${cmd}`),
              target: cmd,
              path,
            });
          }
          break;
        }
        case 'button': {
          if (node.button && typeof node.button === 'object') {
            const btnLabel = projectInlinePlain(node.button.text, { alreadyUpcast: true });
            ctx.recurseButton(node.button, 'button');
            return btnLabel;
          }
          break;
        }
        case 'anchor': {
          const name = nonEmptyStr(node.name);
          if (name) links.push({ kind: 'anchor', label: name, target: `#${name}`, name, path });
          break;
        }
        case 'anchor_link': {
          const anchorName = typeof node.anchor_name === 'string' ? node.anchor_name : '';
          links.push({
            kind: 'anchor_link',
            label: label || `#${anchorName || 'top'}`,
            target: `#${anchorName}`,
            name: anchorName,
            path,
          });
          break;
        }
        case 'reference': {
          const name = nonEmptyStr(node.name);
          if (name) {
            links.push({ kind: 'reference', label: label || name, target: `[^${name}]`, name, path });
          }
          break;
        }
        case 'reference_link': {
          const refName = nonEmptyStr(node.reference_name);
          if (refName) {
            links.push({
              kind: 'reference_link',
              label: label || `[^${refName}]`,
              target: `[^${refName}]`,
              name: refName,
              path,
            });
          }
          break;
        }
        case 'custom_emoji': {
          const id = nonEmptyStr(node.custom_emoji_id);
          const alt = nonEmptyStr(node.alternative_text) ?? '';
          if (id) {
            links.push({ kind: 'custom_emoji', label: alt, target: id, path });
          }
          return alt;
        }
        default:
          break;
      }

      return inner;
    },
    onBlock: (block, ctx) => {
      const { spec, path } = ctx;
      if (block.type === 'anchor') {
        const name = nonEmptyStr(block.name);
        if (name) links.push({ kind: 'anchor_block', label: name, target: `#${name}`, name, path });
        return '';
      }
      if (Array.isArray(spec.inlineFields)) {
        for (const field of spec.inlineFields) {
          if (block[field] !== undefined) ctx.recurseInline(block[field], field);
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
          if (item && typeof item === 'object' && Array.isArray(item.blocks)) {
            ctx.recurseBlocks(item.blocks, `items[${i}].blocks`, 1);
          }
        }
      }
      if (block.type === 'table' && Array.isArray(block.cells)) {
        for (let r = 0; r < block.cells.length; r += 1) {
          const row = block.cells[r];
          if (!Array.isArray(row)) continue;
          for (let c = 0; c < row.length; c += 1) {
            const cell = row[c];
            if (cell && typeof cell === 'object' && cell.text !== undefined) {
              ctx.recurseInline(cell.text, `cells[${r}][${c}].text`);
            }
          }
        }
      }
      if (block.type === 'buttons' && Array.isArray(block.buttons)) {
        for (let i = 0; i < block.buttons.length; i += 1) {
          const btn = block.buttons[i];
          if (btn && typeof btn === 'object') {
            ctx.recurseButton(btn, `buttons[${i}]`);
          }
        }
      }
      return '';
    },
    onUnknownBlock: () => '',
  };

  foldBlocks(canonical.blocks, visitor, state, 0, 'blocks');
  return { links, warnings: state.warnings };
}
