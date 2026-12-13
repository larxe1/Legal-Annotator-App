// ═══════════════════════════════════════════════════════════════
// BULK ANNOTATE — UI Controller for Smart Codal Auto-Annotator,
// Folder Auto-Annotate, Fallback Picker, Side-by-Side Compare,
// Run Results Undo, and PDF Duplicate Cleaner (Release 2)
// ═══════════════════════════════════════════════════════════════
import { S } from './state.js';
import { openModal, closeModal, toast, toastError, jumpToPage } from './ui.js';
import { getOcrPageData } from './ocr.js';
import { applySavedColorOrder, normalizeHexColor } from './colors.js';
import { safeStorageGet, safeStorageSet } from './storage.js';
import { db, dbLoadFolderNotes } from './db.js';
import { getCachedPDF } from './pdfcache.js';
import { resolveDefaultRefPdfForFolder } from './codal-ref.js';
import {
  canonicalPdfId,
  computeFolderTopicTag,
  parseNoteSourceMeta,
} from './codal-ref-engine.js';
import {
  convertPastedHtmlToMarkdown,
  parseCodalAnnotations,
  renderCodalMarkdownToHtml,
  buildSectionNotePayloads,
  extractNormalizedPageTokens,
  buildDocumentTextStream,
  matchCodalSectionsToPdf,
  rematchSingleTarget,
  createCanvasTextRatioMeasurer,
  collectFallbackProvisionTargets,
  buildParsedFromSelectedTargets,
  formatDiagnosticDebugText,
  _detectDuplicate,
  findDuplicateGroupsInAnnotations,
} from './bulk-annotate-engine.js';
import {
  createAnnotationBatch,
  undoAnnotationBatch,
  undoSingleBatchItem,
  mergeDuplicateHighlights,
  deleteSingleNoteFromAnn,
  getActiveQuickTag,
  getAnnTags,
  getNoteType,
  getNoteBody,
} from './annotate.js';

const COMBINE_NOTES_STORAGE_KEY = 'la_ba_combine_overview';
const PAGE_EXTRACT_BATCH_SIZE = 15;
const NOTE_CHUNK_SIZE = 150;

/** Session-scoped undo map: truePdfId -> last batchResult */
const _lastBatchByPdfId = new Map();

/** Per-pdfDoc page token cache: WeakMap<pdfDoc, Map<pageNum, { pageData, hadOcr }>> */
const _pageTokensCache = new WeakMap();

/** Cached pdfDoc instances loaded for non-open target PDFs: truePdfId -> pdfDoc */
const _nonOpenPdfDocs = new Map();

let _initialized = false;
let _selectedColor = null;
let _isBusy = false;
let _analyzeRunId = 0;

let _activeTab = 'annotate'; // 'annotate' | 'duplicates'
let _targetPdf = null;
let _targetTruePdfId = '';
let _targetPdfDoc = null;
let _targetAnnotations = [];

let _sourceFolder = null;
let _sourceFolderHtml = '';

let _currentParsed = null;
let _currentStream = null;
let _currentMatchResult = null;
let _currentPdfId = null;
let _currentRange = { pageFrom: 1, pageTo: 1 };

let _fallbackState = null; // { folderMentions, ancestorGroups, targetById, selectedIds }
let _lastRunResult = null; // { batchResult, targetPdfId, targetPdf, undoneIndices }
let _lastDupScan = null;   // { highlightGroups, noteGroups }

// ───────────────────────────────────────────────────────────────
// Helpers: PDF / Target Resolution & Escaping
// ───────────────────────────────────────────────────────────────

function _getOpenTruePdfId() {
  return S.curPDF ? canonicalPdfId(S.curPDF, S.pdfs || []) : '';
}

function _getTruePdfId(pdf = _targetPdf || S.curPDF) {
  return pdf ? canonicalPdfId(pdf, S.pdfs || []) : '';
}

function _isTargetPdfCurrentlyOpen(truePdfId = _targetTruePdfId) {
  const openId = _getOpenTruePdfId();
  return Boolean(truePdfId && openId && openId === truePdfId);
}

