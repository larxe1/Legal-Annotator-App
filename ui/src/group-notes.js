// ═══════════════════════════════════════════════════════════════
// GROUP NOTES — Read-only multi-Google-Doc reader per Subject
// ═══════════════════════════════════════════════════════════════
import { S, getVisibleSubjects, getSubjectIdForFolder, isSubjectArchived } from './state.js';
import { dbSaveSubjectGroupNotes } from './db.js';
import { parseGoogleDocId, driveListGoogleDocs, driveGetFileMeta, driveExportGoogleDoc, ensureDriveTokenFresh } from './drive.js';
import { getCachedGroupDoc, setCachedGroupDoc, deleteCachedGroupDoc } from './pdfcache.js';
import { closeOtherPanels, openModal, closeModal, toast } from './ui.js';
import { safeStorageGet, safeStorageSet } from './storage.js';

const PANEL_WIDTH_STORAGE_KEY = 'group_notes_panel_width';
const ACTIVE_DOC_STORAGE_KEY = 'group_notes_active_doc_by_subj_v1';

let _activeSubjectId = null;
let _activeDocId = null;
let _outlineOpen = false;
let _currentHeadings = [];
let _renderSeq = 0;
let _initialized = false;
let _driveNextPageToken = null;
let _driveSearchTimer = null;
let _activeDocBySubj = _loadActiveDocPrefs();

function _loadActiveDocPrefs() {
  try {
    const raw = safeStorageGet(ACTIVE_DOC_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
  } catch {
    return {};
  }
}

function _saveActiveDocPref(subjectId, docId) {
  if (!subjectId) return;
  if (docId) _activeDocBySubj[subjectId] = docId;
  else delete _activeDocBySubj[subjectId];
  safeStorageSet(ACTIVE_DOC_STORAGE_KEY, JSON.stringify(_activeDocBySubj));
}

function _escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function _emitGroupNotesChanged(detail = {}) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('la:group-notes-changed', { detail }));
  }
}

// ── External URL opener (Desktop Tauri + Web fallback) ───────────
async function _openExternalUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) return;
  try {
    if (typeof window !== 'undefined' && window.__TAURI_INTERNALS__?.invoke) {
      await window.__TAURI_INTERNALS__.invoke('desktop_open_url', { url });
      return;
    }
  } catch {}
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

// ── Google Docs HTML Sanitizer & Theme Normalizer ────────────────
const DANGEROUS_TAGS = new Set([
  'script', 'iframe', 'object', 'embed', 'meta', 'link', 'style',
  'noscript', 'base', 'form', 'input', 'button', 'textarea', 'select', 'applet',
  'svg', 'math', 'template', 'frame', 'frameset', 'audio', 'video', 'source', 'track', 'title',
]);

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const BLOCK_TAGS = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr',
  'blockquote', 'pre', 'section', 'article', 'header', 'footer', 'hr',
]);

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4']);

function _decodeEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    });
}

function _parseCssTextFormattingMap(cssTexts) {
  const classStyles = new Map();
  const combined = cssTexts.join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = ruleRe.exec(combined)) !== null) {
    const selectors = m[1].split(',');
    const body = m[2];
    const safeDecls = [];
    for (const rawDecl of body.split(';')) {
      const idx = rawDecl.indexOf(':');
      if (idx === -1) continue;
      const prop = rawDecl.slice(0, idx).trim().toLowerCase();
      const val = rawDecl.slice(idx + 1).trim();
      if (!val) continue;
      if (prop === 'font-weight') {
        const lower = val.toLowerCase();
        const num = parseInt(lower, 10);
        if (lower === 'bold' || lower === 'bolder' || (Number.isFinite(num) && num >= 600)) {
          safeDecls.push('font-weight:700');
        }
      } else if (prop === 'font-style') {
        const lower = val.toLowerCase();
        if (lower === 'italic' || lower === 'oblique') {
          safeDecls.push(`font-style:${lower}`);
        }
      } else if (prop === 'text-decoration' || prop === 'text-decoration-line') {
        const lower = val.toLowerCase();
        const parts = [];
        if (lower.includes('underline')) parts.push('underline');
        if (lower.includes('line-through')) parts.push('line-through');
        if (parts.length) {
          safeDecls.push(`text-decoration:${parts.join(' ')}`);
        }
      }
    }
    if (!safeDecls.length) continue;

    for (const sel of selectors) {
      const trimmedSel = sel.trim();
      // Match simple class selectors like .c1, span.c1, p.c2
      const clsMatch = trimmedSel.match(/^(?:[a-z0-9]+)?\.([A-Za-z0-9_-]+)$/i);
      if (!clsMatch) continue;
      const cls = clsMatch[1];
      const existing = classStyles.get(cls) || [];
      classStyles.set(cls, [...existing, ...safeDecls]);
    }
  }
  return classStyles;
}

