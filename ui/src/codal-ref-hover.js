// ═══════════════════════════════════════════════════════════════════════════
// Folder Notes → PDF Auto-Reference Hover Card, Lock & Mentioning Bullet Save
// ═══════════════════════════════════════════════════════════════════════════

import { S } from './state.js';
import {
  db,
  dbCreateAnnotation,
  dbCreateNote,
  broadcastAnnotationsChanged,
} from './db.js';
import { getCachedPDF } from './pdfcache.js';
import { safeStorageGet, safeStorageSet } from './storage.js';
import { jumpToPage, toast } from './ui.js';
import { addTagToAnn } from './tags.js';
import {
  canonicalPdfId,
  computeFolderTopicTag,
  parseCitationsInText,
  resolveHighlightProvisionKey,
  wrapNoteWithSourceMeta,
} from './codal-ref-engine.js';
import {
  resolveDefaultRefPdfForFolder,
  ensurePdfProvisionIndex,
  getCachedProvisionIndexSync,
  updateFolderDocRefPill,
  openRefPdfPickerModal,
  getCachedProvisionTextPages,
  _resetCodalRefMemForTest,
} from './codal-ref.js';
import {
  extractNormalizedPageTokens,
  buildDocumentTextStream,
  rematchSingleTarget,
  createCanvasTextRatioMeasurer,
} from './bulk-annotate-engine.js';
import { findAmendmentForCitationSync } from './codal-amendments.js';

export const HOVER_INTENT_MS = 90;
const HIDE_DELAY_MS = 240;
export const POINTER_THROTTLE_MS = 24;
export const ANNS_CLOUD_TTL_MS = 120000;
const ANNS_NOTE_CHUNK_SIZE = 150;
const MAX_CSS_HIGHLIGHT_RANGES = 500;

// Per-truePdfId in-memory annotation cache + inflight deduplication + generation guard
const _annsCacheByPdf = new Map(); // truePdfId -> { anns, byKey, fetchedAt, isFromCloud, pageTextsLen, annsCount }
const _annsInflightByPdf = new Map(); // truePdfId -> Promise<{ anns, byKey }>
const _annsCacheGenByPdf = new Map(); // truePdfId -> number
let _globalAnnsCacheGen = 0;

function _getAnnsGen(truePdfId) {
  return {
    global: _globalAnnsCacheGen,
    pdf: _annsCacheGenByPdf.get(truePdfId) || 0,
  };
}

function _isAnnsGenSame(truePdfId, snap) {
  return snap.global === _globalAnnsCacheGen && snap.pdf === (_annsCacheGenByPdf.get(truePdfId) || 0);
}

function _bumpAnnsGen(truePdfId = '') {
  if (truePdfId) {
    _annsCacheGenByPdf.set(truePdfId, (_annsCacheGenByPdf.get(truePdfId) || 0) + 1);
    _annsInflightByPdf.delete(truePdfId);
  } else {
    _globalAnnsCacheGen += 1;
    _annsInflightByPdf.clear();
  }
}

let _initialized = false;
let _cardEl = null;
let _cardLocked = false;
let _cardState = null; // { citation, textNode, folderId, targetPdf, truePdfId, provision, pageTexts, anns, addingBullet, attachToHeader }
let _hoverTimer = null;
let _hideTimer = null;
let _inputDebounceTimer = null;
let _lastPointerMoveTs = 0;
let _activeHoverKey = '';
let _renderSeq = 0;

// ─── HTML Escaping & Sanitization Helpers ───────────────────────────────────

function _getActiveFolderId() {
  return S.activeFolderId || S.activeFolderDoc?.id || '';
}

function _getActiveFolderRecord() {
  const activeId = _getActiveFolderId();
  if (!activeId) return null;
  return (S.folders || []).find(f => f && f.id === activeId) || (S.activeFolderDoc?.id === activeId ? S.activeFolderDoc : null);
}

