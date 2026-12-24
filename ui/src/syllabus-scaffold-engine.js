// ─── Pure Syllabus-to-Folder Scaffolding Engine (DOM-free) ──────────────────
// Parses pasted plain-text or tab-separated syllabus outlines into a clean,
// deduplicated folder tree ready for batch creation via dbCreateFolder().

const ROMAN_RE = /^(M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3}))$/;

// Structural heading keywords commonly used in law school syllabi.
// Intentionally excludes ambiguous abbreviations like "Sec." / "Art." so
// legal citations inside topic names remain intact.
const STRUCTURAL_KW_SOURCE =
  '(?:Week|Module|Chapter|Part|Unit|Topic|Lecture|Session)';

const HEADER_TOKENS = new Set([
  'week', 'wk', 'module', 'mod', 'chapter', 'chap', 'part', 'unit',
  'topic', 'topics', 'subtopic', 'subtopics', 'lecture', 'session',
  'date', 'dates', 'schedule', 'day', 'reading', 'readings', 'cases',
  'case', 'assignment', 'assignments', 'material', 'materials',
  'reference', 'references', 'remarks', 'notes', 'description',
  'coverage', 'hours', 'no', '#', 'title', 'subject', 'outline',
  'activity', 'activities', 'assessment', 'output', 'deadline',
  'required readings', 'assigned cases', 'key topics', 'lesson',
]);

const BOILERPLATE_PREFIX_RE =
  /^(?:professor|prof\.?|instructor|faculty|lecturer|dean|ta|teaching\s+assistant|office\s*hours?|room|venue|classroom|schedule|class\s+hours?|email|e-?mail|phone|tel\.?|contact|pre-?requisites?|co-?requisites?|course\s*code|course\s*title|course\s*description|course\s*objectives?|course\s*outcome(?:s)?|credit\s*units?|units?|section|term|semester|academic\s*year|s\.?\s*y\.?|a\.?\s*y\.?|textbook(?:s)?|primary\s+text(?:book)?|reference(?:s|books)?|grading\s*system|class\s*policies?|attendance|zoom\s+link|google\s+classroom)\s*[:\-–—]/i;

const MONTH_NAME_SOURCE =
  '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';

const DATE_EXPR_SOURCE =
  `(?:${MONTH_NAME_SOURCE}\\.?\\s+\\d{1,2}(?:\\s*[-–—]\\s*(?:${MONTH_NAME_SOURCE}\\.?\\s+)?\\d{1,2})?(?:,?\\s*\\d{2,4})?|\\d{1,2}[/-]\\d{1,2}(?:[/-]\\d{2,4})?|\\d{4}-\\d{2}-\\d{2})`;

const BARE_DATE_LINE_RE = new RegExp(`^\\s*${DATE_EXPR_SOURCE}(?:\\s*[-–—,/&]\\s*${DATE_EXPR_SOURCE})*\\s*$`, 'i');
const DATE_CELL_RE = new RegExp(`^${DATE_EXPR_SOURCE}(?:\\s*[-–—,/&]\\s*${DATE_EXPR_SOURCE})*$`, 'i');

const PAGE_HINT_SOURCE = '(?:pp?\\.?\\s*\\d+(?:\\s*[-–—to,]+\\s*\\d+)*|pages?\\s*\\d+(?:\\s*[-–—to,]+\\s*\\d+)*)';
const BARE_PAGE_LINE_RE = new RegExp(`^\\s*\\(?${PAGE_HINT_SOURCE}\\)?\\s*$`, 'i');

// Trailing page hints like "(pp. 12-40)", ", pp. 1-15", " - p. 5"
const TRAILING_PAREN_PAGES_RE = new RegExp(`\\s*\\(\\s*${PAGE_HINT_SOURCE}\\s*\\)\\s*$`, 'i');
const TRAILING_PAGES_RE = new RegExp(`(?:\\s*[,;\\-–—|]\\s*|\\s+)${PAGE_HINT_SOURCE}\\s*$`, 'i');

