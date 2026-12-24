// ═══════════════════════════════════════════════
// SEARCH — Expandable Multi-Scope Search (PDF Text, Highlights & Notes,
// Notepads & Case Digests, Folder Notes, Group Docs) + Cross-Span PDF Matching
// ═══════════════════════════════════════════════
import { S, isSubjectArchived } from './state.js';
import { closeOtherPanels, isUserScrolling, onScrollIdle } from './ui.js';
import { normalizeHexColor, getColorCategoryForHex } from './colors.js';
import { safeStorageGet } from './storage.js';
import { getOfflineRecord } from './offline.js';
import {
  getCachedPDF,
  getCachedPdfTextIndex,
  setCachedPdfTextIndex,
} from './pdfcache.js';
import { highlightAndScrollInElement } from './panel-find.js';
import {
  getAllTagsWithCounts,
  getAnnsForTag,
  getTopicNotesEntry,
  getAnnTags,
  jumpToAnn,
  openTopicNotesModal,
  loadTagsForPdf,
  pickTopicColor,
} from './tags.js';

let searchMode = 'pdf'; // 'pdf' | 'ann' (kept in sync with S.searchMode for backward compat)
let selectedColorFilter = ''; // '' | '#rrggbb'
let selectedTagFilter = '';   // '' | canonical tag display name
let selectedTagFilterKey = ''; // '' | lowercased trimmed tag key
let docScope = 'current';     // 'current' | 'all' (legacy mirror for Highlights & Notes bar)
let annScope = 'all';         // 'all' | 'highlights' | 'notes'

// Multi-scope & drawer state
let _activeScopeId = 'this_doc'; // 'this_doc' | 'folder:<id>' | 'subject:<id>' | 'all_subjects' | 'all_with_archived'
let _activeSourceFilter = 'all'; // 'all' | 'pdf_text' | 'annotations' | 'notepads' | 'folder_notes' | 'group_docs'
let _isExpanded = false;
let _currentScopes = [];
let _capturedGroupSubjectId = null;
let _folderNoteStepIdx = 0;
let _folderNoteMatchTotal = 0;

// Group Docs provider & cache
let _groupDocsProvider = null;
let _groupDocsFallbackLoaded = false;
const _groupDocTextCache = new Map(); // docId -> { name, plainText, modifiedTime, webViewLink }

// On-demand PDF text indexing state
let _unindexedPdfsInScope = [];
let _pdfIndexingActive = false;
let _pdfIndexingCancel = false;

// Active PDF plaintext accumulator for IndexedDB `pdf_text_index`
let _activePdfTextAccum = null; // { pdfId, totalPages, pages: string[] }
let _activePdfTextSaveTimer = null;

const ANN_PAGE_SIZE = 50;
const CROSS_PDF_CHUNK_SIZE = 10;
const MAX_MULTI_PDF_MATCHES_PER_PAGE = 6;
const MAX_MULTI_PDF_MATCHES_PER_DOC = 30;
const MAX_TEXT_DOC_MATCHES = 8;

const _HTML_ENTITY_MAP = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&mdash;': '—',
  '&ndash;': '–',
  '&hellip;': '…',
  '&ldquo;': '“',
  '&rdquo;': '”',
  '&lsquo;': '‘',
  '&rsquo;': '’',
};

const SOURCE_CHIPS = [
  { id: 'all', label: 'All' },
  { id: 'pdf_text', label: 'PDF Text' },
  { id: 'annotations', label: 'Highlights & Notes' },
  { id: 'notepads', label: 'Notepads & Digests' },
  { id: 'folder_notes', label: 'Folder Notes' },
  { id: 'group_docs', label: 'Group Docs' },
];

function _normTagKey(tagName) {
  return String(tagName || '').trim().toLowerCase();
}

function _escHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function _getCurTrueId() {
  return S.curPDF ? (S.curPDF.linked_pdf_id || S.curPDF.id || '') : '';
}

function _isFolderDocViewerVisible() {
  if (typeof document === 'undefined') return false;
  const fdv = document.getElementById('folder-doc-viewer');
  return Boolean(fdv && fdv.style && fdv.style.display !== 'none');
}

function _getActiveGroupNotesSubjectId() {
  if (typeof document === 'undefined') return null;
  const gPanel = document.getElementById('group-notes-panel');
  if (gPanel && gPanel.classList?.contains('open')) {
    return gPanel.dataset?.subjectId || S.activeGroupSubjectId || null;
  }
  return null;
}

function _getNoteTypeFast(noteHtml) {
  if (!noteHtml || typeof noteHtml !== 'string') return 'general';
  if (noteHtml.includes('data-note-type="case"') || noteHtml.includes("data-note-type='case'")) {
    return 'case';
  }
  return 'general';
}

// Fast regex plaintext extraction (strips <style>, <script>, <img>/base64, tags; never uses DOMParser)
function _htmlToPlainText(html) {
  if (!html || typeof html !== 'string') return '';
  if (html.indexOf('<') === -1 && html.indexOf('&') === -1) {
    return html.replace(/\s+/g, ' ').trim();
  }
  let s = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<img\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  if (s.indexOf('&') !== -1) {
    s = s.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (m, hex, dec, named) => {
      if (hex) {
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ' ';
      }
      if (dec) {
        const cp = parseInt(dec, 10);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ' ';
      }
      const key = `&${named.toLowerCase()};`;
      return Object.prototype.hasOwnProperty.call(_HTML_ENTITY_MAP, key) ? _HTML_ENTITY_MAP[key] : m;
    });
  }
  return s.replace(/\s+/g, ' ').trim();
}

// ═══════════════════════════════════════════════
// PURE EXPORTED SEARCH HELPERS (Unit-tested & shared)
// ═══════════════════════════════════════════════

/**
 * Build an XSS-safe context snippet centered around [matchStart, matchStart + matchLen),
 * escaping all raw text BEFORE wrapping the match in <mark class="sar-mark">.
 */
export function buildContextSnippet(plainText, matchStart, matchLen, maxLen = 150) {
  const text = String(plainText || '');
  if (!text) return '';
  const limit = Math.max(24, Number(maxLen) || 150);

  if (!Number.isFinite(matchStart) || !Number.isFinite(matchLen) || matchStart < 0 || matchLen <= 0 || matchStart >= text.length) {
    const sliced = text.length > limit ? text.slice(0, limit).trimEnd() + '…' : text;
    return _escHtml(sliced);
  }

  const mStart = Math.max(0, Math.floor(matchStart));
  const mEnd = Math.min(text.length, mStart + Math.floor(matchLen));
  const mLen = mEnd - mStart;

  const ctxBefore = Math.max(12, Math.floor((limit - mLen) / 2));
  let start = Math.max(0, mStart - ctxBefore);
  let end = Math.min(text.length, start + limit);
  if (end - start < limit && start > 0) {
    start = Math.max(0, end - limit);
  }
  // Never clip the match itself if limit >= mLen
  if (mStart < start) start = mStart;
  if (mEnd > end) end = Math.min(text.length, Math.max(end, mEnd));

  // Snap start forward to word boundary when safe
  if (start > 0) {
    const sp = text.indexOf(' ', start);
    if (sp > start && sp < mStart && sp - start < 14) start = sp + 1;
  }
  // Snap end backward to word boundary when safe
  if (end < text.length) {
    const sp = text.lastIndexOf(' ', end);
    if (sp > mEnd && end - sp < 14) end = sp;
  }

  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  const before = _escHtml(text.slice(start, mStart));
  const hit = _escHtml(text.slice(mStart, Math.min(end, mEnd)));
  const after = _escHtml(text.slice(Math.min(end, mEnd), end));
  return `${prefix}${before}<mark class="sar-mark">${hit}</mark>${after}${suffix}`;
}

// Strictly escapes all literal text BEFORE wrapping hits in <mark class="sar-mark"> (zero XSS)
function _buildMarkedExcerpt(plain, queryLower, maxLen = 150) {
  const text = String(plain || '');
  if (!text) return '';
  if (!queryLower) {
    const sliced = text.length > maxLen ? text.slice(0, maxLen).trimEnd() + '…' : text;
    return _escHtml(sliced);
  }
  const lower = text.toLowerCase();
  const hitIdx = lower.indexOf(queryLower);
  if (hitIdx < 0) {
    const sliced = text.length > maxLen ? text.slice(0, maxLen).trimEnd() + '…' : text;
    return _escHtml(sliced);
  }
  return buildContextSnippet(text, hitIdx, queryLower.length, maxLen);
}

// Determine whether two adjacent PDF textItems need a separating space between them
function _shouldInsertSpaceBetweenItems(prev, curr) {
  if (!prev || !curr) return false;
  const pStr = String(prev.str || '');
  const cStr = String(curr.str || '');
  if (!pStr || !cStr) return false;
  if (/\s$/.test(pStr) || /^\s/.test(cStr)) return false;

  const prevY = Number(prev.y);
  const currY = Number(curr.y);
  const lineH = Math.max(Number(prev.h) || 10, Number(curr.h) || 10);

  // Different line -> always insert space separator so wrapped phrases match
  if (Number.isFinite(prevY) && Number.isFinite(currY) && Math.abs(currY - prevY) > lineH * 0.45) {
    return true;
  }

  // Same line -> inspect horizontal gap between prev right edge and curr left edge
  const prevX = Number(prev.x);
  const prevW = Number(prev.w);
  const currX = Number(curr.x);
  if (Number.isFinite(prevX) && Number.isFinite(prevW) && Number.isFinite(currX) && prevW > 0) {
    const gap = currX - (prevX + prevW);
    const avgCharW = prevW / (pStr.length || 1);
    const spaceThreshold = Math.max(1.5, avgCharW * 0.22);
    if (gap > spaceThreshold || gap < -Math.max(prevW, 10)) {
      return true;
    }
    // Tiny/zero horizontal gap on same line -> kerning split inside one word
    return false;
  }

  // Fallback if coordinates are absent
  return true;
}

// Join textItems into normalized text + per-character source provenance arrays
function _buildNormalizedPdfPageMap(textItems) {
  const chars = [];
  const charItemIdx = [];
  const charLocalIdx = [];

  if (!Array.isArray(textItems) || textItems.length === 0) {
    return { normText: '', charItemIdx, charLocalIdx };
  }

  let prevNonEmptyItem = null;
  let lastWasSpace = true;

  for (let i = 0; i < textItems.length; i++) {
    const item = textItems[i];
    if (!item || typeof item.str !== 'string' || item.str.length === 0) continue;

    if (prevNonEmptyItem && !lastWasSpace && _shouldInsertSpaceBetweenItems(prevNonEmptyItem, item)) {
      chars.push(' ');
      charItemIdx.push(-1);
      charLocalIdx.push(-1);
      lastWasSpace = true;
    }

    const s = item.str;
    for (let k = 0; k < s.length; k++) {
      const ch = s[k];
      if (/\s/.test(ch)) {
        if (!lastWasSpace) {
          chars.push(' ');
          charItemIdx.push(-1);
          charLocalIdx.push(-1);
          lastWasSpace = true;
        }
      } else {
        chars.push(ch);
        charItemIdx.push(i);
        charLocalIdx.push(k);
        lastWasSpace = false;
      }
    }
    prevNonEmptyItem = item;
  }

  // Trim trailing synthetic space if present
  while (chars.length > 0 && chars[chars.length - 1] === ' ') {
    chars.pop();
    charItemIdx.pop();
    charLocalIdx.pop();
  }

  return {
    normText: chars.join(''),
    charItemIdx,
    charLocalIdx,
  };
}

export function buildPagePlainTextFromItems(textItems) {
  return _buildNormalizedPdfPageMap(textItems).normText;
}

/**
 * Cross-span PDF phrase matching: joins textItems cleanly across spans & line wraps,
 * finds all case-insensitive matches, builds XSS-safe context snippets, and maps
 * each match back to 1+ exact bounding rects across every spanned textItem.
 */
export function findCrossSpanPdfMatches(textItems, query) {
  const normQ = String(query || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!normQ || !Array.isArray(textItems) || textItems.length === 0) return [];

  const { normText, charItemIdx, charLocalIdx } = _buildNormalizedPdfPageMap(textItems);
  if (!normText) return [];

  const normLower = normText.toLowerCase();
  const qLen = normQ.length;
  const matches = [];
  let pos = 0;

  while (pos < normLower.length) {
    const startChar = normLower.indexOf(normQ, pos);
    if (startChar < 0) break;
    const endChar = startChar + qLen;

    // Collect contiguous local character ranges per spanned textItem
    const spanRanges = new Map(); // itemIdx -> { minLocal, maxLocal }
    const orderedItemIds = [];

    for (let c = startChar; c < endChar; c++) {
      const itemIdx = charItemIdx[c];
      if (itemIdx < 0) continue;
      const localIdx = charLocalIdx[c];
      let entry = spanRanges.get(itemIdx);
      if (!entry) {
        entry = { minLocal: localIdx, maxLocal: localIdx };
        spanRanges.set(itemIdx, entry);
        orderedItemIds.push(itemIdx);
      } else {
        if (localIdx < entry.minLocal) entry.minLocal = localIdx;
        if (localIdx > entry.maxLocal) entry.maxLocal = localIdx;
      }
    }

    const rects = [];
    for (let j = 0; j < orderedItemIds.length; j++) {
      const itemIdx = orderedItemIds[j];
      const item = textItems[itemIdx];
      const { minLocal, maxLocal } = spanRanges.get(itemIdx);
      const strLen = item.str.length || 1;
      const itemW = Number(item.w) || 0;
      const charW = itemW / strLen;
      const matchX = (Number(item.x) || 0) + minLocal * charW;
      const matchW = Math.max(2, (maxLocal - minLocal + 1) * charW);
      const matchY = Number(item.y) || 0;
      const matchH = Number(item.h) || 12;
      rects.push({ matchX, matchY, matchW, matchH });
    }

    const snippet = buildContextSnippet(normText, startChar, qLen, 150);
    matches.push({ startChar, endChar, snippet, rects });
    pos = endChar;
  }

  return matches;
}