function _parseColorToRgb(raw) {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (v === 'black' || v === 'windowtext') return [0, 0, 0];
  if (v === 'white') return [255, 255, 255];
  const hex3 = v.match(/^#([0-9a-f]{3})$/);
  if (hex3) {
    const h = hex3[1];
    return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
  }
  const hex6 = v.match(/^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/);
  if (hex6) {
    const h = hex6[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgb = v.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/);
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  return null;
}

function _isNeutralDarkOrLightColor(raw) {
  const rgb = _parseColorToRgb(raw);
  if (!rgb) {
    const v = (raw || '').trim().toLowerCase();
    return v === 'inherit' || v === 'initial' || v === 'unset' || v === 'transparent';
  }
  const [r, g, b] = rgb;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  // Strip black/near-black, white/near-white, and near-neutral dark/light grays so themes stay legible
  if (lum < 0.24 || lum > 0.82) return true;
  if (max - min < 20) return true;
  return false;
}

function _sanitizeInlineStyle(styleText, extraDecls = []) {
  const kept = new Map();
  const addDecl = (prop, val) => {
    const p = prop.trim().toLowerCase();
    const v = val.replace(/\s*!important\s*$/i, '').trim();
    if (!p || !v) return;
    if (v.toLowerCase().includes('expression(') || v.toLowerCase().includes('javascript:') || v.toLowerCase().includes('url(')) {
      return;
    }
    if (p === 'font-weight') {
      const lower = v.toLowerCase();
      const num = parseInt(lower, 10);
      if (lower === 'bold' || lower === 'bolder' || (Number.isFinite(num) && num >= 600)) {
        kept.set('font-weight', '700');
      }
    } else if (p === 'font-style') {
      const lower = v.toLowerCase();
      if (lower === 'italic' || lower === 'oblique') {
        kept.set('font-style', lower);
      }
    } else if (p === 'text-decoration' || p === 'text-decoration-line') {
      const lower = v.toLowerCase();
      const parts = [];
      if (lower.includes('underline')) parts.push('underline');
      if (lower.includes('line-through')) parts.push('line-through');
      if (parts.length) kept.set('text-decoration', parts.join(' '));
    } else if (p === 'text-align') {
      const lower = v.toLowerCase();
      if (['left', 'center', 'right', 'justify', 'start', 'end'].includes(lower)) {
        kept.set('text-align', lower);
      }
    } else if (p === 'vertical-align') {
      const lower = v.toLowerCase();
      if (['super', 'sub', 'top', 'middle', 'bottom', 'baseline'].includes(lower)) {
        kept.set('vertical-align', lower);
      }
    } else if (p === 'list-style-type') {
      if (/^[a-z-]+$/i.test(v)) kept.set('list-style-type', v.toLowerCase());
    } else if (p === 'color') {
      if (_parseColorToRgb(v) && !_isNeutralDarkOrLightColor(v)) {
        kept.set('color', v);
      }
    }
    // Intentionally drop background*, width, max-width, min-width, margin*, padding*, font-family, position, etc.
  };

  for (const decl of extraDecls) {
    const idx = decl.indexOf(':');
    if (idx !== -1) addDecl(decl.slice(0, idx), decl.slice(idx + 1));
  }
  if (styleText) {
    for (const decl of String(styleText).split(';')) {
      const idx = decl.indexOf(':');
      if (idx !== -1) addDecl(decl.slice(0, idx), decl.slice(idx + 1));
    }
  }
  if (!kept.size) return '';
  return Array.from(kept.entries()).map(([k, v]) => `${k}:${v}`).join(';');
}

function _sanitizeUrl(rawHref, { allowRelativeHash = false, isImage = false } = {}) {
  if (typeof rawHref !== 'string') return null;
  // Strip ASCII control chars & whitespace when checking protocol
  const cleaned = rawHref.trim();
  if (!cleaned) return null;
  const protoCheck = cleaned.replace(/[\u0000-\u0020]+/g, '');
  if (/^(javascript|vbscript):/i.test(protoCheck)) return null;
  if (/^data:text\/html/i.test(protoCheck)) return null;

  if (isImage) {
    if (/^https?:\/\//i.test(cleaned)) return cleaned;
    if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(protoCheck)) {
      return cleaned;
    }
    return null;
  }

  if (allowRelativeHash && cleaned.startsWith('#')) {
    return /^#[A-Za-z0-9_-]+$/.test(cleaned) ? cleaned : null;
  }

  // Unwrap Google Docs redirect URLs: https://www.google.com/url?q=...
  try {
    const u = new URL(cleaned);
    if (/^(www\.)?google\.com$/i.test(u.hostname) && u.pathname === '/url') {
      const target = u.searchParams.get('q') || u.searchParams.get('url');
      if (target) {
        return _sanitizeUrl(target, { allowRelativeHash: false, isImage: false });
      }
      return null;
    }
    if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') {
      return u.href;
    }
    return null;
  } catch {
    return null;
  }
}

// ── Lightweight Pure-JS HTML AST Parser (Node fallback when DOMParser unavailable) ──
function _parseHtmlFallback(rawHtml) {
  const root = { type: 'element', tag: 'root', attrs: {}, children: [] };
  const stack = [root];
  const src = String(rawHtml || '');
  let i = 0;

  const currentParent = () => stack[stack.length - 1] || root;

  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      const txt = src.slice(i);
      if (txt) currentParent().children.push({ type: 'text', text: _decodeEntities(txt) });
      break;
    }
    if (lt > i) {
      const txt = src.slice(i, lt);
      currentParent().children.push({ type: 'text', text: _decodeEntities(txt) });
    }

    // Comment or DOCTYPE
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    if (src.slice(lt, lt + 2).toLowerCase() === '<!') {
      const end = src.indexOf('>', lt + 2);
      i = end === -1 ? src.length : end + 1;
      continue;
    }

    // Closing tag
    if (src[lt + 1] === '/') {
      const gt = src.indexOf('>', lt + 2);
      if (gt === -1) break;
      const closeTag = src.slice(lt + 2, gt).trim().toLowerCase();
      for (let s = stack.length - 1; s > 0; s--) {
        if (stack[s].tag === closeTag) {
          stack.length = s;
          break;
        }
      }
      i = gt + 1;
      continue;
    }

    // Opening tag (scan > outside quotes)
    let j = lt + 1;
    let quote = null;
    while (j < src.length) {
      const ch = src[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else {
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '>') break;
      }
      j++;
    }
    if (j >= src.length) break;

    const rawTagContent = src.slice(lt + 1, j);
    const selfClosing = rawTagContent.endsWith('/');
    const tagContent = selfClosing ? rawTagContent.slice(0, -1).trim() : rawTagContent.trim();
    const spaceIdx = tagContent.search(/[\s\r\n\t]/);
    const tagName = (spaceIdx === -1 ? tagContent : tagContent.slice(0, spaceIdx)).toLowerCase();
    const attrStr = spaceIdx === -1 ? '' : tagContent.slice(spaceIdx + 1);

    const attrs = {};
    const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am;
    while ((am = attrRe.exec(attrStr)) !== null) {
      const key = am[1].toLowerCase();
      const val = am[2] ?? am[3] ?? am[4] ?? '';
      attrs[key] = _decodeEntities(val);
    }

    const el = { type: 'element', tag: tagName, attrs, children: [] };
    currentParent().children.push(el);
    i = j + 1;

    // Raw text elements (<style>, <script>)
    if (tagName === 'style' || tagName === 'script') {
      const closeRe = new RegExp(`</${tagName}\\s*>`, 'i');
      const rest = src.slice(i);
      const cm = closeRe.exec(rest);
      if (cm) {
        el.children.push({ type: 'text', text: rest.slice(0, cm.index) });
        i += cm.index + cm[0].length;
      } else {
        el.children.push({ type: 'text', text: rest });
        i = src.length;
      }
      continue;
    }

    if (!selfClosing && !VOID_TAGS.has(tagName)) {
      stack.push(el);
    }
  }
  return root;
}

function _findNode(node, tag) {
  if (!node || node.type !== 'element') return null;
  if (node.tag === tag) return node;
  for (const ch of node.children) {
    const found = _findNode(ch, tag);
    if (found) return found;
  }
  return null;
}

function _collectCssTextsAst(node, out = []) {
  if (!node || node.type !== 'element') return out;
  if (node.tag === 'style') {
    const txt = node.children.filter(c => c.type === 'text').map(c => c.text).join('');
    if (txt) out.push(txt);
    return out;
  }
  for (const ch of node.children) _collectCssTextsAst(ch, out);
  return out;
}