function _cssEscape(val) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(String(val ?? ''));
  }
  return String(val ?? '').replace(/["\\]/g, '\\$&');
}

function _escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function _truncateText(str, maxLen = 150) {
  const clean = String(str ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 1).trimEnd() + '…';
}

function _stripHtmlToPlain(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function _getCanonicalLibraryPdfs() {
  const list = Array.isArray(S.pdfs) ? S.pdfs.filter(Boolean) : [];
  const byTrueId = new Map();
  for (const p of list) {
    const tid = canonicalPdfId(p, list);
    if (!tid) continue;
    const prev = byTrueId.get(tid);
    if (!prev || (prev.pdf?.linked_pdf_id && !p.linked_pdf_id)) {
      byTrueId.set(tid, { pdf: p, trueId: tid });
    }
  }
  if (S.curPDF) {
    const openTid = canonicalPdfId(S.curPDF, list);
    if (openTid && !byTrueId.has(openTid)) {
      byTrueId.set(openTid, { pdf: S.curPDF, trueId: openTid });
    }
  }
  if (_targetPdf) {
    const tgtTid = canonicalPdfId(_targetPdf, list);
    if (tgtTid && !byTrueId.has(tgtTid)) {
      byTrueId.set(tgtTid, { pdf: _targetPdf, trueId: tgtTid });
    }
  }
  return Array.from(byTrueId.values()).sort((a, b) =>
    String(a.pdf?.name || '').localeCompare(String(b.pdf?.name || ''))
  );
}

function _findPdfByTrueId(truePdfId) {
  if (!truePdfId) return null;
  const canonicals = _getCanonicalLibraryPdfs();
  const hit = canonicals.find(c => c.trueId === truePdfId);
  if (hit) return hit.pdf;
  if (_targetPdf && _getTruePdfId(_targetPdf) === truePdfId) return _targetPdf;
  if (S.curPDF && _getOpenTruePdfId() === truePdfId) return S.curPDF;
  return null;
}

function _populateTargetPdfSelect(selectedTrueId = _targetTruePdfId) {
  const selectEl = document.getElementById('ba-target-pdf-select');
  if (!selectEl) return;

  const canonicals = _getCanonicalLibraryPdfs();
  const optsHtml = [];
  if (!selectedTrueId) {
    optsHtml.push('<option value="">— Select Target PDF —</option>');
  }
  for (const { pdf, trueId } of canonicals) {
    const sel = trueId === selectedTrueId ? ' selected' : '';
    const openTag = trueId === _getOpenTruePdfId() ? ' (Open)' : '';
    optsHtml.push(`<option value="${_escHtml(trueId)}"${sel}>${_escHtml((pdf.name || trueId) + openTag)}</option>`);
  }
  selectEl.innerHTML = optsHtml.join('');
  if (selectedTrueId) {
    selectEl.value = selectedTrueId;
  }
}

function _updateModalSubtitle() {
  const subEl = document.getElementById('ba-modal-sub');
  if (!subEl) return;
  if (!_targetPdf || !_targetTruePdfId) {
    subEl.textContent = _sourceFolder
      ? `Select a Target PDF for "${_sourceFolder.name || 'Folder'}"`
      : 'No PDF selected';
    return;
  }
  const pdfName = _targetPdf.name || 'Target PDF';
  if (_isTargetPdfCurrentlyOpen(_targetTruePdfId)) {
    const curPg = S.curPage || 1;
    const totalPg = S.totalPages || S.pdfDoc?.numPages || '?';
    subEl.textContent = `${pdfName} · Page ${curPg} of ${totalPg}`;
  } else {
    const totalPg = _targetPdfDoc?.numPages || null;
    subEl.textContent = totalPg
      ? `${pdfName} (${totalPg} pages · Background target)`
      : `${pdfName} (Background target)`;
  }
}

function _updateSourceFolderBadge() {
  const badgeEl = document.getElementById('ba-source-folder-badge');
  if (!badgeEl) return;
  if (_sourceFolder) {
    const topic = computeFolderTopicTag(_sourceFolder.id, S.folders || []) || _sourceFolder.name || 'Folder Note';
    badgeEl.textContent = `Source: ${topic}`;
    badgeEl.hidden = false;
  } else {
    badgeEl.textContent = '';
    badgeEl.hidden = true;
  }
}

async function _ensureTargetPdfDoc(targetPdf = _targetPdf, truePdfId = _targetTruePdfId, { overridePdfDoc = null } = {}) {
  if (overridePdfDoc) {
    _targetPdfDoc = overridePdfDoc;
    return overridePdfDoc;
  }
  if (!truePdfId) return null;

  if (_isTargetPdfCurrentlyOpen(truePdfId) && S.pdfDoc) {
    _targetPdfDoc = S.pdfDoc;
    return S.pdfDoc;
  }

  if (_targetPdfDoc && _targetTruePdfId === truePdfId) {
    return _targetPdfDoc;
  }

  if (_nonOpenPdfDocs.has(truePdfId)) {
    _targetPdfDoc = _nonOpenPdfDocs.get(truePdfId);
    return _targetPdfDoc;
  }

  const pdfObj = targetPdf || _findPdfByTrueId(truePdfId);
  const driveId = pdfObj?.drive_file_id || (S.pdfs || []).find(p => p && p.id === truePdfId)?.drive_file_id;
  if (!driveId || typeof globalThis.pdfjsLib === 'undefined') {
    return null;
  }

  let data = (S.pdfCache && S.pdfCache[driveId]) || (await getCachedPDF(driveId).catch(() => null));
  if (!data) {
    _setProgress(`Loading ${pdfObj?.name || 'target PDF'} from library…`);
    const { driveFetchPDF } = await import('./drive.js');
    data = await driveFetchPDF(driveId, null, pdfObj?.name || '').catch(() => null);
  }
  if (!data) return null;

  const bytes = data instanceof Uint8Array
    ? data
    : data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : typeof data.arrayBuffer === 'function'
        ? new Uint8Array(await data.arrayBuffer())
        : null;
  if (!bytes) return null;

  const doc = await globalThis.pdfjsLib.getDocument({ data: bytes.slice(0) }).promise;
  _nonOpenPdfDocs.set(truePdfId, doc);
  _targetPdfDoc = doc;
  return doc;
}

function _readLocalAnnotationsFallback(truePdfId) {
  if (!truePdfId) return [];
  try {
    const raw = safeStorageGet(`local_anns_${truePdfId}`, '');
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function _ensureTargetAnnotations(truePdfId = _targetTruePdfId, { overrideAnnotations = null, forceRefresh = false } = {}) {
  if (Array.isArray(overrideAnnotations)) {
    _targetAnnotations = overrideAnnotations;
    return _targetAnnotations;
  }
  if (!truePdfId) {
    _targetAnnotations = [];
    return _targetAnnotations;
  }

  // Open PDF shares live S.annotations directly
  if (_isTargetPdfCurrentlyOpen(truePdfId) && Array.isArray(S.annotations)) {
    _targetAnnotations = S.annotations;
    return _targetAnnotations;
  }

  if (!forceRefresh && _targetTruePdfId === truePdfId && Array.isArray(_targetAnnotations) && _targetAnnotations._loadedForPdfId === truePdfId) {
    return _targetAnnotations;
  }

  // Non-open PDF: fetch from Supabase without mutating S.annotations, with local cache fallback
  let loaded = null;
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new Error('OFFLINE');
    }
    if (!db || typeof db.from !== 'function') {
      throw new Error('NO_DB');
    }
    const { data: anns, error: annErr } = await db
      .from('annotations')
      .select('*')
      .eq('pdf_file_id', truePdfId)
      .order('created_at');
    if (annErr) throw annErr;

    const ids = (anns || []).map(a => a.id).filter(Boolean);
    const notes = [];
    for (let i = 0; i < ids.length; i += NOTE_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + NOTE_CHUNK_SIZE);
      const { data: nd, error: noteErr } = await db
        .from('annotation_notes')
        .select('*')
        .in('annotation_id', chunk)
        .order('order_index');
      if (noteErr) throw noteErr;
      if (Array.isArray(nd) && nd.length) notes.push(...nd);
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

    loaded = (anns || []).map(a => ({
      ...a,
      notes: notesByAnnId.get(a.id) || [],
    }));
    // If cloud mock returned empty while local cache has data and DB is offline/mock, preserve local fallback only on error;
    // when cloud succeeded with real rows, persist locally.
    if (loaded.length > 0) {
      safeStorageSet(`local_anns_${truePdfId}`, JSON.stringify(loaded), loaded);
    } else {
      const localCopy = _readLocalAnnotationsFallback(truePdfId);
      if (localCopy.length > 0 && typeof window !== 'undefined' && window.APP_CONFIG?.SUPABASE_URL === 'https://mock.supabase.co') {
        loaded = localCopy;
      }
    }
  } catch {
    loaded = _readLocalAnnotationsFallback(truePdfId);
    if (!loaded.length) {
      try {
        const offMod = await import('./offline.js');
        const rec = await offMod.getOfflineRecord?.(truePdfId);
        if (Array.isArray(rec?.annotations)) {
          loaded = rec.annotations;
        }
      } catch {}
    }
  }

  _targetAnnotations = Array.isArray(loaded) ? loaded : [];
  _targetAnnotations._loadedForPdfId = truePdfId;
  return _targetAnnotations;
}

function _getActiveTagToApply() {
  const cb = document.getElementById('ba-apply-tag');
  if (cb && !cb.checked) return null;
  const inputEl = document.getElementById('ba-tag-input');
  const fromInput = (inputEl?.value || '').trim();
  if (fromInput) return fromInput;
  const activeQuick = (getActiveQuickTag() || '').trim();
  return activeQuick || null;
}

function _isCombineNotesEnabled() {
  return Boolean(document.getElementById('ba-combine-notes')?.checked);
}

function _isItemEligibleForInsert(item) {
  if (!item || !item._checked) return false;
  if (item.isDuplicate) {
    if (item.duplicateAction === 'skip') return false;
    if (item.duplicateAction === 'append' || item.duplicateAction === 'replace') {
      return Boolean(item.existingAnnId);
    }
    return Array.isArray(item.rects) && item.rects.length > 0;
  }
  return item.status !== 'unmatched' && Array.isArray(item.rects) && item.rects.length > 0;
}

function _computeDefaultChecked(item) {
  if (!item || item.status === 'unmatched') return false;
  if (!Array.isArray(item.rects) || item.rects.length === 0) return false;
  if (item.isDuplicate) {
    return item.duplicateAction === 'append' || item.duplicateAction === 'replace' || item.duplicateAction === 'create';
  }
  return true;
}

function _syncHeaderNotesHtml() {
  if (!_currentMatchResult?.sections) return;
  const combineOverviewAndPermutations = _isCombineNotesEnabled();
  for (const secEntry of _currentMatchResult.sections) {
    if (secEntry.headerMatch && secEntry.section) {
      secEntry.headerMatch.notesHtml = buildSectionNotePayloads(secEntry.section, {
        combineOverviewAndPermutations,
      });
    }
  }
}

function _hasRenderableHeader(secEntry) {
  if (!secEntry?.headerMatch) return false;
  if (secEntry.section?.omitEmptyHeader) return false;
  return Boolean(
    secEntry.headerMatch.targetText ||
    secEntry.section?.sectionHeading ||
    secEntry.section?.headerAnchorCandidates?.length
  );
}

function _recomputeStats(matchResult) {
  const stats = { total: 0, matched: 0, fuzzy: 0, duplicate: 0, unmatched: 0 };
  if (!matchResult?.sections) return stats;
  for (const sec of matchResult.sections) {
    const items = [
      ...(_hasRenderableHeader(sec) ? [sec.headerMatch] : []),
      ...(sec.paragraphMatches || []),
      ...(sec.phraseMatches || []),
    ].filter(Boolean);
    for (const item of items) {
      stats.total++;
      if (item.status === 'unmatched') {
        stats.unmatched++;
      } else if (item.isDuplicate) {
        stats.duplicate++;
      } else if (item.status === 'fuzzy') {
        stats.fuzzy++;
      } else {
        stats.matched++;
      }
    }
  }
  matchResult.stats = stats;
  return stats;
}

function _allMatchItems() {
  if (!_currentMatchResult?.sections) return [];
  const out = [];
  for (const secEntry of _currentMatchResult.sections) {
    if (_hasRenderableHeader(secEntry)) {
      out.push({ secEntry, item: secEntry.headerMatch });
    }
    for (const par of secEntry.paragraphMatches || []) {
      out.push({ secEntry, item: par });
    }
    for (const pm of secEntry.phraseMatches || []) {
      out.push({ secEntry, item: pm });
    }
  }
  return out;
}

function _findItemEntryByKey(key) {
  for (const pair of _allMatchItems()) {
    if (pair.item.key === key) return pair;
  }
  return null;
}

function _setProgress(text, { isError = false, visible = true } = {}) {
  const el = document.getElementById('ba-progress');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('ba-hidden', !visible || !text);
  el.classList.toggle('ba-progress--error', Boolean(isError));
}

function _setBusy(busy) {
  _isBusy = Boolean(busy);
  const analyzeBtn = document.getElementById('ba-btn-analyze');
  const clearBtn = document.getElementById('ba-btn-clear');
  const undoBtn = document.getElementById('ba-btn-undo');
  const insertBtn = document.getElementById('ba-btn-insert');
  const dupScanBtn = document.getElementById('ba-dup-scan-btn');
  if (analyzeBtn) analyzeBtn.disabled = _isBusy;
  if (clearBtn) clearBtn.disabled = _isBusy;
  if (undoBtn) undoBtn.disabled = _isBusy;
  if (dupScanBtn) dupScanBtn.disabled = _isBusy;
  if (insertBtn) {
    if (_isBusy) insertBtn.disabled = true;
    else _updateInsertButton();
  }
}

function _updateInsertButton() {
  const btn = document.getElementById('ba-btn-insert');
  if (!btn) return;
  const count = _allMatchItems().filter(({ item }) => _isItemEligibleForInsert(item)).length;
  btn.textContent = `Insert Selected (${count})`;
  btn.disabled = _isBusy || _activeTab !== 'annotate' || count === 0;
  btn.classList.toggle('ba-hidden', _activeTab !== 'annotate');
}

function _updateUndoVisibility() {
  const undoBtn = document.getElementById('ba-btn-undo');
  if (!undoBtn) return;
  const trueId = _targetTruePdfId || _getOpenTruePdfId();
  const hasBatch = Boolean(trueId && _lastBatchByPdfId.has(trueId));
  undoBtn.classList.toggle('ba-hidden', !hasBatch);
}

function _updateTagOption(defaultTag = null) {
  const wrap = document.getElementById('ba-apply-tag-wrap');
  const checkbox = document.getElementById('ba-apply-tag');
  const nameEl = document.getElementById('ba-apply-tag-name');
  const inputEl = document.getElementById('ba-tag-input');
  if (!wrap) return;

  const resolvedTag = String(
    defaultTag !== null && defaultTag !== undefined
      ? defaultTag
      : (getActiveQuickTag() || '')
  ).trim();

  if (resolvedTag) {
    if (nameEl) nameEl.textContent = resolvedTag;
    if (inputEl) inputEl.value = resolvedTag;
    if (checkbox) checkbox.checked = true;
    wrap.classList.remove('ba-hidden');
  } else {
    if (nameEl) nameEl.textContent = '';
    if (inputEl) inputEl.value = '';
    if (checkbox) checkbox.checked = false;
    // Keep editable input accessible when `#ba-tag-input` exists in DOM
    if (inputEl) {
      wrap.classList.remove('ba-hidden');
    } else {
      wrap.classList.add('ba-hidden');
    }
  }
}

function _renderColorSelector() {
  const container = document.getElementById('ba-colors');
  if (!container) return;

  const rawCats = Array.isArray(S.colorCats) && S.colorCats.length
    ? [...S.colorCats]
    : [{ id: 'default', name: 'Gold', hex_color: S.activeColor || '#c9a84c' }];
  applySavedColorOrder(rawCats);

  const fallbackHex = normalizeHexColor(S.activeColor) || normalizeHexColor(rawCats[0]?.hex_color) || '#c9a84c';
  const hasSelected = rawCats.some(c => normalizeHexColor(c.hex_color) === normalizeHexColor(_selectedColor));
  if (!hasSelected) {
    _selectedColor = fallbackHex;
  }

  container.innerHTML = '';
  for (const cat of rawCats) {
    const norm = normalizeHexColor(cat.hex_color) || cat.hex_color || '#c9a84c';
    const dot = document.createElement('button');
    dot.type = 'button';
    dot.className = 'cdot' + (norm === normalizeHexColor(_selectedColor) ? ' sel' : '');
    dot.dataset.color = norm;
    dot.style.background = norm;
    dot.title = cat.name || norm;
    dot.setAttribute('aria-label', cat.name || norm);
    dot.setAttribute('aria-checked', norm === normalizeHexColor(_selectedColor) ? 'true' : 'false');
    dot.setAttribute('role', 'radio');
    dot.addEventListener('click', () => {
      _selectedColor = norm;
      container.querySelectorAll('.cdot').forEach(el => {
        const active = el === dot;
        el.classList.toggle('sel', active);
        el.setAttribute('aria-checked', active ? 'true' : 'false');
      });
    });
    container.appendChild(dot);
  }
}

function _getTargetTotalPages() {
  if (_isTargetPdfCurrentlyOpen(_targetTruePdfId)) {
    return Math.max(1, S.totalPages || S.pdfDoc?.numPages || 1);
  }
  return Math.max(1, _targetPdfDoc?.numPages || 1);
}

function _syncScopeUi() {
  const scopeEl = document.getElementById('ba-scope');
  const rangeWrap = document.getElementById('ba-custom-range');
  const fromEl = document.getElementById('ba-page-from');
  const toEl = document.getElementById('ba-page-to');
  if (!scopeEl || !rangeWrap) return;

  const isCustom = scopeEl.value === 'custom';
  rangeWrap.classList.toggle('ba-hidden', !isCustom);

  const totalPages = _getTargetTotalPages();
  if (fromEl) {
    fromEl.max = String(totalPages);
    if (!fromEl.value || Number(fromEl.value) < 1) fromEl.value = '1';
  }
  if (toEl) {
    toEl.max = String(totalPages);
    if (!toEl.value || Number(toEl.value) < 1 || Number(toEl.value) > totalPages) {
      toEl.value = String(totalPages);
    }
  }
}

function _resolveSearchPageRange(pdfDoc = _targetPdfDoc) {
  const totalPages = Math.max(1, pdfDoc?.numPages || (_isTargetPdfCurrentlyOpen() ? S.totalPages : 1) || 1);
  const curPage = _isTargetPdfCurrentlyOpen()
    ? Math.min(totalPages, Math.max(1, S.curPage || 1))
    : 1;
  const scope = document.getElementById('ba-scope')?.value || 'smart';

  if (scope === 'nearby') {
    return {
      pageFrom: Math.max(1, curPage - 15),
      pageTo: Math.min(totalPages, curPage + 15),
    };
  }
  if (scope === 'custom') {
    const rawFrom = parseInt(document.getElementById('ba-page-from')?.value || '1', 10);
    const rawTo = parseInt(document.getElementById('ba-page-to')?.value || String(totalPages), 10);
    let pageFrom = Number.isFinite(rawFrom) ? Math.min(totalPages, Math.max(1, rawFrom)) : 1;
    let pageTo = Number.isFinite(rawTo) ? Math.min(totalPages, Math.max(1, rawTo)) : totalPages;
    if (pageFrom > pageTo) [pageFrom, pageTo] = [pageTo, pageFrom];
    return { pageFrom, pageTo };
  }
  return { pageFrom: 1, pageTo: totalPages };
}

async function _copyTextToClipboard(text) {
  if (!text) return false;
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select?.();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    }
  } catch {}
  return false;
}