// Pure subtree collector over explicit folders/pdfs arrays
function _collectSubtreePure(rootFolderId, folders, pdfs) {
  const folderIds = new Set();
  const childrenByParent = new Map();
  const folderById = new Map();

  for (let i = 0; i < folders.length; i++) {
    const f = folders[i];
    if (!f || !f.id) continue;
    folderById.set(f.id, f);
    if (f.parent_folder_id) {
      let arr = childrenByParent.get(f.parent_folder_id);
      if (!arr) {
        arr = [];
        childrenByParent.set(f.parent_folder_id, arr);
      }
      arr.push(f);
    }
  }

  const stack = [rootFolderId];
  while (stack.length > 0) {
    const fid = stack.pop();
    if (!fid || folderIds.has(fid)) continue;
    if (!folderById.has(fid)) continue;
    folderIds.add(fid);
    const kids = childrenByParent.get(fid);
    if (kids) {
      for (let i = 0; i < kids.length; i++) stack.push(kids[i].id);
    }
  }

  const pdfIds = [];
  const seenPdf = new Set();
  for (let i = 0; i < pdfs.length; i++) {
    const p = pdfs[i];
    if (!p || !folderIds.has(p.folder_id)) continue;
    const tid = p.linked_pdf_id || p.id;
    if (tid && !seenPdf.has(tid)) {
      seenPdf.add(tid);
      pdfIds.push(tid);
    }
  }

  return { folderIds: Array.from(folderIds), pdfIds };
}

function _resolveFolderChainPure(folderId, folders, subjects) {
  const folderById = new Map();
  for (let i = 0; i < folders.length; i++) {
    const f = folders[i];
    if (f && f.id) folderById.set(f.id, f);
  }
  const leaf = folderById.get(folderId);
  if (!leaf) return { subject: null, chain: [] };

  const chain = [leaf];
  const seen = new Set([leaf.id]);
  let curr = leaf;
  while (curr.parent_folder_id) {
    if (seen.has(curr.parent_folder_id)) break;
    seen.add(curr.parent_folder_id);
    const parent = folderById.get(curr.parent_folder_id);
    if (!parent) break;
    chain.unshift(parent);
    curr = parent;
  }

  const subjId = leaf.subject_id || chain[0]?.subject_id || null;
  const subject = subjId ? (subjects.find((s) => s && s.id === subjId) || null) : null;
  return { subject, chain };
}

function _getSubjectIdForFolderPure(folderId, folderById) {
  const seen = new Set();
  let currId = folderId;
  while (currId) {
    if (seen.has(currId)) return null;
    seen.add(currId);
    const f = folderById.get(currId);
    if (!f) return null;
    if (f.subject_id) return f.subject_id;
    currId = f.parent_folder_id || null;
  }
  return null;
}

/**
 * Build the hierarchical scope ladder from narrowest (This Doc) to broadest (All Subjects):
 * This Doc -> Subfolder -> Parent Folder(s) -> Subject -> All Subjects.
 */
export function buildScopeHierarchy({
  curPDF = S.curPDF,
  activeFolderId = S.activeFolderId,
  activeGroupSubjectId = null,
  folders = S.folders || [],
  subjects = S.subjects || [],
  pdfs = S.pdfs || [],
  archivedSubjects = S.archivedSubjects,
  isFolderDocVisible = null,
  includeArchivedOption = false,
} = {}) {
  const scopes = [];
  const safeFolders = Array.isArray(folders) ? folders : [];
  const safeSubjects = Array.isArray(subjects) ? subjects : [];
  const safePdfs = Array.isArray(pdfs) ? pdfs : [];
  const archivedSet = archivedSubjects instanceof Set
    ? archivedSubjects
    : new Set(Array.isArray(archivedSubjects) ? archivedSubjects : []);

  const folderById = new Map();
  for (let i = 0; i < safeFolders.length; i++) {
    const f = safeFolders[i];
    if (f && f.id) folderById.set(f.id, f);
  }

  const folderDocActive = isFolderDocVisible !== null
    ? Boolean(isFolderDocVisible)
    : (!curPDF && Boolean(activeFolderId) && _isFolderDocViewerVisible());

  const contextFolderId = curPDF?.folder_id || activeFolderId || null;
  const { subject: chainSubject, chain } = contextFolderId
    ? _resolveFolderChainPure(contextFolderId, safeFolders, safeSubjects)
    : { subject: null, chain: [] };

  const activeSubject = chainSubject
    || (activeGroupSubjectId ? safeSubjects.find((s) => s && s.id === activeGroupSubjectId) || null : null);

  // 1. This Doc (active PDF, active Folder Note, or active Group Notes subject)
  if (curPDF) {
    const tid = curPDF.linked_pdf_id || curPDF.id;
    scopes.push({
      id: 'this_doc',
      label: 'This Doc',
      detail: curPDF.name || 'Current PDF',
      kind: 'this_doc',
      docKind: 'pdf',
      pdfIds: tid ? [tid] : [],
      folderIds: curPDF.folder_id ? [curPDF.folder_id] : [],
      subjectId: activeSubject?.id || null,
    });
  } else if (folderDocActive && activeFolderId) {
    const fold = folderById.get(activeFolderId);
    scopes.push({
      id: 'this_doc',
      label: 'This Doc',
      detail: fold?.name ? `${fold.name} (Folder Notes)` : 'Folder Notes',
      kind: 'this_doc',
      docKind: 'folder_note',
      pdfIds: [],
      folderIds: [activeFolderId],
      subjectId: activeSubject?.id || null,
    });
  } else if (activeGroupSubjectId) {
    scopes.push({
      id: 'this_doc',
      label: 'This Doc',
      detail: 'Group Docs',
      kind: 'this_doc',
      docKind: 'group_doc',
      pdfIds: [],
      folderIds: [],
      subjectId: activeGroupSubjectId,
    });
  }

  // 2. Folder hierarchy walking UP from active folder (Subfolder -> Parent Folder -> Root Folder)
  if (chain.length > 0) {
    for (let idx = chain.length - 1; idx >= 0; idx--) {
      const f = chain[idx];
      const { folderIds, pdfIds } = _collectSubtreePure(f.id, safeFolders, safePdfs);
      const isInnermostSubfolder = idx === chain.length - 1 && Boolean(f.parent_folder_id);
      const kind = isInnermostSubfolder ? 'subfolder' : 'folder';
      const prefix = isInnermostSubfolder ? 'Subfolder' : 'Folder';
      scopes.push({
        id: `folder:${f.id}`,
        label: `${prefix}: ${f.name || 'Folder'}`,
        kind,
        folderId: f.id,
        folderIds,
        pdfIds,
        subjectId: activeSubject?.id || null,
      });
    }
  }

  // 3. Current Subject
  if (activeSubject) {
    const subjFolderIds = [];
    const subjFolderSet = new Set();
    for (let i = 0; i < safeFolders.length; i++) {
      const f = safeFolders[i];
      if (!f || !f.id) continue;
      if (_getSubjectIdForFolderPure(f.id, folderById) === activeSubject.id) {
        subjFolderIds.push(f.id);
        subjFolderSet.add(f.id);
      }
    }
    const subjPdfIds = [];
    const seenSubjPdfs = new Set();
    for (let i = 0; i < safePdfs.length; i++) {
      const p = safePdfs[i];
      if (!p || !subjFolderSet.has(p.folder_id)) continue;
      const tid = p.linked_pdf_id || p.id;
      if (tid && !seenSubjPdfs.has(tid)) {
        seenSubjPdfs.add(tid);
        subjPdfIds.push(tid);
      }
    }
    scopes.push({
      id: `subject:${activeSubject.id}`,
      label: `Subject: ${activeSubject.name || 'Subject'}`,
      kind: 'subject',
      subjectId: activeSubject.id,
      folderIds: subjFolderIds,
      pdfIds: subjPdfIds,
    });
  }

  // 4. All Subjects (always present, excludes archived subjects)
  const allFolderIds = [];
  const allFolderSet = new Set();
  for (let i = 0; i < safeFolders.length; i++) {
    const f = safeFolders[i];
    if (!f || !f.id) continue;
    const sId = _getSubjectIdForFolderPure(f.id, folderById);
    if (sId && archivedSet.has(sId)) continue;
    allFolderIds.push(f.id);
    allFolderSet.add(f.id);
  }
  const allPdfIds = [];
  const seenAllPdfs = new Set();
  for (let i = 0; i < safePdfs.length; i++) {
    const p = safePdfs[i];
    if (!p) continue;
    if (p.folder_id && !allFolderSet.has(p.folder_id)) {
      const sId = _getSubjectIdForFolderPure(p.folder_id, folderById);
      if (sId && archivedSet.has(sId)) continue;
    }
    const tid = p.linked_pdf_id || p.id;
    if (tid && !seenAllPdfs.has(tid)) {
      seenAllPdfs.add(tid);
      allPdfIds.push(tid);
    }
  }
  scopes.push({
    id: 'all_subjects',
    label: 'All Subjects',
    kind: 'all_subjects',
    subjectId: null,
    folderIds: allFolderIds,
    pdfIds: allPdfIds,
  });

  // 5. Opt-in All Semesters (incl. Archived) — includes both active and archived subjects
  if (includeArchivedOption) {
    const allWithArchFolderIds = [];
    for (let i = 0; i < safeFolders.length; i++) {
      const f = safeFolders[i];
      if (!f || !f.id) continue;
      allWithArchFolderIds.push(f.id);
    }
    const allWithArchPdfIds = [];
    const seenAllWithArchPdfs = new Set();
    for (let i = 0; i < safePdfs.length; i++) {
      const p = safePdfs[i];
      if (!p) continue;
      const tid = p.linked_pdf_id || p.id;
      if (tid && !seenAllWithArchPdfs.has(tid)) {
        seenAllWithArchPdfs.add(tid);
        allWithArchPdfIds.push(tid);
      }
    }
    scopes.push({
      id: 'all_with_archived',
      label: 'All Semesters (incl. Archived)',
      kind: 'all_with_archived',
      subjectId: null,
      folderIds: allWithArchFolderIds,
      pdfIds: allWithArchPdfIds,
    });
  }

  return scopes;
}

// ── Group Docs Search Provider Registration ──
export function setGroupDocsSearchProvider(provider) {
  _groupDocsProvider = provider || null;
  _groupDocTextCache.clear();
}

async function _resolveGroupDocsProvider() {
  if (_groupDocsProvider) return _groupDocsProvider;
  if (_groupDocsFallbackLoaded) return null;
  _groupDocsFallbackLoaded = true;
  try {
    const mod = await import('./group-notes.js');
    if (mod && typeof mod.getLinkedGroupDocsForSubject === 'function') {
      _groupDocsProvider = {
        getLinkedGroupDocsForSubject: mod.getLinkedGroupDocsForSubject,
        getGroupDocPlainText: mod.getGroupDocPlainText,
        openGroupDocAndHighlight: mod.openGroupDocAndHighlight,
      };
      return _groupDocsProvider;
    }
  } catch {
    // group-notes.js not present or not loaded in unit-test environment
  }
  return null;
}

// ── Path Label Helper (Subject / Folder / Subfolder) ──
function _buildPathLabel(folderId, subjectId, folders = S.folders || [], subjects = S.subjects || []) {
  const parts = [];
  if (folderId) {
    const { subject, chain } = _resolveFolderChainPure(folderId, folders, subjects);
    if (subject?.name) parts.push(subject.name);
    for (let i = 0; i < chain.length; i++) {
      if (chain[i]?.name) parts.push(chain[i].name);
    }
  } else if (subjectId) {
    const subj = subjects.find((s) => s && s.id === subjectId);
    if (subj?.name) parts.push(subj.name);
  }
  return parts.join(' › ');
}

// ── Versioned Lightweight Plaintext Index (Current PDF Annotations) ──
let _annIndexVersion = 0;
let _currentIndexPdfId = '';
const _currentPdfIndexMap = new Map(); // ann.id -> IndexedAnnRecord

// ── Lazy Async Chunked Cross-PDF Annotation Index ──
let _crossPdfIndex = null;
let _crossPdfBuildGen = 0;
let _crossPdfBuildingPromise = null;
let _crossPdfBuiltVersion = -1;

// ── Paginated Results State ──
let _renderedMatches = [];
let _renderedOffset = 0;
let _activeRenderQueryId = 0;
let _activeRenderQueryLower = '';
let _activeRenderQueryRaw = '';
let _annSearchRefreshTimer = null;

export function invalidateAnnSearchIndex() {
  _annIndexVersion++;
  _currentPdfIndexMap.clear();
  _currentIndexPdfId = '';
  if (_activeScopeId === 'this_doc' && docScope !== 'all') {
    _evictCrossPdfIndex();
  } else {
    _crossPdfIndex = null;
    _crossPdfBuildingPromise = null;
    _crossPdfBuildGen++;
  }
}

function _evictCrossPdfIndex() {
  _crossPdfBuildGen++;
  _crossPdfIndex = null;
  _crossPdfBuildingPromise = null;
  _crossPdfBuiltVersion = -1;
}

function _computeAnnFingerprint(ann, tags) {
  const hiLen = (ann.highlighted_text || '').length;
  const notes = Array.isArray(ann.notes) ? ann.notes : [];
  let noteSig = String(notes.length);
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    noteSig += `:${n?.id || i}:${(n?.note_html || '').length}`;
  }
  const tagSig = tags.length ? tags.join('\u0001') : '';
  return `${ann.page || 0}|${ann.hex_color || ''}|${hiLen}|${tagSig}|${noteSig}`;
}

function _buildIndexedAnnRecord(ann, pdfId, pdfName, pdfObj, tags) {
  const tagKeys = new Set();
  const cleanTags = [];
  for (let i = 0; i < tags.length; i++) {
    const t = String(tags[i] || '').trim();
    if (!t) continue;
    const k = t.toLowerCase();
    if (!tagKeys.has(k)) {
      tagKeys.add(k);
      cleanTags.push(t);
    }
  }

  const textPlain = String(ann.highlighted_text || '').replace(/\s+/g, ' ').trim();
  const textLower = textPlain.toLowerCase();
  const rawNotes = Array.isArray(ann.notes) ? ann.notes : [];
  const notes = [];
  for (let i = 0; i < rawNotes.length; i++) {
    const n = rawNotes[i];
    if (!n || !n.note_html) continue;
    const plain = _htmlToPlainText(n.note_html);
    if (!plain) continue;
    notes.push({
      id: n.id || String(i),
      type: _getNoteTypeFast(n.note_html),
      plain,
      lower: plain.toLowerCase(),
    });
  }

  return {
    ann,
    annId: ann.id,
    pdfId,
    pdfName,
    pdfObj,
    page: ann.page || 1,
    hex: normalizeHexColor(ann.hex_color) || '',
    tags: cleanTags,
    tagKeys,
    textPlain,
    textLower,
    notes,
    fp: _computeAnnFingerprint(ann, cleanTags),
  };
}