function _sanitizeAstAndRender(rawHtml) {
  const root = _parseHtmlFallback(rawHtml);
  const cssTexts = _collectCssTextsAst(root);
  const classStyles = _parseCssTextFormattingMap(cssTexts);
  const body = _findNode(root, 'body') || root;

  const headings = [];
  const plainChunks = [];

  function extractText(node) {
    if (!node) return '';
    if (node.type === 'text') return node.text;
    if (node.type !== 'element' || DANGEROUS_TAGS.has(node.tag)) return '';
    return node.children.map(extractText).join('');
  }

  function renderNode(node) {
    if (!node) return '';
    if (node.type === 'text') {
      plainChunks.push(node.text);
      return _escHtml(node.text);
    }
    if (node.type !== 'element') return '';
    const tag = node.tag;
    if (DANGEROUS_TAGS.has(tag)) return '';
    if (tag === 'html' || tag === 'head' || tag === 'body' || tag === 'root') {
      return node.children.map(renderNode).join('');
    }
    if (tag === 'br') {
      plainChunks.push('\n');
      return '<br>';
    }
    if (tag === 'hr') {
      plainChunks.push('\n');
      return '<hr>';
    }

    const attrsOut = {};
    const classList = (node.attrs.class || '').split(/\s+/).filter(Boolean);
    const extraDecls = [];
    for (const cls of classList) {
      const decls = classStyles.get(cls);
      if (decls) extraDecls.push(...decls);
    }
    const cleanStyle = _sanitizeInlineStyle(node.attrs.style || '', extraDecls);
    if (cleanStyle) attrsOut.style = cleanStyle;

    if (tag === 'a') {
      const safeHref = _sanitizeUrl(node.attrs.href || '', { allowRelativeHash: true });
      if (safeHref) {
        attrsOut.href = safeHref;
        if (!safeHref.startsWith('#')) {
          attrsOut.target = '_blank';
          attrsOut.rel = 'noopener noreferrer';
        }
      }
    } else if (tag === 'img') {
      const safeSrc = _sanitizeUrl(node.attrs.src || '', { isImage: true });
      if (!safeSrc) return '';
      attrsOut.src = safeSrc;
      if (node.attrs.alt) attrsOut.alt = node.attrs.alt;
    } else if (tag === 'td' || tag === 'th') {
      if (node.attrs.colspan && /^\d+$/.test(node.attrs.colspan)) attrsOut.colspan = node.attrs.colspan;
      if (node.attrs.rowspan && /^\d+$/.test(node.attrs.rowspan)) attrsOut.rowspan = node.attrs.rowspan;
    } else if (tag === 'ol' && node.attrs.start && /^\d+$/.test(node.attrs.start)) {
      attrsOut.start = node.attrs.start;
    }

    if (HEADING_TAGS.has(tag)) {
      const headingText = extractText(node).replace(/\s+/g, ' ').trim();
      if (headingText) {
        const hid = `gn-h-${headings.length}`;
        attrsOut.id = hid;
        headings.push({ id: hid, level: Number(tag[1]), text: headingText });
      }
    }

    const attrStr = Object.entries(attrsOut)
      .map(([k, v]) => ` ${k}="${_escHtml(v)}"`)
      .join('');

    if (VOID_TAGS.has(tag)) {
      return `<${tag}${attrStr}>`;
    }

    const innerHtml = node.children.map(renderNode).join('');
    if (BLOCK_TAGS.has(tag)) plainChunks.push('\n');
    if (tag === 'td' || tag === 'th') plainChunks.push('\t');
    return `<${tag}${attrStr}>${innerHtml}</${tag}>`;
  }

  const html = renderNode(body);
  const plainText = plainChunks.join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { html, plainText, headings };
}

function _sanitizeWithDomParser(rawHtml) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(String(rawHtml || ''), 'text/html');
  const cssTexts = Array.from(doc.querySelectorAll('style')).map(s => s.textContent || '');
  const classStyles = _parseCssTextFormattingMap(cssTexts);

  // Strip dangerous elements completely
  doc.querySelectorAll(Array.from(DANGEROUS_TAGS).join(',')).forEach(el => el.remove());

  const headings = [];
  const walk = (el) => {
    if (!el || el.nodeType !== 1) return;
    const tag = el.tagName.toLowerCase();
    if (DANGEROUS_TAGS.has(tag)) {
      el.remove();
      return;
    }

    const classNames = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
    const extraDecls = [];
    for (const cls of classNames) {
      const decls = classStyles.get(cls);
      if (decls) extraDecls.push(...decls);
    }
    const rawStyle = el.getAttribute('style') || '';

    // Capture only strictly allowlisted attributes before wiping all attributes
    const allowAttrs = {};
    if (tag === 'a') {
      const safeHref = _sanitizeUrl(el.getAttribute('href') || '', { allowRelativeHash: true });
      if (safeHref) {
        allowAttrs.href = safeHref;
        if (!safeHref.startsWith('#')) {
          allowAttrs.target = '_blank';
          allowAttrs.rel = 'noopener noreferrer';
        }
      }
    } else if (tag === 'img') {
      const safeSrc = _sanitizeUrl(el.getAttribute('src') || '', { isImage: true });
      if (!safeSrc) {
        el.remove();
        return;
      }
      allowAttrs.src = safeSrc;
      const alt = el.getAttribute('alt');
      if (alt) allowAttrs.alt = alt;
    } else if (tag === 'td' || tag === 'th') {
      const colspan = el.getAttribute('colspan');
      const rowspan = el.getAttribute('rowspan');
      if (colspan && /^\d+$/.test(colspan)) allowAttrs.colspan = colspan;
      if (rowspan && /^\d+$/.test(rowspan)) allowAttrs.rowspan = rowspan;
    } else if (tag === 'ol') {
      const start = el.getAttribute('start');
      if (start && /^\d+$/.test(start)) allowAttrs.start = start;
    }

    // Strict attribute allowlist: wipe all attributes (event handlers, xlink:href, srcset, bgcolor, width, height, id, class, style, etc.)
    while (el.attributes.length > 0) {
      el.removeAttribute(el.attributes[0].name);
    }

    const cleanStyle = _sanitizeInlineStyle(rawStyle, extraDecls);
    if (cleanStyle) el.setAttribute('style', cleanStyle);
    for (const [k, v] of Object.entries(allowAttrs)) {
      el.setAttribute(k, v);
    }

    if (HEADING_TAGS.has(tag)) {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) {
        const hid = `gn-h-${headings.length}`;
        el.setAttribute('id', hid);
        headings.push({ id: hid, level: Number(tag[1]), text });
      }
    }

    Array.from(el.children).forEach(walk);
  };

  if (doc.body) {
    Array.from(doc.body.children).forEach(walk);
  }

  const plainChunks = [];
  const collectText = (node) => {
    if (!node) return;
    if (node.nodeType === 3) {
      plainChunks.push(node.nodeValue || '');
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toLowerCase();
    if (tag === 'br') { plainChunks.push('\n'); return; }
    if (tag === 'hr') { plainChunks.push('\n'); return; }
    Array.from(node.childNodes).forEach(collectText);
    if (BLOCK_TAGS.has(tag)) plainChunks.push('\n');
    if (tag === 'td' || tag === 'th') plainChunks.push('\t');
  };
  if (doc.body) collectText(doc.body);

  const html = doc.body ? doc.body.innerHTML : '';
  const plainText = plainChunks.join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { html, plainText, headings };
}

/**
 * Pure/testable Google Docs HTML sanitizer & theme normalizer.
 * Strips XSS vectors, preserves safe bold/italic/underline formatting from <style>,
 * normalizes colors & widths for Chancery Light & Darkroom Casebook,
 * rewrites google.com/url?q= redirects, extracts heading anchors, and returns plainText.
 */
export function sanitizeGroupDocHtml(rawHtml) {
  if (typeof rawHtml !== 'string' || !rawHtml.trim()) {
    return { html: '', plainText: '', headings: [] };
  }
  if (typeof DOMParser !== 'undefined') {
    return _sanitizeWithDomParser(rawHtml);
  }
  return _sanitizeAstAndRender(rawHtml);
}

// ── Public Data / Search Provider API ────────────────────────────
export function getLinkedGroupDocsForSubject(subjectId = null) {
  const map = S.groupNotesBySubject && typeof S.groupNotesBySubject === 'object'
    ? S.groupNotesBySubject
    : {};

  if (subjectId) {
    const list = Array.isArray(map[subjectId]) ? map[subjectId] : [];
    return [...list]
      .sort((a, b) => ((a.order ?? 0) - (b.order ?? 0)) || ((a.addedAt ?? 0) - (b.addedAt ?? 0)))
      .map(d => ({ ...d, subjectId }));
  }

  const out = [];
  const subjOrder = new Map((S.subjects || []).map((s, idx) => [s.id, idx]));
  const keys = Object.keys(map)
    .filter(sid => !isSubjectArchived(sid))
    .sort((a, b) => (subjOrder.get(a) ?? 9999) - (subjOrder.get(b) ?? 9999));

  for (const sid of keys) {
    const list = Array.isArray(map[sid]) ? map[sid] : [];
    const sorted = [...list].sort((a, b) => ((a.order ?? 0) - (b.order ?? 0)) || ((a.addedAt ?? 0) - (b.addedAt ?? 0)));
    for (const d of sorted) {
      out.push({ ...d, subjectId: sid });
    }
  }
  return out;
}