// ───────────────────────────────────────────────────────────────
// Tab Switching (#ba-tab-annotate / #ba-tab-duplicates)
// ───────────────────────────────────────────────────────────────

function _setActiveTab(tabName) {
  _activeTab = tabName === 'duplicates' ? 'duplicates' : 'annotate';
  const tabAnn = document.getElementById('ba-tab-annotate');
  const tabDup = document.getElementById('ba-tab-duplicates');
  const viewAnn = document.getElementById('ba-annotate-view');
  const viewDup = document.getElementById('ba-duplicates-view');

  const isDup = _activeTab === 'duplicates';
  tabAnn?.classList.toggle('active', !isDup);
  tabAnn?.setAttribute('aria-selected', isDup ? 'false' : 'true');
  tabDup?.classList.toggle('active', isDup);
  tabDup?.setAttribute('aria-selected', isDup ? 'true' : 'false');

  if (viewAnn) viewAnn.hidden = isDup;
  if (viewDup) viewDup.hidden = !isDup;
  _updateInsertButton();
}

// ───────────────────────────────────────────────────────────────
// Preview, Diagnostics, Compare, Fallback Picker & Run Results UI
// ───────────────────────────────────────────────────────────────

function _getStatusBadgeInfo(item) {
  if (item.status === 'unmatched') {
    return { text: 'Not Found', cls: 'ba-pill--miss' };
  }
  const pgLabel = item.page ? `Page ${item.page}` : 'Page ?';
  if (item.isDuplicate) {
    const reasonSuffix = item.duplicateReason === 'cross_folder'
      ? ' · Shared (Append)'
      : item.duplicateReason === 'same_folder'
        ? ' · Same Folder'
        : '';
    return { text: `${pgLabel} • Already Highlighted${reasonSuffix}`, cls: 'ba-pill--dup' };
  }
  if (item.status === 'fuzzy') {
    const pct = Math.round((item.confidence || 0) * 100);
    return { text: `${pgLabel} • ${pct}% Fuzzy`, cls: 'ba-pill--fuzzy' };
  }
  return { text: `${pgLabel} • Exact`, cls: 'ba-pill--exact' };
}

function _buildNotePreviewHtml(item) {
  const notes = Array.isArray(item?.notesHtml) ? item.notesHtml.filter(Boolean) : [];
  if (notes.length > 0) {
    return notes.join('<hr class="ba-note-sep">');
  }
  if (item?.fallbackMarkdown) {
    const rendered = renderCodalMarkdownToHtml(item.fallbackMarkdown);
    if (rendered) return rendered;
  }
  return '<p class="ba-hint">No note commentary attached to this item.</p>';
}

function _buildComparePanelHtml(item) {
  const keyEsc = _escHtml(item.key);
  const existingAnn = item.existingAnnId
    ? (_targetAnnotations || []).find(a => String(a?.id) === String(item.existingAnnId))
    : null;
  const existingNotes = Array.isArray(existingAnn?.notes) ? existingAnn.notes.filter(Boolean) : [];
  const existingPage = existingAnn?.page || item.page || '?';

  const leftCardsHtml = existingNotes.length
    ? existingNotes.map(n => {
        const meta = parseNoteSourceMeta(n.note_html || '');
        const isCase = getNoteType(n) === 'case';
        const topicChip = meta.topic
          ? `<span class="ba-pill ba-pill--dup">${_escHtml(meta.topic)}</span>`
          : '';
        const typeChip = isCase
          ? '<span class="ba-pill ba-pill--fuzzy">Case Summary</span>'
          : '';
        const bodyHtml = getNoteBody(n) || '<span class="ba-hint">(Empty note)</span>';
        return `
          <div class="ba-compare-note-card" data-note-id="${_escHtml(n.id)}">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px;">
              <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;">${typeChip}${topicChip}</div>
              <button type="button" class="ba-compare-note-del" data-ba-act="del-existing-note" data-ba-key="${keyEsc}" data-ann-id="${_escHtml(existingAnn.id)}" data-note-id="${_escHtml(n.id)}" title="Delete this existing note">×</button>
            </div>
            <div class="ba-compare-note-body">${bodyHtml}</div>
          </div>
        `;
      }).join('')
    : '<div class="ba-hint">No existing notes attached to this highlight.</div>';

  const incomingTag = _getActiveTagToApply();
  const incomingTagChip = incomingTag
    ? ` <span class="ba-pill ba-pill--exact">${_escHtml(incomingTag)}</span>`
    : '';

  return `
    <div class="ba-compare-grid" data-ba-compare-key="${keyEsc}">
      <div class="ba-compare-col">
        <div class="ba-compare-col-hd">Existing on p. ${_escHtml(existingPage)} (${existingNotes.length})</div>
        ${leftCardsHtml}
      </div>
      <div class="ba-compare-col">
        <div class="ba-compare-col-hd">New Incoming${incomingTagChip}</div>
        <div class="ba-compare-note-card">${_buildNotePreviewHtml(item)}</div>
      </div>
    </div>
  `;
}

function _renderSummary() {
  const summaryEl = document.getElementById('ba-summary');
  if (!summaryEl) return;
  if (!_currentMatchResult) {
    summaryEl.innerHTML = '';
    summaryEl.classList.add('ba-hidden');
    return;
  }
  const stats = _recomputeStats(_currentMatchResult);
  const issueCount = (stats.fuzzy || 0) + (stats.unmatched || 0);
  const copyIssuesBtn = issueCount > 0
    ? `<button type="button" class="ba-mini-btn" data-ba-act="copy-all-issues">Copy All Issues (${issueCount})</button>`
    : '';

  summaryEl.classList.remove('ba-hidden');
  summaryEl.innerHTML = `
    <div class="ba-summary-counts">
      <span class="ba-pill ba-pill--exact">Exact: ${_escHtml(stats.matched)}</span>
      <span class="ba-pill ba-pill--fuzzy">Fuzzy: ${_escHtml(stats.fuzzy)}</span>
      <span class="ba-pill ba-pill--dup">Already Highlighted: ${_escHtml(stats.duplicate)}</span>
      <span class="ba-pill ba-pill--miss">Not Found: ${_escHtml(stats.unmatched)}</span>
    </div>
    <div class="ba-summary-acts">
      ${copyIssuesBtn}
      <button type="button" class="ba-mini-btn" data-ba-act="select-matched">Select All Matched</button>
      <button type="button" class="ba-mini-btn" data-ba-act="uncheck-all">Uncheck All</button>
    </div>
  `;
}

function _renderItemRowHtml(item) {
  const keyEsc = _escHtml(item.key);
  const statusInfo = _getStatusBadgeInfo(item);
  const isHeader = item.kind === 'header';
  const kindLabel = item.label || (isHeader ? 'Section Header' : item.kind === 'paragraph' ? 'Paragraph' : 'Phrase');
  const noteCount = Array.isArray(item.notesHtml) ? item.notesHtml.filter(Boolean).length : 0;
  const checkedAttr = item._checked ? 'checked' : '';
  const canUseExisting = Boolean(
    item.isDuplicate &&
    (item.duplicateAction === 'append' || item.duplicateAction === 'replace') &&
    item.existingAnnId
  );
  const disabledCheck = (item.status === 'unmatched' || (!item.rects?.length && !canUseExisting))
    ? 'disabled'
    : '';
  const snippet = _truncateText(item.targetText || '', 170);
  const matchedSnippet = item.matchedText && item.matchedText !== item.targetText
    ? _truncateText(item.matchedText, 160)
    : '';

  const replaceLabel = (item.sameFolderNoteCount || 0) > 0
    ? "Replace This Folder's Notes"
    : 'Replace Legacy Notes';

  const dupSelectHtml = item.isDuplicate ? `
    <select class="ba-dup-select" data-ba-key="${keyEsc}" aria-label="Duplicate handling">
      <option value="skip"${item.duplicateAction === 'skip' ? ' selected' : ''}>Skip</option>
      <option value="append"${item.duplicateAction === 'append' ? ' selected' : ''}>Append Both (+ Add Tag)</option>
      <option value="replace"${item.duplicateAction === 'replace' ? ' selected' : ''}>${_escHtml(replaceLabel)}</option>
      <option value="create"${item.duplicateAction === 'create' ? ' selected' : ''}>Create Separate</option>
    </select>
  ` : '';

  const pageBtnHtml = item.page ? `
    <button type="button" class="ba-mini-btn" data-ba-act="jump-page" data-page="${_escHtml(item.page)}">Page ${_escHtml(item.page)}</button>
  ` : '';

  const compareOpen = Boolean(item._compareOpen);
  const compareHighlight = item.duplicateReason === 'same_folder' || item.duplicateReason === 'similar_note';
  const compareBtnHtml = item.isDuplicate ? `
    <button type="button" class="ba-mini-btn${compareHighlight ? ' ba-mini-btn--accent' : ''}" data-ba-act="toggle-compare" data-ba-key="${keyEsc}">
      ${compareOpen ? 'Hide Compare' : 'Compare'}
    </button>
  ` : '';

  const showDiagnostic = (item.status === 'fuzzy' || item.status === 'unmatched') && item.diagnostic?.reason;
  const diagnosticHtml = showDiagnostic ? `
    <div class="ba-diag-reason" data-diag-code="${_escHtml(item.diagnostic.code || '')}">
      <span>${_escHtml(item.diagnostic.reason)}</span>
      <button type="button" class="ba-mini-btn" data-ba-act="copy-debug" data-ba-key="${keyEsc}">Copy Debug</button>
    </div>
  ` : '';

  const previewOpen = Boolean(item._previewOpen);
  const editOpen = Boolean(item._editOpen);

  return `
    <div class="ba-item-row" data-ba-key="${keyEsc}">
      <div class="ba-item-top">
        <input type="checkbox" class="ba-item-check" data-ba-key="${keyEsc}" ${checkedAttr} ${disabledCheck} aria-label="Select ${_escHtml(kindLabel)}">
        <div class="ba-item-main">
          <div class="ba-item-badges">
            <span class="ba-kind-badge${isHeader ? '' : ' ba-kind-badge--phrase'}">${_escHtml(kindLabel)}</span>
            <span class="ba-pill ${statusInfo.cls}">${_escHtml(statusInfo.text)}</span>
            ${dupSelectHtml}
          </div>
          <div class="ba-target-snippet">${_escHtml(snippet)}</div>
          ${matchedSnippet ? `<div class="ba-matched-snippet">Matched: ${_escHtml(matchedSnippet)}</div>` : ''}
          ${diagnosticHtml}
          <div class="ba-item-actions">
            <button type="button" class="ba-mini-btn" data-ba-act="edit" data-ba-key="${keyEsc}">${editOpen ? 'Close Edit' : 'Edit'}</button>
            <button type="button" class="ba-mini-btn" data-ba-act="toggle-preview" data-ba-key="${keyEsc}">
              ${previewOpen ? 'Hide Note' : `Preview Note (${noteCount})`}
            </button>
            ${compareBtnHtml}
            ${pageBtnHtml}
          </div>
          <div class="ba-edit-row${editOpen ? '' : ' ba-hidden'}">
            <input type="text" class="ba-edit-input" data-ba-key="${keyEsc}" value="${_escHtml(item.targetText || '')}" aria-label="Edit target phrase">
            <button type="button" class="ba-mini-btn" data-ba-act="rematch" data-ba-key="${keyEsc}">Re-match</button>
          </div>
          ${compareOpen && item.isDuplicate ? _buildComparePanelHtml(item) : ''}
          ${previewOpen ? `<div class="ba-note-preview">${_buildNotePreviewHtml(item)}</div>` : ''}
        </div>
      </div>
    </div>
  `;
}

