// ═══════════════════════════════════════════════════════════════════════════
// Pure Codal Citation, Provision Boundary & Resolution Engine (DOM-Free)
// ═══════════════════════════════════════════════════════════════════════════
// Zero DOM, zero IndexedDB, zero Supabase imports. Safe for Node unit tests
// and browser ES module runtime.

const MAX_PROVISION_BODY_CHARS = 8000;
const MAX_PARAGRAPH_TEXT_CHARS = 2000;
const MAX_SNIPPET_CHARS = 180;
const TOC_PROXIMITY_CHARS = 95;

// ─── HTML Entity & Attribute Helpers ────────────────────────────────────────

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rsquo: '\u2019',
  lsquo: '\u2018',
  rdquo: '\u201D',
  ldquo: '\u201C',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  sect: '\u00A7',
  rsaquo: '\u203A',
  lsaquo: '\u2039',
};

function _decodeHtmlEntities(str) {
  if (!str || typeof str !== 'string') return '';
  return str.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10FFFF) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    const mapped = NAMED_ENTITIES[body.toLowerCase()];
    return mapped !== undefined ? mapped : full;
  });
}

function _escapeAttr(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function _normalizeProvisionKey(kind, num) {
  return `${kind}:${String(num).toLowerCase()}`;
}

function _formatProvisionLabel(kind, num) {
  if (kind === 'article') return `Art. ${num}`;
  if (kind === 'section') return `Sec. ${num}`;
  if (kind === 'rule') return `Rule ${num}`;
  return `${kind} ${num}`;
}

function _classifyPrefix(rawPrefix) {
  const p = String(rawPrefix || '').trim();
  if (p.startsWith('§')) {
    return { kind: 'section', isPlural: p.startsWith('§§') };
  }
  const lower = p.toLowerCase().replace(/\.$/, '');
  if (lower.startsWith('art')) {
    return { kind: 'article', isPlural: lower === 'articles' || lower === 'arts' };
  }
  if (lower.startsWith('sec')) {
    return { kind: 'section', isPlural: lower === 'sections' || lower === 'secs' };
  }
  if (lower.startsWith('rule')) {
    return { kind: 'rule', isPlural: lower === 'rules' };
  }
  return { kind: 'section', isPlural: false };
}

// ─── 1. Canonical Linked PDF ID Resolution ──────────────────────────────────

export function canonicalPdfId(pdfOrId, pdfs = []) {
  if (!pdfOrId) return '';
  const list = Array.isArray(pdfs) ? pdfs : [];
  const byId = new Map();
  for (const p of list) {
    if (p && p.id) byId.set(String(p.id), p);
  }

  const visited = new Set();
  let curId = '';

  if (typeof pdfOrId === 'object') {
    const ownId = pdfOrId.id ? String(pdfOrId.id).trim() : '';
    const linked = pdfOrId.linked_pdf_id ? String(pdfOrId.linked_pdf_id).trim() : '';
    if (ownId) visited.add(ownId);
    curId = linked || ownId;
  } else {
    curId = String(pdfOrId).trim();
  }

  if (!curId) return '';

  while (curId && !visited.has(curId)) {
    visited.add(curId);
    const entry = byId.get(curId);
    if (entry && entry.linked_pdf_id) {
      const nextId = String(entry.linked_pdf_id).trim();
      if (nextId && !visited.has(nextId)) {
        curId = nextId;
        continue;
      }
    }
    break;
  }

  return curId;
}

// ─── 2. Default Reference PDF Inheritance Resolution ────────────────────────

export function resolveDefaultRefPdf(
  folderId,
  { folders = [], subjects = [], pdfs = [], defaultMap = null } = {},
) {
  if (!folderId || !defaultMap || typeof defaultMap !== 'object') return null;

  const folderList = Array.isArray(folders) ? folders : [];
  const subjectList = Array.isArray(subjects) ? subjects : [];
  const pdfList = Array.isArray(pdfs) ? pdfs : [];

  const folderById = new Map();
  for (const f of folderList) {
    if (f && f.id) folderById.set(f.id, f);
  }

  const startFolder = folderById.get(folderId);
  if (!startFolder) return null;

  const folderMap = defaultMap.folders && typeof defaultMap.folders === 'object' ? defaultMap.folders : {};
  const subjectMap = defaultMap.subjects && typeof defaultMap.subjects === 'object' ? defaultMap.subjects : {};

  function resolvePdfRecord(rawPdfId) {
    const truePdfId = canonicalPdfId(rawPdfId, pdfList);
    if (!truePdfId) return null;
    const pdf =
      pdfList.find(p => p && p.id === truePdfId && !p.linked_pdf_id) ||
      pdfList.find(p => p && p.id === truePdfId) ||
      pdfList.find(p => p && canonicalPdfId(p, pdfList) === truePdfId) ||
      null;
    if (!pdf) return null;
    return { pdf, truePdfId };
  }

  // Walk folder -> parent_folder_id chain with cycle guard
  const visited = new Set();
  let curr = startFolder;
  let subjectId = startFolder.subject_id || null;

  while (curr && !visited.has(curr.id)) {
    visited.add(curr.id);
    if (!subjectId && curr.subject_id) {
      subjectId = curr.subject_id;
    }
    const mapped = folderMap[curr.id];
    if (mapped) {
      const resolved = resolvePdfRecord(mapped);
      if (resolved) {
        return {
          pdf: resolved.pdf,
          truePdfId: resolved.truePdfId,
          source: 'folder',
          sourceId: curr.id,
          sourceName: String(curr.name || '').trim(),
        };
      }
    }
    curr = curr.parent_folder_id ? folderById.get(curr.parent_folder_id) || null : null;
  }

  // Fallback to Subject default
  if (subjectId && subjectMap[subjectId]) {
    const resolved = resolvePdfRecord(subjectMap[subjectId]);
    if (resolved) {
      const subj = subjectList.find(s => s && s.id === subjectId);
      return {
        pdf: resolved.pdf,
        truePdfId: resolved.truePdfId,
        source: 'subject',
        sourceId: subjectId,
        sourceName: String(subj?.name || '').trim(),
      };
    }
  }

  return null;
}

// ─── 3. Folder Topic Tag Computation ────────────────────────────────────────

function _cleanTopicPart(raw) {
  return String(raw || '')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function computeFolderTopicTag(folderId, folders = []) {
  if (!folderId || !Array.isArray(folders)) return '';
  const folder = folders.find(f => f && f.id === folderId);
  if (!folder) return '';

  const folderName = _cleanTopicPart(folder.name);
  if (folder.parent_folder_id && folder.parent_folder_id !== folder.id) {
    const parent = folders.find(f => f && f.id === folder.parent_folder_id);
    const parentName = parent ? _cleanTopicPart(parent.name) : '';
    if (parentName && folderName) {
      return `${parentName} \u203A ${folderName}`;
    }
    return folderName || parentName;
  }
  return folderName;
}

// ─── 4. Inline Codal Citation Parser ────────────────────────────────────────

const ROMAN_ARTICLE_SRC =
  '(?:XX(?:V|IV|I{1,3})?|X(?:IX|VIII|VII|VI|V|IV|I{1,3})?|IX|VIII|VII|VI|V|IV|I{1,3})';

const CITATION_HEAD_RE = new RegExp(
  `(?<![A-Za-z0-9_])(?:Articles?|Arts?\\.?)[ \\t]+(${ROMAN_ARTICLE_SRC})(?![A-Za-z0-9])[ \\t]*,?[ \\t]*((?:Sections|Section|Secs|Sec)(?:\\.[ \\t]*|[ \\t]+)|(?:§§|§)[ \\t]*)(\\d{1,4}(?:-[A-Za-z]{1,3}|[A-Za-z])?)(?![A-Za-z0-9])|` +
  `(?:(?<![A-Za-z0-9_])((?:Articles|Article|Sections|Section|Rules|Rule)\\s+|(?:Arts|Art|Secs|Sec)(?:\\.\\s*|\\s+))|(?<![A-Za-z0-9_§])(§§|§)\\s*)(\\d{1,4}(?:-[A-Za-z]{1,3}|[A-Za-z])?)(?![A-Za-z0-9])`,
  'gi'
);

const DIRECT_PAR_RE =
  /^[ \t]?(?:\((\d{1,2}[A-Za-z]?|[A-Za-z])\)|\[(\d{1,2}[A-Za-z]?|[A-Za-z])\])/;

const KEYWORD_PAR_RE =
  /^(?:,\s*|[ \t]+)(pars?\.?|para\.?|paragraphs?)[ \t]*(?:\((\d{1,2}[A-Za-z]?|[A-Za-z])\)|\[(\d{1,2}[A-Za-z]?|[A-Za-z])\]|(\d{1,2}[A-Za-z]?|[A-Za-z])(?![A-Za-z0-9]))/i;

const CHAIN_BRACKET_PAR_RE =
  /^(?:,\s*(?:and|&)\s*|[ \t]+(?:and|&)[ \t]+|,\s*)(\((\d{1,2}[A-Za-z]?|[A-Za-z])\)|\[(\d{1,2}[A-Za-z]?|[A-Za-z])\])/i;

const ADJACENT_BRACKET_PAR_RE =
  /^[ \t]?(\((\d{1,2}[A-Za-z]?|[A-Za-z])\)|\[(\d{1,2}[A-Za-z]?|[A-Za-z])\])/;

const CHAIN_BARE_PAR_RE =
  /^(?:,\s*(?:and|&)\s*|[ \t]+(?:and|&)[ \t]+|,\s*)(\d{1,2}[A-Za-z]?|[A-Za-z])(?![A-Za-z0-9])/i;

const PLURAL_LIST_NEXT_RE =
  /^(?:,\s*(?:and|&)\s*|[ \t]+(?:and|&)[ \t]+|,\s*)(\d{1,4}(?:-[A-Za-z]{1,3}|[A-Za-z])?)(?![A-Za-z0-9])/i;

function _matchLeadingParSuffix(slice) {
  let m = DIRECT_PAR_RE.exec(slice);
  if (m) {
    const par = String(m[1] || m[2]).toLowerCase();
    return { par, consumedLen: m[0].length, pluralKeyword: false, isKeyword: false };
  }
  m = KEYWORD_PAR_RE.exec(slice);
  if (m) {
    const kw = String(m[1] || '').toLowerCase();
    const par = String(m[2] || m[3] || m[4]).toLowerCase();
    const pluralKeyword = kw.startsWith('pars') || kw.startsWith('paragraphs');
    return { par, consumedLen: m[0].length, pluralKeyword, isKeyword: true };
  }
  return null;
}

function _makeCitationEntry({ kind, num, par, start, end, rawText, key, parentArticleRoman }) {
  const entry = { kind, num, par, start, end, rawText, key };
  if (parentArticleRoman) {
    entry.parentArticleRoman = parentArticleRoman;
  }
  return entry;
}

function _parseItemAndParagraphs(text, itemStart, numEnd, kind, num, out, parentArticleRoman = null) {
  const key = _normalizeProvisionKey(kind, num);
  let cursor = numEnd;

  const firstPar = _matchLeadingParSuffix(text.slice(cursor));
  if (!firstPar) {
    out.push(
      _makeCitationEntry({
        kind,
        num,
        par: null,
        start: itemStart,
        end: cursor,
        rawText: text.slice(itemStart, cursor),
        key,
        parentArticleRoman,
      })
    );
    return cursor;
  }

  cursor += firstPar.consumedLen;
  out.push(
    _makeCitationEntry({
      kind,
      num,
      par: firstPar.par,
      start: itemStart,
      end: cursor,
      rawText: text.slice(itemStart, cursor),
      key,
      parentArticleRoman,
    })
  );

  // Parse compound paragraph chains: e.g. "Art. 2208(1) and (4)", "Arts. 97 (a)(b)(c)", "Art. XIII, Sec. 3, pars. 3 & 4"
  while (cursor < text.length) {
    const tail = text.slice(cursor);
    const cm = CHAIN_BRACKET_PAR_RE.exec(tail) || ADJACENT_BRACKET_PAR_RE.exec(tail);
    if (cm) {
      const token = cm[1];
      const par = String(cm[2] || cm[3]).toLowerCase();
      const spanEnd = cursor + cm[0].length;
      const spanStart = spanEnd - token.length;
      out.push(
        _makeCitationEntry({
          kind,
          num,
          par,
          start: spanStart,
          end: spanEnd,
          rawText: text.slice(spanStart, spanEnd),
          key,
          parentArticleRoman,
        })
      );
      cursor = spanEnd;
      continue;
    }

    if (firstPar.pluralKeyword || (firstPar.isKeyword && /^[ \t]*(?:&|\band\b)/i.test(tail))) {
      const bm = CHAIN_BARE_PAR_RE.exec(tail);
      if (bm) {
        const token = bm[1];
        const par = token.toLowerCase();
        const spanEnd = cursor + bm[0].length;
        const spanStart = spanEnd - token.length;
        out.push(
          _makeCitationEntry({
            kind,
            num,
            par,
            start: spanStart,
            end: spanEnd,
            rawText: text.slice(spanStart, spanEnd),
            key,
            parentArticleRoman,
          })
        );
        cursor = spanEnd;
        continue;
      }
    }

    break;
  }

  return cursor;
}

export function parseCitationsInText(text) {
  if (!text || typeof text !== 'string') return [];

  const results = [];
  const re = new RegExp(CITATION_HEAD_RE.source, 'gi');
  let m;

  while ((m = re.exec(text)) !== null) {
    const isRomanConst = Boolean(m[1]);
    const parentArticleRoman = isRomanConst ? String(m[1]).toUpperCase() : null;
    const rawPrefix = isRomanConst ? (m[2] || '') : (m[4] || m[5] || '');
    const num = isRomanConst ? m[3] : m[6];
    const { kind, isPlural } = _classifyPrefix(rawPrefix);
    const matchStart = m.index;
    const matchEnd = m.index + m[0].length;

    let cursor = _parseItemAndParagraphs(
      text,
      matchStart,
      matchEnd,
      kind,
      num,
      results,
      parentArticleRoman
    );

    if (isPlural) {
      while (cursor < text.length) {
        const tail = text.slice(cursor);
        const lm = PLURAL_LIST_NEXT_RE.exec(tail);
        if (!lm) break;
        const nextNum = lm[1];
        const nextNumEnd = cursor + lm[0].length;
        const nextNumStart = nextNumEnd - nextNum.length;
        cursor = _parseItemAndParagraphs(
          text,
          nextNumStart,
          nextNumEnd,
          kind,
          nextNum,
          results,
          parentArticleRoman
        );
      }
    }

    re.lastIndex = cursor;
  }

  return results;
}

// ─── 5. Codal Provision Boundary Parser (Anti-TOC) ──────────────────────────

const SINGULAR_HEADER_RE =
  /(?:(?<![A-Za-z0-9_])(Article|Art\.?|Section|Sec\.?|Rule)(?![A-Za-z0-9_])\s+|(?<![A-Za-z0-9_§])(§)\s*)(\d{1,4}(?:-[A-Za-z]{1,3}|[A-Za-z])?)(?![A-Za-z0-9])/gi;

const INLINE_REF_BEFORE_RE =
  /\b(?:of|in|under|to|by|with|from|and|or|see|per|for|as|than|into|upon|between|through|except|against|pursuant|accordance|referred|mentioned|provided|prescribed|defined|stated|enumerated|specified|contemplated|governed|covered|required|violating|applying|citing|amending|repealing|modifying|the|this|that|said|same|foregoing|preceding|following)\s*$/i;

const DOTTED_LEADER_RE = /(?:\.\s*){4,}|…{2,}|_{4,}/;
const TOC_HEADING_RE = /\btable\s+of\s+contents\b|\bcontents\b/i;

function _buildNextNumRegex(kind, nextNum) {
  if (kind === 'article') {
    return new RegExp(`(?<![A-Za-z0-9_])(?:Art\\.?|Article)\\s+${nextNum}(?![A-Za-z0-9])`, 'i');
  }
  if (kind === 'section') {
    return new RegExp(`(?<![A-Za-z0-9_])(?:Sec\\.?|Section|§)\\s*${nextNum}(?![A-Za-z0-9])`, 'i');
  }
  return new RegExp(`(?<![A-Za-z0-9_])Rule\\s+${nextNum}(?![A-Za-z0-9])`, 'i');
}

function _isTocPage(pageText) {
  if (!pageText) return false;
  const head = pageText.slice(0, 280);
  const hasTocTitle = TOC_HEADING_RE.test(head);

  const lines = pageText.split(/\r?\n/);
  let dottedHeaderLines = 0;
  let headerPositions = [];

  const re = new RegExp(SINGULAR_HEADER_RE.source, 'gi');
  let m;
  while ((m = re.exec(pageText)) !== null) {
    headerPositions.push(m.index);
  }

  for (const line of lines) {
    if (DOTTED_LEADER_RE.test(line) && /(?:Article|Art\.?|Section|Sec\.?|Rule|§)\s*\d+/i.test(line)) {
      dottedHeaderLines++;
    }
  }

  if (dottedHeaderLines >= 3) return true;
  if (hasTocTitle) {
    if (dottedHeaderLines >= 1 || DOTTED_LEADER_RE.test(pageText)) return true;
    if (headerPositions.length >= 2) {
      const span = headerPositions[headerPositions.length - 1] - headerPositions[0];
      const avgGap = span / (headerPositions.length - 1);
      if (avgGap < 180) return true;
    }
  }
  return false;
}

function _scanValidProvisionHeaders(fullText, { tocPages = new Set(), pageAtOffset = () => 1 } = {}) {
  const headers = [];
  const re = new RegExp(SINGULAR_HEADER_RE.source, 'gi');
  let lastRejectedToc = null;
  let m;

  while ((m = re.exec(fullText)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    const rawPrefix = m[1] || m[2] || '';
    const num = m[3];
    const { kind } = _classifyPrefix(rawPrefix);
    const page = pageAtOffset(start);

    // Anti-TOC Guard 2: Skip TOC pages
    if (tocPages.has(page)) continue;

    // Context before candidate
    const lineStart = start === 0 ? 0 : fullText.lastIndexOf('\n', start - 1) + 1;
    const beforeOnLine = fullText.slice(lineStart, start);
    const atLineStart = /^\s*(?:[\u2022\-–—*#]+\s*)?$/.test(beforeOnLine);

    const after = fullText.slice(end, Math.min(fullText.length, end + 160));

    // Reject inline citation with immediate paragraph marker like "Art. 2205(1)" or "Art. 2205[1]"
    if (/^[ \t]?[\(\[]/.test(after)) continue;

    if (!atLineStart) {
      const beforeTrim = beforeOnLine.trimEnd();
      if (beforeTrim.endsWith('(') || INLINE_REF_BEFORE_RE.test(beforeTrim)) {
        continue;
      }
      // Mid-line header must have an explicit header delimiter (e.g., "Art. 2205. Damages...")
      if (!/^\s*(?:\.(?!\s*\))|[—–\-:])(?:\s|$)/.test(after)) {
        continue;
      }
      // Reject sentence-ending inline mention like "...under Art. 2205." followed by nothing or closing paren
      if (/^\s*\.\s*(?:\)|$)/.test(after)) {
        continue;
      }
    } else {
      // Even at line start, reject wrapped cross-references like "...provisions of\nArticle 291, the recipient"
      const prevChunk = fullText.slice(Math.max(0, start - 60), start).trimEnd();
      const hasHeaderDelim = /^\s*(?:\.|[—–\-:]|\r?\n)/.test(after);
      if (!hasHeaderDelim && INLINE_REF_BEFORE_RE.test(prevChunk)) {
        continue;
      }
      if (/^\s*(?:,|of\b|hereof\b|thereof\b|above\b|below\b)/i.test(after)) {
        continue;
      }
    }

    // Anti-TOC Guard 1: Dotted leaders on the same line or within 95 chars
    const lineEnd = fullText.indexOf('\n', end);
    const sameLine = lineEnd === -1 ? fullText.slice(start) : fullText.slice(start, lineEnd);
    const nearWindow = fullText.slice(start, Math.min(fullText.length, end + TOC_PROXIMITY_CHARS));
    const numVal = /^\d+$/.test(num) ? parseInt(num, 10) : NaN;

    if (DOTTED_LEADER_RE.test(sameLine) || DOTTED_LEADER_RE.test(nearWindow)) {
      if (Number.isFinite(numVal)) lastRejectedToc = { kind, numVal, end };
      continue;
    }

    // Anti-TOC Guard 3: Next provision N+1 within 95 chars
    if (Number.isFinite(numVal)) {
      const next95 = fullText.slice(end, Math.min(fullText.length, end + TOC_PROXIMITY_CHARS));
      const nextRe = _buildNextNumRegex(kind, numVal + 1);
      if (nextRe.test(next95)) {
        lastRejectedToc = { kind, numVal, end };
        continue;
      }

      // Guard trailing final line of a compact consecutive TOC block (e.g., Art. 2207 right after rejected Art. 2206)
      if (
        lastRejectedToc &&
        lastRejectedToc.kind === kind &&
        numVal === lastRejectedToc.numVal + 1 &&
        start - lastRejectedToc.end <= TOC_PROXIMITY_CHARS
      ) {
        const restOfLine = (lineEnd === -1 ? fullText.slice(end) : fullText.slice(end, lineEnd)).trim();
        const looksLikeShortTocTitle =
          restOfLine.length < TOC_PROXIMITY_CHARS && !/[.?!;]\s+[A-Z]/.test(restOfLine) && !/^\./.test(restOfLine);
        if (looksLikeShortTocTitle) {
          lastRejectedToc = { kind, numVal, end };
          continue;
        }
      }
    }

    headers.push({
      kind,
      num,
      key: _normalizeProvisionKey(kind, num),
      label: _formatProvisionLabel(kind, num),
      start,
      end,
      page,
    });
  }

  return headers;
}

const PAR_MARKER_IN_BODY_RE = /(?:^|[\n\r:;.]|\s)\((\d{1,2}[a-z]?|[a-z])\)\s+/g;
const INLINE_PAR_BEFORE_RE =
  /(?:par\.?|pars\.?|paragraph|paragraphs|subsec\.?|clause|item|and|or|in|under|to|of)\s*$/i;

function _extractParagraphsFromBody(bodyText, bodyDocStart, headerLen, pageAtOffset) {
  const paragraphs = {};
  if (!bodyText || bodyText.length <= headerLen) return paragraphs;

  const markers = [];
  const re = new RegExp(PAR_MARKER_IN_BODY_RE.source, 'g');
  re.lastIndex = headerLen;
  let m;

  while ((m = re.exec(bodyText)) !== null) {
    const token = m[1];
    const parenIdx = bodyText.indexOf('(', m.index);
    if (parenIdx < headerLen) continue;

    const beforeParen = bodyText.slice(Math.max(headerLen, parenIdx - 28), parenIdx);
    if (INLINE_PAR_BEFORE_RE.test(beforeParen)) continue;

    const isNum = /^\d/.test(token);
    if (!isNum) {
      // Lettered markers like (a) should follow newline or structural punctuation (: ; . — –)
      const prevChar = bodyText.slice(Math.max(0, parenIdx - 6), parenIdx);
      if (parenIdx > headerLen && !/(?:^|[\n\r:;.\u2014\u2013])\s*$/.test(prevChar)) {
        continue;
      }
    }

    markers.push({
      key: token.toLowerCase(),
      isNum,
      label: `(${token})`,
      pos: parenIdx,
    });
  }

  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i];
    let endPos = bodyText.length;

    for (let j = i + 1; j < markers.length; j++) {
      if (cur.isNum) {
        if (markers[j].isNum) {
          endPos = markers[j].pos;
          break;
        }
      } else {
        endPos = markers[j].pos;
        break;
      }
    }

    const text = bodyText.slice(cur.pos, Math.min(endPos, cur.pos + MAX_PARAGRAPH_TEXT_CHARS)).trim();
    const page = pageAtOffset(bodyDocStart + cur.pos);
    if (!paragraphs[cur.key]) {
      paragraphs[cur.key] = {
        label: cur.label,
        text,
        page,
      };
    }
  }

  return paragraphs;
}

export function parseProvisionsFromPages(pages) {
  if (!Array.isArray(pages) || pages.length === 0) {
    return { provisions: {} };
  }

  const pageSpans = [];
  const tocPages = new Set();
  const parts = [];
  let offset = 0;

  for (let i = 0; i < pages.length; i++) {
    const text = typeof pages[i] === 'string' ? pages[i] : '';
    const pageNum = i + 1;
    if (_isTocPage(text)) {
      tocPages.add(pageNum);
    }
    const start = offset;
    const end = offset + text.length;
    pageSpans.push({ page: pageNum, start, end });
    parts.push(text);
    offset = end + 1; // '\n' separator
  }

  const fullText = parts.join('\n');

  function pageAtOffset(pos) {
    let lo = 0;
    let hi = pageSpans.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const sp = pageSpans[mid];
      if (pos < sp.start) {
        hi = mid - 1;
      } else if (pos > sp.end) {
        lo = mid + 1;
      } else {
        return sp.page;
      }
    }
    return pageSpans[Math.max(0, Math.min(pageSpans.length - 1, lo))]?.page || 1;
  }

  const headers = _scanValidProvisionHeaders(fullText, { tocPages, pageAtOffset });
  const provisions = {};

  for (let i = 0; i < headers.length; i++) {
    const h = headers[i];
    const nextStart = headers[i + 1] ? headers[i + 1].start : fullText.length;
    const cappedEnd = Math.min(nextStart, h.start + MAX_PROVISION_BODY_CHARS);
    const rawSlice = fullText.slice(h.start, cappedEnd);
    const trimmedEndSlice = rawSlice.trimEnd();
    const bodyText = trimmedEndSlice.trimStart();
    const leadingTrim = trimmedEndSlice.length - bodyText.length;
    const effectiveStart = h.start + leadingTrim;
    const effectiveEnd = Math.max(effectiveStart, h.start + trimmedEndSlice.length - 1);
    const endPage = pageAtOffset(effectiveEnd);

    const headerLen = Math.max(0, h.end - effectiveStart);
    const firstLine = (bodyText.split(/\r?\n/)[0] || bodyText).replace(/\s+/g, ' ').trim();
    const headerSnippet = firstLine.length > 120 ? `${firstLine.slice(0, 117).trimEnd()}...` : firstLine;
    const paragraphs = _extractParagraphsFromBody(bodyText, effectiveStart, headerLen, pageAtOffset);

    const record = {
      key: h.key,
      kind: h.kind,
      num: h.num,
      label: h.label,
      page: h.page,
      endPage,
      headerSnippet,
      bodyText,
      paragraphs,
    };

    const existing = provisions[h.key];
    if (!existing || record.bodyText.length > existing.bodyText.length) {
      provisions[h.key] = record;
    }
  }

  return { provisions };
}

// ─── 6. Folder Notes HTML Citation Extractor (DOM-Free) ─────────────────────

const BLOCK_BOUNDARY_TAG_RE =
  /<\/?(?:p|div|li|ul|ol|h[1-6]|blockquote|table|thead|tbody|tfoot|tr|td|th|section|article|header|footer|hr)\b[^>]*>/gi;

function _splitHtmlIntoTextBlocks(html) {
  if (!html || typeof html !== 'string') return [];

  // Drop script/style contents completely
  const cleaned = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, ' ');

  const rawChunks = cleaned.split(BLOCK_BOUNDARY_TAG_RE);
  const blocks = [];

  for (const chunk of rawChunks) {
    if (!chunk) continue;
    const stripped = _decodeHtmlEntities(chunk.replace(/<[^>]+>/g, ''))
      .replace(/\s+/g, ' ')
      .trim();
    if (stripped) {
      blocks.push(stripped);
    }
  }

  return blocks;
}

function _buildSnippet(text, start, end, maxLen = MAX_SNIPPET_CHARS) {
  if (text.length <= maxLen) return text;

  const citeMid = Math.floor((start + end) / 2);
  let winStart = Math.max(0, citeMid - Math.floor(maxLen / 2));
  let winEnd = winStart + maxLen;

  if (winEnd > text.length) {
    winEnd = text.length;
    winStart = Math.max(0, winEnd - maxLen);
  }

  // Snap to word boundaries where sensible
  if (winStart > 0) {
    const spaceAfter = text.indexOf(' ', winStart);
    if (spaceAfter !== -1 && spaceAfter < start && spaceAfter - winStart < 24) {
      winStart = spaceAfter + 1;
    }
  }
  if (winEnd < text.length) {
    const spaceBefore = text.lastIndexOf(' ', winEnd);
    if (spaceBefore > end && winEnd - spaceBefore < 24) {
      winEnd = spaceBefore;
    }
  }

  let out = text.slice(winStart, winEnd).trim();
  if (winStart > 0) out = `\u2026${out}`;
  if (winEnd < text.length) out = `${out}\u2026`;
  return out;
}

export function extractMentionsFromFolderHtml(
  html,
  { folderId = '', folderName = '', parentName = '' } = {},
) {
  const blocks = _splitHtmlIntoTextBlocks(html);
  const mentions = [];

  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    const blockText = blocks[blockIndex];
    const citations = parseCitationsInText(blockText);
    if (citations.length === 0) continue;

    // Deduplicate per block:
    // - Same (key, par) emitted once.
    // - If both (key, '1') and (key, null) appear in the same block, prefer the specific paragraph mention.
    const hasSpecificParForKey = new Set();
    for (const c of citations) {
      if (c.par) hasSpecificParForKey.add(c.key);
    }

    const seen = new Set();
    for (const c of citations) {
      if (!c.par && hasSpecificParForKey.has(c.key)) continue;
      const dedupeKey = `${c.key}|${c.par || ''}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      mentions.push({
        key: c.key,
        kind: c.kind,
        num: c.num,
        par: c.par,
        folderId,
        folderName,
        parentName,
        snippet: _buildSnippet(blockText, c.start, c.end),
        blockIndex,
      });
    }
  }

  return mentions;
}

// ─── 7. Strict PDF Highlight Backlink Provision Key Resolver ────────────────

const HIGHLIGHT_HEADER_START_RE =
  /^(?:(Article|Art\.?|Section|Sec\.?|Rule)\s+|(§)\s*)(\d{1,4}(?:-[A-Za-z]{1,3}|[A-Za-z])?)(?![A-Za-z0-9])/i;

const HIGHLIGHT_PAR_START_RE =
  /^(?:\(\s*(\d{1,2}[A-Za-z]?|[A-Za-z])\s*\)|(?:Par\.?|Paragraph)\s*\(?(\d{1,2}[A-Za-z]?|[A-Za-z])\)?(?![A-Za-z0-9]))/i;

function _escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function _findTextPositionInPage(pageText, snippet) {
  if (!pageText || !snippet) return -1;

  const exact = pageText.indexOf(snippet);
  if (exact !== -1) return exact;

  const prefix = snippet.slice(0, 60).trim();
  if (prefix) {
    const prefixIdx = pageText.indexOf(prefix);
    if (prefixIdx !== -1) return prefixIdx;
  }

  // Whitespace-flexible fallback on first 8 tokens
  const tokens = snippet.split(/\s+/).filter(Boolean).slice(0, 8);
  if (tokens.length > 0) {
    const flexRe = new RegExp(tokens.map(_escapeRegex).join('\\s+'), 'i');
    const m = flexRe.exec(pageText);
    if (m) return m.index;
  }

  return -1;
}

function _findLastProvisionHeaderInText(text) {
  if (!text || typeof text !== 'string') return null;
  const headers = _scanValidProvisionHeaders(text);
  if (headers.length === 0) return null;
  return headers[headers.length - 1];
}

export function resolveHighlightProvisionKey(ann, pageTexts = []) {
  if (!ann || typeof ann.highlighted_text !== 'string') return null;
  const raw = ann.highlighted_text.trim();
  if (!raw) return null;

  // 1. Direct provision header highlight (e.g., "Art. 2205.", "Section 49", "Rule 110", "Art. 2205(1)")
  const hm = HIGHLIGHT_HEADER_START_RE.exec(raw);
  if (hm) {
    const rawPrefix = hm[1] || hm[2] || '';
    const num = hm[3];
    const { kind } = _classifyPrefix(rawPrefix);
    const key = _normalizeProvisionKey(kind, num);
    const parMatch = _matchLeadingParSuffix(raw.slice(hm[0].length));
    return {
      key,
      kind,
      num,
      par: parMatch ? parMatch.par : null,
    };
  }

  // 2. Numbered/lettered paragraph anchor highlight (e.g., "(1) For loss...", "(a) ...", "Par. 1")
  const pm = HIGHLIGHT_PAR_START_RE.exec(raw);
  if (pm) {
    const par = String(pm[1] || pm[2]).toLowerCase();
    const pages = Array.isArray(pageTexts) ? pageTexts : [];
    const pageIdx = Math.max(0, (Number(ann.page) || 1) - 1);
    const curPage = typeof pages[pageIdx] === 'string' ? pages[pageIdx] : '';

    let parentHeader = null;
    if (curPage) {
      const pos = _findTextPositionInPage(curPage, raw);
      const beforeCur = pos >= 0 ? curPage.slice(0, pos) : curPage;
      parentHeader = _findLastProvisionHeaderInText(beforeCur);
    }

    if (!parentHeader && pageIdx > 0 && typeof pages[pageIdx - 1] === 'string') {
      const prevTail = pages[pageIdx - 1].slice(-4000);
      parentHeader = _findLastProvisionHeaderInText(prevTail);
    }

    if (parentHeader) {
      return {
        key: parentHeader.key,
        kind: parentHeader.kind,
        num: parentHeader.num,
        par,
      };
    }

    return null;
  }

  // 3. Arbitrary prose highlight -> strictly excluded
  return null;
}

// ─── 8 & 9. Note Source Metadata Wrapper & Parser ───────────────────────────

const OUTER_NOTE_WRAPPER_RE =
  /^\s*<div\s+data-note-type=["'](?:case|general)["'][^>]*>([\s\S]*)<\/div>\s*$/i;

const OPENING_NOTE_WRAPPER_RE =
  /^\s*<div\s+data-note-type=["'](?:case|general)["']([^>]*)>/i;

export function wrapNoteWithSourceMeta(html, { folderId = '', topic = '', type = 'general' } = {}) {
  const safeType = type === 'case' ? 'case' : 'general';
  let inner = String(html ?? '');

  // Avoid double-wrapping if already wrapped in a note-type div
  const existing = inner.match(OUTER_NOTE_WRAPPER_RE);
  if (existing) {
    inner = existing[1];
  }

  const attrs = [`data-note-type="${safeType}"`];
  if (folderId) {
    attrs.push(`data-source-folder-id="${_escapeAttr(folderId)}"`);
  }
  if (topic) {
    attrs.push(`data-source-topic="${_escapeAttr(topic)}"`);
  }

  return `<div ${attrs.join(' ')}>${inner}</div>`;
}

function _readHtmlAttr(attrChunk, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(attrChunk);
  if (!m) return null;
  const val = _decodeHtmlEntities(m[1] !== undefined ? m[1] : m[2]);
  return val || null;
}

export function parseNoteSourceMeta(noteHtml) {
  if (!noteHtml || typeof noteHtml !== 'string') {
    return { folderId: null, topic: null };
  }
  const m = OPENING_NOTE_WRAPPER_RE.exec(noteHtml);
  if (!m) {
    return { folderId: null, topic: null };
  }
  const attrChunk = m[1] || '';
  return {
    folderId: _readHtmlAttr(attrChunk, 'data-source-folder-id'),
    topic: _readHtmlAttr(attrChunk, 'data-source-topic'),
  };
}