function _getOrBuildCurrentAnnRecord(ann, pdfId, pdfName) {
  const tags = getAnnTags(ann);
  const fp = _computeAnnFingerprint(ann, tags);
  const existing = _currentPdfIndexMap.get(ann.id);
  if (existing && existing.fp === fp && existing.ann === ann) {
    return existing;
  }
  const rec = _buildIndexedAnnRecord(ann, pdfId, pdfName, S.curPDF, tags);
  _currentPdfIndexMap.set(ann.id, rec);
  return rec;
}

function _ensureCurrentPdfIndex(candidateAnns = null) {
  const trueId = _getCurTrueId();
  const pdfName = S.curPDF?.name || 'Document';
  if (trueId !== _currentIndexPdfId) {
    _currentPdfIndexMap.clear();
    _currentIndexPdfId = trueId;
  }

  const source = Array.isArray(candidateAnns)
    ? candidateAnns
    : (Array.isArray(S.annotations) ? S.annotations : []);

  const records = new Array(source.length);
  let outLen = 0;
  for (let i = 0; i < source.length; i++) {
    const ann = source[i];
    if (!ann || !ann.id) continue;
    records[outLen++] = _getOrBuildCurrentAnnRecord(ann, trueId, pdfName);
  }
  records.length = outLen;

  if (!candidateAnns && _currentPdfIndexMap.size > outLen + 32) {
    const liveIds = new Set();
    for (let i = 0; i < outLen; i++) liveIds.add(records[i].annId);
    for (const k of _currentPdfIndexMap.keys()) {
      if (!liveIds.has(k)) _currentPdfIndexMap.delete(k);
    }
  }

  return records;
}

function _setIndexStatus(msg) {
  const el = document.getElementById('search-index-status');
  if (el) el.textContent = msg || '';
}

function _syncSearchMode(nextMode) {
  searchMode = nextMode === 'ann' ? 'ann' : 'pdf';
  S.searchMode = searchMode;
}

// ═══════════════════════════════════════════════
// EXPANDABLE MULTI-SCOPE UI INJECTION (Zero index.html edits)
// ═══════════════════════════════════════════════

function _getActiveScopeObj() {
  if (!_currentScopes.length) {
    _currentScopes = buildScopeHierarchy({
      activeGroupSubjectId: _capturedGroupSubjectId || _getActiveGroupNotesSubjectId(),
    });
  }
  return _currentScopes.find((s) => s.id === _activeScopeId) || _currentScopes[0];
}

function _refreshScopeSelector() {
  _currentScopes = buildScopeHierarchy({
    curPDF: S.curPDF,
    activeFolderId: S.activeFolderId,
    activeGroupSubjectId: _capturedGroupSubjectId || _getActiveGroupNotesSubjectId(),
    folders: S.folders || [],
    subjects: S.subjects || [],
    pdfs: S.pdfs || [],
    archivedSubjects: S.archivedSubjects,
    isFolderDocVisible: !S.curPDF && _isFolderDocViewerVisible(),
    includeArchivedOption: Boolean(
      S.archivedSubjects instanceof Set
        ? S.archivedSubjects.size > 0
        : (Array.isArray(S.archivedSubjects) && S.archivedSubjects.length > 0)
    ),
  });

  if (!_currentScopes.some((s) => s.id === _activeScopeId)) {
    _activeScopeId = _currentScopes[0]?.id || 'all_subjects';
  }

  const select = document.getElementById('search-scope-select');
  if (!select) return;

  const frag = document.createDocumentFragment();
  for (let i = 0; i < _currentScopes.length; i++) {
    const sc = _currentScopes[i];
    const opt = document.createElement('option');
    opt.value = sc.id;
    opt.textContent = sc.detail && sc.kind === 'this_doc'
      ? `${sc.label} (${sc.detail})`
      : sc.label;
    if (sc.id === _activeScopeId) opt.selected = true;
    frag.appendChild(opt);
  }
  select.innerHTML = '';
  select.appendChild(frag);
  select.value = _activeScopeId;
}

function _syncExpandUI(matchCount = null) {
  const panel = document.getElementById('search-panel');
  const drawer = document.getElementById('search-ann-results');
  const btn = document.getElementById('search-expand-btn');

  if (panel) panel.classList.toggle('expanded', _isExpanded);
  if (drawer) {
    drawer.style.display = _isExpanded ? 'block' : 'none';
  }
  if (btn) {
    btn.setAttribute('aria-expanded', _isExpanded ? 'true' : 'false');
    btn.classList.toggle('active', _isExpanded);
    const countSuffix = (typeof matchCount === 'number' && matchCount > 0) ? ` (${matchCount})` : '';
    btn.textContent = _isExpanded ? `Compact ▴` : `Results${countSuffix} ▾`;
  }
}

function _syncSourceChipsUI() {
  document.querySelectorAll('#search-source-chips .search-source-chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.source === _activeSourceFilter);
  });
  // Sync legacy top tabs so visual state matches cleanly
  const isAnnOnly = _activeSourceFilter === 'annotations';
  _syncSearchMode(isAnnOnly ? 'ann' : 'pdf');
  document.querySelectorAll('.stab').forEach((b) => {
    b.classList.toggle('active', isAnnOnly ? b.dataset.stab === 'ann' : b.dataset.stab === 'pdf');
  });
  // Sync legacy docScope toggle
  docScope = _activeScopeId === 'this_doc' ? 'current' : 'all';
  _updateScopeButtonsUI();
  renderSearchColorFilter();
  _syncTagBarVisibility();
}

function _updatePdfIndexBar({ indexedCount = 0, totalPdfs = 0, unindexed = [], activeMsg = '' } = {}) {
  const bar = document.getElementById('search-pdf-index-bar');
  const txt = document.getElementById('search-pdf-index-text');
  const btn = document.getElementById('search-index-remaining-btn');
  const cancelBtn = document.getElementById('search-index-cancel-btn');
  if (!bar || !txt || !btn || !cancelBtn) return;

  if (_pdfIndexingActive && activeMsg) {
    bar.hidden = false;
    txt.textContent = activeMsg;
    btn.hidden = true;
    cancelBtn.hidden = false;
    return;
  }

  _unindexedPdfsInScope = unindexed;
  if (totalPdfs > 1 && unindexed.length > 0) {
    bar.hidden = false;
    txt.textContent = `${indexedCount}/${totalPdfs} PDFs text-indexed`;
    btn.textContent = `Index remaining ${unindexed.length} PDF${unindexed.length === 1 ? '' : 's'}`;
    btn.hidden = false;
    cancelBtn.hidden = true;
  } else {
    bar.hidden = true;
    txt.textContent = '';
    btn.hidden = true;
    cancelBtn.hidden = true;
  }
}

function _ensureMultiScopeDOM() {
  const panel = document.getElementById('search-panel');
  const top = document.getElementById('search-top');
  const closeBtn = document.getElementById('search-close-btn');
  const annResults = document.getElementById('search-ann-results');
  if (!panel || !top || !annResults) return;

  annResults.dataset.drawer = 'search-results-drawer';

  // 1. Expand / Collapse button inside #search-top
  if (!document.getElementById('search-expand-btn')) {
    const expBtn = document.createElement('button');
    expBtn.type = 'button';
    expBtn.id = 'search-expand-btn';
    expBtn.className = 'search-expand-btn';
    expBtn.title = 'Expand or collapse phrase preview results';
    expBtn.setAttribute('aria-expanded', 'false');
    expBtn.textContent = 'Results ▾';
    expBtn.addEventListener('click', () => {
      _isExpanded = !_isExpanded;
      _syncExpandUI(_renderedMatches.length);
      if (_isExpanded && _renderedMatches.length === 0 && (document.getElementById('search-input')?.value.trim() || selectedColorFilter || selectedTagFilterKey)) {
        runSearch();
      }
    });
    if (closeBtn && closeBtn.parentNode === top) {
      top.insertBefore(expBtn, closeBtn);
    } else {
      top.appendChild(expBtn);
    }
  }

  // 2. Scope & Source Filter bar right below #search-top
  if (!document.getElementById('search-scope-bar')) {
    const bar = document.createElement('div');
    bar.id = 'search-scope-bar';
    bar.className = 'search-scope-bar';

    const chipsHtml = SOURCE_CHIPS.map(
      (c) => `<button type="button" class="search-source-chip${c.id === _activeSourceFilter ? ' active' : ''}" data-source="${c.id}">${_escHtml(c.label)}</button>`
    ).join('');

    bar.innerHTML = `
      <div class="search-scope-row">
        <label class="search-scope-label" for="search-scope-select">Scope</label>
        <select id="search-scope-select" class="search-scope-select" aria-label="Search scope"></select>
        <div id="search-pdf-index-bar" class="search-pdf-index-bar" hidden>
          <span id="search-pdf-index-text" class="search-pdf-index-text"></span>
          <button type="button" id="search-index-remaining-btn" class="search-index-btn"></button>
          <button type="button" id="search-index-cancel-btn" class="search-index-cancel" hidden>Cancel</button>
        </div>
      </div>
      <div class="search-source-row" id="search-source-chips" role="tablist" aria-label="Search sources">
        ${chipsHtml}
      </div>
    `;

    top.after(bar);

    const scopeSelect = bar.querySelector('#search-scope-select');
    scopeSelect?.addEventListener('change', () => {
      _activeScopeId = scopeSelect.value || 'this_doc';
      docScope = _activeScopeId === 'this_doc' ? 'current' : 'all';
      _updateScopeButtonsUI();
      if (_activeScopeId !== 'this_doc') {
        _isExpanded = true;
      }
      _syncExpandUI(_renderedMatches.length);
      runSearch();
    });

    bar.querySelectorAll('#search-source-chips .search-source-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const nextSrc = chip.dataset.source || 'all';
        _activeSourceFilter = nextSrc;
        if (nextSrc !== 'pdf_text') {
          _isExpanded = true;
        }
        _syncSourceChipsUI();
        _syncExpandUI(_renderedMatches.length);
        runSearch();
      });
    });

    bar.querySelector('#search-index-remaining-btn')?.addEventListener('click', () => {
      _indexRemainingScopePdfs();
    });
    bar.querySelector('#search-index-cancel-btn')?.addEventListener('click', () => {
      _pdfIndexingCancel = true;
    });
  }
}

// ── Color Filter & Tag Filter Bar Injection ──
let _lastColorFilterSig = '';

function _computeColorFilterSig() {
  const cats = S.colorCats || [];
  let catKey = '';
  for (let i = 0; i < cats.length; i++) {
    const c = cats[i];
    if (c) catKey += `${c.hex_color || ''}:${c.name || ''}|`;
  }
  return `${_activeSourceFilter}|${selectedColorFilter}|${S.annotations?.length || 0}|${catKey}`;
}

function _ensureColorFilterEl() {
  const panel = document.getElementById('search-panel');
  const annResults = document.getElementById('search-ann-results');
  if (!panel || !annResults) return null;

  let bar = document.getElementById('search-color-filter');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'search-color-filter';
    bar.style.cssText = 'display:none;flex-wrap:wrap;gap:6px;align-items:center;padding:6px 12px;border-bottom:1px solid var(--border,rgba(255,255,255,0.08));font-size:11px;';
    panel.insertBefore(bar, annResults);
  }
  return bar;
}

function _ensureTagBarDOM() {
  const panel = document.getElementById('search-panel');
  const annResults = document.getElementById('search-ann-results');
  if (!panel || !annResults) return null;

  const colorBar = _ensureColorFilterEl();
  let tagBar = document.getElementById('search-tag-bar');
  if (!tagBar) {
    tagBar = document.createElement('div');
    tagBar.id = 'search-tag-bar';
    tagBar.className = 'search-tag-bar';
    tagBar.style.display = 'none';
    tagBar.innerHTML = `
      <div class="search-filter-row">
        <select id="search-tag-select" class="search-tag-select" aria-label="Filter by tag">
          <option value="">All Tags</option>
        </select>
        <button type="button" id="search-tag-clear" class="search-tag-clear" title="Clear tag filter" hidden>✕</button>
        <div class="search-scope-group" id="search-doc-scope">
          <button type="button" class="search-scope-btn active" data-doc-scope="current">Current PDF</button>
          <button type="button" class="search-scope-btn" data-doc-scope="all">All PDFs</button>
        </div>
      </div>
      <div class="search-filter-row">
        <div class="search-scope-group" id="search-ann-scope">
          <button type="button" class="search-scope-btn active" data-ann-scope="all">All</button>
          <button type="button" class="search-scope-btn" data-ann-scope="highlights">Highlights</button>
          <button type="button" class="search-scope-btn" data-ann-scope="notes">Notes</button>
        </div>
        <span id="search-index-status" class="search-index-status"></span>
      </div>
    `;
    if (colorBar && colorBar.nextSibling) {
      panel.insertBefore(tagBar, colorBar.nextSibling);
    } else {
      panel.insertBefore(tagBar, annResults);
    }

    const select = tagBar.querySelector('#search-tag-select');
    const clearBtn = tagBar.querySelector('#search-tag-clear');
    select?.addEventListener('change', () => {
      selectedTagFilter = select.value || '';
      selectedTagFilterKey = _normTagKey(selectedTagFilter);
      if (clearBtn) clearBtn.hidden = !selectedTagFilterKey;
      runSearch();
    });

    clearBtn?.addEventListener('click', () => {
      selectedTagFilter = '';
      selectedTagFilterKey = '';
      if (select) select.value = '';
      clearBtn.hidden = true;
      runSearch();
    });

    tagBar.querySelectorAll('#search-doc-scope .search-scope-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextScope = btn.dataset.docScope === 'all' ? 'all' : 'current';
        docScope = nextScope;
        _activeScopeId = nextScope === 'all' ? 'all_subjects' : (_currentScopes[0]?.id || 'this_doc');
        _refreshScopeSelector();
        _updateScopeButtonsUI();
        if (docScope === 'current') {
          _evictCrossPdfIndex();
          _setIndexStatus('');
          refreshSearchTagOptions();
        } else {
          _isExpanded = true;
          _syncExpandUI(_renderedMatches.length);
        }
        runSearch();
      });
    });

    tagBar.querySelectorAll('#search-ann-scope .search-scope-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextScope = btn.dataset.annScope || 'all';
        if (nextScope === annScope) return;
        annScope = nextScope;
        _updateScopeButtonsUI();
        runSearch();
      });
    });
  }
  return tagBar;
}