function _renderPreviewList() {
  const listEl = document.getElementById('ba-preview-list');
  if (!listEl) return;

  if (!_currentMatchResult) {
    listEl.innerHTML = '';
    _renderSummary();
    _updateInsertButton();
    return;
  }

  const sections = _currentMatchResult.sections || [];
  if (!sections.length) {
    listEl.innerHTML = '<div class="ba-empty-state">No codal sections or phrase annotations were detected in the text.</div>';
    _renderSummary();
    _updateInsertButton();
    return;
  }

  listEl.innerHTML = sections.map((secEntry, idx) => {
    const sec = secEntry.section || {};
    const items = [
      ...(_hasRenderableHeader(secEntry) ? [secEntry.headerMatch] : []),
      ...(secEntry.paragraphMatches || []),
      ...(secEntry.phraseMatches || []),
    ].filter(Boolean);
    if (!items.length) return '';

    const title = sec.sectionHeading || sec.sectionTitle || (sections.length === 1 ? 'Matched Targets' : `Section ${idx + 1}`);
    const matchedCount = items.filter(it => it.status !== 'unmatched').length;

    return `
      <div class="ba-sec-card">
        <div class="ba-sec-hd">
          <div class="ba-sec-title">${_escHtml(title)}</div>
          <div class="ba-sec-meta">${_escHtml(matchedCount)}/${_escHtml(items.length)} matched</div>
        </div>
        <div class="ba-items-wrap">
          ${items.map(_renderItemRowHtml).join('')}
        </div>
      </div>
    `;
  }).join('');

  _renderSummary();
  _updateInsertButton();
}

function _rerenderSingleRow(key) {
  const pair = _findItemEntryByKey(key);
  const listEl = document.getElementById('ba-preview-list');
  const rowEl = listEl?.querySelector?.(`.ba-item-row[data-ba-key="${_cssEscape(key)}"]`)
    || document.querySelector?.(`.ba-item-row[data-ba-key="${_cssEscape(key)}"]`);
  if (!pair || !rowEl) {
    _renderPreviewList();
    return;
  }
  const wrapper = document.createElement('div');
  wrapper.innerHTML = _renderItemRowHtml(pair.item).trim();
  const nextRow = wrapper.firstElementChild;
  if (nextRow && typeof rowEl.replaceWith === 'function') {
    rowEl.replaceWith(nextRow);
  } else {
    _renderPreviewList();
    return;
  }
  _renderSummary();
  _updateInsertButton();
}

function _hideFallbackPicker() {
  _fallbackState = null;
  const el = document.getElementById('ba-fallback-picker');
  if (el) {
    el.innerHTML = '';
    el.hidden = true;
  }
}

async function _loadAncestorFoldersForFallback(folder) {
  if (!folder || !folder.parent_folder_id || !Array.isArray(S.folders)) return [];
  const byId = new Map();
  for (const f of S.folders) {
    if (f && f.id) byId.set(f.id, f);
  }
  const ancestors = [];
  const visited = new Set([folder.id]);
  let currId = folder.parent_folder_id;

  while (currId && !visited.has(currId) && ancestors.length < 6) {
    visited.add(currId);
    const anc = byId.get(currId);
    if (!anc) break;
    let html = anc.notes;
    if (html === undefined) {
      html = await dbLoadFolderNotes(anc.id, { onlyIfUnloaded: true }).catch(() => '');
    }
    ancestors.push({
      id: anc.id,
      name: anc.name || 'Parent Folder',
      html: html || '',
    });
    currId = anc.parent_folder_id || null;
  }
  return ancestors;
}

function _renderFallbackPicker(collected) {
  const el = document.getElementById('ba-fallback-picker');
  if (!el) return;

  const targetById = new Map();
  const register = (t, prefix) => {
    const uid = `${prefix}:${t.id}`;
    targetById.set(uid, t);
    return uid;
  };

  const folderChips = (collected.folderMentions || []).map(m => {
    const uid = register(m, 'folder');
    const cnt = m.count > 1 ? ` (${m.count})` : '';
    return `
      <label class="ba-fallback-chip" title="${_escHtml(m.snippet || m.label)}">
        <input type="checkbox" class="ba-fallback-cb" data-fb-uid="${_escHtml(uid)}">
        <span>${_escHtml(m.label + cnt)}</span>
      </label>
    `;
  }).join('');

  const ancestorSections = (collected.ancestorGroups || []).map((grp, gIdx) => {
    const chips = (grp.mentions || []).map(m => {
      const uid = register(m, `anc-${gIdx}`);
      return `
        <label class="ba-fallback-chip" title="${_escHtml(m.snippet || m.label)}">
          <input type="checkbox" class="ba-fallback-cb" data-fb-uid="${_escHtml(uid)}">
          <span>${_escHtml(m.label)}</span>
        </label>
      `;
    }).join('');
    if (!chips) return '';
    return `
      <div class="ba-fallback-group">
        <div class="ba-fallback-group-title">From "${_escHtml(grp.folderName)}"</div>
        <div class="ba-fallback-chips">${chips}</div>
      </div>
    `;
  }).join('');

  _fallbackState = {
    folderMentions: collected.folderMentions || [],
    ancestorGroups: collected.ancestorGroups || [],
    targetById,
    selectedUids: new Set(),
  };

  el.innerHTML = `
    <div class="ba-fallback-hd">No provision header detected — choose where this note should go</div>
    ${folderChips ? `
      <div class="ba-fallback-group">
        <div class="ba-fallback-group-title">Mentioned in this folder</div>
        <div class="ba-fallback-chips">${folderChips}</div>
      </div>
    ` : ''}
    ${ancestorSections}
    <div class="ba-fallback-manual">
      <input type="text" id="ba-fallback-manual-input" class="ba-edit-input" placeholder="Or enter provision/phrase (e.g. Art. 2205(2), Art. 2219)" aria-label="Manual target provision or phrase">
      <button type="button" class="btn-gold" data-ba-fb="apply">Match Selected Targets</button>
    </div>
  `;
  el.hidden = false;
}

function _hideRunResults() {
  _lastRunResult = null;
  const el = document.getElementById('ba-run-results');
  if (el) {
    el.innerHTML = '';
    el.hidden = true;
  }
}

function _renderRunResults() {
  const el = document.getElementById('ba-run-results');
  if (!el) return;
  if (!_lastRunResult?.batchResult) {
    el.innerHTML = '';
    el.hidden = true;
    return;
  }

  const { batchResult, targetPdf, undoneIndices } = _lastRunResult;
  const items = Array.isArray(batchResult.itemResults) ? batchResult.itemResults : [];
  const createdCount = batchResult.createdAnnIds?.length || 0;
  const noteCount = batchResult.totalNotesCreated || 0;
  const pdfName = targetPdf?.name || 'Target PDF';

  const rowsHtml = items.map((itemRes, idx) => {
    const isUndone = undoneIndices.has(idx);
    const actBadge = itemRes.action === 'replace'
      ? 'Replaced'
      : itemRes.action === 'append'
        ? 'Appended'
        : 'Created';
    const actCls = itemRes.action === 'replace'
      ? 'ba-pill--fuzzy'
      : itemRes.action === 'append'
        ? 'ba-pill--dup'
        : 'ba-pill--exact';
    const pageNum = itemRes.page || 1;
    const tagStr = itemRes.tagApplied ? ` · Tag: ${itemRes.tagApplied}` : '';
    return `
      <div class="ba-run-result-row" data-run-idx="${idx}">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;">
          <span class="ba-pill ${isUndone ? 'ba-pill--miss' : actCls}">${isUndone ? 'Undone' : actBadge}</span>
          <strong>${_escHtml(_truncateText(itemRes.label || itemRes.key || 'Item', 90))}</strong>
          <span class="ba-hint">p. ${_escHtml(pageNum)}${_escHtml(tagStr)}</span>
        </div>
        <div class="ba-run-result-acts">
          <button type="button" class="ba-mini-btn" data-ba-run="jump-page" data-page="${_escHtml(pageNum)}">Page ${_escHtml(pageNum)}</button>
          <button type="button" class="ba-compare-note-del" data-ba-run="undo-item" data-run-idx="${idx}" ${isUndone ? 'disabled' : ''} title="Undo this item">× Undo</button>
        </div>
      </div>
    `;
  }).join('');

  el.innerHTML = `
    <div class="ba-run-results-hd">
      <span>Run Results — ${createdCount} highlight${createdCount === 1 ? '' : 's'}, ${noteCount} note${noteCount === 1 ? '' : 's'} saved to ${_escHtml(pdfName)}</span>
      <div class="ba-run-result-acts">
        <button type="button" class="btn-sec" data-ba-run="open-pdf">Open PDF</button>
        <button type="button" class="btn-gold" data-ba-run="done">Done</button>
      </div>
    </div>
    ${rowsHtml}
  `;
  el.hidden = false;
}

// ───────────────────────────────────────────────────────────────
// Duplicate Cleaner Tab (#ba-duplicates-view)
// ───────────────────────────────────────────────────────────────

function _getEffectiveAnnTags(ann) {
  const tags = new Set([
    ...(Array.isArray(ann?.tags) ? ann.tags : []),
    ...(_isTargetPdfCurrentlyOpen(_targetTruePdfId) ? (getAnnTags(ann) || []) : []),
  ]);
  if (!_isTargetPdfCurrentlyOpen(_targetTruePdfId) && _targetTruePdfId && ann?.id) {
    try {
      const raw = safeStorageGet(`local_pdf_tags_v1_${_targetTruePdfId}`, '');
      const parsed = raw ? JSON.parse(raw) : null;
      for (const t of (parsed?.annTags?.[ann.id] || [])) {
        if (t) tags.add(t);
      }
    } catch {}
  }
  return Array.from(tags).filter(Boolean);
}

