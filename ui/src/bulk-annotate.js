// ═══════════════════════════════════════════════════════════════
// BULK ANNOTATE — UI Controller for Bulk Codal Auto-Annotator
// ═══════════════════════════════════════════════════════════════
import { S } from './state.js';
import { openModal, closeModal, toast, toastError, jumpToPage } from './ui.js';
import { getOcrPageData } from './ocr.js';
import { applySavedColorOrder, normalizeHexColor } from './colors.js';
import { safeStorageGet, safeStorageSet } from './storage.js';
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
} from './bulk-annotate-engine.js';
import {
  createAnnotationBatch,
  undoAnnotationBatch,
  getActiveQuickTag,
} from './annotate.js';

const COMBINE_NOTES_STORAGE_KEY = 'la_ba_combine_overview';
const PAGE_EXTRACT_BATCH_SIZE = 15;

/** Session-scoped undo map: truePdfId -> last batchResult */
const _lastBatchByPdfId = new Map();

/** Per-pdfDoc page token cache: WeakMap<pdfDoc, Map<pageNum, { pageData, hadOcr }>> */
const _pageTokensCache = new WeakMap();

let _initialized = false;
let _selectedColor = null;
let _isBusy = false;
let _analyzeRunId = 0;

let _currentParsed = null;
let _currentStream = null;
let _currentMatchResult = null;
let _currentPdfId = null;
let _currentRange = { pageFrom: 1, pageTo: 1 };