function _updateScopeButtonsUI() {
  document.querySelectorAll('#search-doc-scope .search-scope-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.docScope === docScope);
  });
  document.querySelectorAll('#search-ann-scope .search-scope-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.annScope === annScope);
  });
}

function _syncTagBarVisibility() {
  const tagBar = _ensureTagBarDOM();
  if (!tagBar) return;
  const isAnn = _activeSourceFilter === 'annotations';
  tagBar.style.display = isAnn ? 'flex' : 'none';
  if (isAnn) {
    _updateScopeButtonsUI();
    refreshSearchTagOptions();
  }
}

function refreshSearchTagOptions() {
  const select = document.getElementById('search-tag-select');
  const clearBtn = document.getElementById('search-tag-clear');
  if (!select) return;

  let tags = [];
  if (_activeScopeId !== 'this_doc' && _crossPdfIndex && _crossPdfIndex.tags) {
    tags = Array.from(_crossPdfIndex.tags.values())
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  } else {
    tags = getAllTagsWithCounts();
  }

  let matchedCanonical = '';
  if (selectedTagFilterKey) {
    const found = tags.find((t) => t.key === selectedTagFilterKey);
    if (found) {
      matchedCanonical = found.name;
      selectedTagFilter = found.name;
    } else if (selectedTagFilter) {
      matchedCanonical = selectedTagFilter;
    }
  }

  const frag = document.createDocumentFragment();
  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = _activeScopeId !== 'this_doc' ? 'All Tags (Scope)' : 'All Tags';
  frag.appendChild(allOpt);

  let foundInOptions = false;
  for (let i = 0; i < tags.length; i++) {
    const t = tags[i];
    const opt = document.createElement('option');
    opt.value = t.name;
    opt.textContent = `${t.name} (${t.count})`;
    if (matchedCanonical && t.key === selectedTagFilterKey) {
      opt.selected = true;
      foundInOptions = true;
    }
    frag.appendChild(opt);
  }

  if (selectedTagFilterKey && !foundInOptions && selectedTagFilter) {
    const extra = document.createElement('option');
    extra.value = selectedTagFilter;
    extra.textContent = `${selectedTagFilter} (0)`;
    extra.selected = true;
    frag.appendChild(extra);
  }

  select.innerHTML = '';
  select.appendChild(frag);
  select.value = selectedTagFilterKey ? (matchedCanonical || selectedTagFilter) : '';
  if (clearBtn) clearBtn.hidden = !selectedTagFilterKey;
}

function renderSearchColorFilter(force = false) {
  const bar = _ensureColorFilterEl();
  if (!bar) return;

  const isAnn = _activeSourceFilter === 'annotations';
  bar.style.display = isAnn ? 'flex' : 'none';
  if (!isAnn) {
    _lastColorFilterSig = '';
    return;
  }

  const sig = _computeColorFilterSig();
  if (!force && sig === _lastColorFilterSig && bar.childElementCount > 0) {
    return;
  }
  _lastColorFilterSig = sig;
  bar.innerHTML = '';

  const seen = new Set();
  const options = [];
  for (const cat of S.colorCats || []) {
    const norm = normalizeHexColor(cat.hex_color);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    options.push(getColorCategoryForHex(norm));
  }
  for (const ann of S.annotations || []) {
    const norm = normalizeHexColor(ann.hex_color);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    options.push(getColorCategoryForHex(norm));
  }

  if (selectedColorFilter && !seen.has(selectedColorFilter) && _activeScopeId === 'this_doc') {
    selectedColorFilter = '';
    _lastColorFilterSig = _computeColorFilterSig();
  }

  const makeChip = (hex, label) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sar-filter-chip' + (selectedColorFilter === hex ? ' active' : '');
    if (hex) btn.dataset.color = hex;
    btn.style.cssText = [
      'display:inline-flex',
      'align-items:center',
      'gap:5px',
      'padding:3px 8px',
      'border-radius:999px',
      `border:1px solid ${selectedColorFilter === hex ? 'var(--accent, var(--gold, #c9a84c))' : 'var(--border, rgba(255,255,255,0.16))'}`,
      `background:${selectedColorFilter === hex ? 'var(--accent-soft, rgba(201,168,76,0.16))' : 'transparent'}`,
      'color:inherit',
      'font-size:11px',
      'cursor:pointer',
    ].join(';');
    if (hex) {
      const dot = document.createElement('span');
      dot.style.cssText = `width:8px;height:8px;border-radius:50%;background:${hex};display:inline-block;flex-shrink:0;`;
      btn.appendChild(dot);
    }
    const txt = document.createElement('span');
    txt.textContent = label;
    btn.appendChild(txt);
    btn.addEventListener('click', () => {
      selectedColorFilter = (selectedColorFilter === hex) ? '' : hex;
      renderSearchColorFilter(true);
      runSearch();
    });
    return btn;
  };

  const frag = document.createDocumentFragment();
  frag.appendChild(makeChip('', 'All colors'));
  for (const opt of options) {
    frag.appendChild(makeChip(opt.hex_color, opt.name));
  }
  bar.appendChild(frag);
}

// ═══════════════════════════════════════════════
// PUBLIC LIFECYCLE: openSearch, openSearchWithTag, closeSearch, initSearch
// ═══════════════════════════════════════════════

export function openSearch(opts = {}) {
  // Guard against DOM MouseEvent passed directly via addEventListener('click', openSearch)
  const o = (opts && typeof opts === 'object' && !('target' in opts) && !('currentTarget' in opts)) ? opts : {};

  // Capture active Group Notes subject BEFORE closeOtherPanels removes .open from #group-notes-panel
  const activeGroupSubj = o.activeGroupSubjectId || _getActiveGroupNotesSubjectId() || _capturedGroupSubjectId || null;
  _capturedGroupSubjectId = activeGroupSubj;

  closeOtherPanels('search-panel');
  const panel = document.getElementById('search-panel');
  panel?.classList.add('open');

  _ensureMultiScopeDOM();
  _ensureTagBarDOM();
  _refreshScopeSelector();

  // Pick sensible default scope/source based on context
  if (o.scopeId && _currentScopes.some((s) => s.id === o.scopeId)) {
    _activeScopeId = o.scopeId;
  } else if (!_currentScopes.some((s) => s.id === _activeScopeId)) {
    _activeScopeId = _currentScopes[0]?.id || 'all_subjects';
  }
  const scopeSelect = document.getElementById('search-scope-select');
  if (scopeSelect) scopeSelect.value = _activeScopeId;

  if (o.sourceFilter && SOURCE_CHIPS.some((c) => c.id === o.sourceFilter)) {
    _activeSourceFilter = o.sourceFilter;
  } else if (_activeScopeId === 'this_doc' && S.curPDF && _activeSourceFilter !== 'annotations') {
    _activeSourceFilter = 'all';
  }

  if (typeof o.expanded === 'boolean') {
    _isExpanded = o.expanded;
  } else if (_activeScopeId !== 'this_doc' || _activeSourceFilter === 'annotations') {
    _isExpanded = true;
  }

  _syncSourceChipsUI();
  _syncExpandUI(_renderedMatches.length);

  const input = document.getElementById('search-input');
  if (input) {
    if (typeof o.query === 'string') {
      input.value = o.query;
    } else if (o.prefillSelection && typeof window !== 'undefined') {
      const sel = window.getSelection?.()?.toString().trim();
      if (sel && sel.length < 120 && !sel.includes('\n')) {
        input.value = sel;
      }
    }
    input.focus();
    input.select?.();
    if (input.value.trim()) {
      runSearch();
    }
  }
}

export function openSearchWithTag(tagName, initialQuery = '') {
  _capturedGroupSubjectId = _getActiveGroupNotesSubjectId() || _capturedGroupSubjectId || null;
  closeOtherPanels('search-panel');
  const panel = document.getElementById('search-panel');
  if (panel) panel.classList.add('open');

  _ensureMultiScopeDOM();
  _ensureTagBarDOM();
  _refreshScopeSelector();

  _activeSourceFilter = 'annotations';
  _activeScopeId = _currentScopes.some((s) => s.id === 'this_doc') ? 'this_doc' : 'all_subjects';
  _isExpanded = true;
  docScope = _activeScopeId === 'this_doc' ? 'current' : 'all';

  const cleanTag = String(tagName || '').trim();
  const tagKey = _normTagKey(cleanTag);
  const allTags = getAllTagsWithCounts();
  const matched = tagKey ? allTags.find((t) => t.key === tagKey) : null;
  selectedTagFilter = matched ? matched.name : cleanTag;
  selectedTagFilterKey = tagKey;
  _evictCrossPdfIndex();
  _setIndexStatus('');

  const scopeSelect = document.getElementById('search-scope-select');
  if (scopeSelect) scopeSelect.value = _activeScopeId;

  _syncSourceChipsUI();
  renderSearchColorFilter(true);
  _syncExpandUI();

  const input = document.getElementById('search-input');
  if (input) {
    input.value = String(initialQuery || '');
    input.focus();
  }
  runSearch();
}

export function closeSearch() {
  document.getElementById('search-panel')?.classList.remove('open');
  clearSearchHighlights();
  _searchQueryId++;
  _activeRenderQueryId++;
  _renderedMatches = [];
  _renderedOffset = 0;
  _pdfIndexingCancel = true;

  _evictCrossPdfIndex();
  docScope = 'current';
  _activeScopeId = 'this_doc';
  _activeSourceFilter = 'all';
  _isExpanded = false;
  _capturedGroupSubjectId = null;
  selectedTagFilter = '';
  selectedTagFilterKey = '';
  _folderNoteStepIdx = 0;
  _folderNoteMatchTotal = 0;
  _updateScopeButtonsUI();
  _updatePdfIndexBar({});
  _setIndexStatus('');
  _syncExpandUI(0);

  const select = document.getElementById('search-tag-select');
  if (select) select.value = '';
  const clearBtn = document.getElementById('search-tag-clear');
  if (clearBtn) clearBtn.hidden = true;

  const countEl = document.getElementById('search-count');
  if (countEl) countEl.textContent = '';
  const inputEl = document.getElementById('search-input');
  if (inputEl) inputEl.value = '';
  const annResults = document.getElementById('search-ann-results');
  if (annResults) annResults.innerHTML = '';
}

export function clearSearchHighlights() {
  if (typeof document !== 'undefined') {
    document.querySelectorAll('.srch-hi').forEach((el) => el.remove());
  }
  S.searchResults = [];
  S.searchIdx = 0;
  const curId = _getCurTrueId();
  if (_currentIndexPdfId && curId !== _currentIndexPdfId) {
    invalidateAnnSearchIndex();
  }
}

export function initSearch() {
  _syncSearchMode(S.searchMode === 'ann' ? 'ann' : 'pdf');

  // Rename Annotations tab label to "Highlights & Notes" without editing index.html
  const annTabBtn = document.querySelector('.stab[data-stab="ann"]');
  if (annTabBtn) {
    const labelSpan = annTabBtn.querySelector('span');
    if (labelSpan) labelSpan.textContent = 'Highlights & Notes';
    else annTabBtn.textContent = 'Highlights & Notes';
  }

  _ensureMultiScopeDOM();
  _ensureColorFilterEl();
  _ensureTagBarDOM();
  _refreshScopeSelector();

  // Top tab toggle (synced with source chips)
  document.querySelectorAll('.stab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.stab === 'ann' ? 'ann' : 'pdf';
      _activeSourceFilter = next === 'ann' ? 'annotations' : 'pdf_text';
      if (next === 'ann') {
        _isExpanded = true;
      }
      _syncSourceChipsUI();
      _syncExpandUI(_renderedMatches.length);
      runSearch();
    });
  });

  // Delegated click + scroll pagination on #search-ann-results
  const annResults = document.getElementById('search-ann-results');
  if (annResults && annResults.dataset.searchWired !== '1') {
    annResults.dataset.searchWired = '1';
    annResults.addEventListener('scroll', () => {
      if (_renderedOffset >= _renderedMatches.length) return;
      if (annResults.scrollTop + annResults.clientHeight >= annResults.scrollHeight - 140) {
        _appendNextResultsPage(annResults, _activeRenderQueryId);
      }
    }, { passive: true });

    annResults.addEventListener('click', async (e) => {
      const moreBtn = e.target.closest('.sar-load-more');
      if (moreBtn) {
        _appendNextResultsPage(annResults, _activeRenderQueryId);
        return;
      }

      const tagPill = e.target.closest('.sar-tag-pill[data-filter-tag]');
      if (tagPill) {
        e.stopPropagation();
        const tag = tagPill.dataset.filterTag || '';
        const key = _normTagKey(tag);
        if (selectedTagFilterKey === key) {
          selectedTagFilter = '';
          selectedTagFilterKey = '';
        } else {
          selectedTagFilter = tag;
          selectedTagFilterKey = key;
        }
        _activeSourceFilter = 'annotations';
        _syncSourceChipsUI();
        refreshSearchTagOptions();
        runSearch();
        return;
      }

      const card = e.target.closest('.sar-item[data-match-idx]');
      if (!card) return;
      const idx = parseInt(card.dataset.matchIdx, 10);
      const match = Number.isInteger(idx) ? _renderedMatches[idx] : null;
      if (match) {
        await _handleUnifiedMatchClick(match, _activeRenderQueryRaw);
      }
    });
  }

  if (typeof window !== 'undefined') {
    const scheduleLiveAnnRefresh = () => {
      invalidateAnnSearchIndex();
      renderSearchColorFilter(true);
      refreshSearchTagOptions();
      if (document.getElementById('search-panel')?.classList.contains('open')) {
        clearTimeout(_annSearchRefreshTimer);
        _annSearchRefreshTimer = setTimeout(() => {
          if (document.getElementById('search-panel')?.classList.contains('open')) {
            runSearch();
          }
        }, 180);
      }
    };

    window.addEventListener('la:color-cats-changed', () => {
      renderSearchColorFilter(true);
      if (_activeSourceFilter === 'annotations' && document.getElementById('search-panel')?.classList.contains('open')) {
        runSearch();
      }
    });
    window.addEventListener('la:tags-changed', scheduleLiveAnnRefresh);
    window.addEventListener('la:annotations-changed', scheduleLiveAnnRefresh);
    window.addEventListener('la:group-notes-changed', () => {
      _groupDocTextCache.clear();
      if (document.getElementById('search-panel')?.classList.contains('open')) {
        clearTimeout(_annSearchRefreshTimer);
        _annSearchRefreshTimer = setTimeout(() => {
          if (document.getElementById('search-panel')?.classList.contains('open')) {
            runSearch();
          }
        }, 180);
      }
    });
  }

  document.getElementById('btn-search')?.addEventListener('click', () => openSearch());
  document.getElementById('search-close-btn')?.addEventListener('click', closeSearch);

  let debounce = null;
  document.getElementById('search-input')?.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(runSearch, 180);
  });
  document.getElementById('search-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      stepSearchResult(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      closeSearch();
    }
  });
  document.getElementById('snext')?.addEventListener('click', () => stepSearchResult(1));
  document.getElementById('sprev')?.addEventListener('click', () => stepSearchResult(-1));
  // Note: Ctrl+F capture listener is owned exclusively by src/panel-find.js.
}

