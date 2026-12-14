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
  getFolderSyncStatus,
  markFolderSynced,
  getUndoHistory,
  pushUndoHistoryEntry,
  removeUndoHistoryEntry,
  pruneItemFromUndoHistory,
  computeOcrSignature,
  getCachedBulkPageTokens,
  setCachedBulkPageTokens,
} from './bulk-annotate-store.js';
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
let _smartResync = false;

let _currentParsed = null;
let _currentStream = null;
let _currentMatchResult = null;
let _currentPdfId = null;
let _currentRange = { pageFrom: 1, pageTo: 1 };

let _treeRootFolder = null;
let _treeGroups = null;
let _overridePdfDocsById = null;
let _overrideAnnotationsById = null;
const _routedStreamCacheByPdfId = new Map();

let _pendingPick = null;
let _pickKeyHandler = null;
let _undoHistoryOpen = false;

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
  if (_treeRootFolder && Array.isArray(_treeGroups) && _treeGroups.length > 0) {
    const topic = computeFolderTopicTag(_treeRootFolder.id, S.folders || []) || _treeRootFolder.name || 'Folder Tree';
    badgeEl.textContent = `Source Tree: ${topic} (${_treeGroups.length} folder${_treeGroups.length === 1 ? '' : 's'})`;
    badgeEl.hidden = false;
  } else if (_sourceFolder) {
    const topic = computeFolderTopicTag(_sourceFolder.id, S.folders || []) || _sourceFolder.name || 'Folder Note';
    badgeEl.textContent = `Source: ${topic}`;
    badgeEl.hidden = false;
  } else {
    badgeEl.textContent = '';
    badgeEl.hidden = true;
  }
}