export async function getGroupDocPlainText(docId, { allowFetch = true } = {}) {
  if (!docId) return null;
  try {
    const cached = await getCachedGroupDoc(docId);
    if (cached) {
      let plainText = typeof cached.plainText === 'string' ? cached.plainText : '';
      if (!plainText && cached.html) {
        plainText = sanitizeGroupDocHtml(cached.html).plainText;
      }
      if (plainText) {
        return {
          docId,
          name: cached.name || '',
          modifiedTime: cached.modifiedTime || '',
          webViewLink: cached.webViewLink || `https://docs.google.com/document/d/${encodeURIComponent(docId)}/edit`,
          plainText,
          fromCache: true,
        };
      }
    }

    if (!allowFetch) return null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
    if (!S.driveToken) {
      await ensureDriveTokenFresh().catch(() => null);
    }
    if (!S.driveToken) return null;

    const [meta, rawText] = await Promise.all([
      driveGetFileMeta(docId).catch(() => null),
      driveExportGoogleDoc(docId, 'text/plain'),
    ]);
    const name = meta?.name || cached?.name || 'Untitled Google Doc';
    const modifiedTime = meta?.modifiedTime || cached?.modifiedTime || '';
    const webViewLink = meta?.webViewLink || cached?.webViewLink || `https://docs.google.com/document/d/${encodeURIComponent(docId)}/edit`;

    await setCachedGroupDoc({
      doc_id: docId,
      name,
      modifiedTime,
      webViewLink,
      html: cached?.html || '',
      plainText: rawText || '',
      cachedAt: Date.now(),
    });

    return {
      docId,
      name,
      modifiedTime,
      webViewLink,
      plainText: rawText || '',
      fromCache: false,
    };
  } catch {
    return null;
  }
}

export async function linkGroupDocToSubject(subjectId, docInfo, { source = 'local' } = {}) {
  if (!subjectId || !docInfo?.id) return null;
  const currentMap = { ...(S.groupNotesBySubject || {}) };
  const existing = Array.isArray(currentMap[subjectId]) ? [...currentMap[subjectId]] : [];
  const idx = existing.findIndex(d => d.id === docInfo.id);
  const entry = {
    id: docInfo.id,
    name: (docInfo.name || 'Untitled Google Doc').trim(),
    webViewLink: docInfo.webViewLink || `https://docs.google.com/document/d/${encodeURIComponent(docInfo.id)}/edit`,
    modifiedTime: docInfo.modifiedTime || '',
    addedAt: idx >= 0 ? existing[idx].addedAt : Date.now(),
    order: idx >= 0 ? existing[idx].order : existing.length,
  };
  if (idx >= 0) existing[idx] = entry;
  else existing.push(entry);
  currentMap[subjectId] = existing;
  await dbSaveSubjectGroupNotes(currentMap, { source });
  return entry;
}

export async function unlinkGroupDocFromSubject(subjectId, docId, { source = 'local' } = {}) {
  if (!subjectId || !docId) return false;
  const currentMap = { ...(S.groupNotesBySubject || {}) };
  const existing = Array.isArray(currentMap[subjectId]) ? currentMap[subjectId] : [];
  const next = existing
    .filter(d => d.id !== docId)
    .map((d, i) => ({ ...d, order: i }));
  if (next.length) currentMap[subjectId] = next;
  else delete currentMap[subjectId];

  await dbSaveSubjectGroupNotes(currentMap, { source });

  // Only delete IDB cache if no other subject still links this doc
  const stillReferenced = Object.values(currentMap).some(arr => Array.isArray(arr) && arr.some(d => d.id === docId));
  if (!stillReferenced) {
    await deleteCachedGroupDoc(docId).catch(() => {});
  }
  return true;
}

// ── UI Helpers & Active Subject Resolution ───────────────────────
function _resolveActiveSubjectId(explicitSubjectId = null) {
  const visible = getVisibleSubjects();
  if (explicitSubjectId && (S.subjects || []).some(s => s.id === explicitSubjectId)) {
    return explicitSubjectId;
  }
  if (S.curPDF) {
    if (S.curPDF.folder_id) {
      const sid = getSubjectIdForFolder(S.curPDF.folder_id);
      if (sid) return sid;
    }
    if (S.curPDF.subject_id) return S.curPDF.subject_id;
  }
  const fdv = typeof document !== 'undefined' ? document.getElementById('folder-doc-viewer') : null;
  const isFolderOpen = Boolean(fdv && fdv.style && fdv.style.display && fdv.style.display !== 'none');
  if (isFolderOpen && S.activeFolderId) {
    const sid = getSubjectIdForFolder(S.activeFolderId);
    if (sid) return sid;
  }
  if (_activeSubjectId && visible.some(s => s.id === _activeSubjectId)) {
    return _activeSubjectId;
  }
  return visible[0]?.id || (S.subjects || [])[0]?.id || null;
}