function stepSearchResult(dir) {
  if (S.searchResults.length > 0) {
    nextSearchResult(dir);
    return;
  }
  const rawQ = document.getElementById('search-input')?.value.trim() || '';
  if (rawQ && _isFolderDocViewerVisible()) {
    const editor = document.getElementById('folder-doc-editor');
    if (editor && _folderNoteMatchTotal > 0) {
      _folderNoteStepIdx = (_folderNoteStepIdx + dir + _folderNoteMatchTotal) % _folderNoteMatchTotal;
      highlightAndScrollInElement(editor, rawQ, _folderNoteStepIdx);
      const countEl = document.getElementById('search-count');
      if (countEl) countEl.textContent = `${_folderNoteStepIdx + 1} / ${_folderNoteMatchTotal}`;
      return;
    }
  }
  if (_renderedMatches.length > 0) {
    if (!_isExpanded) {
      _isExpanded = true;
      _syncExpandUI(_renderedMatches.length);
    }
    _handleUnifiedMatchClick(_renderedMatches[0], rawQ);
  }
}

// ═══════════════════════════════════════════════
// PDF PAGE TEXT EXTRACTION + INDEXEDDB PERSISTENCE
// ═══════════════════════════════════════════════

function _recordActivePdfPageText(pdfId, totalPages, pageNum, textItems) {
  if (!pdfId || !totalPages || pageNum < 1 || pageNum > totalPages) return;
  if (!_activePdfTextAccum || _activePdfTextAccum.pdfId !== pdfId || _activePdfTextAccum.totalPages !== totalPages) {
    _activePdfTextAccum = {
      pdfId,
      totalPages,
      pages: new Array(totalPages).fill(''),
      dirtyCount: 0,
    };
  }
  const plain = buildPagePlainTextFromItems(textItems);
  if (_activePdfTextAccum.pages[pageNum - 1] !== plain) {
    _activePdfTextAccum.pages[pageNum - 1] = plain;
    _activePdfTextAccum.dirtyCount++;
    _scheduleSaveActivePdfTextIndex(pdfId);
  }
}

function _scheduleSaveActivePdfTextIndex(pdfId) {
  clearTimeout(_activePdfTextSaveTimer);
  _activePdfTextSaveTimer = setTimeout(() => {
    _flushActivePdfTextIndex(pdfId);
  }, 1500);
}

async function _flushActivePdfTextIndex(pdfId) {
  clearTimeout(_activePdfTextSaveTimer);
  _activePdfTextSaveTimer = null;
  if (!_activePdfTextAccum || _activePdfTextAccum.pdfId !== pdfId || !_activePdfTextAccum.dirtyCount) return;
  const snap = {
    pdf_id: _activePdfTextAccum.pdfId,
    total_pages: _activePdfTextAccum.totalPages,
    pages: _activePdfTextAccum.pages.slice(),
    updated_at: Date.now(),
  };
  _activePdfTextAccum.dirtyCount = 0;
  try {
    await setCachedPdfTextIndex(snap);
  } catch {}
}

export async function extractPageText(doc, pageNum) {
  const trueId = S.curPDF?.linked_pdf_id || S.curPDF?.id || null;
  if (S.pages[pageNum]?.textItems?.length) {
    if (trueId && S.totalPages) {
      _recordActivePdfPageText(trueId, S.totalPages, pageNum, S.pages[pageNum].textItems);
    }
    return S.pages[pageNum].textItems;
  }

  const scaleKey = String(Math.round((S.scale || 1.5) * 100));

  // 1. Check Disk Page Vault on Desktop App
  if (trueId && typeof window !== 'undefined' && window.__DESKTOP_PDFIUM__?.getPageText) {
    const cached = await window.__DESKTOP_PDFIUM__.getPageText(trueId, pageNum, scaleKey);
    if (cached && Array.isArray(cached.textItems) && cached.textItems.length) {
      if (S.pages[pageNum]) S.pages[pageNum].textItems = cached.textItems;
      if (S.totalPages) _recordActivePdfPageText(trueId, S.totalPages, pageNum, cached.textItems);
      return cached.textItems;
    }
  }

  try {
    const page = await doc.getPage(pageNum);
    const vp = page.getViewport({ scale: S.scale });
    const tc = await page.getTextContent();
    const textItems = [];
    const spansToVault = [];
    for (const item of tc.items) {
      if (!item.str || !item.transform) continue;
      const tx = pdfjsLib.Util.transform(vp.transform, item.transform);
      const fh = Math.sqrt(tx[2] * tx[2] + tx[3] * tx[3]);
      const angle = Math.atan2(tx[1], tx[0]);
      const leftPx = tx[4];
      const topPx = tx[5] - fh * 0.8;
      const fontFam = item.fontName || 'sans-serif';
      spansToVault.push({
        s: item.str,
        l: Math.round(leftPx * 100) / 100,
        t: Math.round(topPx * 100) / 100,
        fs: Math.round(fh * 100) / 100,
        ff: fontFam,
        a: angle ? Math.round(angle * 10000) / 10000 : 0,
      });
      textItems.push({
        str: item.str,
        x: item.transform[4] * S.scale,
        y: vp.height - item.transform[5] * S.scale,
        w: (item.width || 0) * S.scale,
        h: (item.height || fh) * S.scale,
      });
    }

    // 2. Fallback to OCR cache if page is scanned or has more OCR lines than native tokens
    try {
      const { getOcrPageData } = await import('./ocr.js');
      const ocrData = getOcrPageData(trueId, pageNum);
      if (ocrData && Array.isArray(ocrData.lines) && ocrData.lines.length > 0 && textItems.length < ocrData.lines.length) {
        const scale = S.scale || 1.5;
        const ocrItems = ocrData.lines
          .filter((l) => l && l.str && l.str.trim())
          .map((l) => ({
            str: l.str,
            x: (l.x || 0) * scale,
            y: (l.y || 0) * scale,
            w: (l.w || 60) * scale,
            h: (l.h || 14) * scale,
            ocr: true,
          }));
        if (ocrItems.length > 0) {
          if (S.pages[pageNum]) S.pages[pageNum].textItems = ocrItems;
          if (trueId && S.totalPages) _recordActivePdfPageText(trueId, S.totalPages, pageNum, ocrItems);
          return ocrItems;
        }
      }
    } catch {}

    if (S.pages[pageNum]) S.pages[pageNum].textItems = textItems;
    if (trueId && S.totalPages) {
      _recordActivePdfPageText(trueId, S.totalPages, pageNum, textItems);
    }
    if (trueId && textItems.length > 0 && typeof window !== 'undefined' && window.__DESKTOP_PDFIUM__?.savePageText) {
      window.__DESKTOP_PDFIUM__.savePageText(trueId, pageNum, scaleKey, {
        w: vp.width,
        h: vp.height,
        spans: spansToVault,
        textItems,
      });
    }
    return textItems;
  } catch {
    return [];
  }
}

// Background indexer for all pages when PDF opens (polite idle batching + single IDB persistence)
export async function indexAllPagesText(doc) {
  if (!doc || !S.totalPages) return;
  const total = S.totalPages;
  const trueId = _getCurTrueId();
  const BATCH_SIZE = total > 80 ? 2 : 4;
  for (let i = 1; i <= total; i += BATCH_SIZE) {
    if (doc !== S.pdfDoc) return; // switched PDF
    if (isUserScrolling()) {
      await new Promise((resolve) => {
        const unsub = onScrollIdle(() => {
          unsub();
          resolve();
        });
      });
      if (doc !== S.pdfDoc) return;
    }
    const batch = [];
    for (let p = i; p < i + BATCH_SIZE && p <= total; p++) {
      if (!S.pages[p]?.textItems?.length) {
        batch.push(extractPageText(doc, p));
      } else if (trueId) {
        _recordActivePdfPageText(trueId, total, p, S.pages[p].textItems);
      }
    }
    if (batch.length) {
      await Promise.all(batch);
    }
    await new Promise((r) => {
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(() => r(), { timeout: 400 });
      } else {
        setTimeout(r, 80);
      }
    });
  }
  if (doc === S.pdfDoc && trueId) {
    await _flushActivePdfTextIndex(trueId);
  }
}

// ═══════════════════════════════════════════════
// MULTI-RECT PDF HIGHLIGHT DRAWING & JUMPING
// ═══════════════════════════════════════════════

export function drawSearchHL(res, isCurrent, srIdx = -1) {
  const pg = S.pages[res.page];
  if (!pg || !pg.rendered || !pg.srchOv) return;
  const idx = srIdx >= 0 ? srIdx : S.searchResults.indexOf(res);

  const existing = pg.srchOv.querySelectorAll(`.srch-hi[data-sridx="${idx}"]`);
  if (existing && existing.length > 0) {
    existing.forEach((el) => el.classList.toggle('current', isCurrent));
    return;
  }

  const rects = (Array.isArray(res.rects) && res.rects.length > 0)
    ? res.rects
    : [{ matchX: res.matchX, matchY: res.matchY, matchW: res.matchW, matchH: res.matchH }];

  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    if (!r) continue;
    const d = document.createElement('div');
    d.className = 'srch-hi' + (isCurrent ? ' current' : '');
    const h = Number(r.matchH) || 12;
    d.style.cssText = `left:${r.matchX}px;top:${r.matchY - h * 0.1}px;width:${r.matchW}px;height:${h * 1.2}px`;
    d.dataset.sridx = String(idx);
    pg.srchOv.appendChild(d);
  }
}

let _highlightGen = 0;

async function highlightCurrentResult() {
  const myGen = ++_highlightGen;
  document.querySelectorAll('.srch-hi').forEach((el) => el.classList.remove('current'));
  const res = S.searchResults[S.searchIdx];
  if (!res) return;

  const firstRect = (Array.isArray(res.rects) && res.rects[0]) || res;
  const pageH = S.pages?.[res.page]?.viewport?.height || 0;
  const ratio = pageH ? Math.min(0.95, Math.max(0, ((firstRect.matchY || 0) - 150) / pageH)) : 0;

  const { jumpToPage } = await import('./ui.js');
  await jumpToPage(res.page, false, ratio);
  if (myGen !== _highlightGen) return;

  // Re-apply all search highlights on target page (ensures freshly rendered page gets all matches)
  for (let i = 0; i < S.searchResults.length; i++) {
    if (S.searchResults[i].page === res.page) {
      drawSearchHL(S.searchResults[i], i === S.searchIdx, i);
    }
  }
  document.querySelectorAll(`.srch-hi[data-sridx="${S.searchIdx}"]`).forEach((el) => el.classList.add('current'));

  const countEl = document.getElementById('search-count');
  if (countEl && _activeScopeId === 'this_doc' && (_activeSourceFilter === 'pdf_text' || _renderedMatches.length === S.searchResults.length)) {
    countEl.textContent = `${S.searchIdx + 1} / ${S.searchResults.length}`;
  }
}

function nextSearchResult(dir) {
  if (!S.searchResults.length) return;
  S.searchIdx = (S.searchIdx + dir + S.searchResults.length) % S.searchResults.length;
  highlightCurrentResult();
}

// ═══════════════════════════════════════════════
// ON-DEMAND STREAMING PDF TEXT INDEXER (Bounded RAM)
// ═══════════════════════════════════════════════

async function _extractPlainPagesFromBlob(blob) {
  if (!blob || typeof pdfjsLib === 'undefined') return null;
  const buf = blob instanceof ArrayBuffer ? blob : await blob.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buf) });
  let pdfDoc = null;
  try {
    pdfDoc = await loadingTask.promise;
    const total = pdfDoc.numPages || 0;
    const pages = new Array(total);
    for (let p = 1; p <= total; p++) {
      if (_pdfIndexingCancel) return null;
      const page = await pdfDoc.getPage(p);
      const vp = page.getViewport({ scale: 1.0 });
      const tc = await page.getTextContent();
      const items = [];
      for (const item of tc.items) {
        if (!item.str || !item.transform) continue;
        const fh = Math.hypot(item.transform[2], item.transform[3]) || 12;
        items.push({
          str: item.str,
          x: item.transform[4],
          y: vp.height - item.transform[5],
          w: item.width || 0,
          h: item.height || fh,
        });
      }
      pages[p - 1] = buildPagePlainTextFromItems(items);
    }
    return { totalPages: total, pages };
  } finally {
    if (pdfDoc) {
      try {
        await pdfDoc.destroy();
      } catch {}
    }
  }
}

async function _indexRemainingScopePdfs() {
  if (_pdfIndexingActive || !_unindexedPdfsInScope.length) return;
  _pdfIndexingActive = true;
  _pdfIndexingCancel = false;

  const queue = _unindexedPdfsInScope.slice();
  const total = queue.length;
  let done = 0;
  let indexedNow = 0;

  try {
    const { driveFetchPDF } = await import('./drive.js');
    for (let i = 0; i < queue.length; i++) {
      if (_pdfIndexingCancel) break;
      const pdf = queue[i];
      const trueId = pdf.linked_pdf_id || pdf.id;
      done++;
      _updatePdfIndexBar({ activeMsg: `Indexing ${done}/${total}: ${pdf.name || 'PDF'}…` });

      const driveId = pdf.drive_file_id
        || (pdf.linked_pdf_id ? (S.pdfs || []).find((p) => p.id === pdf.linked_pdf_id)?.drive_file_id : null);
      if (!driveId) continue;

      let blob = await getCachedPDF(driveId);
      if (!blob && S.driveToken) {
        try {
          blob = await driveFetchPDF(driveId, null, pdf.name);
        } catch {
          blob = null;
        }
      }
      if (!blob || _pdfIndexingCancel) continue;

      const extracted = await _extractPlainPagesFromBlob(blob);
      if (extracted && !_pdfIndexingCancel) {
        await setCachedPdfTextIndex({
          pdf_id: trueId,
          total_pages: extracted.totalPages,
          pages: extracted.pages,
          updated_at: Date.now(),
        });
        indexedNow++;
      }
      // Yield between PDFs to keep UI responsive
      await new Promise((r) => setTimeout(r, 10));
    }
  } finally {
    _pdfIndexingActive = false;
    _pdfIndexingCancel = false;
    _updatePdfIndexBar({});
    if (indexedNow > 0 && document.getElementById('search-panel')?.classList.contains('open')) {
      runSearch();
    }
  }
}

