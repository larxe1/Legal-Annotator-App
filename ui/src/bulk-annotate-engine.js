// ═══════════════════════════════════════════════════════════════════════════
// BULK ANNOTATE ENGINE — pure parsing, Markdown/HTML rendering, PDF text
// stream construction, hierarchical anti-TOC matching, and duplicate checks.
// Zero DOM-required side effects so it runs identically in browser & Node.
// ═══════════════════════════════════════════════════════════════════════════

// ───────────────────────────────────────────────────────────────────────────
// 1. HTML -> MARKDOWN CONVERTER (Smart Paste from Gemini / NotebookLM)
// ───────────────────────────────────────────────────────────────────────────

const CITATION_CHIP_RE = /^(?:[A-Za-z0-9][A-Za-z0-9 _\-()\[\],&']{0,90}\.pdf\s*(?:\+\s*\d+)?|\[[^\]]+\]\s+[^.!?\n]{2,120}\(\d{4}\)[^.!?\n]{0,80}\+\s*\d+)$/i;

function _decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&mdash;|&#8212;/gi, '—')
    .replace(/&ndash;|&#8211;/gi, '–')
    .replace(/&ldquo;|&#8220;/gi, '“')
    .replace(/&rdquo;|&#8221;/gi, '”')
    .replace(/&lsquo;|&#8216;/gi, '‘')
    .replace(/&rsquo;|&#8217;/gi, '’')
    .replace(/&hellip;|&#8230;/gi, '…')
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

function _wrapInlineMarker(text, marker) {
  if (!text || !text.trim()) return text || '';
  const lead = text.match(/^\s*/)[0];
  const trail = text.match(/\s*$/)[0];
  const core = text.slice(lead.length, text.length - trail.length);
  if (!core) return text;
  return `${lead}${marker}${core}${marker}${trail}`;
}

function _isCitationChipText(text) {
  const trimmed = String(text || '').replace(/\u00a0/g, ' ').trim();
  if (!trimmed) return false;
  return CITATION_CHIP_RE.test(trimmed);
}

function _domNodeToMarkdown(node, ctx = { listDepth: 0 }) {
  if (!node) return '';
  if (node.nodeType === 3) {
    // Text node
    return String(node.nodeValue || '').replace(/\u00a0/g, ' ');
  }
  if (node.nodeType !== 1) return '';

  const tag = String(node.tagName || '').toLowerCase();
  if (tag === 'button' || tag === 'svg' || tag === 'style' || tag === 'script' || tag === 'noscript') {
    return '';
  }

  const childrenToMd = (childCtx = ctx) => {
    let out = '';
    const kids = node.childNodes || [];
    for (let i = 0; i < kids.length; i++) {
      out += _domNodeToMarkdown(kids[i], childCtx);
    }
    return out;
  };

  if (tag === 'br') return '\n';
  if (tag === 'hr') return '\n\n---\n\n';

  if (/^h[1-6]$/.test(tag)) {
    const level = parseInt(tag[1], 10);
    const inner = childrenToMd().replace(/\s*\n+\s*/g, ' ').trim();
    if (!inner) return '';
    return `\n\n${'#'.repeat(level)} ${inner}\n\n`;
  }

  if (tag === 'blockquote') {
    const inner = childrenToMd().trim();
    if (!inner) return '';
    const quoted = inner
      .split('\n')
      .map(line => (line.trim() ? `> ${line.trim()}` : '>'))
      .join('\n');
    return `\n\n${quoted}\n\n`;
  }

  if (tag === 'table') {
    const trNodes = Array.from(node.querySelectorAll ? node.querySelectorAll('tr') : []);
    if (!trNodes.length) return '';
    const rows = [];
    for (const tr of trNodes) {
      const cells = Array.from(tr.children || [])
        .filter(c => {
          const ct = String(c.tagName || '').toLowerCase();
          return ct === 'th' || ct === 'td';
        })
        .map(c =>
          _domNodeToMarkdown(c, ctx)
            .replace(/\s*\n+\s*/g, ' ')
            .replace(/\|/g, '\\|')
            .trim()
        );
      if (cells.length) rows.push(cells);
    }
    if (!rows.length) return '';
    const colCount = Math.max(...rows.map(r => r.length));
    const padRow = r => {
      const copy = r.slice();
      while (copy.length < colCount) copy.push('');
      return `| ${copy.join(' | ')} |`;
    };
    const header = padRow(rows[0]);
    const divider = `| ${Array(colCount).fill('---').join(' | ')} |`;
    const body = rows.slice(1).map(padRow);
    return `\n\n${[header, divider, ...body].join('\n')}\n\n`;
  }

  if (tag === 'ul' || tag === 'ol') {
    const isOrdered = tag === 'ol';
    const indent = '  '.repeat(ctx.listDepth || 0);
    const items = [];
    let idx = 1;
    const kids = node.children || node.childNodes || [];
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i];
      if (!child || child.nodeType !== 1) continue;
      const ctag = String(child.tagName || '').toLowerCase();
      if (ctag !== 'li') {
        const extra = _domNodeToMarkdown(child, ctx).trim();
        if (extra) items.push(extra);
        continue;
      }
      const prefix = isOrdered ? `${indent}${idx++}. ` : `${indent}* `;
      // Process li children separating nested lists from inline/block text
      let liText = '';
      const nestedBlocks = [];
      const liKids = child.childNodes || [];
      for (let j = 0; j < liKids.length; j++) {
        const lk = liKids[j];
        if (lk.nodeType === 1 && (String(lk.tagName || '').toLowerCase() === 'ul' || String(lk.tagName || '').toLowerCase() === 'ol')) {
          const nested = _domNodeToMarkdown(lk, { listDepth: (ctx.listDepth || 0) + 1 }).trimEnd();
          if (nested.trim()) nestedBlocks.push(nested.replace(/^\n+/, ''));
        } else {
          liText += _domNodeToMarkdown(lk, { listDepth: (ctx.listDepth || 0) + 1 });
        }
      }
      const cleanedLines = liText
        .replace(/^\n+|\n+$/g, '')
        .split('\n')
        .map(l => l.trim())
        .filter((l, k, arr) => l.length > 0 || (k > 0 && k < arr.length - 1));
      const firstLine = cleanedLines.shift() || '';
      let itemStr = `${prefix}${firstLine}`;
      if (cleanedLines.length) {
        const contIndent = ' '.repeat(prefix.length);
        itemStr += '\n' + cleanedLines.map(l => (l ? `${contIndent}${l}` : '')).join('\n');
      }
      if (nestedBlocks.length) {
        itemStr += '\n' + nestedBlocks.join('\n');
      }
      items.push(itemStr);
    }
    if (!items.length) return '';
    return ctx.listDepth > 0 ? `\n${items.join('\n')}\n` : `\n\n${items.join('\n')}\n\n`;
  }

  if (tag === 'strong' || tag === 'b') {
    return _wrapInlineMarker(childrenToMd(), '**');
  }
  if (tag === 'em' || tag === 'i') {
    return _wrapInlineMarker(childrenToMd(), '*');
  }
  if (tag === 'code') {
    const raw = (node.textContent || '').replace(/`/g, "'");
    if (!raw) return '';
    return `\`${raw}\``;
  }
  if (tag === 'pre') {
    const raw = (node.textContent || '').trim();
    if (!raw) return '';
    return `\n\n\`\`\`\n${raw}\n\`\`\`\n\n`;
  }
  if (tag === 'a') {
    const label = childrenToMd().trim();
    const href = (node.getAttribute && node.getAttribute('href')) || '';
    if (!label) return '';
    if (/^(?:https?:\/\/|mailto:)/i.test(href)) {
      return `[${label}](${href})`;
    }
    return label;
  }
  if (tag === 'p') {
    const inner = childrenToMd().trim();
    if (!inner) return '';
    return `\n\n${inner}\n\n`;
  }
  if (tag === 'div' || tag === 'section' || tag === 'article' || tag === 'header' || tag === 'footer') {
    const inner = childrenToMd();
    if (!inner.trim()) return '';
    return `\n${inner.replace(/^\n+|\n+$/g, '')}\n`;
  }

  // Default inline element (span, font, etc.)
  return childrenToMd();
}

function _fallbackHtmlToMarkdown(html) {
  let s = String(html || '');
  // Strip script, style, svg, button blocks
  s = s.replace(/<(script|style|svg|button|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  // Strip citation / source-chip / grounding elements (span/div/a/sup)
  s = s.replace(
    /<(span|div|a|sup)\b[^>]*(?:class\s*=\s*["'][^"']*(?:citation|source-chip|grounding)[^"']*["']|data-citation\b)[^>]*>[\s\S]*?<\/\1>/gi,
    ''
  );
  // Strip inline <span> whose text matches citation chip pattern
  s = s.replace(/<span\b[^>]*>([^<]*)<\/span>/gi, (m, inner) => {
    const decoded = _decodeHtmlEntities(inner);
    return _isCitationChipText(decoded) ? '' : inner;
  });

  // Tables
  s = s.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_, tblInner) => {
    const rows = [];
    const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let trM;
    while ((trM = trRe.exec(tblInner)) !== null) {
      const cells = [];
      const cellRe = /<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi;
      let cM;
      while ((cM = cellRe.exec(trM[1])) !== null) {
        const cellMd = _fallbackHtmlToMarkdown(cM[1]).replace(/\s*\n+\s*/g, ' ').replace(/\|/g, '\\|').trim();
        cells.push(cellMd);
      }
      if (cells.length) rows.push(cells);
    }
    if (!rows.length) return '';
    const cols = Math.max(...rows.map(r => r.length));
    const pad = r => `| ${r.concat(Array(Math.max(0, cols - r.length)).fill('')).join(' | ')} |`;
    const div = `| ${Array(cols).fill('---').join(' | ')} |`;
    return `\n\n${[pad(rows[0]), div, ...rows.slice(1).map(pad)].join('\n')}\n\n`;
  });

  // Headings
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, inner) => {
    const text = _fallbackHtmlToMarkdown(inner).replace(/\s*\n+\s*/g, ' ').trim();
    return text ? `\n\n${'#'.repeat(Number(lvl))} ${text}\n\n` : '';
  });

  // Blockquotes
  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner) => {
    const text = _fallbackHtmlToMarkdown(inner).trim();
    if (!text) return '';
    return '\n\n' + text.split('\n').map(l => (l.trim() ? `> ${l.trim()}` : '>')).join('\n') + '\n\n';
  });

  // Ordered & unordered lists (handles single-level cleanly; nested iteratively from inside out)
  let prev;
  do {
    prev = s;
    s = s.replace(/<(ul|ol)\b[^>]*>((?:(?!<(?:ul|ol)\b)[\s\S])*?)<\/\1>/gi, (_, listTag, inner) => {
      const isOl = listTag.toLowerCase() === 'ol';
      let idx = 1;
      const items = [];
      const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
      let liM;
      while ((liM = liRe.exec(inner)) !== null) {
        const content = _fallbackHtmlToMarkdown(liM[1]).trim();
        const lines = content.split('\n');
        const prefix = isOl ? `${idx++}. ` : '* ';
        const formatted = lines
          .map((l, k) => (k === 0 ? `${prefix}${l}` : `  ${l}`))
          .join('\n');
        items.push(formatted);
      }
      return items.length ? `\n\n${items.join('\n')}\n\n` : '';
    });
  } while (s !== prev);

  // Horizontal rules & breaks
  s = s.replace(/<hr\b[^>]*\/?>/gi, '\n\n---\n\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');

  // Inline formatting
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) => `\`${_decodeHtmlEntities(inner.replace(/<[^>]+>/g, ''))}\``);
  s = s.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, inner) => _wrapInlineMarker(_fallbackHtmlToMarkdown(inner), '**'));
  s = s.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, inner) => _wrapInlineMarker(_fallbackHtmlToMarkdown(inner), '*'));
  s = s.replace(/<a\b[^>]*href\s*=\s*["'](https?:\/\/[^"']+|mailto:[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
    const label = _fallbackHtmlToMarkdown(inner).trim();
    return label ? `[${label}](${href})` : '';
  });

  // Paragraphs & divs
  s = s.replace(/<\/p\s*>/gi, '\n\n').replace(/<p\b[^>]*>/gi, '\n\n');
  s = s.replace(/<\/(?:div|section|article|header|footer)\s*>/gi, '\n').replace(/<(?:div|section|article|header|footer)\b[^>]*>/gi, '\n');

  // Strip remaining tags & decode entities
  s = s.replace(/<[^>]+>/g, '');
  s = _decodeHtmlEntities(s);
  return s;
}

export function convertPastedHtmlToMarkdown(html) {
  if (!html || typeof html !== 'string') return '';
  let md = '';

  if (typeof DOMParser !== 'undefined') {
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(html, 'text/html');
      const root = doc && doc.body;
      if (root && typeof root.querySelectorAll === 'function') {
        // Strip Gemini / NotebookLM citation chips & non-content elements
        const removeSelectors = [
          'button', 'svg', 'style', 'script', 'noscript',
          '[class*="citation"]', '[class*="source-chip"]',
          '[class*="grounding"]', '[data-citation]',
        ].join(',');
        root.querySelectorAll(removeSelectors).forEach(el => el.remove());

        // Strip inline <span> whose trimmed text matches citation chip pattern
        root.querySelectorAll('span').forEach(span => {
          if (_isCitationChipText(span.textContent)) {
            span.remove();
          }
        });

        md = _domNodeToMarkdown(root, { listDepth: 0 });
      } else {
        md = _fallbackHtmlToMarkdown(html);
      }
    } catch {
      md = _fallbackHtmlToMarkdown(html);
    }
  } else {
    md = _fallbackHtmlToMarkdown(html);
  }

  return md
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b\ufeff]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ───────────────────────────────────────────────────────────────────────────
// 2. CODAL ANNOTATION PARSER
// ───────────────────────────────────────────────────────────────────────────

const OVERVIEW_SUBHEADING_RE = /overarch|general\s+(?:provision\s+)?overview|provision\s+overview|doctrin|foundation|procedural\s+mechanics|summary\s*&?\s*mechanics|background/i;
const PHRASES_SUBHEADING_RE = /phrase[\s\-]*by[\s\-]*phrase|per[\s\-]*phrase|clause[\s\-]*by[\s\-]*clause|element[\s\-]*by[\s\-]*element|sentence[\s\-]*by[\s\-]*sentence|textual\s+breakdown|line[\s\-]*by[\s\-]*line|phrase\s+(?:breakdown|annotat)|pharse/i;
const PERMUTATIONS_SUBHEADING_RE = /permut|hypothetical|illustrative\s+(?:problem|example|case)|bar\s+(?:question|problem|permut)|situational|q\s*&\s*a/i;