function _formatSyncTime(tsOrIso) {
  if (!tsOrIso) return '';
  const d = typeof tsOrIso === 'number' ? new Date(tsOrIso) : new Date(tsOrIso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function _setSyncBadge(text, state = 'ok') {
  const el = document.getElementById('gn-sync-badge');
  if (!el) return;
  el.textContent = text;
  el.dataset.state = state;
}

function _setStatusBanner(message = '', { tone = 'warn', docUrl = '', showRetry = false, showSignIn = false } = {}) {
  const el = document.getElementById('gn-status-banner');
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.hidden = false;
  el.className = `gn-status-banner gn-status-banner--${tone}`;
  el.innerHTML = `
    <span class="gn-status-banner__msg">${_escHtml(message)}</span>
    <div class="gn-status-banner__acts">
      ${showSignIn ? '<button type="button" class="gn-mini-btn gn-mini-btn--accent" id="gn-banner-signin">Sign in</button>' : ''}
      ${showRetry ? '<button type="button" class="gn-mini-btn" id="gn-banner-retry">Retry</button>' : ''}
      ${docUrl ? '<button type="button" class="gn-mini-btn" id="gn-banner-open">Open in Google Docs</button>' : ''}
    </div>
  `;
  el.querySelector('#gn-banner-signin')?.addEventListener('click', () => {
    document.getElementById('drive-sign-btn')?.click();
  });
  el.querySelector('#gn-banner-retry')?.addEventListener('click', () => {
    const docs = getLinkedGroupDocsForSubject(_activeSubjectId);
    const doc = docs.find(d => d.id === _activeDocId);
    if (doc) _loadAndRenderDoc(_activeSubjectId, doc, { forceRefresh: true });
  });
  el.querySelector('#gn-banner-open')?.addEventListener('click', () => _openExternalUrl(docUrl));
}

function _renderSubjectSelect() {
  const sel = document.getElementById('gn-subject-select');
  if (!sel) return;
  const visible = getVisibleSubjects();
  const subjects = visible.length ? visible : (S.subjects || []);
  if (!subjects.length) {
    sel.innerHTML = '<option value="">No subjects yet</option>';
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  if (_activeSubjectId && !subjects.some(s => s.id === _activeSubjectId)) {
    const archivedMatch = (S.subjects || []).find(s => s.id === _activeSubjectId);
    if (archivedMatch) subjects.unshift(archivedMatch);
  }
  sel.innerHTML = subjects.map(s => {
    const count = getLinkedGroupDocsForSubject(s.id).length;
    const suffix = count > 0 ? ` (${count})` : '';
    return `<option value="${_escHtml(s.id)}">${_escHtml(s.name + suffix)}</option>`;
  }).join('');
  if (_activeSubjectId) sel.value = _activeSubjectId;
}

function _renderDocTabs() {
  const bar = document.getElementById('gn-doc-tabs-bar');
  if (!bar) return;
  const docs = _activeSubjectId ? getLinkedGroupDocsForSubject(_activeSubjectId) : [];

  const tabsHtml = docs.map(doc => {
    const active = doc.id === _activeDocId ? ' active' : '';
    return `
      <div class="gn-doc-tab${active}" data-doc-id="${_escHtml(doc.id)}" role="tab" aria-selected="${doc.id === _activeDocId ? 'true' : 'false'}" title="${_escHtml(doc.name)}">
        <button type="button" class="gn-doc-tab__label">${_escHtml(doc.name)}</button>
        <button type="button" class="gn-doc-tab__remove" title="Unlink Google Doc" aria-label="Unlink ${_escHtml(doc.name)}">×</button>
      </div>
    `;
  }).join('');

  bar.innerHTML = `
    <div class="gn-doc-tabs-scroll" role="tablist" aria-label="Linked Google Docs">${tabsHtml}</div>
    <button type="button" id="gn-add-doc-btn" class="gn-add-doc-btn" title="Link a Google Doc to this Subject" ${_activeSubjectId ? '' : 'disabled'}>+ Add Doc</button>
  `;

  bar.querySelectorAll('.gn-doc-tab').forEach(tab => {
    const docId = tab.dataset.docId;
    tab.querySelector('.gn-doc-tab__label')?.addEventListener('click', () => {
      const doc = docs.find(d => d.id === docId);
      if (!doc) return;
      _activeDocId = doc.id;
      _saveActiveDocPref(_activeSubjectId, doc.id);
      _renderDocTabs();
      _loadAndRenderDoc(_activeSubjectId, doc);
    });
    tab.querySelector('.gn-doc-tab__remove')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const doc = docs.find(d => d.id === docId);
      if (!doc) return;
      const subjName = (S.subjects || []).find(s => s.id === _activeSubjectId)?.name || 'this subject';
      if (typeof confirm === 'function' && !confirm(`Unlink "${doc.name}" from ${subjName}? (The original Google Doc in Drive is never modified or deleted.)`)) {
        return;
      }
      await unlinkGroupDocFromSubject(_activeSubjectId, docId);
      if (_activeDocId === docId) {
        const remaining = getLinkedGroupDocsForSubject(_activeSubjectId);
        _activeDocId = remaining[0]?.id || null;
        _saveActiveDocPref(_activeSubjectId, _activeDocId);
      }
      _renderSubjectSelect();
      _renderDocTabs();
      const nextDoc = getLinkedGroupDocsForSubject(_activeSubjectId).find(d => d.id === _activeDocId) || null;
      if (nextDoc) await _loadAndRenderDoc(_activeSubjectId, nextDoc);
      else _renderEmptyState();
    });
  });

  bar.querySelector('#gn-add-doc-btn')?.addEventListener('click', () => {
    _openAddDocModal();
  });
}

function _renderOutline(headings = []) {
  _currentHeadings = headings;
  const drawer = document.getElementById('gn-outline-drawer');
  const toggleBtn = document.getElementById('gn-outline-btn');
  if (toggleBtn) {
    toggleBtn.disabled = !headings.length;
    toggleBtn.classList.toggle('active', _outlineOpen && headings.length > 0);
    const countSpan = toggleBtn.querySelector('.gn-outline-count');
    if (countSpan) countSpan.textContent = headings.length ? ` (${headings.length})` : '';
  }
  if (!drawer) return;
  if (!_outlineOpen || !headings.length) {
    drawer.hidden = true;
    drawer.innerHTML = '';
    return;
  }
  drawer.hidden = false;
  drawer.innerHTML = headings.map(h => `
    <button type="button" class="gn-outline-item gn-outline-item--h${h.level}" data-target-id="${_escHtml(h.id)}" title="${_escHtml(h.text)}">
      ${_escHtml(h.text)}
    </button>
  `).join('');

  drawer.querySelectorAll('.gn-outline-item').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.targetId;
      const body = document.getElementById('gnotes-doc-body');
      const target = body && targetId ? body.querySelector(`#${CSS.escape(targetId)}`) : null;
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  });
}

function _renderEmptyState() {
  const body = document.getElementById('gnotes-doc-body');
  const openExtBtn = document.getElementById('gn-open-external-btn');
  const refreshBtn = document.getElementById('gn-refresh-btn');
  if (openExtBtn) openExtBtn.disabled = true;
  if (refreshBtn) refreshBtn.disabled = true;
  _setSyncBadge('', 'idle');
  _setStatusBanner('');
  _renderOutline([]);
  if (!body) return;

  const subjName = (S.subjects || []).find(s => s.id === _activeSubjectId)?.name || 'this Subject';
  body.innerHTML = `
    <div class="gn-empty-state">
      <div class="gn-empty-state__icon">
        <svg class="icon" aria-hidden="true"><use href="#i-book"/></svg>
      </div>
      <h4>No Group Notes linked to ${_escHtml(subjName)}</h4>
      <p>Link one or more shared Google Docs (class transes, digests, or group reviewers) to read them cleanly here alongside your PDFs — even offline.</p>
      <button type="button" class="btn-gold gn-empty-add-btn" ${_activeSubjectId ? '' : 'disabled'}>+ Link a Google Doc</button>
    </div>
  `;
  body.querySelector('.gn-empty-add-btn')?.addEventListener('click', () => _openAddDocModal());
}

function _formatDriveError(err) {
  if (!err) return 'Could not load Google Doc.';
  if (err.code === 'EXPORT_SIZE_LIMIT') {
    return 'This Google Doc exceeds Google Drive’s 10 MB export limit. Open it directly in Google Docs.';
  }
  if (err.code === 'FORBIDDEN') {
    return 'Permission denied (403). Make sure this Google Doc is shared with your signed-in Google account.';
  }
  if (err.code === 'NOT_FOUND') {
    return 'Google Doc not found (404). It may have been deleted or moved.';
  }
  if (err.code === 'AUTH_EXPIRED') {
    return 'Google Drive sign-in is required to fetch updates.';
  }
  return err.message || 'Could not load Google Doc.';
}