async function _loadPdfDocForPdf(targetPdf, truePdfId, { overridePdfDoc = null } = {}) {
  if (overridePdfDoc) return overridePdfDoc;
  if (!truePdfId) return null;

  if (_overridePdfDocsById && _overridePdfDocsById[truePdfId]) {
    return _overridePdfDocsById[truePdfId];
  }
  if (_isTargetPdfCurrentlyOpen(truePdfId) && S.pdfDoc) {
    return S.pdfDoc;
  }
  if (truePdfId === _targetTruePdfId && _targetPdfDoc) {
    return _targetPdfDoc;
  }
  if (_nonOpenPdfDocs.has(truePdfId)) {
    return _nonOpenPdfDocs.get(truePdfId);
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
  return doc;
}

async function _ensureTargetPdfDoc(targetPdf = _targetPdf, truePdfId = _targetTruePdfId, { overridePdfDoc = null } = {}) {
  const doc = await _loadPdfDocForPdf(targetPdf, truePdfId, { overridePdfDoc });
  if (doc && truePdfId === _targetTruePdfId) {
    _targetPdfDoc = doc;
  }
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

async function _loadAnnotationsForPdfId(truePdfId, { overrideAnnotations = null, forceRefresh = false } = {}) {
  if (Array.isArray(overrideAnnotations)) {
    if (truePdfId) overrideAnnotations._loadedForPdfId = truePdfId;
    return overrideAnnotations;
  }
  if (!truePdfId) {
    return [];
  }
  if (_overrideAnnotationsById && Array.isArray(_overrideAnnotationsById[truePdfId]) && !forceRefresh) {
    return _overrideAnnotationsById[truePdfId];
  }

  // Open PDF shares live S.annotations directly
  if (_isTargetPdfCurrentlyOpen(truePdfId) && Array.isArray(S.annotations)) {
    return S.annotations;
  }

  if (!forceRefresh && truePdfId === _targetTruePdfId && Array.isArray(_targetAnnotations) && _targetAnnotations._loadedForPdfId === truePdfId) {
    return _targetAnnotations;
  }

  if (!forceRefresh && Array.isArray(_treeGroups)) {
    const grp = _treeGroups.find(g => g.targetPdfId === truePdfId && Array.isArray(g.annotations) && g.annotations._loadedForPdfId === truePdfId);
    if (grp) return grp.annotations;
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

  const out = Array.isArray(loaded) ? loaded : [];
  out._loadedForPdfId = truePdfId;
  return out;
}

async function _ensureTargetAnnotations(truePdfId = _targetTruePdfId, { overrideAnnotations = null, forceRefresh = false } = {}) {
  const loaded = await _loadAnnotationsForPdfId(truePdfId, { overrideAnnotations, forceRefresh });
  _targetAnnotations = loaded;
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
  if (item.status === 'other_statute') {
    return Boolean(item._routeToSuggested && item.otherStatute?.suggestedPdfId);
  }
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
  if (item.status === 'other_statute') {
    return Boolean(item._routeToSuggested && item.otherStatute?.suggestedPdfId);
  }
  if (!Array.isArray(item.rects) || item.rects.length === 0) return false;
  if (item.isDuplicate) {
    return item.duplicateAction === 'append' || item.duplicateAction === 'replace' || item.duplicateAction === 'create';
  }
  return true;
}

function _getActiveMatchResults() {
  if (Array.isArray(_treeGroups) && _treeGroups.length > 0) {
    return _treeGroups.map(g => g.matchResult).filter(Boolean);
  }
  return _currentMatchResult ? [_currentMatchResult] : [];
}

function _syncHeaderNotesHtml() {
  const combineOverviewAndPermutations = _isCombineNotesEnabled();
  for (const mr of _getActiveMatchResults()) {
    for (const secEntry of mr.sections || []) {
      if (secEntry.headerMatch && secEntry.section) {
        secEntry.headerMatch.notesHtml = buildSectionNotePayloads(secEntry.section, {
          combineOverviewAndPermutations,
        });
      }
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
  const stats = { total: 0, matched: 0, fuzzy: 0, duplicate: 0, unmatched: 0, otherStatute: 0 };
  if (!matchResult?.sections) return stats;
  for (const sec of matchResult.sections) {
    const items = [
      ...(_hasRenderableHeader(sec) ? [sec.headerMatch] : []),
      ...(sec.paragraphMatches || []),
      ...(sec.phraseMatches || []),
    ].filter(Boolean);
    for (const item of items) {
      stats.total++;
      if (item.status === 'other_statute') {
        stats.otherStatute++;
      } else if (item.status === 'unmatched') {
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

function _recomputeAggregateStats() {
  if (Array.isArray(_treeGroups) && _treeGroups.length > 0) {
    const agg = { total: 0, matched: 0, fuzzy: 0, duplicate: 0, unmatched: 0, otherStatute: 0 };
    for (const g of _treeGroups) {
      if (!g.matchResult) continue;
      const s = _recomputeStats(g.matchResult);
      agg.total += s.total;
      agg.matched += s.matched;
      agg.fuzzy += s.fuzzy;
      agg.duplicate += s.duplicate;
      agg.unmatched += s.unmatched;
      agg.otherStatute += s.otherStatute || 0;
    }
    return agg;
  }
  return _recomputeStats(_currentMatchResult);
}

function _allMatchItems() {
  const out = [];
  if (Array.isArray(_treeGroups) && _treeGroups.length > 0) {
    for (const group of _treeGroups) {
      for (const secEntry of group.matchResult?.sections || []) {
        if (_hasRenderableHeader(secEntry)) {
          out.push({ secEntry, item: secEntry.headerMatch, group });
        }
        for (const par of secEntry.paragraphMatches || []) {
          out.push({ secEntry, item: par, group });
        }
        for (const pm of secEntry.phraseMatches || []) {
          out.push({ secEntry, item: pm, group });
        }
      }
    }
    return out;
  }
  if (!_currentMatchResult?.sections) return out;
  for (const secEntry of _currentMatchResult.sections) {
    if (_hasRenderableHeader(secEntry)) {
      out.push({ secEntry, item: secEntry.headerMatch, group: null });
    }
    for (const par of secEntry.paragraphMatches || []) {
      out.push({ secEntry, item: par, group: null });
    }
    for (const pm of secEntry.phraseMatches || []) {
      out.push({ secEntry, item: pm, group: null });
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
  const clearPasteBtn = document.getElementById('ba-btn-clear-paste');
  const undoBtn = document.getElementById('ba-btn-undo');
  const undoHistBtn = document.getElementById('ba-btn-undo-history');
  const insertBtn = document.getElementById('ba-btn-insert');
  const dupScanBtn = document.getElementById('ba-dup-scan-btn');
  if (analyzeBtn) analyzeBtn.disabled = _isBusy;
  if (clearBtn) clearBtn.disabled = _isBusy;
  if (clearPasteBtn) clearPasteBtn.disabled = _isBusy;
  if (undoBtn) undoBtn.disabled = _isBusy;
  if (undoHistBtn) undoHistBtn.disabled = _isBusy;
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

function _findLatestUndoHistoryForPdf(trueId) {
  if (!trueId) return null;
  const history = getUndoHistory();
  for (const entry of history) {
    const batches = Array.isArray(entry?.batches) ? entry.batches : [];
    const hasMatch = batches.some(b => String(b?.targetPdfId || '') === String(trueId));
    if (hasMatch) return entry;
  }
  return null;
}

function _formatHistoryTimestamp(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return 'Recent';
  try {
    return new Date(n).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(n).toISOString();
  }
}

function _renderUndoHistoryPanel() {
  const panel = document.getElementById('ba-undo-history-panel');
  if (!panel) return;
  const history = getUndoHistory();
  if (!_undoHistoryOpen || !history.length) {
    panel.hidden = true;
    if (!history.length) {
      _undoHistoryOpen = false;
      panel.innerHTML = '';
    }
    return;
  }

  panel.hidden = false;
  panel.innerHTML = history.map(entry => {
    const batches = Array.isArray(entry.batches) ? entry.batches : [];
    const pdfNames = Array.from(new Set(batches.map(b => b?.pdfName || b?.targetPdfId).filter(Boolean))).join(', ') || entry.pdfName || 'PDF';
    const itemCount = entry.totalItems || batches.reduce((acc, b) => acc + (b?.batchResult?.itemResults?.length || 0), 0);
    const label = entry.sourceLabel || entry.pdfName || 'Auto-Annotate Run';
    const timeStr = _formatHistoryTimestamp(entry.createdAt);
    return `
      <div class="ba-undo-run-row" data-undo-run-id="${_escHtml(entry.runId)}">
        <div class="ba-undo-run-info">
          <strong>${_escHtml(label)}</strong>
          <span class="ba-undo-run-meta">${_escHtml(timeStr)} · ${_escHtml(pdfNames)} · ${_escHtml(itemCount)} item${itemCount === 1 ? '' : 's'}</span>
        </div>
        <button type="button" class="btn-sec" data-ba-history-undo="${_escHtml(entry.runId)}">Undo Run</button>
      </div>
    `;
  }).join('');
}

function _updateUndoVisibility() {
  const undoBtn = document.getElementById('ba-btn-undo');
  const undoHistBtn = document.getElementById('ba-btn-undo-history');
  const trueId = _targetTruePdfId || _getOpenTruePdfId();
  const history = getUndoHistory();

  if (undoBtn) {
    const hasInMemory = Boolean(trueId && _lastBatchByPdfId.has(trueId));
    const hasPersisted = Boolean(trueId && _findLatestUndoHistoryForPdf(trueId));
    undoBtn.classList.toggle('ba-hidden', !(hasInMemory || hasPersisted));
  }
  if (undoHistBtn) {
    undoHistBtn.classList.toggle('ba-hidden', history.length === 0);
  }
  if (_undoHistoryOpen || history.length === 0) {
    _renderUndoHistoryPanel();
  }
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
  if (item.status === 'other_statute') {
    const lawLabel = item.otherStatute?.label || 'Other Statute';
    return { text: `Other Law · ${lawLabel}`, cls: 'ba-pill--law' };
  }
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
  if (item.pickedManually) {
    return { text: `${pgLabel} • Picked`, cls: 'ba-pill--exact' };
  }
  return { text: `${pgLabel} • Exact`, cls: 'ba-pill--exact' };
}

function _buildSimilarityPillHtml(item) {
  if (!item?.isDuplicate || !item?.similarityLabel) return '';
  const pct = Math.round((Number(item.similarityScore) || 0) * 100);
  if (item.similarityLabel === 'identical') {
    return `<span class="ba-pill ba-pill--sim-high">${_escHtml(pct)}% Same Text</span>`;
  }
  if (item.similarityLabel === 'partial') {
    return `<span class="ba-pill ba-pill--sim-mid">${_escHtml(pct)}% Similar</span>`;
  }
  if (item.similarityLabel === 'new') {
    return '<span class="ba-pill ba-pill--sim-new">New Content</span>';
  }
  return '';
}

function _getAnnotationsListForItem(item) {
  const tid = item?._routedForPdfId || item?._targetPdfId || _targetTruePdfId;
  if (tid && _isTargetPdfCurrentlyOpen(tid) && Array.isArray(S.annotations)) {
    return S.annotations;
  }
  if (Array.isArray(_treeGroups) && item?._groupId) {
    const grp = _treeGroups.find(g => g.groupId === item._groupId);
    if (grp && Array.isArray(grp.annotations) && (!tid || grp.targetPdfId === tid)) {
      return grp.annotations;
    }
  }
  return _targetAnnotations || [];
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
  const annsList = _getAnnotationsListForItem(item);
  const existingAnn = item.existingAnnId
    ? annsList.find(a => String(a?.id) === String(item.existingAnnId))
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

  const incomingTag = item._topicTag || _getActiveTagToApply();
  const incomingTagChip = incomingTag
    ? ` <span class="ba-pill ba-pill--exact">${_escHtml(incomingTag)}</span>`
    : '';
  const simPill = _buildSimilarityPillHtml(item);

  return `
    <div class="ba-compare-grid" data-ba-compare-key="${keyEsc}">
      <div class="ba-compare-col">
        <div class="ba-compare-col-hd">Existing on p. ${_escHtml(existingPage)} (${existingNotes.length})</div>
        ${leftCardsHtml}
      </div>
      <div class="ba-compare-col">
        <div class="ba-compare-col-hd">New Incoming${incomingTagChip} ${simPill}</div>
        <div class="ba-compare-note-card">${_buildNotePreviewHtml(item)}</div>
      </div>
    </div>
  `;
}

function _renderSummary() {
  const summaryEl = document.getElementById('ba-summary');
  if (!summaryEl) return;
  const hasTree = Array.isArray(_treeGroups) && _treeGroups.length > 0;
  if (!_currentMatchResult && !hasTree) {
    summaryEl.innerHTML = '';
    summaryEl.classList.add('ba-hidden');
    return;
  }
  const stats = _recomputeAggregateStats();
  const issueCount = (stats.fuzzy || 0) + (stats.unmatched || 0);
  const copyIssuesBtn = issueCount > 0
    ? `<button type="button" class="ba-mini-btn" data-ba-act="copy-all-issues">Copy All Issues (${issueCount})</button>`
    : '';
  const otherLawPill = (stats.otherStatute || 0) > 0
    ? `<span class="ba-pill ba-pill--law">Other Law: ${_escHtml(stats.otherStatute)}</span>`
    : '';

  summaryEl.classList.remove('ba-hidden');
  summaryEl.innerHTML = `
    <div class="ba-summary-counts">
      <span class="ba-pill ba-pill--exact">Exact: ${_escHtml(stats.matched)}</span>
      <span class="ba-pill ba-pill--fuzzy">Fuzzy: ${_escHtml(stats.fuzzy)}</span>
      <span class="ba-pill ba-pill--dup">Already Highlighted: ${_escHtml(stats.duplicate)}</span>
      <span class="ba-pill ba-pill--miss">Not Found: ${_escHtml(stats.unmatched)}</span>
      ${otherLawPill}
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
  const isOtherLaw = item.status === 'other_statute';
  const kindLabel = item.label || (isHeader ? 'Section Header' : item.kind === 'paragraph' ? 'Paragraph' : 'Phrase');
  const noteCount = Array.isArray(item.notesHtml) ? item.notesHtml.filter(Boolean).length : 0;
  const checkedAttr = item._checked ? 'checked' : '';
  const canUseExisting = Boolean(
    item.isDuplicate &&
    (item.duplicateAction === 'append' || item.duplicateAction === 'replace') &&
    item.existingAnnId
  );
  const isRoutedReady = isOtherLaw && Boolean(item.otherStatute?.suggestedPdfId && item._routeToSuggested);
  const disabledCheck = isOtherLaw
    ? (isRoutedReady ? '' : 'disabled')
    : ((item.status === 'unmatched' || (!item.rects?.length && !canUseExisting)) ? 'disabled' : '');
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

  const similarityPillHtml = _buildSimilarityPillHtml(item);

  const routeHtml = (isOtherLaw && item.otherStatute?.suggestedPdfId) ? `
    <label class="ba-route-label">
      <input type="checkbox" class="ba-route-cb" data-ba-act="route-other-statute" data-ba-key="${keyEsc}" ${item._routeToSuggested ? 'checked' : ''}>
      <span>Send to ${_escHtml(item.otherStatute.suggestedPdfName || 'Suggested PDF')}</span>
    </label>
  ` : '';

  const pageBtnHtml = item.page ? `
    <button type="button" class="ba-mini-btn" data-ba-act="jump-page" data-page="${_escHtml(item.page)}">Page ${_escHtml(item.page)}</button>
  ` : '';

  const showPickBtn = item.status === 'unmatched' || item.status === 'fuzzy';
  const pickBtnHtml = showPickBtn ? `
    <button type="button" class="ba-mini-btn ba-btn-pick" data-ba-act="pick-on-pdf" data-ba-key="${keyEsc}">Pick on PDF</button>
  ` : '';

  const compareOpen = Boolean(item._compareOpen);
  const compareHighlight = item.duplicateReason === 'same_folder' || item.duplicateReason === 'similar_note';
  const compareBtnHtml = item.isDuplicate ? `
    <button type="button" class="ba-mini-btn${compareHighlight ? ' ba-mini-btn--accent' : ''}" data-ba-act="toggle-compare" data-ba-key="${keyEsc}">
      ${compareOpen ? 'Hide Compare' : 'Compare'}
    </button>
  ` : '';

  const showDiagnostic = (item.status === 'fuzzy' || item.status === 'unmatched' || isOtherLaw) && item.diagnostic?.reason;
  const diagnosticHtml = showDiagnostic ? `
    <div class="ba-diag-reason" data-diag-code="${_escHtml(item.diagnostic.code || '')}">
      <span>${_escHtml(item.diagnostic.reason)}</span>
      ${!isOtherLaw ? `<button type="button" class="ba-mini-btn" data-ba-act="copy-debug" data-ba-key="${keyEsc}">Copy Debug</button>` : ''}
    </div>
  ` : '';

  const previewOpen = Boolean(item._previewOpen);
  const editOpen = Boolean(item._editOpen);

  return `
    <div class="ba-item-row${isOtherLaw ? ' ba-row--other-law' : ''}" data-ba-key="${keyEsc}">
      <div class="ba-item-top">
        <input type="checkbox" class="ba-item-check" data-ba-key="${keyEsc}" ${checkedAttr} ${disabledCheck} aria-label="Select ${_escHtml(kindLabel)}">
        <div class="ba-item-main">
          <div class="ba-item-badges">
            <span class="ba-kind-badge${isHeader ? '' : ' ba-kind-badge--phrase'}">${_escHtml(kindLabel)}</span>
            <span class="ba-pill ${statusInfo.cls}">${_escHtml(statusInfo.text)}</span>
            ${similarityPillHtml}
            ${dupSelectHtml}
            ${routeHtml}
          </div>
          <div class="ba-target-snippet">${_escHtml(snippet)}</div>
          ${matchedSnippet ? `<div class="ba-matched-snippet">Matched: ${_escHtml(matchedSnippet)}</div>` : ''}
          ${diagnosticHtml}
          <div class="ba-item-actions">
            <button type="button" class="ba-mini-btn" data-ba-act="edit" data-ba-key="${keyEsc}">${editOpen ? 'Close Edit' : 'Edit'}</button>
            <button type="button" class="ba-mini-btn" data-ba-act="toggle-preview" data-ba-key="${keyEsc}">
              ${previewOpen ? 'Hide Note' : `Preview Note (${noteCount})`}
            </button>
            ${pickBtnHtml}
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

function _renderSectionsCardsHtml(sections = []) {
  return sections.map((secEntry, idx) => {
    const sec = secEntry.section || {};
    const items = [
      ...(_hasRenderableHeader(secEntry) ? [secEntry.headerMatch] : []),
      ...(secEntry.paragraphMatches || []),
      ...(secEntry.phraseMatches || []),
    ].filter(Boolean);
    if (!items.length) return '';

    const title = sec.sectionHeading || sec.sectionTitle || (sections.length === 1 ? 'Matched Targets' : `Section ${idx + 1}`);
    const matchedCount = items.filter(it => it.status !== 'unmatched' && it.status !== 'other_statute').length;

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
}

function _collectGroupItems(group) {
  const out = [];
  for (const secEntry of group?.matchResult?.sections || []) {
    if (_hasRenderableHeader(secEntry)) out.push(secEntry.headerMatch);
    for (const par of secEntry.paragraphMatches || []) out.push(par);
    for (const pm of secEntry.phraseMatches || []) out.push(pm);
  }
  return out.filter(Boolean);
}

function _renderTreeGroupInlineFallbackHtml(group) {
  const gidEsc = _escHtml(group.groupId);
  const collected = group.fallbackCollected || { folderMentions: [], ancestorGroups: [] };
  const targetMap = new Map();
  const chips = [];

  for (const m of collected.folderMentions || []) {
    const uid = `folder:${m.id}`;
    targetMap.set(uid, m);
    const checked = group.fallbackSelectedUids?.has(uid) ? 'checked' : '';
    chips.push(`
      <label class="ba-fallback-chip" title="${_escHtml(m.snippet || m.label)}">
        <input type="checkbox" class="ba-tree-fb-cb" data-tree-group-id="${gidEsc}" data-fb-uid="${_escHtml(uid)}" ${checked}>
        <span>${_escHtml(m.label)}</span>
      </label>
    `);
  }
  for (const [gIdx, grp] of (collected.ancestorGroups || []).entries()) {
    for (const m of grp.mentions || []) {
      const uid = `anc-${gIdx}:${m.id}`;
      targetMap.set(uid, m);
      const checked = group.fallbackSelectedUids?.has(uid) ? 'checked' : '';
      chips.push(`
        <label class="ba-fallback-chip" title="${_escHtml(m.snippet || m.label)}">
          <input type="checkbox" class="ba-tree-fb-cb" data-tree-group-id="${gidEsc}" data-fb-uid="${_escHtml(uid)}" ${checked}>
          <span>${_escHtml(m.label)} (${_escHtml(grp.folderName)})</span>
        </label>
      `);
    }
  }
  group.fallbackTargetById = targetMap;

  const pickerBody = group.fallbackExpanded ? `
    <div style="margin-top:8px;display:flex;flex-direction:column;gap:8px;">
      ${chips.length ? `<div class="ba-fallback-chips">${chips.join('')}</div>` : ''}
      <div class="ba-fallback-manual">
        <input type="text" id="ba-tree-fb-input-${gidEsc}" class="ba-edit-input ba-tree-fb-input" data-tree-group-id="${gidEsc}" placeholder="Enter provision/phrase (e.g. Art. 2205(2))" aria-label="Fallback provision for ${_escHtml(group.folder?.name || 'subfolder')}">
        <button type="button" class="btn-gold" data-ba-act="apply-tree-fallback" data-tree-group-id="${gidEsc}">Match Targets</button>
      </div>
    </div>
  ` : '';

  return `
    <div class="ba-fallback-inline-note" data-tree-group-id="${gidEsc}">
      <span>No codal headers detected in "${_escHtml(group.folder?.name || 'Subfolder')}".</span>
      <button type="button" class="ba-mini-btn" data-ba-act="toggle-tree-fallback" data-tree-group-id="${gidEsc}">
        ${group.fallbackExpanded ? 'Hide Fallback Picker' : 'Pick Target Provision…'}
      </button>
      ${pickerBody}
    </div>
  `;
}

function _renderTreeGroupsPreview() {
  return _treeGroups.map(group => {
    const gidEsc = _escHtml(group.groupId);
    const items = _collectGroupItems(group);
    const matchedCount = items.filter(it => it.status !== 'unmatched' && it.status !== 'other_statute').length;
    const eligibleItems = items.filter(it =>
      it.status !== 'unmatched' &&
      it.status !== 'other_statute' &&
      (it.rects?.length > 0 || (it.isDuplicate && it.existingAnnId))
    );
    const selectableItems = eligibleItems.filter(it => !it.isDuplicate || it.duplicateAction !== 'skip');
    const allChecked = selectableItems.length > 0 && selectableItems.every(it => it._checked);
    const sectionsHtml = _renderSectionsCardsHtml(group.matchResult?.sections || []);
    const bodyHtml = sectionsHtml || _renderTreeGroupInlineFallbackHtml(group);
    const tagLabel = group.topicTag || group.folder?.name || 'Folder';
    const pdfLabel = group.targetPdf?.name || '';
    const smartBadge = group.smartResync ? '<span class="ba-pill ba-pill--sim-mid">Smart Re-Sync</span>' : '';

    return `
      <div class="ba-tree-group" data-tree-group-id="${gidEsc}">
        <div class="ba-tree-group-hd">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap;">
            <input type="checkbox" class="ba-tree-group-check" data-tree-group-id="${gidEsc}" ${allChecked ? 'checked' : ''} ${selectableItems.length === 0 ? 'disabled' : ''} aria-label="Select folder ${_escHtml(tagLabel)}">
            <button type="button" class="ba-mini-btn" data-ba-act="toggle-tree-group" data-tree-group-id="${gidEsc}" aria-expanded="${group.collapsed ? 'false' : 'true'}">${group.collapsed ? '▸' : '▾'}</button>
            <span class="ba-tree-badge">${_escHtml(tagLabel)}</span>
            ${smartBadge}
            ${pdfLabel ? `<span class="ba-hint">${_escHtml(pdfLabel)}</span>` : ''}
          </div>
          <span class="ba-sec-meta">${_escHtml(matchedCount)}/${_escHtml(items.length)} matched</span>
        </div>
        <div class="ba-tree-group-body"${group.collapsed ? ' hidden' : ''}>
          ${bodyHtml}
        </div>
      </div>
    `;
  }).join('');
}

function _renderPreviewList() {
  const listEl = document.getElementById('ba-preview-list');
  if (!listEl) return;

  if (Array.isArray(_treeGroups) && _treeGroups.length > 0) {
    listEl.innerHTML = _renderTreeGroupsPreview();
    _renderSummary();
    _updateInsertButton();
    return;
  }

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

  listEl.innerHTML = _renderSectionsCardsHtml(sections);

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

  const totalPages = Math.max(1, Number(pdfDoc?.numPages || 0) || pageTo || 1);
  const ocrSig = trueId ? computeOcrSignature(trueId, totalPages, getOcrPageData) : '';

  if (trueId && !docCache._idbChecked) {
    docCache._idbChecked = true;
    const persisted = await getCachedBulkPageTokens(trueId, totalPages, ocrSig).catch(() => null);
    if (runId !== _analyzeRunId) return null;
    if (persisted instanceof Map) {
      for (const [pgNum, val] of persisted.entries()) {
        if (!docCache.has(pgNum) && val?.pageData) {
          docCache.set(pgNum, { pageData: val.pageData, hadOcr: Boolean(val.hadOcr) });
        }
      }
    }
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

  if (trueId && totalToExtract > 0 && docCache.size > 0) {
    const updatedOcrSig = computeOcrSignature(trueId, totalPages, getOcrPageData);
    await Promise.race([
      setCachedBulkPageTokens(trueId, totalPages, updatedOcrSig, docCache).catch(() => false),
      new Promise(resolve => setTimeout(resolve, 40)),
    ]);
  }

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
  _treeRootFolder = null;
  _treeGroups = null;
  _routedStreamCacheByPdfId.clear();
  _hideFallbackPicker();
  _hideRunResults();
  _setProgress('', { visible: false });
  _updateSourceFolderBadge();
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
  const libraryPdfs = _getCanonicalLibraryPdfs().map(c => c.pdf);
  const matchResult = matchCodalSectionsToPdf(parsed, stream, {
    curPage,
    pageFrom,
    pageTo,
    existingAnnotations: _targetAnnotations || [],
    sourceFolderId: _sourceFolder?.id || '',
    combineOverviewAndPermutations: _isCombineNotesEnabled(),
    measureTextRatio: createCanvasTextRatioMeasurer(),
    targetPdfName: _targetPdf?.name || '',
    libraryPdfs,
    smartResync: _smartResync,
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
    if (_sourceFolder && !((s.matched || 0) + (s.fuzzy || 0) + (s.duplicate || 0) > 0) && !(s.otherStatute > 0)) {
      await _showFallbackPickerForInput(rawText);
    }
    const otherMsg = s.otherStatute > 0 ? `, ${s.otherStatute} other law` : '';
    _setProgress(`Matched ${s.matched || 0} exact, ${s.fuzzy || 0} fuzzy, ${s.duplicate || 0} already highlighted, ${s.unmatched || 0} not found${otherMsg}.`);
  } catch (err) {
    console.error('[BulkAnnotate] Analyze error:', err);
    _setProgress(`Analysis failed: ${err?.message || err}`, { isError: true });
    toastError(err, 'Bulk Annotate Analysis');
  } finally {
    _setBusy(false);
  }
}

function _handleRematchItem(key) {
  const pair = _findItemEntryByKey(key);
  if (!pair) return;
  const stream = pair.group?.stream || _currentStream;
  if (!stream) return;

  const inputEl = document.querySelector(`.ba-edit-input[data-ba-key="${_cssEscape(key)}"]`);
  const nextQuery = (inputEl?.value || '').trim();
  if (!nextQuery) {
    toast('Enter target text to re-match.');
    return;
  }

  const { item, group } = pair;
  const pdfId = item._targetPdfId || group?.targetPdfId || _targetTruePdfId;
  const range = group?.range || _currentRange;
  const existingAnns = _getAnnotationsListForItem(item);
  const savedNotes = item.notesHtml;
  const rematched = rematchSingleTarget(nextQuery, stream, {
    windowStart: item.windowStart,
    windowEnd: item.windowEnd,
    curPage: _isTargetPdfCurrentlyOpen(pdfId) ? (S.curPage || 1) : 1,
    pageFrom: range.pageFrom,
    pageTo: range.pageTo,
    existingAnnotations: existingAnns,
    sourceFolderId: item._sourceFolderId || _sourceFolder?.id || '',
    incomingNotesHtml: savedNotes,
    kind: item.kind,
    label: item.label,
    smartResync: item._smartResync ?? _smartResync,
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
  const pair = _findItemEntryByKey(key);
  const annsList = pair ? _getAnnotationsListForItem(pair.item) : (_targetAnnotations || []);
  const targetPdfId = pair?.item?._routedForPdfId || pair?.item?._targetPdfId || _targetTruePdfId;
  const existingAnn = annsList.find(a => String(a?.id) === String(annId));
  if (!existingAnn) return;

  _setBusy(true);
  try {
    await deleteSingleNoteFromAnn(existingAnn, noteId, {
      targetPdfId,
      targetAnnotations: annsList,
    });
    if (pair) {
      const { item } = pair;
      const dup = _detectDuplicate(
        item.rects || [],
        item.pages?.length ? item.pages : (item.page ? [item.page] : []),
        item.matchedText || item.targetText || '',
        annsList,
        {
          sourceFolderId: item._sourceFolderId || _sourceFolder?.id || '',
          incomingNotesHtml: item.notesHtml,
          smartResync: item._smartResync ?? _smartResync,
        }
      );
      item.isDuplicate = dup.isDuplicate;
      item.existingAnnId = dup.existingAnnId;
      item.duplicateReason = dup.duplicateReason;
      item.duplicateAction = dup.duplicateAction;
      item.sameFolderNoteCount = dup.sameFolderNoteCount;
      item.similarityScore = dup.similarityScore;
      item.similarityLabel = dup.similarityLabel;
      item.mostSimilarNoteId = dup.mostSimilarNoteId;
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

async function _ensureStreamAndAnnsForPdf(pdfObj, truePdfId) {
  if (!truePdfId) return null;
  const treeMatch = Array.isArray(_treeGroups)
    ? _treeGroups.find(g => g.targetPdfId === truePdfId && g.stream)
    : null;
  if (treeMatch) {
    return {
      pdfDoc: treeMatch.pdfDoc,
      stream: treeMatch.stream,
      annotations: treeMatch.annotations,
      pageFrom: treeMatch.range?.pageFrom || 1,
      pageTo: treeMatch.range?.pageTo || (treeMatch.pdfDoc?.numPages || 1),
    };
  }
  if (truePdfId === _targetTruePdfId && _currentStream && _targetPdfDoc) {
    return {
      pdfDoc: _targetPdfDoc,
      stream: _currentStream,
      annotations: _targetAnnotations,
      pageFrom: _currentRange.pageFrom,
      pageTo: _currentRange.pageTo,
    };
  }
  if (_routedStreamCacheByPdfId.has(truePdfId)) {
    return _routedStreamCacheByPdfId.get(truePdfId);
  }

  const pdfDoc = await _loadPdfDocForPdf(pdfObj, truePdfId);
  if (!pdfDoc) return null;
  const annotations = await _loadAnnotationsForPdfId(truePdfId);
  const totalPages = Math.max(1, pdfDoc.numPages || 1);
  const runId = _analyzeRunId;
  const pagesData = await _extractPagesInRange(pdfDoc, truePdfId, 1, totalPages, runId);
  if (!pagesData) return null;
  const stream = buildDocumentTextStream(pagesData);
  const entry = { pdfDoc, stream, annotations, pageFrom: 1, pageTo: totalPages };
  _routedStreamCacheByPdfId.set(truePdfId, entry);
  return entry;
}

async function _matchRoutedOtherStatuteItem(pair, targetPdfId, targetPdf) {
  const { secEntry, item, group } = pair;
  if (!item || !targetPdfId) return false;
  const resolved = await _ensureStreamAndAnnsForPdf(targetPdf, targetPdfId);
  if (!resolved?.stream) return false;

  const anns = resolved.annotations || [];
  const sourceFolderId = item._sourceFolderId || group?.folder?.id || _sourceFolder?.id || '';
  const smartResync = item._smartResync ?? _smartResync;
  let matched = null;

  if (item.kind === 'header' && secEntry?.section) {
    const clonedSec = { ...secEntry.section, statute: null, paragraphs: [], phrases: [] };
    const mr = matchCodalSectionsToPdf({ sections: [clonedSec] }, resolved.stream, {
      curPage: _isTargetPdfCurrentlyOpen(targetPdfId) ? (S.curPage || 1) : 1,
      pageFrom: resolved.pageFrom,
      pageTo: resolved.pageTo,
      existingAnnotations: anns,
      sourceFolderId,
      combineOverviewAndPermutations: _isCombineNotesEnabled(),
      measureTextRatio: createCanvasTextRatioMeasurer(),
      smartResync,
    });
    matched = mr?.sections?.[0]?.headerMatch || null;
  } else {
    matched = rematchSingleTarget(item.targetText, resolved.stream, {
      curPage: _isTargetPdfCurrentlyOpen(targetPdfId) ? (S.curPage || 1) : 1,
      pageFrom: resolved.pageFrom,
      pageTo: resolved.pageTo,
      existingAnnotations: anns,
      sourceFolderId,
      incomingNotesHtml: item.notesHtml,
      kind: item.kind,
      label: item.label,
      smartResync,
      measureTextRatio: createCanvasTextRatioMeasurer(),
    });
  }

  if (!matched || matched.status === 'unmatched' || (!matched.rects?.length && !matched.existingAnnId)) {
    item._routedForPdfId = targetPdfId;
    item._routedMatchFound = false;
    return false;
  }

  item.rects = matched.rects || [];
  item.page = matched.page || null;
  item.pages = matched.pages || [];
  item.matchedText = matched.matchedText || '';
  item.confidence = matched.confidence || 0;
  item.isDuplicate = Boolean(matched.isDuplicate);
  item.existingAnnId = matched.existingAnnId || null;
  item.duplicateReason = matched.duplicateReason || null;
  item.duplicateAction = matched.duplicateAction || 'create';
  item.sameFolderNoteCount = matched.sameFolderNoteCount || 0;
  item.similarityScore = matched.similarityScore || 0;
  item.similarityLabel = matched.similarityLabel || null;
  item.mostSimilarNoteId = matched.mostSimilarNoteId || null;
  item._routedForPdfId = targetPdfId;
  item._routedMatchFound = true;
  return true;
}

function _mergeBatchResult(target, next) {
  if (!target) return { ...next };
  return {
    targetPdfId: target.targetPdfId || next.targetPdfId,
    createdAnnIds: [...(target.createdAnnIds || []), ...(next.createdAnnIds || [])],
    appendedNotes: [...(target.appendedNotes || []), ...(next.appendedNotes || [])],
    replacedNotes: [...(target.replacedNotes || []), ...(next.replacedNotes || [])],
    itemResults: [...(target.itemResults || []), ...(next.itemResults || [])],
    touchedPages: Array.from(new Set([...(target.touchedPages || []), ...(next.touchedPages || [])])),
    totalNotesCreated: (target.totalNotesCreated || 0) + (next.totalNotesCreated || 0),
  };
}

async function runInsertSelected() {
  const hasTree = Array.isArray(_treeGroups) && _treeGroups.length > 0;
  if (_isBusy || (!_currentMatchResult && !hasTree)) return;
  if (!hasTree && !_targetTruePdfId) {
    const anyRouted = _allMatchItems().some(({ item }) => item._checked && item.status === 'other_statute' && item._routeToSuggested);
    if (!anyRouted) {
      toast('Select a Target PDF first.');
      return;
    }
  }
  if (!hasTree && _currentPdfId && _currentPdfId !== _targetTruePdfId) {
    _resetAnalysisState();
    toast('Target PDF changed — please re-analyze before inserting.');
    return;
  }

  const combineOverviewAndPermutations = _isCombineNotesEnabled();
  const color = _selectedColor || normalizeHexColor(S.activeColor) || '#c9a84c';
  const applyTagEl = document.getElementById('ba-apply-tag');
  const applyTagAllowed = !applyTagEl || applyTagEl.checked;
  const fallbackTag = _getActiveTagToApply() || '';

  const allSelected = _allMatchItems().filter(({ item }) => _isItemEligibleForInsert(item));
  if (!allSelected.length) {
    toast('Select at least one matched item to insert.');
    return;
  }

  _setBusy(true);
  try {
    const bucketsMap = new Map();
    const routedSkipped = [];

    for (const pair of allSelected) {
      const { secEntry, item, group } = pair;
      let effPdfId = item._targetPdfId || group?.targetPdfId || _targetTruePdfId;
      let effPdf = item._targetPdf || group?.targetPdf || _targetPdf;

      if (item.status === 'other_statute') {
        if (!item._routeToSuggested || !item.otherStatute?.suggestedPdfId) continue;
        const suggestedRawId = String(item.otherStatute.suggestedPdfId);
        const suggestedPdfObj = _findPdfByTrueId(suggestedRawId) || {
          id: suggestedRawId,
          name: item.otherStatute.suggestedPdfName || suggestedRawId,
        };
        effPdfId = canonicalPdfId(suggestedPdfObj, S.pdfs || []) || suggestedRawId;
        effPdf = suggestedPdfObj;
        if (item._routedForPdfId !== effPdfId) {
          await _matchRoutedOtherStatuteItem(pair, effPdfId, effPdf);
        }
        if (!item._routedMatchFound && (!item.rects?.length && !item.existingAnnId)) {
          routedSkipped.push(item.label || item.targetText || 'Other Law item');
          continue;
        }
      }

      if (!effPdfId) continue;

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

      const effSourceFolderId = item._sourceFolderId || group?.folder?.id || _sourceFolder?.id || '';
      const effTopicTag = applyTagAllowed
        ? (group ? (group.topicTag || fallbackTag) : fallbackTag)
        : '';

      const isRoutedSecondary = item.status === 'other_statute';
      const bucketKey = `${effPdfId}::${effTopicTag}::${effSourceFolderId}::${isRoutedSecondary ? 'routed' : 'primary'}`;
      let bucket = bucketsMap.get(bucketKey);
      if (!bucket) {
        bucket = {
          targetPdfId: effPdfId,
          targetPdf: effPdf,
          topicTag: effTopicTag,
          sourceFolderId: effSourceFolderId,
          sourceFolderHtml: group ? (group.html || group.folder?.notes || '') : (_sourceFolderHtml || _sourceFolder?.notes || ''),
          smartResync: Boolean(group ? group.smartResync : _smartResync),
          isRoutedSecondary,
          group,
          entries: [],
        };
        bucketsMap.set(bucketKey, bucket);
      }

      bucket.entries.push({
        key: item.key,
        label: item.label || item.targetText || '',
        action,
        existingAnnId: (action === 'append' || action === 'replace') ? item.existingAnnId : null,
        page: item.page || item.pages?.[0] || 1,
        rects: item.rects || [],
        highlighted_text: item.matchedText || item.targetText || '',
        hex_color: color,
        notes,
      });
    }

    const buckets = Array.from(bucketsMap.values()).filter(b => b.entries.length > 0);
    if (!buckets.length) {
      toast(routedSkipped.length
        ? `Could not match routed item(s) in secondary PDF (${routedSkipped[0]}).`
        : 'Select at least one matched item to insert.');
      return;
    }

    const totalEntries = buckets.reduce((sum, b) => sum + b.entries.length, 0);
    let completedEntries = 0;
    const savedBatches = [];
    const runBatchesByPdfId = new Map();
    const mergedItemResults = [];
    const mergedTouchedPages = new Set();
    let totalCreated = 0;
    let totalNotesCreated = 0;
    const syncedFolders = new Map();

    const annsCacheByPdfId = new Map();
    for (const bucket of buckets) {
      let bucketAnns = annsCacheByPdfId.get(bucket.targetPdfId);
      if (!bucketAnns) {
        if (!hasTree && bucket.targetPdfId === _targetTruePdfId && Array.isArray(_targetAnnotations)) {
          bucketAnns = _targetAnnotations;
        } else if (bucket.group && bucket.group.targetPdfId === bucket.targetPdfId && Array.isArray(bucket.group.annotations)) {
          bucketAnns = bucket.group.annotations;
        } else {
          bucketAnns = await _loadAnnotationsForPdfId(bucket.targetPdfId);
        }
        annsCacheByPdfId.set(bucket.targetPdfId, bucketAnns);
      }

      _setProgress(`Inserting ${completedEntries}/${totalEntries} annotations…`);
      const result = await createAnnotationBatch(bucket.entries, {
        targetPdfId: bucket.targetPdfId,
        targetAnnotations: bucketAnns,
        sourceFolderId: bucket.sourceFolderId,
        sourceTopic: bucket.topicTag,
        color,
        tag: bucket.topicTag || null,
        smartResync: bucket.smartResync,
        onProgress: (done) => {
          _setProgress(`Inserting ${completedEntries + done}/${totalEntries} annotations…`);
        },
      });
      completedEntries += bucket.entries.length;

      const annotatedItemResults = (result?.itemResults || []).map(ir => ({
        ...ir,
        targetPdfId: bucket.targetPdfId,
      }));
      const enrichedResult = {
        ...result,
        targetPdfId: bucket.targetPdfId,
        itemResults: annotatedItemResults,
      };

      const hasChanges = Boolean(
        enrichedResult.createdAnnIds?.length ||
        enrichedResult.appendedNotes?.length ||
        enrichedResult.replacedNotes?.length
      );

      if (hasChanges) {
        savedBatches.push({
          targetPdfId: bucket.targetPdfId,
          pdfName: bucket.targetPdf?.name || bucket.targetPdfId,
          batchResult: enrichedResult,
        });
        const prevRunBatch = runBatchesByPdfId.get(bucket.targetPdfId);
        runBatchesByPdfId.set(
          bucket.targetPdfId,
          prevRunBatch
            ? _mergeBatchResult(prevRunBatch, enrichedResult)
            : {
                ...enrichedResult,
                createdAnnIds: [...(enrichedResult.createdAnnIds || [])],
                appendedNotes: [...(enrichedResult.appendedNotes || [])],
                replacedNotes: [...(enrichedResult.replacedNotes || [])],
                itemResults: [...(enrichedResult.itemResults || [])],
                touchedPages: [...(enrichedResult.touchedPages || [])],
              }
        );

        totalCreated += enrichedResult.createdAnnIds?.length || 0;
        totalNotesCreated += enrichedResult.totalNotesCreated || 0;
        mergedItemResults.push(...annotatedItemResults);
        for (const pg of enrichedResult.touchedPages || []) {
          mergedTouchedPages.add(pg);
        }

        if (bucket.sourceFolderId) {
          const prevSync = syncedFolders.get(bucket.sourceFolderId);
          const isPrimary = !bucket.isRoutedSecondary;
          const keepPrevPdf = Boolean(prevSync && (!isPrimary || prevSync.hasPrimary));
          syncedFolders.set(bucket.sourceFolderId, {
            folderId: bucket.sourceFolderId,
            pdfId: keepPrevPdf ? prevSync.pdfId : bucket.targetPdfId,
            pdfName: keepPrevPdf ? prevSync.pdfName : (bucket.targetPdf?.name || ''),
            hasPrimary: Boolean(prevSync?.hasPrimary || isPrimary),
            notesHtml: bucket.sourceFolderHtml,
            itemCount: (prevSync?.itemCount || 0) + bucket.entries.length,
            tag: bucket.topicTag || prevSync?.tag || '',
          });
        }
      }
    }

    for (const [pdfId, runBatch] of runBatchesByPdfId.entries()) {
      _lastBatchByPdfId.set(pdfId, runBatch);
    }

    if (savedBatches.length > 0) {
      const firstBatch = savedBatches[0];
      const sourceLabel = hasTree && _treeRootFolder
        ? `${_treeRootFolder.name || 'Folder Tree'} (${syncedFolders.size || _treeGroups.length} folders)`
        : (_sourceFolder
            ? (computeFolderTopicTag(_sourceFolder.id, S.folders || []) || _sourceFolder.name || 'Folder Note')
            : (firstBatch.pdfName || 'Manual Paste'));

      pushUndoHistoryEntry({
        createdAt: Date.now(),
        pdfId: _targetTruePdfId || firstBatch.targetPdfId,
        pdfName: _targetPdf?.name || firstBatch.pdfName || '',
        sourceLabel,
        tag: fallbackTag,
        totalItems: mergedItemResults.length,
        batches: savedBatches,
      });

      for (const syncRec of syncedFolders.values()) {
        markFolderSynced(syncRec.folderId, {
          pdfId: syncRec.pdfId,
          pdfName: syncRec.pdfName,
          notesHtml: syncRec.notesHtml,
          itemCount: syncRec.itemCount,
          tag: syncRec.tag,
        });
      }
    }

    const combinedBatchResult = savedBatches.length === 1
      ? savedBatches[0].batchResult
      : {
          targetPdfId: savedBatches[0]?.targetPdfId || _targetTruePdfId,
          createdAnnIds: savedBatches.flatMap(b => b.batchResult.createdAnnIds || []),
          appendedNotes: savedBatches.flatMap(b => b.batchResult.appendedNotes || []),
          replacedNotes: savedBatches.flatMap(b => b.batchResult.replacedNotes || []),
          itemResults: mergedItemResults,
          touchedPages: Array.from(mergedTouchedPages),
          totalNotesCreated,
        };

    _lastRunResult = {
      batchResult: combinedBatchResult,
      targetPdfId: savedBatches[0]?.targetPdfId || _targetTruePdfId,
      targetPdf: _targetPdf || buckets[0]?.targetPdf || null,
      undoneIndices: new Set(),
    };

    _updateUndoVisibility();
    _renderRunResults();

    const skippedNote = routedSkipped.length ? ` (${routedSkipped.length} routed item unmatched)` : '';
    _setProgress(`Saved ${totalCreated} highlight${totalCreated === 1 ? '' : 's'} and ${totalNotesCreated} note${totalNotesCreated === 1 ? '' : 's'}${skippedNote}. Review Run Results below or click Done.`);
    toast(`Saved ${totalCreated} highlight${totalCreated === 1 ? '' : 's'} and ${totalNotesCreated} note${totalNotesCreated === 1 ? '' : 's'}.`);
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
  const inMemBatch = trueId ? _lastBatchByPdfId.get(trueId) : null;
  const histEntry = trueId ? _findLatestUndoHistoryForPdf(trueId) : null;
  if (!inMemBatch && !histEntry) return;

  _setBusy(true);
  try {
    _setProgress('Undoing last batch insert…');
    if (inMemBatch) {
      const anns = await _loadAnnotationsForPdfId(trueId);
      await undoAnnotationBatch(inMemBatch, {
        targetPdfId: trueId,
        targetAnnotations: anns,
      });
      _lastBatchByPdfId.delete(trueId);
      if (histEntry) {
        const remaining = (histEntry.batches || []).filter(b => String(b?.targetPdfId || '') !== String(trueId));
        if (remaining.length === 0) {
          removeUndoHistoryEntry(histEntry.runId);
        } else {
          removeUndoHistoryEntry(histEntry.runId);
          pushUndoHistoryEntry({ ...histEntry, batches: remaining });
        }
      }
    } else if (histEntry) {
      const matchingBatches = (histEntry.batches || []).filter(b => String(b?.targetPdfId || '') === String(trueId));
      for (const b of matchingBatches) {
        const anns = await _loadAnnotationsForPdfId(b.targetPdfId);
        await undoAnnotationBatch(b.batchResult, {
          targetPdfId: b.targetPdfId,
          targetAnnotations: anns,
        });
        _lastBatchByPdfId.delete(b.targetPdfId);
      }
      const remaining = (histEntry.batches || []).filter(b => String(b?.targetPdfId || '') !== String(trueId));
      removeUndoHistoryEntry(histEntry.runId);
      if (remaining.length > 0) {
        pushUndoHistoryEntry({ ...histEntry, batches: remaining });
      }
    }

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

async function _undoHistoryRun(runId) {
  if (_isBusy || !runId) return;
  const entry = getUndoHistory().find(e => String(e.runId) === String(runId));
  if (!entry) return;

  _setBusy(true);
  try {
    _setProgress('Undoing saved Auto-Annotate run…');
    for (const b of entry.batches || []) {
      if (!b?.targetPdfId || !b?.batchResult) continue;
      const anns = await _loadAnnotationsForPdfId(b.targetPdfId);
      await undoAnnotationBatch(b.batchResult, {
        targetPdfId: b.targetPdfId,
        targetAnnotations: anns,
      });
      _lastBatchByPdfId.delete(b.targetPdfId);
    }
    removeUndoHistoryEntry(entry.runId);
    _hideRunResults();
    _updateUndoVisibility();
    _renderUndoHistoryPanel();

    if (_currentParsed && _currentStream && _currentPdfId) {
      await _runMatchAgainstStream(_currentParsed, _currentStream, _currentRange);
    }

    _setProgress('Undid saved Auto-Annotate run.');
    toast('Undid Auto-Annotate run');
  } catch (err) {
    console.error('[BulkAnnotate] Undo history run failed:', err);
    _setProgress(`Undo failed: ${err?.message || err}`, { isError: true });
    toastError(err, 'Undo History Run');
  } finally {
    _setBusy(false);
  }
}

async function _openTargetPdfAtPage(pageNum = 1, targetPdf = _targetPdf, truePdfId = _targetTruePdfId) {
  const targetPage = Number(pageNum) > 0 ? Number(pageNum) : 1;
  if (_isTargetPdfCurrentlyOpen(truePdfId)) {
    await jumpToPage(targetPage);
    return;
  }
  if (targetPdf) {
    closeModal('mo-bulk-annotate');
    const viewerMod = await import('./viewer.js');
    if (typeof viewerMod.openPDFFromLibrary === 'function') {
      await viewerMod.openPDFFromLibrary(targetPdf, 5, { page: targetPage });
      if (targetPage > 1 && S.curPage !== targetPage) {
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

async function _clearAndPaste() {
  if (_isBusy) return;
  _clearAll();

  let pastedText = '';
  let permissionDenied = false;
  let readFailed = false;

  try {
    const clip = typeof navigator !== 'undefined' ? navigator.clipboard : null;
    if (!clip) {
      readFailed = true;
    } else {
      if (typeof clip.read === 'function') {
        try {
          const items = await clip.read();
          if (Array.isArray(items)) {
            for (const clipItem of items) {
              const types = Array.isArray(clipItem?.types) ? clipItem.types : [];
              if (types.includes('text/html') && typeof clipItem.getType === 'function') {
                const blob = await clipItem.getType('text/html');
                const html = typeof blob?.text === 'function' ? await blob.text() : String(blob || '');
                if (html && html.trim()) {
                  const md = convertPastedHtmlToMarkdown(html);
                  if (md && md.trim()) {
                    pastedText = md;
                    break;
                  }
                }
              }
              if (!pastedText && types.includes('text/plain') && typeof clipItem.getType === 'function') {
                const blob = await clipItem.getType('text/plain');
                const plain = typeof blob?.text === 'function' ? await blob.text() : String(blob || '');
                if (plain && plain.trim()) {
                  pastedText = plain;
                }
              }
            }
          }
        } catch (err) {
          if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
            permissionDenied = true;
          }
        }
      }

      if (!pastedText && typeof clip.readText === 'function') {
        try {
          const plain = await clip.readText();
          if (plain && plain.trim()) {
            pastedText = plain;
            permissionDenied = false;
          }
        } catch (err) {
          if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
            permissionDenied = true;
          } else {
            readFailed = true;
          }
        }
      }
    }
  } catch (err) {
    if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
      permissionDenied = true;
    } else {
      readFailed = true;
    }
  }

  if (permissionDenied && !pastedText) {
    toast('Clipboard permission denied. Paste manually with Ctrl+V.');
    _setProgress('Clipboard permission denied. Paste manually into the input box and click Analyze & Match.', { isError: true });
    return;
  }

  if (readFailed || !pastedText.trim()) {
    toast('Clipboard is empty or could not be read.');
    _setProgress('Clipboard is empty or unreadable. Paste manually into the input box.', { isError: true });
    return;
  }

  const inputEl = document.getElementById('ba-input');
  if (inputEl) {
    inputEl.value = pastedText;
    inputEl.dispatchEvent?.(new Event('input', { bubbles: true }));
  }
  _updateModalSubtitle();
  _updateInsertButton();

  if (_targetTruePdfId) {
    await runAnalyzeAndMatch();
  } else {
    _setProgress('Pasted from clipboard. Select a Target PDF above and click Analyze & Match.');
  }
}

function _cleanupPickUi() {
  const banner = document.getElementById('ba-pick-banner');
  if (banner) banner.hidden = true;
  if (_pickKeyHandler && typeof document !== 'undefined') {
    document.removeEventListener('keydown', _pickKeyHandler);
  }
  _pickKeyHandler = null;
}

function _abortPendingPick() {
  if (_pendingPick || typeof S.bulkPickCallback === 'function') {
    S.bulkPickCallback = null;
    _pendingPick = null;
    _cleanupPickUi();
  }
}

function _cancelPickOnPdf() {
  if (!_pendingPick && typeof S.bulkPickCallback !== 'function') return;
  _abortPendingPick();
  openModal('mo-bulk-annotate');
}

async function _startPickOnPdf(key) {
  const pair = _findItemEntryByKey(key);
  if (!pair) return;
  const { item, group } = pair;
  const pickTargetPdf = item._targetPdf || group?.targetPdf || _targetPdf;
  const pickTargetPdfId = item._targetPdfId || group?.targetPdfId || _targetTruePdfId;
  if (!pickTargetPdfId && !pickTargetPdf) {
    toast('Select a Target PDF first.');
    return;
  }

  const targetPage = Number(item.diagnostic?.closestPage || item.page || 1) || 1;
  const label = item.label || item.targetText || 'Item';
  _pendingPick = {
    key,
    targetPdf: pickTargetPdf,
    targetPdfId: pickTargetPdfId,
    returnPage: targetPage,
    prevMode: S.mode,
    label,
  };

  closeModal('mo-bulk-annotate');

  const viewerMod = await import('./viewer.js');
  if (!_isTargetPdfCurrentlyOpen(pickTargetPdfId) && pickTargetPdf) {
    if (typeof viewerMod.openPDFFromLibrary === 'function') {
      await viewerMod.openPDFFromLibrary(pickTargetPdf, 5, { page: targetPage });
    }
    if (targetPage > 1 && S.curPage !== targetPage) {
      await jumpToPage(targetPage);
    }
  } else if (targetPage >= 1) {
    await jumpToPage(targetPage);
  }

  if (S.mode !== 'text') {
    if (typeof viewerMod.setMode === 'function') {
      viewerMod.setMode('text');
    } else {
      S.mode = 'text';
    }
  }

  const banner = document.getElementById('ba-pick-banner');
  const bannerText = document.getElementById('ba-pick-banner-text');
  if (bannerText) {
    bannerText.textContent = `Select text or drag a box on ${pickTargetPdf?.name || 'PDF'} for: ${_truncateText(label, 80)}`;
  }
  if (banner) banner.hidden = false;

  if (_pickKeyHandler && typeof document !== 'undefined') {
    document.removeEventListener('keydown', _pickKeyHandler);
  }
  _pickKeyHandler = (ev) => {
    if (ev?.key === 'Escape' && _pendingPick) {
      ev.preventDefault?.();
      _cancelPickOnPdf();
    }
  };
  document?.addEventListener?.('keydown', _pickKeyHandler);

  S.bulkPickCallback = async (picked) => {
    const activePick = _pendingPick;
    _pendingPick = null;
    _cleanupPickUi();

    const rawRects = Array.isArray(picked?.rects) ? picked.rects : [];
    const normRects = rawRects.map(r => ({ ...r, n: 1 }));
    if (!normRects.length) {
      openModal('mo-bulk-annotate');
      toast('No text or box region was selected.');
      return;
    }

    const pages = Array.isArray(picked?.pages) && picked.pages.length
      ? picked.pages.map(Number).filter(p => Number.isFinite(p) && p > 0)
      : (Number(picked?.page) > 0 ? [Number(picked.page)] : [1]);
    const page = Number(picked?.page) || pages[0] || 1;
    const matchedText = String(picked?.text || '').trim() || item.targetText || '';

    const annsForDup = activePick?.targetPdfId && _isTargetPdfCurrentlyOpen(activePick.targetPdfId) && Array.isArray(S.annotations)
      ? S.annotations
      : _getAnnotationsListForItem(item);

    const dup = _detectDuplicate(normRects, pages, matchedText, annsForDup, {
      sourceFolderId: item._sourceFolderId || _sourceFolder?.id || '',
      incomingNotesHtml: item.notesHtml,
      smartResync: item._smartResync ?? _smartResync,
    });

    item.status = 'exact';
    item.confidence = 1;
    item.pickedManually = true;
    item.page = page;
    item.pages = pages;
    item.rects = normRects;
    item.matchedText = matchedText;
    item.diagnostic = null;
    item.isDuplicate = dup.isDuplicate;
    item.existingAnnId = dup.existingAnnId;
    item.duplicateReason = dup.duplicateReason;
    item.duplicateAction = dup.duplicateAction;
    item.sameFolderNoteCount = dup.sameFolderNoteCount;
    item.similarityScore = dup.similarityScore;
    item.similarityLabel = dup.similarityLabel;
    item.mostSimilarNoteId = dup.mostSimilarNoteId;
    item._checked = _computeDefaultChecked(item);

    openModal('mo-bulk-annotate');
    _rerenderSingleRow(key);
    toast(`Anchored "${_truncateText(label, 40)}" on page ${page}`);
  };
}

// ───────────────────────────────────────────────────────────────
// Event Bindings
// ───────────────────────────────────────────────────────────────

function _bindPreviewInteractions() {
  const summaryEl = document.getElementById('ba-summary');
  summaryEl?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-ba-act]');
    const hasTree = Array.isArray(_treeGroups) && _treeGroups.length > 0;
    if (!btn || (!_currentMatchResult && !hasTree)) return;
    const act = btn.dataset.baAct;
    if (act === 'select-matched') {
      for (const { item } of _allMatchItems()) {
        if (item.status === 'other_statute' && !item._routeToSuggested) {
          continue;
        }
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
  listEl?.addEventListener('change', async (e) => {
    const treeGroupCheck = e.target.closest('.ba-tree-group-check');
    if (treeGroupCheck && Array.isArray(_treeGroups)) {
      const gid = treeGroupCheck.dataset.treeGroupId;
      const group = _treeGroups.find(g => String(g.groupId) === String(gid));
      if (group) {
        for (const it of _collectGroupItems(group)) {
          if (treeGroupCheck.checked) {
            if (
              it.status !== 'unmatched' &&
              it.status !== 'other_statute' &&
              (!it.isDuplicate || it.duplicateAction !== 'skip') &&
              (it.rects?.length > 0 || (it.isDuplicate && it.existingAnnId))
            ) {
              it._checked = true;
            }
          } else {
            it._checked = false;
          }
        }
        _renderPreviewList();
      }
      return;
    }

    const treeFbCb = e.target.closest('.ba-tree-fb-cb');
    if (treeFbCb && Array.isArray(_treeGroups)) {
      const gid = treeFbCb.dataset.treeGroupId;
      const uid = treeFbCb.dataset.fbUid;
      const group = _treeGroups.find(g => String(g.groupId) === String(gid));
      if (group && uid) {
        if (!group.fallbackSelectedUids) group.fallbackSelectedUids = new Set();
        if (treeFbCb.checked) group.fallbackSelectedUids.add(uid);
        else group.fallbackSelectedUids.delete(uid);
      }
      return;
    }

    const routeCb = e.target.closest('.ba-route-cb');
    if (routeCb) {
      const key = routeCb.dataset.baKey;
      const pair = _findItemEntryByKey(key);
      if (pair) {
        pair.item._routeToSuggested = routeCb.checked;
        pair.item._checked = routeCb.checked;
        if (!routeCb.checked) {
          pair.item._routedForPdfId = null;
          pair.item._routedMatchFound = false;
        }
        _rerenderSingleRow(key);
        if (routeCb.checked && pair.item.otherStatute?.suggestedPdfId && pair.item._routedForPdfId !== pair.item.otherStatute.suggestedPdfId) {
          const sugId = String(pair.item.otherStatute.suggestedPdfId);
          const sugPdf = _findPdfByTrueId(sugId) || { id: sugId, name: pair.item.otherStatute.suggestedPdfName || sugId };
          await _matchRoutedOtherStatuteItem(pair, canonicalPdfId(sugPdf, S.pdfs || []) || sugId, sugPdf).catch(() => false);
          _rerenderSingleRow(key);
        }
      }
      return;
    }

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

    if (act === 'toggle-tree-group' && Array.isArray(_treeGroups)) {
      const gid = btn.dataset.treeGroupId;
      const group = _treeGroups.find(g => String(g.groupId) === String(gid));
      if (group) {
        group.collapsed = !group.collapsed;
        _renderPreviewList();
      }
      return;
    }

    if (act === 'toggle-tree-fallback' && Array.isArray(_treeGroups)) {
      const gid = btn.dataset.treeGroupId;
      const group = _treeGroups.find(g => String(g.groupId) === String(gid));
      if (group) {
        group.fallbackExpanded = !group.fallbackExpanded;
        _renderPreviewList();
      }
      return;
    }

    if (act === 'apply-tree-fallback' && Array.isArray(_treeGroups)) {
      const gid = btn.dataset.treeGroupId;
      await _applyTreeGroupFallback(gid);
      return;
    }

    if (act === 'jump-page') {
      const pageNum = parseInt(btn.dataset.page || '', 10);
      if (Number.isFinite(pageNum) && pageNum >= 1) {
        const pair = key ? _findItemEntryByKey(key) : null;
        const pdfObj = pair?.item?._targetPdf || _targetPdf;
        const pdfId = pair?.item?._targetPdfId || _targetTruePdfId;
        await _openTargetPdfAtPage(pageNum, pdfObj, pdfId);
      }
      return;
    }

    if (act === 'del-existing-note') {
      await _handleDeleteExistingNoteInCompare(key, btn.dataset.annId, btn.dataset.noteId);
      return;
    }

    const pair = key ? _findItemEntryByKey(key) : null;
    if (!pair) return;

    if (act === 'pick-on-pdf') {
      await _startPickOnPdf(key);
    } else if (act === 'edit') {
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
        pdfName: pair.item._targetPdf?.name || _targetPdf?.name || '',
        sourceFolderName: pair.group?.folder?.name || _sourceFolder?.name || '',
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
      const itemTargetPdfId = itemRes.targetPdfId || _lastRunResult.targetPdfId;
      _setBusy(true);
      try {
        const annsForItem = (itemTargetPdfId === _targetTruePdfId && !_treeGroups && Array.isArray(_targetAnnotations))
          ? _targetAnnotations
          : await _loadAnnotationsForPdfId(itemTargetPdfId);
        await undoSingleBatchItem(itemRes, {
          targetPdfId: itemTargetPdfId,
          targetAnnotations: annsForItem,
        });
        _pruneUndoneItemFromLastBatch(itemTargetPdfId, itemRes);
        pruneItemFromUndoHistory(itemTargetPdfId, itemRes);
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

function _collectFolderTree(rootFolder) {
  if (!rootFolder) return [];
  const allFolders = Array.isArray(S.folders) ? S.folders.filter(Boolean) : [];
  const liveRoot = (rootFolder.id ? allFolders.find(f => f.id === rootFolder.id) : null) || rootFolder;
  const result = [];
  const visited = new Set();

  const visit = (folder) => {
    if (!folder || !folder.id || visited.has(folder.id)) return;
    visited.add(folder.id);
    result.push(folder);
    const children = allFolders
      .filter(f => f.parent_folder_id === folder.id)
      .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
    for (const child of children) {
      visit(child);
    }
  };
  visit(liveRoot);
  return result;
}

function _namespaceTreeMatchResult(matchResult, group, folderSmartResync) {
  if (!matchResult?.sections) return;
  for (const secEntry of matchResult.sections) {
    const items = [
      ...(_hasRenderableHeader(secEntry) ? [secEntry.headerMatch] : []),
      ...(secEntry.paragraphMatches || []),
      ...(secEntry.phraseMatches || []),
    ].filter(Boolean);
    for (const item of items) {
      item.key = `${group.groupId}::${item.key}`;
      item._groupId = group.groupId;
      item._sourceFolderId = group.folder.id;
      item._topicTag = group.topicTag;
      item._targetPdfId = group.targetPdfId;
      item._targetPdf = group.targetPdf;
      item._smartResync = folderSmartResync;
      item._checked = _computeDefaultChecked(item);
      item._editOpen = false;
      item._previewOpen = false;
      item._compareOpen = false;
    }
  }
}

async function _applyTreeGroupFallback(groupId) {
  if (_isBusy || !Array.isArray(_treeGroups)) return;
  const group = _treeGroups.find(g => String(g.groupId) === String(groupId));
  if (!group) return;

  const selectedTargets = [];
  for (const uid of group.fallbackSelectedUids || []) {
    const t = group.fallbackTargetById?.get(uid);
    if (t) selectedTargets.push(t);
  }

  const manualInput = document.getElementById(`ba-tree-fb-input-${groupId}`)
    || document.querySelector(`.ba-tree-fb-input[data-tree-group-id="${_cssEscape(groupId)}"]`);
  const manualVal = (manualInput?.value || '').trim();
  if (manualVal) {
    for (const part of manualVal.split(';').map(s => s.trim()).filter(Boolean)) {
      selectedTargets.push(part);
    }
  }

  if (!selectedTargets.length) {
    toast('Select a provision chip or enter a target provision/phrase.');
    return;
  }

  const builtParsed = buildParsedFromSelectedTargets(group.markdown || '', selectedTargets);
  if (!builtParsed.sections.length) {
    toast('Could not build target items from the selection.');
    return;
  }
  if (!group.stream) {
    toast('No PDF stream available for this subfolder.');
    return;
  }

  const libraryPdfs = _getCanonicalLibraryPdfs().map(c => c.pdf);
  const mr = matchCodalSectionsToPdf(builtParsed, group.stream, {
    curPage: _isTargetPdfCurrentlyOpen(group.targetPdfId) ? (S.curPage || 1) : 1,
    pageFrom: group.range?.pageFrom || 1,
    pageTo: group.range?.pageTo || (group.pdfDoc?.numPages || 1),
    existingAnnotations: group.annotations || [],
    sourceFolderId: group.folder.id,
    combineOverviewAndPermutations: _isCombineNotesEnabled(),
    measureTextRatio: createCanvasTextRatioMeasurer(),
    targetPdfName: group.targetPdf?.name || '',
    libraryPdfs,
    smartResync: group.smartResync,
  });

  _namespaceTreeMatchResult(mr, group, group.smartResync);
  group.matchResult = mr;
  group.fallbackExpanded = false;
  _renderPreviewList();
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
      if (_currentMatchResult || (Array.isArray(_treeGroups) && _treeGroups.length > 0)) {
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
  document.getElementById('ba-btn-clear-paste')?.addEventListener('click', _clearAndPaste);
  document.getElementById('ba-btn-undo')?.addEventListener('click', runUndoLastBatch);
  document.getElementById('ba-btn-undo-history')?.addEventListener('click', () => {
    _undoHistoryOpen = !_undoHistoryOpen;
    _renderUndoHistoryPanel();
  });
  document.getElementById('ba-undo-history-panel')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-ba-history-undo]');
    if (!btn) return;
    await _undoHistoryRun(btn.dataset.baHistoryUndo);
  });
  document.getElementById('ba-pick-cancel-btn')?.addEventListener('click', _cancelPickOnPdf);
  document.getElementById('ba-btn-insert')?.addEventListener('click', runInsertSelected);
}

/**
 * Open the Bulk Codal Auto-Annotator modal for either the active PDF or a background Target PDF / Folder.
 */
export async function openBulkAnnotateModal(opts = {}) {
  initBulkAnnotate();
  _abortPendingPick();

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
  _smartResync = Boolean(opts?.smartResync);
  _treeRootFolder = null;
  _treeGroups = null;
  _overridePdfDocsById = opts?.targetPdfDocsById || null;
  _overrideAnnotationsById = opts?.targetAnnotationsById || null;

  const prevPdfId = _targetTruePdfId;
  _targetPdf = resolvedPdf;
  _targetTruePdfId = resolvedTrueId;
  _targetPdfDoc = opts?.targetPdfDoc || (_isTargetPdfCurrentlyOpen(resolvedTrueId) ? S.pdfDoc : (_nonOpenPdfDocs.get(resolvedTrueId) || null));

  if (Array.isArray(opts?.targetAnnotations)) {
    _targetAnnotations = opts.targetAnnotations;
    if (resolvedTrueId) _targetAnnotations._loadedForPdfId = resolvedTrueId;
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

  const syncStatus = getFolderSyncStatus(liveFolder.id, html || '');
  const smartResync = Boolean(opts?.smartResync || syncStatus?.state === 'stale');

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
    smartResync,
    autoAnalyze: opts?.autoAnalyze !== undefined ? Boolean(opts.autoAnalyze) : true,
    targetPdfDoc: opts?.targetPdfDoc || null,
    targetAnnotations: opts?.targetAnnotations || null,
    targetPdfDocsById: opts?.targetPdfDocsById || null,
    targetAnnotationsById: opts?.targetAnnotationsById || null,
  });
}

/**
 * Launch Whole-Folder + Subfolders Batch Auto-Annotate for a parent folder tree.
 */
export async function openBulkAnnotateForFolderTree(rootFolder, opts = {}) {
  if (!rootFolder) return;
  initBulkAnnotate();
  _abortPendingPick();

  const allTreeFolders = _collectFolderTree(rootFolder);
  if (!allTreeFolders.length) return;

  const loadedEntries = [];
  for (const f of allTreeFolders) {
    let html = opts?.folderNotesById && typeof opts.folderNotesById[f.id] === 'string'
      ? opts.folderNotesById[f.id]
      : f.notes;
    if (html === undefined) {
      html = await dbLoadFolderNotes(f.id, { onlyIfUnloaded: true }).catch(() => '');
    }
    const safeHtml = html || '';
    const markdown = convertPastedHtmlToMarkdown(safeHtml);
    loadedEntries.push({ folder: f, html: safeHtml, markdown });
  }

  const nonEmpty = loadedEntries.filter(e => e.markdown.trim() || _stripHtmlToPlain(e.html));
  const activeEntries = nonEmpty.length > 0 ? nonEmpty : [loadedEntries[0]];

  const liveRoot = allTreeFolders[0];
  const rootRef = resolveDefaultRefPdfForFolder(liveRoot.id);
  const rootPdf = opts?.targetPdf || rootRef?.pdf || S.curPDF || null;
  const rootTrueId = rootPdf ? canonicalPdfId(rootPdf, S.pdfs || []) : '';

  _analyzeRunId++;
  const runId = _analyzeRunId;

  _sourceFolder = liveRoot;
  _sourceFolderHtml = loadedEntries[0]?.html || '';
  _smartResync = Boolean(opts?.smartResync);
  _treeRootFolder = liveRoot;
  _treeGroups = [];
  _overridePdfDocsById = opts?.targetPdfDocsById || null;
  _overrideAnnotationsById = opts?.targetAnnotationsById || null;
  _currentParsed = null;
  _currentStream = null;
  _currentMatchResult = null;
  _currentPdfId = null;
  _routedStreamCacheByPdfId.clear();

  _targetPdf = rootPdf;
  _targetTruePdfId = rootTrueId;
  _targetPdfDoc = opts?.targetPdfDoc || (_isTargetPdfCurrentlyOpen(rootTrueId) ? S.pdfDoc : (_nonOpenPdfDocs.get(rootTrueId) || null));
  if (Array.isArray(opts?.targetAnnotations)) {
    _targetAnnotations = opts.targetAnnotations;
    if (rootTrueId) _targetAnnotations._loadedForPdfId = rootTrueId;
  } else if (_isTargetPdfCurrentlyOpen(rootTrueId) && Array.isArray(S.annotations)) {
    _targetAnnotations = S.annotations;
  } else {
    _targetAnnotations = [];
  }

  _hideFallbackPicker();
  _hideRunResults();

  const inputEl = document.getElementById('ba-input');
  if (inputEl) {
    inputEl.value = activeEntries.map(e => e.markdown).filter(Boolean).join('\n\n---\n\n');
  }

  _populateTargetPdfSelect(rootTrueId);
  _updateSourceFolderBadge();
  _updateModalSubtitle();
  _renderColorSelector();
  _syncScopeUi();
  _updateTagOption(computeFolderTopicTag(liveRoot.id, S.folders || []) || liveRoot.name || '');
  _updateUndoVisibility();
  _setActiveTab('annotate');
  _updateInsertButton();

  openModal('mo-bulk-annotate');

  _setBusy(true);
  try {
    const streamCacheByPdfId = new Map();
    const libraryPdfs = _getCanonicalLibraryPdfs().map(c => c.pdf);
    const groups = [];

    for (let i = 0; i < activeEntries.length; i++) {
      if (runId !== _analyzeRunId) return;
      const { folder, html, markdown } = activeEntries[i];
      const resolvedRef = resolveDefaultRefPdfForFolder(folder.id);
      const folderPdf = resolvedRef?.pdf || opts?.targetPdf || rootPdf || S.curPDF || null;
      const folderTruePdfId = folderPdf ? canonicalPdfId(folderPdf, S.pdfs || []) : '';
      const topicTag = computeFolderTopicTag(folder.id, S.folders || []) || folder.name || '';
      const syncStatus = getFolderSyncStatus(folder.id, html);
      const folderSmartResync = Boolean(opts?.smartResync || syncStatus?.state === 'stale');

      let streamEntry = folderTruePdfId ? streamCacheByPdfId.get(folderTruePdfId) : null;
      if (folderTruePdfId && !streamEntry) {
        const overrideDoc = opts?.targetPdfDocsById?.[folderTruePdfId]
          || (folderTruePdfId === rootTrueId ? opts?.targetPdfDoc : null)
          || null;
        const pdfDoc = await _loadPdfDocForPdf(folderPdf, folderTruePdfId, { overridePdfDoc: overrideDoc });
        if (runId !== _analyzeRunId) return;

        const overrideAnns = opts?.targetAnnotationsById?.[folderTruePdfId]
          || (folderTruePdfId === rootTrueId && Array.isArray(opts?.targetAnnotations) ? opts.targetAnnotations : null);
        const annotations = await _loadAnnotationsForPdfId(folderTruePdfId, { overrideAnnotations: overrideAnns });
        if (runId !== _analyzeRunId) return;

        if (pdfDoc) {
          const { pageFrom, pageTo } = _resolveSearchPageRange(pdfDoc);
          _setProgress(`Scanning ${folderPdf?.name || 'PDF'} (shared across subfolders)…`);
          const pagesData = await _extractPagesInRange(pdfDoc, folderTruePdfId, pageFrom, pageTo, runId);
          if (!pagesData || runId !== _analyzeRunId) return;
          const stream = buildDocumentTextStream(pagesData);
          streamEntry = { pdfDoc, stream, annotations, range: { pageFrom, pageTo } };
        } else {
          streamEntry = { pdfDoc: null, stream: null, annotations, range: { pageFrom: 1, pageTo: 1 } };
        }
        streamCacheByPdfId.set(folderTruePdfId, streamEntry);
      }

      const parsed = parseCodalAnnotations(markdown || '');
      const matchableCount = _countParsedMatchableItems(parsed);

      const group = {
        groupId: folder.id,
        folder,
        html,
        markdown,
        topicTag,
        targetPdf: folderPdf,
        targetPdfId: folderTruePdfId,
        pdfDoc: streamEntry?.pdfDoc || null,
        stream: streamEntry?.stream || null,
        annotations: streamEntry?.annotations || [],
        range: streamEntry?.range || { pageFrom: 1, pageTo: 1 },
        smartResync: folderSmartResync,
        parsed,
        matchResult: { sections: [], stats: { total: 0, matched: 0, fuzzy: 0, duplicate: 0, unmatched: 0, otherStatute: 0 } },
        fallbackCollected: null,
        fallbackSelectedUids: new Set(),
        fallbackExpanded: false,
        collapsed: false,
      };

      if (matchableCount === 0) {
        const ancestors = await _loadAncestorFoldersForFallback(folder);
        group.fallbackCollected = collectFallbackProvisionTargets({
          folderHtml: html,
          folderName: folder.name || '',
          ancestors,
        });
      } else if (streamEntry?.stream) {
        const mr = matchCodalSectionsToPdf(parsed, streamEntry.stream, {
          curPage: _isTargetPdfCurrentlyOpen(folderTruePdfId) ? (S.curPage || 1) : 1,
          pageFrom: streamEntry.range.pageFrom,
          pageTo: streamEntry.range.pageTo,
          existingAnnotations: streamEntry.annotations || [],
          sourceFolderId: folder.id,
          combineOverviewAndPermutations: _isCombineNotesEnabled(),
          measureTextRatio: createCanvasTextRatioMeasurer(),
          targetPdfName: folderPdf?.name || '',
          libraryPdfs,
          smartResync: folderSmartResync,
        });
        _namespaceTreeMatchResult(mr, group, folderSmartResync);
        group.matchResult = mr;
      }

      groups.push(group);
    }

    if (runId !== _analyzeRunId) return;
    _treeGroups = groups;

    if (rootTrueId && streamCacheByPdfId.has(rootTrueId)) {
      const rootStreamEntry = streamCacheByPdfId.get(rootTrueId);
      _currentStream = rootStreamEntry.stream;
      _currentRange = rootStreamEntry.range;
      _targetPdfDoc = rootStreamEntry.pdfDoc;
      _targetAnnotations = rootStreamEntry.annotations;
      _currentPdfId = rootTrueId;
    }

    _updateSourceFolderBadge();
    _updateModalSubtitle();
    _syncScopeUi();
    _renderPreviewList();

    const s = _recomputeAggregateStats();
    const otherMsg = s.otherStatute > 0 ? `, ${s.otherStatute} other law` : '';
    _setProgress(`Tree scan (${groups.length} folder${groups.length === 1 ? '' : 's'}): ${s.matched} exact, ${s.fuzzy} fuzzy, ${s.duplicate} already highlighted, ${s.unmatched} not found${otherMsg}.`);
  } catch (err) {
    console.error('[BulkAnnotate] Folder tree analyze error:', err);
    _setProgress(`Folder tree analysis failed: ${err?.message || err}`, { isError: true });
    toastError(err, 'Bulk Annotate Folder Tree');
  } finally {
    _setBusy(false);
  }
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
  _smartResync = false;
  _currentParsed = null;
  _currentStream = null;
  _currentMatchResult = null;
  _currentPdfId = null;
  _currentRange = { pageFrom: 1, pageTo: 1 };
  _treeRootFolder = null;
  _treeGroups = null;
  _overridePdfDocsById = null;
  _overrideAnnotationsById = null;
  _routedStreamCacheByPdfId.clear();
  _pendingPick = null;
  if (_pickKeyHandler && typeof document !== 'undefined') {
    document.removeEventListener('keydown', _pickKeyHandler);
  }
  _pickKeyHandler = null;
  _undoHistoryOpen = false;
  S.bulkPickCallback = null;
  _cleanupPickUi();
  const histPanel = typeof document !== 'undefined' ? document.getElementById('ba-undo-history-panel') : null;
  if (histPanel) {
    histPanel.hidden = true;
    histPanel.innerHTML = '';
  }
  _fallbackState = null;
  _lastRunResult = null;
  _lastDupScan = null;
  _lastBatchByPdfId.clear();
  _nonOpenPdfDocs.clear();
}