// Trailing dates like "(Aug 12)", "(08/12/2026)", " - Aug 12", ", 08/12/2026"
const TRAILING_PAREN_DATE_RE = new RegExp(`\\s*\\(\\s*${DATE_EXPR_SOURCE}(?:\\s*[-–—&,]\\s*${DATE_EXPR_SOURCE})*\\s*\\)\\s*$`, 'i');
const TRAILING_SEP_DATE_RE = new RegExp(`\\s*[,;\\-–—|]\\s*${DATE_EXPR_SOURCE}(?:\\s*[-–—&,]\\s*${DATE_EXPR_SOURCE})*\\s*$`, 'i');
const TRAILING_SPACE_DATE_RE = new RegExp(`\\s+${DATE_EXPR_SOURCE}\\s*$`, 'i');

// Case citation detectors (applied ONLY on body text after leading heading marker is stripped,
// so headings like "V. Remedies" or "Part V. Remedies" never false-positive as "v.").
const CASE_VERSUS_RE = /\S\s+(?:v\.|vs\.?|versus)\s+\S/i;
const CASE_GR_RE = /\bG\.?\s*R\.?\s*(?:Nos?\.?|#)?\s*(?:L[-\s]?)?\d{3,}/i;
const CASE_AM_RE = /\bA\.?\s*M\.?\s*(?:Nos?\.?|#)\s*[A-Z0-9-]+/i;
const CASE_AC_RE = /\bA\.?\s*C\.?\s*(?:Nos?\.?|#)\s*[A-Z0-9-]+/i;
const CASE_L_NUM_RE = /\bL-\d{3,}\b/;
const CASE_PREFIX_RE = /^(?:People|Republic|Heirs\s+of|Spouses|Sps\.)\s+(?:of\s+the\s+Philippines\s+)?(?:v\.|vs\.?)\s+/i;

const BARE_URL_RE = /^https?:\/\/\S+$/i;
const BARE_EMAIL_RE = /^\S+@\S+\.\S+$/;
const DIVIDER_RE = /^[\s\-=_*~•·|]+$/;

// Rank hierarchy: lower rank number = higher-level folder.
const KIND_RANK = {
  part: 5,
  roman: 10,
  chapter: 15,
  keyword: 20,      // Week, Module, Unit, Topic, Lecture, Session
  upper_alpha: 30,  // A., B., C.
  arabic: 40,       // 1., 2., 3.
  dotted_2: 45,     // 1.1
  dotted_3: 50,     // 1.1.1
  lower_alpha: 55,  // a., b., c.
  lower_roman: 60,  // i., ii., iii.
  bullet: 70,       // -, *, •
  indent: 75,       // bare indented line
  plain: 80,        // unprefixed line at top level or current scope
};

function _collapseSpaces(str) {
  return String(str || '').replace(/\s+/g, ' ').trim();
}

function _stripTrailingNoise(text) {
  let s = String(text || '').trim();
  if (!s) return '';

  // Repeatedly strip trailing page hints, dates, and dangling separators
  for (let i = 0; i < 4; i++) {
    const prev = s;
    s = s.replace(TRAILING_PAREN_PAGES_RE, '');
    s = s.replace(TRAILING_PAREN_DATE_RE, '');
    s = s.replace(TRAILING_PAGES_RE, '');
    s = s.replace(TRAILING_SEP_DATE_RE, '');
    s = s.replace(TRAILING_SPACE_DATE_RE, '');
    // Strip trailing empty parens left behind
    s = s.replace(/\s*\(\s*\)\s*$/, '');
    // Strip dangling separators / colons / semicolons
    s = s.replace(/\s*[:;,\-–—|]+\s*$/, '');
    s = _collapseSpaces(s);
    if (s === prev) break;
  }

  return s;
}

function _isHeaderToken(cell) {
  const norm = _collapseSpaces(cell)
    .toLowerCase()
    .replace(/[:.\-–—_()[\]]/g, '')
    .trim();
  if (!norm) return false;
  return HEADER_TOKENS.has(norm);
}

function _isTableHeaderRow(cells) {
  const nonEmpty = cells.map(c => _collapseSpaces(c)).filter(Boolean);
  if (nonEmpty.length < 2) return false;
  let headerHits = 0;
  for (const c of nonEmpty) {
    if (_isHeaderToken(c)) headerHits++;
  }
  return headerHits >= 2 && headerHits >= nonEmpty.length - 1;
}

function _isNoiseCell(cell) {
  const s = _collapseSpaces(cell);
  if (!s) return true;
  if (DATE_CELL_RE.test(s)) return true;
  if (BARE_PAGE_LINE_RE.test(s)) return true;
  if (BARE_URL_RE.test(s)) return true;
  if (BARE_EMAIL_RE.test(s)) return true;
  if (DIVIDER_RE.test(s)) return true;
  return false;
}

function _isStandaloneMarker(str) {
  const s = _collapseSpaces(str);
  if (!s) return false;
  if (new RegExp(`^${STRUCTURAL_KW_SOURCE}\\s+(?:\\d+|[IVXLCDM]+)\\s*[:.\\-–—]?$`, 'i').test(s)) return true;
  if (/^[IVXLCDM]+[.)]?$/.test(s) && s.length <= 6 && ROMAN_RE.test(s.replace(/[.)]$/, ''))) return true;
  if (/^[A-Za-z][.)]$/.test(s)) return true;
  if (/^\d+(?:\.\d+)*[.)]?$/.test(s)) return true;
  return false;
}

