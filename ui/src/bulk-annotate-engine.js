// ═══════════════════════════════════════════════════════════════════════════
// BULK ANNOTATE ENGINE — pure parsing, Markdown/HTML rendering, PDF text
// stream construction, hierarchical anti-TOC matching, and duplicate checks.
// Zero DOM-required side effects so it runs identically in browser & Node.
// ═══════════════════════════════════════════════════════════════════════════

import { canonicalPdfId, parseCitationsInText, parseNoteSourceMeta } from './codal-ref-engine.js';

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
// 1B. FOLDER NOTES HASH, STATUTE DETECTION & NOTE SIMILARITY
// ───────────────────────────────────────────────────────────────────────────

export function computeFolderNotesHash(html) {
  if (typeof html !== 'string' || !html) return '';
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|svg|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/\sclass\s*=\s*(["'])(?:(?!\1).)*?\bfolder-ref-flash\b(?:(?!\1).)*?\1/gi, (match, quote) => {
      const cleaned = match.replace(/\bfolder-ref-flash\b/gi, '').replace(/\s+/g, ' ').trim();
      return cleaned === `class=${quote}${quote}` ? '' : ` ${cleaned}`;
    })
    .replace(/<[^>]+>/g, ' ');

  const normalized = stripped
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ' ';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) return '';

  let h = 2166136261 >>> 0;
  for (let i = 0; i < normalized.length; i++) {
    h ^= normalized.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

const STATUTE_CATALOG = Object.freeze({
  civil_code: Object.freeze({ id: 'civil_code', label: 'Civil Code' }),
  labor_code: Object.freeze({ id: 'labor_code', label: 'Labor Code' }),
  insurance_code: Object.freeze({ id: 'insurance_code', label: 'Insurance Code' }),
  constitution: Object.freeze({ id: 'constitution', label: '1987 Constitution' }),
  rules_of_court: Object.freeze({ id: 'rules_of_court', label: 'Rules of Court' }),
  rpc: Object.freeze({ id: 'rpc', label: 'Revised Penal Code' }),
  family_code: Object.freeze({ id: 'family_code', label: 'Family Code' }),
  corporation_code: Object.freeze({ id: 'corporation_code', label: 'Revised Corporation Code' }),
  dole_issuance: Object.freeze({ id: 'dole_issuance', label: 'DOLE Issuance' }),
  special_law: Object.freeze({ id: 'special_law', label: 'Special Law' }),
});

const STATUTE_TAG_MATCHERS = [
  {
    id: 'dole_issuance',
    priority: 1,
    res: [
      /\b(?:d\.?o\.?|department\s+order)\s*(?:no\.?\s*)?\d+(?:-[a-z0-9]+)*\b/i,
      /\blabor\s+advisory(?:\s+no\.?\s*[\d\-]+)?\b/i,
      /\bdmw\s+(?:r\s*&\s*r|rules\s+and\s+regulations|department\s+order|issuance)\b/i,
      /\bpoea[\s\-]*sec\b|\bpoea\s+standard\s+employment\s+contract\b/i,
      /\bomnibus\s+rules\s+implementing\s+the\s+labor\s+code\b/i,
      /\bdole\s+(?:department\s+order|issuance|circular|advisory|order)\b/i,
    ],
  },
  {
    id: 'constitution',
    priority: 1,
    res: [
      /\b(?:1987\s+)?(?:philippine\s+)?constitution\b/i,
      /\b1987\s+const\.?(?=$|[\s),.;—–\-])/i,
      /\bconst\.(?=$|[\s),;—–\-])/i,
      /\b(?:Articles?|Arts?\.?)\s+(?:XX(?:V|IV|I{1,3})?|X(?:IX|VIII|VII|VI|V|IV|I{1,3})?|IX|VIII|VII|VI|V|IV|I{1,3})(?![A-Za-z0-9])\s*,?\s*(?:Sections?|Secs?\.?|§§?)\s*\d+/i,
    ],
  },
  {
    id: 'family_code',
    priority: 1,
    res: [
      /\bfamily\s+code(?:\s+of\s+the\s+philippines)?\b/i,
      /\b(?:e\.?o\.?|executive\s+order)\s*(?:no\.?\s*)?209\b/i,
    ],
  },
  {
    id: 'labor_code',
    priority: 1,
    res: [
      /\blabor\s+code(?:\s+of\s+the\s+philippines)?\b/i,
      /\b(?:p\.?d\.?|presidential\s+decree)\s*(?:no\.?\s*)?442\b/i,
      /(?:^|[\s(,;—–\-])LC(?=$|[\s).,;—–\-])/,
    ],
  },
  {
    id: 'insurance_code',
    priority: 1,
    res: [
      /\b(?:amended\s+)?insurance\s+code\b/i,
      /\bcontract\s+of\s+insurance\b/i,
      /\b(?:r\.?a\.?|republic\s+act)\s*(?:no\.?\s*)?10607\b/i,
      /\b(?:p\.?d\.?|presidential\s+decree)\s*(?:no\.?\s*)?612\b/i,
    ],
  },
  {
    id: 'corporation_code',
    priority: 1,
    res: [
      /\b(?:revised\s+)?corporation\s+code\b/i,
      /\b(?:r\.?a\.?|republic\s+act)\s*(?:no\.?\s*)?11232\b/i,
      /\b(?:b\.?p\.?|batas\s+pambansa)\s*(?:blg\.?\s*|no\.?\s*)?68\b/i,
      /(?:^|[\s(,;—–\-])RCC(?=$|[\s).,;—–\-])/,
    ],
  },
  {
    id: 'rpc',
    priority: 1,
    res: [
      /\b(?:revised\s+)?penal\s+code\b/i,
      /\bact\s+(?:no\.?\s*)?3815\b/i,
      /(?:^|[\s(,;—–\-])RPC(?=$|[\s).,;—–\-])/,
    ],
  },
  {
    id: 'civil_code',
    priority: 1,
    res: [
      /\b(?:new\s+)?civil\s+code(?:\s+of\s+the\s+philippines)?\b/i,
      /\b(?:r\.?a\.?|republic\s+act)\s*(?:no\.?\s*)?386\b/i,
      /(?:^|[\s(,;—–\-])(?:NCC|CC)(?=$|[\s).,;—–\-])/,
    ],
  },
  {
    id: 'rules_of_court',
    priority: 1,
    res: [
      /\b(?:revised\s+)?rules\s+of\s+court\b/i,
      /\b(?:revised\s+)?rules\s+(?:of|on)\s+(?:criminal\s+procedure|civil\s+procedure|evidence|special\s+proceedings|dna\s+evidence)\b/i,
      /\bcriminal\s+procedure\b|\bcivil\s+procedure\b|\brule\s+on\s+dna\s+evidence\b/i,
      /\brule\s+(?:1[0-4]\d|[1-9]\d?)(?=$|[\s.,:;—–\-)])/i,
      /(?:^|[\s(,;—–\-])ROC(?=$|[\s).,;—–\-])/,
    ],
  },
  {
    id: 'special_law',
    priority: 2,
    res: [
      /\b(?:r\.?a\.?|republic\s+act)\s*(?:no\.?\s*)?\d+\b/i,
      /\b(?:b\.?p\.?|batas\s+pambansa)\s*(?:blg\.?\s*|no\.?\s*)?\d+\b/i,
      /\b(?:p\.?d\.?|presidential\s+decree)\s*(?:no\.?\s*)?\d+\b/i,
      /\b(?:e\.?o\.?|executive\s+order)\s*(?:no\.?\s*)?\d+\b/i,
      /\b(?:c\.?a\.?|commonwealth\s+act)\s*(?:no\.?\s*)?\d+\b/i,
      /\bact\s+no\.?\s*\d+\b/i,
      /\bspecial\s+(?:penal\s+)?law\b/i,
    ],
  },
];

function _detectStatuteInternal(input, { isPdfName = false } = {}) {
  if (!input || typeof input !== 'string') return null;
  let s = input.trim();
  if (!s) return null;
  if (isPdfName) {
    s = s.replace(/\.pdf$/i, '').replace(/[_]+/g, ' ').trim();
  }

  let best = null;
  for (const entry of STATUTE_TAG_MATCHERS) {
    for (const re of entry.res) {
      const m = re.exec(s);
      if (!m) continue;
      const idx = m.index;
      if (
        !best ||
        idx < best.idx ||
        (idx === best.idx && entry.priority < best.priority)
      ) {
        best = { id: entry.id, idx, priority: entry.priority };
      }
    }
  }

  if (!best && isPdfName) {
    if (/\bdole\b|\bdmw\b|\bpoea\b/i.test(s)) {
      best = { id: 'dole_issuance', idx: 0, priority: 1 };
    }
  }

  if (!best) return null;
  const info = STATUTE_CATALOG[best.id];
  return info ? { id: info.id, label: info.label } : null;
}

export function detectStatuteTag(text) {
  return _detectStatuteInternal(text, { isPdfName: false });
}

export function detectStatuteFromPdfName(pdfName) {
  return _detectStatuteInternal(pdfName, { isPdfName: true });
}

function _stripNoteToTokensForSimilarity(htmlOrPlain) {
  if (!htmlOrPlain || typeof htmlOrPlain !== 'string') return [];
  let s = htmlOrPlain
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  // Strip outer note metadata wrapper if present (parseNoteSourceMeta format)
  s = s.replace(/^\s*<div\s+data-note-type=["'](?:case|general)["'][^>]*>([\s\S]*)<\/div>\s*$/i, '$1');
  s = s
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(
      /<\/?(?:p|div|li|ul|ol|h[1-6]|blockquote|table|thead|tbody|tfoot|tr|td|th|section|article|header|footer|hr)\b[^>]*>/gi,
      ' '
    )
    .replace(/<[^>]+>/g, ' ');
  s = _decodeHtmlEntities(s);
  const alnum = _normalizeStringForAlnum(s);
  return alnum ? alnum.split(' ').filter(Boolean) : [];
}

function _computeTokenSetBlendScore(tokensA, tokensB) {
  if (!tokensA.length || !tokensB.length) return 0;
  if (tokensA.length === tokensB.length && tokensA.join(' ') === tokensB.join(' ')) {
    return 1;
  }
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let inter = 0;
  for (const w of setA) {
    if (setB.has(w)) inter++;
  }
  if (inter === 0) return 0;
  const union = setA.size + setB.size - inter;
  const jaccard = union > 0 ? inter / union : 0;
  const containment = inter / Math.min(setA.size, setB.size);
  return 0.6 * jaccard + 0.4 * containment;
}

export function computeNoteSimilarity(incomingPlain, existingNotes) {
  const inTokens = _stripNoteToTokensForSimilarity(incomingPlain);
  const notes = Array.isArray(existingNotes) ? existingNotes : [];
  if (!inTokens.length || !notes.length) {
    return { maxScore: 0, label: 'new', bestNoteId: null };
  }

  let maxScore = 0;
  let bestNoteId = null;

  for (const note of notes) {
    if (!note) continue;
    const rawHtml = typeof note === 'string' ? note : (note.note_html || '');
    const exTokens = _stripNoteToTokensForSimilarity(rawHtml);
    if (!exTokens.length) continue;
    const score = _computeTokenSetBlendScore(inTokens, exTokens);
    if (score > maxScore) {
      maxScore = score;
      bestNoteId = typeof note === 'object' && note.id != null ? String(note.id) : null;
    }
  }

  const rounded = Math.round(maxScore * 1000) / 1000;
  const label = rounded >= 0.85 ? 'identical' : rounded >= 0.45 ? 'partial' : 'new';
  return {
    maxScore: rounded,
    label,
    bestNoteId: rounded > 0 ? bestNoteId : null,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// 2. CODAL ANNOTATION PARSER
// ───────────────────────────────────────────────────────────────────────────

const OVERVIEW_SUBHEADING_RE = /overarch|general\s+(?:provision\s+)?overview|provision\s+overview|doctrin|foundation|procedural\s+mechanics|summary\s*&?\s*mechanics|background/i;
const PHRASES_SUBHEADING_RE = /phrase[\s\-]*by[\s\-]*phrase|per[\s\-]*phrase|clause[\s\-]*by[\s\-]*clause|element[\s\-]*by[\s\-]*element|sentence[\s\-]*by[\s\-]*sentence|textual\s+breakdown|line[\s\-]*by[\s\-]*line|phrase\s+(?:breakdown|annotat)|pharse/i;
const PERMUTATIONS_SUBHEADING_RE = /permut|hypothetical|illustrative\s+(?:problem|example|case)|bar\s+(?:question|problem|permut)|situational|q\s*&\s*a/i;

const RULE_HEADING_RE = /^(?:#{1,6}\s+)?(?:\*{1,3}|_{1,3})?\s*((?:Rule|Title|Chapter|Book|Part)\s+[A-Z0-9IVXLCDM]+(?:[\.\-][A-Za-z0-9]+)?(?:\s*[:—–\-]\s*.*)?)\s*(?:\*{1,3}|_{1,3})?$/i;

const ROMAN_ARTICLE_SRC =
  '(?:XX(?:V|IV|I{1,3})?|X(?:IX|VIII|VII|VI|V|IV|I{1,3})?|IX|VIII|VII|VI|V|IV|I{1,3})';

const BOUNDED_RANGE_MAX = 15;

const CONST_HEADER_START_RE = new RegExp(
  `^(?:Articles?|Arts?\\.?)\\s+(${ROMAN_ARTICLE_SRC})(?![A-Za-z0-9])\\s*,?\\s*(Sections?|Secs?\\.?|§§?)\\s*(\\d{1,4}(?:-[A-Za-z0-9]+)?)\\s*(.*)$`,
  'i'
);

const PROVISION_START_RE = /^(?:(Sections?|Secs?\.?|Articles?|Arts?\.?|Paragraphs?|Pars?\.?)\s+|(§§?)\s*)(\d+(?:-[A-Za-z0-9]+|[A-Za-z]+)?)(.*)$/i;

const FORMERLY_ALT_RE =
  /^\s*(\.?)\s*(?:\[\s*(?:formerly|old|prev\.?|previously)\s+(?:(Art\.?|Article|Sec\.?|Section)\s+)?(\d{1,4}(?:-[A-Za-z]{1,3}|[A-Za-z])?)(?:\s*\.)?(?:\s*[,;][^\]\n]{1,60})?\s*\]|\(\s*(?:formerly|old|prev\.?|previously)\s+(?:(Art\.?|Article|Sec\.?|Section)\s+)?(\d{1,4}(?:-[A-Za-z]{1,3}|[A-Za-z])?)(?:\s*\.)?(?:\s*[,;][^)\n]{1,60})?\s*\))(.*)$/i;

const RENUMBERED_ALT_RE =
  /^\s*(\.?)\s*(?:\[\s*((?:formerly|old|prev\.?|previously)\s+)?(?:(Art\.?|Article|Sec\.?|Section)\s+)?(\d{1,4}(?:-[A-Za-z]{1,3}|[A-Za-z])?)\s*\]|\(\s*((?:formerly|old|prev\.?|previously)\s+)?(?:(Art\.?|Article|Sec\.?|Section)\s+)?(\d{1,4}(?:-[A-Za-z]{1,3}|[A-Za-z])?)\s*\))(.*)$/i;

function _expandBoundedNumericRange(startStr, endStr) {
  if (!/^\d{1,4}$/.test(startStr) || !/^\d{1,4}$/.test(endStr)) return null;
  const start = parseInt(startStr, 10);
  const end = parseInt(endStr, 10);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (end <= start) return null;
  if (end - start + 1 > BOUNDED_RANGE_MAX) return null;
  const out = [];
  for (let n = start; n <= end; n++) out.push(String(n));
  return out;
}

function _extractRenumberedAltNums(primaryNum, rest, primaryKind = 'section') {
  if (!rest) return { altNums: null, formerlyLabel: null, rest };

  // 1. Explicit `(formerly Section 7)` / `(old Sec. 4)` / `[previously Art. 217]`
  const fm = rest.match(FORMERLY_ALT_RE);
  if (fm) {
    const innerKindTok = fm[2] || fm[4] || '';
    const altRaw = fm[3] || fm[5];
    const remainder = (fm[6] || '').trim();
    const altInt = parseInt(String(altRaw || ''), 10);
    if (Number.isFinite(altInt)) {
      let altKind = primaryKind || 'section';
      if (/^art/i.test(innerKindTok)) altKind = 'article';
      else if (/^sec/i.test(innerKindTok)) altKind = 'section';
      const formerlyLabel = `formerly ${_formatProvisionShortLabel(altKind, altRaw)}`;
      return { altNums: [altRaw], formerlyLabel, rest: remainder };
    }
  }

  // 2. Bracketed / parenthetical numeric renumbering (`ART. 224. [217]`, `Art. 219 (212)`)
  const m = rest.match(RENUMBERED_ALT_RE);
  if (!m) return { altNums: null, formerlyLabel: null, rest };

  const hadPeriod = Boolean(m[1]);
  const hasExplicitKw = Boolean(m[2] || m[3] || m[5] || m[6]);
  const altRaw = m[4] || m[7];
  const remainder = (m[8] || '').trim();
  const primaryInt = parseInt(String(primaryNum || ''), 10);
  const altInt = parseInt(String(altRaw || ''), 10);

  if (!Number.isFinite(altInt)) return { altNums: null, formerlyLabel: null, rest };

  if (!hasExplicitKw) {
    // Reject single-digit paragraph markers like (1) or [1]
    if (altInt < 10) return { altNums: null, formerlyLabel: null, rest };
    // Reject 4-digit years like Article 2205 (2007)
    if (altInt >= 1900 && altInt <= 2100 && (!Number.isFinite(primaryInt) || Math.abs(primaryInt - altInt) > 50)) {
      return { altNums: null, formerlyLabel: null, rest };
    }
    const isArticleScale =
      altInt >= 100 ||
      (Number.isFinite(primaryInt) && primaryInt >= 20 && Math.abs(primaryInt - altInt) <= 30) ||
      (hadPeriod && altInt >= 10);
    if (!isArticleScale) return { altNums: null, formerlyLabel: null, rest };
  }

  return { altNums: [altRaw], formerlyLabel: null, rest: remainder };
}

function _parseTrailingNumberListOrRange(firstNumToken, rest, allowList) {
  let num = firstNumToken;
  let expandedNums = null;
  let nextRest = rest;

  // Case 1: `1305-1306` absorbed into numToken
  const dashInNum = num.match(/^(\d{1,4})-(\d{1,4})$/);
  if (dashInNum) {
    const expanded = _expandBoundedNumericRange(dashInNum[1], dashInNum[2]);
    if (expanded) {
      return { num: expanded[0], expandedNums: expanded, rest: nextRest, rejectedLargeRange: false };
    }
    const sInt = parseInt(dashInNum[1], 10);
    const eInt = parseInt(dashInNum[2], 10);
    if (Number.isFinite(sInt) && Number.isFinite(eInt) && eInt > sInt && eInt - sInt + 1 > BOUNDED_RANGE_MAX) {
      return { num, expandedNums: null, rest: nextRest, rejectedLargeRange: true };
    }
    return { num, expandedNums: null, rest: nextRest, rejectedLargeRange: false };
  }

  // Case 2: `1305–1306` or `1305 to 1306` starting in rest
  if (/^\d{1,4}$/.test(num)) {
    const rangeRest = nextRest.match(/^\s*(?:–|-|\bto\b)\s*(\d{1,4})(?![A-Za-z0-9\-])(.*)$/i);
    if (rangeRest) {
      const expanded = _expandBoundedNumericRange(num, rangeRest[1]);
      if (expanded) {
        return { num: expanded[0], expandedNums: expanded, rest: (rangeRest[2] || '').trim(), rejectedLargeRange: false };
      }
      const sInt = parseInt(num, 10);
      const eInt = parseInt(rangeRest[1], 10);
      if (Number.isFinite(sInt) && Number.isFinite(eInt) && eInt > sInt && eInt - sInt + 1 > BOUNDED_RANGE_MAX) {
        return { num, expandedNums: null, rest: nextRest, rejectedLargeRange: true };
      }
    }
  }

  // Case 3: Plural list e.g. `Secs. 18 & 20`, `Secs. 18, 19 and 20`
  if (allowList) {
    const items = [num];
    let curRest = nextRest;
    const itemRe = /^\s*(?:,\s*(?:and|&)\s*|(?:and|&)\s+|,\s*)(\d{1,4}(?:-[A-Za-z]{1,3}|[A-Za-z])?)(?![A-Za-z0-9])/i;
    while (items.length < BOUNDED_RANGE_MAX) {
      const lm = curRest.match(itemRe);
      if (!lm) break;
      items.push(lm[1]);
      curRest = curRest.slice(lm[0].length);
    }
    if (items.length > 1) {
      expandedNums = items;
      nextRest = curRest.trim();
    }
  }

  return { num, expandedNums, rest: nextRest, rejectedLargeRange: false };
}

function _parseConstitutionalDeclaredPars(rest) {
  if (!rest) return { declaredPars: null, rest };
  const parUnit = '(?:\\(\\s*(?:\\d{1,2}[A-Za-z]?|[A-Za-z])\\s*\\)|(?:\\d{1,2}[A-Za-z]?|[A-Za-z])(?![A-Za-z0-9]))';
  const parSep = '(?:,\\s*(?:and|&)\\s*|[ \\t]+(?:and|&)[ \\t]+|,\\s*)';
  // Keyword form: `, pars. 3 & 4`, `, par. 2`, `, paragraphs 1, 2 and 3`
  const kwRe = new RegExp(
    `^\\s*(?:,\\s*|[ \\t]+)?(?:pars?\\.?|para\\.?|paragraphs?)[ \\t]*(${parUnit}(?:${parSep}${parUnit})*)(.*)$`,
    'i'
  );
  const km = rest.match(kwRe);
  if (km) {
    const rawParts = km[1].split(/\s*(?:,\s*(?:and|&)\s*|\s+(?:and|&)\s+|,\s*|\s*&\s*)\s*/i);
    const keys = [];
    for (const part of rawParts) {
      const tm = part.trim().match(/^\(?\s*(\d{1,2}[A-Za-z]?|[A-Za-z])\s*\)?$/);
      if (tm) {
        const k = tm[1].toLowerCase();
        if (!keys.includes(k)) keys.push(k);
      }
    }
    if (keys.length > 0) {
      return { declaredPars: keys, rest: (km[2] || '').trim() };
    }
  }

  // Bracketed form: `(1) and (3)`, `(1)(2)`
  const brUnit = '\\(\\s*(?:\\d{1,2}[A-Za-z]?|[A-Za-z])\\s*\\)';
  const brRe = new RegExp(
    `^\\s*(${brUnit}(?:(?:\\s*${parSep}|\\s*)${brUnit})*)(.*)$`,
    'i'
  );
  const bm = rest.match(brRe);
  if (bm) {
    const keys = [];
    const tokRe = /\(\s*(\d{1,2}[A-Za-z]?|[A-Za-z])\s*\)/g;
    let tm;
    while ((tm = tokRe.exec(bm[1])) !== null) {
      const k = tm[1].toLowerCase();
      if (!keys.includes(k)) keys.push(k);
    }
    if (keys.length > 0) {
      return { declaredPars: keys, rest: (bm[2] || '').trim() };
    }
  }

  return { declaredPars: null, rest };
}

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

const PROVISION_PAR_SUFFIX_RE = /^\s*(?:\(\s*(?:\d{1,2}[A-Za-z]?|[A-Za-z])\s*\)|\[\s*(?:\d{1,2}[A-Za-z]?|[A-Za-z])\s*\]|,?\s*(?:pars?\.?|para\.?|paragraphs?)\s*(?:\(\s*(?:\d{1,2}[A-Za-z]?|[A-Za-z])\s*\)|\[\s*(?:\d{1,2}[A-Za-z]?|[A-Za-z])\s*\]|(?:\d{1,2}[A-Za-z]?|[A-Za-z])(?![A-Za-z0-9])))/i;

const STANDALONE_PAR_SUBHEADING_RE = /^(?:\d+[\.\)]\s+)?(?:Paragraph|Para\.?|Par\.?)\s*(?:\(\s*(\d{1,2}[A-Za-z]?|[A-Za-z])\s*\)|\[\s*(\d{1,2}[A-Za-z]?|[A-Za-z])\s*\]|(\d{1,2}[A-Za-z]?|[A-Za-z])(?![A-Za-z0-9]))(.*)$/i;

const MD_TABLE_DIVIDER_RE = /^\|?(?=[\s:|-]*-)[\s:|-]+\|[\s:|-]*$/;

function _formatProvisionShortLabel(kind, num) {
  if (kind === 'article') return `Art. ${num}`;
  if (kind === 'section') return `Sec. ${num}`;
  if (kind === 'rule') return `Rule ${num}`;
  if (kind === 'paragraph') return `Par. ${num}`;
  return `${kind} ${num}`;
}

function _formatParagraphLabel(parentProvision, paragraphKey) {
  if (parentProvision && parentProvision.num) {
    if (parentProvision.parentArticleRoman) {
      return `Art. ${parentProvision.parentArticleRoman}, ${_formatProvisionShortLabel(parentProvision.kind, parentProvision.num)}(${paragraphKey})`;
    }
    return `${_formatProvisionShortLabel(parentProvision.kind, parentProvision.num)}(${paragraphKey})`;
  }
  return `Par. (${paragraphKey})`;
}

function _extractCleanSectionTitle(rest) {
  let titlePart = String(rest || '').replace(/^[\.\:\s—–\-]+/, '').trim();
  const dashBodyMatch = titlePart.match(/^(.+?)\s*(?:—|–|--)\s+\S/);
  if (dashBodyMatch && dashBodyMatch[1].length <= 160) {
    titlePart = dashBodyMatch[1].trim();
  }
  return titlePart.replace(/[\.\s—–\-]+$/, '').trim();
}

function _detectProvisionHeader(line, prevLineWasBreak, currentSec = null) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  // NEVER split on blockquotes, tables, horizontal rules, or list items
  if (/^>/.test(trimmed)) return null;
  if (/^\|/.test(trimmed)) return null;
  if (/^[-*_]{3,}\s*$/.test(trimmed)) return null;
  if (/^(?:[•\-\*]\s+|\d+[\.\)]\s+)/.test(trimmed)) return null;

  let isHeading = false;
  let headingLevel = 0;
  let isBold = false;
  let inner = trimmed;

  const hMatch = trimmed.match(/^(#{1,5})\s+(.*)$/);
  if (hMatch) {
    isHeading = true;
    headingLevel = hMatch[1].length;
    inner = _stripInlineMd(hMatch[2]);
  } else if (_isStandaloneBoldLine(trimmed)) {
    isBold = true;
    inner = _stripInlineMd(trimmed);
  }

  // A quoted phrase header like `#### "Section 8..."` is NOT a section header
  if (/^["“]/.test(inner)) return null;

  // Strip parenthetical/inline amendment and cross-reference clauses before detecting explicit statute
  // so titles like `ART. 224. [217] Jurisdiction (As amended by R.A. 6715)` or `(Implemented by DO 174-17)`
  // inherit their enclosing activeStatute instead of getting misclassified as foreign laws.
  const statuteProbeText = inner.replace(
    /(?:as\s+)?(?:amended|modified|repealed|superseded|implemented|renumbered|inserted|added|revised)\s+by\b[^;)\]]*|(?:see\s+also|cf\.?|compare\s+with)\b[^;)\]]*/gi,
    ' '
  );
  const explicitStatute = detectStatuteTag(statuteProbeText);

  // 1. Compound Constitutional headers: `Art. II, Sec. 9`, `Art. II, Secs. 18 & 20`, `Art. XIII, Sec. 3, pars. 3 & 4`
  const cm = inner.match(CONST_HEADER_START_RE);
  if (cm) {
    const roman = String(cm[1]).toUpperCase();
    const secPrefix = cm[2];
    const isPluralSec = /^(?:sections|secs\.?|§§)$/i.test(secPrefix.trim());
    const parsedNums = _parseTrailingNumberListOrRange(cm[3], (cm[4] || '').trim(), isPluralSec);
    if (parsedNums.rejectedLargeRange) return null;

    let rest = parsedNums.rest;
    let constAltNums = null;
    let constFormerlyLabel = null;
    if (!parsedNums.expandedNums) {
      const altRes = _extractRenumberedAltNums(parsedNums.num, rest, 'section');
      constAltNums = altRes.altNums;
      constFormerlyLabel = altRes.formerlyLabel;
      rest = altRes.rest;
    }
    let declaredPars = null;
    if (!parsedNums.expandedNums) {
      const parParsed = _parseConstitutionalDeclaredPars(rest);
      declaredPars = parParsed.declaredPars;
      rest = parParsed.rest;
    }

    if (!isHeading && !isBold && rest.length > 0) {
      const startsWithSep = /^[\.\:\—\–\-]/.test(rest);
      const afterSep = rest.replace(/^[\.\:\—\–\-\s]+/, '');
      if (!startsWithSep) {
        if (PLAIN_PROSE_VERBS_RE.test(afterSep)) return null;
        if (!prevLineWasBreak || rest.length > 120) return null;
      } else {
        if (!prevLineWasBreak && afterSep.length > 140) return null;
      }
    }

    const num = parsedNums.num;
    const rawLabel = `Art. ${roman}, Sec. ${num}`;
    const sectionTitle = _extractCleanSectionTitle(rest);
    const sectionHeading = sectionTitle ? `${rawLabel}. ${sectionTitle}` : `${rawLabel}.`;
    const sectionNumber = {
      kind: 'section',
      num,
      rawLabel,
      parentArticleRoman: roman,
    };
    if (constAltNums && constAltNums.length) {
      sectionNumber.altNums = constAltNums;
    }
    if (constFormerlyLabel) {
      sectionNumber.formerlyLabel = constFormerlyLabel;
    }

    return {
      sectionHeading,
      sectionNumber,
      sectionTitle,
      expandedNums: parsedNums.expandedNums,
      declaredPars,
      explicitStatute: { id: 'constitution', label: '1987 Constitution' },
      headingLevel,
    };
  }

  // 2. Standard Arabic provision headers (including renumbered `[217]` and bounded ranges `1305-1306`)
  const pm = inner.match(PROVISION_START_RE);
  if (!pm) return null;

  const rawPrefix = pm[1] || pm[2] || '';
  const isPluralPrefix = /^(?:sections|secs\.?|articles|arts\.?|paragraphs|pars\.?|§§)$/i.test(rawPrefix.trim());
  const rawNumToken = pm[3];
  let rest = (pm[4] || '').trim();

  // Check bounded ranges / plural lists
  const parsedNums = _parseTrailingNumberListOrRange(rawNumToken, rest, isPluralPrefix);
  if (parsedNums.rejectedLargeRange) return null;

  const num = parsedNums.num;
  const expandedNums = parsedNums.expandedNums;
  rest = parsedNums.rest;

  // Check renumbered altNums (e.g. `ART. 224. [217]`, `Section 6 (formerly Section 7).`, `Art. 219 (212)`)
  // BEFORE PROVISION_PAR_SUFFIX_RE so `[217]` / `(formerly Section 7)` is never confused with a paragraph marker.
  const preliminaryKind = /^art/i.test(rawPrefix) ? 'article' : /^par/i.test(rawPrefix) ? 'paragraph' : 'section';
  let altNums = null;
  let formerlyLabel = null;
  if (!expandedNums && preliminaryKind !== 'paragraph') {
    const altRes = _extractRenumberedAltNums(num, rest, preliminaryKind);
    altNums = altRes.altNums;
    formerlyLabel = altRes.formerlyLabel;
    rest = altRes.rest;
  }

  // Do not treat paragraph-targeted headings (e.g. `Article 2205(1)`, `Art. 2205[2]`, `Art. 2205, par. 1`)
  // as full section headers; they belong to `_detectParagraphSubheading`.
  if (PROVISION_PAR_SUFFIX_RE.test(rest)) return null;

  // Inside an enclosing Article/Section, `Par. 2` / `Paragraph 2` is a paragraph subheading, not a new section.
  if (/^par/i.test(rawPrefix) && currentSec?.sectionNumber && currentSec.sectionNumber.kind !== 'paragraph') {
    return null;
  }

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

  const singularPrefix = isPluralPrefix
    ? _formatProvisionShortLabel(kind, num).split(' ')[0]
    : rawPrefix;
  const rawLabel = `${singularPrefix} ${num}`.replace(/\s+/g, ' ').trim();
  const sectionTitle = _extractCleanSectionTitle(rest);
  const sectionHeading = sectionTitle ? `${rawLabel}. ${sectionTitle}` : `${rawLabel}.`;
  const sectionNumber = { kind, num, rawLabel };
  if (altNums && altNums.length) {
    sectionNumber.altNums = altNums;
  }
  if (formerlyLabel) {
    sectionNumber.formerlyLabel = formerlyLabel;
  }

  return {
    sectionHeading,
    sectionNumber,
    sectionTitle,
    expandedNums,
    declaredPars: null,
    explicitStatute,
    headingLevel,
  };
}