function _renderDupSideHtml(ann, sideLabel) {
  const tags = _getEffectiveAnnTags(ann);
  const tagsHtml = tags.length
    ? `<div style="display:flex;gap:4px;flex-wrap:wrap;">${tags.map(t => `<span class="ba-pill ba-pill--dup">${_escHtml(t)}</span>`).join('')}</div>`
    : '<div class="ba-hint">No tags</div>';
  const notes = Array.isArray(ann?.notes) ? ann.notes.filter(Boolean) : [];
  const notesHtml = notes.length
    ? notes.slice(0, 3).map(n => {
        const meta = parseNoteSourceMeta(n.note_html || '');
        const chip = meta.topic ? `<span class="ba-pill ba-pill--exact">${_escHtml(meta.topic)}</span> ` : '';
        const preview = _truncateText(_stripHtmlToPlain(getNoteBody(n)), 180) || '(Empty note)';
        return `<div class="ba-compare-note-card">${chip}${_escHtml(preview)}</div>`;
      }).join('') + (notes.length > 3 ? `<div class="ba-hint">+ ${notes.length - 3} more note(s)</div>` : '')
    : '<div class="ba-hint">0 notes</div>';

  return `
    <div class="ba-dup-side">
      <div class="ba-compare-col-hd">${_escHtml(sideLabel)} · ${notes.length} note${notes.length === 1 ? '' : 's'}</div>
      <div class="ba-target-snippet">${_escHtml(_truncateText(ann?.highlighted_text || '(No text)', 160))}</div>
      ${tagsHtml}
      ${notesHtml}
    </div>
  `;
}

function _renderDuplicateScanResults() {
  const summaryEl = document.getElementById('ba-dup-summary');
  const listEl = document.getElementById('ba-dup-list');
  if (!summaryEl || !listEl) return;

  if (!_targetTruePdfId) {
    summaryEl.textContent = 'Select a Target PDF above to scan for duplicates.';
    listEl.innerHTML = '<div class="ba-empty-state">No target PDF selected.</div>';
    return;
  }

  const scan = findDuplicateGroupsInAnnotations(_targetAnnotations || []);
  _lastDupScan = scan;
  const hlCount = scan.highlightGroups.length;
  const ntCount = scan.noteGroups.length;
  const pdfName = _targetPdf?.name || 'this PDF';

  if (hlCount === 0 && ntCount === 0) {
    summaryEl.textContent = `No duplicates found in ${pdfName}.`;
    listEl.innerHTML = '<div class="ba-empty-state">No overlapping highlights or duplicate notes detected in this PDF.</div>';
    return;
  }

  summaryEl.textContent = `Found ${hlCount} overlapping/duplicate highlight group${hlCount === 1 ? '' : 's'} and ${ntCount} duplicate note group${ntCount === 1 ? '' : 's'} in ${pdfName}.`;

  const cards = [];

  for (const grp of scan.highlightGroups) {
    const leftAnn = grp.anns[0];
    const rightAnn = grp.anns[1];
    if (!leftAnn || !rightAnn) continue;
    const reasonText = grp.reason === 'both'
      ? 'Overlapping box & matching text'
      : grp.reason === 'rect_overlap'
        ? 'Overlapping highlight boxes'
        : 'Matching highlighted text';
    const extraCount = grp.anns.length > 2 ? ` (${grp.anns.length} highlights in group)` : '';

    cards.push(`
      <div class="ba-dup-card" data-dup-group-id="${_escHtml(grp.id)}">
        <div class="ba-dup-card-hd">
          <span>Page ${_escHtml(grp.page)} · ${_escHtml(reasonText + extraCount)}</span>
          <button type="button" class="ba-mini-btn" data-ba-dup="jump" data-page="${_escHtml(grp.page)}">Page ${_escHtml(grp.page)}</button>
        </div>
        <div class="ba-dup-sides">
          ${_renderDupSideHtml(leftAnn, 'Left Highlight')}
          ${_renderDupSideHtml(rightAnn, 'Right Highlight')}
        </div>
        <div class="ba-dup-card-acts">
          <button type="button" class="btn-sec" data-ba-dup="keep-left" data-left-id="${_escHtml(leftAnn.id)}" data-right-id="${_escHtml(rightAnn.id)}">Keep Left (× Delete Right)</button>
          <button type="button" class="btn-sec" data-ba-dup="keep-right" data-left-id="${_escHtml(leftAnn.id)}" data-right-id="${_escHtml(rightAnn.id)}">Keep Right (× Delete Left)</button>
          <button type="button" class="btn-gold" data-ba-dup="merge" data-left-id="${_escHtml(leftAnn.id)}" data-right-id="${_escHtml(rightAnn.id)}">Merge into One Highlight</button>
        </div>
      </div>
    `);
  }

  for (const ng of scan.noteGroups) {
    const noteSides = (ng.notes || []).slice(0, 2).map((nt, idx) => {
      const meta = parseNoteSourceMeta(nt.note_html || '');
      const chip = meta.topic ? `<span class="ba-pill ba-pill--exact">${_escHtml(meta.topic)}</span>` : '';
      const preview = _truncateText(_stripHtmlToPlain(getNoteBody(nt)), 240) || '(Empty note)';
      return `
        <div class="ba-dup-side">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
            <span class="ba-compare-col-hd" style="border:none;padding:0;">Note ${idx + 1} ${chip}</span>
            <button type="button" class="ba-compare-note-del" data-ba-dup="del-note" data-ann-id="${_escHtml(ng.annId)}" data-note-id="${_escHtml(nt.id)}">× Delete</button>
          </div>
          <div class="ba-compare-note-card">${_escHtml(preview)}</div>
        </div>
      `;
    }).join('');

    cards.push(`
      <div class="ba-dup-card" data-dup-note-group-id="${_escHtml(ng.id)}">
        <div class="ba-dup-card-hd">
          <span>Duplicate Notes · Page ${_escHtml(ng.page)} · ${_escHtml(_truncateText(ng.highlightedText || '', 65))}</span>
          <button type="button" class="ba-mini-btn" data-ba-dup="jump" data-page="${_escHtml(ng.page)}">Page ${_escHtml(ng.page)}</button>
        </div>
        <div class="ba-dup-sides">${noteSides}</div>
      </div>
    `);
  }

  listEl.innerHTML = cards.join('');
}

async function _runDuplicateScan({ forceRefresh = false, overrideAnnotations = null } = {}) {
  const summaryEl = document.getElementById('ba-dup-summary');
  if (!_targetTruePdfId) {
    _renderDuplicateScanResults();
    return;
  }
  if (summaryEl) summaryEl.textContent = 'Scanning annotations for duplicates…';
  await _ensureTargetAnnotations(_targetTruePdfId, { forceRefresh, overrideAnnotations });
  _renderDuplicateScanResults();
}

// ───────────────────────────────────────────────────────────────
// PDF Page Token Extraction & Match Execution
// ───────────────────────────────────────────────────────────────

async function _extractPagesInRange(pdfDoc, trueId, pageFrom, pageTo, runId) {
  let docCache = _pageTokensCache.get(pdfDoc);
  if (!docCache) {
    docCache = new Map();
    _pageTokensCache.set(pdfDoc, docCache);
  }

  const uncachedPages = [];
  for (let p = pageFrom; p <= pageTo; p++) {
    const ocrData = getOcrPageData(trueId, p);
    const hasOcr = Boolean(ocrData?.lines?.length);
    const cached = docCache.get(p);
    if (!cached || (!cached.hadOcr && hasOcr)) {
      uncachedPages.push({ pageNum: p, ocrData, hasOcr });
    }
  }

  const totalToExtract = uncachedPages.length;
  for (let start = 0; start < totalToExtract; start += PAGE_EXTRACT_BATCH_SIZE) {
    if (runId !== _analyzeRunId) return null;
    const end = Math.min(totalToExtract, start + PAGE_EXTRACT_BATCH_SIZE);
    const batch = uncachedPages.slice(start, end);

    _setProgress(`Scanning PDF pages ${pageFrom}–${pageTo} (${end}/${totalToExtract} uncached pages)…`);

    await Promise.all(batch.map(async ({ pageNum, ocrData, hasOcr }) => {
      const pageData = await extractNormalizedPageTokens(pdfDoc, pageNum, { ocrData });
      docCache.set(pageNum, { pageData, hadOcr: hasOcr });
    }));

    await new Promise(resolve => setTimeout(resolve, 0));
  }

  if (runId !== _analyzeRunId) return null;

  const pagesData = [];
  for (let p = pageFrom; p <= pageTo; p++) {
    const entry = docCache.get(p);
    if (entry?.pageData) pagesData.push(entry.pageData);
  }
  return pagesData;
}

function _resetAnalysisState() {
  _analyzeRunId++;
  _currentParsed = null;
  _currentStream = null;
  _currentMatchResult = null;
  _currentPdfId = null;
  _hideFallbackPicker();
  _hideRunResults();
  _setProgress('', { visible: false });
  _renderPreviewList();
}

function _countParsedMatchableItems(parsed) {
  return (parsed?.sections || []).reduce((sum, s) => {
    const hasHdr = !s.omitEmptyHeader && Boolean(s.headerAnchorCandidates?.length || s.sectionHeading);
    return sum + (hasHdr ? 1 : 0) + (s.paragraphs?.length || 0) + (s.phrases?.length || 0);
  }, 0);
}

async function _runMatchAgainstStream(parsed, stream, { pageFrom, pageTo }) {
  const curPage = _isTargetPdfCurrentlyOpen(_targetTruePdfId) ? (S.curPage || 1) : 1;
  const matchResult = matchCodalSectionsToPdf(parsed, stream, {
    curPage,
    pageFrom,
    pageTo,
    existingAnnotations: _targetAnnotations || [],
    sourceFolderId: _sourceFolder?.id || '',
    combineOverviewAndPermutations: _isCombineNotesEnabled(),
    measureTextRatio: createCanvasTextRatioMeasurer(),
  });

  _currentParsed = parsed;
  _currentStream = stream;
  _currentMatchResult = matchResult;
  _currentPdfId = _targetTruePdfId;

  _syncHeaderNotesHtml();
  for (const { item } of _allMatchItems()) {
    item._checked = _computeDefaultChecked(item);
    item._editOpen = false;
    item._previewOpen = false;
    item._compareOpen = false;
  }

  _renderPreviewList();
  return matchResult;
}

async function _showFallbackPickerForInput(rawText) {
  const ancestors = _sourceFolder ? await _loadAncestorFoldersForFallback(_sourceFolder) : [];
  const collected = collectFallbackProvisionTargets({
    folderHtml: _sourceFolderHtml || rawText,
    folderName: _sourceFolder?.name || '',
    ancestors,
  });
  _renderFallbackPicker(collected);
}