async function _loadAndRenderDoc(subjectId, docMeta, { forceRefresh = false } = {}) {
  const seq = ++_renderSeq;
  const body = document.getElementById('gnotes-doc-body');
  const openExtBtn = document.getElementById('gn-open-external-btn');
  const refreshBtn = document.getElementById('gn-refresh-btn');
  const docUrl = docMeta.webViewLink || `https://docs.google.com/document/d/${encodeURIComponent(docMeta.id)}/edit`;

  if (openExtBtn) {
    openExtBtn.disabled = false;
    openExtBtn.dataset.url = docUrl;
  }
  if (refreshBtn) refreshBtn.disabled = false;

  _setStatusBanner('');

  // 1. Render cached HTML immediately if present (zero spinner wait)
  let cached = null;
  try {
    cached = await getCachedGroupDoc(docMeta.id);
  } catch {}
  if (seq !== _renderSeq) return;

  if (cached && cached.html && body) {
    const sanitized = sanitizeGroupDocHtml(cached.html);
    body.innerHTML = sanitized.html || '<p class="gn-muted-note">This document appears to be empty.</p>';
    _renderOutline(sanitized.headings);
    _setSyncBadge(
      cached.cachedAt ? `Cached · ${_formatSyncTime(cached.cachedAt)}` : 'Offline cached',
      'cached'
    );
  } else if (body) {
    body.innerHTML = '<div class="gn-loading"><div class="gn-spinner"></div><span>Loading Google Doc…</span></div>';
    _renderOutline([]);
    _setSyncBadge('Loading…', 'loading');
  }

  // 2. Offline guard
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    if (cached && cached.html) {
      _setStatusBanner('Offline — showing cached copy.', { tone: 'warn', docUrl });
      _setSyncBadge(`Offline · ${_formatSyncTime(cached.cachedAt)}`, 'offline');
    } else if (body) {
      body.innerHTML = `
        <div class="gn-error-card">
          <h4>You’re offline</h4>
          <p>This Google Doc hasn’t been cached on this device yet. Reconnect to load and cache it for offline reading.</p>
          <button type="button" class="btn-sec" id="gn-err-open-btn">Open in Google Docs</button>
        </div>
      `;
      body.querySelector('#gn-err-open-btn')?.addEventListener('click', () => _openExternalUrl(docUrl));
      _setSyncBadge('Offline', 'offline');
    }
    return;
  }

  // 3. Ensure Google Drive token
  if (!S.driveToken) {
    await ensureDriveTokenFresh().catch(() => null);
  }
  if (seq !== _renderSeq) return;

  if (!S.driveToken) {
    if (cached && cached.html) {
      _setStatusBanner('Showing cached copy. Sign in to Google Drive to check for updates.', {
        tone: 'warn', docUrl, showSignIn: true,
      });
    } else if (body) {
      body.innerHTML = `
        <div class="gn-error-card">
          <h4>Google Drive sign-in required</h4>
          <p>Sign in to Google Drive to read "${_escHtml(docMeta.name)}" inside Legal Annotator.</p>
          <div class="gn-error-card__acts">
            <button type="button" class="btn-gold" id="gn-err-signin-btn">Sign in to Google Drive</button>
            <button type="button" class="btn-sec" id="gn-err-open-btn">Open in Google Docs</button>
          </div>
        </div>
      `;
      body.querySelector('#gn-err-signin-btn')?.addEventListener('click', () => document.getElementById('drive-sign-btn')?.click());
      body.querySelector('#gn-err-open-btn')?.addEventListener('click', () => _openExternalUrl(docUrl));
      _setSyncBadge('Sign-in required', 'warn');
    }
    return;
  }

  // 4. Check metadata & re-export if modified or uncached or forced
  try {
    const meta = await driveGetFileMeta(docMeta.id);
    if (seq !== _renderSeq) return;

    const latestUrl = meta?.webViewLink || docUrl;
    if (openExtBtn) openExtBtn.dataset.url = latestUrl;

    const isFreshCache = Boolean(
      !forceRefresh &&
      cached &&
      cached.html &&
      cached.modifiedTime &&
      meta?.modifiedTime &&
      cached.modifiedTime === meta.modifiedTime
    );

    if (isFreshCache) {
      _setSyncBadge(`Synced · ${_formatSyncTime(meta.modifiedTime || cached.cachedAt)}`, 'ok');
      if (meta?.name && meta.name !== docMeta.name) {
        await linkGroupDocToSubject(subjectId, { ...docMeta, name: meta.name, webViewLink: latestUrl, modifiedTime: meta.modifiedTime }, { source: 'cache' });
        _renderSubjectSelect();
        _renderDocTabs();
      }
      return;
    }

    if (cached && cached.html) {
      _setSyncBadge('Updating…', 'loading');
    }

    const rawHtml = await driveExportGoogleDoc(docMeta.id, 'text/html');
    if (seq !== _renderSeq) return;

    const { html, plainText, headings } = sanitizeGroupDocHtml(rawHtml);
    const now = Date.now();
    await setCachedGroupDoc({
      doc_id: docMeta.id,
      name: meta?.name || docMeta.name,
      modifiedTime: meta?.modifiedTime || docMeta.modifiedTime || '',
      webViewLink: latestUrl,
      html,
      plainText,
      cachedAt: now,
    });

    if (seq !== _renderSeq) return;
    if (body) {
      body.innerHTML = html || '<p class="gn-muted-note">This document appears to be empty.</p>';
    }
    _renderOutline(headings);
    _setSyncBadge(`Synced · ${_formatSyncTime(meta?.modifiedTime || now)}`, 'ok');

    if (
      meta?.name !== docMeta.name ||
      meta?.modifiedTime !== docMeta.modifiedTime ||
      latestUrl !== docMeta.webViewLink
    ) {
      await linkGroupDocToSubject(subjectId, {
        ...docMeta,
        name: meta?.name || docMeta.name,
        webViewLink: latestUrl,
        modifiedTime: meta?.modifiedTime || docMeta.modifiedTime || '',
      }, { source: 'cache' });
      _renderSubjectSelect();
      _renderDocTabs();
    } else {
      _emitGroupNotesChanged({ source: 'cache', subjectId, docId: docMeta.id });
    }

    if (cached && cached.html && !forceRefresh && meta?.modifiedTime !== cached.modifiedTime) {
      toast('Updated from Google Docs');
    }
  } catch (err) {
    if (seq !== _renderSeq) return;
    const msg = _formatDriveError(err);
    if (cached && cached.html) {
      _setStatusBanner(`${msg} Showing cached copy.`, {
        tone: 'warn',
        docUrl,
        showRetry: err.code !== 'EXPORT_SIZE_LIMIT',
        showSignIn: err.code === 'AUTH_EXPIRED',
      });
      _setSyncBadge('Cached (stale)', 'warn');
    } else if (body) {
      body.innerHTML = `
        <div class="gn-error-card">
          <h4>Could not load Google Doc</h4>
          <p>${_escHtml(msg)}</p>
          <div class="gn-error-card__acts">
            ${err.code === 'AUTH_EXPIRED' ? '<button type="button" class="btn-gold" id="gn-err-signin-btn">Sign in to Google Drive</button>' : ''}
            ${err.code !== 'EXPORT_SIZE_LIMIT' ? '<button type="button" class="btn-sec" id="gn-err-retry-btn">Retry</button>' : ''}
            <button type="button" class="btn-sec" id="gn-err-open-btn">Open in Google Docs</button>
          </div>
        </div>
      `;
      body.querySelector('#gn-err-signin-btn')?.addEventListener('click', () => document.getElementById('drive-sign-btn')?.click());
      body.querySelector('#gn-err-retry-btn')?.addEventListener('click', () => _loadAndRenderDoc(subjectId, docMeta, { forceRefresh: true }));
      body.querySelector('#gn-err-open-btn')?.addEventListener('click', () => _openExternalUrl(docUrl));
      _setSyncBadge('Error', 'err');
    }
  }
}