function _extractTsvLine(rawLine) {
  // Preserve leading indent from first column only when not empty date
  const rawCells = rawLine.split('\t');
  const trimmed = rawCells.map(c => _collapseSpaces(c));

  if (_isTableHeaderRow(trimmed)) return { skip: true };

  // Drop empty cells, pure dates, page refs, URLs, emails
  const meaningful = [];
  for (const cell of trimmed) {
    if (_isNoiseCell(cell)) continue;
    meaningful.push(cell);
  }
  if (meaningful.length === 0) return { skip: true };

  const first = meaningful[0];
  const second = meaningful[1] || '';

  // Combine marker column + topic column (e.g. "Week 1" + "General Provisions")
  if (meaningful.length >= 2 && _isStandaloneMarker(first)) {
    const cleanFirst = first.replace(/\s*[:\-–—]+\s*$/, '');
    const cleanSecond = second;
    // If bare number like "1", format as "1. Topic"
    if (/^\d+$/.test(cleanFirst)) {
      return { skip: false, text: `${cleanFirst}. ${cleanSecond}` };
    }
    // If "Week 1" / "Module 2" / "Part I", format as "Week 1 - Topic"
    if (new RegExp(`^${STRUCTURAL_KW_SOURCE}\\s+`, 'i').test(cleanFirst)) {
      return { skip: false, text: `${cleanFirst} - ${cleanSecond}` };
    }
    // If "I." / "A." / "1.1", join with space
    return { skip: false, text: `${cleanFirst} ${cleanSecond}` };
  }

  return { skip: false, text: first };
}

function _extractPipeLine(rawLine) {
  const inner = rawLine.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = inner.split('|').map(c => _collapseSpaces(c));

  // Markdown separator row: | --- | --- |
  if (cells.every(c => !c || /^:?-{2,}:?$/.test(c))) {
    return { skip: true };
  }
  if (_isTableHeaderRow(cells)) return { skip: true };

  const meaningful = cells.filter(c => !_isNoiseCell(c));
  if (meaningful.length === 0) return { skip: true };

  if (meaningful.length >= 2 && _isStandaloneMarker(meaningful[0])) {
    const first = meaningful[0].replace(/\s*[:\-–—]+\s*$/, '');
    if (/^\d+$/.test(first)) {
      return { skip: false, text: `${first}. ${meaningful[1]}` };
    }
    if (new RegExp(`^${STRUCTURAL_KW_SOURCE}\\s+`, 'i').test(first)) {
      return { skip: false, text: `${first} - ${meaningful[1]}` };
    }
    return { skip: false, text: `${first} ${meaningful[1]}` };
  }
  return { skip: false, text: meaningful[0] };
}