function _getTruePdfId(pdf = S.curPDF) {
  return pdf ? String(pdf.linked_pdf_id || pdf.id || '') : '';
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

function _isCombineNotesEnabled() {
  return Boolean(document.getElementById('ba-combine-notes')?.checked);
}

function _isItemEligibleForInsert(item) {
  if (!item || !item._checked) return false;
  if (item.isDuplicate) {
    if (item.duplicateAction === 'skip') return false;
    if (item.duplicateAction === 'append') return Boolean(item.existingAnnId);
    return Array.isArray(item.rects) && item.rects.length > 0;
  }
  return item.status !== 'unmatched' && Array.isArray(item.rects) && item.rects.length > 0;
}

function _computeDefaultChecked(item) {
  if (!item || item.status === 'unmatched') return false;
  if (!Array.isArray(item.rects) || item.rects.length === 0) return false;
  if (item.isDuplicate) {
    return item.duplicateAction === 'append' || item.duplicateAction === 'create';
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
  return Boolean(
    secEntry?.headerMatch &&
    (secEntry.headerMatch.targetText || secEntry.section?.sectionHeading || secEntry.section?.headerAnchorCandidates?.length)
  );
}

function _recomputeStats(matchResult) {
  const stats = { total: 0, matched: 0, fuzzy: 0, duplicate: 0, unmatched: 0 };
  if (!matchResult?.sections) return stats;
  for (const sec of matchResult.sections) {
    const items = [
      ...(_hasRenderableHeader(sec) ? [sec.headerMatch] : []),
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
  if (analyzeBtn) analyzeBtn.disabled = _isBusy;
  if (clearBtn) clearBtn.disabled = _isBusy;
  if (undoBtn) undoBtn.disabled = _isBusy;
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
  btn.disabled = _isBusy || count === 0;
}

function _updateUndoVisibility() {
  const undoBtn = document.getElementById('ba-btn-undo');
  if (!undoBtn) return;
  const trueId = _getTruePdfId();
  const hasBatch = Boolean(trueId && _lastBatchByPdfId.has(trueId));
  undoBtn.classList.toggle('ba-hidden', !hasBatch);
}

function _updateTagOption() {
  const wrap = document.getElementById('ba-apply-tag-wrap');
  const nameEl = document.getElementById('ba-apply-tag-name');
  if (!wrap) return;
  const activeTag = getActiveQuickTag();
  if (activeTag) {
    if (nameEl) nameEl.textContent = activeTag;
    wrap.classList.remove('ba-hidden');
  } else {
    wrap.classList.add('ba-hidden');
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

function _syncScopeUi() {
  const scopeEl = document.getElementById('ba-scope');
  const rangeWrap = document.getElementById('ba-custom-range');
  const fromEl = document.getElementById('ba-page-from');
  const toEl = document.getElementById('ba-page-to');
  if (!scopeEl || !rangeWrap) return;

  const isCustom = scopeEl.value === 'custom';
  rangeWrap.classList.toggle('ba-hidden', !isCustom);

  const totalPages = Math.max(1, S.totalPages || 1);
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

function _resolveSearchPageRange() {
  const totalPages = Math.max(1, S.totalPages || S.pdfDoc?.numPages || 1);
  const curPage = Math.min(totalPages, Math.max(1, S.curPage || 1));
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

function _getStatusBadgeInfo(item) {
  if (item.status === 'unmatched') {
    return { text: 'Not Found', cls: 'ba-pill--miss' };
  }
  const pgLabel = item.page ? `Page ${item.page}` : 'Page ?';
  if (item.isDuplicate) {
    return { text: `${pgLabel} • Already Highlighted`, cls: 'ba-pill--dup' };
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

function _renderSummary() {
  const summaryEl = document.getElementById('ba-summary');
  if (!summaryEl) return;
  if (!_currentMatchResult) {
    summaryEl.innerHTML = '';
    summaryEl.classList.add('ba-hidden');
    return;
  }
  const stats = _recomputeStats(_currentMatchResult);
  summaryEl.classList.remove('ba-hidden');
  summaryEl.innerHTML = `
    <div class="ba-summary-counts">
      <span class="ba-pill ba-pill--exact">Exact: ${_escHtml(stats.matched)}</span>
      <span class="ba-pill ba-pill--fuzzy">Fuzzy: ${_escHtml(stats.fuzzy)}</span>
      <span class="ba-pill ba-pill--dup">Already Highlighted: ${_escHtml(stats.duplicate)}</span>
      <span class="ba-pill ba-pill--miss">Not Found: ${_escHtml(stats.unmatched)}</span>
    </div>
    <div class="ba-summary-acts">
      <button type="button" class="ba-mini-btn" data-ba-act="select-matched">Select All Matched</button>
      <button type="button" class="ba-mini-btn" data-ba-act="uncheck-all">Uncheck All</button>
    </div>
  `;
}

function _renderItemRowHtml(item) {
  const keyEsc = _escHtml(item.key);
  const statusInfo = _getStatusBadgeInfo(item);
  const isHeader = item.kind === 'header';
  const kindLabel = item.label || (isHeader ? 'Section Header' : 'Phrase');
  const noteCount = Array.isArray(item.notesHtml) ? item.notesHtml.filter(Boolean).length : 0;
  const checkedAttr = item._checked ? 'checked' : '';
  const disabledCheck = (item.status === 'unmatched' || (!item.rects?.length && !(item.isDuplicate && item.duplicateAction === 'append' && item.existingAnnId)))
    ? 'disabled'
    : '';
  const snippet = _truncateText(item.targetText || '', 170);
  const matchedSnippet = item.matchedText && item.matchedText !== item.targetText
    ? _truncateText(item.matchedText, 160)
    : '';

  const dupSelectHtml = item.isDuplicate ? `
    <select class="ba-dup-select" data-ba-key="${keyEsc}" aria-label="Duplicate handling">
      <option value="skip"${item.duplicateAction === 'skip' ? ' selected' : ''}>Skip</option>
      <option value="append"${item.duplicateAction === 'append' ? ' selected' : ''}>Append Notes</option>
      <option value="create"${item.duplicateAction === 'create' ? ' selected' : ''}>Create Duplicate</option>
    </select>
  ` : '';

  const pageBtnHtml = item.page ? `
    <button type="button" class="ba-mini-btn" data-ba-act="jump-page" data-page="${_escHtml(item.page)}">Page ${_escHtml(item.page)}</button>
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
          <div class="ba-item-actions">
            <button type="button" class="ba-mini-btn" data-ba-act="edit" data-ba-key="${keyEsc}">${editOpen ? 'Close Edit' : 'Edit'}</button>
            <button type="button" class="ba-mini-btn" data-ba-act="toggle-preview" data-ba-key="${keyEsc}">
              ${previewOpen ? 'Hide Note' : `Preview Note (${noteCount})`}
            </button>
            ${pageBtnHtml}
          </div>
          <div class="ba-edit-row${editOpen ? '' : ' ba-hidden'}">
            <input type="text" class="ba-edit-input" data-ba-key="${keyEsc}" value="${_escHtml(item.targetText || '')}" aria-label="Edit target phrase">
            <button type="button" class="ba-mini-btn" data-ba-act="rematch" data-ba-key="${keyEsc}">Re-match</button>
          </div>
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
    listEl.innerHTML = '<div class="ba-empty-state">No codal sections or phrase annotations were detected in the pasted text.</div>';
    _renderSummary();
    _updateInsertButton();
    return;
  }

  listEl.innerHTML = sections.map((secEntry, idx) => {
    const sec = secEntry.section || {};
    const items = [
      ...(_hasRenderableHeader(secEntry) ? [secEntry.headerMatch] : []),
      ...(secEntry.phraseMatches || []),
    ].filter(Boolean);
    if (!items.length) return '';

    const title = sec.sectionHeading || sec.sectionTitle || (sections.length === 1 ? 'Matched Phrases' : `Section ${idx + 1}`);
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
  const rowEl = document.querySelector(`.ba-item-row[data-ba-key="${CSS.escape(key)}"]`);
  if (!pair || !rowEl) {
    _renderPreviewList();
    return;
  }
  const wrapper = document.createElement('div');
  wrapper.innerHTML = _renderItemRowHtml(pair.item).trim();
  const nextRow = wrapper.firstElementChild;
  if (nextRow) {
    rowEl.replaceWith(nextRow);
  }
  _renderSummary();
  _updateInsertButton();
}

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

    // Yield to allow UI progress repaint on large documents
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
  _setProgress('', { visible: false });
  _renderPreviewList();
}

async function runAnalyzeAndMatch() {
  if (_isBusy) return;
  if (!S.pdfDoc || !S.curPDF) {
    _setProgress('Please open a PDF in the viewer before analyzing.', { isError: true });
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
  const totalItems = (parsed?.sections || []).reduce(
    (sum, s) => sum + ((s.headerAnchorCandidates?.length || s.sectionHeading) ? 1 : 0) + (s.phrases?.length || 0),
    0
  );
  if (!parsed?.sections?.length || totalItems === 0) {
    _resetAnalysisState();
    _setProgress('Could not detect any sections or quoted phrases to match.', { isError: true });
    const listEl = document.getElementById('ba-preview-list');
    if (listEl) listEl.innerHTML = '<div class="ba-empty-state">No sections or quoted phrases found. Make sure codal phrases are quoted or use Section/Article headers.</div>';
    return;
  }

  const runId = ++_analyzeRunId;
  _setBusy(true);
  try {
    const trueId = _getTruePdfId();
    const { pageFrom, pageTo } = _resolveSearchPageRange();
    _currentRange = { pageFrom, pageTo };

    _setProgress(`Preparing scan for pages ${pageFrom}–${pageTo}…`);
    const pagesData = await _extractPagesInRange(S.pdfDoc, trueId, pageFrom, pageTo, runId);
    if (!pagesData || runId !== _analyzeRunId) return;

    _setProgress('Matching codal sections and phrases against PDF text…');
    const stream = buildDocumentTextStream(pagesData);
    const matchResult = matchCodalSectionsToPdf(parsed, stream, {
      curPage: S.curPage || 1,
      pageFrom,
      pageTo,
      existingAnnotations: S.annotations || [],
      measureTextRatio: createCanvasTextRatioMeasurer(),
    });

    if (runId !== _analyzeRunId) return;

    _currentParsed = parsed;
    _currentStream = stream;
    _currentMatchResult = matchResult;
    _currentPdfId = trueId;

    _syncHeaderNotesHtml();
    for (const { item } of _allMatchItems()) {
      item._checked = _computeDefaultChecked(item);
      item._editOpen = false;
      item._previewOpen = false;
    }

    _renderPreviewList();
    const s = matchResult.stats || {};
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

  const inputEl = document.querySelector(`.ba-edit-input[data-ba-key="${CSS.escape(key)}"]`);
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
    curPage: S.curPage || 1,
    pageFrom: _currentRange.pageFrom,
    pageTo: _currentRange.pageTo,
    existingAnnotations: S.annotations || [],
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

async function runInsertSelected() {
  if (_isBusy || !_currentMatchResult) return;
  if (!S.curPDF || !S.pdfDoc) {
    toast('Open a PDF first.');
    return;
  }
  const activeTrueId = _getTruePdfId();
  if (_currentPdfId && _currentPdfId !== activeTrueId) {
    _resetAnalysisState();
    toast('Active PDF changed — please re-analyze before inserting.');
    return;
  }

  const combineOverviewAndPermutations = _isCombineNotesEnabled();
  const entries = [];
  for (const { secEntry, item } of _allMatchItems()) {
    if (!_isItemEligibleForInsert(item)) continue;

    let action = 'create';
    if (item.isDuplicate) {
      if (item.duplicateAction === 'skip') continue;
      if (item.duplicateAction === 'append' && item.existingAnnId) {
        action = 'append';
      } else {
        action = 'create';
      }
    }

    if (action === 'create' && (!Array.isArray(item.rects) || item.rects.length === 0)) continue;
    if (action === 'append' && !item.existingAnnId) continue;

    const notes = item.kind === 'header'
      ? buildSectionNotePayloads(secEntry.section, { combineOverviewAndPermutations })
      : (Array.isArray(item.notesHtml) ? item.notesHtml : []);

    entries.push({
      action,
      existingAnnId: action === 'append' ? item.existingAnnId : null,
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

  const activeTag = getActiveQuickTag();
  const applyTagChecked = Boolean(document.getElementById('ba-apply-tag')?.checked);
  const tag = activeTag && applyTagChecked ? activeTag : null;
  const color = _selectedColor || normalizeHexColor(S.activeColor) || '#c9a84c';
  const trueId = _getTruePdfId();

  _setBusy(true);
  try {
    _setProgress(`Inserting 0/${entries.length} annotations…`);
    const result = await createAnnotationBatch(entries, {
      color,
      tag,
      onProgress: (done, total) => {
        _setProgress(`Inserting ${done}/${total} annotations…`);
      },
    });

    if (trueId && (result?.createdAnnIds?.length || result?.appendedNotes?.length)) {
      _lastBatchByPdfId.set(trueId, result);
    }

    _updateUndoVisibility();
    closeModal('mo-bulk-annotate');

    if (Array.isArray(result?.touchedPages) && result.touchedPages.length > 0) {
      await jumpToPage(result.touchedPages[0]);
    }

    const createdCount = result?.createdAnnIds?.length || 0;
    const noteCount = result?.totalNotesCreated || 0;
    toast(`Inserted ${createdCount} highlight${createdCount === 1 ? '' : 's'} and ${noteCount} note${noteCount === 1 ? '' : 's'}.`);
  } catch (err) {
    console.error('[BulkAnnotate] Insert failed:', err);
    _setProgress(`Insert failed: ${err?.message || err}`, { isError: true });
    toastError(err, 'Bulk Insert Annotations');
  } finally {
    _setBusy(false);
  }
}

async function runUndoLastBatch() {
  if (_isBusy) return;
  const trueId = _getTruePdfId();
  const lastBatch = trueId ? _lastBatchByPdfId.get(trueId) : null;
  if (!lastBatch) return;

  _setBusy(true);
  try {
    _setProgress('Undoing last batch insert…');
    await undoAnnotationBatch(lastBatch);
    _lastBatchByPdfId.delete(trueId);
    _updateUndoVisibility();

    // Re-evaluate duplicate status against updated S.annotations if preview is rendered
    if (_currentParsed && _currentStream && _currentPdfId === trueId) {
      const refreshed = matchCodalSectionsToPdf(_currentParsed, _currentStream, {
        curPage: S.curPage || 1,
        pageFrom: _currentRange.pageFrom,
        pageTo: _currentRange.pageTo,
        existingAnnotations: S.annotations || [],
        measureTextRatio: createCanvasTextRatioMeasurer(),
      });
      _currentMatchResult = refreshed;
      _syncHeaderNotesHtml();
      for (const { item } of _allMatchItems()) {
        item._checked = _computeDefaultChecked(item);
        item._editOpen = false;
        item._previewOpen = false;
      }
      _renderPreviewList();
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

function _clearAll() {
  const input = document.getElementById('ba-input');
  if (input) input.value = '';
  _resetAnalysisState();
}

function _bindPreviewInteractions() {
  const summaryEl = document.getElementById('ba-summary');
  summaryEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ba-act]');
    if (!btn || !_currentMatchResult) return;
    const act = btn.dataset.baAct;
    if (act === 'select-matched') {
      for (const { item } of _allMatchItems()) {
        item._checked = item.status !== 'unmatched'
          && Array.isArray(item.rects)
          && item.rects.length > 0
          && (!item.isDuplicate || item.duplicateAction !== 'skip');
      }
      _renderPreviewList();
    } else if (act === 'uncheck-all') {
      for (const { item } of _allMatchItems()) {
        item._checked = false;
      }
      _renderPreviewList();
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
        pair.item._checked = dupSelect.value === 'append' || dupSelect.value === 'create';
        _rerenderSingleRow(key);
      }
    }
  });

  listEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ba-act]');
    if (!btn) return;
    const act = btn.dataset.baAct;
    const key = btn.dataset.baKey;

    if (act === 'jump-page') {
      const pageNum = parseInt(btn.dataset.page || '', 10);
      if (Number.isFinite(pageNum) && pageNum >= 1) {
        jumpToPage(pageNum);
      }
      return;
    }

    const pair = key ? _findItemEntryByKey(key) : null;
    if (!pair) return;

    if (act === 'edit') {
      pair.item._editOpen = !pair.item._editOpen;
      _rerenderSingleRow(key);
      if (pair.item._editOpen) {
        document.querySelector(`.ba-edit-input[data-ba-key="${CSS.escape(key)}"]`)?.focus();
      }
    } else if (act === 'rematch') {
      _handleRematchItem(key);
    } else if (act === 'toggle-preview') {
      pair.item._previewOpen = !pair.item._previewOpen;
      _rerenderSingleRow(key);
    }
  });

  listEl?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const inputEl = e.target.closest('.ba-edit-input');
    if (!inputEl) return;
    e.preventDefault();
    _handleRematchItem(inputEl.dataset.baKey);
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

  _bindSmartPaste();
  _bindPreviewInteractions();

  document.getElementById('ba-btn-analyze')?.addEventListener('click', runAnalyzeAndMatch);
  document.getElementById('ba-btn-clear')?.addEventListener('click', _clearAll);
  document.getElementById('ba-btn-undo')?.addEventListener('click', runUndoLastBatch);
  document.getElementById('ba-btn-insert')?.addEventListener('click', runInsertSelected);
}

/**
 * Open the Bulk Codal Auto-Annotator modal for the active PDF.
 */
export function openBulkAnnotateModal() {
  initBulkAnnotate();

  if (!S.pdfDoc || !S.curPDF) {
    toast('Please open a PDF in the viewer first.');
    return;
  }

  const trueId = _getTruePdfId();
  if (_currentPdfId && _currentPdfId !== trueId) {
    _resetAnalysisState();
  }

  const subEl = document.getElementById('ba-modal-sub');
  if (subEl) {
    const pdfName = S.curPDF.name || 'Active PDF';
    const curPg = S.curPage || 1;
    const totalPg = S.totalPages || S.pdfDoc?.numPages || '?';
    subEl.textContent = `${pdfName} · Page ${curPg} of ${totalPg}`;
  }

  _renderColorSelector();
  _syncScopeUi();
  _updateTagOption();
  _updateUndoVisibility();
  _updateInsertButton();

  openModal('mo-bulk-annotate');

  const inputEl = document.getElementById('ba-input');
  if (inputEl && !inputEl.value.trim()) {
    setTimeout(() => inputEl.focus(), 40);
  }
}