// ── Public Open / Close / Search Highlight API ───────────────────
export async function openGroupNotesForSubject(subjectId = null, opts = {}) {
  const panel = document.getElementById('group-notes-panel');
  if (!panel) return;

  closeOtherPanels('group-notes-panel');
  panel.classList.add('open');

  _activeSubjectId = _resolveActiveSubjectId(subjectId);
  panel.dataset.subjectId = _activeSubjectId || '';
  S.activeGroupSubjectId = _activeSubjectId || null;
  _renderSubjectSelect();

  const docs = _activeSubjectId ? getLinkedGroupDocsForSubject(_activeSubjectId) : [];
  let chosenDoc = null;
  if (opts?.docId) {
    chosenDoc = docs.find(d => d.id === opts.docId) || null;
  }
  if (!chosenDoc && _activeSubjectId && _activeDocBySubj[_activeSubjectId]) {
    chosenDoc = docs.find(d => d.id === _activeDocBySubj[_activeSubjectId]) || null;
  }
  if (!chosenDoc) {
    chosenDoc = docs[0] || null;
  }

  _activeDocId = chosenDoc?.id || null;
  if (_activeSubjectId && _activeDocId) _saveActiveDocPref(_activeSubjectId, _activeDocId);
  _renderDocTabs();

  if (chosenDoc) {
    await _loadAndRenderDoc(_activeSubjectId, chosenDoc, { forceRefresh: Boolean(opts?.forceRefresh) });
    if (opts?.highlightQuery) {
      const bodyEl = document.getElementById('gnotes-doc-body');
      if (bodyEl) {
        try {
          const { highlightAndScrollInElement } = await import('./panel-find.js');
          highlightAndScrollInElement?.(bodyEl, opts.highlightQuery);
        } catch {}
      }
    }
  } else {
    _renderEmptyState();
  }
}

export function closeGroupNotes() {
  const panel = document.getElementById('group-notes-panel');
  if (panel) {
    panel.classList.remove('open');
    delete panel.dataset.subjectId;
  }
  S.activeGroupSubjectId = null;
}

export async function openGroupDocAndHighlight(subjectId, docId, query = '') {
  await openGroupNotesForSubject(subjectId, { docId, highlightQuery: query });
}

// ── Add Google Doc Modal ─────────────────────────────────────────
function _switchAddModalTab(tabName) {
  const modal = document.getElementById('mo-add-group-doc');
  if (!modal) return;
  modal.querySelectorAll('.gn-add-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.gnTab === tabName);
  });
  const pastePane = document.getElementById('gn-add-pane-paste');
  const browsePane = document.getElementById('gn-add-pane-browse');
  if (pastePane) pastePane.hidden = tabName !== 'paste';
  if (browsePane) browsePane.hidden = tabName !== 'browse';
  if (tabName === 'browse') {
    _refreshDriveBrowser({ reset: true });
  }
}

function _openAddDocModal() {
  if (!_activeSubjectId) {
    toast('Create or select a Subject first.');
    return;
  }
  const subjName = (S.subjects || []).find(s => s.id === _activeSubjectId)?.name || 'Subject';
  const subLabel = document.getElementById('gn-add-modal-subj');
  if (subLabel) subLabel.textContent = subjName;

  const input = document.getElementById('gn-link-input');
  const errEl = document.getElementById('gn-link-error');
  if (input) input.value = '';
  if (errEl) { errEl.textContent = ''; errEl.hidden = true; }

  _switchAddModalTab('paste');
  openModal('mo-add-group-doc');
  setTimeout(() => input?.focus(), 60);
}

async function _handlePasteLinkSubmit() {
  const input = document.getElementById('gn-link-input');
  const errEl = document.getElementById('gn-link-error');
  const submitBtn = document.getElementById('gn-link-submit-btn');
  const raw = input?.value || '';
  const docId = parseGoogleDocId(raw);

  if (!docId) {
    if (errEl) {
      errEl.textContent = 'Please paste a valid Google Docs URL or Drive file ID.';
      errEl.hidden = false;
    }
    return;
  }
  if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Checking…'; }

  try {
    let meta = null;
    if (S.driveToken || await ensureDriveTokenFresh().catch(() => null)) {
      meta = await driveGetFileMeta(docId);
      if (meta?.mimeType && meta.mimeType !== 'application/vnd.google-apps.document') {
        throw new Error('That link is not a Google Doc (only Google Docs documents are supported).');
      }
    } else {
      throw new Error('Please sign in to Google Drive first so we can verify and read this Google Doc.');
    }

    const saved = await linkGroupDocToSubject(_activeSubjectId, {
      id: docId,
      name: meta?.name || 'Untitled Google Doc',
      webViewLink: meta?.webViewLink || `https://docs.google.com/document/d/${encodeURIComponent(docId)}/edit`,
      modifiedTime: meta?.modifiedTime || '',
    });

    closeModal('mo-add-group-doc');
    toast(`Linked "${saved.name}"`);
    await openGroupNotesForSubject(_activeSubjectId, { docId: saved.id });
  } catch (err) {
    if (errEl) {
      errEl.textContent = _formatDriveError(err);
      errEl.hidden = false;
    }
  } finally {
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Link Google Doc'; }
  }
}

async function _refreshDriveBrowser({ reset = true } = {}) {
  const listEl = document.getElementById('gn-drive-list');
  const moreBtn = document.getElementById('gn-drive-more-btn');
  const searchInp = document.getElementById('gn-drive-search-input');
  if (!listEl) return;

  if (reset) {
    _driveNextPageToken = null;
    listEl.innerHTML = '<div class="gn-drive-empty">Loading Google Docs…</div>';
  }
  if (moreBtn) moreBtn.hidden = true;

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    listEl.innerHTML = '<div class="gn-drive-empty">Offline — reconnect to browse Google Drive.</div>';
    return;
  }

  if (!S.driveToken) {
    await ensureDriveTokenFresh().catch(() => null);
  }
  if (!S.driveToken) {
    listEl.innerHTML = `
      <div class="gn-drive-empty">
        <p style="margin-bottom:8px;">Sign in to Google Drive to browse your Docs and Shared With Me files.</p>
        <button type="button" class="btn-gold" id="gn-drive-signin-inline">Sign in to Google Drive</button>
      </div>
    `;
    listEl.querySelector('#gn-drive-signin-inline')?.addEventListener('click', () => {
      document.getElementById('drive-sign-btn')?.click();
    });
    return;
  }

  try {
    const query = searchInp?.value?.trim() || '';
    const res = await driveListGoogleDocs({
      query,
      pageToken: reset ? null : _driveNextPageToken,
      pageSize: 30,
    });
    _driveNextPageToken = res.nextPageToken || null;
    const files = res.files || [];

    if (reset && !files.length) {
      listEl.innerHTML = '<div class="gn-drive-empty">No matching Google Docs found.</div>';
      return;
    }

    const linkedSet = new Set(getLinkedGroupDocsForSubject(_activeSubjectId).map(d => d.id));
    const rowsHtml = files.map(f => {
      const owner = f.owners?.[0]?.displayName || f.owners?.[0]?.emailAddress || '';
      const isShared = Boolean(f.shared || f.driveId);
      const isLinked = linkedSet.has(f.id);
      const modStr = _formatSyncTime(f.modifiedTime);
      return `
        <button type="button" class="gn-drive-row${isLinked ? ' is-linked' : ''}" data-doc-id="${_escHtml(f.id)}" data-doc-name="${_escHtml(f.name || 'Untitled')}" data-doc-url="${_escHtml(f.webViewLink || '')}" data-doc-mod="${_escHtml(f.modifiedTime || '')}">
          <div class="gn-drive-row__main">
            <span class="gn-drive-row__title">${_escHtml(f.name || 'Untitled Google Doc')}</span>
            <span class="gn-drive-row__meta">
              ${owner ? _escHtml(owner) + ' · ' : ''}${modStr ? 'Modified ' + _escHtml(modStr) : ''}
            </span>
          </div>
          <div class="gn-drive-row__badges">
            ${isShared ? '<span class="gn-badge gn-badge--shared">Shared</span>' : ''}
            ${isLinked ? '<span class="gn-badge gn-badge--linked">Linked</span>' : ''}
          </div>
        </button>
      `;
    }).join('');

    if (reset) listEl.innerHTML = rowsHtml;
    else listEl.insertAdjacentHTML('beforeend', rowsHtml);

    listEl.querySelectorAll('.gn-drive-row:not([data-wired])').forEach(row => {
      row.setAttribute('data-wired', '1');
      row.addEventListener('click', async () => {
        const saved = await linkGroupDocToSubject(_activeSubjectId, {
          id: row.dataset.docId,
          name: row.dataset.docName,
          webViewLink: row.dataset.docUrl,
          modifiedTime: row.dataset.docMod,
        });
        closeModal('mo-add-group-doc');
        toast(`Linked "${saved.name}"`);
        await openGroupNotesForSubject(_activeSubjectId, { docId: saved.id });
      });
    });

    if (moreBtn) {
      moreBtn.hidden = !_driveNextPageToken;
    }
  } catch (err) {
    if (reset) {
      listEl.innerHTML = `<div class="gn-drive-empty">${_escHtml(_formatDriveError(err))}</div>`;
    } else {
      toast(_formatDriveError(err));
    }
  }
}