function _isBoilerplateLine(text) {
  const s = _collapseSpaces(text);
  if (!s) return true;
  if (DIVIDER_RE.test(s)) return true;
  if (BARE_DATE_LINE_RE.test(s)) return true;
  if (BARE_PAGE_LINE_RE.test(s)) return true;
  if (BARE_URL_RE.test(s)) return true;
  if (BARE_EMAIL_RE.test(s)) return true;
  if (BOILERPLATE_PREFIX_RE.test(s)) return true;
  if (/^\d+\s*units?$/i.test(s)) return true;
  if (/^room\s+\w+$/i.test(s)) return true;
  return false;
}

function _isCaseCitation(bodyText) {
  const s = _collapseSpaces(bodyText);
  if (!s) return false;
  if (CASE_GR_RE.test(s)) return true;
  if (CASE_AM_RE.test(s)) return true;
  if (CASE_AC_RE.test(s)) return true;
  if (CASE_L_NUM_RE.test(s)) return true;
  if (CASE_PREFIX_RE.test(s)) return true;
  if (CASE_VERSUS_RE.test(s)) return true;
  return false;
}

function _measureIndent(rawLine) {
  let width = 0;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (ch === ' ') width += 1;
    else if (ch === '\t') width += 2;
    else break;
  }
  return width;
}

function _isRomanStr(str) {
  return Boolean(str) && ROMAN_RE.test(str);
}

/**
 * Classifies a cleaned line into { kind, marker, body, isBullet, isKeyword }.
 * Uses prevKind to disambiguate single uppercase "I." (Roman 1 vs letter I after H.)
 * and single lowercase "i." (letter i after h. vs lower Roman numeral).
 */