async function _applyFallbackTargets() {
  if (_isBusy || !_fallbackState) return;
  const rawText = document.getElementById('ba-input')?.value || '';
  const selectedTargets = [];

  const pickerEl = document.getElementById('ba-fallback-picker');
  const checkedBoxes = pickerEl?.querySelectorAll?.('.ba-fallback-cb:checked') || [];
  if (checkedBoxes.length > 0) {
    checkedBoxes.forEach(cb => {
      const uid = cb.dataset?.fbUid || cb.getAttribute?.('data-fb-uid');
      const target = _fallbackState.targetById.get(uid);
      if (target) selectedTargets.push(target);
    });
  } else {
    for (const uid of _fallbackState.selectedUids) {
      const target = _fallbackState.targetById.get(uid);
      if (target) selectedTargets.push(target);
    }
  }

  const manualVal = (document.getElementById('ba-fallback-manual-input')?.value || '').trim();
  if (manualVal) {
    for (const part of manualVal.split(';').map(s => s.trim()).filter(Boolean)) {
      selectedTargets.push(part);
    }
  }

  if (!selectedTargets.length) {
    toast('Select at least one target provision or enter a manual provision/phrase.');
    return;
  }

  const builtParsed = buildParsedFromSelectedTargets(rawText, selectedTargets);
  if (!builtParsed.sections.length) {
    toast('Could not build target items from the selection.');
    return;
  }

  if (!_targetTruePdfId) {
    _setProgress('Please select a Target PDF above first.', { isError: true });
    return;
  }

  const runId = ++_analyzeRunId;
  _setBusy(true);
  try {
    const pdfDoc = await _ensureTargetPdfDoc(_targetPdf, _targetTruePdfId);
    if (!pdfDoc) {
      _setProgress('Could not load target PDF document. Ensure it is cached or signed into Drive.', { isError: true });
      return;
    }
    await _ensureTargetAnnotations(_targetTruePdfId);
    const { pageFrom, pageTo } = _resolveSearchPageRange(pdfDoc);
    _currentRange = { pageFrom, pageTo };

    let stream = _currentStream;
    if (!stream || _currentPdfId !== _targetTruePdfId) {
      const pagesData = await _extractPagesInRange(pdfDoc, _targetTruePdfId, pageFrom, pageTo, runId);
      if (!pagesData || runId !== _analyzeRunId) return;
      stream = buildDocumentTextStream(pagesData);
    }

    const matchResult = await _runMatchAgainstStream(builtParsed, stream, { pageFrom, pageTo });
    const s = matchResult.stats || {};
    _setProgress(`Matched ${s.matched || 0} exact, ${s.fuzzy || 0} fuzzy, ${s.duplicate || 0} already highlighted, ${s.unmatched || 0} not found.`);
  } catch (err) {
    console.error('[BulkAnnotate] Fallback match error:', err);
    _setProgress(`Analysis failed: ${err?.message || err}`, { isError: true });
    toastError(err, 'Bulk Annotate Fallback');
  } finally {
    _setBusy(false);
  }
}

async function runAnalyzeAndMatch({ overridePdfDoc = null, overrideAnnotations = null } = {}) {
  if (_isBusy) return;
  _hideRunResults();

  if (!_targetTruePdfId) {
    _setProgress('Please select a Target PDF above before analyzing.', { isError: true });
    return;
  }

  const rawText = document.getElementById('ba-input')?.value || '';
  if (!rawText.trim()) {
    _resetAnalysisState();
    _setProgress('Paste Gemini or Markdown codal annotations above first.', { isError: true });
    const listEl = document.getElementById('ba-preview-list');
    if (listEl) listEl.innerHTML = '<div class="ba-empty-state">Paste your codal breakdown above and click <strong>Analyze &amp; Match</strong>.</div>';
    return;
  }

  const parsed = parseCodalAnnotations(rawText);
  const totalItems = _countParsedMatchableItems(parsed);

  if (!parsed?.sections?.length || totalItems === 0) {
    _currentParsed = null;
    _currentMatchResult = null;
    _renderPreviewList();
    await _showFallbackPickerForInput(rawText);
    _setProgress('No explicit provision header detected — select target provision(s) below.');
    return;
  }

  _hideFallbackPicker();
  const runId = ++_analyzeRunId;
  _setBusy(true);
  try {
    const pdfDoc = await _ensureTargetPdfDoc(_targetPdf, _targetTruePdfId, { overridePdfDoc });
    if (!pdfDoc) {
      _setProgress('Could not load target PDF document. Open it once or check Drive connection.', { isError: true });
      return;
    }
    _syncScopeUi();
    _updateModalSubtitle();
    await _ensureTargetAnnotations(_targetTruePdfId, { overrideAnnotations });

    const { pageFrom, pageTo } = _resolveSearchPageRange(pdfDoc);
    _currentRange = { pageFrom, pageTo };

    _setProgress(`Preparing scan for pages ${pageFrom}–${pageTo}…`);
    const pagesData = await _extractPagesInRange(pdfDoc, _targetTruePdfId, pageFrom, pageTo, runId);
    if (!pagesData || runId !== _analyzeRunId) return;

    _setProgress('Matching codal sections, paragraphs, and phrases against PDF text…');
    const stream = buildDocumentTextStream(pagesData);
    const matchResult = await _runMatchAgainstStream(parsed, stream, { pageFrom, pageTo });
    if (runId !== _analyzeRunId) return;

    const s = matchResult.stats || {};
    const anyMatched = (s.matched || 0) + (s.fuzzy || 0) + (s.duplicate || 0) > 0;
    if (_sourceFolder && !anyMatched) {
      await _showFallbackPickerForInput(rawText);
    }
    _setProgress(`Matched ${s.matched || 0} exact, ${s.fuzzy || 0} fuzzy, ${s.duplicate || 0} already highlighted, ${s.unmatched || 0} not found.`);
  } catch (err) {
    console.error('[BulkAnnotate] Analyze error:', err);
    _setProgress(`Analysis failed: ${err?.message || err}`, { isError: true });
    toastError(err, 'Bulk Annotate Analysis');
  } finally {
    _setBusy(false);
  }
}

function _handleRematchItem(key) {
  if (!_currentStream || !_currentMatchResult) return;
  const pair = _findItemEntryByKey(key);
  if (!pair) return;

  const inputEl = document.querySelector(`.ba-edit-input[data-ba-key="${_cssEscape(key)}"]`);
  const nextQuery = (inputEl?.value || '').trim();
  if (!nextQuery) {
    toast('Enter target text to re-match.');
    return;
  }

  const { item } = pair;
  const savedNotes = item.notesHtml;
  const rematched = rematchSingleTarget(nextQuery, _currentStream, {
    windowStart: item.windowStart,
    windowEnd: item.windowEnd,
    curPage: _isTargetPdfCurrentlyOpen(_targetTruePdfId) ? (S.curPage || 1) : 1,
    pageFrom: _currentRange.pageFrom,
    pageTo: _currentRange.pageTo,
    existingAnnotations: _targetAnnotations || [],
    sourceFolderId: _sourceFolder?.id || '',
    incomingNotesHtml: savedNotes,
    kind: item.kind,
    label: item.label,
    measureTextRatio: createCanvasTextRatioMeasurer(),
  });

  item.targetText = nextQuery;
  if (rematched && typeof rematched === 'object') {
    Object.assign(item, rematched);
  }
  if (!Array.isArray(rematched?.notesHtml)) {
    item.notesHtml = savedNotes;
  }
  item._checked = _computeDefaultChecked(item);
  item._editOpen = item.status === 'unmatched';
  _rerenderSingleRow(key);
}

async function _handleDeleteExistingNoteInCompare(key, annId, noteId) {
  if (_isBusy || !annId || !noteId) return;
  const existingAnn = (_targetAnnotations || []).find(a => String(a?.id) === String(annId));
  if (!existingAnn) return;

  _setBusy(true);
  try {
    await deleteSingleNoteFromAnn(existingAnn, noteId, {
      targetPdfId: _targetTruePdfId,
      targetAnnotations: _targetAnnotations,
    });
    const pair = _findItemEntryByKey(key);
    if (pair) {
      const { item } = pair;
      const dup = _detectDuplicate(
        item.rects || [],
        item.pages?.length ? item.pages : (item.page ? [item.page] : []),
        item.matchedText || item.targetText || '',
        _targetAnnotations || [],
        {
          sourceFolderId: _sourceFolder?.id || '',
          incomingNotesHtml: item.notesHtml,
        }
      );
      item.isDuplicate = dup.isDuplicate;
      item.existingAnnId = dup.existingAnnId;
      item.duplicateReason = dup.duplicateReason;
      item.duplicateAction = dup.duplicateAction;
      item.sameFolderNoteCount = dup.sameFolderNoteCount;
      item._checked = _computeDefaultChecked(item);
    }
    _rerenderSingleRow(key);
    toast('Deleted existing note');
  } catch (err) {
    console.error('[BulkAnnotate] Delete existing note failed:', err);
    toastError(err, 'Delete Existing Note');
  } finally {
    _setBusy(false);
  }
}

async function runInsertSelected() {
  if (_isBusy || !_currentMatchResult) return;
  if (!_targetTruePdfId) {
    toast('Select a Target PDF first.');
    return;
  }
  if (_currentPdfId && _currentPdfId !== _targetTruePdfId) {
    _resetAnalysisState();
    toast('Target PDF changed — please re-analyze before inserting.');
    return;
  }

  const combineOverviewAndPermutations = _isCombineNotesEnabled();
  const entries = [];
  for (const { secEntry, item } of _allMatchItems()) {
    if (!_isItemEligibleForInsert(item)) continue;

    let action = 'create';
    if (item.isDuplicate) {
      if (item.duplicateAction === 'skip') continue;
      if (item.duplicateAction === 'replace' && item.existingAnnId) {
        action = 'replace';
      } else if (item.duplicateAction === 'append' && item.existingAnnId) {
        action = 'append';
      } else {
        action = 'create';
      }
    }

    if (action === 'create' && (!Array.isArray(item.rects) || item.rects.length === 0)) continue;
    if ((action === 'append' || action === 'replace') && !item.existingAnnId) continue;

    const notes = item.kind === 'header'
      ? buildSectionNotePayloads(secEntry.section, { combineOverviewAndPermutations })
      : (Array.isArray(item.notesHtml) ? item.notesHtml : []);

    entries.push({
      key: item.key,
      label: item.label || item.targetText || '',
      action,
      existingAnnId: (action === 'append' || action === 'replace') ? item.existingAnnId : null,
      page: item.page || item.pages?.[0] || 1,
      rects: item.rects || [],
      highlighted_text: item.matchedText || item.targetText || '',
      hex_color: _selectedColor || normalizeHexColor(S.activeColor) || '#c9a84c',
      notes,
    });
  }

  if (!entries.length) {
    toast('Select at least one matched item to insert.');
    return;
  }

  const tag = _getActiveTagToApply();
  const color = _selectedColor || normalizeHexColor(S.activeColor) || '#c9a84c';
  const trueId = _targetTruePdfId;

  _setBusy(true);
  try {
    _setProgress(`Inserting 0/${entries.length} annotations…`);
    const result = await createAnnotationBatch(entries, {
      targetPdfId: trueId,
      targetAnnotations: _targetAnnotations,
      sourceFolderId: _sourceFolder?.id || '',
      sourceTopic: tag || '',
      color,
      tag,
      onProgress: (done, total) => {
        _setProgress(`Inserting ${done}/${total} annotations…`);
      },
    });

    if (trueId && (result?.createdAnnIds?.length || result?.appendedNotes?.length || result?.replacedNotes?.length)) {
      _lastBatchByPdfId.set(trueId, {
        ...result,
        createdAnnIds: Array.isArray(result.createdAnnIds) ? [...result.createdAnnIds] : [],
        appendedNotes: Array.isArray(result.appendedNotes) ? [...result.appendedNotes] : [],
        replacedNotes: Array.isArray(result.replacedNotes) ? [...result.replacedNotes] : [],
      });
    }

    _lastRunResult = {
      batchResult: result,
      targetPdfId: trueId,
      targetPdf: _targetPdf,
      undoneIndices: new Set(),
    };

    _updateUndoVisibility();
    _renderRunResults();

    const createdCount = result?.createdAnnIds?.length || 0;
    const noteCount = result?.totalNotesCreated || 0;
    _setProgress(`Saved ${createdCount} highlight${createdCount === 1 ? '' : 's'} and ${noteCount} note${noteCount === 1 ? '' : 's'}. Review Run Results below or click Done.`);
    toast(`Saved ${createdCount} highlight${createdCount === 1 ? '' : 's'} and ${noteCount} note${noteCount === 1 ? '' : 's'}.`);
  } catch (err) {
    console.error('[BulkAnnotate] Insert failed:', err);
    _setProgress(`Insert failed: ${err?.message || err}`, { isError: true });
    toastError(err, 'Bulk Insert Annotations');
  } finally {
    _setBusy(false);
  }
}