// ── Panel Resizer (matches #notepad-panel behavior) ──────────────
function _initPanelResizer() {
  const panel = document.getElementById('group-notes-panel');
  const handle = document.getElementById('gn-resize-handle');
  if (!panel || !handle) return;

  const savedWidth = safeStorageGet(PANEL_WIDTH_STORAGE_KEY);
  if (savedWidth) {
    const w = parseInt(savedWidth, 10);
    if (w >= 300 && w <= window.innerWidth * 0.85) {
      panel.style.width = `${w}px`;
    }
  }

  let isResizing = false;
  let startX = 0;
  let startWidth = 0;

  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    isResizing = true;
    startX = e.clientX;
    startWidth = panel.offsetWidth;
    try { handle.setPointerCapture(e.pointerId); } catch {}
    handle.classList.add('resizing');
    panel.style.transition = 'none';
    document.body.style.cursor = 'ew-resize';
    document.body.style.userSelect = 'none';
  });

  handle.addEventListener('pointermove', (e) => {
    if (!isResizing) return;
    const deltaX = startX - e.clientX;
    const maxW = Math.floor(window.innerWidth * 0.85);
    const newWidth = Math.max(300, Math.min(maxW, startWidth + deltaX));
    panel.style.width = `${newWidth}px`;
  });

  const stopResize = (e) => {
    if (!isResizing) return;
    isResizing = false;
    handle.classList.remove('resizing');
    panel.style.transition = '';
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    try { handle.releasePointerCapture(e.pointerId); } catch {}
    safeStorageSet(PANEL_WIDTH_STORAGE_KEY, panel.offsetWidth);
  };

  handle.addEventListener('pointerup', stopResize);
  handle.addEventListener('pointercancel', stopResize);
}

// ── Module Initialization ────────────────────────────────────────
export function initGroupNotes() {
  if (_initialized) return;
  _initialized = true;

  _initPanelResizer();

  // Top-bar toggle button
  document.getElementById('btn-group-notes')?.addEventListener('click', () => {
    const panel = document.getElementById('group-notes-panel');
    if (panel?.classList.contains('open')) {
      closeGroupNotes();
    } else {
      openGroupNotesForSubject(null);
    }
  });

  // Panel close button
  document.getElementById('gn-close')?.addEventListener('click', closeGroupNotes);

  // Subject selector dropdown
  document.getElementById('gn-subject-select')?.addEventListener('change', (e) => {
    const nextSubjId = e.target.value;
    if (!nextSubjId) return;
    openGroupNotesForSubject(nextSubjId);
  });

  // Outline toggle
  document.getElementById('gn-outline-btn')?.addEventListener('click', () => {
    _outlineOpen = !_outlineOpen;
    _renderOutline(_currentHeadings);
  });

  // Refresh button
  document.getElementById('gn-refresh-btn')?.addEventListener('click', () => {
    const docs = _activeSubjectId ? getLinkedGroupDocsForSubject(_activeSubjectId) : [];
    const doc = docs.find(d => d.id === _activeDocId);
    if (doc) _loadAndRenderDoc(_activeSubjectId, doc, { forceRefresh: true });
  });

  // Open in Google Docs button
  document.getElementById('gn-open-external-btn')?.addEventListener('click', (e) => {
    const url = e.currentTarget?.dataset?.url;
    if (url) _openExternalUrl(url);
  });

  // Intercept anchor clicks inside #gnotes-doc-body (Desktop WebView2 + TOC anchors)
  document.getElementById('gnotes-doc-body')?.addEventListener('click', (e) => {
    const anchor = e.target.closest('a[href]');
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    if (href.startsWith('#')) {
      e.preventDefault();
      const target = document.getElementById('gnotes-doc-body')?.querySelector(`#${CSS.escape(href.slice(1))}`);
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (/^https?:\/\//i.test(anchor.href)) {
      e.preventDefault();
      _openExternalUrl(anchor.href);
    }
  });

  // Add Google Doc Modal wiring
  document.querySelectorAll('#mo-add-group-doc .gn-add-tab').forEach(btn => {
    btn.addEventListener('click', () => _switchAddModalTab(btn.dataset.gnTab));
  });
  document.getElementById('gn-link-submit-btn')?.addEventListener('click', _handlePasteLinkSubmit);
  document.getElementById('gn-link-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      _handlePasteLinkSubmit();
    }
  });
  document.getElementById('gn-drive-search-input')?.addEventListener('input', () => {
    clearTimeout(_driveSearchTimer);
    _driveSearchTimer = setTimeout(() => _refreshDriveBrowser({ reset: true }), 260);
  });
  document.getElementById('gn-drive-more-btn')?.addEventListener('click', () => {
    _refreshDriveBrowser({ reset: false });
  });

  // React to cross-tab / cloud sync updates only (never self-triggered local/cache emits)
  window.addEventListener('la:group-notes-changed', (ev) => {
    if (ev?.detail?.source !== 'sync') return;
    const panel = document.getElementById('group-notes-panel');
    if (!panel?.classList.contains('open')) return;
    _renderSubjectSelect();
    const docs = _activeSubjectId ? getLinkedGroupDocsForSubject(_activeSubjectId) : [];
    if (_activeDocId && !docs.some(d => d.id === _activeDocId)) {
      _activeDocId = docs[0]?.id || null;
      _saveActiveDocPref(_activeSubjectId, _activeDocId);
    }
    _renderDocTabs();
    const doc = docs.find(d => d.id === _activeDocId);
    if (doc) _loadAndRenderDoc(_activeSubjectId, doc);
    else _renderEmptyState();
  });
}