const RULE_HEADING_RE = /^(?:#{1,6}\s+)?(?:\*{1,3}|_{1,3})?\s*((?:Rule|Title|Chapter|Book|Part)\s+[A-Z0-9IVXLCDM]+(?:[\.\-][A-Za-z0-9]+)?(?:\s*[:—–\-]\s*.*)?)\s*(?:\*{1,3}|_{1,3})?$/i;

const PROVISION_START_RE = /^(Section|Sec\.?|Article|Art\.?|Paragraph|Par\.?|§)\s+(\d+[A-Za-z\-]*)(.*)$/i;

const PLAIN_PROSE_VERBS_RE = /^(?:provides?|requires?|states?|applies?|governs?|mandates?|allows?|permits?|forbids?|prohibits?|defines?|establishes?|enumerates?|prescribes?|sets?|deals?|covers?|refers?|explains?|is|are|was|were|be|shall|must|may|can|will|does|do|did|has|have|had|also|only|likewise|however|further|specifically|essentially|merely|simply|expressly|explicitly|implicitly|contemplates?|operates?|applies|grants?|imposes?|vests?|creates?)\b/i;

function _stripPlainLineCitationChips(line) {
  let s = line;
  // Whole-line standalone chip
  if (_isCitationChipText(s)) return '';
  // Trailing NotebookLM bracketed citation chip: `[CRIMPRO] Udarbe (2025)... + 2`
  s = s.replace(/(?:^|\s+)\[[^\]]+\]\s+[^\n]{2,120}\(\d{4}\)[^\n]{0,80}\+\s*\d+\s*$/i, '');
  // Trailing PDF chip with `+ N`: `Criminal Procedure.pdf + 1`
  s = s.replace(/(?:^|\s+)(?:[A-Za-z0-9][A-Za-z0-9 _\-()\[\],&']{1,90}\.pdf\s*\+\s*\d+)\s*$/i, '');
  // Trailing bare `.pdf` chip after sentence-ending punctuation / bold / closing bracket
  s = s.replace(/(?<=[.!?"”)\]*`])\s+(?:[A-Za-z0-9][A-Za-z0-9 _\-()\[\],&']{1,90}\.pdf)\s*$/i, '');
  return s.trimEnd();
}

function _stripInlineMd(str) {
  return String(str || '')
    .replace(/\*\*\*((?:(?!\*\*\*).)+)\*\*\*/g, '$1')
    .replace(/\*\*((?:(?!\*\*).)+)\*\*/g, '$1')
    .replace(/__((?:(?!__).)+)__/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
}

function _isStandaloneBoldLine(trimmed) {
  return /^(?:\*\*|__)(.+?)(?:\*\*|__)[\s.:—–\-]*$/.test(trimmed) && !/^[*_]{3,}$/.test(trimmed);
}

function _detectProvisionHeader(line, prevLineWasBreak) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  // NEVER split on blockquotes, tables, horizontal rules, or list items
  if (/^>/.test(trimmed)) return null;
  if (/^\|/.test(trimmed)) return null;
  if (/^[-*_]{3,}\s*$/.test(trimmed)) return null;
  if (/^(?:[•\-\*]\s+|\d+[\.\)]\s+)/.test(trimmed)) return null;

  let isHeading = false;
  let isBold = false;
  let inner = trimmed;

  const hMatch = trimmed.match(/^(#{1,5})\s+(.*)$/);
  if (hMatch) {
    isHeading = true;
    inner = _stripInlineMd(hMatch[2]);
  } else if (_isStandaloneBoldLine(trimmed)) {
    isBold = true;
    inner = _stripInlineMd(trimmed);
  }

  // A quoted phrase header like `#### "Section 8..."` is NOT a section header
  if (/^["“]/.test(inner)) return null;

  const pm = inner.match(PROVISION_START_RE);
  if (!pm) return null;

  const rawPrefix = pm[1];
  const num = pm[2];
  const rest = (pm[3] || '').trim();

  if (!isHeading && !isBold) {
    // Guard plain lines so commentary prose ("Section 8 requires that...") doesn't split sections.
    if (rest.length > 0) {
      // Must have punctuation separator right after number (. : — – -) OR be a short standalone title at a break
      const startsWithSep = /^[\.\:\—\–\-]/.test(rest);
      const afterSep = rest.replace(/^[\.\:\—\–\-\s]+/, '');
      if (!startsWithSep) {
        if (PLAIN_PROSE_VERBS_RE.test(afterSep)) return null;
        if (!prevLineWasBreak || rest.length > 120) return null;
      } else {
        // E.g. `Art. 1156. An obligation...` vs `Section 8. Transmission of papers...`
        if (!prevLineWasBreak && afterSep.length > 140) return null;
        // If someone writes `Sec. 8. This section provides...` inside commentary without blank line
        if (!prevLineWasBreak && /^(?:this|that|it|the\s+rule\s+states|under\s+this)\b/i.test(afterSep)) return null;
      }
    }
  }

  let kind = 'section';
  if (/^art/i.test(rawPrefix)) kind = 'article';
  else if (/^par/i.test(rawPrefix)) kind = 'paragraph';

  const rawLabel = `${rawPrefix} ${num}`.replace(/\s+/g, ' ').trim();

  // Extract sectionTitle: if rest contains `—` / `–` / `--` followed by full codal body, keep only the title part before it
  let titlePart = rest.replace(/^[\.\:\s—–\-]+/, '').trim();
  const dashBodyMatch = titlePart.match(/^(.+?)\s*(?:—|–|--)\s+\S/);
  if (dashBodyMatch && dashBodyMatch[1].length <= 160) {
    titlePart = dashBodyMatch[1].trim();
  }
  // Remove trailing punctuation from title
  const sectionTitle = titlePart.replace(/[\.\s—–\-]+$/, '').trim();
  const sectionHeading = sectionTitle ? `${rawLabel}. ${sectionTitle}` : `${rawLabel}.`;

  return {
    sectionHeading,
    sectionNumber: { kind, num, rawLabel },
    sectionTitle,
  };
}

function _detectSubheadingCandidate(trimmed) {
  if (!trimmed || /^>/.test(trimmed) || /^\|/.test(trimmed)) return null;
  const hMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
  if (hMatch) {
    return { level: hMatch[1].length, text: _stripInlineMd(hMatch[2]).replace(/:$/, '').trim(), isMarkdownHeading: true };
  }
  if (_isStandaloneBoldLine(trimmed)) {
    const inner = _stripInlineMd(trimmed).replace(/:$/, '').trim();
    if (inner.length <= 120) {
      return { level: 4, text: inner, isMarkdownHeading: false };
    }
  }
  // Plain short subheading (without sentence-ending punctuation) matching a known subsection label
  if (trimmed.length <= 90 && !/^(?:[•\-\*]\s+|\d+[\.\)]\s+)/.test(trimmed) && !/[.!?]\s*$/.test(trimmed)) {
    const clean = trimmed.replace(/:$/, '').trim();
    if (
      OVERVIEW_SUBHEADING_RE.test(clean) ||
      PHRASES_SUBHEADING_RE.test(clean) ||
      PERMUTATIONS_SUBHEADING_RE.test(clean)
    ) {
      return { level: 4, text: clean, isMarkdownHeading: false };
    }
  }
  return null;
}

function _classifySubheading(text) {
  if (!text) return null;
  if (PHRASES_SUBHEADING_RE.test(text)) return 'phrases';
  if (PERMUTATIONS_SUBHEADING_RE.test(text)) return 'permutations';
  if (OVERVIEW_SUBHEADING_RE.test(text)) return 'overview';
  return null;
}

const TOP_LEVEL_HEADING_RE = /^(#{1,3})\s+(.+)$/;

const CONTINUATION_PROMPT_PATTERNS = [
  /\bdo\s+not\s+reply\s+with\b|\bdon'?t\s+reply\s+with\b/i,
  /\bbare\s+continuation\s+message\b/i,
  /\b(?:copy|paste)\s+(?:and\s+(?:send|paste)\s+)?(?:the\s+)?(?:following\s+)?prompt\b/i,
  /\b(?:send|paste)\s+the\s+prompt\s+below\b|\bprompt\s+below\s+for\s+part\s+\d+/i,
  /^(?:to\s+continue|ready\s+for)\s+(?:with\s+)?part\s+\d+\b|\bfor\s+the\s+next\s+batch\b/i,
  /^(?:next\s+prompt|prompt\s+for\s+part\s+\d+)\b/i,
  /^continue\s+(?:the\s+.{2,80}?\s+)?(?:with\s+)?part\s+\d+(?:\s*\/\s*\d+)?\b/i,
];

const PHRASE_LABEL_PREFIX_RE = /^(?:(?:Section|Sec\.?|Article|Art\.?|Paragraph|Par\.?|Subsec(?:tion)?\.?|Clause|Item|Rule|Sub-?par\.?)\s+[0-9A-Za-z.\-()]+(?:\s*,?\s*(?:par\.?|paragraph|subsec\.?|clause)\s*[0-9A-Za-z.\-()]+)?|\([a-z0-9]{1,3}\)|[a-z][\.\)])\s*[:—–\-]\s*/i;

function _stripTrailingContinuationPrompt(lines) {
  if (!Array.isArray(lines) || !lines.length) return lines;
  let lastProvIdx = -1;
  let prevWasBreak = true;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || /^[-*_]{3,}\s*$/.test(trimmed)) {
      prevWasBreak = true;
      continue;
    }
    if (_detectProvisionHeader(lines[i], prevWasBreak)) {
      lastProvIdx = i;
    }
    prevWasBreak = false;
  }

  const startScan = lastProvIdx >= 0 ? lastProvIdx + 1 : 0;
  for (let i = startScan; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const clean = _stripInlineMd(trimmed.replace(/^>\s?/, ''))
      .replace(/[`*_"]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) continue;
    if (CONTINUATION_PROMPT_PATTERNS.some(re => re.test(clean))) {
      let cutAt = i;
      while (cutAt > startScan) {
        const prevTrim = lines[cutAt - 1].trim();
        if (!prevTrim || /^[-*_]{3,}\s*$/.test(prevTrim)) {
          cutAt--;
        } else {
          break;
        }
      }
      return lines.slice(0, cutAt);
    }
  }
  return lines;
}

function _detectPhraseHeader(line, currentMode) {
  const trimmed = line.trim();
  if (!trimmed || /^>/.test(trimmed) || /^\|/.test(trimmed)) return null;

  const isHeadingLine = /^#{1,6}\s+/.test(trimmed);
  const isBullet = /^[\*\-•]\s+/.test(trimmed);

  // Don't hijack permutations numbered Q&A unless it's an explicit markdown heading (#### "...")
  if (currentMode === 'permutations' && !isHeadingLine) {
    return null;
  }

  // Only allow bullets as phrase headers when already in phrases mode and bold/quoted
  if (isBullet && currentMode !== 'phrases') {
    return null;
  }

  // Never treat a classified subheading (Overview/Phrases/Permutations) or provision header as a phrase
  if (isHeadingLine) {
    const headingText = trimmed.replace(/^#{1,6}\s+/, '').trim();
    if (_classifySubheading(_stripInlineMd(headingText).replace(/:$/, '').trim())) {
      return null;
    }
    if (_detectProvisionHeader(line, true)) {
      return null;
    }
  }

  let work = trimmed;
  if (isHeadingLine) work = work.replace(/^#{1,6}\s+/, '').trim();
  if (isBullet) work = work.replace(/^[\*\-•]\s+/, '').trim();

  // Strip leading bold/italic wrappers before numbering
  work = work.replace(/^\*{1,3}\s*/, '');

  const numMatch = work.match(/^(?:(?:(?:Phrase|Clause|Element|Line)\s+)?\d+[\.\):\—\–\-]\s+|[a-z][\.\)]\s+)/i);
  const isNumbered = Boolean(numMatch);
  if (numMatch) {
    work = work.slice(numMatch[0].length).trim();
  }

  // Check if bold-wrapped before quotes/backticks
  const isBoldWrapped = /^(?:#{1,6}\s+)?(?:[\*\-•]\s+)?(?:\*{2,3})/.test(trimmed) || /\*{2,3}[`"“]/.test(trimmed);
  work = work.replace(/^\*{1,3}\s*/, '');

  // Handle backtick-wrapped phrase targets (e.g. `` `"..."` `` or `` `Sec. 3(a): "..."` ``)
  let afterBacktickComment = '';
  if (work.startsWith('`')) {
    const closeTick = work.indexOf('`', 1);
    if (closeTick > 0) {
      const insideTick = work.slice(1, closeTick).trim();
      const outsideTick = work.slice(closeTick + 1)
        .replace(/^[\*_]+/, '')
        .replace(/^(\([^)]*\)\s*)?(—|–|--|:|\s-\s)[\*_]+(?=\s|$)/, '$1$2')
        .trim();
      work = insideTick;
      if (outsideTick) {
        const afterDash = outsideTick.match(/^(?:\([^)]*\)\s*)?(?:—|–|--|:|\s-\s)\s*(.+)$/);
        if (afterDash && afterDash[1].trim()) {
          afterBacktickComment = afterDash[1].trim();
        }
      }
    } else {
      work = work.slice(1).trim();
    }
  }

  // Strip optional section/clause label prefix (e.g. `Sec. 3(a): "..."`, `(a): "..."`)
  const labelMatch = work.match(PHRASE_LABEL_PREFIX_RE);
  if (labelMatch) {
    const afterLabel = work.slice(labelMatch[0].length).trim();
    if (/^["“]/.test(afterLabel) || (isHeadingLine && currentMode === 'phrases' && afterLabel.length > 0)) {
      work = afterLabel;
    }
  }

  let targetText = '';
  let trailingInlineComment = afterBacktickComment;

  if (/^["“]/.test(work)) {
    // Reject if it's a plain unformatted sentence in overview/preamble that happens to start with a quote
    if (currentMode !== 'phrases' && !isHeadingLine && !isBoldWrapped && !isNumbered) {
      return null;
    }

    const openChar = work[0];
    const afterOpenQuote = work.slice(1);
    let closeIdx = -1;
    if (openChar === '“') {
      closeIdx = afterOpenQuote.lastIndexOf('”');
      if (closeIdx === -1) closeIdx = afterOpenQuote.lastIndexOf('"');
    } else {
      closeIdx = afterOpenQuote.lastIndexOf('"');
      if (closeIdx === -1) closeIdx = afterOpenQuote.lastIndexOf('”');
    }

    // Guard against un-wrapped phrase headings that merely open with a curly-quoted defined term,
    // e.g. `“Biological sample” means any organic material...` (lowercase prose continuation after `”`)
    if (
      openChar === '“' &&
      closeIdx >= 0 &&
      isHeadingLine &&
      currentMode === 'phrases' &&
      /^\s+[a-z]/.test(afterOpenQuote.slice(closeIdx + 1))
    ) {
      targetText = work.replace(/[\*_`]+\s*$/, '').trim();
    } else if (closeIdx >= 0) {
      targetText = afterOpenQuote.slice(0, closeIdx);
      let afterClose = afterOpenQuote.slice(closeIdx + 1).trim();
      afterClose = afterClose
        .replace(/^[`\*_]+/, '')
        .replace(/^(\([^)]*\)\s*)?(—|–|--|:|\s-\s)[\*_]+(?=\s|$)/, '$1$2')
        .trim();
      const parenOnly = afterClose.match(/^\([^)]*\)\s*$/);
      if (!parenOnly && !trailingInlineComment) {
        const afterDash = afterClose.match(/^(?:\([^)]*\)\s*)?(?:—|–|--|:|\s-\s)\s*(.+)$/);
        if (afterDash && afterDash[1].trim()) {
          trailingInlineComment = afterDash[1].trim();
        }
      }
    } else {
      targetText = afterOpenQuote.replace(/[`\*_]+\s*$/, '').trim();
      targetText = targetText.replace(/\s*\([A-Za-z][^)]*\)\s*$/, '').trim();
    }
  } else if (isHeadingLine && currentMode === 'phrases') {
    // Unquoted phrase heading inside an explicit Phrases section (e.g. `###### 1. Sec. 3(a): ...`)
    targetText = work.replace(/[`\*_]+\s*$/, '').trim();
    targetText = targetText.replace(/\s*\([A-Za-z][^)]*\)\s*$/, '').trim();
  } else {
    return null;
  }

  targetText = _stripInlineMd(targetText).replace(/\s+/g, ' ').trim();
  if (!targetText) return null;

  const rawHeading = trimmed.replace(/^#{1,6}\s+/, '').trim();
  return { rawHeading, targetText, trailingInlineComment, isBullet };
}

function _buildHeaderAnchorCandidates(section, rawCodalQuote) {
  const candidates = [];
  const seen = new Set();
  const addCand = (str) => {
    const clean = String(str || '')
      .replace(/\s+/g, ' ')
      .replace(/\s*[—–\-]{1,2}\s*$/, '')
      .trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(clean);
  };

  // 1. Bold/italic lead-in from codalQuote before `—` / `–` / `--`
  if (rawCodalQuote) {
    const q = rawCodalQuote.trim();
    const boldLead = q.match(/^(?:\*{1,3}|_{1,3})(.+?)(?:\*{1,3}|_{1,3})(?:\s*(?:—|–|--)|\.?\s|$)/);
    if (boldLead && boldLead[1]) {
      const lead = _stripInlineMd(boldLead[1]).replace(/\s*(?:—|–|--)\s*$/, '').trim();
      if (lead && lead.length <= 180) {
        addCand(lead);
      }
    }
    // Plain lead-in before `—` / `–` / `--`
    const plainQ = _stripInlineMd(q);
    const plainLead = plainQ.match(/^(.{4,180}?)\s*(?:—|–|--)/);
    if (plainLead && plainLead[1]) {
      addCand(plainLead[1]);
    }
  }

  // 2. Section number + title variations
  const sn = section.sectionNumber;
  const title = section.sectionTitle;
  if (sn && sn.num) {
    if (sn.kind === 'section') {
      if (title) {
        addCand(`Sec. ${sn.num}. ${title}`);
        addCand(`Section ${sn.num}. ${title}`);
      }
    } else if (sn.kind === 'article') {
      if (title) {
        addCand(`Art. ${sn.num}. ${title}`);
        addCand(`Article ${sn.num}. ${title}`);
      }
    } else if (sn.kind === 'paragraph') {
      if (title) {
        addCand(`Par. ${sn.num}. ${title}`);
        addCand(`Paragraph ${sn.num}. ${title}`);
      }
    }
  }

  // 3. Cleaned sectionHeading itself
  if (section.sectionHeading) {
    addCand(section.sectionHeading);
  }

  // 4. Number-only fallbacks
  if (sn && sn.num) {
    if (sn.kind === 'section') {
      addCand(`Sec. ${sn.num}.`);
      addCand(`Section ${sn.num}.`);
    } else if (sn.kind === 'article') {
      addCand(`Art. ${sn.num}.`);
      addCand(`Article ${sn.num}.`);
    } else if (sn.kind === 'paragraph') {
      addCand(`Par. ${sn.num}.`);
      addCand(`Paragraph ${sn.num}.`);
    }
  }

  return candidates;
}

function _cleanSectionMarkdown(lines) {
  const arr = lines.slice();
  while (arr.length && (!arr[0].trim() || /^[-*_]{3,}\s*$/.test(arr[0].trim()))) arr.shift();
  while (arr.length && (!arr[arr.length - 1].trim() || /^[-*_]{3,}\s*$/.test(arr[arr.length - 1].trim()))) arr.pop();
  return arr.join('\n').trim();
}

export function parseCodalAnnotations(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return { ruleHeading: null, sections: [] };
  }

  const normalized = rawText
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b\ufeff]/g, '')
    .replace(/\u00a0/g, ' ');

  const rawLines = normalized.split('\n').map(_stripPlainLineCitationChips);
  const lines = _stripTrailingContinuationPrompt(rawLines);
  if (!lines.some(l => l.trim().length > 0)) {
    return { ruleHeading: null, sections: [] };
  }

  let ruleHeading = null;
  const rawSections = [];
  let currentSec = null;
  let prevLineWasBreak = true;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed || /^[-*_]{3,}\s*$/.test(trimmed)) {
      if (currentSec) currentSec.bodyLines.push(line);
      prevLineWasBreak = true;
      continue;
    }

    // Check section header split first so a `### Section 1` top heading isn't swallowed as ruleHeading
    const prov = _detectProvisionHeader(line, prevLineWasBreak);
    if (prov) {
      currentSec = {
        ...prov,
        bodyLines: [],
      };
      rawSections.push(currentSec);
      prevLineWasBreak = false;
      continue;
    }

    // Check top-level Rule/Title/Chapter/Reviewer heading before first section
    if (!currentSec && !ruleHeading && !/^>/.test(trimmed)) {
      const rm = trimmed.match(RULE_HEADING_RE);
      if (rm && rm[1]) {
        ruleHeading = _stripInlineMd(rm[1]).trim();
        prevLineWasBreak = true;
        continue;
      }
      const tm = trimmed.match(TOP_LEVEL_HEADING_RE);
      if (tm && tm[2]) {
        ruleHeading = _stripInlineMd(tm[2]).trim();
        prevLineWasBreak = true;
        continue;
      }
    }

    // Skip intro Scope/Batching Note lines before first explicit section
    if (!currentSec && /^\*?(?:Scope\s*&\s*Batching\s+Note|Batching\s+Note)\s*:/i.test(_stripInlineMd(trimmed))) {
      prevLineWasBreak = true;
      continue;
    }

    // No explicit section yet -> create default unnamed section
    if (!currentSec) {
      currentSec = {
        sectionHeading: '',
        sectionNumber: null,
        sectionTitle: '',
        bodyLines: [],
      };
      rawSections.push(currentSec);
    }

    currentSec.bodyLines.push(line);
    prevLineWasBreak = false;
  }

  const sections = rawSections.map((raw, idx) => {
    const sec = {
      id: `sec-${idx}`,
      sectionHeading: raw.sectionHeading,
      sectionNumber: raw.sectionNumber,
      sectionTitle: raw.sectionTitle,
      headerAnchorCandidates: [],
      codalQuote: '',
      overviewHeading: '',
      overviewMarkdown: '',
      permutationsHeading: '',
      permutationsMarkdown: '',
      phrases: [],
    };

    const quoteLines = [];
    const overviewLines = [];
    const permutationsLines = [];
    let currentPhrase = null;
    let mode = 'preamble'; // 'preamble' | 'overview' | 'phrases' | 'permutations'
    let quotePhaseOpen = true;

    const flushPhrase = () => {
      if (currentPhrase) {
        currentPhrase.commentaryMarkdown = _cleanSectionMarkdown(currentPhrase._lines);
        delete currentPhrase._lines;
        delete currentPhrase._isBulletSubphrase;
        // Skip empty container headings (e.g. `Sec. 3(e): "..."` whose commentary lives in bullet sub-phrases)
        if (currentPhrase.commentaryMarkdown) {
          sec.phrases.push(currentPhrase);
        }
        currentPhrase = null;
      }
    };

    for (let i = 0; i < raw.bodyLines.length; i++) {
      const line = raw.bodyLines[i];
      const trimmed = line.trim();

      // Leading `>` blockquote capture as codalQuote
      if (quotePhaseOpen && mode === 'preamble') {
        if (!trimmed) {
          if (quoteLines.length > 0) {
            // Look ahead: if next non-empty line is still `>`, keep quote open
            let j = i + 1;
            while (j < raw.bodyLines.length && !raw.bodyLines[j].trim()) j++;
            if (j < raw.bodyLines.length && /^>/.test(raw.bodyLines[j].trim())) {
              quoteLines.push('');
              continue;
            }
            quotePhaseOpen = false;
          }
          continue;
        }
        if (/^>/.test(trimmed)) {
          quoteLines.push(trimmed.replace(/^>\s?/, ''));
          continue;
        }
        quotePhaseOpen = false;
      }

      // Check implicit phrase header FIRST (before generic subheading classification)
      const phraseHit = _detectPhraseHeader(line, mode);
      if (phraseHit) {
        if (phraseHit.isBullet && currentPhrase) {
          const parentHasOwnCommentary = currentPhrase._lines.some(l => l.trim().length > 0);
          if (!currentPhrase._isBulletSubphrase && parentHasOwnCommentary) {
            // Parent heading already has its own non-quoted commentary (e.g. Sec. 3(c)):
            // keep this quoted bullet inside the parent note instead of creating an overlapping annotation.
            currentPhrase._lines.push(line);
            continue;
          }
        }
        flushPhrase();
        mode = 'phrases';
        currentPhrase = {
          index: sec.phrases.length + 1,
          rawHeading: phraseHit.rawHeading,
          targetText: phraseHit.targetText,
          commentaryMarkdown: '',
          _lines: phraseHit.trailingInlineComment ? [phraseHit.trailingInlineComment] : [],
          _isBulletSubphrase: Boolean(phraseHit.isBullet),
        };
        continue;
      }

      // Check classified subheadings (Overview / Phrases / Permutations)
      const subCand = _detectSubheadingCandidate(trimmed);
      if (subCand) {
        const subKind = _classifySubheading(subCand.text);
        if (subKind === 'phrases') {
          flushPhrase();
          mode = 'phrases';
          continue;
        }
        if (subKind === 'permutations') {
          flushPhrase();
          mode = 'permutations';
          if (!sec.permutationsHeading) {
            sec.permutationsHeading = subCand.text;
          } else {
            permutationsLines.push(`##### ${subCand.text}`);
          }
          continue;
        }
        if (subKind === 'overview') {
          flushPhrase();
          mode = 'overview';
          if (!sec.overviewHeading) {
            sec.overviewHeading = subCand.text;
          } else {
            overviewLines.push(`##### ${subCand.text}`);
          }
          continue;
        }
      }

      // Route line by active mode
      if (mode === 'phrases') {
        if (currentPhrase) {
          currentPhrase._lines.push(line);
        } else if (trimmed) {
          // Stray intro note before first phrase -> put in overview
          overviewLines.push(line);
        }
      } else if (mode === 'permutations') {
        permutationsLines.push(line);
      } else {
        // 'preamble' or 'overview'
        overviewLines.push(line);
      }
    }

    flushPhrase();
    // Re-number phrases sequentially after filtering out empty container headings
    for (let pi = 0; pi < sec.phrases.length; pi++) {
      sec.phrases[pi].index = pi + 1;
    }

    const rawCodalQuote = quoteLines.join('\n').trim();
    sec.codalQuote = rawCodalQuote
      .split('\n')
      .map(l => _stripInlineMd(l))
      .join('\n')
      .trim();
    sec.overviewMarkdown = _cleanSectionMarkdown(overviewLines);
    sec.permutationsMarkdown = _cleanSectionMarkdown(permutationsLines);
    if (sec.overviewMarkdown && !sec.overviewHeading) {
      sec.overviewHeading = 'Overview';
    }
    if (sec.permutationsMarkdown && !sec.permutationsHeading) {
      sec.permutationsHeading = 'Permutations';
    }
    sec.headerAnchorCandidates = _buildHeaderAnchorCandidates(sec, rawCodalQuote);
    return sec;
  });

  // Drop phantom unnamed preamble section when explicit sections follow it and it holds no phrases
  if (
    sections.length > 1 &&
    !sections[0].sectionHeading &&
    !sections[0].sectionNumber &&
    sections[0].phrases.length === 0
  ) {
    sections.shift();
  }

  return { ruleHeading, sections };
}

// ───────────────────────────────────────────────────────────────────────────
// 3. MARKDOWN -> HTML RENDERER & SECTION NOTE PAYLOADS
// ───────────────────────────────────────────────────────────────────────────

function _escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const _INLINE_LATEX_HAS_CMD_RE = /\\(?:geq?|leq?|neq?|approx|pm|times|rightarrow|to|leftarrow|leftrightarrow|Rightarrow|S)\b|\\%/;
const _INLINE_LATEX_SHORT_INEQ_RE = /^[<>]=?\s*[\d.,]+(?:\s*\\?%)?$/;

function _convertInlineLatexSymbols(str) {
  return String(str).replace(/\$([^$\n]{1,60})\$/g, (full, inner) => {
    const trimmed = inner.trim();
    if (!_INLINE_LATEX_HAS_CMD_RE.test(trimmed) && !_INLINE_LATEX_SHORT_INEQ_RE.test(trimmed)) {
      return full;
    }
    return trimmed
      .replace(/\\geq\b|\\ge\b/g, '≥')
      .replace(/\\leq\b|\\le\b/g, '≤')
      .replace(/\\neq\b|\\ne\b/g, '≠')
      .replace(/\\approx\b/g, '≈')
      .replace(/\\pm\b/g, '±')
      .replace(/\\times\b/g, '×')
      .replace(/\\rightarrow\b|\\to\b/g, '→')
      .replace(/\\leftarrow\b/g, '←')
      .replace(/\\leftrightarrow\b/g, '↔')
      .replace(/\\Rightarrow\b/g, '⇒')
      .replace(/\\%/g, '%')
      .replace(/\\S\b/g, '§')
      .replace(/\s+/g, ' ')
      .trim();
  });
}

function _renderInlineCodalMarkdown(str) {
  if (!str) return '';
  const codeTokens = [];
  // 1. Protect inline `code` spans before escaping/formatting
  let s = String(str).replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code>${_escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // 1b. Convert simple inline LaTeX symbols ($\ge 99.9\%$, $< 99.9\%$, $\rightarrow$)
  s = _convertInlineLatexSymbols(s);

  // 2. Escape &, <, >
  s = _escapeHtml(s);

  // 3. Links [label](url)
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, (_, label, url) => {
    const safeUrl = url.replace(/"/g, '&quot;');
    return `<a href="${safeUrl}" target="_blank" rel="noopener">${label}</a>`;
  });

  // 4. ***bolditalic***
  s = s.replace(/\*\*\*((?:(?!\*\*\*).)+)\*\*\*/g, '<b><i>$1</i></b>');

  // 5. **bold** (supports nested *italic*, e.g. **counsel *de oficio* must**)
  s = s.replace(/\*\*((?:(?!\*\*).)+)\*\*/g, '<b>$1</b>');

  // 6. __bold__
  s = s.replace(/__((?:(?!__).)+)__/g, '<b>$1</b>');

  // 7. *italic*
  s = s.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, '$1<i>$2</i>');

  // 8. Restore protected inline code spans
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || '');

  return s;
}

function _renderTableCellHtml(cellText) {
  if (!cellText || !cellText.trim()) return '<br>';
  return _renderInlineCodalMarkdown(cellText.trim())
    .replace(/<code>[\s\S]*?<\/code>|&lt;br\s*\/?&gt;/gi, m => (m.startsWith('<code') ? m : '<br>'));
}

const _TABLE_STYLE = 'width:100%; max-width:100%; border-collapse:collapse; margin:10px 0; table-layout:auto; word-break:normal; overflow-wrap:break-word;';
const _TH_STYLE = 'border:1px solid var(--navy-b); padding:6px 10px; background:rgba(255,255,255,0.06); font-weight:bold; word-break:normal; overflow-wrap:break-word;';
const _TD_STYLE = 'border:1px solid var(--navy-b); padding:6px 10px; word-break:normal; overflow-wrap:break-word;';

export function renderCodalMarkdownToHtml(markdown, opts = {}) {
  if (!markdown || !String(markdown).trim()) return '';
  const compact = Boolean(opts?.compactHeadings);
  const rawLines = String(markdown)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b\ufeff]/g, '')
    .split('\n');

  const bulletRe = /^(\s*)[•\-\*]\s+(.*)$/;
  const orderedRe = /^(\s*)\d+[\.\)]\s+(.*)$/;
  const headingRe = /^(#{1,6})\s+(.*)$/;
  const quoteRe = /^>\s?(.*)$/;
  const hrRe = /^[-*_]{3,}\s*$/;
  const tableDividerRe = /^\|?(?=[\s:|-]*-)[\s:|-]+\|[\s:|-]*$/;
  const answerContRe = /^(?:\*\*|__)?(?:A|Answer|Rationale|Explanation|Basis|Held)\s*[:.]?(?:\*\*|__)?\s+/i;

  const out = [];
  const listStack = [];
  let paraBuffer = [];

  const flushPara = () => {
    if (!paraBuffer.length) return;
    out.push(`<p style="margin:6px 0;">${paraBuffer.join('<br>')}</p>`);
    paraBuffer = [];
  };

  const closeListsTo = (targetLen = 0) => {
    while (listStack.length > targetLen) {
      const top = listStack.pop();
      if (top.liOpen) out.push('</li>');
      out.push(`</${top.tag}>`);
    }
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const trimmed = line.trim();

    // Blank line
    if (!trimmed) {
      flushPara();
      if (listStack.length > 0) {
        let nextIdx = i + 1;
        while (nextIdx < rawLines.length && !rawLines[nextIdx].trim()) nextIdx++;
        if (nextIdx < rawLines.length) {
          const nextLine = rawLines[nextIdx];
          const nextTrimmed = nextLine.trim();
          // Keep <ol>/<ul> open across blank lines when next item is a list item OR an answer/indented continuation
          if (
            bulletRe.test(nextLine) ||
            orderedRe.test(nextLine) ||
            /^\s{2,}/.test(nextLine) ||
            answerContRe.test(nextTrimmed)
          ) {
            continue;
          }
        }
        closeListsTo(0);
      }
      continue;
    }

    // Horizontal rule
    if (hrRe.test(trimmed)) {
      flushPara();
      closeListsTo(0);
      out.push('<hr style="border:none; border-top:1px solid var(--navy-b); margin:10px 0;">');
      continue;
    }

    // Pipe table (supports wrapped/blank-line-split cells inside Gemini Markdown tables)
    if (trimmed.includes('|') && i + 1 < rawLines.length && tableDividerRe.test(rawLines[i + 1].trim())) {
      flushPara();
      closeListsTo(0);
      const mdDividerRe = /^[\s|:-]*-[\s|:-]*$/;
      const countUnescapedPipes = (rowLine) => {
        const clean = String(rowLine || '').replace(/\\\|/g, '');
        let count = 0;
        for (let k = 0; k < clean.length; k++) {
          if (clean[k] === '|') count++;
        }
        return count;
      };
      const parsePipeRow = (rowLine) => {
        const parts = String(rowLine || '')
          .replace(/\\\|/g, '\u0000PIPE\u0000')
          .split('|')
          .map(c => c.replace(/\u0000PIPE\u0000/g, '|').trim());
        if (parts.length && parts[0] === '') parts.shift();
        if (parts.length && parts[parts.length - 1] === '') parts.pop();
        return parts;
      };

      const headerRow = parsePipeRow(rawLines[i]);
      const dividerRow = parsePipeRow(rawLines[i + 1]);
      const expectedCols = Math.max(headerRow.length, dividerRow.length, 2);
      const rows = [];
      if (headerRow.length >= 2) rows.push(headerRow);

      let j = i + 2;
      while (j < rawLines.length) {
        const curLine = rawLines[j];
        const curTrim = curLine.trim();
        if (!curTrim || !curTrim.includes('|')) {
          break;
        }
        if (mdDividerRe.test(curTrim)) {
          j++;
          continue;
        }

        let buf = curLine;
        const isRowComplete = (b) => {
          const bt = b.trim();
          const pipes = countUnescapedPipes(bt);
          if (bt.startsWith('|')) {
            return bt.endsWith('|') && pipes >= expectedCols + 1;
          }
          return pipes >= expectedCols - 1 && !/\|\s*$/.test(bt) ? false : pipes >= expectedCols;
        };

        while (!isRowComplete(buf) && j + 1 < rawLines.length) {
          let look = j + 1;
          while (look < rawLines.length && !rawLines[look].trim()) look++;
          if (look >= rawLines.length) break;

          const nextLine = rawLines[look];
          const nextTrim = nextLine.trim();
          if (
            headingRe.test(nextTrim) ||
            hrRe.test(nextTrim) ||
            quoteRe.test(nextTrim)
          ) {
            break;
          }
          // Stop if next non-blank line is already a complete standalone row of its own
          if (
            nextTrim.startsWith('|') &&
            nextTrim.endsWith('|') &&
            countUnescapedPipes(nextTrim) >= expectedCols + 1 &&
            parsePipeRow(buf).length >= expectedCols
          ) {
            break;
          }
          // Only cross blank lines if the continuation actually contains `|` (or leads to one before next block)
          if (look > j + 1) {
            let hasClosingPipe = nextTrim.includes('|');
            if (!hasClosingPipe) {
              let k = look + 1;
              while (k < rawLines.length && k <= look + 3) {
                const kt = rawLines[k].trim();
                if (!kt) { k++; continue; }
                if (headingRe.test(kt) || hrRe.test(kt) || quoteRe.test(kt)) break;
                if (kt.includes('|')) { hasClosingPipe = true; break; }
                k++;
              }
            }
            if (!hasClosingPipe) break;
          }

          buf = `${buf.trimEnd()} ${nextTrim}`;
          j = look;
        }

        const parsedRow = parsePipeRow(buf);
        if (parsedRow.length >= 2) {
          rows.push(parsedRow);
        }
        j++;
      }

      i = j - 1;
      if (rows.length >= 1) {
        const colCount = Math.max(...rows.map(r => r.length));
        let tbl = `<table class="note-table" style="${_TABLE_STYLE}"><tbody>`;
        for (let r = 0; r < rows.length; r++) {
          tbl += '<tr>';
          for (let c = 0; c < colCount; c++) {
            const isHeader = r === 0;
            const cellTag = isHeader ? 'th' : 'td';
            const style = isHeader ? _TH_STYLE : _TD_STYLE;
            tbl += `<${cellTag} style="${style}">${_renderTableCellHtml(rows[r][c] || '')}</${cellTag}>`;
          }
          tbl += '</tr>';
        }
        tbl += '</tbody></table>';
        out.push(tbl);
        continue;
      }
    }

    // Headings -> normalized to <h4> / <h5>
    const hMatch = trimmed.match(headingRe);
    if (hMatch) {
      flushPara();
      closeListsTo(0);
      const rawLevel = hMatch[1].length;
      const tag = rawLevel >= 5 ? 'h5' : 'h4';
      const style = tag === 'h4'
        ? (compact ? 'margin:6px 0 3px; font-size:0.95em;' : 'margin:10px 0 4px;')
        : (compact ? 'margin:4px 0 2px; font-size:0.9em;' : 'margin:8px 0 3px;');
      out.push(`<${tag} style="${style}">${_renderInlineCodalMarkdown(hMatch[2].trim())}</${tag}>`);
      continue;
    }

    // Blockquotes (group consecutive `>` lines)
    if (quoteRe.test(trimmed)) {
      flushPara();
      closeListsTo(0);
      const qLines = [];
      while (i < rawLines.length && quoteRe.test(rawLines[i].trim())) {
        const qm = rawLines[i].trim().match(quoteRe);
        qLines.push(_renderInlineCodalMarkdown(qm ? qm[1] : ''));
        i++;
      }
      i--;
      out.push(
        `<blockquote style="border-left:3px solid var(--gold); margin:8px 0; padding-left:10px; color:var(--text-d);">${qLines.join('<br>')}</blockquote>`
      );
      continue;
    }

    // Lists (unordered / ordered)
    const bMatch = line.match(bulletRe);
    const oMatch = bMatch ? null : line.match(orderedRe);
    if (bMatch || oMatch) {
      flushPara();
      const m = bMatch || oMatch;
      const indent = m[1].replace(/\t/g, '  ').length;
      const listTag = bMatch ? 'ul' : 'ol';

      while (listStack.length > 0 && indent < listStack[listStack.length - 1].indent) {
        const top = listStack.pop();
        if (top.liOpen) out.push('</li>');
        out.push(`</${top.tag}>`);
      }

      if (listStack.length === 0 || indent > listStack[listStack.length - 1].indent) {
        out.push(`<${listTag} style="margin:6px 0; padding-left:24px;">`);
        listStack.push({ tag: listTag, indent, liOpen: false });
      } else {
        const top = listStack[listStack.length - 1];
        if (top.tag !== listTag) {
          if (top.liOpen) out.push('</li>');
          out.push(`</${top.tag}>`);
          listStack.pop();
          out.push(`<${listTag} style="margin:6px 0; padding-left:24px;">`);
          listStack.push({ tag: listTag, indent, liOpen: false });
        } else if (top.liOpen) {
          out.push('</li>');
          top.liOpen = false;
        }
      }

      out.push(`<li>${_renderInlineCodalMarkdown(m[2]) || '<br>'}`);
      listStack[listStack.length - 1].liOpen = true;
      continue;
    }

    // Immediate continuation line inside an open <li> (e.g. `**A:** **No.** ...` below `1. **Q:** ...`)
    if (listStack.length > 0 && listStack[listStack.length - 1].liOpen) {
      out.push(`<br>${_renderInlineCodalMarkdown(trimmed)}`);
      continue;
    }

    // Plain paragraph line
    paraBuffer.push(_renderInlineCodalMarkdown(trimmed));
  }

  flushPara();
  closeListsTo(0);
  return out.join('');
}

export function buildSectionNotePayloads(section, opts = {}) {
  if (!section) return [];
  const combine = Boolean(opts?.combineOverviewAndPermutations);

  const buildBlock = (heading, body) => {
    const md = String(body || '').trim();
    if (!md) return '';
    const h = String(heading || '').trim();
    if (!h) return md;
    // Avoid duplicating heading if body already starts with it
    const firstLine = md.split('\n')[0].replace(/^#{1,6}\s+/, '').trim();
    if (firstLine.toLowerCase() === h.toLowerCase()) return md;
    return `#### ${h}\n\n${md}`;
  };

  const overviewMd = buildBlock(section.overviewHeading, section.overviewMarkdown);
  const permsMd = buildBlock(section.permutationsHeading, section.permutationsMarkdown);

  if (combine) {
    const parts = [overviewMd, permsMd].filter(Boolean);
    if (!parts.length) return [];
    const html = renderCodalMarkdownToHtml(parts.join('\n\n---\n\n'));
    return html ? [html] : [];
  }

  const payloads = [];
  if (overviewMd) {
    const h = renderCodalMarkdownToHtml(overviewMd);
    if (h) payloads.push(h);
  }
  if (permsMd) {
    const h = renderCodalMarkdownToHtml(permsMd);
    if (h) payloads.push(h);
  }
  return payloads;
}

// ───────────────────────────────────────────────────────────────────────────
// 4. PDF TOKEN EXTRACTION & UNIFIED DOCUMENT TEXT STREAM
// ───────────────────────────────────────────────────────────────────────────

function _pdfTransform(m1, m2) {
  if (typeof globalThis.pdfjsLib?.Util?.transform === 'function') {
    return globalThis.pdfjsLib.Util.transform(m1, m2);
  }
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

export async function extractNormalizedPageTokens(pdfDoc, pageNum, opts = {}) {
  const page = await pdfDoc.getPage(pageNum);
  const vp = page.getViewport({ scale: 1.0 });
  const width = vp?.width || 612;
  const height = vp?.height || 792;
  const vpTransform = vp?.transform || [1, 0, 0, -1, 0, height];

  const tc = (await page.getTextContent()) || { items: [] };
  const nativeItems = (tc.items || []).filter(it => it && typeof it.str === 'string' && it.str.length > 0);

  const ocrLines = Array.isArray(opts?.ocrData?.lines)
    ? opts.ocrData.lines.filter(l => l && typeof l.str === 'string' && l.str.trim().length > 0)
    : [];
  const useOcr = ocrLines.length > 0 && nativeItems.length < ocrLines.length;

  const tokens = [];

  if (useOcr) {
    for (const line of ocrLines) {
      const lineHasNorm =
        typeof line.rx === 'number' &&
        typeof line.ry === 'number' &&
        (line.rx > 0 || line.ry > 0 || (typeof line.rw === 'number' && line.rw > 0 && typeof line.rh === 'number' && line.rh > 0));
      const lineY = lineHasNorm ? line.ry * height : (line.y || 0);
      const lineH = Math.max(4, lineHasNorm ? (line.rh || 0.015) * height : (line.h || 14));
      const words = Array.isArray(line.words) && line.words.length > 0 ? line.words : null;

      if (words) {
        for (const wObj of words) {
          if (!wObj || !wObj.str || !wObj.str.trim()) continue;
          const hasNorm =
            typeof wObj.rx === 'number' &&
            typeof wObj.ry === 'number' &&
            (wObj.rx > 0 || wObj.ry > 0 || (typeof wObj.rw === 'number' && wObj.rw > 0 && typeof wObj.rh === 'number' && wObj.rh > 0));
          const x = hasNorm ? wObj.rx * width : (wObj.x || 0);
          const y = lineHasNorm ? lineY : (hasNorm ? wObj.ry * height : (wObj.y || 0));
          const w = Math.max(2, hasNorm ? (wObj.rw || 0.015) * width : (wObj.w || 12));
          const h = lineHasNorm
            ? lineH
            : Math.max(4, hasNorm ? (wObj.rh || 0.015) * height : (wObj.h || line.h || 14));
          tokens.push({
            str: wObj.str,
            x,
            y,
            w,
            h,
            nx: x / width,
            ny: y / height,
            nw: w / width,
            nh: h / height,
            fontName: 'sans-serif',
            isOcr: true,
          });
        }
      } else {
        const x = lineHasNorm ? line.rx * width : (line.x || 0);
        const y = lineY;
        const w = Math.max(4, lineHasNorm ? (line.rw || 0.1) * width : (line.w || 80));
        const h = lineH;
        tokens.push({
          str: line.str,
          x,
          y,
          w,
          h,
          nx: x / width,
          ny: y / height,
          nw: w / width,
          nh: h / height,
          fontName: 'sans-serif',
          isOcr: true,
        });
      }
    }
  } else {
    for (const item of nativeItems) {
      if (!item.transform) continue;
      const tx = _pdfTransform(vpTransform, item.transform);
      const fh = Math.sqrt(tx[2] * tx[2] + tx[3] * tx[3]) || Math.abs(item.height || 12);
      const topY = tx[5] - fh * 0.82;
      const x = tx[4];
      const w = Math.abs(item.width || 0);
      const h = item.height ? Math.abs(item.height) : fh;
      tokens.push({
        str: item.str,
        x,
        y: topY,
        w,
        h,
        nx: x / width,
        ny: topY / height,
        nw: w / width,
        nh: h / height,
        fontName: item.fontName || '',
        isOcr: false,
      });
    }
  }

  return { pageNum, width, height, tokens };
}

const LIGATURE_MAP = {
  '\ufb00': 'ff',
  '\ufb01': 'fi',
  '\ufb02': 'fl',
  '\ufb03': 'ffi',
  '\ufb04': 'ffl',
  '\ufb05': 'st',
  '\ufb06': 'st',
};

function _expandCharForNorm(ch) {
  if (ch === '\u00ad' || ch === '\u200b' || ch === '\ufeff') return '';
  if (LIGATURE_MAP[ch]) return LIGATURE_MAP[ch];
  if (ch === '‘' || ch === '’' || ch === '‚') return "'";
  if (ch === '“' || ch === '”' || ch === '„') return '"';
  if (ch === '—' || ch === '–' || ch === '−') return '-';
  if (ch === '\u00a0') return ' ';
  return ch.toLowerCase();
}

function _normalizeStringForNorm(str) {
  let out = '';
  let prevSpace = true;
  for (let i = 0; i < str.length; i++) {
    const exp = _expandCharForNorm(str[i]);
    if (!exp) continue;
    for (let j = 0; j < exp.length; j++) {
      const c = exp[j];
      if (/\s/.test(c)) {
        if (!prevSpace) {
          out += ' ';
          prevSpace = true;
        }
      } else {
        out += c;
        prevSpace = false;
      }
    }
  }
  return out.trim();
}

function _foldLegalWord(word) {
  if (word === 'section' || word === 'sec') return 'sec';
  if (word === 'article' || word === 'art') return 'art';
  if (word === 'paragraph' || word === 'para' || word === 'par') return 'par';
  return word;
}

function _normalizeStringForAlnum(str) {
  let cleaned = '';
  for (let i = 0; i < str.length; i++) {
    const exp = _expandCharForNorm(str[i]);
    if (!exp) continue;
    cleaned += exp;
  }
  const words = cleaned.match(/[a-z0-9]+/g) || [];
  return words.map(_foldLegalWord).join(' ');
}

function _buildNormIndex(rawText) {
  const chars = [];
  const origIndex = [];
  const origEndIndex = [];
  let prevSpace = true;

  for (let i = 0; i < rawText.length; i++) {
    const exp = _expandCharForNorm(rawText[i]);
    if (!exp) continue;
    for (let j = 0; j < exp.length; j++) {
      const c = exp[j];
      if (/\s/.test(c)) {
        if (!prevSpace) {
          chars.push(' ');
          origIndex.push(i);
          origEndIndex.push(i + 1);
          prevSpace = true;
        }
      } else {
        chars.push(c);
        origIndex.push(i);
        origEndIndex.push(i + 1);
        prevSpace = false;
      }
    }
  }
  if (chars.length && chars[chars.length - 1] === ' ') {
    chars.pop();
    origIndex.pop();
    origEndIndex.pop();
  }
  return {
    text: chars.join(''),
    origIndex,
    origEndIndex,
  };
}

function _buildAlnumIndex(rawText) {
  const chars = [];
  const origIndex = [];
  const origEndIndex = [];
  const words = []; // { word, alnumStart, alnumEnd, rawStart, rawEnd }

  let curWord = '';
  let curRawStart = -1;
  let curRawEnd = -1;

  const flushWord = () => {
    if (!curWord) return;
    const folded = _foldLegalWord(curWord);
    if (chars.length > 0) {
      chars.push(' ');
      origIndex.push(curRawStart);
      origEndIndex.push(curRawStart);
    }
    const alnumStart = chars.length;
    const spanLen = Math.max(1, curRawEnd - curRawStart);
    for (let k = 0; k < folded.length; k++) {
      chars.push(folded[k]);
      const rawPos = curRawStart + Math.floor((k * spanLen) / folded.length);
      const rawEnd = k === folded.length - 1
        ? curRawEnd
        : Math.min(curRawEnd, curRawStart + Math.ceil(((k + 1) * spanLen) / folded.length));
      origIndex.push(rawPos);
      origEndIndex.push(Math.max(rawPos + 1, rawEnd));
    }
    words.push({
      word: folded,
      alnumStart,
      alnumEnd: chars.length,
      rawStart: curRawStart,
      rawEnd: curRawEnd,
    });
    curWord = '';
    curRawStart = -1;
    curRawEnd = -1;
  };

  for (let i = 0; i < rawText.length; i++) {
    const ch = rawText[i];
    if (ch === '\u00ad' || ch === '\u200b' || ch === '\ufeff') {
      // Soft hyphen from line-break dehyphenation bridges word parts seamlessly
      if (curWord) curRawEnd = i + 1;
      continue;
    }
    const exp = _expandCharForNorm(ch);
    if (!exp) continue;
    for (let j = 0; j < exp.length; j++) {
      const c = exp[j];
      if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
        if (!curWord) curRawStart = i;
        curWord += c;
        curRawEnd = i + 1;
      } else {
        flushWord();
      }
    }
  }
  flushWord();

  return {
    text: chars.join(''),
    origIndex,
    origEndIndex,
    words,
  };
}

export function buildDocumentTextStream(pagesData) {
  const sorted = Array.isArray(pagesData)
    ? pagesData.slice().sort((a, b) => (a.pageNum || 0) - (b.pageNum || 0))
    : [];

  const rawChars = [];
  const charMap = [];
  const pages = new Map();
  const pageOrder = [];

  let prevTok = null;
  let prevPageNum = null;

  for (const page of sorted) {
    const pageNum = page.pageNum;
    const tokens = Array.isArray(page.tokens) ? page.tokens : [];
    const rawStart = rawChars.length;

    for (let ti = 0; ti < tokens.length; ti++) {
      const tok = tokens[ti];
      if (!tok || typeof tok.str !== 'string' || tok.str.length === 0) continue;

      if (prevTok !== null) {
        const samePage = prevPageNum === pageNum;
        const lineTol = Math.max(prevTok.nh || 0.012, tok.nh || 0.012, 0.008) * 0.55;
        const sameLine = samePage && Math.abs((tok.ny || 0) - (prevTok.ny || 0)) <= lineTol;

        // Check line-break hyphenation: previous token ended with `[A-Za-z]-` on a prior line/page and current starts with `[a-z]`
        const prevEndsHyphen = !sameLine && /[A-Za-z]-$/.test(prevTok.str.trimEnd());
        const curStartsLower = /^[a-z]/.test(tok.str.trimStart());

        if (prevEndsHyphen && curStartsLower) {
          // Convert the previously pushed trailing `-` into soft hyphen `\u00AD` so norm/alnum skip it while charMap still maps to prevTok!
          for (let back = rawChars.length - 1; back >= 0 && back >= rawChars.length - 4; back--) {
            if (rawChars[back] === '-') {
              rawChars[back] = '\u00ad';
              break;
            }
            if (!/\s/.test(rawChars[back])) break;
          }
          // Do NOT insert a separator space/newline so `trans-` + `mission` joins into `trans\u00ADmission`
        } else if (!sameLine) {
          rawChars.push('\n');
          charMap.push(null);
        } else {
          // Same line: insert space if horizontal gap indicates word break (or OCR word tokens)
          const prevEndsWs = /\s$/.test(prevTok.str);
          const curStartsWs = /^\s/.test(tok.str);
          if (!prevEndsWs && !curStartsWs) {
            const gap = (tok.x || 0) - ((prevTok.x || 0) + (prevTok.w || 0));
            const spaceThresh = Math.max(1.2, (prevTok.h || 10) * 0.14);
            if (gap > spaceThresh || (prevTok.isOcr && tok.isOcr)) {
              rawChars.push(' ');
              charMap.push(null);
            }
          }
        }
      }

      for (let ci = 0; ci < tok.str.length; ci++) {
        rawChars.push(tok.str[ci]);
        charMap.push({ pageNum, tokenIdx: ti, charOffset: ci });
      }
      prevTok = tok;
      prevPageNum = pageNum;
    }

    const rawEnd = rawChars.length;
    pages.set(pageNum, {
      pageNum,
      width: page.width || 612,
      height: page.height || 792,
      tokens,
      rawStart,
      rawEnd,
    });
    pageOrder.push(pageNum);
  }

  const rawText = rawChars.join('');
  const norm = _buildNormIndex(rawText);
  const alnum = _buildAlnumIndex(rawText);

  return {
    rawText,
    charMap,
    normText: norm.text,
    normOrigIndex: norm.origIndex,
    normOrigEndIndex: norm.origEndIndex,
    alnumText: alnum.text,
    alnumOrigIndex: alnum.origIndex,
    alnumOrigEndIndex: alnum.origEndIndex,
    alnumWords: alnum.words,
    pages,
    pageOrder,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// 5. CANVAS TEXT RATIO MEASURER & RECT BUILDER
// ───────────────────────────────────────────────────────────────────────────

function _clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function _round5(v) {
  return Math.round(v * 100000) / 100000;
}

export function createCanvasTextRatioMeasurer() {
  let ctx = null;
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    try {
      const canvas = document.createElement('canvas');
      if (canvas && typeof canvas.getContext === 'function') {
        const c = canvas.getContext('2d');
        if (c && typeof c.measureText === 'function') {
          ctx = c;
        }
      }
    } catch {
      ctx = null;
    }
  }

  return function measureTextRatio(str, start, end, fontName) {
    const sStr = String(str || '');
    const len = sStr.length;
    if (len === 0) return { startRatio: 0, endRatio: 1 };
    const s = Math.max(0, Math.min(len, start));
    const e = Math.max(s, Math.min(len, end));
    if (s === 0 && e === len) return { startRatio: 0, endRatio: 1 };

    if (ctx) {
      try {
        const fam = fontName && typeof fontName === 'string' && !/['";]/.test(fontName)
          ? `${fontName}, serif`
          : 'serif';
        ctx.font = `16px ${fam}`;
        const totalW = ctx.measureText(sStr).width;
        if (totalW > 0) {
          const startW = s > 0 ? ctx.measureText(sStr.slice(0, s)).width : 0;
          const endW = e < len ? ctx.measureText(sStr.slice(0, e)).width : totalW;
          const startRatio = _clamp01(startW / totalW);
          const endRatio = _clamp01(Math.max(startRatio, endW / totalW));
          return { startRatio, endRatio };
        }
      } catch {
        // Fall through to linear ratio
      }
    }

    return {
      startRatio: s / len,
      endRatio: e / len,
    };
  };
}

function _buildRectsForRawSpan(stream, rawStart, rawEnd, measureTextRatio) {
  const measurer = typeof measureTextRatio === 'function' ? measureTextRatio : createCanvasTextRatioMeasurer();
  const slices = [];
  let cur = null;

  const start = Math.max(0, rawStart);
  const end = Math.min(stream.charMap.length, rawEnd);

  for (let i = start; i < end; i++) {
    const cm = stream.charMap[i];
    if (!cm) continue;
    if (cur && cur.pageNum === cm.pageNum && cur.tokenIdx === cm.tokenIdx) {
      cur.endOffset = Math.max(cur.endOffset, cm.charOffset + 1);
    } else {
      cur = {
        pageNum: cm.pageNum,
        tokenIdx: cm.tokenIdx,
        startOffset: cm.charOffset,
        endOffset: cm.charOffset + 1,
      };
      slices.push(cur);
    }
  }

  if (!slices.length) {
    return { page: null, pages: [], rects: [] };
  }

  // Group raw rects by pageNum
  const perPage = new Map();
  for (const sl of slices) {
    const pg = stream.pages.get(sl.pageNum);
    if (!pg) continue;
    const tok = pg.tokens[sl.tokenIdx];
    if (!tok) continue;

    let rx = tok.nx;
    let rw = tok.nw;
    const ry = tok.ny;
    const rh = tok.nh;

    if (sl.startOffset > 0 || sl.endOffset < tok.str.length) {
      const { startRatio, endRatio } = measurer(
        tok.str,
        sl.startOffset,
        Math.min(sl.endOffset, tok.str.length),
        tok.fontName
      );
      const sr = _clamp01(startRatio);
      const er = _clamp01(Math.max(sr, endRatio));
      rx = tok.nx + tok.nw * sr;
      rw = Math.max(0.002, tok.nw * (er - sr));
    }

    if (!perPage.has(sl.pageNum)) perPage.set(sl.pageNum, []);
    perPage.get(sl.pageNum).push({ x: rx, y: ry, w: rw, h: rh });
  }

  const pages = Array.from(perPage.keys()).sort((a, b) => a - b);
  const isMultiPage = pages.length > 1;
  const finalRects = [];

  for (const p of pages) {
    const rawRects = perPage.get(p) || [];
    const merged = [];
    for (const r of rawRects) {
      const prev = merged[merged.length - 1];
      if (prev) {
        const lineTol = Math.max(prev.h, r.h, 0.008) * 0.55;
        const sameLine = Math.abs(r.y - prev.y) <= lineTol;
        const horizGap = r.x - (prev.x + prev.w);
        if (sameLine && r.x >= prev.x - 0.01 && horizGap <= 0.045) {
          const left = Math.min(prev.x, r.x);
          const top = Math.min(prev.y, r.y);
          const right = Math.max(prev.x + prev.w, r.x + r.w);
          const bottom = Math.max(prev.y + prev.h, r.y + r.h);
          prev.x = left;
          prev.y = top;
          prev.w = right - left;
          prev.h = bottom - top;
          continue;
        }
      }
      merged.push({ ...r });
    }

    for (const m of merged) {
      const x = _round5(_clamp01(m.x));
      const y = _round5(_clamp01(m.y));
      const w = _round5(_clamp01(Math.min(1 - x, Math.max(0.002, m.w))));
      const h = _round5(_clamp01(Math.min(1 - y, Math.max(0.004, m.h))));
      const outRect = isMultiPage ? { x, y, w, h, n: 1, p } : { x, y, w, h, n: 1 };
      finalRects.push(outRect);
    }
  }

  return {
    page: pages[0] ?? null,
    pages,
    rects: finalRects,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// 6. STRING SIMILARITY & LOW-LEVEL SPAN FINDERS
// ───────────────────────────────────────────────────────────────────────────

function _levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function _stringSimilarity(a, b) {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  return Math.max(0, 1 - _levenshtein(a, b) / maxLen);
}

function _binarySearchFirstGE(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function _findAllNormMatchesInRange(stream, normQuery, rawMin, rawMax) {
  if (!normQuery || !stream.normText) return [];
  const startIdx = _binarySearchFirstGE(stream.normOrigIndex, rawMin);
  const endIdx = _binarySearchFirstGE(stream.normOrigIndex, rawMax);
  const hits = [];
  let pos = startIdx;
  while (pos < endIdx) {
    const found = stream.normText.indexOf(normQuery, pos);
    if (found === -1 || found >= endIdx) break;
    const matchEnd = found + normQuery.length;
    if (matchEnd > endIdx) break;
    const rawStart = stream.normOrigIndex[found];
    const rawEnd = stream.normOrigEndIndex[matchEnd - 1];
    if (rawStart >= rawMin && rawEnd <= rawMax) {
      hits.push({ rawStart, rawEnd, confidence: 1.0, status: 'exact' });
    }
    pos = found + 1;
  }
  return hits;
}

function _findAllAlnumMatchesInRange(stream, alnumQuery, rawMin, rawMax, requireWordBounds = true) {
  if (!alnumQuery || !stream.alnumText) return [];
  const startIdx = _binarySearchFirstGE(stream.alnumOrigIndex, rawMin);
  const endIdx = _binarySearchFirstGE(stream.alnumOrigIndex, rawMax);
  const hits = [];
  let pos = startIdx;
  while (pos < endIdx) {
    const found = stream.alnumText.indexOf(alnumQuery, pos);
    if (found === -1 || found >= endIdx) break;
    const matchEnd = found + alnumQuery.length;
    if (matchEnd > endIdx) break;

    let ok = true;
    if (requireWordBounds) {
      const beforeOk = found === 0 || stream.alnumText[found - 1] === ' ';
      const afterOk = matchEnd === stream.alnumText.length || stream.alnumText[matchEnd] === ' ';
      ok = beforeOk && afterOk;
    }

    if (ok) {
      const rawStart = stream.alnumOrigIndex[found];
      const rawEnd = stream.alnumOrigEndIndex[matchEnd - 1];
      if (rawStart >= rawMin && rawEnd <= rawMax) {
        hits.push({ rawStart, rawEnd, confidence: 0.97, status: 'exact' });
      }
    }
    pos = found + 1;
  }
  return hits;
}

function _fuzzyMatchInRange(stream, queryText, rawMin, rawMax) {
  const qAlnum = _normalizeStringForAlnum(queryText);
  if (!qAlnum) return null;
  const qWords = qAlnum.split(' ').filter(Boolean);
  const M = qWords.length;
  if (M === 0) return null;

  // Slice alnumWords inside [rawMin, rawMax]
  const allWords = stream.alnumWords || [];
  let wLo = 0;
  let wHi = allWords.length;
  while (wLo < wHi) {
    const mid = (wLo + wHi) >>> 1;
    if (allWords[mid].rawStart < rawMin) wLo = mid + 1;
    else wHi = mid;
  }
  const winWords = [];
  for (let i = wLo; i < allWords.length; i++) {
    if (allWords[i].rawEnd > rawMax) break;
    winWords.push(allWords[i]);
  }
  if (!winWords.length) return null;

  // Build candidate start indices using anchor words (exact, prefix-3, or edit dist <= 1)
  const qSet = new Set(qWords);
  const qPrefixes = new Set(qWords.filter(w => w.length >= 3).map(w => w.slice(0, 3)));
  const candidateStarts = new Set();

  for (let wi = 0; wi < winWords.length; wi++) {
    const w = winWords[wi].word;
    let isAnchor = qSet.has(w) || (w.length >= 3 && qPrefixes.has(w.slice(0, 3)));
    if (!isAnchor && w.length >= 4) {
      for (let qi = 0; qi < M; qi++) {
        if (Math.abs(qWords[qi].length - w.length) <= 1 && _levenshtein(qWords[qi], w) <= 1) {
          isAnchor = true;
          break;
        }
      }
    }
    if (isAnchor) {
      for (let offset = 0; offset <= Math.min(M, 3); offset++) {
        const s = wi - offset;
        if (s >= 0) candidateStarts.add(s);
      }
    }
  }

  if (candidateStarts.size === 0) return null;

  let best = null;
  const minL = Math.max(1, M - 2);
  const maxL = M + 2;

  for (const sIdx of candidateStarts) {
    for (let L = minL; L <= maxL; L++) {
      const eIdx = sIdx + L;
      if (eIdx > winWords.length) continue;

      const candWords = [];
      for (let k = sIdx; k < eIdx; k++) candWords.push(winWords[k].word);
      const candStr = candWords.join(' ');

      // Fast length ratio filter
      const lenRatio = Math.min(qAlnum.length, candStr.length) / Math.max(qAlnum.length, candStr.length);
      if (lenRatio < 0.6) continue;

      const charSim = _stringSimilarity(qAlnum, candStr);
      if (charSim < 0.65) continue;

      // Token overlap (counting exact or fuzzy word match >= 0.75)
      let matchedTokens = 0;
      for (let qi = 0; qi < M; qi++) {
        const qw = qWords[qi];
        let hit = false;
        for (let ci = 0; ci < candWords.length; ci++) {
          const cw = candWords[ci];
          if (qw === cw) { hit = true; break; }
          if (Math.abs(qw.length - cw.length) <= 2 && _stringSimilarity(qw, cw) >= 0.75) {
            hit = true;
            break;
          }
        }
        if (hit) matchedTokens++;
      }
      const tokOverlap = matchedTokens / M;
      const confidence = Math.min(0.95, 0.65 * charSim + 0.35 * tokOverlap);

      const threshold = M === 1 ? 0.75 : 0.72;
      if (confidence >= threshold) {
        if (!best || confidence > best.confidence + 0.005) {
          best = {
            rawStart: winWords[sIdx].rawStart,
            rawEnd: winWords[eIdx - 1].rawEnd,
            confidence: Math.round(confidence * 1000) / 1000,
            status: 'fuzzy',
          };
        }
      }
    }
  }

  return best;
}

function _matchEllipsisInRange(stream, queryText, rawMin, rawMax) {
  if (!/(?:\.{3,}|…)/.test(queryText)) return null;
  const parts = queryText
    .split(/\s*(?:\.{3,}|…)\s*/)
    .map(p => p.trim())
    .filter(p => _normalizeStringForAlnum(p).length > 0);
  if (parts.length < 2) return null;

  const findPartHits = (partText, rMin, rMax) => {
    const nq = _normalizeStringForNorm(partText);
    let hits = _findAllNormMatchesInRange(stream, nq, rMin, rMax);
    if (!hits.length) {
      const aq = _normalizeStringForAlnum(partText);
      hits = _findAllAlnumMatchesInRange(stream, aq, rMin, rMax, true);
    }
    if (!hits.length) {
      const fz = _fuzzyMatchInRange(stream, partText, rMin, rMax);
      if (fz) hits = [fz];
    }
    return hits;
  };

  const headHits = findPartHits(parts[0], rawMin, rawMax);
  if (!headHits.length) return null;

  const tailPart = parts[parts.length - 1];
  for (const hh of headHits) {
    const tailMax = Math.min(rawMax, hh.rawStart + 1500);
    if (tailMax <= hh.rawEnd) continue;
    const tailHits = findPartHits(tailPart, hh.rawEnd, tailMax);
    if (!tailHits.length) continue;

    for (const th of tailHits) {
      if (th.rawEnd - hh.rawStart > 1500) continue;
      // Verify any middle parts exist in order between head and tail
      let midOk = true;
      let midCursor = hh.rawEnd;
      for (let pi = 1; pi < parts.length - 1; pi++) {
        const midHits = findPartHits(parts[pi], midCursor, th.rawStart);
        if (!midHits.length) {
          midOk = false;
          break;
        }
        midCursor = midHits[0].rawEnd;
      }
      if (midOk) {
        return {
          rawStart: hh.rawStart,
          rawEnd: th.rawEnd,
          confidence: 0.9,
          status: 'fuzzy',
        };
      }
    }
  }

  return null;
}

function _matchFourStages(stream, queryText, rawMin, rawMax, opts = {}) {
  const normQ = _normalizeStringForNorm(queryText);
  if (!normQ) return null;

  const pickBestHit = (hits) => {
    if (!hits.length) return null;
    if (hits.length === 1 || typeof opts.preferCurPage !== 'number') return hits[0];
    let best = hits[0];
    let bestDist = Infinity;
    for (const h of hits) {
      const p = _getPageAtRawPos(stream, h.rawStart);
      const dist = p !== null ? Math.abs(p - opts.preferCurPage) : Infinity;
      if (dist < bestDist) {
        bestDist = dist;
        best = h;
      }
    }
    return best;
  };

  // Stage 1: Exact normalized match
  const s1 = _findAllNormMatchesInRange(stream, normQ, rawMin, rawMax);
  if (s1.length) return pickBestHit(s1);

  // Stage 2: Alnum folded match
  const alnumQ = _normalizeStringForAlnum(queryText);
  if (alnumQ) {
    const s2 = _findAllAlnumMatchesInRange(stream, alnumQ, rawMin, rawMax, true);
    if (s2.length) return pickBestHit(s2);
  }

  // Stage 3: Ellipsis-bridged match
  if (/(?:\.{3,}|…)/.test(queryText)) {
    const s3 = _matchEllipsisInRange(stream, queryText, rawMin, rawMax);
    if (s3) return s3;
  }

  // Stage 4: Fuzzy token-window alignment
  const s4 = _fuzzyMatchInRange(stream, queryText, rawMin, rawMax);
  if (s4) return s4;

  return null;
}

function _getPageAtRawPos(stream, rawPos) {
  const cm = stream.charMap[rawPos];
  if (cm) return cm.pageNum;
  for (const p of stream.pageOrder) {
    const info = stream.pages.get(p);
    if (info && rawPos >= info.rawStart && rawPos <= info.rawEnd) return p;
  }
  return stream.pageOrder[0] ?? null;
}

function _getScopeRawRange(stream, pageFrom, pageTo) {
  if (!stream || !stream.pageOrder.length) return { rawStart: 0, rawEnd: 0 };
  const hasFrom = typeof pageFrom === 'number' && Number.isFinite(pageFrom);
  const hasTo = typeof pageTo === 'number' && Number.isFinite(pageTo);
  if (!hasFrom && !hasTo) {
    return { rawStart: 0, rawEnd: stream.rawText.length };
  }
  let rawStart = null;
  let rawEnd = 0;
  for (const p of stream.pageOrder) {
    if (hasFrom && p < pageFrom) continue;
    if (hasTo && p > pageTo) continue;
    const info = stream.pages.get(p);
    if (!info) continue;
    if (rawStart === null) rawStart = info.rawStart;
    rawEnd = info.rawEnd;
  }
  if (rawStart === null) return { rawStart: 0, rawEnd: 0 };
  return { rawStart, rawEnd };
}

function _cleanMatchedSnippet(rawText, rawStart, rawEnd) {
  return rawText
    .slice(rawStart, rawEnd)
    .replace(/\u00ad/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function _trimHeaderSpanEnd(stream, rawStart, rawEnd) {
  let end = rawEnd;
  const slice = stream.rawText.slice(rawStart, end);
  // If slice accidentally swallowed a trailing em-dash / en-dash / `--` separator and body text
  const dashIdx = slice.search(/\s*(?:—|–|--)/);
  if (dashIdx > 0) {
    end = rawStart + dashIdx;
  }
  // Trim trailing whitespace or stray dashes right at span end
  while (end > rawStart && /[\s—–]/.test(stream.rawText[end - 1])) {
    end--;
  }
  // Also trim `--` at very end
  while (end - rawStart >= 2 && stream.rawText.slice(end - 2, end) === '--') {
    end -= 2;
    while (end > rawStart && /\s/.test(stream.rawText[end - 1])) end--;
  }
  // If rawEnd stopped right before a trailing period `.` that belongs to `appeal.`
  if (end < stream.rawText.length && stream.rawText[end] === '.') {
    end++;
  }
  return end;
}

// ───────────────────────────────────────────────────────────────────────────
// 7. DUPLICATE DETECTION
// ───────────────────────────────────────────────────────────────────────────

function _rectIntersectionArea(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  if (x2 <= x1 || y2 <= y1) return 0;
  return (x2 - x1) * (y2 - y1);
}

function _detectDuplicate(matchRects, matchPages, matchText, existingAnnotations) {
  if (!Array.isArray(existingAnnotations) || !existingAnnotations.length || !matchPages.length) {
    return { isDuplicate: false, existingAnnId: null, duplicateAction: 'create' };
  }

  const matchPageSet = new Set(matchPages);
  const normMatchText = _normalizeStringForAlnum(matchText || '');

  // Precompute candidate rect area
  const candRects = (matchRects || []).map(r => ({
    x: r.x,
    y: r.y,
    w: r.w,
    h: r.h,
    p: typeof r.p === 'number' ? r.p : matchPages[0],
  }));
  const candArea = candRects.reduce((acc, r) => acc + Math.max(0, r.w * r.h), 0);

  for (const ann of existingAnnotations) {
    if (!ann) continue;
    const annRectsRaw = Array.isArray(ann.rects) ? ann.rects : [];
    const annPages = new Set();
    if (typeof ann.page === 'number') annPages.add(ann.page);
    for (const r of annRectsRaw) {
      if (typeof r.p === 'number') annPages.add(r.p);
    }

    let sharesPage = false;
    for (const p of annPages) {
      if (matchPageSet.has(p)) {
        sharesPage = true;
        break;
      }
    }
    if (!sharesPage) continue;

    // Check 1: Rect intersection >= 35% of smaller annotation area
    const annNormRects = annRectsRaw
      .filter(r => r && (r.n === 1 || (r.x >= 0 && r.x <= 1 && r.y >= 0 && r.y <= 1 && r.w > 0 && r.w <= 1 && r.h > 0 && r.h <= 1)))
      .map(r => ({
        x: r.x,
        y: r.y,
        w: r.w,
        h: r.h,
        p: typeof r.p === 'number' ? r.p : ann.page,
      }));

    if (candArea > 0 && annNormRects.length > 0) {
      const annArea = annNormRects.reduce((acc, r) => acc + Math.max(0, r.w * r.h), 0);
      const minArea = Math.min(candArea, annArea);
      if (minArea > 0) {
        let inter = 0;
        for (const cr of candRects) {
          for (const ar of annNormRects) {
            if (cr.p === ar.p) {
              inter += _rectIntersectionArea(cr, ar);
            }
          }
        }
        if (Math.min(inter, minArea) / minArea >= 0.35) {
          return {
            isDuplicate: true,
            existingAnnId: ann.id || null,
            duplicateAction: 'skip',
          };
        }
      }
    }

    // Check 2: Same-page text similarity >= 80%
    if (normMatchText) {
      const annText = _normalizeStringForAlnum(ann.highlighted_text || '');
      if (annText && _stringSimilarity(normMatchText, annText) >= 0.8) {
        return {
          isDuplicate: true,
          existingAnnId: ann.id || null,
          duplicateAction: 'skip',
        };
      }
    }
  }

  return { isDuplicate: false, existingAnnId: null, duplicateAction: 'create' };
}

// ───────────────────────────────────────────────────────────────────────────
// 8. HIERARCHICAL ANTI-TOC MATCHER & SINGLE-TARGET REMATCH
// ───────────────────────────────────────────────────────────────────────────

function _findRuleAnchorPositions(parsed, stream, scopeRawStart, scopeRawEnd) {
  if (!parsed?.ruleHeading) return { ruleKey: null, positions: [] };
  const m = parsed.ruleHeading.match(/^(Rule|Title|Chapter|Book|Part)\s+([A-Z0-9IVXLCDM]+)/i);
  if (!m) return { ruleKey: null, positions: [] };

  const ruleKind = m[1].toLowerCase();
  const ruleNum = m[2].toLowerCase();
  const query = `${ruleKind} ${ruleNum}`;
  const hits = _findAllAlnumMatchesInRange(stream, query, scopeRawStart, scopeRawEnd, true);

  // Filter out TOC rule hits (dotted leaders or immediate next rule within 160 chars)
  const valid = hits.filter(h => {
    const after = stream.rawText.slice(h.rawStart, Math.min(stream.rawText.length, h.rawEnd + 160));
    if (/(?:\.\s*){4,}|…{2,}/.test(after)) return false;
    const numVal = parseInt(ruleNum, 10);
    if (Number.isFinite(numVal)) {
      const nextRe = new RegExp(`\\b${ruleKind}\\s+${numVal + 1}\\b`, 'i');
      if (nextRe.test(after)) return false;
    }
    return true;
  });

  return {
    ruleKey: { kind: ruleKind, num: ruleNum },
    positions: valid.map(h => ({ rawStart: h.rawStart, rawEnd: h.rawEnd, page: _getPageAtRawPos(stream, h.rawStart) })),
  };
}

function _scoreHeaderCandidate(cand, section, stream, ctx) {
  const { prevSectionRawEnd, ruleInfo, curPage } = ctx;
  const rawLen = stream.rawText.length;

  // 1. Body overlap score (next 2,500 chars)
  const bodyRaw = stream.rawText.slice(cand.rawEnd, Math.min(rawLen, cand.rawEnd + 2500));
  const bodyAlnum = _normalizeStringForAlnum(bodyRaw);
  const bodyWordSet = new Set(bodyAlnum.split(' ').filter(w => w.length >= 3));

  const refParts = [];
  if (section.codalQuote) {
    // Strip the header lead-in from codalQuote so body words measure actual provision text
    const strippedQuote = section.codalQuote.replace(/^.{0,180}?(?:—|–|--)\s*/, '');
    refParts.push(strippedQuote || section.codalQuote);
  }
  for (let pi = 0; pi < Math.min(2, (section.phrases || []).length); pi++) {
    refParts.push(section.phrases[pi].targetText);
  }
  const refAlnum = _normalizeStringForAlnum(refParts.join(' '));
  const refWords = Array.from(new Set(refAlnum.split(' ').filter(w => w.length >= 3)));

  let bodyScore = 0;
  if (refWords.length > 0) {
    let overlap = 0;
    for (const w of refWords) {
      if (bodyWordSet.has(w)) overlap++;
    }
    bodyScore += (overlap / refWords.length) * 45;
  }
  if (section.phrases && section.phrases.length > 0) {
    const p0Alnum = _normalizeStringForAlnum(section.phrases[0].targetText);
    if (p0Alnum && p0Alnum.length >= 4 && bodyAlnum.includes(p0Alnum)) {
      bodyScore += 15;
    }
  }

  // Anti-TOC penalties (-50 for dotted leaders or Sec. N+1 within 90 chars)
  let tocPenalty = 0;
  const nearWindow = stream.rawText.slice(cand.rawStart, Math.min(rawLen, cand.rawEnd + 140));
  if (/(?:\.\s*){4,}|…{2,}/.test(nearWindow)) {
    tocPenalty -= 50;
  }
  if (section.sectionNumber && section.sectionNumber.num) {
    const numVal = parseInt(section.sectionNumber.num, 10);
    if (Number.isFinite(numVal)) {
      const next90 = stream.rawText.slice(cand.rawEnd, Math.min(rawLen, cand.rawEnd + 95));
      const nextSecRe = section.sectionNumber.kind === 'article'
        ? new RegExp(`\\b(?:Art\\.?|Article)\\s+${numVal + 1}\\b`, 'i')
        : new RegExp(`\\b(?:Sec\\.?|Section)\\s+${numVal + 1}\\b`, 'i');
      if (nextSecRe.test(next90)) {
        tocPenalty -= 50;
      }
    }
  }
  // Extra TOC page-header check
  const candPage = _getPageAtRawPos(stream, cand.rawStart);
  const pageInfo = candPage !== null ? stream.pages.get(candPage) : null;
  if (pageInfo) {
    const pageHead = stream.rawText.slice(pageInfo.rawStart, Math.min(pageInfo.rawEnd, pageInfo.rawStart + 180));
    if (/\btable\s+of\s+contents\b|\bcontents\b/i.test(pageHead) && tocPenalty < 0) {
      tocPenalty -= 25;
    }
  }

  // 2. Candidate specificity bonus (full title match > number-only fallback)
  const specificityBonus = cand.isNumberOnly ? 0 : 15;

  // 3. Monotonic order bonus (+20)
  let orderBonus = 0;
  if (typeof prevSectionRawEnd === 'number' && prevSectionRawEnd >= 0) {
    if (cand.rawStart >= prevSectionRawEnd && cand.rawStart - prevSectionRawEnd <= 50000) {
      orderBonus = 20;
    } else if (cand.rawStart < prevSectionRawEnd) {
      orderBonus = -10;
    }
  }

  // 4. Rule heading proximity bonus (+15 near matched Rule N, -20 if clearly under a different Rule)
  let ruleBonus = 0;
  if (ruleInfo && ruleInfo.ruleKey) {
    const lookback = stream.rawText.slice(Math.max(0, cand.rawStart - 8000), cand.rawStart);
    const ruleRe = new RegExp(`\\b${ruleInfo.ruleKey.kind}\\s+([A-Z0-9IVXLCDM]+)\\b`, 'gi');
    let lastRuleNum = null;
    let rm;
    while ((rm = ruleRe.exec(lookback)) !== null) {
      lastRuleNum = rm[1].toLowerCase();
    }
    if (lastRuleNum === ruleInfo.ruleKey.num) {
      ruleBonus = 15;
    } else if (lastRuleNum && lastRuleNum !== ruleInfo.ruleKey.num) {
      ruleBonus = -20;
    } else if (ruleInfo.positions.some(rp => cand.rawStart >= rp.rawStart && cand.rawStart - rp.rawStart <= 25000)) {
      ruleBonus = 15;
    }
  }

  // 5. Proximity to curPage (0..10)
  let proximityBonus = 0;
  if (typeof curPage === 'number' && candPage !== null) {
    const span = Math.max(10, stream.pageOrder.length);
    proximityBonus = 10 * Math.max(0, 1 - Math.abs(candPage - curPage) / span);
  }

  const totalScore = bodyScore + tocPenalty + specificityBonus + orderBonus + ruleBonus + proximityBonus + (cand.confidence || 0) * 5;
  return { totalScore, bodyScore, tocPenalty };
}

function _collectHeaderCandidatesInStream(section, stream, scopeRawStart, scopeRawEnd) {
  const candidates = section.headerAnchorCandidates || [];
  if (!candidates.length) return [];

  const collected = [];
  const addHit = (hit, isNumberOnly, candIdx) => {
    const trimmedEnd = _trimHeaderSpanEnd(stream, hit.rawStart, hit.rawEnd);
    // Deduplicate hits overlapping within 35 chars, keeping the more specific / higher-confidence hit
    const existing = collected.find(c => Math.abs(c.rawStart - hit.rawStart) <= 35);
    if (existing) {
      if ((existing.isNumberOnly && !isNumberOnly) || (!existing.isNumberOnly && !isNumberOnly && hit.confidence > existing.confidence)) {
        existing.rawStart = hit.rawStart;
        existing.rawEnd = trimmedEnd;
        existing.confidence = hit.confidence;
        existing.status = hit.status;
        existing.isNumberOnly = isNumberOnly;
        existing.candIdx = candIdx;
      }
      return;
    }
    collected.push({
      rawStart: hit.rawStart,
      rawEnd: trimmedEnd,
      confidence: hit.confidence,
      status: hit.status,
      isNumberOnly,
      candIdx,
    });
  };

  for (let ci = 0; ci < candidates.length; ci++) {
    const candStr = candidates[ci];
    const isNumberOnly = /^(?:Sec\.?|Section|Art\.?|Article|Par\.?|Paragraph)\s+\d+[A-Za-z\-]*\.?$/i.test(candStr.trim());

    const normQ = _normalizeStringForNorm(candStr);
    const normHits = _findAllNormMatchesInRange(stream, normQ, scopeRawStart, scopeRawEnd);
    for (const h of normHits) addHit(h, isNumberOnly, ci);

    const alnumQ = _normalizeStringForAlnum(candStr);
    if (alnumQ) {
      const alnumHits = _findAllAlnumMatchesInRange(stream, alnumQ, scopeRawStart, scopeRawEnd, true);
      for (const h of alnumHits) addHit(h, isNumberOnly, ci);
    }
  }

  // Fuzzy fallback on primary header candidate if zero exact/alnum hits found
  if (!collected.length && candidates[0]) {
    const fz = _fuzzyMatchInRange(stream, candidates[0], scopeRawStart, scopeRawEnd);
    if (fz) {
      addHit(fz, false, 0);
    }
  }

  return collected;
}

export function matchCodalSectionsToPdf(parsed, stream, opts = {}) {
  const sectionsInput = Array.isArray(parsed?.sections) ? parsed.sections : [];
  const existingAnnotations = Array.isArray(opts?.existingAnnotations) ? opts.existingAnnotations : [];
  const measureTextRatio = typeof opts?.measureTextRatio === 'function'
    ? opts.measureTextRatio
    : createCanvasTextRatioMeasurer();
  const combineNotes = Boolean(opts?.combineOverviewAndPermutations);

  if (!stream || !stream.rawText) {
    const emptySections = sectionsInput.map((sec, sIdx) => ({
      section: sec,
      headerMatch: {
        key: `${sec.id || `sec-${sIdx}`}:header`,
        kind: 'header',
        label: sec.sectionNumber?.rawLabel || 'Section Header',
        targetText: sec.headerAnchorCandidates?.[0] || sec.sectionHeading || '',
        matchedText: '',
        status: 'unmatched',
        confidence: 0,
        page: null,
        pages: [],
        rects: [],
        isDuplicate: false,
        existingAnnId: null,
        duplicateAction: 'create',
        notesHtml: buildSectionNotePayloads(sec, { combineOverviewAndPermutations: combineNotes }),
      },
      phraseMatches: (sec.phrases || []).map(ph => ({
        key: `${sec.id || `sec-${sIdx}`}:phrase-${ph.index}`,
        kind: 'phrase',
        label: `Phrase ${ph.index}`,
        targetText: ph.targetText,
        matchedText: '',
        status: 'unmatched',
        confidence: 0,
        page: null,
        pages: [],
        rects: [],
        isDuplicate: false,
        existingAnnId: null,
        duplicateAction: 'create',
        notesHtml: ph.commentaryMarkdown ? [renderCodalMarkdownToHtml(ph.commentaryMarkdown)] : [],
      })),
    }));
    let total = 0;
    for (const s of emptySections) {
      if (s.section.headerAnchorCandidates?.length || s.section.sectionHeading) total++;
      total += s.phraseMatches.length;
    }
    return {
      sections: emptySections,
      stats: { total, matched: 0, fuzzy: 0, duplicate: 0, unmatched: total },
    };
  }

  const { rawStart: scopeRawStart, rawEnd: scopeRawEnd } = _getScopeRawRange(stream, opts.pageFrom, opts.pageTo);
  const ruleInfo = _findRuleAnchorPositions(parsed, stream, scopeRawStart, scopeRawEnd);

  // Pass 1: Anchor every section header using Anti-TOC Guard
  const headerRawMatches = [];
  let prevSectionRawEnd = -1;

  for (let sIdx = 0; sIdx < sectionsInput.length; sIdx++) {
    const sec = sectionsInput[sIdx];
    const hasHeader = Boolean(sec.headerAnchorCandidates && sec.headerAnchorCandidates.length > 0);
    if (!hasHeader) {
      headerRawMatches.push(null);
      continue;
    }

    const candidates = _collectHeaderCandidatesInStream(sec, stream, scopeRawStart, scopeRawEnd);
    let bestCand = null;
    let bestEval = null;

    for (const cand of candidates) {
      const ev = _scoreHeaderCandidate(cand, sec, stream, {
        prevSectionRawEnd,
        ruleInfo,
        curPage: opts.curPage,
      });
      if (!bestEval || ev.totalScore > bestEval.totalScore) {
        bestCand = cand;
        bestEval = ev;
      }
    }

    // Reject pure TOC hits when body text was expected
    const expectsBody = Boolean((sec.codalQuote && sec.codalQuote.length > 20) || (sec.phrases && sec.phrases.length > 0));
    if (bestCand && bestEval && bestEval.tocPenalty <= -50 && bestEval.bodyScore < 5 && expectsBody) {
      bestCand = null;
    }

    headerRawMatches.push(bestCand);
    if (bestCand) {
      prevSectionRawEnd = bestCand.rawEnd;
    }
  }

  // Pass 2: Build section windows and match all phrases inside each section window
  const resultSections = [];
  const stats = { total: 0, matched: 0, fuzzy: 0, duplicate: 0, unmatched: 0 };

  const countItem = (item) => {
    stats.total++;
    if (item.status === 'unmatched') {
      stats.unmatched++;
    } else {
      stats.matched++;
      if (item.status === 'fuzzy') stats.fuzzy++;
      if (item.isDuplicate) stats.duplicate++;
    }
  };

  for (let sIdx = 0; sIdx < sectionsInput.length; sIdx++) {
    const sec = sectionsInput[sIdx];
    const secId = sec.id || `sec-${sIdx}`;
    const hdrHit = headerRawMatches[sIdx];
    const hasHeader = Boolean((sec.headerAnchorCandidates && sec.headerAnchorCandidates.length > 0) || sec.sectionHeading);

    // Determine sectionWindow = [headerMatch.rawEnd, nextSectionStartOrCap] (capped at +12,000 chars)
    let windowStart = scopeRawStart;
    let windowEnd = scopeRawEnd;
    if (hdrHit) {
      windowStart = hdrHit.rawEnd;
      let nextStart = Math.min(scopeRawEnd, windowStart + 12000);
      for (let j = sIdx + 1; j < headerRawMatches.length; j++) {
        const nextHit = headerRawMatches[j];
        if (nextHit && nextHit.rawStart > windowStart) {
          nextStart = Math.min(nextStart, nextHit.rawStart);
          break;
        }
      }
      windowEnd = Math.max(windowStart, nextStart);
    }

    // Build headerMatch item
    const headerNotesHtml = buildSectionNotePayloads(sec, { combineOverviewAndPermutations: combineNotes });
    let headerMatch;
    if (hdrHit) {
      const geo = _buildRectsForRawSpan(stream, hdrHit.rawStart, hdrHit.rawEnd, measureTextRatio);
      const matchedText = _cleanMatchedSnippet(stream.rawText, hdrHit.rawStart, hdrHit.rawEnd);
      const dup = _detectDuplicate(geo.rects, geo.pages, matchedText, existingAnnotations);
      headerMatch = {
        key: `${secId}:header`,
        kind: 'header',
        label: sec.sectionNumber?.rawLabel || 'Section Header',
        targetText: sec.headerAnchorCandidates?.[0] || sec.sectionHeading || '',
        matchedText,
        status: geo.rects.length ? hdrHit.status : 'unmatched',
        confidence: geo.rects.length ? hdrHit.confidence : 0,
        page: geo.page,
        pages: geo.pages,
        rects: geo.rects,
        isDuplicate: dup.isDuplicate,
        existingAnnId: dup.existingAnnId,
        duplicateAction: dup.duplicateAction,
        windowStart,
        windowEnd,
        notesHtml: headerNotesHtml,
      };
    } else {
      headerMatch = {
        key: `${secId}:header`,
        kind: 'header',
        label: sec.sectionNumber?.rawLabel || 'Section Header',
        targetText: sec.headerAnchorCandidates?.[0] || sec.sectionHeading || '',
        matchedText: '',
        status: 'unmatched',
        confidence: 0,
        page: null,
        pages: [],
        rects: [],
        isDuplicate: false,
        existingAnnId: null,
        duplicateAction: 'create',
        windowStart,
        windowEnd,
        notesHtml: headerNotesHtml,
      };
    }

    if (hasHeader) {
      countItem(headerMatch);
    }

    // Match phrases sequentially inside sectionWindow, preferring non-overlapping spans
    const phraseMatches = [];
    const matchedSpans = [];
    let cursor = windowStart;

    const overlapsAnySpan = (h) =>
      Boolean(h && matchedSpans.some(s => h.rawStart < s.rawEnd && h.rawEnd > s.rawStart));

    const findNonOverlappingHit = (queryText, minPos, maxPos) => {
      const normQ = _normalizeStringForNorm(queryText);
      if (normQ) {
        const s1 = _findAllNormMatchesInRange(stream, normQ, minPos, maxPos);
        const nonOv = s1.find(h => !overlapsAnySpan(h));
        if (nonOv) return nonOv;
      }
      const alnumQ = _normalizeStringForAlnum(queryText);
      if (alnumQ) {
        const s2 = _findAllAlnumMatchesInRange(stream, alnumQ, minPos, maxPos, true);
        const nonOv = s2.find(h => !overlapsAnySpan(h));
        if (nonOv) return nonOv;
      }
      const fallback = _matchFourStages(stream, queryText, minPos, maxPos);
      if (fallback && !overlapsAnySpan(fallback)) {
        return fallback;
      }
      return null;
    };

    for (const ph of sec.phrases || []) {
      const notesHtml = ph.commentaryMarkdown ? [renderCodalMarkdownToHtml(ph.commentaryMarkdown)] : [];
      const cursorStart = Math.max(windowStart, cursor - 20);
      let hit = findNonOverlappingHit(ph.targetText, cursorStart, windowEnd);

      // If no non-overlapping hit after cursor (e.g. out-of-order sub-phrases), search full sectionWindow
      if (!hit || (hit.status === 'fuzzy' && hit.confidence < 0.8)) {
        const fullNonOv = findNonOverlappingHit(ph.targetText, windowStart, windowEnd);
        if (fullNonOv && (!hit || fullNonOv.confidence > hit.confidence)) {
          hit = fullNonOv;
        }
      }

      // Final fallback if only an overlapping span exists in the window
      if (!hit) {
        hit = _matchFourStages(stream, ph.targetText, cursorStart, windowEnd);
        if (!hit || (hit.status === 'fuzzy' && hit.confidence < 0.8)) {
          const fullHit = _matchFourStages(stream, ph.targetText, windowStart, windowEnd);
          if (fullHit && (!hit || fullHit.confidence > hit.confidence)) {
            hit = fullHit;
          }
        }
      }

      let item;
      if (hit) {
        const geo = _buildRectsForRawSpan(stream, hit.rawStart, hit.rawEnd, measureTextRatio);
        const matchedText = _cleanMatchedSnippet(stream.rawText, hit.rawStart, hit.rawEnd);
        const dup = _detectDuplicate(geo.rects, geo.pages, matchedText, existingAnnotations);
        item = {
          key: `${secId}:phrase-${ph.index}`,
          kind: 'phrase',
          label: `Phrase ${ph.index}`,
          targetText: ph.targetText,
          matchedText,
          status: geo.rects.length ? hit.status : 'unmatched',
          confidence: geo.rects.length ? hit.confidence : 0,
          page: geo.page,
          pages: geo.pages,
          rects: geo.rects,
          isDuplicate: dup.isDuplicate,
          existingAnnId: dup.existingAnnId,
          duplicateAction: dup.duplicateAction,
          windowStart,
          windowEnd,
          notesHtml,
        };
        matchedSpans.push({ rawStart: hit.rawStart, rawEnd: hit.rawEnd });
        if (hit.rawStart >= cursor - 20 && hit.rawEnd > cursor) {
          cursor = hit.rawEnd;
        }
      } else {
        item = {
          key: `${secId}:phrase-${ph.index}`,
          kind: 'phrase',
          label: `Phrase ${ph.index}`,
          targetText: ph.targetText,
          matchedText: '',
          status: 'unmatched',
          confidence: 0,
          page: null,
          pages: [],
          rects: [],
          isDuplicate: false,
          existingAnnId: null,
          duplicateAction: 'create',
          windowStart,
          windowEnd,
          notesHtml,
        };
      }

      phraseMatches.push(item);
      countItem(item);
    }

    resultSections.push({
      section: sec,
      headerMatch,
      phraseMatches,
    });
  }

  return { sections: resultSections, stats };
}

export function rematchSingleTarget(queryText, stream, opts = {}) {
  const cleanQuery = String(queryText || '').trim();
  const baseUnmatched = {
    targetText: cleanQuery,
    matchedText: '',
    status: 'unmatched',
    confidence: 0,
    page: null,
    pages: [],
    rects: [],
    isDuplicate: false,
    existingAnnId: null,
    duplicateAction: 'create',
  };

  if (!cleanQuery || !stream || !stream.rawText) {
    return baseUnmatched;
  }

  const measureTextRatio = typeof opts?.measureTextRatio === 'function'
    ? opts.measureTextRatio
    : createCanvasTextRatioMeasurer();
  const existingAnnotations = Array.isArray(opts?.existingAnnotations) ? opts.existingAnnotations : [];
  const { rawStart: scopeRawStart, rawEnd: scopeRawEnd } = _getScopeRawRange(stream, opts.pageFrom, opts.pageTo);

  let hit = null;
  const hasWindow =
    typeof opts.windowStart === 'number' &&
    typeof opts.windowEnd === 'number' &&
    opts.windowEnd > opts.windowStart;

  if (hasWindow) {
    const wStart = Math.max(scopeRawStart, opts.windowStart);
    const wEnd = Math.min(scopeRawEnd, opts.windowEnd);
    if (wEnd > wStart) {
      hit = _matchFourStages(stream, cleanQuery, wStart, wEnd, { preferCurPage: opts.curPage });
    }
  }

  // Fallback to full scoped stream if not found in section window
  if (!hit && scopeRawEnd > scopeRawStart) {
    hit = _matchFourStages(stream, cleanQuery, scopeRawStart, scopeRawEnd, { preferCurPage: opts.curPage });
  }

  if (!hit) {
    return baseUnmatched;
  }

  const geo = _buildRectsForRawSpan(stream, hit.rawStart, hit.rawEnd, measureTextRatio);
  if (!geo.rects.length) {
    return baseUnmatched;
  }

  const matchedText = _cleanMatchedSnippet(stream.rawText, hit.rawStart, hit.rawEnd);
  const dup = _detectDuplicate(geo.rects, geo.pages, matchedText, existingAnnotations);

  return {
    targetText: cleanQuery,
    matchedText,
    status: hit.status,
    confidence: hit.confidence,
    page: geo.page,
    pages: geo.pages,
    rects: geo.rects,
    isDuplicate: dup.isDuplicate,
    existingAnnId: dup.existingAnnId,
    duplicateAction: dup.duplicateAction,
  };
}