function _classifyLine(text, indent, prevKindAtSameIndent) {
  const s = _collapseSpaces(text);

  // 1. Part / Chapter / Week / Module / Unit / Topic / Lecture / Session
  const kwRe = new RegExp(
    `^(${STRUCTURAL_KW_SOURCE}\\s+(?:\\d+|[IVXLCDM]+))(?:\\s*([:.\\-–—])\\s*|\\s+)?(.*)$`,
    'i',
  );
  const kwMatch = s.match(kwRe);
  if (kwMatch) {
    const marker = _collapseSpaces(kwMatch[1]);
    const kwWord = marker.split(/\s+/)[0].toLowerCase();
    const rest = _collapseSpaces(kwMatch[3] || '');
    const kind = kwWord === 'part' ? 'part' : kwWord === 'chapter' ? 'chapter' : 'keyword';
    return {
      kind,
      marker,
      body: rest,
      formattedWithPrefix: rest ? `${marker} - ${rest}` : marker,
      formattedWithoutPrefix: rest || marker,
      isBullet: false,
    };
  }

  // 2. Dotted multi-level Arabic numbers: 1.1.1, 1.1, 2.3.4
  const dottedMatch = s.match(/^(\d+(?:\.\d+)+)\.?[)\s]*(.*)$/);
  if (dottedMatch && dottedMatch[2]) {
    const marker = dottedMatch[1];
    const parts = marker.split('.');
    const body = _collapseSpaces(dottedMatch[2].replace(/^[\-–—:]\s*/, ''));
    return {
      kind: parts.length >= 3 ? 'dotted_3' : 'dotted_2',
      marker,
      body,
      formattedWithPrefix: `${marker} ${body}`,
      formattedWithoutPrefix: body,
      isBullet: false,
    };
  }

  // 3. Uppercase Roman numerals: I., II., III., IV., V., etc.
  const romanMatch = s.match(/^([IVXLCDM]+)[.)]\s+(.+)$/);
  if (romanMatch && _isRomanStr(romanMatch[1])) {
    const token = romanMatch[1];
    const body = _collapseSpaces(romanMatch[2]);
    // Disambiguate "I." following "H." in an A-Z list
    const looksLikeAlphaI = token === 'I' && prevKindAtSameIndent === 'upper_alpha';
    const kind = looksLikeAlphaI ? 'upper_alpha' : 'roman';
    return {
      kind,
      marker: `${token}.`,
      body,
      formattedWithPrefix: `${token}. ${body}`,
      formattedWithoutPrefix: body,
      isBullet: false,
    };
  }

  // 4. Uppercase single letter: A., B., C., ...
  const upperAlphaMatch = s.match(/^([A-Z])[.)]\s+(.+)$/);
  if (upperAlphaMatch) {
    const token = upperAlphaMatch[1];
    const body = _collapseSpaces(upperAlphaMatch[2]);
    return {
      kind: 'upper_alpha',
      marker: `${token}.`,
      body,
      formattedWithPrefix: `${token}. ${body}`,
      formattedWithoutPrefix: body,
      isBullet: false,
    };
  }

  // 5. Arabic single number: 1., 2., 1), 2)
  const arabicMatch = s.match(/^(\d+)[.)]\s+(.+)$/);
  if (arabicMatch) {
    const token = arabicMatch[1];
    const body = _collapseSpaces(arabicMatch[2]);
    return {
      kind: 'arabic',
      marker: `${token}.`,
      body,
      formattedWithPrefix: `${token}. ${body}`,
      formattedWithoutPrefix: body,
      isBullet: false,
    };
  }

  // 6. Lowercase Roman numerals (multi-char like ii., iii., iv.) or single i./v./x.
  const lowerRomanMatch = s.match(/^([ivxlcdm]+)[.)]\s+(.+)$/);
  if (lowerRomanMatch && _isRomanStr(lowerRomanMatch[1].toUpperCase())) {
    const token = lowerRomanMatch[1];
    const body = _collapseSpaces(lowerRomanMatch[2]);
    const isMulti = token.length >= 2;
    const looksLikeLowerAlpha = !isMulti && prevKindAtSameIndent === 'lower_alpha';
    const kind = looksLikeLowerAlpha ? 'lower_alpha' : isMulti ? 'lower_roman' : 'lower_alpha';
    return {
      kind,
      marker: `${token}.`,
      body,
      formattedWithPrefix: `${token}. ${body}`,
      formattedWithoutPrefix: body,
      isBullet: false,
    };
  }

  // 7. Lowercase single letter: a., b., c., ...
  const lowerAlphaMatch = s.match(/^([a-z])[.)]\s+(.+)$/);
  if (lowerAlphaMatch) {
    const token = lowerAlphaMatch[1];
    const body = _collapseSpaces(lowerAlphaMatch[2]);
    return {
      kind: 'lower_alpha',
      marker: `${token}.`,
      body,
      formattedWithPrefix: `${token}. ${body}`,
      formattedWithoutPrefix: body,
      isBullet: false,
    };
  }

  // 8. Bullet items: -, *, •, ·, –
  const bulletMatch = s.match(/^(?:[-*•·–—]|o\s+)\s*(.+)$/);
  if (bulletMatch && bulletMatch[1]) {
    const body = _collapseSpaces(bulletMatch[1]);
    return {
      kind: 'bullet',
      marker: '',
      body,
      // Bullets are not numbering, so strip the bullet symbol even when keepPrefix is true
      formattedWithPrefix: body,
      formattedWithoutPrefix: body,
      isBullet: true,
    };
  }

  // 9. Plain or indented line
  return {
    kind: indent > 0 ? 'indent' : 'plain',
    marker: '',
    body: s,
    formattedWithPrefix: s,
    formattedWithoutPrefix: s,
    isBullet: false,
  };
}

function _normFolderName(str) {
  return String(str || '')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function _stripLeadingPrefixForMatch(str) {
  let s = String(str || '').trim();
  const kwRe = new RegExp(`^${STRUCTURAL_KW_SOURCE}\\s+(?:\\d+|[IVXLCDM]+)\\s*[:.\\-–—]?\\s*`, 'i');
  if (kwRe.test(s)) {
    const stripped = s.replace(kwRe, '').trim();
    return stripped || s;
  }
  s = s.replace(/^\d+(?:\.\d+)*[.)]?\s+/, '');
  s = s.replace(/^[IVXLCDMivxlcdm]+[.)]\s+/, '');
  s = s.replace(/^[A-Za-z][.)]\s+/, '');
  s = s.replace(/^[-*•·–—]\s+/, '');
  return s.trim();
}