function _pruneUndoneItemFromLastBatch(targetPdfId, itemRes) {
  if (!targetPdfId || !itemRes) return;
  const lastBatch = _lastBatchByPdfId.get(targetPdfId);
  if (!lastBatch) return;

  if (itemRes.action === 'create' && itemRes.annId) {
    lastBatch.createdAnnIds = (lastBatch.createdAnnIds || []).filter(
      id => String(id) !== String(itemRes.annId)
    );
  } else if (Array.isArray(itemRes.createdNoteIds) && itemRes.createdNoteIds.length) {
    const undoneNoteIds = new Set(itemRes.createdNoteIds.map(id => String(id)));
    lastBatch.appendedNotes = (lastBatch.appendedNotes || []).filter(
      entry => !undoneNoteIds.has(String(entry?.noteId ?? entry?.id ?? ''))
    );
  }

  if (Array.isArray(itemRes.deletedNotes) && itemRes.deletedNotes.length) {
    const restoredIds = new Set(itemRes.deletedNotes.map(n => String(n?.id ?? '')).filter(Boolean));
    lastBatch.replacedNotes = (lastBatch.replacedNotes || []).filter(
      rep => !restoredIds.has(String(rep?.id ?? ''))
    );
  }

  if (
    !(lastBatch.createdAnnIds?.length) &&
    !(lastBatch.appendedNotes?.length) &&
    !(lastBatch.replacedNotes?.length)
  ) {
    _lastBatchByPdfId.delete(targetPdfId);
  }
}

async function runUndoLastBatch() {
  if (_isBusy) return;
  const trueId = _targetTruePdfId || _getOpenTruePdfId();
  const lastBatch = trueId ? _lastBatchByPdfId.get(trueId) : null;
  if (!lastBatch) return;

  _setBusy(true);
  try {
    _setProgress('Undoing last batch insert…');
    await undoAnnotationBatch(lastBatch, {
      targetPdfId: trueId,
      targetAnnotations: _targetAnnotations,
    });
    _lastBatchByPdfId.delete(trueId);
    _hideRunResults();
    _updateUndoVisibility();

    if (_currentParsed && _currentStream && _currentPdfId === trueId) {
      await _runMatchAgainstStream(_currentParsed, _currentStream, _currentRange);
    }

    _setProgress('Undid last batch insert.');
    toast('Undid last batch insert');
  } catch (err) {
    console.error('[BulkAnnotate] Undo failed:', err);
    _setProgress(`Undo failed: ${err?.message || err}`, { isError: true });
    toastError(err, 'Undo Batch Insert');
  } finally {
    _setBusy(false);
  }
}

async function _openTargetPdfAtPage(pageNum = 1) {
  const targetPage = Number(pageNum) > 0 ? Number(pageNum) : 1;
  if (_isTargetPdfCurrentlyOpen(_targetTruePdfId)) {
    await jumpToPage(targetPage);
    return;
  }
  if (_targetPdf) {
    closeModal('mo-bulk-annotate');
    const viewerMod = await import('./viewer.js');
    if (typeof viewerMod.openPDFFromLibrary === 'function') {
      await viewerMod.openPDFFromLibrary(_targetPdf);
      if (targetPage > 1) {
        await jumpToPage(targetPage);
      }
    }
  }
}

function _clearAll() {
  const input = document.getElementById('ba-input');
  if (input) input.value = '';
  _sourceFolderHtml = '';
  _resetAnalysisState();
}

// ───────────────────────────────────────────────────────────────
// Event Bindings
// ───────────────────────────────────────────────────────────────

function _bindPreviewInteractions() {
  const summaryEl = document.getElementById('ba-summary');
  summaryEl?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-ba-act]');
    if (!btn || !_currentMatchResult) return;
    const act = btn.dataset.baAct;
    if (act === 'select-matched') {
      for (const { item } of _allMatchItems()) {
        item._checked = item.status !== 'unmatched'
          && (item.rects?.length > 0 || (item.isDuplicate && (item.duplicateAction === 'append' || item.duplicateAction === 'replace') && item.existingAnnId))
          && (!item.isDuplicate || item.duplicateAction !== 'skip');
      }
      _renderPreviewList();
    } else if (act === 'uncheck-all') {
      for (const { item } of _allMatchItems()) {
        item._checked = false;
      }
      _renderPreviewList();
    } else if (act === 'copy-all-issues') {
      const issues = _allMatchItems()
        .map(({ item }) => item)
        .filter(it => it.status === 'fuzzy' || it.status === 'unmatched');
      const text = formatDiagnosticDebugText(issues, {
        pdfName: _targetPdf?.name || '',
        sourceFolderName: _sourceFolder?.name || '',
        pageScope: `pp. ${_currentRange.pageFrom}-${_currentRange.pageTo}`,
      });
      await _copyTextToClipboard(text);
      toast(`Copied ${issues.length} diagnostic issue${issues.length === 1 ? '' : 's'}`);
    }
  });

  const listEl = document.getElementById('ba-preview-list');
  listEl?.addEventListener('change', (e) => {
    const check = e.target.closest('.ba-item-check');
    if (check) {
      const pair = _findItemEntryByKey(check.dataset.baKey);
      if (pair) {
        pair.item._checked = check.checked;
        _updateInsertButton();
      }
      return;
    }

    const dupSelect = e.target.closest('.ba-dup-select');
    if (dupSelect) {
      const key = dupSelect.dataset.baKey;
      const pair = _findItemEntryByKey(key);
      if (pair) {
        pair.item.duplicateAction = dupSelect.value;
        pair.item._checked = dupSelect.value === 'append' || dupSelect.value === 'replace' || dupSelect.value === 'create';
        _rerenderSingleRow(key);
      }
    }
  });

  listEl?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-ba-act]');
    if (!btn) return;
    const act = btn.dataset.baAct;
    const key = btn.dataset.baKey;

    if (act === 'jump-page') {
      const pageNum = parseInt(btn.dataset.page || '', 10);
      if (Number.isFinite(pageNum) && pageNum >= 1) {
        await _openTargetPdfAtPage(pageNum);
      }
      return;
    }

    if (act === 'del-existing-note') {
      await _handleDeleteExistingNoteInCompare(key, btn.dataset.annId, btn.dataset.noteId);
      return;
    }

    const pair = key ? _findItemEntryByKey(key) : null;
    if (!pair) return;

    if (act === 'edit') {
      pair.item._editOpen = !pair.item._editOpen;
      _rerenderSingleRow(key);
      if (pair.item._editOpen) {
        document.querySelector(`.ba-edit-input[data-ba-key="${_cssEscape(key)}"]`)?.focus();
      }
    } else if (act === 'rematch') {
      _handleRematchItem(key);
    } else if (act === 'toggle-preview') {
      pair.item._previewOpen = !pair.item._previewOpen;
      _rerenderSingleRow(key);
    } else if (act === 'toggle-compare') {
      pair.item._compareOpen = !pair.item._compareOpen;
      _rerenderSingleRow(key);
    } else if (act === 'copy-debug') {
      const text = formatDiagnosticDebugText([pair.item], {
        pdfName: _targetPdf?.name || '',
        sourceFolderName: _sourceFolder?.name || '',
        pageScope: `pp. ${_currentRange.pageFrom}-${_currentRange.pageTo}`,
      });
      await _copyTextToClipboard(text);
      toast('Copied diagnostic debug info');
    }
  });

  listEl?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const inputEl = e.target.closest('.ba-edit-input');
    if (!inputEl) return;
    e.preventDefault();
    _handleRematchItem(inputEl.dataset.baKey);
  });

  // Fallback Picker interactions
  const fallbackEl = document.getElementById('ba-fallback-picker');
  fallbackEl?.addEventListener('change', (e) => {
    const cb = e.target.closest('.ba-fallback-cb');
    if (!cb || !_fallbackState) return;
    const uid = cb.dataset?.fbUid || cb.getAttribute?.('data-fb-uid');
    if (!uid) return;
    if (cb.checked) _fallbackState.selectedUids.add(uid);
    else _fallbackState.selectedUids.delete(uid);
  });
  fallbackEl?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-ba-fb="apply"]');
    if (!btn) return;
    await _applyFallbackTargets();
  });
  fallbackEl?.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    if (e.target?.id === 'ba-fallback-manual-input') {
      e.preventDefault();
      await _applyFallbackTargets();
    }
  });

  // Run Results interactions
  const runEl = document.getElementById('ba-run-results');
  runEl?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-ba-run]');
    if (!btn || !_lastRunResult) return;
    const act = btn.dataset.baRun;
    if (act === 'done') {
      closeModal('mo-bulk-annotate');
    } else if (act === 'open-pdf') {
      const firstPage = _lastRunResult.batchResult?.touchedPages?.[0] || 1;
      await _openTargetPdfAtPage(firstPage);
    } else if (act === 'jump-page') {
      const pg = parseInt(btn.dataset.page || '1', 10);
      await _openTargetPdfAtPage(pg);
    } else if (act === 'undo-item') {
      const idx = parseInt(btn.dataset.runIdx || '-1', 10);
      const itemRes = _lastRunResult.batchResult?.itemResults?.[idx];
      if (!itemRes || _lastRunResult.undoneIndices.has(idx) || _isBusy) return;
      _setBusy(true);
      try {
        await undoSingleBatchItem(itemRes, {
          targetPdfId: _lastRunResult.targetPdfId,
          targetAnnotations: _targetAnnotations,
        });
        _pruneUndoneItemFromLastBatch(_lastRunResult.targetPdfId, itemRes);
        _lastRunResult.undoneIndices.add(idx);
        _updateUndoVisibility();
        _renderRunResults();
        toast(`Undid "${_truncateText(itemRes.label || 'item', 45)}"`);
      } catch (err) {
        console.error('[BulkAnnotate] Single-item undo failed:', err);
        toastError(err, 'Undo Item');
      } finally {
        _setBusy(false);
      }
    }
  });

  // Duplicate Cleaner interactions
  const dupListEl = document.getElementById('ba-dup-list');
  dupListEl?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-ba-dup]');
    if (!btn || _isBusy) return;
    const act = btn.dataset.baDup;

    if (act === 'jump') {
      const pg = parseInt(btn.dataset.page || '1', 10);
      await _openTargetPdfAtPage(pg);
      return;
    }

    const findAnn = (id) => (_targetAnnotations || []).find(a => String(a?.id) === String(id));

    _setBusy(true);
    try {
      if (act === 'keep-left' || act === 'keep-right') {
        const removeId = act === 'keep-left' ? btn.dataset.rightId : btn.dataset.leftId;
        const removeAnn = findAnn(removeId);
        if (removeAnn) {
          await undoSingleBatchItem(
            { action: 'create', annId: removeAnn.id, page: removeAnn.page },
            { targetPdfId: _targetTruePdfId, targetAnnotations: _targetAnnotations }
          );
          _renderDuplicateScanResults();
          toast('Deleted duplicate highlight');
        }
      } else if (act === 'merge') {
        const leftAnn = findAnn(btn.dataset.leftId);
        const rightAnn = findAnn(btn.dataset.rightId);
        if (leftAnn && rightAnn) {
          await mergeDuplicateHighlights(leftAnn, rightAnn, {
            targetPdfId: _targetTruePdfId,
            targetAnnotations: _targetAnnotations,
          });
          _renderDuplicateScanResults();
          toast('Merged duplicate highlights');
        }
      } else if (act === 'del-note') {
        const ann = findAnn(btn.dataset.annId);
        if (ann && btn.dataset.noteId) {
          await deleteSingleNoteFromAnn(ann, btn.dataset.noteId, {
            targetPdfId: _targetTruePdfId,
            targetAnnotations: _targetAnnotations,
          });
          _renderDuplicateScanResults();
          toast('Deleted duplicate note');
        }
      }
    } catch (err) {
      console.error('[BulkAnnotate] Duplicate cleaner action failed:', err);
      toastError(err, 'Duplicate Cleaner');
    } finally {
      _setBusy(false);
    }
  });
}