function _detectParagraphSubheading(line, currentSec = null, currentMode = 'preamble') {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  if (/^>/.test(trimmed) || /^\|/.test(trimmed) || /^[-*_]{3,}\s*$/.test(trimmed)) return null;
  // Unordered bullets are commentary or phrase bullets, never paragraph subheadings
  if (/^[•\-\*]\s+/.test(trimmed)) return null;

  let isHeading = false;
  let isBold = false;
  let inner = trimmed;

  const hMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
  if (hMatch) {
    isHeading = true;
    inner = _stripInlineMd(hMatch[2]);
  } else if (_isStandaloneBoldLine(trimmed)) {
    isBold = true;
    inner = _stripInlineMd(trimmed);
  } else {
    inner = _stripInlineMd(trimmed);
  }

  // Inside permutations, only explicit markdown headings can break out as paragraph subheadings
  if (currentMode === 'permutations' && !isHeading) return null;

  // Reject Q&A lines, questions, and quoted/backtick phrase headers (e.g. `###### 1. \`Sec. 3(a): "..."\``)
  if (/^(?:\d+[\.\)]\s+)?(?:Q|A|Question|Answer)\s*:/i.test(inner)) return null;
  if (/\?\s*$/.test(inner)) return null;
  if (/[`"“”]/.test(trimmed)) return null;
  if (!isHeading && !isBold && inner.length > 160) return null;

  // 1. Check explicit provision + paragraph citation (e.g. `1. Loss... (Article 2205[1])`, `Article 2205(1)`, `Art. 2205(2)`)
  const cites = parseCitationsInText(inner).filter(c => c && c.par);
  if (cites.length === 1) {
    const c = cites[0];
    if (!isHeading && !isBold) {
      const afterCite = inner.slice(c.end).replace(/^[\)\]\s:.,—–\-]+/, '').trim();
      const beforeCite = inner.slice(0, c.start).trim();
      const inTrailingParens = /\($/.test(beforeCite) && /^\s*\)[\s.:—–\-]*$/.test(inner.slice(c.end));
      const atStart = /^(?:\d+[\.\)]\s*)?$/.test(beforeCite);
      if (!inTrailingParens && !atStart) return null;
      if (afterCite && PLAIN_PROSE_VERBS_RE.test(afterCite)) return null;
    }
    const parentProvision = { kind: c.kind, num: c.num };
    if (c.parentArticleRoman) parentProvision.parentArticleRoman = c.parentArticleRoman;
    const paragraphKey = String(c.par).toLowerCase();
    return {
      rawHeading: trimmed.replace(/^#{1,6}\s+/, '').trim(),
      parentProvision,
      paragraphKey,
      label: _formatParagraphLabel(parentProvision, paragraphKey),
    };
  }

  // 2. Check standalone paragraph heading (e.g. `Paragraph (1)`, `Par. 2`, `#### Paragraph (1) — Loss...`)
  const spm = inner.match(STANDALONE_PAR_SUBHEADING_RE);
  if (spm) {
    const paragraphKey = String(spm[1] || spm[2] || spm[3]).toLowerCase();
    const rest = (spm[4] || '').trim();
    if (!isHeading && !isBold && rest) {
      const startsSep = /^[:—–\-.]/.test(rest);
      const afterSep = rest.replace(/^[:—–\-.\s]+/, '');
      if (!startsSep && PLAIN_PROSE_VERBS_RE.test(afterSep)) return null;
      if (!startsSep && rest.length > 100) return null;
    }
    const parentSecNum = currentSec?.sectionNumber;
    const parentProvision =
      parentSecNum && parentSecNum.kind !== 'paragraph' && parentSecNum.num
        ? (parentSecNum.parentArticleRoman
            ? { kind: parentSecNum.kind, num: parentSecNum.num, parentArticleRoman: parentSecNum.parentArticleRoman }
            : { kind: parentSecNum.kind, num: parentSecNum.num })
        : null;
    if (parentProvision || isHeading || isBold) {
      return {
        rawHeading: trimmed.replace(/^#{1,6}\s+/, '').trim(),
        parentProvision,
        paragraphKey,
        label: _formatParagraphLabel(parentProvision, paragraphKey),
      };
    }
  }

  return null;
}

function _escapeRegexChars(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function _extractParagraphClauseFromText(text, paragraphKey) {
  if (!text || !paragraphKey) return '';
  const src = String(text);
  const escKey = _escapeRegexChars(paragraphKey);
  const patterns = [
    new RegExp(`(?:^|[\\n:;])\\s*(\\(\\s*${escKey}\\s*\\)\\s+[^\\n]*)`, 'i'),
    new RegExp(`(?:^|[\\s:;])(\\(\\s*${escKey}\\s*\\)\\s+[^\\n]*)`, 'i'),
    new RegExp(`(?:^|\\n)\\s*((?:${escKey}[\\.\\)]|\\[${escKey}\\])\\s+[^\\n]*)`, 'i'),
  ];

  let startIdx = -1;
  for (const re of patterns) {
    const m = re.exec(src);
    if (m && m[1]) {
      startIdx = m.index + m[0].indexOf(m[1]);
      break;
    }
  }
  if (startIdx < 0) return '';

  const tail = src.slice(startIdx, Math.min(src.length, startIdx + 800));
  // Stop right before the next numbered/lettered paragraph marker or next provision header
  const nextMarkerRe = /\n\s*(?:\(\s*(?:\d{1,2}[A-Za-z]?|[A-Za-z])\s*\)|(?:\d{1,2}|[A-Za-z])[\.\)]\s+|(?:Art\.?|Article|Sec\.?|Section|Rule)\s+\d+)|\n\s*\n/i;
  const nm = nextMarkerRe.exec(tail.slice(3));
  const rawClause = nm ? tail.slice(0, nm.index + 3) : tail;
  return rawClause.replace(/\s+/g, ' ').trim();
}

function _isPipeTableStart(lines, idx) {
  if (!Array.isArray(lines) || idx < 0 || idx + 1 >= lines.length) return false;
  const cur = String(lines[idx] || '').trim();
  const next = String(lines[idx + 1] || '').trim();
  return cur.includes('|') && MD_TABLE_DIVIDER_RE.test(next);
}

function _nextNonBlankIndex(lines, startIdx) {
  for (let k = startIdx; k < lines.length; k++) {
    if (String(lines[k] || '').trim()) return k;
  }
  return -1;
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
  /\bhere\s+is\s+(?:a\s+|the\s+)?(?:ready[\s\-]*to[\s\-]*copy\s+)?prompt\b/i,
  /\bready[\s\-]*to[\s\-]*copy\s+prompt\b/i,
  /\bif\s+you(?:'d|\s+would)\s+like\s+(?:me\s+)?to\s+continue\b/i,
  /\bwould\s+you\s+like\s+(?:me\s+)?to\s+(?:continue|proceed|cover|annotate)\b/i,
  /\bnext\s+batch\s+of\s+(?:sections?|articles?|provisions?|rules?)\b/i,
  /\blet\s+me\s+know\s+if\s+you(?:'d|\s+would)?\s+(?:like|want)\s+(?:me\s+)?to\s+(?:continue|proceed|cover)\b/i,
  /\bwhenever\s+you(?:'re|\s+are)\s+ready\s+(?:for|to\s+continue)\b/i,
  /\b(?:shall|should)\s+i\s+(?:continue|proceed)\s+(?:with|to)\b/i,
];

const CONTINUATION_HEADING_RE =
  /^(?:#{1,6}\s+)?(?:\*{1,3}|_{1,3})?\s*(?:next\s+(?:step|batch|part|prompt)|continuation(?:\s+prompt)?|ready\s+to\s+continue)\b/i;

const AI_INTRO_OPENER_RE =
  /^(?:sure|certainly|of\s+course|absolutely|great|happy\s+to|here\s+(?:is|are|'s)|below\s+(?:is|are)|let'?s|i\s+(?:have|'ve|will|can)|thank\s+you|okay|alright|got\s+it|understood|welcome|this\s+(?:reviewer|breakdown|guide|annotation)\s+(?:covers|provides|breaks\s+down))\b/i;

const PHRASE_LABEL_PREFIX_RE = /^(?:(?:Section|Sec\.?|Article|Art\.?|Paragraph|Par\.?|Subsec(?:tion)?\.?|Clause|Item|Rule|Sub-?par\.?)\s+[0-9A-Za-z.\-()]+(?:\s*,?\s*(?:par\.?|paragraph|subsec\.?|clause)\s*[0-9A-Za-z.\-()]+)?|\([a-z0-9]{1,3}\)|[a-z][\.\)])\s*[:—–\-]\s*/i;

function _stripLeadingConversationalIntro(lines) {
  if (!Array.isArray(lines) || !lines.length) return lines;

  // Verify that a real Rule or Provision header exists somewhere in `lines`.
  // Never strip no-header folder notes or phrase-only pastes.
  let firstAnchorIdx = -1;
  let hasRealRuleOrProv = false;
  let prevWasBreak = true;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || /^[-*_]{3,}\s*$/.test(trimmed)) {
      prevWasBreak = true;
      continue;
    }
    const isProv = Boolean(_detectProvisionHeader(lines[i], prevWasBreak));
    const isRule = !/^>/.test(trimmed) && RULE_HEADING_RE.test(trimmed);
    const isTopHeading = !/^>/.test(trimmed) && TOP_LEVEL_HEADING_RE.test(trimmed) && !_detectParagraphSubheading(lines[i], null, 'preamble');

    if (isProv || isRule) {
      hasRealRuleOrProv = true;
      if (firstAnchorIdx === -1) firstAnchorIdx = i;
      break;
    }
    if (isTopHeading && firstAnchorIdx === -1) {
      firstAnchorIdx = i;
    }
    prevWasBreak = false;
  }

  if (!hasRealRuleOrProv || firstAnchorIdx <= 0) {
    return lines;
  }

  // Inspect lines before firstAnchorIdx: strip if conversational AI intro (and not real structured codal content)
  const leading = lines.slice(0, firstAnchorIdx).filter(l => {
    const t = l.trim();
    return t.length > 0 && !/^[-*_]{3,}\s*$/.test(t);
  });
  if (!leading.length) return lines.slice(firstAnchorIdx);

  const hasStructuredContent = leading.some(l => {
    const t = l.trim();
    return (
      /^>/.test(t) ||
      /^\|/.test(t) ||
      Boolean(_detectParagraphSubheading(l, null, 'preamble')) ||
      Boolean(_detectPhraseHeader(l, 'preamble'))
    );
  });
  if (hasStructuredContent) return lines;

  const firstClean = _stripInlineMd(leading[0].trim());
  const looksConversational =
    AI_INTRO_OPENER_RE.test(firstClean) ||
    leading.length <= 4;

  return looksConversational ? lines.slice(firstAnchorIdx) : lines;
}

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
        if (!prevTrim || /^[-*_]{3,}\s*$/.test(prevTrim) || CONTINUATION_HEADING_RE.test(prevTrim)) {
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
  let hasCitationLabel = false;
  if (labelMatch) {
    const afterLabel = work.slice(labelMatch[0].length).trim();
    if (/^["“]/.test(afterLabel) || (isHeadingLine && currentMode === 'phrases' && afterLabel.length > 0)) {
      work = afterLabel;
      hasCitationLabel = true;
    }
  }

  let targetText = '';
  let trailingInlineComment = afterBacktickComment;
  let isQuoted = false;

  if (/^["“]/.test(work)) {
    isQuoted = true;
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
  return { rawHeading, targetText, trailingInlineComment, isBullet, isQuoted, hasCitationLabel };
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
  const strippedStatuteTitle = title
    ? title.replace(/\s*\((?:Civil\s+Code|NCC|CC|Labor\s+Code|LC|PD\s*442|Insurance\s+Code|RA\s*10607|1987\s+Constitution|Constitution|Const\.|Rules\s+of\s+Court|ROC|RPC|Revised\s+Penal\s+Code|Family\s+Code|RCC)\)\s*$/i, '').trim()
    : '';
  const titleVariants = [title, strippedStatuteTitle].filter((t, idx, arr) => t && arr.indexOf(t) === idx);
  if (sn && sn.num) {
    if (sn.kind === 'section') {
      if (Array.isArray(sn.altNums) && sn.altNums.length > 0) {
        for (const alt of sn.altNums) {
          for (const tv of titleVariants) {
            addCand(`Sec. ${sn.num} [${alt}]. ${tv}`);
            addCand(`Section ${sn.num} [${alt}]. ${tv}`);
          }
        }
      }
      for (const tv of titleVariants) {
        addCand(`Sec. ${sn.num}. ${tv}`);
        addCand(`Section ${sn.num}. ${tv}`);
      }
      if (sn.parentArticleRoman) {
        addCand(`Sec. ${sn.num}.`);
        addCand(`Section ${sn.num}.`);
      }
    } else if (sn.kind === 'article') {
      if (Array.isArray(sn.altNums) && sn.altNums.length > 0) {
        for (const alt of sn.altNums) {
          for (const tv of titleVariants) {
            addCand(`Art. ${sn.num}. [${alt}] ${tv}`);
            addCand(`Article ${sn.num}. [${alt}] ${tv}`);
          }
          addCand(`Art. ${sn.num}. [${alt}]`);
        }
      }
      for (const tv of titleVariants) {
        addCand(`Art. ${sn.num}. ${tv}`);
        addCand(`Article ${sn.num}. ${tv}`);
      }
    } else if (sn.kind === 'paragraph') {
      for (const tv of titleVariants) {
        addCand(`Par. ${sn.num}. ${tv}`);
        addCand(`Paragraph ${sn.num}. ${tv}`);
      }
    } else if (sn.kind === 'rule') {
      for (const tv of titleVariants) {
        addCand(`Rule ${sn.num}. ${tv}`);
        addCand(`Rule ${sn.num} ${tv}`);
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
    } else if (sn.kind === 'rule') {
      addCand(`Rule ${sn.num}.`);
      addCand(`Rule ${sn.num}`);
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

function _phrasesBlockContainsQuoted(bodyLines, startIdx) {
  for (let k = startIdx; k < bodyLines.length; k++) {
    const t = String(bodyLines[k] || '').trim();
    if (!t) continue;
    const sub = _detectSubheadingCandidate(t);
    if (sub) {
      const sk = _classifySubheading(sub.text);
      if (sk === 'overview' || sk === 'permutations') break;
    }
    const ph = _detectPhraseHeader(bodyLines[k], 'phrases');
    if (ph && ph.isQuoted) return true;
  }
  return false;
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
  const noOutroLines = _stripTrailingContinuationPrompt(rawLines);
  const lines = _stripLeadingConversationalIntro(noOutroLines);
  if (!lines.some(l => l.trim().length > 0)) {
    return { ruleHeading: null, sections: [] };
  }

  let ruleHeading = null;
  let activeStatute = null;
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
    const prov = _detectProvisionHeader(line, prevLineWasBreak, currentSec);
    if (prov) {
      const secStatute = prov.explicitStatute || activeStatute || null;
      currentSec = {
        ...prov,
        statute: secStatute,
        bodyLines: [],
      };
      rawSections.push(currentSec);
      prevLineWasBreak = false;
      continue;
    }

    // Check top-level Rule/Title/Chapter/Reviewer heading before first section
    // (never swallow a top-level paragraph-targeted subheading such as `### 1. Loss... (Article 2205[1])`)
    if (!currentSec && !ruleHeading && !/^>/.test(trimmed) && !_detectParagraphSubheading(line, null, 'preamble')) {
      const rm = trimmed.match(RULE_HEADING_RE);
      if (rm && rm[1]) {
        ruleHeading = _stripInlineMd(rm[1]).trim();
        const st = detectStatuteTag(ruleHeading);
        if (st) activeStatute = st;
        prevLineWasBreak = true;
        continue;
      }
      const tm = trimmed.match(TOP_LEVEL_HEADING_RE);
      if (tm && tm[2]) {
        ruleHeading = _stripInlineMd(tm[2]).trim();
        const st = detectStatuteTag(ruleHeading);
        if (st) activeStatute = st;
        prevLineWasBreak = true;
        continue;
      }
    }

    // Mid-document Rule/Statute group heading (e.g. `## Labor Code`, `## Civil Code`, `### Rule 110 — ...`, `## DO 174-17`)
    // Only intercept if it's a higher-level or Rule heading with a statute tag AND not an Overview/Phrases/Permutations/Paragraph/Phrase heading
    if (currentSec && !/^>/.test(trimmed)) {
      const topM = trimmed.match(TOP_LEVEL_HEADING_RE);
      const ruleM = trimmed.match(RULE_HEADING_RE);
      if (topM || ruleM) {
        const headingText = _stripInlineMd(ruleM ? ruleM[1] : topM[2]).trim();
        const headingLvl = topM ? topM[1].length : 2;
        const isClassified = Boolean(_classifySubheading(headingText.replace(/:$/, '').trim()));
        const isPar = Boolean(_detectParagraphSubheading(line, currentSec, 'overview'));
        const isQuotedHeading = /^["“]/.test(headingText);
        if (!isClassified && !isPar && !isQuotedHeading) {
          const detectedStatute = detectStatuteTag(headingText);
          if (detectedStatute) {
            const nextIdx = _nextNonBlankIndex(lines, i + 1);
            const nextIsProv =
              nextIdx >= 0 &&
              Boolean(_detectProvisionHeader(lines[nextIdx], true, null));
            const isHigherLevel =
              Boolean(ruleM) ||
              (currentSec.headingLevel > 0 && headingLvl < currentSec.headingLevel) ||
              nextIsProv;
            if (isHigherLevel) {
              activeStatute = detectedStatute;
              prevLineWasBreak = true;
              continue;
            }
          }
        }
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
        statute: activeStatute || null,
        expandedNums: null,
        declaredPars: null,
        headingLevel: 0,
        bodyLines: [],
      };
      rawSections.push(currentSec);
    }

    currentSec.bodyLines.push(line);
    prevLineWasBreak = false;
  }

  const parsedSections = [];

  for (let rawIdx = 0; rawIdx < rawSections.length; rawIdx++) {
    const raw = rawSections[rawIdx];
    const sec = {
      id: `sec-${parsedSections.length}`,
      sectionHeading: raw.sectionHeading,
      sectionNumber: raw.sectionNumber,
      sectionTitle: raw.sectionTitle,
      statute: raw.statute ? { id: raw.statute.id, label: raw.statute.label } : null,
      headerAnchorCandidates: [],
      codalQuote: '',
      overviewHeading: '',
      overviewMarkdown: '',
      permutationsHeading: '',
      permutationsMarkdown: '',
      phrases: [],
      paragraphs: [],
      omitEmptyHeader: false,
    };

    const quoteLines = [];
    const overviewLines = [];
    const permutationsLines = [];
    let currentPhrase = null;
    let currentParagraph = null;
    let mode = 'preamble'; // 'preamble' | 'overview' | 'phrases' | 'permutations' | 'paragraph'
    let quotePhaseOpen = true;
    let italicQuoteOpen = false;
    let activeContainerPhrase = false;
    let phrasesBlockHasQuoted = false;

    const appendToOverview = (ln) => {
      if (overviewLines.length > 0 && overviewLines[overviewLines.length - 1].trim() !== '' && ln.trim() !== '') {
        // Ensure clean block separation when routing post-phrase blocks back to overview
        if (mode !== 'overview') {
          overviewLines.push('');
        }
      }
      overviewLines.push(ln);
    };

    const flushPhrase = () => {
      if (currentPhrase) {
        currentPhrase.commentaryMarkdown = _cleanSectionMarkdown(currentPhrase._lines);
        delete currentPhrase._lines;
        delete currentPhrase._isBulletSubphrase;
        delete currentPhrase._underContainerHeading;
        // Skip empty container headings (e.g. `Sec. 3(e): "..."` whose commentary lives in bullet sub-phrases)
        if (currentPhrase.commentaryMarkdown) {
          sec.phrases.push(currentPhrase);
        }
        currentPhrase = null;
      }
    };

    const flushParagraph = () => {
      if (currentParagraph) {
        currentParagraph.commentaryMarkdown = _cleanSectionMarkdown(currentParagraph._lines);
        delete currentParagraph._lines;
        sec.paragraphs.push(currentParagraph);
        currentParagraph = null;
      }
    };

    for (let i = 0; i < raw.bodyLines.length; i++) {
      const line = raw.bodyLines[i];
      const trimmed = line.trim();

      // Leading `>` blockquote or standalone italicized codal quote (`*"When a person..."*`) capture as codalQuote
      if (quotePhaseOpen && mode === 'preamble') {
        if (!trimmed) {
          if (italicQuoteOpen) {
            let j = i + 1;
            while (j < raw.bodyLines.length && !raw.bodyLines[j].trim()) j++;
            const nextT = j < raw.bodyLines.length ? raw.bodyLines[j].trim() : '';
            if (
              nextT &&
              !/^#{1,6}\s+/.test(nextT) &&
              !/^[•\-\*]\s+/.test(nextT) &&
              !/^\|/.test(nextT) &&
              !(_detectSubheadingCandidate(nextT) && _classifySubheading(_detectSubheadingCandidate(nextT).text))
            ) {
              quoteLines.push('');
              continue;
            }
            italicQuoteOpen = false;
            quotePhaseOpen = false;
          } else if (quoteLines.length > 0) {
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
        if (italicQuoteOpen) {
          const isBreakLine =
            /^#{1,6}\s+/.test(trimmed) ||
            /^[•\-\*]\s+/.test(trimmed) ||
            /^\|/.test(trimmed) ||
            Boolean(_detectSubheadingCandidate(trimmed) && _classifySubheading(_detectSubheadingCandidate(trimmed).text));
          if (!isBreakLine) {
            quoteLines.push(trimmed);
            if (/(?:["”]\*{1,2}|\*{1,2}["”]|["”]_{1,2}|_{1,2}["”])$/.test(trimmed)) {
              italicQuoteOpen = false;
              quotePhaseOpen = false;
            }
            continue;
          }
          italicQuoteOpen = false;
          quotePhaseOpen = false;
        } else if (
          quoteLines.length === 0 &&
          /^(?:\*(?=["“])|\*\*["“]|_(?=["“])|__["“]|["“]\*{1,2}(?!\s)|["“]_{1,2}(?!\s))/.test(trimmed)
        ) {
          quoteLines.push(trimmed);
          if (/(?:["”]\*{1,2}|\*{1,2}["”]|["”]_{1,2}|_{1,2}["”])$/.test(trimmed)) {
            quotePhaseOpen = false;
          } else {
            italicQuoteOpen = true;
          }
          continue;
        }
        quotePhaseOpen = false;
      }

      // Check implicit phrase header FIRST (before generic subheading classification)
      const phraseHit = _detectPhraseHeader(line, mode);
      if (phraseHit) {
        if (phraseHit.isQuoted) {
          phrasesBlockHasQuoted = true;
        }
        // In phrases mode: if this Phrases block already has quoted `"..."` phrases, fold
        // unquoted non-citation commentary subheadings (e.g. `###### 3. MTC / MCTC Unavailability Rule (...)`)
        // into parent section overviewMarkdown instead of emitting bogus Not Found phrases.
        if (
          mode === 'phrases' &&
          phrasesBlockHasQuoted &&
          !phraseHit.isQuoted &&
          !phraseHit.hasCitationLabel
        ) {
          flushPhrase();
          activeContainerPhrase = false;
          appendToOverview(line);
          mode = 'overview';
          continue;
        }

        if (phraseHit.isBullet && currentPhrase) {
          const parentHasOwnCommentary = currentPhrase._lines.some(l => l.trim().length > 0);
          if (!currentPhrase._isBulletSubphrase && parentHasOwnCommentary) {
            // Parent heading already has its own non-quoted commentary (e.g. Sec. 3(c)):
            // keep this quoted bullet inside the parent note instead of creating an overlapping annotation.
            currentPhrase._lines.push(line);
            continue;
          }
        }
        const enteringUnderContainer = Boolean(
          phraseHit.isBullet &&
          (activeContainerPhrase || (currentPhrase && !currentPhrase._isBulletSubphrase && !currentPhrase._lines.some(l => l.trim().length > 0)))
        );
        if (!phraseHit.isBullet) {
          activeContainerPhrase = false;
        } else if (enteringUnderContainer) {
          activeContainerPhrase = true;
        }
        flushParagraph();
        flushPhrase();
        mode = 'phrases';
        currentPhrase = {
          index: sec.phrases.length + 1,
          rawHeading: phraseHit.rawHeading,
          targetText: phraseHit.targetText,
          commentaryMarkdown: '',
          _lines: phraseHit.trailingInlineComment ? [phraseHit.trailingInlineComment] : [],
          _isBulletSubphrase: Boolean(phraseHit.isBullet),
          _underContainerHeading: enteringUnderContainer,
        };
        continue;
      }

      // Check paragraph-targeted subheading (e.g. `1. Loss... (Article 2205[1])`, `Art. 2205(2)`, `Paragraph (1)`, `Par. 2`)
      const parHit = _detectParagraphSubheading(line, sec, mode);
      if (parHit) {
        flushPhrase();
        flushParagraph();
        activeContainerPhrase = false;
        mode = 'paragraph';
        currentParagraph = {
          index: sec.paragraphs.length + 1,
          rawHeading: parHit.rawHeading,
          parentProvision: parHit.parentProvision,
          paragraphKey: parHit.paragraphKey,
          label: parHit.label,
          targetText: '',
          commentaryMarkdown: '',
          _lines: [],
        };
        continue;
      }

      // Check classified subheadings (Overview / Phrases / Permutations)
      const subCand = _detectSubheadingCandidate(trimmed);
      if (subCand) {
        const subKind = _classifySubheading(subCand.text);
        if (subKind === 'phrases') {
          flushParagraph();
          flushPhrase();
          activeContainerPhrase = false;
          mode = 'phrases';
          phrasesBlockHasQuoted = _phrasesBlockContainsQuoted(raw.bodyLines, i + 1);
          continue;
        }
        if (subKind === 'permutations') {
          flushParagraph();
          flushPhrase();
          activeContainerPhrase = false;
          mode = 'permutations';
          if (!sec.permutationsHeading) {
            sec.permutationsHeading = subCand.text;
          } else {
            permutationsLines.push(`##### ${subCand.text}`);
          }
          continue;
        }
        if (subKind === 'overview') {
          flushParagraph();
          flushPhrase();
          activeContainerPhrase = false;
          mode = 'overview';
          if (!sec.overviewHeading) {
            sec.overviewHeading = subCand.text;
          } else {
            overviewLines.push(`##### ${subCand.text}`);
          }
          continue;
        }
      }

      // Post-phrase unquoted doctrinal bullets & comparison tables (e.g., Art. 2208):
      // Inside `mode === 'phrases'`, if we encounter a standalone bold heading / subheading
      // followed by a Markdown table, OR a Markdown table directly, OR a top-level unquoted
      // doctrinal bullet after non-container phrase bullets, flush the active phrase and route
      // that block back to the parent section's `overviewMarkdown`.
      if (mode === 'phrases' && currentPhrase) {
        // Case A: Standalone bold heading or unclassified heading followed by a Markdown pipe table
        const isBoldOrUnclassifiedHeading = _isStandaloneBoldLine(trimmed) || /^#{2,6}\s+/.test(trimmed);
        if (isBoldOrUnclassifiedHeading) {
          const nextNonBlank = _nextNonBlankIndex(raw.bodyLines, i + 1);
          const followedByTable = nextNonBlank >= 0 && _isPipeTableStart(raw.bodyLines, nextNonBlank);
          const followedByUnquotedBulletAfterPhraseBullets =
            currentPhrase._isBulletSubphrase &&
            !currentPhrase._underContainerHeading &&
            nextNonBlank >= 0 &&
            /^[•\-\*]\s+/.test(raw.bodyLines[nextNonBlank]) &&
            !_detectPhraseHeader(raw.bodyLines[nextNonBlank], 'phrases');

          if (followedByTable || followedByUnquotedBulletAfterPhraseBullets) {
            flushPhrase();
            activeContainerPhrase = false;
            appendToOverview(line);
            mode = 'overview';
            continue;
          }
        }

        // Case B: Direct Markdown pipe table in phrases mode
        if (_isPipeTableStart(raw.bodyLines, i)) {
          flushPhrase();
          activeContainerPhrase = false;
          appendToOverview(line);
          mode = 'overview';
          continue;
        }

        // Case C: Top-level (zero-indent) unquoted doctrinal bullet with bold lead-in after phrase bullets
        // (preserving Sec. 3(e)-style sub-bullets nested under an empty container phrase heading).
        const isTopLevelUnquotedBoldBullet =
          !/^\s/.test(line) &&
          /^[•\-\*]\s+(?:\*\*(?:(?!\*\*).)+\*\*|__(?:(?!__).)+__)/.test(line) &&
          currentPhrase._isBulletSubphrase &&
          !currentPhrase._underContainerHeading;
        if (isTopLevelUnquotedBoldBullet) {
          flushPhrase();
          activeContainerPhrase = false;
          appendToOverview(line);
          mode = 'overview';
          continue;
        }
      }

      // Route line by active mode
      if (mode === 'paragraph') {
        if (currentParagraph) {
          currentParagraph._lines.push(line);
        } else {
          overviewLines.push(line);
        }
      } else if (mode === 'phrases') {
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
    flushParagraph();

    const rawCodalQuote = quoteLines.join('\n').trim();
    let cleanedQuote = rawCodalQuote;
    // Strip outer multi-line italic/bold wrapper if the entire quote block is wrapped (e.g. `*"...\n\n..."*`)
    if (/^(\*{1,2}|_{1,2})(?=["“\w])/.test(cleanedQuote)) {
      const openWrap = cleanedQuote.match(/^(\*{1,2}|_{1,2})/)[1];
      if (cleanedQuote.endsWith(openWrap) && cleanedQuote.length > openWrap.length * 2) {
        cleanedQuote = cleanedQuote.slice(openWrap.length, cleanedQuote.length - openWrap.length).trim();
      }
    }
    sec.codalQuote = cleanedQuote
      .split('\n')
      .map(l => _stripInlineMd(l))
      .join('\n')
      .trim();
    if (
      (sec.codalQuote.startsWith('"') && sec.codalQuote.endsWith('"') && sec.codalQuote.length >= 2) ||
      (sec.codalQuote.startsWith('“') && sec.codalQuote.endsWith('”') && sec.codalQuote.length >= 2)
    ) {
      const openCh = sec.codalQuote[0];
      const closeCh = openCh === '“' ? '”' : '"';
      const innerQ = sec.codalQuote.slice(1, -1).trim();
      const firstClose = innerQ.indexOf(closeCh);
      const firstOpen = innerQ.indexOf(openCh);
      if (firstClose === -1 || (firstOpen >= 0 && firstOpen < firstClose)) {
        sec.codalQuote = innerQ;
      }
    }

    sec.overviewMarkdown = _cleanSectionMarkdown(overviewLines);
    sec.permutationsMarkdown = _cleanSectionMarkdown(permutationsLines);

    // Compound Constitutional header with declared multi-paragraphs (e.g. `Art. XIII, Sec. 3, pars. 3 & 4`)
    if (
      Array.isArray(raw.declaredPars) &&
      raw.declaredPars.length > 0 &&
      sec.paragraphs.length === 0 &&
      sec.sectionNumber
    ) {
      const sharedParts = [sec.overviewMarkdown, sec.permutationsMarkdown].filter(Boolean);
      const sharedMd = sharedParts.join('\n\n---\n\n');
      const parentProv = {
        kind: sec.sectionNumber.kind,
        num: sec.sectionNumber.num,
      };
      if (sec.sectionNumber.parentArticleRoman) {
        parentProv.parentArticleRoman = sec.sectionNumber.parentArticleRoman;
      }
      for (let pkIdx = 0; pkIdx < raw.declaredPars.length; pkIdx++) {
        const pKey = raw.declaredPars[pkIdx];
        const lbl = _formatParagraphLabel(parentProv, pKey);
        sec.paragraphs.push({
          index: pkIdx + 1,
          rawHeading: lbl,
          parentProvision: { ...parentProv },
          paragraphKey: pKey,
          label: lbl,
          targetText: '',
          commentaryMarkdown: sharedMd,
        });
      }
      sec.overviewMarkdown = '';
      sec.overviewHeading = '';
      sec.permutationsMarkdown = '';
      sec.permutationsHeading = '';
    }

    // Re-number phrases & paragraphs sequentially
    for (let pi = 0; pi < sec.phrases.length; pi++) {
      sec.phrases[pi].index = pi + 1;
    }
    for (let pri = 0; pri < sec.paragraphs.length; pri++) {
      sec.paragraphs[pri].index = pri + 1;
    }

    // Populate paragraph targetText from codalQuote when available, else `(<parKey>)`
    for (const par of sec.paragraphs) {
      const quotedPar = _extractParagraphClauseFromText(sec.codalQuote, par.paragraphKey);
      par.targetText = quotedPar || `(${par.paragraphKey})`;
    }

    if (sec.overviewMarkdown && !sec.overviewHeading) {
      sec.overviewHeading = 'Overview';
    }
    if (sec.permutationsMarkdown && !sec.permutationsHeading) {
      sec.permutationsHeading = 'Permutations';
    }

    // Expand bounded ranges / multi-sections (e.g. `Art. 1305-1306`, `Articles 2199-2201`, `Art. II, Secs. 18 & 20`)
    if (Array.isArray(raw.expandedNums) && raw.expandedNums.length > 1 && sec.sectionNumber) {
      for (let ei = 0; ei < raw.expandedNums.length; ei++) {
        const expNum = raw.expandedNums[ei];
        const roman = sec.sectionNumber.parentArticleRoman || null;
        const expRawLabel = roman
          ? `Art. ${roman}, ${_formatProvisionShortLabel(sec.sectionNumber.kind, expNum)}`
          : _formatProvisionShortLabel(sec.sectionNumber.kind, expNum);
        const expSecNum = {
          kind: sec.sectionNumber.kind,
          num: expNum,
          rawLabel: expRawLabel,
        };
        if (roman) expSecNum.parentArticleRoman = roman;

        const expHeading = sec.sectionTitle ? `${expRawLabel}. ${sec.sectionTitle}` : `${expRawLabel}.`;
        const quoteLeadMatchesNum =
          rawCodalQuote &&
          new RegExp(`\\b${_escapeRegexChars(expNum)}\\b`).test(rawCodalQuote.split('\n')[0] || '');

        const expSec = {
          id: `sec-${parsedSections.length}`,
          sectionHeading: expHeading,
          sectionNumber: expSecNum,
          sectionTitle: sec.sectionTitle,
          statute: sec.statute ? { id: sec.statute.id, label: sec.statute.label } : null,
          headerAnchorCandidates: [],
          codalQuote: sec.codalQuote,
          overviewHeading: sec.overviewHeading,
          overviewMarkdown: sec.overviewMarkdown,
          permutationsHeading: sec.permutationsHeading,
          permutationsMarkdown: sec.permutationsMarkdown,
          phrases: ei === 0 ? sec.phrases : [],
          paragraphs: sec.paragraphs.filter(p =>
            p.parentProvision?.num
              ? String(p.parentProvision.num).toLowerCase() === String(expNum).toLowerCase()
              : ei === 0
          ),
          omitEmptyHeader: false,
        };
        expSec.headerAnchorCandidates = _buildHeaderAnchorCandidates(
          expSec,
          quoteLeadMatchesNum ? rawCodalQuote : ''
        );
        expSec.omitEmptyHeader = Boolean(
          expSec.paragraphs.length > 0 &&
          !expSec.overviewMarkdown &&
          !expSec.permutationsMarkdown &&
          expSec.phrases.length === 0
        );
        parsedSections.push(expSec);
      }
      continue;
    }

    sec.headerAnchorCandidates = _buildHeaderAnchorCandidates(sec, rawCodalQuote);

    // Omit empty header when a section has paragraph sub-sections and no commentary outside them
    sec.omitEmptyHeader = Boolean(
      sec.paragraphs.length > 0 &&
      !sec.overviewMarkdown &&
      !sec.permutationsMarkdown &&
      sec.phrases.length === 0
    );
    parsedSections.push(sec);
  }

  // Drop phantom unnamed preamble section when explicit sections follow it and it holds no phrases/paragraphs
  if (
    parsedSections.length > 1 &&
    !parsedSections[0].sectionHeading &&
    !parsedSections[0].sectionNumber &&
    parsedSections[0].phrases.length === 0 &&
    parsedSections[0].paragraphs.length === 0
  ) {
    parsedSections.shift();
  }

  // Re-index section IDs sequentially
  for (let i = 0; i < parsedSections.length; i++) {
    parsedSections[i].id = `sec-${i}`;
  }

  return { ruleHeading, sections: parsedSections };
}

// ───────────────────────────────────────────────────────────────────────────
// 2B. NO-HEADER SUBFOLDER FALLBACK TARGET COLLECTOR & BUILDER
// ───────────────────────────────────────────────────────────────────────────

function _htmlOrTextToPlainBlocks(input) {
  if (!input || typeof input !== 'string') return '';
  let s = input;
  if (/<[a-z][\s\S]*>/i.test(s)) {
    s = s
      .replace(/<(script|style|svg|button|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|section|article)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ');
    s = _decodeHtmlEntities(s);
  }
  return s.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim();
}

function _buildCitationSnippet(text, start, end, maxLen = 130) {
  if (!text) return '';
  const lineStart = Math.max(0, text.lastIndexOf('\n', start) + 1);
  const nextNl = text.indexOf('\n', end);
  const lineEnd = nextNl >= 0 ? nextNl : text.length;
  const line = text.slice(lineStart, lineEnd).replace(/\s+/g, ' ').trim();
  if (line.length <= maxLen) return line;
  const relStart = Math.max(0, start - lineStart);
  const winStart = Math.max(0, relStart - Math.floor(maxLen / 3));
  const winEnd = Math.min(line.length, winStart + maxLen);
  let out = line.slice(winStart, winEnd).trim();
  if (winStart > 0) out = `…${out}`;
  if (winEnd < line.length) out = `${out}…`;
  return out;
}

function _extractTargetsFromFolderContent(htmlOrText, folderName, folderId = null) {
  const plain = _htmlOrTextToPlainBlocks(htmlOrText);
  const combined = [String(folderName || '').trim(), plain].filter(Boolean).join('\n');
  if (!combined) return [];

  const citations = parseCitationsInText(combined);
  const byId = new Map();

  const addTarget = (kind, num, par, snippet) => {
    const cleanKind = String(kind || 'article').toLowerCase();
    const cleanNum = String(num || '').trim();
    if (!cleanNum) return;
    const cleanPar = par ? String(par).toLowerCase() : null;
    const key = `${cleanKind}:${cleanNum.toLowerCase()}`;
    const id = cleanPar ? `${key}|${cleanPar}` : key;
    const label = cleanPar
      ? _formatParagraphLabel({ kind: cleanKind, num: cleanNum }, cleanPar)
      : _formatProvisionShortLabel(cleanKind, cleanNum);

    if (byId.has(id)) {
      byId.get(id).count += 1;
      return;
    }
    byId.set(id, {
      id,
      key,
      kind: cleanKind,
      num: cleanNum,
      par: cleanPar,
      label,
      count: 1,
      snippet: snippet || '',
      sourceFolderId: folderId || null,
      sourceFolderName: String(folderName || '').trim(),
    });
  };

  for (const c of citations) {
    addTarget(c.kind, c.num, c.par, _buildCitationSnippet(combined, c.start, c.end));
  }

  // Expand bounded provision ranges in folder text (e.g. `Art. 1305-1306`, `Articles 2199–2201`, `Secs. 10-12`)
  // Strictly guarded against `DO 174-17`, `RA 8042`, `DO 18-A-11`, `Art. 266-A`.
  const fallbackRangeRe =
    /(?<![A-Za-z0-9_])(Articles?|Arts?\.?|Sections?|Secs?\.?|§§?)\s*(\d{1,4})\s*(?:-|–|\bto\b)\s*(\d{1,4})(?![A-Za-z0-9\-])/gi;
  let rm;
  while ((rm = fallbackRangeRe.exec(combined)) !== null) {
    const rawPfx = rm[1];
    const expanded = _expandBoundedNumericRange(rm[2], rm[3]);
    if (!expanded) continue;
    const kind = /^art/i.test(rawPfx) ? 'article' : 'section';
    const snip = _buildCitationSnippet(combined, rm.index, rm.index + rm[0].length);
    for (let ri = 0; ri < expanded.length; ri++) {
      const n = expanded[ri];
      const key = `${kind}:${n.toLowerCase()}`;
      // Skip re-incrementing start if parseCitationsInText already counted it
      if (ri === 0 && byId.has(key)) continue;
      addTarget(kind, n, null, snip);
    }
  }

  // Also detect quoted paragraphs inside codal quotes (e.g. ancestor has `> Art. 2205. ... (1) ... (2) ...`)
  const md = /<[a-z][\s\S]*>/i.test(String(htmlOrText || ''))
    ? convertPastedHtmlToMarkdown(htmlOrText)
    : String(htmlOrText || '');
  if (md.trim()) {
    const parsed = parseCodalAnnotations(md);
    for (const sec of parsed.sections || []) {
      if (sec.sectionNumber && sec.sectionNumber.num && sec.sectionNumber.kind !== 'paragraph') {
        const { kind, num } = sec.sectionNumber;
        addTarget(kind, num, null, sec.sectionHeading || _formatProvisionShortLabel(kind, num));
        if (sec.codalQuote) {
          const parRe = /(?:^|[\n:;])\s*\(\s*(\d{1,2}[A-Za-z]?|[a-z])\s*\)\s+([^\n]+)/gi;
          let pm;
          while ((pm = parRe.exec(sec.codalQuote)) !== null) {
            const pKey = String(pm[1]).toLowerCase();
            addTarget(kind, num, pKey, `(${pm[1]}) ${pm[2].trim().slice(0, 110)}`);
          }
        }
      }
      for (const par of sec.paragraphs || []) {
        if (par.parentProvision?.num) {
          addTarget(par.parentProvision.kind, par.parentProvision.num, par.paragraphKey, par.rawHeading || par.label);
        }
      }
    }
  }

  return Array.from(byId.values());
}

export function collectFallbackProvisionTargets({ folderHtml = '', folderName = '', ancestors = [] } = {}) {
  const folderMentions = _extractTargetsFromFolderContent(folderHtml, folderName, null);
  const ancestorGroups = [];

  if (Array.isArray(ancestors)) {
    for (const anc of ancestors) {
      if (!anc) continue;
      const ancHtml = anc.html ?? anc.notes ?? anc.text ?? '';
      const ancName = anc.name || anc.folderName || 'Parent Folder';
      const ancId = anc.id || anc.folderId || '';
      const mentions = _extractTargetsFromFolderContent(ancHtml, ancName, ancId);
      if (mentions.length > 0) {
        ancestorGroups.push({
          folderId: ancId,
          folderName: ancName,
          mentions,
        });
      }
    }
  }

  return { folderMentions, ancestorGroups };
}

export function buildParsedFromSelectedTargets(rawMarkdown, selectedTargets) {
  const cleanMd = String(rawMarkdown || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b\ufeff]/g, '')
    .trim();
  const targets = Array.isArray(selectedTargets) ? selectedTargets : [];
  if (!targets.length) {
    return { ruleHeading: null, sections: [] };
  }

  const sections = [];

  for (let idx = 0; idx < targets.length; idx++) {
    const rawTarget = targets[idx];
    if (!rawTarget) continue;

    let spec = null;
    let manualPhrase = '';

    if (typeof rawTarget === 'string') {
      const trimmed = rawTarget.trim();
      if (!trimmed) continue;
      const cites = parseCitationsInText(trimmed);
      if (cites.length === 1 && cites[0].start === 0 && cites[0].end >= trimmed.replace(/[.\s]+$/, '').length) {
        spec = {
          kind: cites[0].kind,
          num: cites[0].num,
          par: cites[0].par || null,
          label: cites[0].par
            ? _formatParagraphLabel({ kind: cites[0].kind, num: cites[0].num }, cites[0].par)
            : _formatProvisionShortLabel(cites[0].kind, cites[0].num),
        };
      } else {
        manualPhrase = trimmed;
      }
    } else if (typeof rawTarget === 'object') {
      if (rawTarget.kind && rawTarget.num) {
        const kind = String(rawTarget.kind).toLowerCase();
        const num = String(rawTarget.num).trim();
        const par = rawTarget.par ? String(rawTarget.par).toLowerCase() : null;
        spec = {
          kind,
          num,
          par,
          label: rawTarget.label || (par ? _formatParagraphLabel({ kind, num }, par) : _formatProvisionShortLabel(kind, num)),
          targetText: rawTarget.targetText || '',
        };
      } else if (rawTarget.targetText || rawTarget.label) {
        manualPhrase = String(rawTarget.targetText || rawTarget.label).trim();
      }
    }

    if (spec) {
      const shortLabel = _formatProvisionShortLabel(spec.kind, spec.num);
      const secNumber = { kind: spec.kind, num: spec.num, rawLabel: shortLabel };
      const baseSec = {
        id: `sec-fallback-${idx}`,
        sectionHeading: `${shortLabel}.`,
        sectionNumber: secNumber,
        sectionTitle: '',
        headerAnchorCandidates: [],
        codalQuote: '',
        overviewHeading: '',
        overviewMarkdown: '',
        permutationsHeading: '',
        permutationsMarkdown: '',
        phrases: [],
        paragraphs: [],
        omitEmptyHeader: false,
      };
      baseSec.headerAnchorCandidates = _buildHeaderAnchorCandidates(baseSec, '');

      if (spec.par) {
        baseSec.omitEmptyHeader = true;
        baseSec.paragraphs.push({
          index: 1,
          rawHeading: spec.label,
          parentProvision: { kind: spec.kind, num: spec.num },
          paragraphKey: spec.par,
          label: spec.label,
          targetText: spec.targetText || `(${spec.par})`,
          commentaryMarkdown: cleanMd,
        });
      } else {
        baseSec.overviewMarkdown = cleanMd;
      }
      sections.push(baseSec);
    } else if (manualPhrase) {
      sections.push({
        id: `sec-fallback-${idx}`,
        sectionHeading: '',
        sectionNumber: null,
        sectionTitle: '',
        headerAnchorCandidates: [],
        codalQuote: '',
        overviewHeading: '',
        overviewMarkdown: '',
        permutationsHeading: '',
        permutationsMarkdown: '',
        phrases: [
          {
            index: 1,
            rawHeading: manualPhrase,
            targetText: manualPhrase,
            commentaryMarkdown: cleanMd,
          },
        ],
        paragraphs: [],
        omitEmptyHeader: true,
      });
    }
  }

  return { ruleHeading: null, sections };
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

function _buildRectsForRawSpan(stream, rawStart, rawEnd, measureTextRatio, opts = {}) {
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
  const skipMarginHeaders = Boolean(opts?.skipMarginHeaders && isMultiPage);
  const finalRects = [];

  for (const p of pages) {
    let rawRects = perPage.get(p) || [];
    if (skipMarginHeaders && rawRects.length > 1) {
      const bodyRects = rawRects.filter(r => r.y >= 0.06 && r.y <= 0.94);
      if (bodyRects.length > 0) {
        rawRects = bodyRects;
      }
    }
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

const MATCH_STOP_WORDS = new Set([
  'the', 'of', 'and', 'to', 'in', 'a', 'an', 'or', 'by', 'for', 'be', 'is', 'are',
  'was', 'were', 'as', 'with', 'shall', 'that', 'this', 'may', 'not', 'any', 'on',
  'at', 'it', 'its', 'from', 'has', 'have', 'had', 'if', 'all', 'such', 'which', 'who',
]);

const TRAILING_HISTORICAL_TAG_RE =
  /\s*\((?:\d+[a-z]?(?:\s*[;,]\s*[^)]{1,140})?|n(?:\s*[;,]\s*[^)]{1,140})?|cir\.?[^)]{0,140}|(?:as\s+)?(?:amended|revised|modified|inserted|renumbered|repealed)[^)]{0,140}|(?:sec\.?|section|art\.?|article|rule|r\.?\s*a\.?|p\.?\s*d\.?|b\.?\s*p\.?|a\.?\s*m\.?|e\.?\s*o\.?|c\.?\s*a\.?)\s*[^)]{1,140})\)\.?\s*$/i;

function _countExactMultisetOverlap(qWordFreq, winWords, sIdx, eIdx) {
  const seen = new Map();
  let matched = 0;
  for (let k = sIdx; k < eIdx; k++) {
    const w = winWords[k].word;
    const target = qWordFreq.get(w);
    if (!target) continue;
    const prev = seen.get(w) || 0;
    if (prev < target) {
      seen.set(w, prev + 1);
      matched++;
    }
  }
  return matched;
}

function _selectTopSlidingCandidateStarts(winWords, qWordFreq, contentFreq, windowLen, maxStarts, minExactRatio = 0) {
  const W = winWords.length;
  if (!W) return [];
  const winSize = Math.max(1, Math.min(W, windowLen));
  const qCounts = new Map();
  const cCounts = new Map();
  let qMatched = 0;
  let cMatched = 0;

  for (let i = 0; i < winSize; i++) {
    const w = winWords[i].word;
    const qt = qWordFreq.get(w);
    if (qt) {
      const nc = (qCounts.get(w) || 0) + 1;
      qCounts.set(w, nc);
      if (nc <= qt) qMatched++;
    }
    const ct = contentFreq.get(w);
    if (ct) {
      const ncc = (cCounts.get(w) || 0) + 1;
      cCounts.set(w, ncc);
      if (ncc <= ct) cMatched++;
    }
  }

  const totalQ = Array.from(qWordFreq.values()).reduce((a, b) => a + b, 0);
  const minQ = minExactRatio > 0 ? Math.floor(totalQ * minExactRatio) : 1;
  const scored = [];

  for (let s = 0; s < W; s++) {
    if (qMatched >= minQ && (cMatched > 0 || contentFreq.size === 0 || minExactRatio === 0)) {
      const startW = winWords[s].word;
      const startBonus = (contentFreq.has(startW) ? 2 : 0) + (qWordFreq.has(startW) ? 1 : 0);
      scored.push({ s, score: cMatched * 3 + qMatched + startBonus, qMatched });
    }
    // Slide left edge off
    const outW = winWords[s].word;
    const outQt = qWordFreq.get(outW);
    if (outQt) {
      const prev = qCounts.get(outW) || 0;
      if (prev <= outQt) qMatched--;
      if (prev <= 1) qCounts.delete(outW);
      else qCounts.set(outW, prev - 1);
    }
    const outCt = contentFreq.get(outW);
    if (outCt) {
      const prevC = cCounts.get(outW) || 0;
      if (prevC <= outCt) cMatched--;
      if (prevC <= 1) cCounts.delete(outW);
      else cCounts.set(outW, prevC - 1);
    }
    // Slide right edge in
    const inIdx = s + winSize;
    if (inIdx < W) {
      const inW = winWords[inIdx].word;
      const inQt = qWordFreq.get(inW);
      if (inQt) {
        const nc = (qCounts.get(inW) || 0) + 1;
        qCounts.set(inW, nc);
        if (nc <= inQt) qMatched++;
      }
      const inCt = contentFreq.get(inW);
      if (inCt) {
        const ncc = (cCounts.get(inW) || 0) + 1;
        cCounts.set(inW, ncc);
        if (ncc <= inCt) cMatched++;
      }
    }
  }

  if (scored.length <= maxStarts) {
    return scored.map(x => x.s);
  }
  scored.sort((a, b) => b.score - a.score || a.s - b.s);
  return scored.slice(0, maxStarts).map(x => x.s);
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

  const MAX_CANDIDATE_STARTS = 600;
  const minL = Math.max(1, M - 2);
  const maxL = M + 2;

  const contentWords = qWords.filter(w => w.length >= 3 && !MATCH_STOP_WORDS.has(w));
  const anchorWords = contentWords.length ? contentWords : qWords;
  const qWordFreq = new Map();
  for (const w of qWords) qWordFreq.set(w, (qWordFreq.get(w) || 0) + 1);
  const contentFreq = new Map();
  for (const w of contentWords) contentFreq.set(w, (contentFreq.get(w) || 0) + 1);

  let candidateStarts = [];

  if (M >= 6) {
    // O(W) sliding-window multiset overlap ranks candidate starts cleanly across long sections
    // without missing matches near the end of 24,000-char windows or running O(W * M) Levenshtein.
    candidateStarts = _selectTopSlidingCandidateStarts(
      winWords,
      qWordFreq,
      contentFreq,
      maxL,
      MAX_CANDIDATE_STARTS,
      0.40
    );
  } else {
    // Short queries (1-5 words): keep exact, prefix-3, and edit-distance <= 1 anchor discovery
    const qSet = new Set(anchorWords);
    const qPrefixes = new Set(anchorWords.filter(w => w.length >= 3).map(w => w.slice(0, 3)));
    const startSet = new Set();
    const allowEditDistAnchor = winWords.length <= 1500 && anchorWords.length <= 6;

    for (let wi = 0; wi < winWords.length; wi++) {
      const w = winWords[wi].word;
      let isAnchor = qSet.has(w) || (w.length >= 3 && qPrefixes.has(w.slice(0, 3)));
      if (!isAnchor && allowEditDistAnchor && w.length >= 4) {
        for (let ai = 0; ai < anchorWords.length; ai++) {
          if (Math.abs(anchorWords[ai].length - w.length) <= 1 && _levenshtein(anchorWords[ai], w) <= 1) {
            isAnchor = true;
            break;
          }
        }
      }
      if (isAnchor) {
        for (let offset = 0; offset <= Math.min(M, 3); offset++) {
          const s = wi - offset;
          if (s >= 0) startSet.add(s);
        }
      }
    }

    if (startSet.size <= MAX_CANDIDATE_STARTS) {
      candidateStarts = Array.from(startSet);
    } else {
      const ranked = Array.from(startSet).map(s => ({
        s,
        hits: _countExactMultisetOverlap(qWordFreq, winWords, s, Math.min(winWords.length, s + maxL)),
      }));
      ranked.sort((a, b) => b.hits - a.hits || a.s - b.s);
      candidateStarts = ranked.slice(0, MAX_CANDIDATE_STARTS).map(x => x.s);
    }
  }

  if (candidateStarts.length === 0) return null;

  let best = null;
  const qPrefixSet = M >= 4 && M < 8
    ? new Set(qWords.filter(w => w.length >= 3).map(w => w.slice(0, 3)))
    : null;

  for (let si = 0; si < candidateStarts.length; si++) {
    const sIdx = candidateStarts[si];
    const maxEnd = Math.min(winWords.length, sIdx + maxL);
    if (sIdx + minL > winWords.length) continue;

    // Upper-bound O(M) bag-of-words pre-filter across [sIdx, maxEnd) BEFORE string building / similarity
    if (M >= 4) {
      const upperExact = _countExactMultisetOverlap(qWordFreq, winWords, sIdx, maxEnd);
      if (M >= 8) {
        if (upperExact / M < 0.45) continue;
        if (contentWords.length >= 3) {
          const upperContent = _countExactMultisetOverlap(contentFreq, winWords, sIdx, maxEnd);
          if (upperContent / contentWords.length < 0.30) continue;
        }
      } else if (upperExact / M < 0.45 && qPrefixSet) {
        let pHits = 0;
        for (let k = sIdx; k < maxEnd; k++) {
          const w = winWords[k].word;
          if (w.length >= 3 && qPrefixSet.has(w.slice(0, 3))) pHits++;
        }
        if (Math.min(M, Math.max(upperExact, pHits)) / M < 0.45) continue;
      }
    }

    for (let L = minL; L <= maxL; L++) {
      const eIdx = sIdx + L;
      if (eIdx > winWords.length) continue;

      // O(M) exact multiset overlap check BEFORE _stringSimilarity / _levenshtein
      const exactMatched = _countExactMultisetOverlap(qWordFreq, winWords, sIdx, eIdx);
      if (M >= 8 && exactMatched / M < 0.45) continue;

      const candWords = [];
      for (let k = sIdx; k < eIdx; k++) candWords.push(winWords[k].word);
      const candStr = candWords.join(' ');

      // Fast length ratio filter
      const maxStrLen = Math.max(qAlnum.length, candStr.length);
      const lenRatio = Math.min(qAlnum.length, candStr.length) / maxStrLen;
      if (lenRatio < 0.6) continue;

      // For long strings (> 200 chars), use O(N) _textSimilarityFast instead of O(N*M) Levenshtein
      const charSim = maxStrLen > 200
        ? _textSimilarityFast(qAlnum, candStr)
        : _stringSimilarity(qAlnum, candStr);
      if (charSim < 0.65) continue;

      // Token overlap: reuse exact multiset count and only fuzzy-compare remaining unmatched words
      let matchedTokens = exactMatched;
      if (matchedTokens < M) {
        if (M <= 24) {
          const candRem = new Map();
          for (const cw of candWords) candRem.set(cw, (candRem.get(cw) || 0) + 1);
          const unmatchedQ = [];
          for (let qi = 0; qi < M; qi++) {
            const qw = qWords[qi];
            const rem = candRem.get(qw) || 0;
            if (rem > 0) {
              candRem.set(qw, rem - 1);
            } else {
              unmatchedQ.push(qw);
            }
          }
          const unmatchedC = [];
          for (const [cw, cnt] of candRem.entries()) {
            for (let c = 0; c < cnt; c++) unmatchedC.push(cw);
          }
          for (let ui = 0; ui < unmatchedQ.length; ui++) {
            const qw = unmatchedQ[ui];
            for (let ci = 0; ci < unmatchedC.length; ci++) {
              const cw = unmatchedC[ci];
              if (Math.abs(qw.length - cw.length) <= 2 && _stringSimilarity(qw, cw) >= 0.75) {
                matchedTokens++;
                break;
              }
            }
          }
        } else {
          // For long phrases (M > 24), check fast 4-char prefix match on unmatched words (O(M))
          const candPrefix4 = new Set();
          for (let ci = 0; ci < candWords.length; ci++) {
            if (candWords[ci].length >= 4) candPrefix4.add(candWords[ci].slice(0, 4));
          }
          const candRem = new Map();
          for (const cw of candWords) candRem.set(cw, (candRem.get(cw) || 0) + 1);
          for (let qi = 0; qi < M; qi++) {
            const qw = qWords[qi];
            const rem = candRem.get(qw) || 0;
            if (rem > 0) {
              candRem.set(qw, rem - 1);
            } else if (qw.length >= 4 && candPrefix4.has(qw.slice(0, 4))) {
              matchedTokens++;
            }
          }
        }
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

function _splitSegmentedPhraseParts(queryText) {
  if (!queryText) return null;
  let parts = null;
  if (/(?:\.{3,}|…|\s+\/\s+)/.test(queryText)) {
    parts = queryText
      .split(/\s*(?:\.{3,}|…|\s+\/\s+)\s*/)
      .map(p => p.trim())
      .filter(p => _normalizeStringForAlnum(p).length > 0);
  } else if (queryText.includes('/')) {
    const cand = queryText
      .split(/\s*\/\s*/)
      .map(p => p.trim())
      .filter(Boolean);
    const trivialSlashRe = /^(?:and|or|his|her|him|he|she|its|their)$/i;
    if (
      cand.length >= 2 &&
      cand.every(p => _normalizeStringForAlnum(p).length >= 4 && !trivialSlashRe.test(p))
    ) {
      parts = cand;
    }
  }
  return parts && parts.length >= 2 ? parts : null;
}

function _matchEllipsisInRange(stream, queryText, rawMin, rawMax) {
  const parts = _splitSegmentedPhraseParts(queryText);
  if (!parts || parts.length < 2) return null;

  const MAX_SEGMENT_SPAN = 2500;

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
    const tailMax = Math.min(rawMax, hh.rawStart + MAX_SEGMENT_SPAN);
    if (tailMax <= hh.rawEnd) continue;
    const tailHits = findPartHits(tailPart, hh.rawEnd, tailMax);
    if (!tailHits.length) continue;

    for (const th of tailHits) {
      if (th.rawEnd - hh.rawStart > MAX_SEGMENT_SPAN) continue;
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

function _matchAcrossPageBreakInRange(stream, queryText, rawMin, rawMax, { minRecall = 1.0 } = {}) {
  const qAlnum = _normalizeStringForAlnum(queryText);
  if (!qAlnum) return null;
  const qWords = qAlnum.split(' ').filter(Boolean);
  if (qWords.length < 8) return null;

  const qTotal = qWords.length;
  const qFreq = new Map();
  for (const w of qWords) qFreq.set(w, (qFreq.get(w) || 0) + 1);

  const maxSpan = Math.max(queryText.length * 1.6 + 320, 900);

  for (const k of [5, 4]) {
    if (qWords.length < k * 2) continue;
    const headQ = qWords.slice(0, k).join(' ');
    const tailQ = qWords.slice(-k).join(' ');
    const headHits = _findAllAlnumMatchesInRange(stream, headQ, rawMin, rawMax, true);
    if (!headHits.length) continue;
    const tailHits = _findAllAlnumMatchesInRange(stream, tailQ, rawMin, rawMax, true);
    if (!tailHits.length) continue;

    let best = null;
    for (const hh of headHits) {
      const headPage = _getPageAtRawPos(stream, hh.rawStart);
      for (const th of tailHits) {
        if (th.rawStart < hh.rawEnd) continue;
        const spanLen = th.rawEnd - hh.rawStart;
        if (spanLen > maxSpan) continue;
        const tailPage = _getPageAtRawPos(stream, Math.max(hh.rawStart, th.rawEnd - 1));
        if (headPage === null || tailPage === null || tailPage !== headPage + 1) continue;

        const spanAlnum = _normalizeStringForAlnum(stream.rawText.slice(hh.rawStart, th.rawEnd));
        if (!spanAlnum) continue;
        const sWords = spanAlnum.split(' ').filter(Boolean);
        if (sWords.length > qTotal + 35) continue;
        const remaining = new Map(qFreq);
        let matched = 0;
        for (const sw of sWords) {
          const rem = remaining.get(sw) || 0;
          if (rem > 0) {
            matched++;
            remaining.set(sw, rem - 1);
          }
        }
        const recall = matched / qTotal;
        if (recall >= minRecall && (!best || spanLen < best.spanLen)) {
          const isExact = recall >= 0.999;
          best = {
            rawStart: hh.rawStart,
            rawEnd: th.rawEnd,
            spanLen,
            confidence: isExact ? 0.95 : Math.round(recall * 1000) / 1000,
            status: isExact ? 'exact' : 'fuzzy',
            bridgedPageBreak: true,
          };
        }
      }
    }
    if (best) {
      return {
        rawStart: best.rawStart,
        rawEnd: best.rawEnd,
        confidence: best.confidence,
        status: best.status,
        bridgedPageBreak: true,
      };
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

  // Retry Stages 1 & 2 after stripping trailing historical/circular tags like `(cir. 57-97)`, `(1a)`, `(5a)`, `(n)`
  const bareQuery = TRAILING_HISTORICAL_TAG_RE.test(queryText)
    ? queryText.replace(TRAILING_HISTORICAL_TAG_RE, '').trim()
    : '';
  if (bareQuery && bareQuery.length >= 6) {
    const bareNorm = _normalizeStringForNorm(bareQuery);
    if (bareNorm) {
      const b1 = _findAllNormMatchesInRange(stream, bareNorm, rawMin, rawMax);
      if (b1.length) return pickBestHit(b1);
    }
    const bareAlnum = _normalizeStringForAlnum(bareQuery);
    if (bareAlnum) {
      const b2 = _findAllAlnumMatchesInRange(stream, bareAlnum, rawMin, rawMax, true);
      if (b2.length) return pickBestHit(b2);
    }
  }

  // Stage 3: Ellipsis-bridged or `/` clause-joined anchor segment match (up to 2500 chars)
  if (/(?:\.{3,}|…|\/)/.test(queryText)) {
    const s3 = _matchEllipsisInRange(stream, queryText, rawMin, rawMax);
    if (s3) return s3;
  }

  // Stage 3.5: Verbatim page-break bridge across running headers/footers (100% query word recall; never intercepts OCR typos)
  const s35 = _matchAcrossPageBreakInRange(stream, bareQuery || queryText, rawMin, rawMax, { minRecall: 1.0 })
    || (bareQuery ? _matchAcrossPageBreakInRange(stream, queryText, rawMin, rawMax, { minRecall: 1.0 }) : null);
  if (s35) return s35;

  // Stage 4: Fuzzy token-window alignment
  const s4 = _fuzzyMatchInRange(stream, bareQuery || queryText, rawMin, rawMax);
  if (s4) return s4;

  // Stage 5: Relaxed page-break bridge when both running header/footer AND minor OCR diffs occur
  const s5 = _matchAcrossPageBreakInRange(stream, bareQuery || queryText, rawMin, rawMax, { minRecall: 0.85 })
    || (bareQuery ? _matchAcrossPageBreakInRange(stream, queryText, rawMin, rawMax, { minRecall: 0.85 }) : null);
  if (s5) return s5;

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
// 7. DUPLICATE DETECTION & DUPLICATE CLEANER SCANNER
// ───────────────────────────────────────────────────────────────────────────

function _rectIntersectionArea(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  if (x2 <= x1 || y2 <= y1) return 0;
  return (x2 - x1) * (y2 - y1);
}

function _htmlToPlainForSimilarity(html) {
  if (!html || typeof html !== 'string') return '';
  const stripped = _decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '));
  return _normalizeStringForAlnum(stripped);
}

function _charTrigramDice(a, b) {
  if (a.length < 3 || b.length < 3) return _stringSimilarity(a, b);
  const mapA = new Map();
  const lenA = a.length - 2;
  for (let i = 0; i < lenA; i++) {
    const key = a.charCodeAt(i) * 65536 + a.charCodeAt(i + 1) * 256 + a.charCodeAt(i + 2);
    mapA.set(key, (mapA.get(key) || 0) + 1);
  }
  let common = 0;
  const lenB = b.length - 2;
  for (let i = 0; i < lenB; i++) {
    const key = b.charCodeAt(i) * 65536 + b.charCodeAt(i + 1) * 256 + b.charCodeAt(i + 2);
    const cnt = mapA.get(key) || 0;
    if (cnt > 0) {
      common++;
      mapA.set(key, cnt - 1);
    }
  }
  return (2 * common) / (lenA + lenB);
}

function _textSimilarityFast(a, b) {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  const minLen = Math.min(a.length, b.length);
  if (minLen / maxLen < 0.65) return minLen / maxLen;
  if (maxLen <= 200) {
    return _stringSimilarity(a, b);
  }
  // For medium/long texts (> 200 chars), O(N) character-trigram Dice + word-bag similarity
  // preserves OCR-typo accuracy while eliminating O(N*M) Levenshtein stalls.
  const triSim = _charTrigramDice(a, b);
  const aWords = a.split(' ').filter(Boolean);
  const bWords = b.split(' ').filter(Boolean);
  const aFreq = new Map();
  for (const w of aWords) aFreq.set(w, (aFreq.get(w) || 0) + 1);
  let common = 0;
  for (const w of bWords) {
    const cnt = aFreq.get(w) || 0;
    if (cnt > 0) {
      common++;
      aFreq.set(w, cnt - 1);
    }
  }
  const bagSim = (2 * common) / Math.max(1, aWords.length + bWords.length);
  return 0.65 * triSim + 0.35 * bagSim;
}

function _normalizeAnnRects(ann) {
  const annRectsRaw = Array.isArray(ann?.rects) ? ann.rects : [];
  return annRectsRaw
    .filter(r => r && (r.n === 1 || (r.x >= 0 && r.x <= 1 && r.y >= 0 && r.y <= 1 && r.w > 0 && r.w <= 1 && r.h > 0 && r.h <= 1)))
    .map(r => ({
      x: r.x,
      y: r.y,
      w: r.w,
      h: r.h,
      p: typeof r.p === 'number' ? r.p : ann.page,
    }));
}

function _getAnnPageSet(ann) {
  const pages = new Set();
  if (typeof ann?.page === 'number') pages.add(ann.page);
  if (Array.isArray(ann?.rects)) {
    for (const r of ann.rects) {
      if (r && typeof r.p === 'number') pages.add(r.p);
    }
  }
  return pages;
}

function _computeRectOverlapRatio(rectsA, areaA, rectsB, areaB) {
  if (areaA <= 0 || areaB <= 0 || !rectsA.length || !rectsB.length) return 0;
  const minArea = Math.min(areaA, areaB);
  if (minArea <= 0) return 0;
  let inter = 0;
  for (const ra of rectsA) {
    for (const rb of rectsB) {
      if (ra.p === rb.p) {
        inter += _rectIntersectionArea(ra, rb);
      }
    }
  }
  return Math.min(inter, minArea) / minArea;
}

function _collectIncomingNormalizedNotes(opts) {
  const out = [];
  if (!opts || typeof opts !== 'object') return out;
  if (Array.isArray(opts.incomingNotesPlain)) {
    for (const s of opts.incomingNotesPlain) {
      const n = _normalizeStringForAlnum(String(s || ''));
      if (n) out.push(n);
    }
  } else if (typeof opts.incomingNotesPlain === 'string' && opts.incomingNotesPlain.trim()) {
    const n = _normalizeStringForAlnum(opts.incomingNotesPlain);
    if (n) out.push(n);
  }
  if (!out.length && Array.isArray(opts.incomingNotesHtml)) {
    for (const h of opts.incomingNotesHtml) {
      const n = _htmlToPlainForSimilarity(h);
      if (n) out.push(n);
    }
  }
  return out;
}

function _computeIncomingVsExistingSimilarity(incomingPlainList, candidateNotes) {
  if (!incomingPlainList.length || !candidateNotes.length) {
    return { similarityScore: 0, similarityLabel: null, mostSimilarNoteId: null };
  }
  if (incomingPlainList.length === 1) {
    const sim = computeNoteSimilarity(incomingPlainList[0], candidateNotes);
    return {
      similarityScore: sim.maxScore,
      similarityLabel: sim.label,
      mostSimilarNoteId: sim.bestNoteId,
    };
  }
  // Multi-note incoming (e.g. Overview + Permutations): check per-note minimum so any edited part triggers replace,
  // while also allowing combined-note match when existing notes were merged into 1 note.
  let minScore = Infinity;
  let minBestId = null;
  for (const inPlain of incomingPlainList) {
    const sim = computeNoteSimilarity(inPlain, candidateNotes);
    if (sim.maxScore < minScore) {
      minScore = sim.maxScore;
      minBestId = sim.bestNoteId;
    }
  }
  const combinedSim = computeNoteSimilarity(incomingPlainList.join(' '), candidateNotes);
  const chosenScore = combinedSim.maxScore > minScore ? combinedSim.maxScore : (Number.isFinite(minScore) ? minScore : 0);
  const chosenBestId = combinedSim.maxScore > minScore ? combinedSim.bestNoteId : minBestId;
  const rounded = Math.round(chosenScore * 1000) / 1000;
  const label = rounded >= 0.85 ? 'identical' : rounded >= 0.45 ? 'partial' : 'new';
  return {
    similarityScore: rounded,
    similarityLabel: label,
    mostSimilarNoteId: rounded > 0 ? chosenBestId : null,
  };
}

function _evaluateDuplicateAnnotation(ann, sourceFolderId, incomingPlainList, smartResync = false) {
  const notes = Array.isArray(ann?.notes) ? ann.notes : [];
  const sameFolderNotes = [];
  let sameFolderNoteCount = 0;
  let hasSimilarNote = false;

  for (const n of notes) {
    if (!n) continue;
    const noteHtml = typeof n.note_html === 'string' ? n.note_html : '';
    if (sourceFolderId) {
      const meta = parseNoteSourceMeta(noteHtml);
      if (meta.folderId && String(meta.folderId) === sourceFolderId) {
        sameFolderNoteCount++;
        sameFolderNotes.push(n);
      }
    }
    if (!hasSimilarNote && incomingPlainList.length > 0 && noteHtml) {
      const exPlain = _htmlToPlainForSimilarity(noteHtml);
      if (exPlain) {
        for (const inPlain of incomingPlainList) {
          if (_textSimilarityFast(exPlain, inPlain) >= 0.8) {
            hasSimilarNote = true;
            break;
          }
        }
      }
    }
  }

  const compareNotes = sameFolderNoteCount > 0 ? sameFolderNotes : notes;
  const simInfo = _computeIncomingVsExistingSimilarity(incomingPlainList, compareNotes);

  if (sourceFolderId) {
    if (sameFolderNoteCount > 0) {
      let duplicateAction = 'skip';
      if (smartResync) {
        duplicateAction = simInfo.similarityScore >= 0.90 ? 'skip' : 'replace';
      }
      return {
        isDuplicate: true,
        existingAnnId: ann.id || null,
        duplicateReason: 'same_folder',
        duplicateAction,
        sameFolderNoteCount,
        similarityScore: simInfo.similarityScore,
        similarityLabel: simInfo.similarityLabel,
        mostSimilarNoteId: simInfo.mostSimilarNoteId,
      };
    }
    if (hasSimilarNote) {
      return {
        isDuplicate: true,
        existingAnnId: ann.id || null,
        duplicateReason: 'similar_note',
        duplicateAction: 'skip',
        sameFolderNoteCount: 0,
        similarityScore: simInfo.similarityScore,
        similarityLabel: simInfo.similarityLabel,
        mostSimilarNoteId: simInfo.mostSimilarNoteId,
      };
    }
    return {
      isDuplicate: true,
      existingAnnId: ann.id || null,
      duplicateReason: 'cross_folder',
      duplicateAction: 'append',
      sameFolderNoteCount: 0,
      similarityScore: simInfo.similarityScore,
      similarityLabel: simInfo.similarityLabel,
      mostSimilarNoteId: simInfo.mostSimilarNoteId,
    };
  }

  return {
    isDuplicate: true,
    existingAnnId: ann.id || null,
    duplicateReason: hasSimilarNote ? 'similar_note' : null,
    duplicateAction: 'skip',
    sameFolderNoteCount: 0,
    similarityScore: simInfo.similarityScore,
    similarityLabel: simInfo.similarityLabel,
    mostSimilarNoteId: simInfo.mostSimilarNoteId,
  };
}

export function _detectDuplicate(matchRects, matchPages, matchText, existingAnnotations, opts = {}) {
  const noDup = {
    isDuplicate: false,
    existingAnnId: null,
    duplicateReason: null,
    duplicateAction: 'create',
    sameFolderNoteCount: 0,
    similarityScore: 0,
    similarityLabel: null,
    mostSimilarNoteId: null,
  };
  if (!Array.isArray(existingAnnotations) || !existingAnnotations.length || !matchPages.length) {
    return noDup;
  }

  const sourceFolderId = opts?.sourceFolderId ? String(opts.sourceFolderId) : '';
  const smartResync = Boolean(opts?.smartResync);
  const incomingPlainList = _collectIncomingNormalizedNotes(opts);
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

  let firstMatchEval = null;

  for (const ann of existingAnnotations) {
    if (!ann) continue;
    const annPages = _getAnnPageSet(ann);

    let sharesPage = false;
    for (const p of annPages) {
      if (matchPageSet.has(p)) {
        sharesPage = true;
        break;
      }
    }
    if (!sharesPage) continue;

    let isMatch = false;

    // Check 1: Rect intersection >= 35% of smaller annotation area
    const annNormRects = _normalizeAnnRects(ann);
    if (candArea > 0 && annNormRects.length > 0) {
      const annArea = annNormRects.reduce((acc, r) => acc + Math.max(0, r.w * r.h), 0);
      if (_computeRectOverlapRatio(candRects, candArea, annNormRects, annArea) >= 0.35) {
        isMatch = true;
      }
    }

    // Check 2: Same-page text similarity >= 80%
    if (!isMatch && normMatchText) {
      const annText = _normalizeStringForAlnum(ann.highlighted_text || '');
      if (annText && _textSimilarityFast(normMatchText, annText) >= 0.8) {
        isMatch = true;
      }
    }

    if (isMatch) {
      const evalRes = _evaluateDuplicateAnnotation(ann, sourceFolderId, incomingPlainList, smartResync);
      // Prefer a same-folder match immediately if multiple duplicate annotations already exist
      if (evalRes.sameFolderNoteCount > 0 || !sourceFolderId) {
        return evalRes;
      }
      if (!firstMatchEval) {
        firstMatchEval = evalRes;
      }
    }
  }

  return firstMatchEval || noDup;
}

export function findDuplicateGroupsInAnnotations(annotations) {
  const list = Array.isArray(annotations) ? annotations.filter(Boolean) : [];
  if (!list.length) {
    return { highlightGroups: [], noteGroups: [] };
  }

  // Part A: Same-page overlapping / text-similar highlight groups via Union-Find
  const n = list.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const pre = list.map(ann => {
    const rects = _normalizeAnnRects(ann);
    const area = rects.reduce((acc, r) => acc + Math.max(0, r.w * r.h), 0);
    return {
      ann,
      pages: _getAnnPageSet(ann),
      rects,
      area,
      normText: _normalizeStringForAlnum(ann.highlighted_text || ''),
    };
  });

  // Bucket indices by page to avoid O(N^2) across unrelated pages
  const byPage = new Map();
  for (let i = 0; i < n; i++) {
    for (const p of pre[i].pages) {
      if (!byPage.has(p)) byPage.set(p, []);
      byPage.get(p).push(i);
    }
  }

  const pairReasons = [];
  const seenPairs = new Set();

  for (const idxs of byPage.values()) {
    if (idxs.length < 2) continue;
    for (let a = 0; a < idxs.length; a++) {
      for (let b = a + 1; b < idxs.length; b++) {
        const i = Math.min(idxs[a], idxs[b]);
        const j = Math.max(idxs[a], idxs[b]);
        const pk = `${i}:${j}`;
        if (seenPairs.has(pk)) continue;
        seenPairs.add(pk);

        const pi = pre[i];
        const pj = pre[j];
        const hasRectOverlap = _computeRectOverlapRatio(pi.rects, pi.area, pj.rects, pj.area) >= 0.35;
        const hasTextSim = Boolean(
          pi.normText &&
          pj.normText &&
          _textSimilarityFast(pi.normText, pj.normText) >= 0.8
        );

        if (hasRectOverlap || hasTextSim) {
          union(i, j);
          pairReasons.push({ i, j, hasRectOverlap, hasTextSim });
        }
      }
    }
  }

  const compMembers = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!compMembers.has(r)) compMembers.set(r, []);
    compMembers.get(r).push(i);
  }

  const compFlags = new Map();
  for (const pr of pairReasons) {
    const r = find(pr.i);
    const f = compFlags.get(r) || { rect: false, text: false };
    if (pr.hasRectOverlap) f.rect = true;
    if (pr.hasTextSim) f.text = true;
    compFlags.set(r, f);
  }

  const rawHighlightGroups = [];
  for (const [root, idxs] of compMembers.entries()) {
    if (idxs.length < 2) continue;
    const flags = compFlags.get(root) || { rect: false, text: false };
    const reason = flags.rect && flags.text ? 'both' : flags.rect ? 'rect_overlap' : 'text_similarity';
    const anns = idxs
      .map(idx => list[idx])
      .sort((a, b) => {
        const pgDiff = (Number(a.page) || 0) - (Number(b.page) || 0);
        if (pgDiff !== 0) return pgDiff;
        const noteDiff = (Array.isArray(b.notes) ? b.notes.length : 0) - (Array.isArray(a.notes) ? a.notes.length : 0);
        if (noteDiff !== 0) return noteDiff;
        return String(a.id || '').localeCompare(String(b.id || ''));
      });
    const page = Number(anns[0]?.page) || Array.from(pre[idxs[0]].pages)[0] || 1;
    rawHighlightGroups.push({ page, reason, anns });
  }

  rawHighlightGroups.sort((a, b) => a.page - b.page || String(a.anns[0]?.id || '').localeCompare(String(b.anns[0]?.id || '')));
  const highlightGroups = rawHighlightGroups.map((g, idx) => ({
    id: `dup-hl-${g.page}-${idx + 1}`,
    page: g.page,
    reason: g.reason,
    anns: g.anns,
  }));

  // Part B: Intra-highlight duplicate notes (>= 80% normalized similarity)
  const noteGroups = [];
  for (let ai = 0; ai < list.length; ai++) {
    const ann = list[ai];
    const notes = Array.isArray(ann.notes) ? ann.notes.filter(Boolean) : [];
    if (notes.length < 2) continue;

    const plains = notes.map(nt => _htmlToPlainForSimilarity(nt.note_html || ''));
    const np = Array.from({ length: notes.length }, (_, k) => k);
    const nFind = (x) => {
      while (np[x] !== x) {
        np[x] = np[np[x]];
        x = np[x];
      }
      return x;
    };
    const nUnion = (a, b) => {
      const ra = nFind(a);
      const rb = nFind(b);
      if (ra !== rb) np[rb] = ra;
    };

    for (let i = 0; i < notes.length; i++) {
      if (!plains[i]) continue;
      for (let j = i + 1; j < notes.length; j++) {
        if (!plains[j]) continue;
        if (_textSimilarityFast(plains[i], plains[j]) >= 0.8) {
          nUnion(i, j);
        }
      }
    }

    const groupsMap = new Map();
    for (let i = 0; i < notes.length; i++) {
      const r = nFind(i);
      if (!groupsMap.has(r)) groupsMap.set(r, []);
      groupsMap.get(r).push(notes[i]);
    }

    let gIdx = 0;
    for (const grpNotes of groupsMap.values()) {
      if (grpNotes.length < 2) continue;
      gIdx++;
      noteGroups.push({
        id: `dup-note-${ann.id || ai}-${gIdx}`,
        annId: ann.id || null,
        page: Number(ann.page) || 1,
        highlightedText: ann.highlighted_text || '',
        notes: grpNotes,
      });
    }
  }

  noteGroups.sort((a, b) => a.page - b.page || a.id.localeCompare(b.id));
  return { highlightGroups, noteGroups };
}

// ───────────────────────────────────────────────────────────────────────────
// 8. HIERARCHICAL ANTI-TOC MATCHER, PARAGRAPH ANCHORING & DIAGNOSTICS
// ───────────────────────────────────────────────────────────────────────────

function _truncateDiagSnippet(str, maxLen = 120) {
  const clean = String(str || '').replace(/\u00ad/g, '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function _getStreamDiagnosticsContext(stream, pageFrom, pageTo) {
  if (!stream || !Array.isArray(stream.pageOrder) || !stream.pageOrder.length) {
    return {
      scopePages: [pageFrom || 0, pageTo || 0],
      hadOcrPages: 0,
      hasScopeText: false,
      isScopeRestricted: false,
    };
  }
  const minAvail = stream.pageOrder[0];
  const maxAvail = stream.pageOrder[stream.pageOrder.length - 1];
  const from = typeof pageFrom === 'number' && Number.isFinite(pageFrom) ? pageFrom : minAvail;
  const to = typeof pageTo === 'number' && Number.isFinite(pageTo) ? pageTo : maxAvail;

  let hadOcrPages = 0;
  let hasScopeText = false;
  for (const p of stream.pageOrder) {
    if (p < from || p > to) continue;
    const info = stream.pages.get(p);
    if (!info) continue;
    if (!hasScopeText && info.rawEnd > info.rawStart && stream.rawText.slice(info.rawStart, info.rawEnd).trim().length > 0) {
      hasScopeText = true;
    }
    if (Array.isArray(info.tokens) && info.tokens.some(t => t && t.isOcr)) {
      hadOcrPages++;
    }
  }

  return {
    scopePages: [from, to],
    hadOcrPages,
    hasScopeText,
    isScopeRestricted: from > minAvail || to < maxAvail,
  };
}

function _spanHasOcrOrBreakArtifact(stream, rawStart, rawEnd, queryText) {
  if (!stream) return false;
  const rawSlice = stream.rawText.slice(rawStart, rawEnd);
  if (rawSlice.includes('\u00ad')) return true;

  const end = Math.min(stream.charMap.length, rawEnd);
  for (let i = Math.max(0, rawStart); i < end; i++) {
    const cm = stream.charMap[i];
    if (!cm) continue;
    const pg = stream.pages.get(cm.pageNum);
    const tok = pg?.tokens?.[cm.tokenIdx];
    if (tok?.isOcr) return true;
  }

  // Check if OCR/PDF split a word across a whitespace break (e.g. "obli gation" vs "obligation")
  const qWords = _normalizeStringForAlnum(queryText || '').split(' ').filter(Boolean);
  const mWords = _normalizeStringForAlnum(rawSlice).split(' ').filter(Boolean);
  if (qWords.length > 0 && mWords.length > 1) {
    const qSet = new Set(qWords);
    for (let k = 0; k < mWords.length - 1; k++) {
      const joined = mWords[k] + mWords[k + 1];
      if (joined.length >= 5 && qSet.has(joined) && !qSet.has(mWords[k])) {
        return true;
      }
    }
  }
  return false;
}

function _findClosestPartialMatchInRange(stream, queryText, rawMin, rawMax) {
  const qAlnum = _normalizeStringForAlnum(queryText || '');
  if (!qAlnum || !stream?.alnumWords?.length) return null;
  const qWords = qAlnum.split(' ').filter(Boolean);
  const M = qWords.length;
  if (!M) return null;

  const allWords = stream.alnumWords;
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

  const MAX_STARTS = M >= 15 ? 160 : 599;
  const minL = Math.max(1, M - 2);
  const maxL = Math.min(winWords.length, M + 2);

  const contentWords = qWords.filter(w => w.length >= 3 && !MATCH_STOP_WORDS.has(w));
  const anchorWords = contentWords.length ? contentWords : qWords;
  const qWordFreq = new Map();
  for (const w of qWords) qWordFreq.set(w, (qWordFreq.get(w) || 0) + 1);
  const contentFreq = new Map();
  for (const w of contentWords) contentFreq.set(w, (contentFreq.get(w) || 0) + 1);

  // Rank candidate starts across the entire window using O(W) sliding-window overlap (capped < 600)
  let candidateStarts = _selectTopSlidingCandidateStarts(
    winWords,
    qWordFreq,
    contentFreq,
    Math.max(1, maxL),
    MAX_STARTS,
    0
  );

  // Fallback to prefix-3 anchors when zero exact word hits exist
  if (!candidateStarts.length) {
    const qPrefixes = new Set(anchorWords.filter(w => w.length >= 3).map(w => w.slice(0, 3)));
    const seenStarts = new Set();
    for (let wi = 0; wi < winWords.length && candidateStarts.length < MAX_STARTS; wi++) {
      const w = winWords[wi].word;
      if (w.length >= 3 && qPrefixes.has(w.slice(0, 3))) {
        for (let off = 0; off <= Math.min(M, 2); off++) {
          const s = wi - off;
          if (s >= 0 && !seenStarts.has(s)) {
            seenStarts.add(s);
            candidateStarts.push(s);
            if (candidateStarts.length >= MAX_STARTS) break;
          }
        }
      }
    }
  }

  if (!candidateStarts.length) return null;

  let best = null;
  let bestStartIdx = -1;

  const evalCandidate = (sIdx, L) => {
    const eIdx = sIdx + L;
    if (eIdx > winWords.length) return;

    const exactMatched = _countExactMultisetOverlap(qWordFreq, winWords, sIdx, eIdx);
    const exactOverlap = exactMatched / M;
    if (exactOverlap < 0.20 && best !== null) return;

    const candWords = [];
    for (let k = sIdx; k < eIdx; k++) candWords.push(winWords[k].word);
    const candStr = candWords.join(' ');

    const charSim = _textSimilarityFast(qAlnum, candStr);
    let matchedTokens = exactMatched;
    if (matchedTokens < M && M <= 20) {
      const candRem = new Map();
      for (const cw of candWords) candRem.set(cw, (candRem.get(cw) || 0) + 1);
      const unmatchedQ = [];
      for (let qi = 0; qi < M; qi++) {
        const qw = qWords[qi];
        const rem = candRem.get(qw) || 0;
        if (rem > 0) candRem.set(qw, rem - 1);
        else unmatchedQ.push(qw);
      }
      const unmatchedC = [];
      for (const [cw, cnt] of candRem.entries()) {
        for (let c = 0; c < cnt; c++) unmatchedC.push(cw);
      }
      for (let ui = 0; ui < unmatchedQ.length; ui++) {
        const qw = unmatchedQ[ui];
        for (let ci = 0; ci < unmatchedC.length; ci++) {
          const cw = unmatchedC[ci];
          if (Math.abs(qw.length - cw.length) <= 2 && _stringSimilarity(qw, cw) >= 0.75) {
            matchedTokens++;
            break;
          }
        }
      }
    }

    const score = Math.round((0.6 * charSim + 0.4 * (matchedTokens / M)) * 1000) / 1000;
    const isStartAligned = qWordFreq.has(winWords[sIdx].word);
    const bestStartAligned = bestStartIdx >= 0 && qWordFreq.has(winWords[bestStartIdx].word);
    if (!best || score > best.score || (score === best.score && isStartAligned && !bestStartAligned)) {
      const rawStart = winWords[sIdx].rawStart;
      const rawEnd = winWords[eIdx - 1].rawEnd;
      bestStartIdx = sIdx;
      best = {
        rawStart,
        rawEnd,
        score,
        page: _getPageAtRawPos(stream, rawStart),
        snippet: _truncateDiagSnippet(stream.rawText.slice(rawStart, rawEnd), 120),
      };
    }
  };

  for (let si = 0; si < candidateStarts.length; si++) {
    const sIdx = candidateStarts[si];
    const maxEnd = Math.min(winWords.length, sIdx + maxL);
    if (sIdx + minL > winWords.length) continue;

    // Fast O(M) bag-of-words overlap pre-filter FIRST: if < 0.20 and we already have a best, skip!
    const upperExact = _countExactMultisetOverlap(qWordFreq, winWords, sIdx, maxEnd);
    if (upperExact / M < 0.20 && best !== null) continue;

    if (M >= 20) {
      evalCandidate(sIdx, Math.min(maxL, Math.max(minL, M)));
    } else {
      for (let L = minL; L <= maxL; L++) evalCandidate(sIdx, L);
    }
  }

  // Refine length & leading boundary alignment on the winning neighborhood for long queries
  if (M >= 20 && bestStartIdx >= 0) {
    for (let s = bestStartIdx; s <= Math.min(winWords.length - minL, bestStartIdx + 2); s++) {
      for (let L = minL; L <= maxL; L++) {
        evalCandidate(s, L);
      }
    }
  }

  return best;
}

function _buildMatchedDiagnostic(stream, hit, geo, queryText, diagCtx) {
  const snippet = _truncateDiagSnippet(stream.rawText.slice(hit.rawStart, hit.rawEnd), 120);
  const score = Math.round((hit.confidence || 0) * 1000) / 1000;
  if (hit.status === 'exact') {
    return {
      code: 'EXACT',
      reason: `Exact match on p. ${geo.page}.`,
      closestPage: geo.page,
      closestScore: score,
      closestSnippet: snippet,
      scopePages: diagCtx.scopePages,
      hadOcrPages: diagCtx.hadOcrPages,
    };
  }
  const pct = Math.round(score * 100);
  const isOcrBreak = _spanHasOcrOrBreakArtifact(stream, hit.rawStart, hit.rawEnd, queryText);
  if (isOcrBreak) {
    return {
      code: 'FUZZY_OCR_BREAK',
      reason: `Fuzzy match (${pct}%) on p. ${geo.page} due to OCR or line-break text artifacts.`,
      closestPage: geo.page,
      closestScore: score,
      closestSnippet: snippet,
      scopePages: diagCtx.scopePages,
      hadOcrPages: diagCtx.hadOcrPages,
    };
  }
  return {
    code: 'FUZZY_TOKEN_DIFF',
    reason: `Fuzzy match (${pct}%) on p. ${geo.page} with minor wording or punctuation differences from PDF text.`,
    closestPage: geo.page,
    closestScore: score,
    closestSnippet: snippet,
    scopePages: diagCtx.scopePages,
    hadOcrPages: diagCtx.hadOcrPages,
  };
}

function _buildUnmatchedDiagnostic({
  stream,
  diagCtx,
  kind,
  label,
  targetText,
  parentHeaderFound,
  parentHeaderPage,
  parentHeaderLabel,
  parentRejectedToc,
  windowStart,
  windowEnd,
  scopeRawStart,
  scopeRawEnd,
  headerCandidates,
  paragraphKey,
}) {
  const [pFrom, pTo] = diagCtx.scopePages;
  const scopeLabel = pFrom && pTo ? `pp. ${pFrom}–${pTo}` : 'the selected pages';
  const shortTarget = _truncateDiagSnippet(targetText || label || '', 65);

  if (!stream || !stream.rawText || !diagCtx.hasScopeText) {
    return {
      code: 'NO_TEXT_LAYER',
      reason: `No extractable text layer found in ${scopeLabel}. Run OCR on this PDF first.`,
      closestPage: null,
      closestScore: 0,
      closestSnippet: '',
      scopePages: diagCtx.scopePages,
      hadOcrPages: diagCtx.hadOcrPages,
    };
  }

  // Check NOT_IN_PAGE_SCOPE when user restricted pages and non-TOC target exists elsewhere in stream
  if (diagCtx.isScopeRestricted) {
    let outsideHit = null;
    const queries = kind === 'header' && Array.isArray(headerCandidates) && headerCandidates.length
      ? headerCandidates
      : [targetText].filter(Boolean);
    const isNonTocHit = (h) => {
      if (!h) return false;
      if (kind !== 'header') return true;
      const near = stream.rawText.slice(h.rawStart, Math.min(stream.rawText.length, h.rawEnd + 140));
      return !/(?:\.\s*){4,}|…{2,}/.test(near);
    };
    for (const q of queries) {
      if (scopeRawStart > 0) {
        const cand = _matchFourStages(stream, q, 0, scopeRawStart);
        if (isNonTocHit(cand)) outsideHit = cand;
      }
      if (!outsideHit && scopeRawEnd < stream.rawText.length) {
        const cand = _matchFourStages(stream, q, scopeRawEnd, stream.rawText.length);
        if (isNonTocHit(cand)) outsideHit = cand;
      }
      if (outsideHit) break;
    }
    if (outsideHit) {
      const foundPage = _getPageAtRawPos(stream, outsideHit.rawStart);
      const outSnippet = _truncateDiagSnippet(stream.rawText.slice(outsideHit.rawStart, outsideHit.rawEnd), 120);
      return {
        code: 'NOT_IN_PAGE_SCOPE',
        reason: `Found "${label || shortTarget}" on p. ${foundPage}, which is outside the selected page scope (${scopeLabel}).`,
        closestPage: foundPage,
        closestScore: Math.round((outsideHit.confidence || 0) * 1000) / 1000,
        closestSnippet: outSnippet,
        scopePages: diagCtx.scopePages,
        hadOcrPages: diagCtx.hadOcrPages,
      };
    }
  }

  // Check REJECTED_TOC_ONLY for headers (or paragraphs whose parent header only existed in TOC)
  if (parentRejectedToc) {
    const tocPage = _getPageAtRawPos(stream, parentRejectedToc.rawStart);
    const tocSnippet = _truncateDiagSnippet(
      stream.rawText.slice(parentRejectedToc.rawStart, Math.min(stream.rawText.length, parentRejectedToc.rawEnd + 80)),
      120
    );
    return {
      code: 'REJECTED_TOC_ONLY',
      reason: `Only found "${parentHeaderLabel || label}" in a Table of Contents entry on p. ${tocPage}; no codal body text matched in ${scopeLabel}.`,
      closestPage: tocPage,
      closestScore: 0,
      closestSnippet: tocSnippet,
      scopePages: diagCtx.scopePages,
      hadOcrPages: diagCtx.hadOcrPages,
    };
  }

  // Check HEADER_FOUND_PHRASE_MISSING for phrase or paragraph whose parent header WAS anchored
  if ((kind === 'phrase' || kind === 'paragraph') && parentHeaderFound) {
    const partial = _findClosestPartialMatchInRange(stream, targetText, windowStart, windowEnd);
    const pct = partial ? Math.round(partial.score * 100) : 0;
    const hdrName = parentHeaderLabel || 'parent provision';
    const pgPart = parentHeaderPage ? ` on p. ${parentHeaderPage}` : '';
    const reason = kind === 'paragraph'
      ? `Found ${hdrName}${pgPart}, but paragraph (${paragraphKey || '?'}) was not found inside ${hdrName}${partial && pct >= 20 ? ` (closest text reached ${pct}% similarity)` : ''}.`
      : (partial && pct >= 15
        ? `Found ${hdrName}${pgPart}, but target phrase "${shortTarget}" only reached ${pct}% similarity inside ${hdrName}.`
        : `Found ${hdrName}${pgPart}, but target phrase "${shortTarget}" was not found inside ${hdrName}.`);
    return {
      code: 'HEADER_FOUND_PHRASE_MISSING',
      reason,
      closestPage: partial?.page ?? parentHeaderPage ?? null,
      closestScore: partial?.score ?? 0,
      closestSnippet: partial?.snippet ?? '',
      scopePages: diagCtx.scopePages,
      hadOcrPages: diagCtx.hadOcrPages,
    };
  }

  // Default: PROVISION_NOT_FOUND
  const partial = _findClosestPartialMatchInRange(stream, targetText || label, scopeRawStart, scopeRawEnd);
  const pct = partial ? Math.round(partial.score * 100) : 0;
  const closestNote = partial && pct >= 25 && partial.page
    ? ` (closest text on p. ${partial.page} at ${pct}% similarity)`
    : '';
  return {
    code: 'PROVISION_NOT_FOUND',
    reason: `Provision "${label || shortTarget}" was not found in ${scopeLabel}${closestNote}.`,
    closestPage: partial?.page ?? null,
    closestScore: partial?.score ?? 0,
    closestSnippet: partial?.snippet ?? '',
    scopePages: diagCtx.scopePages,
    hadOcrPages: diagCtx.hadOcrPages,
  };
}

export function formatDiagnosticDebugText(items, context = {}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : (items ? [items] : []);
  const lines = ['Auto-Annotate Match Diagnostics'];
  if (context?.pdfName) lines.push(`PDF: ${context.pdfName}`);
  if (context?.sourceFolderName) lines.push(`Source Folder: ${context.sourceFolderName}`);
  if (context?.pageScope) {
    lines.push(`Page Scope: ${context.pageScope}`);
  } else if (list[0]?.diagnostic?.scopePages?.length === 2) {
    lines.push(`Page Scope: pp. ${list[0].diagnostic.scopePages[0]}-${list[0].diagnostic.scopePages[1]}`);
  }
  lines.push(`Items: ${list.length}`);
  lines.push('');

  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    const d = it.diagnostic || {};
    const statusStr = String(it.status || 'unknown').toUpperCase();
    const codeStr = d.code || statusStr;
    const pageStr = it.page ? `p. ${it.page}` : 'unmatched';
    const pctStr = typeof it.confidence === 'number' && it.confidence > 0
      ? ` (${Math.round(it.confidence * 100)}%)`
      : '';
    lines.push(`${i + 1}. [${codeStr}] ${it.label || it.key || 'Item'} (${it.kind || 'item'}) - ${pageStr}${pctStr}`);
    if (it.targetText) {
      lines.push(`   Target: ${_truncateDiagSnippet(it.targetText, 160)}`);
    }
    if (it.matchedText) {
      lines.push(`   Matched: ${_truncateDiagSnippet(it.matchedText, 160)}`);
    }
    if (d.reason) {
      lines.push(`   Reason: ${d.reason}`);
    }
    if (d.closestPage || d.closestSnippet) {
      const cPct = typeof d.closestScore === 'number' ? `${Math.round(d.closestScore * 100)}%` : '0%';
      lines.push(`   Closest: p. ${d.closestPage ?? '?'} (${cPct}) ${d.closestSnippet ? `"${d.closestSnippet}"` : ''}`.trimEnd());
    }
    if (Array.isArray(d.scopePages) && d.scopePages.length === 2) {
      lines.push(`   Scope: pp. ${d.scopePages[0]}-${d.scopePages[1]} | OCR pages: ${d.hadOcrPages || 0}`);
    }
  }

  return lines.join('\n').trim();
}

function _findNextProvisionBoundary(stream, fromRawPos, maxRawEnd) {
  const capEnd = Math.min(maxRawEnd, fromRawPos + 24000);
  if (capEnd <= fromRawPos) return fromRawPos;
  const slice = stream.rawText.slice(fromRawPos, capEnd);
  // Look for a subsequent provision header starting on a new line
  const nextProvRe = /\n[ \t]*(?:Art\.?|Article|Sec\.?|Section|Rule)\s+\d+[A-Za-z\-]*\s*[\.\—\–\-]/i;
  const m = nextProvRe.exec(slice);
  if (m && m.index > 10) {
    return fromRawPos + m.index;
  }
  return capEnd;
}

function _findProseParagraphSpan(winRaw, paragraphIndex) {
  if (!winRaw || paragraphIndex < 1) return null;

  // 1. Prefer blank-line-separated paragraphs (`\n\s*\n`)
  const blocks = [];
  const blankRe = /\n[ \t]*\n+/g;
  let lastEnd = 0;
  let m;
  while ((m = blankRe.exec(winRaw)) !== null) {
    const seg = winRaw.slice(lastEnd, m.index);
    const trimmed = seg.trim();
    if (trimmed) {
      const leadWs = seg.indexOf(trimmed[0]);
      blocks.push({ start: lastEnd + leadWs, end: lastEnd + leadWs + trimmed.length });
    }
    lastEnd = m.index + m[0].length;
  }
  const tailSeg = winRaw.slice(lastEnd);
  const tailTrim = tailSeg.trim();
  if (tailTrim) {
    const leadWs = tailSeg.indexOf(tailTrim[0]);
    blocks.push({ start: lastEnd + leadWs, end: lastEnd + leadWs + tailTrim.length });
  }

  if (blocks.length >= paragraphIndex) {
    return blocks[paragraphIndex - 1];
  }

  // 2. Fallback: newline-separated paragraph lines where a previous line ended a sentence (`.`, `;`, `:`)
  const lineBlocks = [];
  const lineRe = /[^\n]+/g;
  let curStart = -1;
  let curEnd = -1;
  let prevEndedSentence = true;
  let lm;
  while ((lm = lineRe.exec(winRaw)) !== null) {
    const rawLine = lm[0];
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const leadWs = rawLine.indexOf(trimmed[0]);
    const lStart = lm.index + leadWs;
    const lEnd = lStart + trimmed.length;
    if (curStart === -1 || (prevEndedSentence && /^[A-Z(“"]/.test(trimmed))) {
      if (curStart !== -1) lineBlocks.push({ start: curStart, end: curEnd });
      curStart = lStart;
      curEnd = lEnd;
    } else {
      curEnd = lEnd;
    }
    prevEndedSentence = /[.?!;:]["”)]?$/.test(trimmed);
  }
  if (curStart !== -1) lineBlocks.push({ start: curStart, end: curEnd });

  if (lineBlocks.length >= paragraphIndex) {
    return lineBlocks[paragraphIndex - 1];
  }
  return null;
}

function _findParagraphSpanInWindow(stream, winStart, winEnd, paragraphKey, opts = {}) {
  if (!stream || !paragraphKey || winEnd <= winStart) return null;
  const winRaw = stream.rawText.slice(winStart, winEnd);
  const escKey = _escapeRegexChars(paragraphKey);

  const patterns = [
    new RegExp(`(?:^|[\\n:;])[ \\t]*(\\(\\s*${escKey}\\s*\\)\\s+)`, 'i'),
    new RegExp(`(?:^|[\\s:;\\)])(\\(\\s*${escKey}\\s*\\)\\s+)`, 'i'),
    new RegExp(`(?:^|\\n)[ \\t]*((?:${escKey}[\\.\\)]|\\[${escKey}\\])\\s+)`, 'i'),
  ];

  let relStart = -1;
  let markerLen = 0;
  for (const re of patterns) {
    const m = re.exec(winRaw);
    if (m && m[1]) {
      relStart = m.index + m[0].indexOf(m[1]);
      markerLen = m[1].length;
      break;
    }
  }
  if (relStart < 0) {
    // Constitutional unnumbered prose paragraph fallback (e.g. `Art. XIII, Sec. 3, pars. 3 & 4`)
    if (opts?.allowProseParagraphIndex && /^\d{1,2}$/.test(String(paragraphKey))) {
      const idx = parseInt(String(paragraphKey), 10);
      const blk = _findProseParagraphSpan(winRaw, idx);
      if (blk && blk.end > blk.start) {
        return {
          rawStart: winStart + blk.start,
          rawEnd: winStart + blk.end,
          confidence: 0.92,
          status: 'exact',
        };
      }
    }
    return null;
  }

  const afterMarker = winRaw.slice(relStart + markerLen, Math.min(winRaw.length, relStart + 900));
  const nextStopRe = /\n[ \t]*(?:\(\s*(?:\d{1,2}[A-Za-z]?|[A-Za-z])\s*\)|(?:\d{1,2}|[A-Za-z])[\.\)]\s+|(?:Art\.?|Article|Sec\.?|Section|Rule)\s+\d+)|\n[ \t]*\n/i;
  const stopMatch = nextStopRe.exec(afterMarker);
  let relEnd = stopMatch
    ? relStart + markerLen + stopMatch.index
    : Math.min(winRaw.length, relStart + markerLen + afterMarker.length);

  while (relEnd > relStart && /\s/.test(winRaw[relEnd - 1])) {
    relEnd--;
  }
  if (relEnd <= relStart) return null;

  return {
    rawStart: winStart + relStart,
    rawEnd: winStart + relEnd,
    confidence: 0.98,
    status: 'exact',
  };
}

function _findRomanArticleRegion(stream, roman, scopeRawStart, scopeRawEnd, cacheMap = null) {
  if (!stream || !stream.rawText || !roman) return null;
  const targetUpper = String(roman).toUpperCase();
  if (cacheMap && cacheMap.has(targetUpper)) {
    return cacheMap.get(targetUpper);
  }

  const slice = stream.rawText.slice(scopeRawStart, scopeRawEnd);
  const artRe = new RegExp(
    `(?:^|\\n)[ \\t]*(?:ARTICLE|ART\\.?)[ \\t]+(${ROMAN_ARTICLE_SRC})(?![A-Za-z0-9])`,
    'gi'
  );
  const headers = [];
  let m;
  while ((m = artRe.exec(slice)) !== null) {
    const rawStart = scopeRawStart + m.index + (m[0].startsWith('\n') ? 1 : 0);
    const rawEnd = scopeRawStart + m.index + m[0].length;
    const after = stream.rawText.slice(rawStart, Math.min(stream.rawText.length, rawEnd + 160));
    // Anti-TOC: skip dotted leaders or dense consecutive ARTICLE entries
    if (/(?:\.\s*){4,}|…{2,}/.test(after)) continue;
    const afterBody = stream.rawText.slice(rawEnd, Math.min(stream.rawText.length, rawEnd + 110));
    if (new RegExp(`(?:^|\\n)[ \\t]*(?:ARTICLE|ART\\.?)[ \\t]+${ROMAN_ARTICLE_SRC}(?![A-Za-z0-9])`, 'i').test(afterBody)) {
      continue;
    }
    headers.push({ roman: String(m[1]).toUpperCase(), rawStart, rawEnd });
  }

  let region = null;
  const matchIdx = headers.findIndex(h => h.roman === targetUpper);
  if (matchIdx >= 0) {
    const artStart = headers[matchIdx].rawStart;
    let artEnd = scopeRawEnd;
    for (let j = matchIdx + 1; j < headers.length; j++) {
      if (headers[j].roman !== targetUpper && headers[j].rawStart > artStart) {
        artEnd = headers[j].rawStart;
        break;
      }
    }
    region = { rawStart: artStart, rawEnd: artEnd };
  }

  if (cacheMap) cacheMap.set(targetUpper, region);
  return region;
}

function _findSuggestedPdfForStatute(statute, libraryPdfs) {
  if (!statute || !statute.id || !Array.isArray(libraryPdfs) || !libraryPdfs.length) {
    return { suggestedPdfId: null, suggestedPdfName: null };
  }
  const matches = libraryPdfs.filter(p => {
    if (!p || !p.name) return false;
    const det = detectStatuteFromPdfName(p.name);
    return det && det.id === statute.id;
  });
  if (!matches.length) {
    return { suggestedPdfId: null, suggestedPdfName: null };
  }
  const best = matches.find(p => !p.linked_pdf_id) || matches[0];
  const trueId = canonicalPdfId(best, libraryPdfs) || best.id || null;
  const canonicalRec = libraryPdfs.find(p => p && p.id === trueId) || best;
  return {
    suggestedPdfId: trueId,
    suggestedPdfName: canonicalRec?.name || best.name || null,
  };
}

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
  for (let pri = 0; pri < Math.min(2, (section.paragraphs || []).length); pri++) {
    if (section.paragraphs[pri].targetText && section.paragraphs[pri].targetText.length > 6) {
      refParts.push(section.paragraphs[pri].targetText);
    }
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

  const prosePenalty = cand.isInlineProseRef ? -80 : 0;

  const totalScore = bodyScore + tocPenalty + prosePenalty + specificityBonus + orderBonus + ruleBonus + proximityBonus + (cand.confidence || 0) * 5;
  return { totalScore, bodyScore, tocPenalty };
}

function _isInlineProseCitation(stream, rawStart, rawEnd) {
  const lineStart = Math.max(0, stream.rawText.lastIndexOf('\n', rawStart - 1) + 1);
  const beforeSameLine = stream.rawText.slice(lineStart, rawStart);
  const afterText = stream.rawText.slice(rawEnd, Math.min(stream.rawText.length, rawEnd + 40));

  if (/(?:in accordance with|under|pursuant to|provided in|contemplated by|refer(?:ring)? to|see|of|in|by)\s*$/i.test(beforeSameLine)) {
    return true;
  }
  if (/[a-z]\s*$/i.test(beforeSameLine) && beforeSameLine.trim().length > 0 && !/^\s*[\.\:\—\–\-]\s*[A-Z]/.test(afterText)) {
    return true;
  }
  if (!/^\s*[\.\:\—\–\-]/.test(afterText) && /^\s*(?:of\s+this|hereof|thereof|above|below|and\b|or\b|provides?|requires?|states?|applies|governs?)/i.test(afterText)) {
    return true;
  }
  return false;
}

function _collectHeaderCandidatesInStream(section, stream, scopeRawStart, scopeRawEnd) {
  const candidates = section.headerAnchorCandidates || [];
  if (!candidates.length) return [];

  const collected = [];
  const addHit = (hit, isNumberOnly, candIdx) => {
    const trimmedEnd = _trimHeaderSpanEnd(stream, hit.rawStart, hit.rawEnd);
    const isInlineProseRef = Boolean(isNumberOnly && _isInlineProseCitation(stream, hit.rawStart, hit.rawEnd));
    // Deduplicate hits overlapping within 35 chars, keeping the more specific / higher-confidence / non-inline hit
    const existing = collected.find(c => Math.abs(c.rawStart - hit.rawStart) <= 35);
    if (existing) {
      const replacesInline = existing.isInlineProseRef && !isInlineProseRef;
      const upgradesSpecificity = (existing.isNumberOnly && !isNumberOnly) || (!existing.isNumberOnly && !isNumberOnly && hit.confidence > existing.confidence);
      if (replacesInline || (upgradesSpecificity && !isInlineProseRef)) {
        existing.rawStart = hit.rawStart;
        existing.rawEnd = trimmedEnd;
        existing.confidence = hit.confidence;
        existing.status = hit.status;
        existing.isNumberOnly = isNumberOnly;
        existing.isInlineProseRef = isInlineProseRef;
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
      isInlineProseRef,
      candIdx,
    });
  };

  for (let ci = 0; ci < candidates.length; ci++) {
    const candStr = candidates[ci];
    const isNumberOnly = /^(?:Sec\.?|Section|Art\.?|Article|Par\.?|Paragraph|Rule)\s+\d+[A-Za-z\-]*\.?$/i.test(candStr.trim());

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

function _locateProvisionWindow(parentProvision, stream, scopeRawStart, scopeRawEnd, ctx, cacheMap, romanRegionCache = null) {
  if (!parentProvision || !parentProvision.num) {
    return { hit: null, rejectedToc: null, windowStart: scopeRawStart, windowEnd: scopeRawEnd, headerCandidates: [] };
  }
  const romanKey = parentProvision.parentArticleRoman ? `${String(parentProvision.parentArticleRoman).toUpperCase()}:` : '';
  const cacheKey = `${romanKey}${parentProvision.kind}:${String(parentProvision.num).toLowerCase()}`;
  if (cacheMap && cacheMap.has(cacheKey)) {
    return cacheMap.get(cacheKey);
  }

  let searchStart = scopeRawStart;
  let searchEnd = scopeRawEnd;
  if (parentProvision.parentArticleRoman) {
    const reg = _findRomanArticleRegion(stream, parentProvision.parentArticleRoman, scopeRawStart, scopeRawEnd, romanRegionCache);
    if (reg) {
      searchStart = reg.rawStart;
      searchEnd = reg.rawEnd;
    }
  }

  const shortLabel = parentProvision.parentArticleRoman
    ? `Art. ${parentProvision.parentArticleRoman}, ${_formatProvisionShortLabel(parentProvision.kind, parentProvision.num)}`
    : _formatProvisionShortLabel(parentProvision.kind, parentProvision.num);
  const synthSecNum = { kind: parentProvision.kind, num: parentProvision.num, rawLabel: shortLabel };
  if (parentProvision.parentArticleRoman) {
    synthSecNum.parentArticleRoman = parentProvision.parentArticleRoman;
  }
  const synthSec = {
    sectionHeading: `${shortLabel}.`,
    sectionNumber: synthSecNum,
    sectionTitle: '',
    codalQuote: '',
    phrases: [],
    paragraphs: [],
    headerAnchorCandidates: [],
  };
  synthSec.headerAnchorCandidates = _buildHeaderAnchorCandidates(synthSec, '');

  const candidates = _collectHeaderCandidatesInStream(synthSec, stream, searchStart, searchEnd);
  let bestCand = null;
  let bestEval = null;
  for (const cand of candidates) {
    const ev = _scoreHeaderCandidate(cand, synthSec, stream, ctx);
    if (!bestEval || ev.totalScore > bestEval.totalScore) {
      bestCand = cand;
      bestEval = ev;
    }
  }

  let rejectedToc = null;
  if (bestCand && bestEval && bestEval.tocPenalty <= -50 && bestEval.bodyScore < 20) {
    rejectedToc = bestCand;
    bestCand = null;
  }

  const result = {
    hit: bestCand,
    rejectedToc,
    windowStart: bestCand ? bestCand.rawEnd : searchStart,
    windowEnd: bestCand ? _findNextProvisionBoundary(stream, bestCand.rawEnd, searchEnd) : searchEnd,
    headerCandidates: synthSec.headerAnchorCandidates,
    label: shortLabel,
  };
  if (cacheMap) cacheMap.set(cacheKey, result);
  return result;
}

export function matchCodalSectionsToPdf(parsed, stream, opts = {}) {
  const sectionsInput = Array.isArray(parsed?.sections) ? parsed.sections : [];
  const existingAnnotations = Array.isArray(opts?.existingAnnotations) ? opts.existingAnnotations : [];
  const measureTextRatio = typeof opts?.measureTextRatio === 'function'
    ? opts.measureTextRatio
    : createCanvasTextRatioMeasurer();
  const combineNotes = Boolean(opts?.combineOverviewAndPermutations);
  const sourceFolderId = opts?.sourceFolderId ? String(opts.sourceFolderId) : '';
  const smartResync = Boolean(opts?.smartResync);
  const targetStatute = opts?.targetPdfName ? detectStatuteFromPdfName(opts.targetPdfName) : null;
  const libraryPdfs = Array.isArray(opts?.libraryPdfs) ? opts.libraryPdfs : [];
  const diagCtx = _getStreamDiagnosticsContext(stream, opts.pageFrom, opts.pageTo);

  if (!stream || !stream.rawText) {
    const noTextDiag = (label, targetText) => ({
      code: 'NO_TEXT_LAYER',
      reason: `No extractable text layer found for "${label || _truncateDiagSnippet(targetText, 50)}". Run OCR on this PDF first.`,
      closestPage: null,
      closestScore: 0,
      closestSnippet: '',
      scopePages: diagCtx.scopePages,
      hadOcrPages: diagCtx.hadOcrPages,
    });

    const emptySections = sectionsInput.map((sec, sIdx) => {
      const secId = sec.id || `sec-${sIdx}`;
      const omitHeader = Boolean(sec.omitEmptyHeader);
      const headerLabel = sec.sectionNumber?.rawLabel || 'Section Header';
      const headerTarget = sec.headerAnchorCandidates?.[0] || sec.sectionHeading || '';
      const headerMatch = omitHeader
        ? null
        : {
            key: `${secId}:header`,
            kind: 'header',
            label: headerLabel,
            targetText: headerTarget,
            matchedText: '',
            status: 'unmatched',
            confidence: 0,
            page: null,
            pages: [],
            rects: [],
            isDuplicate: false,
            existingAnnId: null,
            duplicateReason: null,
            duplicateAction: 'create',
            sameFolderNoteCount: 0,
            similarityScore: 0,
            similarityLabel: null,
            mostSimilarNoteId: null,
            matchedAltNum: null,
            notesHtml: buildSectionNotePayloads(sec, { combineOverviewAndPermutations: combineNotes }),
            diagnostic: noTextDiag(headerLabel, headerTarget),
          };

      const paragraphMatches = (sec.paragraphs || []).map(par => ({
        key: `${secId}:par-${par.index}`,
        kind: 'paragraph',
        label: par.label || `Par. (${par.paragraphKey})`,
        parentProvision: par.parentProvision || null,
        paragraphKey: par.paragraphKey,
        targetText: par.targetText || `(${par.paragraphKey})`,
        matchedText: '',
        status: 'unmatched',
        confidence: 0,
        page: null,
        pages: [],
        rects: [],
        isDuplicate: false,
        existingAnnId: null,
        duplicateReason: null,
        duplicateAction: 'create',
        sameFolderNoteCount: 0,
        similarityScore: 0,
        similarityLabel: null,
        mostSimilarNoteId: null,
        notesHtml: par.commentaryMarkdown ? [renderCodalMarkdownToHtml(par.commentaryMarkdown)] : [],
        diagnostic: noTextDiag(par.label, par.targetText),
      }));

      const phraseMatches = (sec.phrases || []).map(ph => ({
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
        duplicateReason: null,
        duplicateAction: 'create',
        sameFolderNoteCount: 0,
        similarityScore: 0,
        similarityLabel: null,
        mostSimilarNoteId: null,
        notesHtml: ph.commentaryMarkdown ? [renderCodalMarkdownToHtml(ph.commentaryMarkdown)] : [],
        diagnostic: noTextDiag(`Phrase ${ph.index}`, ph.targetText),
      }));

      return { section: sec, headerMatch, paragraphMatches, phraseMatches };
    });

    let total = 0;
    for (const s of emptySections) {
      if (s.headerMatch && (s.section.headerAnchorCandidates?.length || s.section.sectionHeading)) total++;
      total += s.paragraphMatches.length;
      total += s.phraseMatches.length;
    }
    return {
      sections: emptySections,
      stats: { total, matched: 0, fuzzy: 0, duplicate: 0, unmatched: total, otherStatute: 0 },
    };
  }

  const { rawStart: scopeRawStart, rawEnd: scopeRawEnd } = _getScopeRawRange(stream, opts.pageFrom, opts.pageTo);
  const ruleInfo = _findRuleAnchorPositions(parsed, stream, scopeRawStart, scopeRawEnd);
  const romanRegionCache = new Map();

  // Pass 1: Anchor every section header using Anti-TOC Guard (with Roman Article scoping & altNums fallback)
  const headerRawMatches = [];
  const headerRejectedTocs = [];
  const sectionForeignFlags = [];
  const sectionRomanRegions = [];
  let prevSectionRawEnd = -1;

  for (let sIdx = 0; sIdx < sectionsInput.length; sIdx++) {
    const sec = sectionsInput[sIdx];
    const isForeignStatute = Boolean(targetStatute && sec.statute && sec.statute.id !== targetStatute.id);
    sectionForeignFlags.push(isForeignStatute);

    const romanReg = sec.sectionNumber?.parentArticleRoman
      ? _findRomanArticleRegion(stream, sec.sectionNumber.parentArticleRoman, scopeRawStart, scopeRawEnd, romanRegionCache)
      : null;
    sectionRomanRegions.push(romanReg);

    const hasHeader = Boolean(sec.headerAnchorCandidates && sec.headerAnchorCandidates.length > 0);
    if (!hasHeader || isForeignStatute) {
      headerRawMatches.push(null);
      headerRejectedTocs.push(null);
      continue;
    }

    const secScopeStart = romanReg ? romanReg.rawStart : scopeRawStart;
    const secScopeEnd = romanReg ? romanReg.rawEnd : scopeRawEnd;

    const expectsBody = Boolean(
      (sec.codalQuote && sec.codalQuote.length > 20) ||
      (sec.phrases && sec.phrases.length > 0) ||
      (sec.paragraphs && sec.paragraphs.length > 0)
    );

    const matchSectionHeaderInScope = (targetSec) => {
      const candidates = _collectHeaderCandidatesInStream(targetSec, stream, secScopeStart, secScopeEnd);
      let bCand = null;
      let bEval = null;
      for (const cand of candidates) {
        const ev = _scoreHeaderCandidate(cand, targetSec, stream, {
          prevSectionRawEnd,
          ruleInfo,
          curPage: opts.curPage,
        });
        if (!bEval || ev.totalScore > bEval.totalScore) {
          bCand = cand;
          bEval = ev;
        }
      }
      let rejToc = null;
      if (bCand && bEval && bEval.tocPenalty <= -50 && bEval.bodyScore < 20 && expectsBody) {
        rejToc = bCand;
        bCand = null;
      } else if (bCand && bEval && bCand.isInlineProseRef && bEval.bodyScore < 25) {
        bCand = null;
      }
      return { bestCand: bCand, bestEval: bEval, rejectedToc: rejToc };
    };

    let { bestCand, bestEval, rejectedToc } = matchSectionHeaderInScope(sec);

    // Fallback to renumbered `altNums` if primary header misses, only fuzzy-matched, only matched bare number,
    // or had weak body overlap (e.g. `Section 6 (formerly Section 7). When Accused...` matching an older PDF
    // where Section 6 is a different topic and Section 7 holds the matching title + body).
    if (
      (!bestCand || bestCand.status !== 'exact' || bestCand.isNumberOnly || (bestEval && bestEval.bodyScore < 15)) &&
      Array.isArray(sec.sectionNumber?.altNums) &&
      sec.sectionNumber.altNums.length > 0
    ) {
      for (const altNum of sec.sectionNumber.altNums) {
        const altRawLabel = _formatProvisionShortLabel(sec.sectionNumber.kind, altNum);
        const altSec = {
          ...sec,
          sectionHeading: sec.sectionTitle ? `${altRawLabel}. ${sec.sectionTitle}` : `${altRawLabel}.`,
          sectionNumber: {
            ...sec.sectionNumber,
            num: altNum,
            rawLabel: altRawLabel,
            altNums: null,
          },
          headerAnchorCandidates: [],
        };
        altSec.headerAnchorCandidates = _buildHeaderAnchorCandidates(altSec, '');
        const altRes = matchSectionHeaderInScope(altSec);
        if (altRes.bestCand) {
          const curScore = bestEval?.totalScore ?? -Infinity;
          const altScore = altRes.bestEval?.totalScore ?? -Infinity;
          const shouldSwitch =
            !bestCand ||
            (bestCand.status !== 'exact' && altRes.bestCand.status === 'exact') ||
            (bestCand.isNumberOnly && !altRes.bestCand.isNumberOnly && altScore >= curScore - 5) ||
            (altScore > curScore + 12);
          if (shouldSwitch) {
            bestCand = { ...altRes.bestCand, matchedAltNum: altNum };
            bestEval = altRes.bestEval;
            rejectedToc = null;
            break;
          }
        }
      }
    }

    headerRawMatches.push(bestCand);
    headerRejectedTocs.push(rejectedToc);
    if (bestCand) {
      prevSectionRawEnd = bestCand.rawEnd;
    }
  }

  // Pass 2: Build section windows and match headers, paragraphs, and phrases
  const resultSections = [];
  const stats = { total: 0, matched: 0, fuzzy: 0, duplicate: 0, unmatched: 0, otherStatute: 0 };
  const provisionWindowCache = new Map();

  const countItem = (item) => {
    stats.total++;
    if (item.status === 'other_statute') {
      stats.otherStatute++;
    } else if (item.status === 'unmatched') {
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
    const hdrRejectedToc = headerRejectedTocs[sIdx];
    const isForeignStatute = sectionForeignFlags[sIdx];
    const romanReg = sectionRomanRegions[sIdx];
    const omitHeader = Boolean(sec.omitEmptyHeader);
    const hasHeader = !omitHeader && Boolean((sec.headerAnchorCandidates && sec.headerAnchorCandidates.length > 0) || sec.sectionHeading);

    const hdrLabel = sec.sectionNumber?.rawLabel || sec.sectionHeading || 'Section Header';
    const headerNotesHtml = buildSectionNotePayloads(sec, { combineOverviewAndPermutations: combineNotes });

    // Handle explicitly foreign statute sections cleanly without matching wrong PDF provisions
    if (isForeignStatute) {
      const suggested = _findSuggestedPdfForStatute(sec.statute, libraryPdfs);
      const otherStatuteInfo = {
        id: sec.statute.id,
        label: sec.statute.label,
        suggestedPdfId: suggested.suggestedPdfId,
        suggestedPdfName: suggested.suggestedPdfName,
      };
      const makeOtherStatuteDiag = (label) => ({
        code: 'OTHER_STATUTE',
        reason: `"${label}" belongs to ${sec.statute.label} (current target PDF is ${targetStatute.label}).`,
        closestPage: null,
        closestScore: 0,
        closestSnippet: '',
        scopePages: diagCtx.scopePages,
        hadOcrPages: diagCtx.hadOcrPages,
      });

      let headerMatch = null;
      if (!omitHeader) {
        const headerTarget = sec.headerAnchorCandidates?.[0] || sec.sectionHeading || '';
        headerMatch = {
          key: `${secId}:header`,
          kind: 'header',
          label: sec.sectionNumber?.rawLabel || 'Section Header',
          targetText: headerTarget,
          matchedText: '',
          status: 'other_statute',
          otherStatute: { ...otherStatuteInfo },
          _checked: false,
          confidence: 0,
          page: null,
          pages: [],
          rects: [],
          isDuplicate: false,
          existingAnnId: null,
          duplicateReason: null,
          duplicateAction: 'create',
          sameFolderNoteCount: 0,
          similarityScore: 0,
          similarityLabel: null,
          mostSimilarNoteId: null,
          matchedAltNum: null,
          windowStart: scopeRawStart,
          windowEnd: scopeRawEnd,
          notesHtml: headerNotesHtml,
          diagnostic: makeOtherStatuteDiag(hdrLabel),
        };
        if (hasHeader) countItem(headerMatch);
      }

      const paragraphMatches = (sec.paragraphs || []).map(par => {
        const notesHtml = par.commentaryMarkdown ? [renderCodalMarkdownToHtml(par.commentaryMarkdown)] : [];
        const item = {
          key: `${secId}:par-${par.index}`,
          kind: 'paragraph',
          label: par.label || `Par. (${par.paragraphKey})`,
          parentProvision: par.parentProvision || null,
          paragraphKey: par.paragraphKey,
          targetText: par.targetText || `(${par.paragraphKey})`,
          matchedText: '',
          status: 'other_statute',
          otherStatute: { ...otherStatuteInfo },
          _checked: false,
          confidence: 0,
          page: null,
          pages: [],
          rects: [],
          isDuplicate: false,
          existingAnnId: null,
          duplicateReason: null,
          duplicateAction: 'create',
          sameFolderNoteCount: 0,
          similarityScore: 0,
          similarityLabel: null,
          mostSimilarNoteId: null,
          windowStart: scopeRawStart,
          windowEnd: scopeRawEnd,
          notesHtml,
          diagnostic: makeOtherStatuteDiag(par.label || hdrLabel),
        };
        countItem(item);
        return item;
      });

      const phraseMatches = (sec.phrases || []).map(ph => {
        const notesHtml = ph.commentaryMarkdown ? [renderCodalMarkdownToHtml(ph.commentaryMarkdown)] : [];
        const item = {
          key: `${secId}:phrase-${ph.index}`,
          kind: 'phrase',
          label: `Phrase ${ph.index}`,
          targetText: ph.targetText,
          matchedText: '',
          status: 'other_statute',
          otherStatute: { ...otherStatuteInfo },
          _checked: false,
          confidence: 0,
          page: null,
          pages: [],
          rects: [],
          isDuplicate: false,
          existingAnnId: null,
          duplicateReason: null,
          duplicateAction: 'create',
          sameFolderNoteCount: 0,
          similarityScore: 0,
          similarityLabel: null,
          mostSimilarNoteId: null,
          windowStart: scopeRawStart,
          windowEnd: scopeRawEnd,
          notesHtml,
          diagnostic: makeOtherStatuteDiag(`Phrase ${ph.index}`),
        };
        countItem(item);
        return item;
      });

      resultSections.push({
        section: sec,
        headerMatch,
        paragraphMatches,
        phraseMatches,
      });
      continue;
    }

    // Determine sectionWindow = [headerMatch.rawEnd, nextSectionStartOrCap] (capped at +24,000 chars and Roman region end)
    let windowStart = romanReg ? romanReg.rawStart : scopeRawStart;
    let windowEnd = romanReg ? romanReg.rawEnd : scopeRawEnd;
    if (hdrHit) {
      windowStart = hdrHit.rawEnd;
      const capEnd = romanReg ? Math.min(romanReg.rawEnd, scopeRawEnd) : scopeRawEnd;
      let nextStart = Math.min(capEnd, windowStart + 24000);
      for (let j = sIdx + 1; j < headerRawMatches.length; j++) {
        const nextHit = headerRawMatches[j];
        if (nextHit && nextHit.rawStart > windowStart) {
          nextStart = Math.min(nextStart, nextHit.rawStart);
          break;
        }
      }
      windowEnd = Math.max(windowStart, nextStart);
    }

    const hdrPage = hdrHit ? _getPageAtRawPos(stream, hdrHit.rawStart) : null;

    // Build headerMatch item (null when section explicitly omits an empty header)
    let headerMatch = null;
    if (!omitHeader) {
      const headerTarget = sec.headerAnchorCandidates?.[0] || sec.sectionHeading || '';
      if (hdrHit) {
        const geo = _buildRectsForRawSpan(stream, hdrHit.rawStart, hdrHit.rawEnd, measureTextRatio);
        const matchedText = _cleanMatchedSnippet(stream.rawText, hdrHit.rawStart, hdrHit.rawEnd);
        const dup = _detectDuplicate(geo.rects, geo.pages, matchedText, existingAnnotations, {
          sourceFolderId,
          incomingNotesHtml: headerNotesHtml,
          smartResync,
        });
        const status = geo.rects.length ? hdrHit.status : 'unmatched';
        const diagnostic = status !== 'unmatched'
          ? _buildMatchedDiagnostic(stream, hdrHit, geo, headerTarget, diagCtx)
          : _buildUnmatchedDiagnostic({
              stream,
              diagCtx,
              kind: 'header',
              label: hdrLabel,
              targetText: headerTarget,
              parentHeaderFound: false,
              parentRejectedToc: hdrRejectedToc,
              scopeRawStart,
              scopeRawEnd,
              headerCandidates: sec.headerAnchorCandidates,
            });
        headerMatch = {
          key: `${secId}:header`,
          kind: 'header',
          label: sec.sectionNumber?.rawLabel || 'Section Header',
          targetText: headerTarget,
          matchedText,
          status,
          confidence: geo.rects.length ? hdrHit.confidence : 0,
          page: geo.page,
          pages: geo.pages,
          rects: geo.rects,
          isDuplicate: dup.isDuplicate,
          existingAnnId: dup.existingAnnId,
          duplicateReason: dup.duplicateReason,
          duplicateAction: dup.duplicateAction,
          sameFolderNoteCount: dup.sameFolderNoteCount,
          similarityScore: dup.similarityScore,
          similarityLabel: dup.similarityLabel,
          mostSimilarNoteId: dup.mostSimilarNoteId,
          matchedAltNum: hdrHit.matchedAltNum || null,
          windowStart,
          windowEnd,
          notesHtml: headerNotesHtml,
          diagnostic,
        };
      } else {
        headerMatch = {
          key: `${secId}:header`,
          kind: 'header',
          label: sec.sectionNumber?.rawLabel || 'Section Header',
          targetText: headerTarget,
          matchedText: '',
          status: 'unmatched',
          confidence: 0,
          page: null,
          pages: [],
          rects: [],
          isDuplicate: false,
          existingAnnId: null,
          duplicateReason: null,
          duplicateAction: 'create',
          sameFolderNoteCount: 0,
          similarityScore: 0,
          similarityLabel: null,
          mostSimilarNoteId: null,
          matchedAltNum: null,
          windowStart,
          windowEnd,
          notesHtml: headerNotesHtml,
          diagnostic: _buildUnmatchedDiagnostic({
            stream,
            diagCtx,
            kind: 'header',
            label: hdrLabel,
            targetText: headerTarget,
            parentHeaderFound: false,
            parentHeaderLabel: hdrLabel,
            parentRejectedToc: hdrRejectedToc,
            scopeRawStart,
            scopeRawEnd,
            headerCandidates: sec.headerAnchorCandidates,
          }),
        };
      }

      if (hasHeader) {
        countItem(headerMatch);
      }
    }

    // Match paragraph-targeted subheadings anchored inside their parent provision's PDF text window
    const paragraphMatches = [];
    for (const par of sec.paragraphs || []) {
      const notesHtml = par.commentaryMarkdown ? [renderCodalMarkdownToHtml(par.commentaryMarkdown)] : [];
      const parProv = par.parentProvision || (sec.sectionNumber && sec.sectionNumber.kind !== 'paragraph'
        ? (sec.sectionNumber.parentArticleRoman
            ? { kind: sec.sectionNumber.kind, num: sec.sectionNumber.num, parentArticleRoman: sec.sectionNumber.parentArticleRoman }
            : { kind: sec.sectionNumber.kind, num: sec.sectionNumber.num })
        : null);

      const sameAsSecProv = Boolean(
        parProv &&
        sec.sectionNumber &&
        parProv.kind === sec.sectionNumber.kind &&
        String(parProv.num).toLowerCase() === String(sec.sectionNumber.num).toLowerCase() &&
        (parProv.parentArticleRoman || null) === (sec.sectionNumber.parentArticleRoman || null)
      );

      let parWinStart = windowStart;
      let parWinEnd = windowEnd;
      let parentFound = false;
      let parentPage = hdrPage;
      let parentLabel = parProv
        ? (parProv.parentArticleRoman
            ? `Art. ${parProv.parentArticleRoman}, ${_formatProvisionShortLabel(parProv.kind, parProv.num)}`
            : _formatProvisionShortLabel(parProv.kind, parProv.num))
        : hdrLabel;
      let parentRejectedToc = null;
      let parentHeaderCandidates = sec.headerAnchorCandidates || [];

      if (sameAsSecProv && hdrHit) {
        parentFound = true;
        parWinStart = hdrHit.rawEnd;
        parWinEnd = Math.min(windowEnd, _findNextProvisionBoundary(stream, hdrHit.rawEnd, windowEnd));
      } else if (sameAsSecProv && hdrRejectedToc) {
        parentFound = false;
        parentRejectedToc = hdrRejectedToc;
      } else if (parProv) {
        const located = _locateProvisionWindow(
          parProv,
          stream,
          scopeRawStart,
          scopeRawEnd,
          { prevSectionRawEnd: -1, ruleInfo, curPage: opts.curPage },
          provisionWindowCache,
          romanRegionCache
        );
        parentFound = Boolean(located.hit);
        parentPage = located.hit ? _getPageAtRawPos(stream, located.hit.rawStart) : null;
        parentRejectedToc = located.rejectedToc;
        parentHeaderCandidates = located.headerCandidates;
        parWinStart = located.windowStart;
        parWinEnd = located.windowEnd;
      } else if (hdrHit) {
        parentFound = true;
        parWinStart = hdrHit.rawEnd;
        parWinEnd = Math.min(windowEnd, _findNextProvisionBoundary(stream, hdrHit.rawEnd, windowEnd));
      }

      let hit = null;
      if (parentFound && parWinEnd > parWinStart) {
        const hasQuotedClause = Boolean(
          par.targetText &&
          par.targetText.trim().length > (`(${par.paragraphKey})`.length + 2)
        );
        if (hasQuotedClause) {
          hit = _matchFourStages(stream, par.targetText, parWinStart, parWinEnd);
        }
        if (!hit) {
          hit = _findParagraphSpanInWindow(stream, parWinStart, parWinEnd, par.paragraphKey, {
            allowProseParagraphIndex: Boolean(parProv?.parentArticleRoman),
          });
        }
      }

      let item;
      if (hit) {
        const geo = _buildRectsForRawSpan(stream, hit.rawStart, hit.rawEnd, measureTextRatio, {
          skipMarginHeaders: Boolean(hit.bridgedPageBreak),
        });
        const matchedText = _cleanMatchedSnippet(stream.rawText, hit.rawStart, hit.rawEnd);
        const dup = _detectDuplicate(geo.rects, geo.pages, matchedText, existingAnnotations, {
          sourceFolderId,
          incomingNotesHtml: notesHtml,
          smartResync,
        });
        const status = geo.rects.length ? hit.status : 'unmatched';
        const diagnostic = status !== 'unmatched'
          ? _buildMatchedDiagnostic(stream, hit, geo, par.targetText || matchedText, diagCtx)
          : _buildUnmatchedDiagnostic({
              stream,
              diagCtx,
              kind: 'paragraph',
              label: par.label,
              targetText: par.targetText,
              parentHeaderFound: parentFound,
              parentHeaderPage: parentPage,
              parentHeaderLabel: parentLabel,
              parentRejectedToc,
              windowStart: parWinStart,
              windowEnd: parWinEnd,
              scopeRawStart,
              scopeRawEnd,
              headerCandidates: parentHeaderCandidates,
              paragraphKey: par.paragraphKey,
            });
        item = {
          key: `${secId}:par-${par.index}`,
          kind: 'paragraph',
          label: par.label || `Par. (${par.paragraphKey})`,
          parentProvision: parProv,
          paragraphKey: par.paragraphKey,
          targetText: par.targetText || `(${par.paragraphKey})`,
          matchedText,
          status,
          confidence: geo.rects.length ? hit.confidence : 0,
          page: geo.page,
          pages: geo.pages,
          rects: geo.rects,
          isDuplicate: dup.isDuplicate,
          existingAnnId: dup.existingAnnId,
          duplicateReason: dup.duplicateReason,
          duplicateAction: dup.duplicateAction,
          sameFolderNoteCount: dup.sameFolderNoteCount,
          similarityScore: dup.similarityScore,
          similarityLabel: dup.similarityLabel,
          mostSimilarNoteId: dup.mostSimilarNoteId,
          windowStart: parWinStart,
          windowEnd: parWinEnd,
          notesHtml,
          diagnostic,
        };
      } else {
        item = {
          key: `${secId}:par-${par.index}`,
          kind: 'paragraph',
          label: par.label || `Par. (${par.paragraphKey})`,
          parentProvision: parProv,
          paragraphKey: par.paragraphKey,
          targetText: par.targetText || `(${par.paragraphKey})`,
          matchedText: '',
          status: 'unmatched',
          confidence: 0,
          page: null,
          pages: [],
          rects: [],
          isDuplicate: false,
          existingAnnId: null,
          duplicateReason: null,
          duplicateAction: 'create',
          sameFolderNoteCount: 0,
          similarityScore: 0,
          similarityLabel: null,
          mostSimilarNoteId: null,
          windowStart: parWinStart,
          windowEnd: parWinEnd,
          notesHtml,
          diagnostic: _buildUnmatchedDiagnostic({
            stream,
            diagCtx,
            kind: 'paragraph',
            label: par.label || parentLabel,
            targetText: parentFound ? (par.targetText || `(${par.paragraphKey})`) : parentLabel,
            parentHeaderFound: parentFound,
            parentHeaderPage: parentPage,
            parentHeaderLabel: parentLabel,
            parentRejectedToc,
            windowStart: parWinStart,
            windowEnd: parWinEnd,
            scopeRawStart,
            scopeRawEnd,
            headerCandidates: parentHeaderCandidates,
            paragraphKey: par.paragraphKey,
          }),
        };
      }

      paragraphMatches.push(item);
      countItem(item);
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
        const geo = _buildRectsForRawSpan(stream, hit.rawStart, hit.rawEnd, measureTextRatio, {
          skipMarginHeaders: Boolean(hit.bridgedPageBreak),
        });
        const matchedText = _cleanMatchedSnippet(stream.rawText, hit.rawStart, hit.rawEnd);
        const dup = _detectDuplicate(geo.rects, geo.pages, matchedText, existingAnnotations, {
          sourceFolderId,
          incomingNotesHtml: notesHtml,
          smartResync,
        });
        const status = geo.rects.length ? hit.status : 'unmatched';
        const diagnostic = status !== 'unmatched'
          ? _buildMatchedDiagnostic(stream, hit, geo, ph.targetText, diagCtx)
          : _buildUnmatchedDiagnostic({
              stream,
              diagCtx,
              kind: 'phrase',
              label: `Phrase ${ph.index}`,
              targetText: ph.targetText,
              parentHeaderFound: Boolean(hdrHit),
              parentHeaderPage: hdrPage,
              parentHeaderLabel: hdrLabel,
              parentRejectedToc: hdrRejectedToc,
              windowStart,
              windowEnd,
              scopeRawStart,
              scopeRawEnd,
            });
        item = {
          key: `${secId}:phrase-${ph.index}`,
          kind: 'phrase',
          label: `Phrase ${ph.index}`,
          targetText: ph.targetText,
          matchedText,
          status,
          confidence: geo.rects.length ? hit.confidence : 0,
          page: geo.page,
          pages: geo.pages,
          rects: geo.rects,
          isDuplicate: dup.isDuplicate,
          existingAnnId: dup.existingAnnId,
          duplicateReason: dup.duplicateReason,
          duplicateAction: dup.duplicateAction,
          sameFolderNoteCount: dup.sameFolderNoteCount,
          similarityScore: dup.similarityScore,
          similarityLabel: dup.similarityLabel,
          mostSimilarNoteId: dup.mostSimilarNoteId,
          windowStart,
          windowEnd,
          notesHtml,
          diagnostic,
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
          duplicateReason: null,
          duplicateAction: 'create',
          sameFolderNoteCount: 0,
          similarityScore: 0,
          similarityLabel: null,
          mostSimilarNoteId: null,
          windowStart,
          windowEnd,
          notesHtml,
          diagnostic: _buildUnmatchedDiagnostic({
            stream,
            diagCtx,
            kind: 'phrase',
            label: `Phrase ${ph.index}`,
            targetText: ph.targetText,
            parentHeaderFound: Boolean(hdrHit),
            parentHeaderPage: hdrPage,
            parentHeaderLabel: hdrLabel,
            parentRejectedToc: hdrRejectedToc,
            windowStart,
            windowEnd,
            scopeRawStart,
            scopeRawEnd,
          }),
        };
      }

      phraseMatches.push(item);
      countItem(item);
    }

    resultSections.push({
      section: sec,
      headerMatch,
      paragraphMatches,
      phraseMatches,
    });
  }

  return { sections: resultSections, stats };
}

export function rematchSingleTarget(queryText, stream, opts = {}) {
  const cleanQuery = String(queryText || '').trim();
  const diagCtx = _getStreamDiagnosticsContext(stream, opts.pageFrom, opts.pageTo);

  const makeUnmatched = (diagnostic) => ({
    targetText: cleanQuery,
    matchedText: '',
    status: 'unmatched',
    confidence: 0,
    page: null,
    pages: [],
    rects: [],
    isDuplicate: false,
    existingAnnId: null,
    duplicateReason: null,
    duplicateAction: 'create',
    sameFolderNoteCount: 0,
    similarityScore: 0,
    similarityLabel: null,
    mostSimilarNoteId: null,
    diagnostic,
  });

  if (!cleanQuery || !stream || !stream.rawText || !diagCtx.hasScopeText) {
    return makeUnmatched({
      code: 'NO_TEXT_LAYER',
      reason: !cleanQuery
        ? 'Target text is empty.'
        : `No extractable text layer found in pp. ${diagCtx.scopePages[0]}–${diagCtx.scopePages[1]}. Run OCR on this PDF first.`,
      closestPage: null,
      closestScore: 0,
      closestSnippet: '',
      scopePages: diagCtx.scopePages,
      hadOcrPages: diagCtx.hadOcrPages,
    });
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

  const wStart = hasWindow ? Math.max(scopeRawStart, opts.windowStart) : scopeRawStart;
  const wEnd = hasWindow ? Math.min(scopeRawEnd, opts.windowEnd) : scopeRawEnd;

  // Paragraph citation fast-path (e.g. `Art. 2208(4)` or `Article 2205[1]`):
  // resolve directly inside the parent provision window BEFORE fuzzy matching so
  // `art 2208 4` never fuzzy-matches `art 2208 in` on the header line.
  if (scopeRawEnd > scopeRawStart) {
    const cites = parseCitationsInText(cleanQuery).filter(c => c && c.par);
    if (cites.length === 1 && cites[0].start === 0 && cites[0].end >= cleanQuery.replace(/[.\s]+$/, '').length) {
      const parProv = cites[0].parentArticleRoman
        ? { kind: cites[0].kind, num: cites[0].num, parentArticleRoman: cites[0].parentArticleRoman }
        : { kind: cites[0].kind, num: cites[0].num };
      const located = _locateProvisionWindow(
        parProv,
        stream,
        scopeRawStart,
        scopeRawEnd,
        { prevSectionRawEnd: -1, ruleInfo: null, curPage: opts.curPage },
        null
      );
      if (located.hit) {
        hit = _findParagraphSpanInWindow(stream, located.windowStart, located.windowEnd, cites[0].par, {
          allowProseParagraphIndex: Boolean(cites[0].parentArticleRoman),
        });
      }
    }
  }

  if (!hit && hasWindow && wEnd > wStart) {
    hit = _matchFourStages(stream, cleanQuery, wStart, wEnd, { preferCurPage: opts.curPage });
  }

  // Fallback to full scoped stream if not found in section window (skip redundant scan if window === full scope)
  if (!hit && scopeRawEnd > scopeRawStart && (!hasWindow || wStart > scopeRawStart || wEnd < scopeRawEnd)) {
    hit = _matchFourStages(stream, cleanQuery, scopeRawStart, scopeRawEnd, { preferCurPage: opts.curPage });
  }

  if (!hit) {
    return makeUnmatched(
      _buildUnmatchedDiagnostic({
        stream,
        diagCtx,
        kind: hasWindow ? (opts.kind || 'phrase') : (opts.kind || 'header'),
        label: opts.label || cleanQuery,
        targetText: cleanQuery,
        parentHeaderFound: Boolean(hasWindow && (opts.windowStart > scopeRawStart || opts.parentHeaderLabel)),
        parentHeaderPage: hasWindow ? _getPageAtRawPos(stream, wStart) : null,
        parentHeaderLabel: opts.parentHeaderLabel || '',
        parentRejectedToc: null,
        windowStart: wStart,
        windowEnd: wEnd,
        scopeRawStart,
        scopeRawEnd,
      })
    );
  }

  const geo = _buildRectsForRawSpan(stream, hit.rawStart, hit.rawEnd, measureTextRatio, {
    skipMarginHeaders: Boolean(hit.bridgedPageBreak),
  });
  if (!geo.rects.length) {
    return makeUnmatched(
      _buildUnmatchedDiagnostic({
        stream,
        diagCtx,
        kind: opts.kind || 'phrase',
        label: opts.label || cleanQuery,
        targetText: cleanQuery,
        parentHeaderFound: Boolean(hasWindow),
        parentHeaderPage: hasWindow ? _getPageAtRawPos(stream, wStart) : null,
        parentHeaderLabel: opts.parentHeaderLabel || '',
        parentRejectedToc: null,
        windowStart: wStart,
        windowEnd: wEnd,
        scopeRawStart,
        scopeRawEnd,
      })
    );
  }

  const matchedText = _cleanMatchedSnippet(stream.rawText, hit.rawStart, hit.rawEnd);
  const dup = _detectDuplicate(geo.rects, geo.pages, matchedText, existingAnnotations, {
    sourceFolderId: opts?.sourceFolderId,
    incomingNotesPlain: opts?.incomingNotesPlain,
    incomingNotesHtml: opts?.incomingNotesHtml,
    smartResync: Boolean(opts?.smartResync),
  });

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
    duplicateReason: dup.duplicateReason,
    duplicateAction: dup.duplicateAction,
    sameFolderNoteCount: dup.sameFolderNoteCount,
    similarityScore: dup.similarityScore,
    similarityLabel: dup.similarityLabel,
    mostSimilarNoteId: dup.mostSimilarNoteId,
    diagnostic: _buildMatchedDiagnostic(stream, hit, geo, cleanQuery, diagCtx),
  };
}

// ───────────────────────────────────────────────────────────────────────────
// 10. AMENDED CODAL OVERLAY PURE HELPERS
// ───────────────────────────────────────────────────────────────────────────

const AMEND_RULE_CTX_RE = new RegExp(
  `\\bRule\\s+(\\d+(?:[\\.\\-][A-Za-z0-9]+)?|${ROMAN_ARTICLE_SRC})(?![A-Za-z0-9])`,
  'i'
);

const AMEND_GROUP_CTX_RE = new RegExp(
  `\\b(Title|Chapter|Book|Part)\\s+(\\d+(?:[\\.\\-][A-Za-z0-9]+)?|${ROMAN_ARTICLE_SRC})(?![A-Za-z0-9])`,
  'i'
);

const AMEND_ART_CTX_RE = new RegExp(
  `\\b(?:Article|Art\\.?)\\s+(${ROMAN_ARTICLE_SRC})(?![A-Za-z0-9])`,
  'i'
);

function _extractAmendmentRuleContext(ruleHeading) {
  const s = String(ruleHeading || '').trim();
  if (!s) return null;

  const rm = s.match(AMEND_RULE_CTX_RE);
  if (rm && rm[1]) {
    const rawNum = rm[1];
    const displayNum = /^\d/.test(rawNum) ? rawNum : rawNum.toUpperCase();
    return {
      prefix: `rule:${rawNum.toLowerCase()}`,
      label: `Rule ${displayNum}`,
    };
  }

  const gm = s.match(AMEND_GROUP_CTX_RE);
  if (gm && gm[1] && gm[2]) {
    const kindLower = gm[1].toLowerCase();
    const kindTitle = kindLower[0].toUpperCase() + kindLower.slice(1);
    const rawNum = gm[2];
    const displayNum = /^\d/.test(rawNum) ? rawNum : rawNum.toUpperCase();
    return {
      prefix: `${kindLower}:${rawNum.toLowerCase()}`,
      label: `${kindTitle} ${displayNum}`,
    };
  }

  return null;
}

function _normalizeAmendmentContextPrefix(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (s.includes('|')) {
    return s.split('|')[0].trim().toLowerCase();
  }
  const direct = s.match(/^(rule|title|chapter|book|part|art|article):([a-z0-9.\-]+)$/i);
  if (direct) {
    const k = direct[1].toLowerCase() === 'article' ? 'art' : direct[1].toLowerCase();
    return `${k}:${direct[2].toLowerCase()}`;
  }
  const parsed = _extractAmendmentRuleContext(s);
  if (parsed) return parsed.prefix;
  const am = s.match(AMEND_ART_CTX_RE);
  if (am && am[1]) return `art:${am[1].toLowerCase()}`;
  return '';
}

function _normalizeAmendmentKind(rawKind) {
  const k = String(rawKind || 'section').trim().toLowerCase();
  if (k === 'art' || k === 'article') return 'article';
  if (k === 'sec' || k === 'section') return 'section';
  if (k === 'par' || k === 'para' || k === 'paragraph') return 'paragraph';
  if (k === 'rule') return 'rule';
  return k || 'section';
}

export function buildAmendmentProvisionKey(sectionNumber, ruleHeading = '') {
  if (!sectionNumber || typeof sectionNumber !== 'object') {
    return { provisionKey: '', altKeys: [], ruleContext: '', provisionLabel: '' };
  }

  let kind = _normalizeAmendmentKind(sectionNumber.kind);
  let num = sectionNumber.num != null ? String(sectionNumber.num).trim() : '';
  if (!num && typeof sectionNumber.key === 'string' && sectionNumber.key.includes(':')) {
    const [kPart, nPart] = sectionNumber.key.split(':');
    kind = _normalizeAmendmentKind(kPart);
    num = String(nPart || '').trim();
  }
  if (!num) {
    return { provisionKey: '', altKeys: [], ruleContext: '', provisionLabel: '' };
  }

  const numLower = num.toLowerCase();
  const baseKey = `${kind}:${numLower}`;
  const ctx = _extractAmendmentRuleContext(ruleHeading);
  const roman = sectionNumber.parentArticleRoman
    ? String(sectionNumber.parentArticleRoman).trim().toUpperCase()
    : '';

  let ctxPrefix = '';
  let ruleContext = '';
  let provisionKey = baseKey;

  if (ctx && kind !== 'rule') {
    ctxPrefix = ctx.prefix;
    ruleContext = ctx.label;
    provisionKey = `${ctxPrefix}|${baseKey}`;
  } else if (roman) {
    ctxPrefix = `art:${roman.toLowerCase()}`;
    ruleContext = `Art. ${roman}`;
    provisionKey = `${ctxPrefix}|${baseKey}`;
  }

  const altSet = new Set();
  if (provisionKey !== baseKey) {
    altSet.add(baseKey);
  }

  const rawAlts = Array.isArray(sectionNumber.altNums) ? sectionNumber.altNums : [];
  for (const alt of rawAlts) {
    const altStr = String(alt ?? '').trim().toLowerCase();
    if (!altStr) continue;
    const altBase = `${kind}:${altStr}`;
    if (ctxPrefix && kind !== 'rule') {
      altSet.add(`${ctxPrefix}|${altBase}`);
    }
    altSet.add(altBase);
  }
  altSet.delete(provisionKey);

  const shortLabel = _formatProvisionShortLabel(kind, num);
  let provisionLabel = shortLabel;
  if (roman) {
    provisionLabel = `Art. ${roman}, ${shortLabel}`;
  } else if (ruleContext && kind !== 'rule') {
    provisionLabel = `${ruleContext}, ${shortLabel}`;
  }

  return {
    provisionKey,
    altKeys: Array.from(altSet),
    ruleContext,
    provisionLabel,
  };
}

export function findMatchingAmendment(amendments, sectionNumber, ruleHeading = '') {
  if (!Array.isArray(amendments) || !amendments.length || !sectionNumber) return null;

  let provisionKey = '';
  let altKeys = [];
  let queryCtx = '';

  if (typeof sectionNumber === 'string') {
    const clean = sectionNumber.trim().toLowerCase();
    if (!clean) return null;
    provisionKey = clean;
    queryCtx = _normalizeAmendmentContextPrefix(clean) || _normalizeAmendmentContextPrefix(ruleHeading);
    if (clean.includes('|')) {
      const bare = clean.split('|')[1]?.trim();
      if (bare) altKeys.push(bare);
    } else if (queryCtx) {
      provisionKey = `${queryCtx}|${clean}`;
      altKeys.push(clean);
    }
  } else {
    const built = buildAmendmentProvisionKey(sectionNumber, ruleHeading);
    provisionKey = built.provisionKey;
    altKeys = built.altKeys;
    queryCtx = _normalizeAmendmentContextPrefix(built.provisionKey) || _normalizeAmendmentContextPrefix(built.ruleContext);
  }

  if (!provisionKey) return null;

  const altKeySet = new Set(altKeys.map(k => String(k || '').trim().toLowerCase()).filter(Boolean));
  let bestP2 = null;
  let bestP3Ctx = null;
  let bestP3Bare = null;
  let bestP4Ctx = null;
  let bestP4Bare = null;

  for (let i = 0; i < amendments.length; i++) {
    const cand = amendments[i];
    if (!cand || typeof cand !== 'object') continue;

    const cKey = String(cand.provision_key ?? cand.provisionKey ?? '').trim().toLowerCase();
    const rawCAlts = Array.isArray(cand.alt_keys)
      ? cand.alt_keys
      : (Array.isArray(cand.altKeys) ? cand.altKeys : []);
    const cAlts = rawCAlts.map(k => String(k || '').trim().toLowerCase()).filter(Boolean);
    const cAltSet = new Set(cAlts);

    const candCtx =
      _normalizeAmendmentContextPrefix(cKey) ||
      _normalizeAmendmentContextPrefix(cand.rule_context ?? cand.ruleContext ?? '');

    // Strictly enforce context isolation when BOTH sides specify a Rule/Roman/Title context
    if (queryCtx && candCtx && queryCtx !== candCtx) {
      continue;
    }

    // Priority 1: Exact canonical provisionKey match
    if (cKey && cKey === provisionKey) {
      return cand;
    }

    // Priority 2: Candidate's altKeys contain query's canonical provisionKey
    if (!bestP2 && cAltSet.has(provisionKey)) {
      bestP2 = cand;
    }

    // Priority 3: Query's altKeys contain candidate's canonical provisionKey
    if (cKey && altKeySet.has(cKey)) {
      if (cKey.includes('|')) {
        if (!bestP3Ctx) bestP3Ctx = cand;
      } else if (!bestP3Bare) {
        bestP3Bare = cand;
      }
    }

    // Priority 4: Overlap between query altKeys and candidate altKeys
    for (const ak of altKeySet) {
      if (cAltSet.has(ak)) {
        if (ak.includes('|')) {
          if (!bestP4Ctx) bestP4Ctx = cand;
        } else if (!bestP4Bare) {
          bestP4Bare = cand;
        }
      }
    }
  }

  return bestP2 || bestP3Ctx || bestP3Bare || bestP4Ctx || bestP4Bare || null;
}

function _buildPlainTextStream(text) {
  const rawText = String(text || '');
  const norm = _buildNormIndex(rawText);
  const alnum = _buildAlnumIndex(rawText);
  const pages = new Map();
  pages.set(1, {
    pageNum: 1,
    width: 612,
    height: 792,
    tokens: [],
    rawStart: 0,
    rawEnd: rawText.length,
  });
  return {
    rawText,
    charMap: [],
    normText: norm.text,
    normOrigIndex: norm.origIndex,
    normOrigEndIndex: norm.origEndIndex,
    alnumText: alnum.text,
    alnumOrigIndex: alnum.origIndex,
    alnumOrigEndIndex: alnum.origEndIndex,
    alnumWords: alnum.words,
    pages,
    pageOrder: [1],
  };
}

function _cleanAmendedQueryVariant(raw) {
  let s = _stripInlineMd(String(raw || '')).trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith('“') && s.endsWith('”') && s.length >= 2)
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

export function matchPhrasesAgainstAmendedText(amendedText, phrases = [], paragraphs = []) {
  const rawText = typeof amendedText === 'string' ? amendedText : '';
  const phraseList = Array.isArray(phrases) ? phrases : [];
  const paragraphList = Array.isArray(paragraphs) ? paragraphs : [];

  if (!rawText.trim()) {
    return {
      phraseHits: phraseList.map((ph, idx) => ({
        index: ph && typeof ph === 'object' && ph.index != null ? ph.index : idx + 1,
        targetText: typeof ph === 'string' ? ph : String(ph?.targetText ?? ph?.quote ?? ''),
        matchedText: '',
        status: 'unmatched',
        confidence: 0,
        startOffset: -1,
        endOffset: -1,
      })),
      paragraphHits: paragraphList.map((par, idx) => ({
        paragraphKey: String(par?.paragraphKey ?? idx + 1),
        label: String(par?.label ?? `Par. (${par?.paragraphKey ?? idx + 1})`),
        targetText: String(par?.targetText ?? ''),
        matchedText: '',
        status: 'unmatched',
        confidence: 0,
        startOffset: -1,
        endOffset: -1,
      })),
    };
  }

  const stream = _buildPlainTextStream(rawText);
  const rawEndAll = rawText.length;

  const phraseHits = phraseList.map((ph, idx) => {
    const index = ph && typeof ph === 'object' && ph.index != null ? ph.index : idx + 1;
    const targetText = typeof ph === 'string' ? ph : String(ph?.targetText ?? ph?.quote ?? '');
    const cleaned = _cleanAmendedQueryVariant(targetText);

    let hit = null;
    if (targetText.trim()) {
      hit = _matchFourStages(stream, targetText, 0, rawEndAll);
    }
    if (!hit && cleaned && cleaned !== targetText.trim()) {
      hit = _matchFourStages(stream, cleaned, 0, rawEndAll);
    }

    if (!hit || hit.rawEnd <= hit.rawStart) {
      return {
        index,
        targetText,
        matchedText: '',
        status: 'unmatched',
        confidence: 0,
        startOffset: -1,
        endOffset: -1,
      };
    }

    const startOffset = Math.max(0, Math.min(rawEndAll, hit.rawStart));
    const endOffset = Math.max(startOffset, Math.min(rawEndAll, hit.rawEnd));
    return {
      index,
      targetText,
      matchedText: rawText.slice(startOffset, endOffset),
      status: hit.status === 'exact' ? 'exact' : 'fuzzy',
      confidence: hit.confidence,
      startOffset,
      endOffset,
    };
  });

  const paragraphHits = paragraphList.map((par, idx) => {
    const paragraphKey = String(par?.paragraphKey ?? idx + 1);
    const label = String(par?.label ?? `Par. (${paragraphKey})`);
    const targetText = String(par?.targetText ?? '');
    const cleanedTarget = _cleanAmendedQueryVariant(targetText);
    const hasSubstantialTarget =
      cleanedTarget.length > 6 && !/^\(\s*[A-Za-z0-9]{1,3}\s*\)$/.test(cleanedTarget);

    let hit = null;
    if (hasSubstantialTarget) {
      hit = _matchFourStages(stream, cleanedTarget, 0, rawEndAll);
    }
    if (!hit && paragraphKey) {
      hit = _findParagraphSpanInWindow(stream, 0, rawEndAll, paragraphKey, {
        allowProseParagraphIndex: true,
      });
    }

    if (!hit || hit.rawEnd <= hit.rawStart) {
      return {
        paragraphKey,
        label,
        targetText,
        matchedText: '',
        status: 'unmatched',
        confidence: 0,
        startOffset: -1,
        endOffset: -1,
      };
    }

    const startOffset = Math.max(0, Math.min(rawEndAll, hit.rawStart));
    const endOffset = Math.max(startOffset, Math.min(rawEndAll, hit.rawEnd));
    return {
      paragraphKey,
      label,
      targetText,
      matchedText: rawText.slice(startOffset, endOffset),
      status: hit.status === 'exact' ? 'exact' : 'fuzzy',
      confidence: hit.confidence,
      startOffset,
      endOffset,
    };
  });

  return { phraseHits, paragraphHits };
}

function _sanitizeHighlightColor(color) {
  const c = String(color || '').trim();
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(c)) return c;
  if (/^(?:rgb|rgba|hsl|hsla)\(\s*[\d.,%\s\/]+\)$/i.test(c)) return c;
  return '#c9a84c';
}

function _escapeHtmlAttr(str) {
  return _escapeHtml(str).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function _escapeHtmlWithBr(str) {
  return _escapeHtml(str).replace(/\r\n|\r|\n/g, '<br>');
}

export function buildAmendedTextHtmlWithHighlights(amendedText, phrases = []) {
  if (!amendedText || typeof amendedText !== 'string') return '';
  const text = amendedText;
  const textLen = text.length;
  if (!text.trim()) return '';

  const phraseList = Array.isArray(phrases) ? phrases : [];
  let lazyStream = null;
  const textLower = phraseList.length ? text.toLowerCase() : '';

  const resolvedSpans = [];
  for (let i = 0; i < phraseList.length; i++) {
    const ph = phraseList[i];
    if (!ph || typeof ph !== 'object') continue;
    const id = String(ph.id ?? `phrase-${i + 1}`);
    const quote = String(ph.quote ?? ph.matchedText ?? ph.targetText ?? '');
    const color = _sanitizeHighlightColor(ph.hex_color || ph.color);

    let start = -1;
    let end = -1;

    if (Number.isInteger(ph.startOffset) && Number.isInteger(ph.endOffset)) {
      const clampedS = Math.max(0, Math.min(textLen, ph.startOffset));
      const clampedE = Math.max(0, Math.min(textLen, ph.endOffset));
      if (clampedE > clampedS) {
        const slice = text.slice(clampedS, clampedE);
        const quoteClean = _cleanAmendedQueryVariant(quote);
        const offsetStillMatches =
          !quoteClean ||
          slice === quote ||
          slice === quoteClean ||
          _normalizeStringForAlnum(slice) === _normalizeStringForAlnum(quoteClean) ||
          /(?:\.{3,}|…|\/)/.test(quoteClean);
        if (offsetStillMatches) {
          start = clampedS;
          end = clampedE;
        }
      }
    }

    // Fallback: re-locate quote if offsets were omitted, invalid, or drifted
    if (end <= start && quote.trim()) {
      const qExactIdx = text.indexOf(quote);
      if (qExactIdx >= 0) {
        start = qExactIdx;
        end = qExactIdx + quote.length;
      } else {
        const qClean = _cleanAmendedQueryVariant(quote);
        const qCleanIdx = qClean ? text.indexOf(qClean) : -1;
        if (qCleanIdx >= 0) {
          start = qCleanIdx;
          end = qCleanIdx + qClean.length;
        } else {
          const qLowerIdx = qClean ? textLower.indexOf(qClean.toLowerCase()) : -1;
          if (qLowerIdx >= 0) {
            start = qLowerIdx;
            end = qLowerIdx + qClean.length;
          } else if (qClean) {
            if (!lazyStream) lazyStream = _buildPlainTextStream(text);
            const hit = _matchFourStages(lazyStream, qClean, 0, textLen);
            if (hit && hit.rawEnd > hit.rawStart) {
              start = Math.max(0, Math.min(textLen, hit.rawStart));
              end = Math.max(start, Math.min(textLen, hit.rawEnd));
            }
          }
        }
      }
    }

    if (end > start) {
      resolvedSpans.push({ id, color, start, end, order: i });
    }
  }

  // Sort by earliest start ascending, then longest span descending (non-overlapping priority)
  resolvedSpans.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start) || a.order - b.order);

  const activeSpans = [];
  let lastEnd = -1;
  for (let i = 0; i < resolvedSpans.length; i++) {
    const sp = resolvedSpans[i];
    if (sp.start >= lastEnd) {
      activeSpans.push(sp);
      lastEnd = sp.end;
    }
  }

  // Split text into paragraph ranges separated by blank lines while preserving exact offsets
  const paragraphs = [];
  const blankLineRe = /\r?\n[ \t]*\r?\n+/g;
  let segStart = 0;
  let bm;
  const pushParaRange = (rawStart, rawEnd) => {
    let s = rawStart;
    let e = rawEnd;
    while (s < e && (text[s] === '\r' || text[s] === '\n')) s++;
    while (e > s && (text[e - 1] === '\r' || text[e - 1] === '\n')) e--;
    if (e > s && text.slice(s, e).trim().length > 0) {
      paragraphs.push({ start: s, end: e });
    }
  };
  while ((bm = blankLineRe.exec(text)) !== null) {
    pushParaRange(segStart, bm.index);
    segStart = bm.index + bm[0].length;
  }
  pushParaRange(segStart, textLen);

  const htmlParts = [];
  for (let pi = 0; pi < paragraphs.length; pi++) {
    const { start: pStart, end: pEnd } = paragraphs[pi];
    let cursor = pStart;
    let inner = '';

    for (let si = 0; si < activeSpans.length; si++) {
      const sp = activeSpans[si];
      if (sp.end <= pStart) continue;
      if (sp.start >= pEnd) break;
      const hStart = Math.max(sp.start, pStart);
      const hEnd = Math.min(sp.end, pEnd);
      if (hStart > cursor) {
        inner += _escapeHtmlWithBr(text.slice(cursor, hStart));
      }
      if (hEnd > hStart) {
        inner += `<mark class="amend-hl" data-phrase-id="${_escapeHtmlAttr(sp.id)}" style="--amend-hl-color:${sp.color}">${_escapeHtmlWithBr(text.slice(hStart, hEnd))}</mark>`;
        cursor = hEnd;
      }
    }

    if (cursor < pEnd) {
      inner += _escapeHtmlWithBr(text.slice(cursor, pEnd));
    }
    htmlParts.push(`<p>${inner}</p>`);
  }

  return htmlParts.join('');
}