function _findMatchingExistingFolder(node, existingFolders, subjectId, realParentFolderId) {
  if (!Array.isArray(existingFolders) || existingFolders.length === 0) return null;

  const targetParent = realParentFolderId || null;
  const siblings = existingFolders.filter(f => {
    if (!f || !f.id) return false;
    if (subjectId && f.subject_id && f.subject_id !== subjectId) return false;
    if (subjectId && !f.subject_id) return false;
    return (f.parent_folder_id || null) === targetParent;
  });
  if (siblings.length === 0) return null;

  const normName = _normFolderName(node.name);
  const normRaw = _normFolderName(node.rawName);
  const normStripped = _normFolderName(_stripLeadingPrefixForMatch(node.name));

  // First pass: exact normalized match
  for (const f of siblings) {
    const fNorm = _normFolderName(f.name);
    if (fNorm && (fNorm === normName || fNorm === normRaw)) {
      return f;
    }
  }

  // Second pass: prefix-stripped normalized match (only when meaningful >= 2 chars)
  if (normStripped.length >= 2) {
    for (const f of siblings) {
      const fStripped = _normFolderName(_stripLeadingPrefixForMatch(f.name));
      if (fStripped.length >= 2 && fStripped === normStripped) {
        return f;
      }
    }
  }

  return null;
}

/**
 * Parses a pasted syllabus outline into a hierarchical list of scaffold nodes.
 *
 * @param {string} rawText
 * @param {object} [options]
 * @param {Array}  [options.existingFolders=[]] - Existing folder records ({ id, name, subject_id, parent_folder_id })
 * @param {string|null} [options.subjectId=null]
 * @param {string|null} [options.parentFolderId=null]
 * @param {number} [options.maxDepth=2] - 1, 2, or 3 (depth values in output are 0-indexed)
 * @param {boolean} [options.skipCases=true]
 * @param {boolean} [options.keepPrefix=true]
 * @returns {{ nodes: Array, stats: { totalParsed: number, toCreate: number, existingReused: number, skippedCases: number } }}
 */