// ═══════════════════════════════════════════════
// UNIFIED MULTI-SCOPE SEARCH AGGREGATOR
// ═══════════════════════════════════════════════

let _searchQueryId = 0;

async function _loadRawAnnsForPdf(trueId) {
  try {
    const raw = safeStorageGet('local_anns_' + trueId);
    if (raw) {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}
  try {
    const rec = await getOfflineRecord(trueId);
    if (rec && Array.isArray(rec.annotations)) return rec.annotations;
  } catch {}
  if (typeof window !== 'undefined' && window.__DESKTOP_SQLITE__?.loadAnnotations) {
    try {
      const sqlAnns = await window.__DESKTOP_SQLITE__.loadAnnotations(trueId);
      if (Array.isArray(sqlAnns)) return sqlAnns;
    } catch {}
  }
  return [];
}

function _loadRawTagDataForPdf(trueId) {
  try {
    const raw = safeStorageGet('local_pdf_tags_v1_' + trueId);
    if (!raw) return null;
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function _loadNotepadAndDigestForPdf(trueId, curTrueId) {
  // Prefer live DOM if this PDF's notepad is currently open
  if (trueId === curTrueId && typeof document !== 'undefined') {
    const npPanel = document.getElementById('notepad-panel');
    if (npPanel && npPanel.classList?.contains('open')) {
      const liveN = document.getElementById('np-editor')?.innerHTML || '';
      const liveD = document.getElementById('np-digest-editor')?.innerHTML || '';
      if (liveN || liveD) return { notepadHtml: liveN, digestHtml: liveD };
    }
  }
  let notepadHtml = safeStorageGet('local_notepad_' + trueId, '') || '';
  let digestHtml = safeStorageGet('local_digest_' + trueId, '') || '';
  if (!notepadHtml && !digestHtml) {
    try {
      const rec = await getOfflineRecord(trueId);
      if (rec) {
        notepadHtml = rec.notepad || rec.content || '';
        digestHtml = rec.digest || '';
      }
    } catch {}
  }
  return { notepadHtml, digestHtml };
}

function _loadFolderNoteHtml(folder) {
  if (!folder || !folder.id) return '';
  if (folder.id === S.activeFolderId && _isFolderDocViewerVisible()) {
    const live = document.getElementById('folder-doc-editor')?.innerHTML;
    if (typeof live === 'string' && live.length > 0) return live;
  }
  return safeStorageGet('local_folder_notes_' + folder.id, '') || folder.notes || '';
}

function _findAllPlainMatches(plainText, normQ, maxCount) {
  if (!plainText || !normQ) return [];
  const lower = plainText.toLowerCase();
  const hits = [];
  let pos = 0;
  while (pos < lower.length && hits.length < maxCount) {
    const idx = lower.indexOf(normQ, pos);
    if (idx < 0) break;
    hits.push(idx);
    pos = idx + normQ.length;
  }
  return hits;
}

/**
 * Pure/async testable multi-scope search aggregator across:
 * - PDF text (active PDF cross-span + cached pdf_text_index)
 * - Highlights & Notes / Topic Notes
 * - Notepads & Case Digests
 * - Folder Notes
 * - Linked Group Docs (via registered provider or dynamic ./group-notes.js)
 */
export async function collectMultiScopeMatches({
  query,
  scope,
  sourceFilter = 'all',
  state = S,
  groupDocsProvider = null,
  getPdfTextIndex = getCachedPdfTextIndex,
  getFolderNoteHtml = _loadFolderNoteHtml,
  getNotepadAndDigest = _loadNotepadAndDigestForPdf,
  includeCurrentPdfLive = true,
  isCancelled = () => false,
} = {}) {
  const rawQ = String(query || '').trim();
  const normQ = rawQ.replace(/\s+/g, ' ').toLowerCase();
  const matches = [];
  const stats = {
    indexedPdfCount: 0,
    totalPdfCount: 0,
    unindexedPdfs: [],
    currentPdfSearchResults: [],
  };

  if (!scope) return { matches, stats };

  const folders = state.folders || [];
  const subjects = state.subjects || [];
  const pdfs = state.pdfs || [];
  const curPDF = state.curPDF || null;
  const curTrueId = curPDF ? (curPDF.linked_pdf_id || curPDF.id || '') : '';

  const folderById = new Map();
  for (let i = 0; i < folders.length; i++) {
    if (folders[i]?.id) folderById.set(folders[i].id, folders[i]);
  }
  const pdfByTrueId = new Map();
  if (curPDF && curTrueId) pdfByTrueId.set(curTrueId, curPDF);
  for (let i = 0; i < pdfs.length; i++) {
    const p = pdfs[i];
    if (!p) continue;
    const tid = p.linked_pdf_id || p.id;
    if (tid && !pdfByTrueId.has(tid)) pdfByTrueId.set(tid, p);
  }

  const scopePdfIds = Array.isArray(scope.pdfIds) ? scope.pdfIds : [];
  const scopeFolderIds = Array.isArray(scope.folderIds) ? scope.folderIds : [];
  const want = (src) => sourceFilter === 'all' || sourceFilter === src;

  // 1. PDF Text (cross-span live for current PDF + IndexedDB pdf_text_index for other PDFs)
  if (want('pdf_text') && normQ && scopePdfIds.length > 0) {
    stats.totalPdfCount = scopePdfIds.length;

    for (let i = 0; i < scopePdfIds.length; i++) {
      if (isCancelled()) return { matches, stats };
      const pid = scopePdfIds[i];
      const pdfObj = pdfByTrueId.get(pid) || null;
      const pdfName = pdfObj?.name || 'Document';
      const pathLabel = _buildPathLabel(pdfObj?.folder_id, scope.subjectId, folders, subjects);

      if (includeCurrentPdfLive && pid === curTrueId && state.pdfDoc && state.totalPages) {
        stats.indexedPdfCount++;
        const doc = state.pdfDoc;
        const total = state.totalPages;
        const BATCH_SIZE = 35;

        for (let pStart = 1; pStart <= total; pStart += BATCH_SIZE) {
          if (isCancelled()) return { matches, stats };
          const batchPages = [];
          for (let p = pStart; p < pStart + BATCH_SIZE && p <= total; p++) batchPages.push(p);
          const batchItems = await Promise.all(batchPages.map((p) => extractPageText(doc, p)));
          if (isCancelled()) return { matches, stats };

          for (let b = 0; b < batchPages.length; b++) {
            const pn = batchPages[b];
            const pageHits = findCrossSpanPdfMatches(batchItems[b] || [], rawQ);
            for (let h = 0; h < pageHits.length; h++) {
              const hit = pageHits[h];
              const firstRect = hit.rects[0] || { matchX: 0, matchY: 0, matchW: 10, matchH: 12 };
              const srIdx = stats.currentPdfSearchResults.length;
              stats.currentPdfSearchResults.push({
                page: pn,
                rects: hit.rects,
                matchX: firstRect.matchX,
                matchY: firstRect.matchY,
                matchW: firstRect.matchW,
                matchH: firstRect.matchH,
                snippet: hit.snippet,
                q: normQ,
              });
              matches.push({
                kind: 'pdf_text',
                pdfId: pid,
                pdfName,
                pdfObj,
                pathLabel,
                page: pn,
                srIdx,
                matchY: firstRect.matchY,
                snippetHtml: hit.snippet,
              });
            }
          }
        }
      } else {
        const cachedIdx = await getPdfTextIndex(pid);
        if (isCancelled()) return { matches, stats };
        if (cachedIdx && Array.isArray(cachedIdx.pages) && cachedIdx.pages.length > 0) {
          stats.indexedPdfCount++;
          let docHits = 0;
          for (let p = 0; p < cachedIdx.pages.length && docHits < MAX_MULTI_PDF_MATCHES_PER_DOC; p++) {
            const pageText = String(cachedIdx.pages[p] || '').replace(/\s+/g, ' ').trim();
            if (!pageText) continue;
            const hits = _findAllPlainMatches(pageText, normQ, MAX_MULTI_PDF_MATCHES_PER_PAGE);
            for (let h = 0; h < hits.length && docHits < MAX_MULTI_PDF_MATCHES_PER_DOC; h++) {
              docHits++;
              matches.push({
                kind: 'pdf_text',
                pdfId: pid,
                pdfName,
                pdfObj,
                pathLabel,
                page: p + 1,
                srIdx: -1,
                matchY: 0,
                snippetHtml: buildContextSnippet(pageText, hits[h], normQ.length, 150),
              });
            }
          }
        } else if (pdfObj) {
          stats.unindexedPdfs.push(pdfObj);
        }
      }
    }
  }

  // 2. Folder Notes
  if (want('folder_notes') && normQ && scopeFolderIds.length > 0) {
    // When in `this_doc` for a PDF, only search folder notes if explicitly selected or broadened
    const searchFolders = (scope.kind === 'this_doc' && scope.docKind === 'pdf' && sourceFilter === 'all')
      ? []
      : scopeFolderIds;

    for (let i = 0; i < searchFolders.length; i++) {
      if (isCancelled()) return { matches, stats };
      const fid = searchFolders[i];
      const fold = folderById.get(fid);
      if (!fold) continue;
      const html = getFolderNoteHtml(fold);
      if (!html) continue;
      const plain = _htmlToPlainText(html);
      if (!plain) continue;
      const hits = _findAllPlainMatches(plain, normQ, MAX_TEXT_DOC_MATCHES);
      const pathLabel = _buildPathLabel(fold.parent_folder_id || null, fold.subject_id || scope.subjectId, folders, subjects);
      for (let h = 0; h < hits.length; h++) {
        matches.push({
          kind: 'folder_note',
          folderId: fold.id,
          folderObj: fold,
          title: fold.name || 'Folder Notes',
          pathLabel,
          occurrenceIdx: h,
          snippetHtml: buildContextSnippet(plain, hits[h], normQ.length, 150),
        });
      }
    }
  }

  // 3. Notepads & Case Digests
  if (want('notepads') && normQ && scopePdfIds.length > 0) {
    for (let i = 0; i < scopePdfIds.length; i++) {
      if (isCancelled()) return { matches, stats };
      const pid = scopePdfIds[i];
      const pdfObj = pdfByTrueId.get(pid) || null;
      const pdfName = pdfObj?.name || 'Document';
      const pathLabel = _buildPathLabel(pdfObj?.folder_id, scope.subjectId, folders, subjects);
      const { notepadHtml, digestHtml } = await getNotepadAndDigest(pid, curTrueId);
      if (isCancelled()) return { matches, stats };

      if (notepadHtml) {
        const plain = _htmlToPlainText(notepadHtml);
        const hits = _findAllPlainMatches(plain, normQ, MAX_TEXT_DOC_MATCHES);
        for (let h = 0; h < hits.length; h++) {
          matches.push({
            kind: 'notepad',
            pdfId: pid,
            pdfName,
            pdfObj,
            pathLabel,
            occurrenceIdx: h,
            snippetHtml: buildContextSnippet(plain, hits[h], normQ.length, 150),
          });
        }
      }
      if (digestHtml) {
        const plain = _htmlToPlainText(digestHtml);
        const hits = _findAllPlainMatches(plain, normQ, MAX_TEXT_DOC_MATCHES);
        for (let h = 0; h < hits.length; h++) {
          matches.push({
            kind: 'digest',
            pdfId: pid,
            pdfName,
            pdfObj,
            pathLabel,
            occurrenceIdx: h,
            snippetHtml: buildContextSnippet(plain, hits[h], normQ.length, 150),
          });
        }
      }
    }
  }

  // 4. Highlights & Notes + Topic Notes
  if (want('annotations') && (normQ || (sourceFilter === 'annotations' && (selectedColorFilter || selectedTagFilterKey))) && scopePdfIds.length > 0) {
    const allowedPdfSet = new Set(scopePdfIds);
    let entries = [];
    let topics = [];

    if (scopePdfIds.length === 1 && scopePdfIds[0] === curTrueId && includeCurrentPdfLive) {
      const candidates = selectedTagFilterKey ? getAnnsForTag(selectedTagFilter) : (state.annotations || []);
      entries = _ensureCurrentPdfIndex(candidates);
      const curPdfName = curPDF?.name || 'Document';
      const tagList = selectedTagFilterKey ? [{ name: selectedTagFilter }] : getAllTagsWithCounts();
      for (let i = 0; i < tagList.length; i++) {
        const tEntry = getTopicNotesEntry(tagList[i].name);
        if (tEntry && tEntry.notesPlain) {
          topics.push({
            pdfId: curTrueId,
            pdfName: curPdfName,
            pdfObj: curPDF,
            tagName: tEntry.name,
            tagKey: tEntry.key,
            color: tEntry.color,
            notesPlain: tEntry.notesPlain,
            notesLower: tEntry.notesPlainLower,
          });
        }
      }
    } else if (includeCurrentPdfLive) {
      const cross = await _ensureCrossPdfIndex();
      if (isCancelled() || !cross) return { matches, stats };
      entries = cross.entries.filter((e) => allowedPdfSet.has(e.pdfId));
      topics = cross.topics.filter((t) => allowedPdfSet.has(t.pdfId));
    }

    const annMatches = _collectMatchesFromIndex(
      entries,
      topics,
      normQ,
      sourceFilter === 'annotations' ? selectedTagFilterKey : '',
      sourceFilter === 'annotations' ? selectedColorFilter : '',
      sourceFilter === 'annotations' ? annScope : 'all'
    );

    for (let i = 0; i < annMatches.length; i++) {
      const m = annMatches[i];
      m.pathLabel = _buildPathLabel(m.pdfObj?.folder_id, scope.subjectId, folders, subjects);
      matches.push(m);
    }
  }

  // 5. Linked Group Docs (Google Docs)
  const shouldSearchGroupDocs =
    want('group_docs') &&
    normQ &&
    (scope.kind === 'subject' ||
      scope.kind === 'all_subjects' ||
      scope.kind === 'all_with_archived' ||
      (scope.kind === 'this_doc' && scope.docKind === 'group_doc') ||
      (sourceFilter === 'group_docs' && Boolean(scope.subjectId)));

  if (shouldSearchGroupDocs) {
    const provider = groupDocsProvider || await _resolveGroupDocsProvider();
    if (provider && typeof provider.getLinkedGroupDocsForSubject === 'function' && typeof provider.getGroupDocPlainText === 'function') {
      let linkedDocs = [];
      if (scope.kind === 'all_with_archived') {
        const seenDocIds = new Set();
        const pushUnique = (docs) => {
          if (!Array.isArray(docs)) return;
          for (let k = 0; k < docs.length; k++) {
            const d = docs[k];
            if (d && d.id && !seenDocIds.has(d.id)) {
              seenDocIds.add(d.id);
              linkedDocs.push(d);
            }
          }
        };
        for (let sIdx = 0; sIdx < subjects.length; sIdx++) {
          const subj = subjects[sIdx];
          if (subj && subj.id) {
            pushUnique(provider.getLinkedGroupDocsForSubject(subj.id));
          }
        }
        pushUnique(provider.getLinkedGroupDocsForSubject(null));
      } else {
        const subjArg = scope.kind === 'all_subjects' ? null : (scope.subjectId || null);
        linkedDocs = provider.getLinkedGroupDocsForSubject(subjArg) || [];
      }

      for (let i = 0; i < linkedDocs.length; i++) {
        if (isCancelled()) return { matches, stats };
        const doc = linkedDocs[i];
        if (!doc || !doc.id) continue;
        if (scope.kind === 'all_subjects' && doc.subjectId && isSubjectArchived(doc.subjectId)) continue;

        let textRec = _groupDocTextCache.get(doc.id);
        if (!textRec) {
          try {
            textRec = await provider.getGroupDocPlainText(doc.id, { allowFetch: false });
          } catch {
            textRec = null;
          }
          if (textRec && typeof textRec.plainText === 'string') {
            _groupDocTextCache.set(doc.id, textRec);
          }
        }
        if (!textRec || !textRec.plainText) continue;

        const cleanPlain = String(textRec.plainText).replace(/\s+/g, ' ').trim();
        const hits = _findAllPlainMatches(cleanPlain, normQ, MAX_TEXT_DOC_MATCHES);
        const pathLabel = _buildPathLabel(null, doc.subjectId || scope.subjectId, folders, subjects);

        for (let h = 0; h < hits.length; h++) {
          matches.push({
            kind: 'group_doc',
            docId: doc.id,
            subjectId: doc.subjectId || scope.subjectId || '',
            title: textRec.name || doc.name || 'Group Doc',
            pathLabel,
            occurrenceIdx: h,
            snippetHtml: buildContextSnippet(cleanPlain, hits[h], normQ.length, 150),
          });
        }
      }
    }
  }

  return { matches, stats };
}

// ── Main Search Runner (UI) ──
async function runSearch() {
  clearSearchHighlights();
  const myQueryId = ++_searchQueryId;
  _activeRenderQueryId = myQueryId;

  const input = document.getElementById('search-input');
  const rawQ = input ? input.value.trim() : '';
  const normQ = rawQ.replace(/\s+/g, ' ').toLowerCase();
  _activeRenderQueryRaw = rawQ;
  _activeRenderQueryLower = normQ;

  const countEl = document.getElementById('search-count');
  const resultsEl = document.getElementById('search-ann-results');
  const scope = _getActiveScopeObj();
  const hasAnnFilter = _activeSourceFilter === 'annotations' && Boolean(selectedColorFilter || selectedTagFilterKey);

  if (!normQ && !hasAnnFilter) {
    _renderedMatches = [];
    _renderedOffset = 0;
    _folderNoteMatchTotal = 0;
    _folderNoteStepIdx = 0;
    if (countEl) countEl.textContent = '';
    if (resultsEl) {
      resultsEl.innerHTML = _isExpanded
        ? `<div class="sar-empty">Type a phrase to search across ${_escHtml(scope?.label || 'All Subjects')}.</div>`
        : '';
    }
    _updatePdfIndexBar({});
    _setIndexStatus('');
    _syncExpandUI(0);
    return;
  }

  if (countEl) countEl.textContent = 'Searching…';

  const { matches, stats } = await collectMultiScopeMatches({
    query: rawQ,
    scope,
    sourceFilter: _activeSourceFilter,
    state: S,
    isCancelled: () => myQueryId !== _searchQueryId,
  });

  if (myQueryId !== _searchQueryId) return;

  // Apply live PDF highlights for active PDF results
  if (stats.currentPdfSearchResults.length > 0) {
    S.searchResults = stats.currentPdfSearchResults;
    S.searchIdx = 0;
    for (let i = 0; i < S.searchResults.length; i++) {
      drawSearchHL(S.searchResults[i], false, i);
    }
  }

  // Track Folder Note stepping when viewing a Folder Note directly
  if (scope?.kind === 'this_doc' && scope.docKind === 'folder_note') {
    const fnMatches = matches.filter((m) => m.kind === 'folder_note');
    _folderNoteMatchTotal = fnMatches.length;
    _folderNoteStepIdx = 0;
    if (fnMatches.length > 0 && rawQ) {
      highlightAndScrollInElement(document.getElementById('folder-doc-editor'), rawQ, 0);
    }
  } else {
    _folderNoteMatchTotal = 0;
    _folderNoteStepIdx = 0;
  }

  // Update honest multi-PDF indexing banner
  if (_activeScopeId !== 'this_doc' && (_activeSourceFilter === 'all' || _activeSourceFilter === 'pdf_text')) {
    _updatePdfIndexBar({
      indexedCount: stats.indexedPdfCount,
      totalPdfs: stats.totalPdfCount,
      unindexed: stats.unindexedPdfs,
    });
  } else {
    _updatePdfIndexBar({});
  }

  // Sort results cleanly: Current PDF / Folder first, then source priority, then page ascending
  const curTrueId = _getCurTrueId();
  const kindOrder = {
    pdf_text: 1,
    folder_note: 2,
    notepad: 3,
    digest: 4,
    group_doc: 5,
    topic: 6,
    case: 7,
    note: 8,
    highlight: 9,
  };
  matches.sort((a, b) => {
    if (_activeScopeId !== 'this_doc') {
      const aCur = a.pdfId && a.pdfId === curTrueId ? 0 : 1;
      const bCur = b.pdfId && b.pdfId === curTrueId ? 0 : 1;
      if (aCur !== bCur) return aCur - bCur;
    }
    const ka = kindOrder[a.kind] || 99;
    const kb = kindOrder[b.kind] || 99;
    if (ka !== kb) return ka - kb;
    if (a.pdfName && b.pdfName && a.pdfName !== b.pdfName) {
      return a.pdfName.localeCompare(b.pdfName);
    }
    return (a.page || 0) - (b.page || 0);
  });

  _renderedMatches = matches;
  _renderedOffset = 0;

  if (resultsEl) {
    resultsEl.innerHTML = '';
    resultsEl.scrollTop = 0;
    if (!matches.length) {
      resultsEl.innerHTML = `<div class="sar-empty">No matches in ${_escHtml(scope?.label || 'current scope')}.</div>`;
    } else {
      _appendNextResultsPage(resultsEl, myQueryId);
    }
  }

  // Auto-jump to first in-PDF highlight when searching inside This Doc PDF
  if (S.searchResults.length > 0 && _activeScopeId === 'this_doc') {
    await highlightCurrentResult();
    if (myQueryId !== _searchQueryId) return;
  }

  if (countEl) {
    if (_activeScopeId === 'this_doc' && S.searchResults.length > 0 && matches.length === S.searchResults.length) {
      countEl.textContent = `${S.searchIdx + 1} / ${S.searchResults.length}`;
    } else if (_activeScopeId === 'this_doc' && _folderNoteMatchTotal > 0 && matches.length === _folderNoteMatchTotal) {
      countEl.textContent = `1 / ${_folderNoteMatchTotal}`;
    } else {
      countEl.textContent = matches.length
        ? `${matches.length} match${matches.length === 1 ? '' : 'es'}`
        : 'No matches';
    }
  }

  _syncExpandUI(matches.length);
}

// ═══════════════════════════════════════════════
// CROSS-PDF ANNOTATION INDEX (Lazy Async Chunked)
// ═══════════════════════════════════════════════

async function _ensureCrossPdfIndex() {
  if (_crossPdfIndex && _crossPdfBuiltVersion === _annIndexVersion) {
    return _crossPdfIndex;
  }
  if (_crossPdfBuildingPromise) {
    return _crossPdfBuildingPromise;
  }

  const myBuildGen = ++_crossPdfBuildGen;
  const targetVersion = _annIndexVersion;

  const buildPromise = (async () => {
    const curTrueId = _getCurTrueId();
    const seenPdfIds = new Set();
    const uniquePdfs = [];

    if (S.curPDF) {
      const cid = S.curPDF.linked_pdf_id || S.curPDF.id;
      if (cid) {
        seenPdfIds.add(cid);
        uniquePdfs.push({ trueId: cid, pdf: S.curPDF });
      }
    }
    for (const pdf of S.pdfs || []) {
      if (!pdf) continue;
      const tid = pdf.linked_pdf_id || pdf.id;
      if (!tid || seenPdfIds.has(tid)) continue;
      seenPdfIds.add(tid);
      uniquePdfs.push({ trueId: tid, pdf });
    }

    const total = uniquePdfs.length;
    const entries = [];
    const topics = [];
    const tagsMap = new Map();

    const registerTag = (name, color, increment) => {
      const clean = String(name || '').trim();
      const key = _normTagKey(clean);
      if (!key) return;
      let rec = tagsMap.get(key);
      if (!rec) {
        rec = { name: clean, key, color: color || pickTopicColor(clean), count: 0 };
        tagsMap.set(key, rec);
      }
      rec.count += increment;
    };

    for (let i = 0; i < total; i += CROSS_PDF_CHUNK_SIZE) {
      if (myBuildGen !== _crossPdfBuildGen) return null;

      const end = Math.min(i + CROSS_PDF_CHUNK_SIZE, total);
      _setIndexStatus(`Indexing ${i} / ${total} PDFs…`);

      for (let j = i; j < end; j++) {
        if (myBuildGen !== _crossPdfBuildGen) return null;
        const { trueId, pdf } = uniquePdfs[j];
        const pdfName = pdf.name || 'Document';

        if (trueId === curTrueId) {
          const curRecs = _ensureCurrentPdfIndex();
          for (let r = 0; r < curRecs.length; r++) {
            const rec = curRecs[r];
            entries.push(rec);
            for (const t of rec.tags) registerTag(t, null, 1);
          }
          const activeTags = getAllTagsWithCounts();
          for (const t of activeTags) {
            registerTag(t.name, t.color, 0);
            const tEntry = getTopicNotesEntry(t.name);
            if (tEntry && tEntry.notesPlain) {
              topics.push({
                pdfId: trueId,
                pdfName,
                pdfObj: pdf,
                tagName: tEntry.name,
                tagKey: tEntry.key,
                color: tEntry.color,
                notesPlain: tEntry.notesPlain,
                notesLower: tEntry.notesPlainLower,
              });
            }
          }
        } else {
          const rawAnns = await _loadRawAnnsForPdf(trueId);
          if (myBuildGen !== _crossPdfBuildGen) return null;
          const rawTagData = _loadRawTagDataForPdf(trueId);
          const annTagsMap = rawTagData?.annTags || null;

          if (Array.isArray(rawAnns) && rawAnns.length > 0) {
            for (let a = 0; a < rawAnns.length; a++) {
              const ann = rawAnns[a];
              if (!ann || !ann.id) continue;
              const mergedTags = [];
              const seenLower = new Set();
              const addT = (list) => {
                if (!Array.isArray(list)) return;
                for (let t = 0; t < list.length; t++) {
                  const s = String(list[t] || '').trim();
                  if (!s) continue;
                  const k = s.toLowerCase();
                  if (!seenLower.has(k)) {
                    seenLower.add(k);
                    mergedTags.push(s);
                  }
                }
              };
              addT(ann.tags);
              if (annTagsMap && annTagsMap[ann.id]) addT(annTagsMap[ann.id]);

              const textPlain = String(ann.highlighted_text || '').replace(/\s+/g, ' ').trim();
              const rawNotes = Array.isArray(ann.notes) ? ann.notes : [];
              const notes = [];
              for (let nIdx = 0; nIdx < rawNotes.length; nIdx++) {
                const n = rawNotes[nIdx];
                if (!n || !n.note_html) continue;
                const plain = _htmlToPlainText(n.note_html);
                if (!plain) continue;
                notes.push({
                  id: n.id || String(nIdx),
                  type: _getNoteTypeFast(n.note_html),
                  plain,
                  lower: plain.toLowerCase(),
                });
              }

              entries.push({
                ann: null,
                annId: ann.id,
                pdfId: trueId,
                pdfName,
                pdfObj: pdf,
                page: ann.page || 1,
                hex: normalizeHexColor(ann.hex_color) || '',
                tags: mergedTags,
                tagKeys: seenLower,
                textPlain,
                textLower: textPlain.toLowerCase(),
                notes,
              });

              for (const t of mergedTags) registerTag(t, null, 1);
            }
          }

          if (rawTagData?.topics && typeof rawTagData.topics === 'object') {
            for (const [k, topic] of Object.entries(rawTagData.topics)) {
              const tName = String(topic?.name || k || '').trim();
              const tKey = _normTagKey(tName);
              if (!tKey) continue;
              const tColor = topic?.color || pickTopicColor(tName);
              registerTag(tName, tColor, 0);
              const plain = _htmlToPlainText(topic?.notesHtml || '');
              if (plain) {
                topics.push({
                  pdfId: trueId,
                  pdfName,
                  pdfObj: pdf,
                  tagName: tName,
                  tagKey: tKey,
                  color: tColor,
                  notesPlain: plain,
                  notesLower: plain.toLowerCase(),
                });
              }
            }
          }
        }
      }

      await new Promise((r) => setTimeout(r, 0));
    }

    if (myBuildGen !== _crossPdfBuildGen) return null;

    const built = { entries, topics, tags: tagsMap, pdfCount: total };
    _crossPdfIndex = built;
    _crossPdfBuiltVersion = targetVersion;
    _setIndexStatus(`${total} PDF${total === 1 ? '' : 's'} indexed`);
    refreshSearchTagOptions();
    return built;
  })();

  _crossPdfBuildingPromise = buildPromise;
  try {
    return await buildPromise;
  } finally {
    if (_crossPdfBuildingPromise === buildPromise) {
      _crossPdfBuildingPromise = null;
    }
  }
}

// ── Annotation / Highlight / Note / Topic Notes Filter ──
function _collectMatchesFromIndex(entries, topics, qLower, activeTagKey, activeColor, scope) {
  const matches = [];

  if ((scope === 'all' || scope === 'notes') && !activeColor && Array.isArray(topics)) {
    for (let i = 0; i < topics.length; i++) {
      const t = topics[i];
      if (!t || !t.notesPlain) continue;
      if (activeTagKey && t.tagKey !== activeTagKey) continue;
      if (qLower && !t.notesLower.includes(qLower)) continue;
      matches.push({
        kind: 'topic',
        pdfId: t.pdfId,
        pdfName: t.pdfName,
        pdfObj: t.pdfObj,
        page: 0,
        tagName: t.tagName,
        tags: [t.tagName],
        color: t.color,
        excerptPlain: t.notesPlain,
        quotePlain: '',
        noteType: null,
        ann: null,
        annId: null,
      });
    }
  }

  for (let i = 0; i < entries.length; i++) {
    const rec = entries[i];
    if (!rec) continue;
    if (activeTagKey && !rec.tagKeys.has(activeTagKey)) continue;
    if (activeColor && rec.hex !== activeColor) continue;

    const notes = rec.notes;

    if (scope === 'highlights') {
      if (!qLower || rec.textLower.includes(qLower)) {
        matches.push({
          kind: 'highlight',
          pdfId: rec.pdfId,
          pdfName: rec.pdfName,
          pdfObj: rec.pdfObj,
          page: rec.page,
          tags: rec.tags,
          color: rec.hex,
          excerptPlain: rec.textPlain || '(Box Highlight)',
          quotePlain: '',
          noteType: null,
          ann: rec.ann,
          annId: rec.annId,
        });
      }
      continue;
    }

    if (scope === 'notes') {
      for (let j = 0; j < notes.length; j++) {
        const n = notes[j];
        if (!qLower || n.lower.includes(qLower)) {
          matches.push({
            kind: n.type === 'case' ? 'case' : 'note',
            pdfId: rec.pdfId,
            pdfName: rec.pdfName,
            pdfObj: rec.pdfObj,
            page: rec.page,
            tags: rec.tags,
            color: rec.hex,
            excerptPlain: n.plain,
            quotePlain: rec.textPlain,
            noteType: n.type,
            ann: rec.ann,
            annId: rec.annId,
          });
        }
      }
      continue;
    }

    if (!qLower) {
      const firstNote = notes[0] || null;
      matches.push({
        kind: firstNote ? (firstNote.type === 'case' ? 'case' : 'note') : 'highlight',
        pdfId: rec.pdfId,
        pdfName: rec.pdfName,
        pdfObj: rec.pdfObj,
        page: rec.page,
        tags: rec.tags,
        color: rec.hex,
        excerptPlain: firstNote ? firstNote.plain : (rec.textPlain || '(Box Highlight)'),
        quotePlain: firstNote ? rec.textPlain : '',
        noteType: firstNote ? firstNote.type : null,
        extraNotesCount: notes.length > 1 ? notes.length - 1 : 0,
        ann: rec.ann,
        annId: rec.annId,
      });
      continue;
    }

    const textHit = rec.textLower.includes(qLower);
    for (let j = 0; j < notes.length; j++) {
      const n = notes[j];
      if (n.lower.includes(qLower)) {
        matches.push({
          kind: n.type === 'case' ? 'case' : 'note',
          pdfId: rec.pdfId,
          pdfName: rec.pdfName,
          pdfObj: rec.pdfObj,
          page: rec.page,
          tags: rec.tags,
          color: rec.hex,
          excerptPlain: n.plain,
          quotePlain: rec.textPlain,
          noteType: n.type,
          ann: rec.ann,
          annId: rec.annId,
        });
      }
    }
    if (textHit) {
      matches.push({
        kind: 'highlight',
        pdfId: rec.pdfId,
        pdfName: rec.pdfName,
        pdfObj: rec.pdfObj,
        page: rec.page,
        tags: rec.tags,
        color: rec.hex,
        excerptPlain: rec.textPlain || '(Box Highlight)',
        quotePlain: '',
        noteType: null,
        ann: rec.ann,
        annId: rec.annId,
      });
    }
  }

  return matches;
}

// ═══════════════════════════════════════════════
// PHRASE PREVIEW RESULT CARD RENDERER & JUMP HANDLER
// ═══════════════════════════════════════════════

function _buildUnifiedMatchCardEl(m, idx, qLower, showContextPath) {
  const item = document.createElement('div');
  item.className = 'sar-item';
  item.dataset.matchIdx = String(idx);

  let badgeClass = 'sar-type-highlight';
  let badgeLabel = 'Highlight';
  let dotColor = '';
  let locText = '';
  let docLabel = '';

  if (m.kind === 'pdf_text') {
    badgeClass = 'sar-type-pdf';
    badgeLabel = `PDF p.${m.page}`;
    docLabel = m.pdfName || '';
  } else if (m.kind === 'folder_note') {
    badgeClass = 'sar-type-folder';
    badgeLabel = 'Folder Note';
    docLabel = m.title || '';
  } else if (m.kind === 'notepad') {
    badgeClass = 'sar-type-notepad';
    badgeLabel = 'Notepad';
    docLabel = m.pdfName || '';
  } else if (m.kind === 'digest') {
    badgeClass = 'sar-type-digest';
    badgeLabel = 'Digest';
    docLabel = m.pdfName || '';
  } else if (m.kind === 'group_doc') {
    badgeClass = 'sar-type-groupdoc';
    badgeLabel = 'Group Doc';
    docLabel = m.title || '';
  } else {
    if (m.kind === 'case') {
      badgeClass = 'sar-type-case';
      badgeLabel = 'Case';
    } else if (m.kind === 'note') {
      badgeClass = 'sar-type-note';
      badgeLabel = 'Note';
    } else if (m.kind === 'topic') {
      badgeClass = 'sar-type-topic';
      badgeLabel = 'Topic Note';
    }
    const catInfo = m.kind !== 'topic' ? getColorCategoryForHex(m.color) : null;
    dotColor = m.kind === 'topic'
      ? (m.color || '#c9a84c')
      : (catInfo?.hex_color || m.color || '#c9a84c');
    locText = m.kind === 'topic'
      ? `Topic: ${m.tagName || ''}`
      : `Page ${m.page}${m.extraNotesCount ? ` · +${m.extraNotesCount} note${m.extraNotesCount === 1 ? '' : 's'}` : ''}`;
    docLabel = m.pdfName || '';
  }

  const dotHtml = dotColor
    ? `<span style="width:6px;height:6px;border-radius:50%;background:${_escHtml(dotColor)};display:inline-block;margin-right:4px;vertical-align:middle;"></span>`
    : '';

  const locHtml = locText ? `<span class="sar-page">${_escHtml(locText)}</span>` : '';
  const pathText = showContextPath
    ? [m.pathLabel, docLabel].filter(Boolean).join(' › ')
    : docLabel;
  const pathSpan = pathText
    ? `<span class="sar-pdf-name" title="${_escHtml(pathText)}">${_escHtml(pathText)}</span>`
    : '';

  const excerptHtml = m.snippetHtml !== undefined
    ? m.snippetHtml
    : _buildMarkedExcerpt(m.excerptPlain, qLower, 160);

  const quoteLine = m.quotePlain
    ? `<div class="sar-ex">"${_buildMarkedExcerpt(m.quotePlain, qLower, 85)}"</div>`
    : '';

  let tagsHtml = '';
  if (Array.isArray(m.tags) && m.tags.length > 0) {
    const pills = m.tags.map((t) => {
      const isAct = Boolean(selectedTagFilterKey && _normTagKey(t) === selectedTagFilterKey);
      return `<span class="sar-tag-pill${isAct ? ' active' : ''}" data-filter-tag="${_escHtml(t)}" title="Filter by ${_escHtml(t)}">${_escHtml(t)}</span>`;
    }).join('');
    tagsHtml = `<div class="sar-tags">${pills}</div>`;
  }

  item.innerHTML =
    `<div class="sar-meta">` +
      `<span class="sar-type-badge ${badgeClass}">${dotHtml}${_escHtml(badgeLabel)}</span>` +
      locHtml +
      pathSpan +
    `</div>` +
    quoteLine +
    `<div class="sar-text">${excerptHtml}</div>` +
    tagsHtml;

  return item;
}

function _appendNextResultsPage(resultsEl, expectedQueryId) {
  if (!resultsEl || expectedQueryId !== _activeRenderQueryId) return;
  if (_renderedOffset >= _renderedMatches.length) return;

  resultsEl.querySelector('.sar-load-more')?.remove();

  const end = Math.min(_renderedOffset + ANN_PAGE_SIZE, _renderedMatches.length);
  const showPath = _activeScopeId !== 'this_doc';
  const frag = document.createDocumentFragment();
  for (; _renderedOffset < end; _renderedOffset++) {
    frag.appendChild(_buildUnifiedMatchCardEl(_renderedMatches[_renderedOffset], _renderedOffset, _activeRenderQueryLower, showPath));
  }

  const remaining = _renderedMatches.length - _renderedOffset;
  if (remaining > 0) {
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'sar-load-more';
    moreBtn.textContent = `Show more (${remaining} remaining)`;
    frag.appendChild(moreBtn);
  }
  resultsEl.appendChild(frag);
}

async function _handleUnifiedMatchClick(match, rawQuery) {
  const curTrueId = _getCurTrueId();

  // 1. PDF Text match
  if (match.kind === 'pdf_text') {
    if (match.pdfId === curTrueId && typeof match.srIdx === 'number' && match.srIdx >= 0 && S.searchResults[match.srIdx]) {
      S.searchIdx = match.srIdx;
      await highlightCurrentResult();
      return;
    }
    if (match.pdfObj) {
      const { openPDFFromLibrary } = await import('./viewer.js');
      await openPDFFromLibrary(match.pdfObj);
      if (S.pdfDoc && match.page) {
        const items = await extractPageText(S.pdfDoc, match.page);
        const pageHits = findCrossSpanPdfMatches(items, rawQuery);
        S.searchResults = pageHits.map((hit) => {
          const r0 = hit.rects[0] || { matchX: 0, matchY: 0, matchW: 10, matchH: 12 };
          return {
            page: match.page,
            rects: hit.rects,
            matchX: r0.matchX,
            matchY: r0.matchY,
            matchW: r0.matchW,
            matchH: r0.matchH,
            snippet: hit.snippet,
            q: rawQuery.toLowerCase(),
          };
        });
        S.searchIdx = 0;
        if (S.searchResults.length > 0) {
          await highlightCurrentResult();
        } else {
          const { jumpToPage } = await import('./ui.js');
          await jumpToPage(match.page, false, 0);
        }
      }
    }
    return;
  }

  // 2. Folder Note match
  if (match.kind === 'folder_note' && match.folderObj) {
    const { openFolderDoc } = await import('./viewer.js');
    await openFolderDoc(match.folderObj);
    await new Promise((r) => setTimeout(r, 60));
    const editor = document.getElementById('folder-doc-editor');
    if (editor && rawQuery) {
      highlightAndScrollInElement(editor, rawQuery, match.occurrenceIdx || 0);
    }
    return;
  }

  // 3. Notepad / Case Digest match
  if (match.kind === 'notepad' || match.kind === 'digest') {
    if (match.pdfId && match.pdfId !== curTrueId && match.pdfObj) {
      const { openPDFFromLibrary } = await import('./viewer.js');
      await openPDFFromLibrary(match.pdfObj);
    }
    const { openNotepad, switchNotepadTab } = await import('./notepad.js');
    await openNotepad(match.pdfId || _getCurTrueId());
    switchNotepadTab(match.kind === 'digest' ? 'digest' : 'notes');
    await new Promise((r) => setTimeout(r, 60));
    const root = document.getElementById(match.kind === 'digest' ? 'np-digest-editor' : 'np-editor');
    if (root && rawQuery) {
      highlightAndScrollInElement(root, rawQuery, match.occurrenceIdx || 0);
    }
    return;
  }

  // 4. Group Doc match
  if (match.kind === 'group_doc') {
    const provider = await _resolveGroupDocsProvider();
    if (provider && typeof provider.openGroupDocAndHighlight === 'function') {
      await provider.openGroupDocAndHighlight(match.subjectId, match.docId, rawQuery || '');
    }
    return;
  }

  // 5. Highlight / Annotation Note / Case / Topic Note
  await _handleAnnMatchClick(match, rawQuery);
}

async function _handleAnnMatchClick(match, rawQuery) {
  const curTrueId = _getCurTrueId();

  // Topic Notes hit
  if (match.kind === 'topic') {
    if (match.pdfId && match.pdfId !== curTrueId && match.pdfObj) {
      const { openPDFFromLibrary } = await import('./viewer.js');
      await openPDFFromLibrary(match.pdfObj);
      await loadTagsForPdf(match.pdfId);
    }
    openTopicNotesModal(match.tagName, rawQuery || '');
    return;
  }

  // Highlight / Note hit
  let targetAnn = match.ann;
  if (match.pdfId && match.pdfId !== curTrueId && match.pdfObj) {
    const { openPDFFromLibrary } = await import('./viewer.js');
    await openPDFFromLibrary(match.pdfObj);
    targetAnn = (S.annotations || []).find((a) => String(a.id) === String(match.annId)) || null;
  } else if (!targetAnn && match.annId) {
    targetAnn = (S.annotations || []).find((a) => String(a.id) === String(match.annId)) || null;
  }

  if (!targetAnn) return;

  const { jumpToPage } = await import('./ui.js');
  await jumpToPage(targetAnn.page);
  await jumpToAnn(targetAnn);
  const { openAnnPanel } = await import('./annotate.js');
  openAnnPanel(targetAnn);

  if (match.noteType === 'case' || match.noteType === 'general') {
    document.querySelector(`.ap-tab[data-aptab="${match.noteType}"]`)?.click();
  }
}