function _escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function _sanitizeInlineHtml(rawHtml) {
  let html = String(rawHtml ?? '');
  html = html.replace(/<(script|iframe|object|embed|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  html = html.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  html = html.replace(/href\s*=\s*["']\s*javascript:[^"']*["']/gi, 'href="#"');
  return html.trim();
}

function _stripNoteWrapper(noteHtml) {
  const s = String(noteHtml || '');
  const m = s.match(/^<div\s+data-note-type=["'](?:case|general)["'][^>]*>([\s\S]*)<\/div>$/i);
  return _sanitizeInlineHtml(m ? m[1] : s);
}

function _formatCitationLabel(citation) {
  if (!citation) return '';
  const prefix = citation.kind === 'article' ? 'Art.' : citation.kind === 'section' ? 'Sec.' : 'Rule';
  const par = citation.par ? `(${citation.par})` : '';
  return `${prefix} ${citation.num}${par}`;
}

function _formatHeaderLabel(citation) {
  if (!citation) return '';
  const prefix = citation.kind === 'article' ? 'Art.' : citation.kind === 'section' ? 'Sec.' : 'Rule';
  return `${prefix} ${citation.num}`;
}

// ─── 1. Non-Destructive CSS Custom Highlight API Hint ───────────────────────

export function refreshFolderCitationHighlights() {
  if (typeof document === 'undefined') return;
  const editor = document.getElementById('folder-doc-editor');
  if (!editor) return;
  if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight !== 'function') return;

  try {
    const ranges = [];
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode()) !== null) {
      if (ranges.length >= MAX_CSS_HIGHLIGHT_RANGES) break;
      const text = node.textContent || '';
      if (text.length < 4) continue;
      const hits = parseCitationsInText(text);
      for (const hit of hits) {
        if (ranges.length >= MAX_CSS_HIGHLIGHT_RANGES) break;
        if (hit.start < 0 || hit.end > text.length || hit.end <= hit.start) continue;
        const r = document.createRange();
        r.setStart(node, hit.start);
        r.setEnd(node, hit.end);
        ranges.push(r);
      }
    }

    if (ranges.length > 0) {
      CSS.highlights.set('codal-ref', new Highlight(...ranges));
    } else {
      CSS.highlights.delete('codal-ref');
    }
  } catch (err) {
    console.warn('[CodalRefHover] refreshFolderCitationHighlights warning:', err);
  }
}

// ─── 2. Read-Only Mentioning Bullet Extractor ───────────────────────────────

const BLOCK_TAGS = new Set(['LI', 'P', 'DIV', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TD', 'TH', 'TR']);

export function extractMentioningBullet(textNode) {
  if (!textNode) return { html: '', plainText: '' };

  const editor = typeof document !== 'undefined' ? document.getElementById('folder-doc-editor') : null;
  let curr = textNode.nodeType === 1 ? textNode : (textNode.parentElement || textNode.parentNode);
  let closestLi = null;
  let closestBlock = null;

  while (curr && curr !== editor) {
    const tag = String(curr.tagName || '').toUpperCase();
    if (tag === 'BODY' || tag === 'HTML') break;
    if (tag === 'LI' && !closestLi) {
      closestLi = curr;
      break;
    }
    if (BLOCK_TAGS.has(tag) && !closestBlock) {
      closestBlock = curr;
    }
    curr = curr.parentElement || curr.parentNode;
  }

  const targetEl = closestLi || closestBlock;
  if (targetEl && targetEl !== editor) {
    const rawHtml = typeof targetEl.innerHTML === 'string' && targetEl.innerHTML.trim()
      ? targetEl.innerHTML
      : _escHtml(targetEl.textContent || '');
    const html = _sanitizeInlineHtml(rawHtml);
    const plainText = String(targetEl.textContent || '').replace(/\s+/g, ' ').trim();
    return { html, plainText };
  }

  const plainText = String(textNode.textContent || '').replace(/\s+/g, ' ').trim();
  return {
    html: plainText ? `<p>${_escHtml(plainText)}</p>` : '',
    plainText,
  };
}

// ─── 3. Non-Destructive Target PDF Annotation Loading & Highlight Save ──────

function _readLocalAnnsCopy(truePdfId) {
  const raw = safeStorageGet(`local_anns_${truePdfId}`, null);
  if (!raw) return [];
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function _buildAnnsByKey(anns, pageTexts = []) {
  const byKey = new Map();
  for (const ann of (anns || [])) {
    if (!ann) continue;
    const resolved = resolveHighlightProvisionKey(ann, pageTexts);
    if (!resolved || !resolved.key) continue;
    let bucket = byKey.get(resolved.key);
    if (!bucket) {
      bucket = { headerAnns: [], parAnns: new Map(), allMatching: [] };
      byKey.set(resolved.key, bucket);
    }
    bucket.allMatching.push({ ann, resolved });
    if (resolved.par) {
      const pKey = String(resolved.par).toLowerCase();
      if (!bucket.parAnns.has(pKey)) bucket.parAnns.set(pKey, ann);
    } else {
      bucket.headerAnns.push(ann);
    }
  }
  return byKey;
}

function _ensureEntryByKey(entry, truePdfId, pageTextsOverride = null) {
  const pageTexts = (Array.isArray(pageTextsOverride) && pageTextsOverride.length > 0)
    ? pageTextsOverride
    : getCachedProvisionTextPages(truePdfId);
  const ptLen = Array.isArray(pageTexts) ? pageTexts.length : 0;
  if (!entry.byKey || entry.pageTextsLen !== ptLen) {
    entry.byKey = _buildAnnsByKey(entry.anns, pageTexts);
    entry.pageTextsLen = ptLen;
  }
  return entry.byKey;
}

function _setAnnsCache(truePdfId, anns, { isFromCloud = false, fetchedAt = Date.now(), pageTextsOverride = null } = {}) {
  if (!truePdfId) return null;
  const list = Array.isArray(anns) ? anns : [];
  const pageTexts = (Array.isArray(pageTextsOverride) && pageTextsOverride.length > 0)
    ? pageTextsOverride
    : getCachedProvisionTextPages(truePdfId);
  const ptLen = Array.isArray(pageTexts) ? pageTexts.length : 0;
  const entry = {
    anns: list,
    byKey: _buildAnnsByKey(list, pageTexts),
    fetchedAt: isFromCloud ? fetchedAt : 0,
    isFromCloud: Boolean(isFromCloud),
    pageTextsLen: ptLen,
    annsCount: list.length,
  };
  _annsCacheByPdf.set(truePdfId, entry);
  return entry;
}

function _isCloudAnnsFresh(entry) {
  return Boolean(entry && entry.isFromCloud && (Date.now() - entry.fetchedAt) < ANNS_CLOUD_TTL_MS);
}

function _getAnnotationsSyncOrCache(truePdfId) {
  if (!truePdfId) return [];

  const openTrueId = S.curPDF ? canonicalPdfId(S.curPDF, S.pdfs || []) : '';
  if (openTrueId && openTrueId === truePdfId && Array.isArray(S.annotations)) {
    const existing = _annsCacheByPdf.get(truePdfId);
    if (existing && existing.anns === S.annotations && existing.annsCount === S.annotations.length) {
      _ensureEntryByKey(existing, truePdfId);
      return S.annotations;
    }
    const entry = _setAnnsCache(truePdfId, S.annotations, { isFromCloud: true });
    return entry.anns;
  }

  const cached = _annsCacheByPdf.get(truePdfId);
  if (cached) {
    _ensureEntryByKey(cached, truePdfId);
    return cached.anns;
  }

  const local = _readLocalAnnsCopy(truePdfId);
  const entry = _setAnnsCache(truePdfId, local, { isFromCloud: false, fetchedAt: 0 });
  return entry.anns;
}

export async function _loadAnnotationsForTargetPdf(truePdfId, deps = {}) {
  if (!truePdfId) return { anns: [], byKey: new Map() };

  if (typeof deps.loadAnnotations === 'function') {
    const genAtStart = _getAnnsGen(truePdfId);
    const res = await deps.loadAnnotations(truePdfId);
    if (!_isAnnsGenSame(truePdfId, genAtStart)) {
      const freshAnns = _getAnnotationsSyncOrCache(truePdfId);
      const freshEntry = _annsCacheByPdf.get(truePdfId);
      return {
        anns: freshAnns,
        byKey: freshEntry ? _ensureEntryByKey(freshEntry, truePdfId) : _buildAnnsByKey(freshAnns, getCachedProvisionTextPages(truePdfId)),
      };
    }
    const anns = Array.isArray(res) ? res : [];
    const entry = _setAnnsCache(truePdfId, anns, { isFromCloud: true });
    return { anns: entry.anns, byKey: entry.byKey };
  }

  const openTrueId = S.curPDF ? canonicalPdfId(S.curPDF, S.pdfs || []) : '';
  if (openTrueId && openTrueId === truePdfId && Array.isArray(S.annotations)) {
    const existing = _annsCacheByPdf.get(truePdfId);
    if (existing && existing.anns === S.annotations && existing.annsCount === S.annotations.length) {
      const byKey = _ensureEntryByKey(existing, truePdfId);
      return { anns: existing.anns, byKey };
    }
    const entry = _setAnnsCache(truePdfId, S.annotations, { isFromCloud: true });
    return { anns: entry.anns, byKey: entry.byKey };
  }

  const cached = _annsCacheByPdf.get(truePdfId);
  if (!deps.forceCloud && _isCloudAnnsFresh(cached)) {
    const byKey = _ensureEntryByKey(cached, truePdfId);
    return { anns: cached.anns, byKey };
  }

  if (!deps.forceCloud && _annsInflightByPdf.has(truePdfId)) {
    return _annsInflightByPdf.get(truePdfId);
  }

  const genAtStart = _getAnnsGen(truePdfId);
  const task = (async () => {
    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('OFFLINE');
      const { data: anns, error: annErr } = await db
        .from('annotations').select('*')
        .eq('pdf_file_id', truePdfId).order('created_at');
      if (annErr) throw annErr;
      const ids = (anns || []).map(a => a.id).filter(Boolean);
      const notes = [];
      if (ids.length) {
        for (let i = 0; i < ids.length; i += ANNS_NOTE_CHUNK_SIZE) {
          const chunk = ids.slice(i, i + ANNS_NOTE_CHUNK_SIZE);
          const { data: nd, error: noteErr } = await db
            .from('annotation_notes').select('*')
            .in('annotation_id', chunk).order('order_index');
          if (noteErr) throw noteErr;
          if (Array.isArray(nd) && nd.length) notes.push(...nd);
        }
      }
      const notesByAnnId = new Map();
      for (const n of notes) {
        let arr = notesByAnnId.get(n.annotation_id);
        if (!arr) {
          arr = [];
          notesByAnnId.set(n.annotation_id, arr);
        }
        arr.push(n);
      }
      const merged = (anns || []).map(a => ({
        ...a,
        notes: notesByAnnId.get(a.id) || [],
      }));
      if (!_isAnnsGenSame(truePdfId, genAtStart)) {
        const freshAnns = _getAnnotationsSyncOrCache(truePdfId);
        const freshEntry = _annsCacheByPdf.get(truePdfId);
        return {
          anns: freshAnns,
          byKey: freshEntry ? _ensureEntryByKey(freshEntry, truePdfId) : _buildAnnsByKey(freshAnns, getCachedProvisionTextPages(truePdfId)),
        };
      }
      safeStorageSet(`local_anns_${truePdfId}`, JSON.stringify(merged), merged);
      const entry = _setAnnsCache(truePdfId, merged, { isFromCloud: true });
      return { anns: entry.anns, byKey: entry.byKey };
    } catch {
      if (!_isAnnsGenSame(truePdfId, genAtStart)) {
        const freshAnns = _getAnnotationsSyncOrCache(truePdfId);
        const freshEntry = _annsCacheByPdf.get(truePdfId);
        return {
          anns: freshAnns,
          byKey: freshEntry ? _ensureEntryByKey(freshEntry, truePdfId) : _buildAnnsByKey(freshAnns, getCachedProvisionTextPages(truePdfId)),
        };
      }
      const local = _readLocalAnnsCopy(truePdfId);
      const prev = _annsCacheByPdf.get(truePdfId);
      const fallback = (local.length === 0 && prev?.anns?.length) ? prev.anns : local;
      const entry = _setAnnsCache(truePdfId, fallback, { isFromCloud: false, fetchedAt: 0 });
      return { anns: entry.anns, byKey: entry.byKey };
    } finally {
      if (_annsInflightByPdf.get(truePdfId) === task) {
        _annsInflightByPdf.delete(truePdfId);
      }
    }
  })();

  _annsInflightByPdf.set(truePdfId, task);
  return task;
}

export function _getAnnsCacheEntryForTest(truePdfId) {
  return _annsCacheByPdf.get(truePdfId) || null;
}

export function _resetHoverCachesForTest() {
  _annsCacheByPdf.clear();
  _annsInflightByPdf.clear();
  _annsCacheGenByPdf.clear();
  _globalAnnsCacheGen = 0;
  if (_inputDebounceTimer) {
    clearTimeout(_inputDebounceTimer);
    _inputDebounceTimer = null;
  }
  closePinnedCodalCard();
  _renderSeq = 0;
  _lastPointerMoveTs = 0;
  _resetCodalRefMemForTest();
}

function _matchAnnotationsForProvision(anns, citationKey, pageTexts = []) {
  const headerAnns = [];
  const parAnns = new Map();
  const allMatching = [];

  for (const ann of (anns || [])) {
    if (!ann) continue;
    const resolved = resolveHighlightProvisionKey(ann, pageTexts);
    if (!resolved || resolved.key !== citationKey) continue;
    allMatching.push({ ann, resolved });
    if (resolved.par) {
      const pKey = String(resolved.par).toLowerCase();
      if (!parAnns.has(pKey)) parAnns.set(pKey, ann);
    } else {
      headerAnns.push(ann);
    }
  }

  return { headerAnns, parAnns, allMatching };
}

async function _computeRectsForProvisionTarget({ truePdfId, targetPdf, provision, citation, attachToHeader }) {
  const wantPar = Boolean(citation?.par && !attachToHeader);
  const parRec = wantPar && provision?.paragraphs ? provision.paragraphs[String(citation.par).toLowerCase()] : null;

  const fallbackPage = parRec?.page || provision?.page || 1;
  const targetQuery = wantPar
    ? (parRec?.text ? parRec.text.slice(0, 120) : `(${citation.par})`)
    : (provision?.headerSnippet ? provision.headerSnippet.slice(0, 90) : _formatHeaderLabel(citation));
  const fallbackText = wantPar
    ? (parRec?.text ? parRec.text.slice(0, 160) : `(${citation.par})`)
    : (provision?.headerSnippet || `${_formatHeaderLabel(citation)}.`);
  const fallbackRect = [{ x: 0.08, y: 0.14, w: 0.36, h: 0.024, page: fallbackPage, n: 1 }];

  let pdfDoc = null;
  let shouldDestroy = false;

  try {
    const openTrueId = S.curPDF ? canonicalPdfId(S.curPDF, S.pdfs || []) : '';
    if (openTrueId === truePdfId && S.pdfDoc) {
      pdfDoc = S.pdfDoc;
    } else if (typeof pdfjsLib !== 'undefined') {
      const pdfObj = (typeof targetPdf === 'object' && targetPdf)
        ? targetPdf
        : (S.pdfs || []).find(p => p && (p.id === truePdfId || canonicalPdfId(p, S.pdfs) === truePdfId));
      const driveId = pdfObj?.drive_file_id || (S.pdfs || []).find(p => p && p.id === truePdfId)?.drive_file_id;
      let data = null;
      if (driveId) {
        data = (S.pdfCache && S.pdfCache[driveId]) || (await getCachedPDF(driveId).catch(() => null));
        if (!data) {
          const { driveFetchPDF } = await import('./drive.js');
          data = await driveFetchPDF(driveId, null, pdfObj?.name || '').catch(() => null);
        }
      }
      if (data) {
        const bytes = data instanceof Uint8Array
          ? data
          : data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : typeof data.arrayBuffer === 'function'
              ? new Uint8Array(await data.arrayBuffer())
              : null;
        if (bytes) {
          pdfDoc = await pdfjsLib.getDocument({ data: bytes.slice(0) }).promise;
          shouldDestroy = true;
        }
      }
    }

    if (!pdfDoc) {
      return { page: fallbackPage, rects: fallbackRect, highlightedText: fallbackText };
    }

    const totalPages = pdfDoc.numPages || fallbackPage;
    const startPage = Math.max(1, Math.min(totalPages, provision?.page || fallbackPage));
    const endPage = Math.max(startPage, Math.min(totalPages, Math.max(fallbackPage, provision?.endPage || startPage)));

    let getOcrPageData = null;
    try {
      const ocrMod = await import('./ocr.js');
      getOcrPageData = ocrMod.getOcrPageData;
    } catch {}

    const pagesData = [];
    for (let p = startPage; p <= endPage; p++) {
      const ocrData = typeof getOcrPageData === 'function' ? getOcrPageData(truePdfId, p) : null;
      const pData = await extractNormalizedPageTokens(pdfDoc, p, { ocrData });
      pagesData.push(pData);
    }

    const stream = buildDocumentTextStream(pagesData);
    const measureTextRatio = createCanvasTextRatioMeasurer();
    const match = rematchSingleTarget(targetQuery, stream, {
      pageFrom: startPage,
      pageTo: endPage,
      curPage: fallbackPage,
      measureTextRatio,
    });

    if (match && match.status !== 'unmatched' && Array.isArray(match.rects) && match.rects.length > 0) {
      return {
        page: match.page || fallbackPage,
        rects: match.rects,
        highlightedText: match.matchedText || fallbackText,
      };
    }
  } catch (err) {
    console.warn('[CodalRefHover] Rect extraction fallback:', err);
  } finally {
    if (shouldDestroy && pdfDoc) {
      try { await pdfDoc.destroy(); } catch {}
    }
  }

  return { page: fallbackPage, rects: fallbackRect, highlightedText: fallbackText };
}

export async function saveMentioningBulletToPdf({
  citation,
  folderId = '',
  targetPdf,
  noteHtml = '',
  tagName = '',
  attachToHeader = false,
  deps = {},
} = {}) {
  if (!citation || !citation.key) {
    throw new Error('Missing citation target');
  }

  const truePdfId = canonicalPdfId(targetPdf, S.pdfs || []);
  if (!truePdfId) {
    throw new Error('Missing target reference PDF');
  }

  const ensureProvFn = deps.ensurePdfProvisionIndex || ensurePdfProvisionIndex;
  const createAnnFn = deps.createAnnotation || dbCreateAnnotation;
  const createNoteFn = deps.createNote || dbCreateNote;
  const addTagFn = deps.addTagToAnn || addTagToAnn;
  const broadcastFn = deps.broadcastAnnotationsChanged || broadcastAnnotationsChanged;
  const computeRectsFn = deps.computeHighlightRects || _computeRectsForProvisionTarget;
  const saveLocalAnnsFn = deps.saveLocalAnns || ((pid, anns) => {
    const json = JSON.stringify(anns);
    safeStorageSet(`local_anns_${pid}`, json, anns);
  });

  const [{ anns: loadedAnns }, provIndex] = await Promise.all([
    _loadAnnotationsForTargetPdf(truePdfId, deps),
    ensureProvFn(truePdfId).catch(() => null),
  ]);
  const targetAnns = Array.isArray(loadedAnns) ? loadedAnns : [];

  const pageTexts = provIndex?.pages || getCachedProvisionTextPages(truePdfId);
  const provision = provIndex?.provisions?.[citation.key] || null;
  const { headerAnns, parAnns } = _matchAnnotationsForProvision(targetAnns, citation.key, pageTexts);

  // Target Highlight Precedence:
  // 1) Paragraph citation with !attachToHeader -> match existing paragraph highlight, else create paragraph highlight
  // 2) Provision citation or attachToHeader -> match existing header highlight, else create header highlight
  let targetAnn = null;
  let createdNewHighlight = false;

  if (citation.par && !attachToHeader) {
    targetAnn = parAnns.get(String(citation.par).toLowerCase()) || null;
  } else {
    targetAnn = headerAnns[0] || null;
  }

  if (!targetAnn) {
    const geo = await computeRectsFn({
      truePdfId,
      targetPdf,
      provision,
      citation,
      attachToHeader,
    });

    targetAnn = {
      id: `ann_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      pdf_file_id: truePdfId,
      page: geo.page || provision?.page || 1,
      rects: geo.rects,
      highlighted_text: geo.highlightedText || _formatCitationLabel(citation),
      hex_color: S.activeColor || S.colorCats?.[0]?.hex_color || '#f2df8d',
      highlight_mode: 'text',
      notes: [],
      tags: [],
      created_at: new Date().toISOString(),
    };

    await createAnnFn(targetAnn, { skipBroadcast: true });
    targetAnns.push(targetAnn);
    createdNewHighlight = true;

    // Immediately persist targetAnns to cancel any debounced `() => S.annotations` write
    // scheduled inside dbCreateAnnotation, even if createNoteFn or addTagFn throws below.
    _bumpAnnsGen(truePdfId);
    saveLocalAnnsFn(truePdfId, targetAnns);

    const openTrueId = S.curPDF ? canonicalPdfId(S.curPDF, S.pdfs || []) : '';
    if (openTrueId === truePdfId && S.annotations !== targetAnns && Array.isArray(S.annotations)) {
      S.annotations.push(targetAnn);
    }

    if (!S.annCounts) S.annCounts = {};
    S.annCounts[truePdfId] = (Number(S.annCounts[truePdfId]) || 0) + 1;
  }

  const cleanTopic = String(tagName || '').trim();
  const wrappedNoteHtml = wrapNoteWithSourceMeta(_sanitizeInlineHtml(noteHtml), {
    folderId,
    topic: cleanTopic,
    type: 'general',
  });

  if (!Array.isArray(targetAnn.notes)) targetAnn.notes = [];
  const nextOrderIndex = targetAnn.notes.length;
  let noteRec = null;
  try {
    noteRec = await createNoteFn(targetAnn.id, wrappedNoteHtml, nextOrderIndex, { skipBroadcast: true });
    targetAnn.notes.push(noteRec);

    // Review Focus #1: ALWAYS pass { skipSaveAnn: true, skipRedraw: true } so addTagToAnn
    // NEVER overwrites local_anns_<truePdfId> with an empty/other S.annotations!
    if (cleanTopic) {
      await addTagFn(targetAnn, cleanTopic, { skipSaveAnn: true, skipRedraw: true });
    }
  } finally {
    // Always persist targetAnns directly (cancelling any debounced S.annotations write even on error).
    if (createdNewHighlight || noteRec) {
      _bumpAnnsGen(truePdfId);
      saveLocalAnnsFn(truePdfId, targetAnns);
      const prev = _annsCacheByPdf.get(truePdfId);
      const keepCloud = prev ? prev.isFromCloud : true;
      _setAnnsCache(truePdfId, targetAnns, {
        isFromCloud: keepCloud,
        fetchedAt: keepCloud ? Date.now() : 0,
      });
    }
  }
  broadcastFn(truePdfId);

  return {
    annId: targetAnn.id,
    noteId: noteRec?.id || '',
    createdNewHighlight,
  };
}

// ─── 4. Hover / Locked Popover Card UI ──────────────────────────────────────

function _clearTimers() {
  if (_hoverTimer) { clearTimeout(_hoverTimer); _hoverTimer = null; }
  if (_hideTimer) { clearTimeout(_hideTimer); _hideTimer = null; }
}

export function closePinnedCodalCard() {
  _clearTimers();
  _cardLocked = false;
  _cardState = null;
  _activeHoverKey = '';
  if (_cardEl && _cardEl.parentNode) {
    _cardEl.parentNode.removeChild(_cardEl);
  }
  _cardEl = null;
}

function _scheduleHideCard() {
  if (_cardLocked) return;
  if (_hideTimer) clearTimeout(_hideTimer);
  _hideTimer = setTimeout(() => {
    _hideTimer = null;
    if (!_cardLocked) {
      closePinnedCodalCard();
    }
  }, HIDE_DELAY_MS);
}

function _positionCardNearRect(cardEl, anchorRect) {
  if (!cardEl || !anchorRect || typeof window === 'undefined') return;
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const cardW = Math.min(460, vw - 24);
  const estH = cardEl.offsetHeight || 360;

  let left = anchorRect.left;
  if (left + cardW > vw - 12) {
    left = Math.max(12, vw - cardW - 12);
  }
  left = Math.max(12, left);

  let top = anchorRect.bottom + 8;
  if (top + estH > vh - 12 && anchorRect.top - estH - 8 >= 12) {
    top = anchorRect.top - estH - 8;
  } else if (top + estH > vh - 12) {
    top = Math.max(12, vh - estH - 12);
  }

  cardEl.style.left = `${Math.round(left)}px`;
  cardEl.style.top = `${Math.round(top)}px`;
}

function _attachDragBehavior(cardEl, handleEl) {
  if (!cardEl || !handleEl) return;
  handleEl.addEventListener('pointerdown', (e) => {
    if (e.target?.closest?.('button')) return;
    if (e.button !== 0) return;

    // Auto-lock when dragging so the card stays where the user puts it
    if (!_cardLocked) {
      _cardLocked = true;
      cardEl.classList.add('is-locked', 'is-pinned');
      const lockBtn = cardEl.querySelector('[data-codal-act="lock"]');
      if (lockBtn) {
        lockBtn.classList.add('is-active');
        lockBtn.textContent = 'Unlock';
      }
    }

    const startX = e.clientX;
    const startY = e.clientY;
    const rect = cardEl.getBoundingClientRect();
    const origLeft = rect.left;
    const origTop = rect.top;

    const onMove = (mv) => {
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const nextLeft = Math.max(8, Math.min(vw - 80, origLeft + (mv.clientX - startX)));
      const nextTop = Math.max(8, Math.min(vh - 60, origTop + (mv.clientY - startY)));
      cardEl.style.left = `${Math.round(nextLeft)}px`;
      cardEl.style.top = `${Math.round(nextTop)}px`;
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
}

function _renderProvisionBodyHtml(provision, par) {
  if (!provision || !provision.bodyText) {
    return '<span style="color:var(--ink-muted)">Provision text could not be located in this Reference PDF.</span>';
  }

  const body = provision.bodyText;
  if (!par) {
    return _escHtml(body);
  }

  const parKey = String(par).toLowerCase();
  const parObj = provision.paragraphs?.[parKey];
  if (parObj && parObj.text) {
    const idx = body.indexOf(parObj.text);
    if (idx !== -1) {
      const before = body.slice(0, idx);
      const hit = body.slice(idx, idx + parObj.text.length);
      const after = body.slice(idx + parObj.text.length);
      return `${_escHtml(before)}<span class="codal-par-hit">${_escHtml(hit)}</span>${_escHtml(after)}`;
    }
  }

  // Fallback marker highlight inside body text
  const escapedPar = parKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const markerRe = new RegExp(`(\\(\\s*${escapedPar}\\s*\\)[^\\n]*)`, 'i');
  const m = markerRe.exec(body);
  if (m) {
    const before = body.slice(0, m.index);
    const hit = m[1];
    const after = body.slice(m.index + hit.length);
    return `${_escHtml(before)}<span class="codal-par-hit">${_escHtml(hit)}</span>${_escHtml(after)}`;
  }

  return _escHtml(body);
}

function _renderAmendedBodyHtml(amendedText, par) {
  const body = String(amendedText || '');
  if (!body.trim()) {
    return '<span style="color:var(--ink-muted)">Amended provision text is empty.</span>';
  }
  if (!par) {
    return _escHtml(body);
  }
  const parKey = String(par).toLowerCase();
  const escapedPar = parKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parenRe = new RegExp(`(\\(\\s*${escapedPar}\\s*\\)[^\\n]*)`, 'i');
  const m1 = parenRe.exec(body);
  if (m1) {
    const before = body.slice(0, m1.index);
    const hit = m1[1];
    const after = body.slice(m1.index + hit.length);
    return `${_escHtml(before)}<span class="codal-par-hit">${_escHtml(hit)}</span>${_escHtml(after)}`;
  }
  const numRe = new RegExp(`(^|\\n)(\\s*${escapedPar}[\\.)]\\s+[^\\n]*)`, 'i');
  const m2 = numRe.exec(body);
  if (m2) {
    const prefixLen = m2[1].length;
    const before = body.slice(0, m2.index + prefixLen);
    const hit = m2[2];
    const after = body.slice(m2.index + prefixLen + hit.length);
    return `${_escHtml(before)}<span class="codal-par-hit">${_escHtml(hit)}</span>${_escHtml(after)}`;
  }
  return _escHtml(body);
}

function _collectAmendmentNoteItems(amendment, citation) {
  if (!amendment) return [];
  const items = [];
  const overviewNotes = Array.isArray(amendment.overview_notes) ? amendment.overview_notes : [];
  if (overviewNotes.length > 0) {
    items.push({
      quote: `${amendment.provision_label || _formatHeaderLabel(citation)} (Amended Overview)`,
      notes: overviewNotes,
    });
  }
  const phrases = Array.isArray(amendment.phrases) ? amendment.phrases : [];
  const parStr = citation?.par ? String(citation.par).toLowerCase() : '';
  const parRe = parStr ? new RegExp(`\\(\\s*${parStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\)`, 'i') : null;
  const phrasesWithNotes = phrases.filter(p => p && Array.isArray(p.notes) && p.notes.length > 0);
  const sortedPhrases = parRe
    ? [
        ...phrasesWithNotes.filter(p => parRe.test(String(p.quote || ''))),
        ...phrasesWithNotes.filter(p => !parRe.test(String(p.quote || ''))),
      ]
    : phrasesWithNotes;
  for (const p of sortedPhrases) {
    items.push({
      quote: p.quote || '',
      notes: p.notes,
    });
  }
  if (items.length === 0 && phrases.length > 0) {
    for (const p of phrases.slice(0, 4)) {
      if (p && p.quote) {
        items.push({ quote: p.quote, notes: [] });
      }
    }
  }
  return items;
}

function _getMatchedAnnotationsForState(state) {
  const { truePdfId, citation, anns, pageTexts } = state;
  const resolvedPageTexts = (Array.isArray(pageTexts) && pageTexts.length > 0)
    ? pageTexts
    : getCachedProvisionTextPages(truePdfId);
  const cachedEntry = _annsCacheByPdf.get(truePdfId);
  if (cachedEntry && cachedEntry.anns === anns) {
    const byKey = _ensureEntryByKey(cachedEntry, truePdfId, resolvedPageTexts);
    return byKey.get(citation.key) || { headerAnns: [], parAnns: new Map(), allMatching: [] };
  }
  return _matchAnnotationsForProvision(anns || [], citation.key, resolvedPageTexts);
}

function _buildAnnsSection(state) {
  const { allMatching } = _getMatchedAnnotationsForState(state);
  const amendment = state.amendment || null;
  const showingAmended = Boolean(amendment && String(amendment.amended_text || '').trim() && state.showOriginalPdf !== true);
  const amendItems = showingAmended ? _collectAmendmentNoteItems(amendment, state.citation) : [];
  const totalCount = amendItems.length + allMatching.length;

  const annsWrap = document.createElement('div');
  annsWrap.className = 'codal-ref-card__anns';

  const annsTitle = document.createElement('div');
  annsTitle.style.cssText = 'font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:var(--ink-muted);';
  annsTitle.textContent = `Your Annotations (${totalCount})`;
  annsWrap.appendChild(annsTitle);

  if (totalCount === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'font-size:11.5px;color:var(--ink-muted);';
    empty.textContent = 'No annotations on this provision yet.';
    annsWrap.appendChild(empty);
  } else {
    const renderEntry = (quoteText, notesList) => {
      const item = document.createElement('div');
      item.className = 'codal-ref-card__ann-item';

      if (quoteText) {
        const q = document.createElement('div');
        q.className = 'codal-ref-card__ann-quote';
        const txt = String(quoteText).trim();
        q.textContent = txt.length > 110 ? `${txt.slice(0, 107)}…` : txt;
        item.appendChild(q);
      }

      const notes = Array.isArray(notesList) ? notesList : [];
      if (notes.length > 0) {
        for (const n of notes.slice(0, 3)) {
          const nDiv = document.createElement('div');
          nDiv.className = 'codal-ref-card__ann-note';
          nDiv.innerHTML = _stripNoteWrapper(n.note_html);
          item.appendChild(nDiv);
        }
        if (notes.length > 3) {
          const more = document.createElement('div');
          more.style.cssText = 'font-size:11px;color:var(--ink-muted);margin-top:2px;';
          more.textContent = `+ ${notes.length - 3} more note(s)`;
          item.appendChild(more);
        }
      } else {
        const noNote = document.createElement('div');
        noNote.style.cssText = 'font-size:11px;color:var(--ink-muted);';
        noNote.textContent = '(Highlight only — no notes yet)';
        item.appendChild(noNote);
      }
      annsWrap.appendChild(item);
    };

    const combined = [
      ...amendItems.map(entry => ({ quote: entry.quote, notes: entry.notes })),
      ...allMatching.map(({ ann }) => ({ quote: ann.highlighted_text, notes: ann.notes })),
    ];
    for (const entry of combined.slice(0, 6)) {
      renderEntry(entry.quote, entry.notes);
    }
  }
  return annsWrap;
}

function _renderCardContents(cardEl, state) {
  if (!cardEl || !state) return;
  const { citation, targetPdf, truePdfId, provision, loadingMsg, anns, addingBullet, amendment } = state;
  const citeLabel = _formatCitationLabel(citation);
  const parObj = citation.par ? provision?.paragraphs?.[String(citation.par).toLowerCase()] : null;
  const targetPage = parObj?.page || provision?.page || amendment?.page || null;
  const hasAmendedText = Boolean(amendment && String(amendment.amended_text || '').trim());
  const showingAmended = Boolean(hasAmendedText && state.showOriginalPdf !== true);
  const hasOriginalProvision = Boolean(provision && String(provision.bodyText || '').trim());

  cardEl.classList.toggle('is-locked', _cardLocked);
  cardEl.classList.toggle('is-pinned', _cardLocked);
  cardEl.innerHTML = '';

  // ── Header ──
  const hd = document.createElement('div');
  hd.className = 'codal-ref-card__hd';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'codal-ref-card__title-wrap';

  const titleEl = document.createElement('div');
  titleEl.className = 'codal-ref-card__title';
  if (showingAmended) {
    titleEl.innerHTML = `${_escHtml(citeLabel)} <span class="codal-ref-amend-pill">AMENDED</span>`;
  } else {
    titleEl.textContent = citeLabel;
  }
  titleWrap.appendChild(titleEl);

  const metaEl = document.createElement('div');
  metaEl.className = 'codal-ref-card__meta';
  if (!targetPdf) {
    metaEl.textContent = 'No Default Reference PDF set';
  } else if (loadingMsg) {
    metaEl.textContent = (showingAmended && amendment?.amendment_source)
      ? `${loadingMsg} · ${amendment.amendment_source}`
      : loadingMsg;
  } else {
    const baseMeta = targetPage ? `${targetPdf.name} · p. ${targetPage}` : targetPdf.name;
    metaEl.textContent = (showingAmended && amendment?.amendment_source)
      ? `${baseMeta} · ${amendment.amendment_source}`
      : baseMeta;
  }
  titleWrap.appendChild(metaEl);
  hd.appendChild(titleWrap);

  const actions = document.createElement('div');
  actions.className = 'codal-ref-card__actions';

  const lockBtn = document.createElement('button');
  lockBtn.type = 'button';
  lockBtn.className = 'codal-ref-card__btn' + (_cardLocked ? ' is-active' : '');
  lockBtn.dataset.codalAct = 'lock';
  lockBtn.textContent = _cardLocked ? 'Unlock' : 'Lock';
  lockBtn.addEventListener('click', () => {
    _cardLocked = !_cardLocked;
    cardEl.classList.toggle('is-locked', _cardLocked);
    cardEl.classList.toggle('is-pinned', _cardLocked);
    lockBtn.classList.toggle('is-active', _cardLocked);
    lockBtn.textContent = _cardLocked ? 'Unlock' : 'Lock';
  });
  actions.appendChild(lockBtn);

  if (targetPdf) {
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'codal-ref-card__btn';
    openBtn.textContent = 'Open PDF';
    openBtn.addEventListener('click', async () => {
      try {
        const { openPDFFromLibrary } = await import('./viewer.js');
        const openTrueId = S.curPDF ? canonicalPdfId(S.curPDF, S.pdfs || []) : '';
        if (openTrueId !== truePdfId) {
          await openPDFFromLibrary(targetPdf);
        }
        if (targetPage) {
          await jumpToPage(targetPage, true);
        }
        closePinnedCodalCard();
      } catch (err) {
        console.warn('[CodalRefHover] Open PDF jump error:', err);
      }
    });
    actions.appendChild(openBtn);
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'codal-ref-card__btn';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', () => closePinnedCodalCard());
  actions.appendChild(closeBtn);

  hd.appendChild(actions);
  cardEl.appendChild(hd);
  _attachDragBehavior(cardEl, hd);

  if (hasAmendedText && hasOriginalProvision) {
    const amendBar = document.createElement('div');
    amendBar.className = 'codal-ref-card__amend-bar';
    amendBar.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 12px;border-bottom:1px solid var(--border);background:var(--surface);flex-shrink:0;';
    const statusLbl = document.createElement('span');
    statusLbl.style.cssText = 'font-size:11px;color:var(--ink-muted);';
    statusLbl.textContent = showingAmended ? 'Showing amended codal text' : 'Showing original PDF text';
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'codal-ref-card__btn codal-ref-amend-toggle';
    toggleBtn.dataset.codalAct = 'toggle-amend';
    toggleBtn.textContent = showingAmended ? 'Show original PDF text' : 'Show amended text';
    toggleBtn.addEventListener('click', () => {
      state.showOriginalPdf = !state.showOriginalPdf;
      _renderCardContents(cardEl, state);
    });
    amendBar.appendChild(statusLbl);
    amendBar.appendChild(toggleBtn);
    cardEl.appendChild(amendBar);
  }

  // ── Body ──
  const bodyEl = document.createElement('div');
  bodyEl.className = 'codal-ref-card__body';

  if (!targetPdf) {
    bodyEl.innerHTML = `<div style="display:flex;flex-direction:column;gap:8px;">
      <span>Set a Default Reference PDF for this subject or folder to preview codal provisions and annotations inline.</span>
    </div>`;
    const setBtn = document.createElement('button');
    setBtn.type = 'button';
    setBtn.className = 'codal-ref-card__btn is-active';
    setBtn.style.alignSelf = 'flex-start';
    setBtn.textContent = 'Set Reference PDF…';
    setBtn.addEventListener('click', () => {
      const fId = state.folderId || _getActiveFolderId() || null;
      const fold = fId ? (S.folders || []).find(f => f && f.id === fId) : null;
      closePinnedCodalCard();
      openRefPdfPickerModal({ mode: 'folder', folderId: fId, subjectId: fold?.subject_id || null });
    });
    bodyEl.firstChild?.appendChild?.(setBtn);
    cardEl.appendChild(bodyEl);
    return;
  }

  if (showingAmended) {
    bodyEl.innerHTML = _renderAmendedBodyHtml(amendment.amended_text, citation.par);
    cardEl.appendChild(bodyEl);
  } else if (loadingMsg) {
    bodyEl.textContent = loadingMsg;
    cardEl.appendChild(bodyEl);
    return;
  } else {
    bodyEl.innerHTML = _renderProvisionBodyHtml(provision, citation.par);
    cardEl.appendChild(bodyEl);
  }

  // Scroll highlighted paragraph into view inside body
  const parHit = bodyEl.querySelector('.codal-par-hit');
  if (parHit && typeof parHit.scrollIntoView === 'function') {
    setTimeout(() => {
      try { parHit.scrollIntoView({ block: 'nearest' }); } catch {}
    }, 0);
  }

  // ── Existing Annotations Section ──
  const { headerAnns } = _getMatchedAnnotationsForState(state);
  cardEl.appendChild(_buildAnnsSection(state));

  // ── "+ Add Mentioning Bullet" Section ──
  const addWrap = document.createElement('div');
  addWrap.className = 'codal-ref-card__add';

  if (!addingBullet) {
    const triggerBtn = document.createElement('button');
    triggerBtn.type = 'button';
    triggerBtn.className = 'codal-ref-card__btn is-active';
    triggerBtn.style.alignSelf = 'flex-start';
    triggerBtn.textContent = `+ Add mentioning bullet to ${citeLabel}`;
    triggerBtn.addEventListener('click', () => {
      _cardLocked = true;
      state.addingBullet = true;
      state.attachToHeader = false;
      _renderCardContents(cardEl, state);
    });
    addWrap.appendChild(triggerBtn);
  } else {
    const extracted = state.extractedBullet || extractMentioningBullet(state.textNode);
    state.extractedBullet = extracted;

    const previewLabel = document.createElement('div');
    previewLabel.style.cssText = 'font-size:11px;font-weight:600;color:var(--ink-muted);';
    const targetLabel = state.attachToHeader ? `${_formatHeaderLabel(citation)} header` : citeLabel;
    previewLabel.textContent = `Save bullet to ${targetLabel}:`;
    addWrap.appendChild(previewLabel);

    const previewEl = document.createElement('div');
    previewEl.className = 'codal-ref-card__bullet-preview';
    previewEl.contentEditable = 'true';
    previewEl.innerHTML = extracted.html || `<p>${_escHtml(extracted.plainText)}</p>`;
    addWrap.appendChild(previewEl);

    const row = document.createElement('div');
    row.className = 'codal-ref-card__add-row';

    const tagInput = document.createElement('input');
    tagInput.type = 'text';
    tagInput.className = 'codal-ref-card__tag-input';
    tagInput.placeholder = 'Topic tag (optional)';
    tagInput.value = state.tagDraft ?? computeFolderTopicTag(state.folderId, S.folders || []);
    tagInput.addEventListener('input', () => { state.tagDraft = tagInput.value; });
    row.appendChild(tagInput);

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'codal-ref-card__btn is-active';
    saveBtn.textContent = `Save to ${state.attachToHeader ? _formatHeaderLabel(citation) : citeLabel}`;
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
      try {
        const htmlToSave = previewEl.innerHTML.trim();
        await saveMentioningBulletToPdf({
          citation,
          folderId: state.folderId,
          targetPdf,
          noteHtml: htmlToSave,
          tagName: tagInput.value.trim(),
          attachToHeader: Boolean(state.attachToHeader),
        });
        state.addingBullet = false;
        const { anns: refreshedAnns } = await _loadAnnotationsForTargetPdf(truePdfId);
        state.anns = refreshedAnns;
        _renderCardContents(cardEl, state);
        toast(`Saved bullet to ${state.attachToHeader ? _formatHeaderLabel(citation) : citeLabel}.`);
      } catch (err) {
        console.warn('[CodalRefHover] Save mentioning bullet failed:', err);
        toast('Could not save mentioning bullet.');
        saveBtn.disabled = false;
        saveBtn.textContent = `Save to ${state.attachToHeader ? _formatHeaderLabel(citation) : citeLabel}`;
      }
    });
    row.appendChild(saveBtn);

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'codal-ref-card__btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => {
      state.addingBullet = false;
      _renderCardContents(cardEl, state);
    });
    row.appendChild(cancelBtn);

    addWrap.appendChild(row);

    // Optional secondary link when citing a paragraph inside an already-highlighted article header
    if (citation.par && headerAnns.length > 0) {
      const toggleLink = document.createElement('button');
      toggleLink.type = 'button';
      toggleLink.style.cssText = 'align-self:flex-start;border:none;background:none;padding:0;font-size:11px;color:var(--accent);text-decoration:underline;cursor:pointer;';
      toggleLink.textContent = state.attachToHeader
        ? `or create/attach on ${citeLabel} paragraph`
        : `or attach to ${_formatHeaderLabel(citation)} header`;
      toggleLink.addEventListener('click', () => {
        state.attachToHeader = !state.attachToHeader;
        state.extractedBullet = { html: previewEl.innerHTML, plainText: previewEl.textContent || '' };
        _renderCardContents(cardEl, state);
      });
      addWrap.appendChild(toggleLink);
    }
  }

  cardEl.appendChild(addWrap);
}

export async function _showHoverCardForCitation({ citation, textNode, anchorRect, deps = {} }) {
  if (typeof document === 'undefined' || !citation) return null;
  if (_cardLocked && _cardEl) return _cardState;

  const seq = ++_renderSeq;
  const folderId = _getActiveFolderId();
  const resolved = folderId ? resolveDefaultRefPdfForFolder(folderId) : null;
  const targetPdf = resolved?.pdf || null;
  const truePdfId = resolved?.truePdfId || '';

  if (!_cardEl) {
    _cardEl = document.createElement('div');
    _cardEl.className = 'codal-ref-card';
    _cardEl.setAttribute('role', 'dialog');
    _cardEl.addEventListener('pointerenter', () => {
      if (_hideTimer) { clearTimeout(_hideTimer); _hideTimer = null; }
    });
    _cardEl.addEventListener('pointerleave', () => {
      _scheduleHideCard();
    });
    document.body.appendChild(_cardEl);
  }

  if (!targetPdf || !truePdfId) {
    _cardState = {
      citation,
      textNode,
      folderId,
      targetPdf: null,
      truePdfId: '',
      provision: null,
      pageTexts: [],
      loadingMsg: '',
      anns: [],
      amendment: null,
      showOriginalPdf: false,
      addingBullet: false,
      attachToHeader: false,
    };
    _renderCardContents(_cardEl, _cardState);
    _positionCardNearRect(_cardEl, anchorRect);
    return _cardState;
  }

  const getSyncProvFn = deps.getCachedProvisionIndexSync || getCachedProvisionIndexSync;
  const ensureProvFn = deps.ensurePdfProvisionIndex || ensurePdfProvisionIndex;
  const findAmendFn = deps.findAmendmentForCitationSync || findAmendmentForCitationSync;
  const provMem = getSyncProvFn(truePdfId);
  const syncAnns = _getAnnotationsSyncOrCache(truePdfId);
  const syncAmendment = findAmendFn(truePdfId, citation) || null;

  _cardState = {
    citation,
    textNode,
    folderId,
    targetPdf,
    truePdfId,
    provision: provMem ? (provMem.provisions?.[citation.key] || null) : null,
    pageTexts: provMem?.pages || [],
    loadingMsg: provMem ? '' : 'Loading provision…',
    anns: syncAnns,
    amendment: syncAmendment,
    showOriginalPdf: false,
    addingBullet: false,
    attachToHeader: false,
  };

  _renderCardContents(_cardEl, _cardState);
  _positionCardNearRect(_cardEl, anchorRect);

  // Trigger background cloud annotation refresh at most once per TTL (never block codal text on Supabase)
  const openTrueId = S.curPDF ? canonicalPdfId(S.curPDF, S.pdfs || []) : '';
  const cachedAnnsEntry = _annsCacheByPdf.get(truePdfId);
  const shouldBgRefresh = openTrueId !== truePdfId && !_isCloudAnnsFresh(cachedAnnsEntry);
  if (shouldBgRefresh) {
    _loadAnnotationsForTargetPdf(truePdfId, deps)
      .then(({ anns }) => {
        if (seq !== _renderSeq || !_cardEl || !_cardState || _cardState.truePdfId !== truePdfId) return;
        if (_cardState.addingBullet) return;
        _cardState.anns = anns || [];
        if (_cardState.loadingMsg) return;
        const existingAnnsWrap = _cardEl.querySelector?.('.codal-ref-card__anns');
        if (existingAnnsWrap && existingAnnsWrap.parentNode) {
          existingAnnsWrap.parentNode.replaceChild(_buildAnnsSection(_cardState), existingAnnsWrap);
        } else {
          _renderCardContents(_cardEl, _cardState);
        }
      })
      .catch(() => {});
  }

  if (provMem) {
    return _cardState;
  }

  const provIndex = await ensureProvFn(truePdfId, {
    onProgress: (p) => {
      if (seq !== _renderSeq || !_cardEl || !_cardState) return;
      const msg = p?.message || (p?.totalPages ? `Indexing ${targetPdf.name} (${p.page}/${p.totalPages})…` : 'Loading provision…');
      _cardState.loadingMsg = msg;
      const meta = _cardEl.querySelector?.('.codal-ref-card__meta');
      if (meta) meta.textContent = msg;
    },
  }).catch(() => null);

  if (seq !== _renderSeq || !_cardEl || !_cardState) return null;

  _cardState.loadingMsg = '';
  _cardState.provision = provIndex?.provisions?.[citation.key] || null;
  _cardState.pageTexts = provIndex?.pages || [];
  _cardState.anns = _getAnnotationsSyncOrCache(truePdfId);
  _renderCardContents(_cardEl, _cardState);
  if (!_cardLocked) {
    _positionCardNearRect(_cardEl, anchorRect);
  }
  return _cardState;
}

export async function prewarmCodalRefForFolder(folderId, deps = {}) {
  if (!folderId) return null;
  const resolved = resolveDefaultRefPdfForFolder(folderId);
  const truePdfId = resolved?.truePdfId || '';
  if (!truePdfId) return null;

  // Prime _annsCacheByPdf synchronously from local_anns_<truePdfId> (or S.annotations)
  _getAnnotationsSyncOrCache(truePdfId);

  // Warm provision index from local caches without triggering remote Drive download
  const ensureProvFn = deps.ensurePdfProvisionIndex || ensurePdfProvisionIndex;
  const provPromise = ensureProvFn(truePdfId, { allowRemoteFetch: false })
    .then((provIndex) => {
      const entry = _annsCacheByPdf.get(truePdfId);
      if (entry && provIndex?.pages?.length) {
        _ensureEntryByKey(entry, truePdfId, provIndex.pages);
      }
      return provIndex;
    })
    .catch(() => null);

  // Kick off 1 silent background cloud annotation refresh if stale or unfetched
  const openTrueId = S.curPDF ? canonicalPdfId(S.curPDF, S.pdfs || []) : '';
  const cached = _annsCacheByPdf.get(truePdfId);
  let annsPromise = Promise.resolve(cached ? { anns: cached.anns, byKey: cached.byKey } : { anns: [], byKey: new Map() });
  if (openTrueId !== truePdfId && !_isCloudAnnsFresh(cached)) {
    annsPromise = _loadAnnotationsForTargetPdf(truePdfId, deps).catch(() => null);
  }

  await Promise.all([provPromise, annsPromise]);
  return {
    truePdfId,
    provisionIndex: getCachedProvisionIndexSync(truePdfId),
    annsEntry: _annsCacheByPdf.get(truePdfId) || null,
  };
}

export function _getHoverCardStateForTest() {
  return { cardEl: _cardEl, state: _cardState, locked: _cardLocked };
}

// ─── 5. Pointer Hit-Testing & Initialization ────────────────────────────────

function _getCaretAtPoint(x, y) {
  if (typeof document === 'undefined') return null;
  if (typeof document.caretRangeFromPoint === 'function') {
    const range = document.caretRangeFromPoint(x, y);
    if (range && range.startContainer) {
      return { node: range.startContainer, offset: range.startOffset };
    }
  }
  if (typeof document.caretPositionFromPoint === 'function') {
    const pos = document.caretPositionFromPoint(x, y);
    if (pos && pos.offsetNode) {
      return { node: pos.offsetNode, offset: pos.offset };
    }
  }
  return null;
}

function _hitTestCitationAtPoint(editor, x, y) {
  const caret = _getCaretAtPoint(x, y);
  if (!caret || !caret.node || caret.node.nodeType !== 3) return null;
  if (typeof editor.contains === 'function' && !editor.contains(caret.node)) return null;

  const text = caret.node.textContent || '';
  if (text.length < 4) return null;

  const hits = parseCitationsInText(text);
  for (const hit of hits) {
    if (caret.offset < hit.start || caret.offset > hit.end) continue;
    const range = document.createRange();
    range.setStart(caret.node, hit.start);
    range.setEnd(caret.node, hit.end);
    const rect = range.getBoundingClientRect();
    const PAD = 6;
    if (
      rect &&
      rect.width > 0 &&
      x >= rect.left - PAD &&
      x <= rect.right + PAD &&
      y >= rect.top - PAD &&
      y <= rect.bottom + PAD
    ) {
      return { citation: hit, textNode: caret.node, anchorRect: rect };
    }
  }

  return null;
}

export function initCodalRef() {
  if (_initialized || typeof document === 'undefined') return;
  _initialized = true;

  // Wire Folder Notes Reference PDF Pill click
  document.getElementById('folder-doc-ref-pill')?.addEventListener('click', () => {
    const fold = _getActiveFolderRecord();
    if (!fold) return;
    openRefPdfPickerModal({
      mode: 'folder',
      folderId: fold.id,
      subjectId: fold.subject_id || null,
    });
  });

  const editor = document.getElementById('folder-doc-editor');
  if (editor) {
    editor.addEventListener('pointermove', (e) => {
      if (_cardLocked) return;
      const now = Date.now();
      if (now - _lastPointerMoveTs < POINTER_THROTTLE_MS) return;
      _lastPointerMoveTs = now;

      const hit = _hitTestCitationAtPoint(editor, e.clientX, e.clientY);
      if (!hit) {
        if (_hoverTimer) { clearTimeout(_hoverTimer); _hoverTimer = null; }
        _activeHoverKey = '';
        if (_cardEl && !_cardLocked) _scheduleHideCard();
        return;
      }

      if (_hideTimer) { clearTimeout(_hideTimer); _hideTimer = null; }
      const hoverKey = `${hit.citation.key}|${hit.citation.par || ''}|${hit.citation.start}`;
      if (hoverKey === _activeHoverKey && _cardEl) return;
      _activeHoverKey = hoverKey;

      if (_hoverTimer) clearTimeout(_hoverTimer);
      _hoverTimer = setTimeout(() => {
        _hoverTimer = null;
        _showHoverCardForCitation(hit);
      }, HOVER_INTENT_MS);
    });

    editor.addEventListener('pointerleave', () => {
      if (_hoverTimer) { clearTimeout(_hoverTimer); _hoverTimer = null; }
      _activeHoverKey = '';
      if (_cardEl && !_cardLocked) _scheduleHideCard();
    });

    editor.addEventListener('input', () => {
      if (_inputDebounceTimer) clearTimeout(_inputDebounceTimer);
      _inputDebounceTimer = setTimeout(() => {
        _inputDebounceTimer = null;
        refreshFolderCitationHighlights();
      }, 350);
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && _cardEl && !_cardLocked) {
      closePinnedCodalCard();
    }
  });

  const activeId = _getActiveFolderId();
  if (activeId) {
    updateFolderDocRefPill(activeId);
    refreshFolderCitationHighlights();
  }
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('la:annotations-changed', (e) => {
    const rawPdfId = e?.detail?.pdfId || '';
    const truePdfId = rawPdfId ? canonicalPdfId(rawPdfId, S.pdfs || []) : '';
    if (truePdfId) {
      _annsCacheByPdf.delete(truePdfId);
      _bumpAnnsGen(truePdfId);
    } else {
      _annsCacheByPdf.clear();
      _bumpAnnsGen('');
    }
  });

  window.addEventListener('la:amendments-changed', (e) => {
    if (!_cardEl || !_cardState || !_cardState.truePdfId) return;
    if (_cardState.addingBullet) return;
    const rawPdfId = e?.detail?.pdfId || '';
    const truePdfId = rawPdfId ? canonicalPdfId(rawPdfId, S.pdfs || []) : '';
    if (truePdfId && truePdfId !== _cardState.truePdfId) return;
    _cardState.amendment = findAmendmentForCitationSync(_cardState.truePdfId, _cardState.citation) || null;
    _renderCardContents(_cardEl, _cardState);
  });
}