export function parseSyllabusToFolderTree(
  rawText,
  {
    existingFolders = [],
    subjectId = null,
    parentFolderId = null,
    maxDepth = 2,
    skipCases = true,
    keepPrefix = true,
  } = {},
) {
  const safeMaxDepth = Math.max(1, Math.min(3, Number(maxDepth) || 2));
  const emptyStats = { totalParsed: 0, toCreate: 0, existingReused: 0, skippedCases: 0 };

  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { nodes: [], stats: emptyStats };
  }

  const lines = rawText.replace(/\r\n?/g, '\n').split('\n');
  const nodes = [];
  const stats = { ...emptyStats };

  // Active hierarchy stack of entries:
  // { rank, indent, kind, rawDepth, tempKey, resolvedFolderId, survivingTempKey }
  const stack = [];
  // Tracks duplicate sibling names generated inside the same paste
  const createdKeysByParent = new Map();
  let lastKindByIndent = new Map();
  let seq = 0;

  for (const rawLine of lines) {
    if (!rawLine || !rawLine.trim()) continue;

    const indent = _measureIndent(rawLine);
    let candidateText = '';

    if (rawLine.includes('\t')) {
      const tsv = _extractTsvLine(rawLine);
      if (tsv.skip) continue;
      candidateText = tsv.text;
    } else if (rawLine.trim().includes('|') && rawLine.trim().split('|').length >= 2) {
      const piped = _extractPipeLine(rawLine);
      if (piped.skip) continue;
      candidateText = piped.text;
    } else {
      candidateText = rawLine.trim();
    }

    if (_isBoilerplateLine(candidateText)) continue;

    // Strip trailing dates / page refs BEFORE checking empty/boilerplate again
    const cleaned = _stripTrailingNoise(candidateText);
    if (!cleaned || _isBoilerplateLine(cleaned)) continue;

    const prevKind = lastKindByIndent.get(indent) || null;
    const classified = _classifyLine(cleaned, indent, prevKind);
    const rank = KIND_RANK[classified.kind] ?? KIND_RANK.plain;

    // Check case citation on body text (avoids false-positives on "V. Remedies")
    const isCase = _isCaseCitation(classified.body);

    // Pop stack entries that are NOT strict ancestors of this line
    if (classified.kind === 'bullet' || classified.kind === 'indent') {
      // Bullets / indented lines nest under any shallower indent or any non-bullet/non-indent heading
      while (stack.length > 0) {
        const top = stack[stack.length - 1];
        if (top.kind === classified.kind) {
          if (indent > top.indent) break;
          stack.pop();
        } else if (top.rank < rank && indent >= top.indent) {
          break;
        } else if (indent > top.indent) {
          break;
        } else {
          stack.pop();
        }
      }
    } else if (classified.kind === 'plain') {
      // Plain unprefixed lines at indent 0 start a new root group unless they are indented
      if (indent === 0) {
        stack.length = 0;
      } else {
        while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
          stack.pop();
        }
      }
    } else {
      // Numbered / lettered / structural headings: pop equal or lower rank
      while (stack.length > 0) {
        const top = stack[stack.length - 1];
        if (top.rank < rank) break;
        if (top.kind === classified.kind) {
          stack.pop();
          break;
        }
        // If same rank family (e.g. dotted_2 vs dotted_2) or deeper rank, pop
        stack.pop();
      }
    }

    const rawDepth = stack.length;

    // If this is a case citation and skipCases is enabled, record it as skipped
    if (isCase && skipCases) {
      const parentEntry = [...stack].reverse().find(e => e.survivingTempKey);
      const displayDepth = Math.min(rawDepth, safeMaxDepth - 1);
      const tempKey = `syl_node_${seq++}`;
      const rawName = _collapseSpaces(classified.formattedWithPrefix || cleaned);
      const name = _collapseSpaces(keepPrefix ? classified.formattedWithPrefix : classified.formattedWithoutPrefix);

      nodes.push({
        tempKey,
        parentTempKey: parentEntry ? parentEntry.survivingTempKey : null,
        depth: displayDepth,
        rawName,
        name: name || rawName,
        kind: 'case',
        status: 'skip_case',
        existingFolderId: null,
        checked: false,
      });
      stats.totalParsed += 1;
      stats.skippedCases += 1;
      lastKindByIndent.set(indent, classified.kind);
      continue;
    }

    // Track stack state for non-case lines even if beyond maxDepth so siblings align properly
    lastKindByIndent.set(indent, classified.kind);

    if (rawDepth >= safeMaxDepth) {
      // Deeper than selected maxDepth: do not flatten into wrong level
      stack.push({
        rank,
        indent,
        kind: classified.kind,
        rawDepth,
        tempKey: null,
        resolvedFolderId: null,
        survivingTempKey: null,
      });
      continue;
    }

    const parentEntry = stack.length > 0 ? stack[stack.length - 1] : null;
    const parentTempKey = parentEntry?.survivingTempKey || null;
    const realParentFolderId = parentEntry ? parentEntry.resolvedFolderId : (parentFolderId || null);

    const rawName = _collapseSpaces(classified.formattedWithPrefix || cleaned);
    const name = _collapseSpaces(
      keepPrefix ? classified.formattedWithPrefix : classified.formattedWithoutPrefix,
    );
    if (!name) continue;

    // Check against existing folders at the exact same (subjectId, realParentFolderId) level.
    // Only check when parent either is root/target OR already resolved to an existing folder ID.
    let matchedExisting = null;
    if (!parentEntry || parentEntry.resolvedFolderId !== null) {
      matchedExisting = _findMatchingExistingFolder(
        { name, rawName },
        existingFolders,
        subjectId,
        realParentFolderId,
      );
    }

    // Deduplicate identical sibling entries within the same paste under the same parent
    const dedupeScope = parentTempKey || '__root__';
    if (!createdKeysByParent.has(dedupeScope)) {
      createdKeysByParent.set(dedupeScope, new Map());
    }
    const scopeMap = createdKeysByParent.get(dedupeScope);
    const normSelf = _normFolderName(name);
    if (scopeMap.has(normSelf)) {
      // Reuse the earlier parsed entry on the stack so children nest cleanly
      const existingEntry = scopeMap.get(normSelf);
      stack.push({
        rank,
        indent,
        kind: classified.kind,
        rawDepth,
        tempKey: existingEntry.tempKey,
        resolvedFolderId: existingEntry.resolvedFolderId,
        survivingTempKey: existingEntry.tempKey,
      });
      continue;
    }

    const tempKey = `syl_node_${seq++}`;
    const node = {
      tempKey,
      parentTempKey,
      depth: rawDepth,
      rawName,
      name,
      kind: isCase ? 'case' : classified.kind,
      status: matchedExisting ? 'exists' : 'create',
      existingFolderId: matchedExisting ? matchedExisting.id : null,
      checked: matchedExisting ? false : true,
    };

    nodes.push(node);
    stats.totalParsed += 1;
    if (matchedExisting) {
      stats.existingReused += 1;
    } else {
      stats.toCreate += 1;
    }

    const stackEntry = {
      rank,
      indent,
      kind: classified.kind,
      rawDepth,
      tempKey,
      resolvedFolderId: matchedExisting ? matchedExisting.id : null,
      survivingTempKey: tempKey,
    };
    scopeMap.set(normSelf, stackEntry);
    stack.push(stackEntry);
  }

  return { nodes, stats };
}