function _bindSmartPaste() {
  const inputEl = document.getElementById('ba-input');
  if (!inputEl) return;

  inputEl.addEventListener('paste', (e) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const html = dt.getData('text/html') || '';
    const plain = dt.getData('text/plain') || '';
    if (
      /<(?:h[1-6]|table|ul|ol|blockquote)\b/i.test(html) &&
      !/^\s*(?:#{1,6}\s+|\|.*\|)/m.test(plain)
    ) {
      e.preventDefault();
      const md = convertPastedHtmlToMarkdown(html);
      const start = inputEl.selectionStart ?? inputEl.value.length;
      const end = inputEl.selectionEnd ?? inputEl.value.length;
      if (typeof inputEl.setRangeText === 'function') {
        inputEl.setRangeText(md, start, end, 'end');
      } else {
        inputEl.value = inputEl.value.slice(0, start) + md + inputEl.value.slice(end);
        inputEl.selectionStart = inputEl.selectionEnd = start + md.length;
      }
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
}

// ───────────────────────────────────────────────────────────────
// Public Exports
// ───────────────────────────────────────────────────────────────

/**
 * Initialize Bulk Codal Auto-Annotator modal listeners and persisted preferences.
 */
export function initBulkAnnotate() {
  if (_initialized) return;
  const modal = document.getElementById('mo-bulk-annotate');
  if (!modal) return;
  _initialized = true;

  const combineEl = document.getElementById('ba-combine-notes');
  if (combineEl) {
    const saved = safeStorageGet(COMBINE_NOTES_STORAGE_KEY, '0');
    combineEl.checked = saved === '1' || saved === 'true';
    combineEl.addEventListener('change', () => {
      safeStorageSet(COMBINE_NOTES_STORAGE_KEY, combineEl.checked ? '1' : '0');
      if (_currentMatchResult) {
        _syncHeaderNotesHtml();
        _renderPreviewList();
      }
    });
  }

  const scopeEl = document.getElementById('ba-scope');
  scopeEl?.addEventListener('change', _syncScopeUi);

  const tagInputEl = document.getElementById('ba-tag-input');
  tagInputEl?.addEventListener('input', () => {
    const cb = document.getElementById('ba-apply-tag');
    if (cb && tagInputEl.value.trim()) {
      cb.checked = true;
    }
  });

  const targetSelectEl = document.getElementById('ba-target-pdf-select');
  targetSelectEl?.addEventListener('change', async () => {
    const nextTrueId = String(targetSelectEl.value || '').trim();
    _targetTruePdfId = nextTrueId;
    _targetPdf = _findPdfByTrueId(nextTrueId);
    _targetPdfDoc = _isTargetPdfCurrentlyOpen(nextTrueId) ? S.pdfDoc : (_nonOpenPdfDocs.get(nextTrueId) || null);
    _targetAnnotations = _isTargetPdfCurrentlyOpen(nextTrueId) ? (S.annotations || []) : [];
    _resetAnalysisState();
    _updateModalSubtitle();
    _syncScopeUi();
    _updateUndoVisibility();
    if (_activeTab === 'duplicates') {
      await _runDuplicateScan();
    }
  });

  document.getElementById('ba-tab-annotate')?.addEventListener('click', () => {
    _setActiveTab('annotate');
  });
  document.getElementById('ba-tab-duplicates')?.addEventListener('click', async () => {
    _setActiveTab('duplicates');
    await _runDuplicateScan();
  });
  document.getElementById('ba-dup-scan-btn')?.addEventListener('click', async () => {
    await _runDuplicateScan({ forceRefresh: true });
  });

  _bindSmartPaste();
  _bindPreviewInteractions();

  document.getElementById('ba-btn-analyze')?.addEventListener('click', () => runAnalyzeAndMatch());
  document.getElementById('ba-btn-clear')?.addEventListener('click', _clearAll);
  document.getElementById('ba-btn-undo')?.addEventListener('click', runUndoLastBatch);
  document.getElementById('ba-btn-insert')?.addEventListener('click', runInsertSelected);
}

/**
 * Open the Bulk Codal Auto-Annotator modal for either the active PDF or a background Target PDF / Folder.
 */
export async function openBulkAnnotateModal(opts = {}) {
  initBulkAnnotate();

  const sourceFolder = opts?.sourceFolder || null;
  const resolvedPdf = opts?.targetPdf || S.curPDF || null;
  const resolvedTrueId = resolvedPdf ? canonicalPdfId(resolvedPdf, S.pdfs || []) : '';

  if (!sourceFolder && !resolvedTrueId && _getCanonicalLibraryPdfs().length === 0) {
    toast('Please open a PDF in the viewer first.');
    return;
  }

  const prevSourceFolderId = _sourceFolder?.id || '';
  const nextSourceFolderId = sourceFolder?.id || '';
  const hasPrefill = typeof opts?.prefillMarkdown === 'string' || typeof opts?.prefillHtml === 'string';

  _sourceFolder = sourceFolder;
  _sourceFolderHtml = typeof opts?.prefillHtml === 'string' ? opts.prefillHtml : '';

  const prevPdfId = _targetTruePdfId;
  _targetPdf = resolvedPdf;
  _targetTruePdfId = resolvedTrueId;
  _targetPdfDoc = opts?.targetPdfDoc || (_isTargetPdfCurrentlyOpen(resolvedTrueId) ? S.pdfDoc : (_nonOpenPdfDocs.get(resolvedTrueId) || null));

  if (Array.isArray(opts?.targetAnnotations)) {
    _targetAnnotations = opts.targetAnnotations;
  } else if (_isTargetPdfCurrentlyOpen(resolvedTrueId) && Array.isArray(S.annotations)) {
    _targetAnnotations = S.annotations;
  } else if (prevPdfId !== resolvedTrueId) {
    _targetAnnotations = [];
  }

  if ((prevPdfId && prevPdfId !== resolvedTrueId) || prevSourceFolderId !== nextSourceFolderId || hasPrefill) {
    _resetAnalysisState();
  } else {
    _hideRunResults();
    _hideFallbackPicker();
  }

  const inputEl = document.getElementById('ba-input');
  if (inputEl) {
    if (typeof opts?.prefillMarkdown === 'string') {
      inputEl.value = opts.prefillMarkdown;
    } else if (typeof opts?.prefillHtml === 'string') {
      inputEl.value = convertPastedHtmlToMarkdown(opts.prefillHtml);
    }
  }

  _populateTargetPdfSelect(resolvedTrueId);
  _updateSourceFolderBadge();
  _updateModalSubtitle();
  _renderColorSelector();
  _syncScopeUi();
  _updateTagOption(opts?.defaultTag !== undefined ? opts.defaultTag : null);
  _updateUndoVisibility();
  _setActiveTab(opts?.initialTab === 'duplicates' ? 'duplicates' : 'annotate');
  _updateInsertButton();

  openModal('mo-bulk-annotate');

  if (opts?.initialTab === 'duplicates') {
    await _runDuplicateScan({ overrideAnnotations: opts?.targetAnnotations || null });
    return;
  }

  if (opts?.autoAnalyze) {
    if (resolvedTrueId) {
      await runAnalyzeAndMatch({
        overridePdfDoc: opts?.targetPdfDoc || null,
        overrideAnnotations: opts?.targetAnnotations || null,
      });
    } else {
      _setProgress('Select a Target PDF above and click Analyze & Match.');
    }
    return;
  }

  if (inputEl && !inputEl.value.trim()) {
    setTimeout(() => inputEl.focus?.(), 40);
  }
}

/**
 * Launch Auto-Annotate directly from a Folder Note (sidebar right-click or Folder Notes header).
 */
export async function openBulkAnnotateForFolder(folder, opts = {}) {
  if (!folder) return;
  const liveFolder = (Array.isArray(S.folders) ? S.folders.find(f => f && f.id === folder.id) : null) || folder;

  let html = typeof opts?.prefillHtml === 'string'
    ? opts.prefillHtml
    : liveFolder.notes;
  if (html === undefined) {
    html = await dbLoadFolderNotes(liveFolder.id, { onlyIfUnloaded: true }).catch(() => '');
  }

  const resolvedRef = resolveDefaultRefPdfForFolder(liveFolder.id);
  const targetPdf = opts?.targetPdf || resolvedRef?.pdf || S.curPDF || null;
  const defaultTag = opts?.defaultTag !== undefined
    ? opts.defaultTag
    : (computeFolderTopicTag(liveFolder.id, S.folders || []) || liveFolder.name || '');

  await openBulkAnnotateModal({
    sourceFolder: liveFolder,
    targetPdf,
    prefillHtml: html || '',
    defaultTag,
    autoAnalyze: opts?.autoAnalyze !== undefined ? Boolean(opts.autoAnalyze) : true,
    targetPdfDoc: opts?.targetPdfDoc || null,
    targetAnnotations: opts?.targetAnnotations || null,
  });
}

/**
 * Open the Duplicate Cleaner tab inside the Auto-Annotate modal for the given or active PDF.
 */
export async function openDuplicateCleanerModal(targetPdf = null, opts = {}) {
  const resolvedPdf = targetPdf || S.curPDF || _targetPdf || _getCanonicalLibraryPdfs()[0]?.pdf || null;
  if (!resolvedPdf) {
    toast('Please open or select a PDF first.');
    return;
  }
  await openBulkAnnotateModal({
    targetPdf: resolvedPdf,
    initialTab: 'duplicates',
    targetAnnotations: opts?.targetAnnotations || null,
  });
}

/**
 * Reset module state for deterministic unit tests.
 */
export function _resetBulkAnnotateStateForTest() {
  _initialized = false;
  _selectedColor = null;
  _isBusy = false;
  _analyzeRunId = 0;
  _activeTab = 'annotate';
  _targetPdf = null;
  _targetTruePdfId = '';
  _targetPdfDoc = null;
  _targetAnnotations = [];
  _sourceFolder = null;
  _sourceFolderHtml = '';
  _currentParsed = null;
  _currentStream = null;
  _currentMatchResult = null;
  _currentPdfId = null;
  _currentRange = { pageFrom: 1, pageTo: 1 };
  _fallbackState = null;
  _lastRunResult = null;
  _lastDupScan = null;
  _lastBatchByPdfId.clear();
  _nonOpenPdfDocs.clear();
}