/**
 * Returns an ordered list of nodes to create/reuse in strict parent-before-child order.
 *
 * Parent-chain preservation rule:
 * - If a child node with `status === 'create'` and `checked === true` sits under an
 *   unchecked `status === 'create'` parent, that parent (and any ancestor up the chain)
 *   is promoted and included (as a shallow copy with `checked: true`) before the child
 *   so checked subfolders are never orphaned or dropped silently.
 * - Any `status === 'exists'` ancestor referenced by a selected child is also included
 *   before the child so the caller can register `tempKey -> existingFolderId` in a single pass.
 * - `status === 'skip_case'` nodes are always excluded.
 *
 * @param {Array} nodes
 * @returns {Array}
 */
export function flattenSelectedScaffoldNodes(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];

  const byKey = new Map();
  for (const n of nodes) {
    if (n && n.tempKey) byKey.set(n.tempKey, n);
  }

  const includedKeys = new Set();

  for (const node of nodes) {
    if (!node || !node.tempKey) continue;
    if (node.status !== 'create' || !node.checked) continue;

    // Walk up parent chain with cycle guard
    let curr = node;
    const seen = new Set();
    while (curr && !seen.has(curr.tempKey)) {
      seen.add(curr.tempKey);
      if (curr.status === 'skip_case') break;
      includedKeys.add(curr.tempKey);
      curr = curr.parentTempKey ? byKey.get(curr.parentTempKey) || null : null;
    }
  }

  // Emit in original tree order (which is already parent-before-child), with a safe
  // fallback topological pass if callers reordered `nodes`.
  const result = [];
  const emitted = new Set();
  const visiting = new Set();

  function emit(node) {
    if (!node || !includedKeys.has(node.tempKey) || emitted.has(node.tempKey)) return;
    if (visiting.has(node.tempKey)) return;
    visiting.add(node.tempKey);
    if (node.parentTempKey && byKey.has(node.parentTempKey)) {
      emit(byKey.get(node.parentTempKey));
    }
    visiting.delete(node.tempKey);
    emitted.add(node.tempKey);

    if (node.status === 'create' && !node.checked) {
      // Promoted ancestor so child preserves its intended hierarchy
      result.push({ ...node, checked: true });
    } else {
      result.push(node);
    }
  }

  for (const node of nodes) {
    emit(node);
  }

  return result;
}
