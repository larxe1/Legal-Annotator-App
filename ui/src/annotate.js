// ═══════════════════════════════════════════════
// ANNOTATE — highlights, annotation panel, notes
// ═══════════════════════════════════════════════
import { S, isFolderArchived } from './state.js';
import { toast, autosave, openModal, closeModal, closeOtherPanels, jumpToPage } from './ui.js';
import { normalizeHexColor, getColorCategoryForHex } from './colors.js';
import {
  dbCreateAnnotation, dbUpdateAnnColor, dbDelAnnotation,
  dbCreateNote, dbUpdateNote, dbDelNote, broadcastAnnotationsChanged,
} from './db.js';
import { handlePaste, handleCopy, showTablePicker, insertBannerHeader, toggleGrayOut, handleEditorKeyDown, outdentLine, indentLine, applyEditorHighlight, copyFirstSummaryTable } from './tablepicker.js';
import { openPdfLinkModal, insertWebLink } from './pdflink.js';
import { safeStorageSet, safeStorageGet, scheduleDebouncedLocalAnnsSave } from './storage.js';
import {
  loadTagsForPdf, getAnnTags, addTagToAnn, removeTagFromAnn,
  getAllTopicsForCurrentPdf, renderAnnPanelTagsSection,
  initTagsPanel, toggleTagsPanel,
  getActiveQuickTag, setActiveQuickTag, onAnnDeleted,
  updateSelMenuMassTagButton
} from './tags.js';
import {
  getBacklinksForHighlight,
  ensurePdfBacklinksIndex,
  getCachedProvisionTextPages,
  resolveDefaultRefPdfForFolder,
} from './codal-ref.js';
import {
  parseNoteSourceMeta,
  wrapNoteWithSourceMeta,
  resolveHighlightProvisionKey,
  canonicalPdfId,
} from './codal-ref-engine.js';

let _codalAmendMod = null;
function _getCodalAmendMod() {
  if (_codalAmendMod) return Promise.resolve(_codalAmendMod);
  return import('./codal-amendments.js').then(m => {
    _codalAmendMod = m;
    return m;
  });
}

export {
  loadTagsForPdf, getAnnTags, addTagToAnn, removeTagFromAnn,
  getAllTopicsForCurrentPdf, renderAnnPanelTagsSection,
  initTagsPanel, toggleTagsPanel, getActiveQuickTag, setActiveQuickTag
};

function _escHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function _notifyAnnotationsChanged(pdfId = null) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('la:annotations-changed', pdfId ? { detail: { pdfId } } : undefined),
    );
  }
}

let _annIdSeq = 0;

function _nextAnnId() {
  return 'ann_' + Date.now() + '_' + (++_annIdSeq).toString(36) + Math.random().toString(36).slice(2, 5);
}

// ── Create annotation (text or box) ──
export async function createAnnotation(pageNum, rects, text, mode_) {
  if (!S.curPDF) return;
  const trueId = S.curPDF.linked_pdf_id || S.curPDF.id;
  const activeTag = getActiveQuickTag();
  const ann = {
    id: _nextAnnId(),
    pdf_file_id: trueId,
    page: pageNum,
    rects,
    highlighted_text: text,
    hex_color: normalizeHexColor(S.activeColor) || S.activeColor || '#c9a84c',
    highlight_mode: mode_,
    notes: [],
    tags: activeTag ? [activeTag] : [],
  };
  try {
    autosave('saving');
    await dbCreateAnnotation(ann);
    S.annotations.push(ann);
    invalidateAnnotationPageIndex();
    if (activeTag) {
      addTagToAnn(ann, activeTag, { skipSaveAnn: true });
    }
    // Update badge count
    S.annCounts[trueId] = (S.annCounts[trueId] || 0) + 1;
    updateAnnBadge(trueId);
    drawAnnotation(ann);
    if (S.selAnn && document.getElementById('ann-panel')?.classList.contains('open')) {
      updateAnnPanelNav(S.selAnn);
    }
    _notifyAnnotationsChanged();
    autosave('saved');
    toast(activeTag ? `Highlight saved (${activeTag})` : 'Highlight saved');
  } catch (e) {
    autosave('err');
    toast('Save failed — check connection');
  }
}

function _resolveBatchTarget(opts = {}) {
  const pdfList = Array.isArray(S.pdfs) ? S.pdfs : [];
  const trueId = canonicalPdfId(opts.targetPdfId || S.curPDF, pdfList);
  const openId = canonicalPdfId(S.curPDF, pdfList);
  const isOpen = Boolean(openId && trueId && openId === trueId);

  let annsList;
  if (isOpen) {
    if (!Array.isArray(S.annotations)) S.annotations = [];
    annsList = S.annotations;
  } else if (Array.isArray(opts.targetAnnotations)) {
    annsList = opts.targetAnnotations;
  } else if (trueId) {
    try {
      const raw = safeStorageGet('local_anns_' + trueId, '');
      const parsed = raw ? JSON.parse(raw) : [];
      annsList = Array.isArray(parsed) ? parsed : [];
    } catch {
      annsList = [];
    }
  } else {
    annsList = [];
  }

  return { trueId, openId, isOpen, annsList };
}

function _maybeWrapBatchNote(html, opts = {}) {
  const raw = String(html ?? '');
  if (!raw) return '';
  if (!opts.sourceFolderId && !opts.sourceTopic) return raw;
  if (/^\s*<div\b[^>]*\bdata-note-type\s*=\s*["'](?:case|general)["']/i.test(raw)) {
    return raw;
  }
  return wrapNoteWithSourceMeta(raw, {
    folderId: opts.sourceFolderId || '',
    topic: opts.sourceTopic || '',
    type: 'general',
  });
}

function _htmlToNormalizedPlain(html) {
  let s = String(html ?? '');
  if (!s) return '';
  s = s
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function _levenshteinBounded(a, b) {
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

function _textSimilarity(a, b) {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  const minLen = Math.min(a.length, b.length);
  if (minLen / maxLen < 0.8) return minLen / maxLen;
  const sa = a.length > 1500 ? a.slice(0, 1500) : a;
  const sb = b.length > 1500 ? b.slice(0, 1500) : b;
  return Math.max(0, 1 - _levenshteinBounded(sa, sb) / Math.max(sa.length, sb.length));
}

function _cleanupDeletedAnnTags({ annId, trueId, isOpen }) {
  if (!annId) return;
  if (isOpen) {
    onAnnDeleted(annId);
    return;
  }
  if (!trueId) return;
  try {
    const raw = safeStorageGet('local_pdf_tags_v1_' + trueId, '');
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed?.annTags && parsed.annTags[annId]) {
      delete parsed.annTags[annId];
      parsed.updatedAt = Date.now();
      safeStorageSet('local_pdf_tags_v1_' + trueId, JSON.stringify(parsed));
    }
  } catch {}
}

function _readStoredAnnTags(trueId, annId) {
  if (!trueId || !annId) return [];
  try {
    const rawTags = safeStorageGet('local_pdf_tags_v1_' + trueId, '');
    const parsedTags = rawTags ? JSON.parse(rawTags) : null;
    const list = parsedTags?.annTags?.[annId];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function _collectAnnTagsForTarget({ ann, trueId, isOpen }) {
  const out = new Set();
  for (const t of (Array.isArray(ann?.tags) ? ann.tags : [])) {
    const clean = String(t || '').trim();
    if (clean) out.add(clean);
  }
  if (isOpen) {
    for (const t of getAnnTags(ann)) {
      const clean = String(t || '').trim();
      if (clean) out.add(clean);
    }
  } else if (trueId) {
    for (const t of _readStoredAnnTags(trueId, ann?.id)) {
      const clean = String(t || '').trim();
      if (clean) out.add(clean);
    }
  }
  return out;
}

function _removeAnnFromListInPlace(annsList, annId) {
  if (!Array.isArray(annsList)) return;
  const targetId = String(annId);
  for (let idx = annsList.length - 1; idx >= 0; idx--) {
    if (String(annsList[idx]?.id) === targetId) {
      annsList.splice(idx, 1);
    }
  }
}

function _finalizeTargetMutation({ trueId, isOpen, annsList, touchedPageSet, affectedSelAnnIds }) {
  const touchedPages = Array.from(touchedPageSet || [])
    .map(Number)
    .filter(p => Number.isFinite(p) && p > 0)
    .sort((a, b) => a - b);

  if (isOpen) {
    invalidateAnnotationPageIndex();
    if (trueId) {
      updateAnnBadge(trueId);
      scheduleDebouncedLocalAnnsSave(trueId, () => S.annotations);
    }
    for (const p of touchedPages) {
      drawPageAnnotations(p);
    }
    if (S.selAnn && document.getElementById('ann-panel')?.classList.contains('open')) {
      if (affectedSelAnnIds?.has(String(S.selAnn.id))) {
        renderNotes(S.selAnn);
        renderAnnPanelTagsSection(S.selAnn);
      }
      updateAnnPanelNav(S.selAnn);
    }
  } else if (trueId) {
    updateAnnBadge(trueId);
    safeStorageSet('local_anns_' + trueId, JSON.stringify(annsList), annsList);
  }

  _notifyAnnotationsChanged(trueId);
  broadcastAnnotationsChanged(trueId);
  autosave('saved');
  return touchedPages;
}

/**
 * Persist and render a batch of bulk-created highlights and appended/replaced notes.
 * Supports both open and non-open target PDFs; suppresses per-item sync broadcasts
 * and emits one batch update at the end.
 */
export async function createAnnotationBatch(entries, opts = {}) {
  const { trueId, isOpen, annsList } = _resolveBatchTarget(opts);
  if (!trueId || !Array.isArray(entries) || !entries.length) {
    return {
      targetPdfId: trueId || '',
      createdAnnIds: [],
      appendedNotes: [],
      replacedNotes: [],
      itemResults: [],
      touchedPages: [],
      totalNotesCreated: 0,
    };
  }

  const createdAnnIds = [];
  const appendedNotes = [];
  const replacedNotes = [];
  const itemResults = [];
  const touchedPageSet = new Set();
  const affectedSelAnnIds = new Set();
  let totalNotesCreated = 0;

  const collectPages = (ann) => {
    for (const p of getAnnotationPages(ann)) {
      touchedPageSet.add(p);
    }
  };

  let mutated = false;
  let completed = false;

  autosave('saving');
  try {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) {
        opts.onProgress?.(i + 1, entries.length);
        continue;
      }

      const requestedAction = entry.action === 'replace'
        ? 'replace'
        : (entry.action === 'append' ? 'append' : 'create');
      const existing = ((requestedAction === 'append' || requestedAction === 'replace') && entry.existingAnnId)
        ? annsList.find(a => String(a.id) === String(entry.existingAnnId))
        : null;
      const tagToApply = String(entry.tag || opts.tag || '').trim();
      const itemCreatedNoteIds = [];
      const itemDeletedNotes = [];
      let tagApplied = null;

      if (existing) {
        if (!Array.isArray(existing.notes)) existing.notes = [];
        if (!existing.pdf_file_id) existing.pdf_file_id = trueId;

        if (requestedAction === 'replace') {
          const generalNotes = existing.notes.filter(n => getNoteType(n) !== 'case');
          const srcFolderId = opts.sourceFolderId ? String(opts.sourceFolderId) : '';
          const hasSameFolderNotes = Boolean(
            srcFolderId && generalNotes.some(n => parseNoteSourceMeta(n?.note_html).folderId === srcFolderId),
          );
          const notesToDelete = hasSameFolderNotes
            ? generalNotes.filter(n => parseNoteSourceMeta(n?.note_html).folderId === srcFolderId)
            : generalNotes.filter(n => !parseNoteSourceMeta(n?.note_html).folderId);

          const deleteIdSet = new Set(notesToDelete.map(n => String(n.id)));
          for (const delNote of notesToDelete) {
            await dbDelNote(delNote.id);
            mutated = true;
            const snapshot = {
              ...delNote,
              annId: existing.id,
              annotation_id: delNote.annotation_id || existing.id,
            };
            replacedNotes.push(snapshot);
            itemDeletedNotes.push(snapshot);
          }
          existing.notes = existing.notes.filter(n => !deleteIdSet.has(String(n.id)));
        }

        for (const rawHtml of (entry.notes || [])) {
          const html = _maybeWrapBatchNote(rawHtml, opts);
          if (!html) continue;
          const note = await dbCreateNote(existing.id, html, existing.notes.length, { skipBroadcast: true });
          existing.notes.push(note);
          mutated = true;
          appendedNotes.push({ annId: existing.id, noteId: note.id });
          itemCreatedNoteIds.push(note.id);
          totalNotesCreated++;
        }

        if (tagToApply) {
          await addTagToAnn(existing, tagToApply, { skipSaveAnn: true, skipRedraw: !isOpen });
          tagApplied = tagToApply;
        }

        affectedSelAnnIds.add(String(existing.id));
        collectPages(existing);
        itemResults.push({
          key: entry.key ?? String(i),
          label: entry.label || existing.highlighted_text || entry.highlighted_text || '',
          page: Number(existing.page) || Number(entry.page) || getAnnotationPages(existing)[0] || 1,
          action: requestedAction,
          annId: existing.id,
          createdNoteIds: itemCreatedNoteIds,
          deletedNotes: itemDeletedNotes,
          tagApplied,
        });
      } else {
        const page = Number(entry.page) || getAnnotationPages({ rects: entry.rects })[0] || 1;
        const ann = {
          id: _nextAnnId(),
          pdf_file_id: trueId,
          page,
          rects: Array.isArray(entry.rects) ? entry.rects : [],
          highlighted_text: entry.highlighted_text || '',
          hex_color: normalizeHexColor(entry.hex_color || opts.color || S.activeColor) || '#c9a84c',
          highlight_mode: 'text',
          notes: [],
          tags: tagToApply ? [tagToApply] : [],
        };
        await dbCreateAnnotation(ann, { skipBroadcast: true });
        annsList.push(ann);
        mutated = true;
        if (!isOpen && trueId) {
          // Immediately cancel dbCreateAnnotation's 800ms S.annotations debounced write
          safeStorageSet('local_anns_' + trueId, JSON.stringify(annsList), annsList);
        }
        if (!S.annCounts || typeof S.annCounts !== 'object') S.annCounts = {};
        S.annCounts[trueId] = (S.annCounts[trueId] || 0) + 1;

        if (tagToApply) {
          await addTagToAnn(ann, tagToApply, { skipSaveAnn: true, skipRedraw: !isOpen });
          tagApplied = tagToApply;
        }

        const notesList = Array.isArray(entry.notes) ? entry.notes : [];
        for (let idx = 0; idx < notesList.length; idx++) {
          const html = _maybeWrapBatchNote(notesList[idx], opts);
          if (!html) continue;
          const note = await dbCreateNote(ann.id, html, ann.notes.length, { skipBroadcast: true });
          ann.notes.push(note);
          itemCreatedNoteIds.push(note.id);
          totalNotesCreated++;
        }

        createdAnnIds.push(ann.id);
        collectPages(ann);
        itemResults.push({
          key: entry.key ?? String(i),
          label: entry.label || ann.highlighted_text || '',
          page: ann.page,
          action: 'create',
          annId: ann.id,
          createdNoteIds: itemCreatedNoteIds,
          deletedNotes: [],
          tagApplied,
        });
      }

      opts.onProgress?.(i + 1, entries.length);
    }

    const touchedPages = _finalizeTargetMutation({
      trueId,
      isOpen,
      annsList,
      touchedPageSet,
      affectedSelAnnIds,
    });
    completed = true;
    return {
      targetPdfId: trueId,
      createdAnnIds,
      appendedNotes,
      replacedNotes,
      itemResults,
      touchedPages,
      totalNotesCreated,
    };
  } catch (e) {
    autosave('err');
    throw e;
  } finally {
    if (!completed && !isOpen && trueId && mutated) {
      safeStorageSet('local_anns_' + trueId, JSON.stringify(annsList), annsList);
    }
  }
}

/**
 * Undo a prior createAnnotationBatch() call by removing created highlights,
 * removing appended notes, and restoring replaced notes.
 */
export async function undoAnnotationBatch(batchResult, opts = {}) {
  if (!batchResult || typeof batchResult !== 'object') {
    return { removedAnns: 0, removedNotes: 0, restoredNotes: 0 };
  }
  const createdAnnIds = Array.isArray(batchResult.createdAnnIds) ? batchResult.createdAnnIds : [];
  const appendedNotes = Array.isArray(batchResult.appendedNotes) ? batchResult.appendedNotes : [];
  const replacedNotes = Array.isArray(batchResult.replacedNotes) ? batchResult.replacedNotes : [];
  if (!createdAnnIds.length && !appendedNotes.length && !replacedNotes.length) {
    return { removedAnns: 0, removedNotes: 0, restoredNotes: 0 };
  }

  const { trueId, isOpen, annsList } = _resolveBatchTarget({
    targetPdfId: opts.targetPdfId || batchResult.targetPdfId,
    targetAnnotations: opts.targetAnnotations,
  });

  const touchedPageSet = new Set(
    Array.isArray(batchResult.touchedPages)
      ? batchResult.touchedPages.map(Number).filter(p => Number.isFinite(p) && p > 0)
      : [],
  );
  const affectedSelAnnIds = new Set();
  let removedAnns = 0;
  let removedNotes = 0;
  let restoredNotes = 0;

  autosave('saving');
  try {
    for (const annId of createdAnnIds) {
      const existing = annsList.find(a => String(a.id) === String(annId));
      if (existing) {
        for (const p of getAnnotationPages(existing)) touchedPageSet.add(p);
        if (trueId) {
          if (!S.annCounts || typeof S.annCounts !== 'object') S.annCounts = {};
          S.annCounts[trueId] = Math.max(0, (S.annCounts[trueId] || 0) - 1);
        }
      }
      if (isOpen) {
        if (S.selAnn && String(S.selAnn.id) === String(annId)) {
          closeAnnPanel();
        }
        clearAnnMark(annId);
      }
      if (!Array.isArray(S.annotations)) S.annotations = [];
      await dbDelAnnotation(annId);
      if (!isOpen) {
        _removeAnnFromListInPlace(annsList, annId);
      }
      _cleanupDeletedAnnTags({ annId, trueId, isOpen });
      removedAnns++;
    }

    const activeList = isOpen ? (Array.isArray(S.annotations) ? S.annotations : []) : annsList;

    for (const item of appendedNotes) {
      const noteId = item?.noteId ?? item?.id;
      const annId = item?.annId ?? item?.annotation_id;
      if (!noteId) continue;
      await dbDelNote(noteId);
      const ann = activeList.find(a => String(a.id) === String(annId));
      if (ann && Array.isArray(ann.notes)) {
        for (const p of getAnnotationPages(ann)) touchedPageSet.add(p);
        const idx = ann.notes.findIndex(n => String(n.id) === String(noteId));
        if (idx !== -1) {
          ann.notes.splice(idx, 1);
        }
      }
      if (annId) affectedSelAnnIds.add(String(annId));
      removedNotes++;
    }

    const sortedReplaced = [...replacedNotes].sort(
      (a, b) => (Number(a?.order_index) || 0) - (Number(b?.order_index) || 0),
    );
    for (const rep of sortedReplaced) {
      const annId = rep?.annId ?? rep?.annotation_id;
      const noteHtml = rep?.note_html ?? rep?.note?.note_html;
      if (!annId || !noteHtml) continue;
      const ann = activeList.find(a => String(a.id) === String(annId));
      if (!ann) continue;
      if (!Array.isArray(ann.notes)) ann.notes = [];
      const orderIdx = Number.isFinite(Number(rep.order_index)) ? Number(rep.order_index) : ann.notes.length;
      const restored = await dbCreateNote(ann.id, noteHtml, orderIdx, { skipBroadcast: true });
      ann.notes.push(restored);
      ann.notes.sort((a, b) => (Number(a?.order_index) || 0) - (Number(b?.order_index) || 0));
      for (const p of getAnnotationPages(ann)) touchedPageSet.add(p);
      affectedSelAnnIds.add(String(ann.id));
      restoredNotes++;
    }

    _finalizeTargetMutation({
      trueId,
      isOpen,
      annsList: activeList,
      touchedPageSet,
      affectedSelAnnIds,
    });
    return { removedAnns, removedNotes, restoredNotes };
  } catch (e) {
    autosave('err');
    throw e;
  }
}

/**
 * Undo a single itemResult entry returned by createAnnotationBatch().
 */
export async function undoSingleBatchItem(itemResult, { targetPdfId, targetAnnotations } = {}) {
  if (!itemResult || typeof itemResult !== 'object' || !itemResult.annId) {
    return { removedAnns: 0, removedNotes: 0, restoredNotes: 0 };
  }
  const touchedPages = Number.isFinite(Number(itemResult.page)) && Number(itemResult.page) > 0
    ? [Number(itemResult.page)]
    : [];
  const miniBatch = {
    targetPdfId: targetPdfId || itemResult.targetPdfId,
    createdAnnIds: itemResult.action === 'create' ? [itemResult.annId] : [],
    appendedNotes: itemResult.action === 'create'
      ? []
      : (Array.isArray(itemResult.createdNoteIds) ? itemResult.createdNoteIds : [])
          .map(noteId => ({ annId: itemResult.annId, noteId })),
    replacedNotes: Array.isArray(itemResult.deletedNotes) ? itemResult.deletedNotes : [],
    touchedPages,
  };
  return undoAnnotationBatch(miniBatch, { targetPdfId, targetAnnotations });
}

/**
 * Merge two duplicate highlights by copying unique notes (<80% plain-text similarity)
 * and merging all tags onto keepAnn, then deleting removeAnn.
 */
export async function mergeDuplicateHighlights(keepAnn, removeAnn, { targetPdfId, targetAnnotations } = {}) {
  const effectivePdfId = targetPdfId || keepAnn?.pdf_file_id || removeAnn?.pdf_file_id;
  const { trueId, isOpen, annsList } = _resolveBatchTarget({
    targetPdfId: effectivePdfId,
    targetAnnotations,
  });

  const keepId = typeof keepAnn === 'object' ? keepAnn?.id : keepAnn;
  const removeId = typeof removeAnn === 'object' ? removeAnn?.id : removeAnn;
  const keepTarget = (keepId ? annsList.find(a => String(a.id) === String(keepId)) : null)
    || (typeof keepAnn === 'object' ? keepAnn : null);
  const removeTarget = (removeId ? annsList.find(a => String(a.id) === String(removeId)) : null)
    || (typeof removeAnn === 'object' ? removeAnn : null);

  if (!keepTarget || !removeTarget || String(keepTarget.id) === String(removeTarget.id)) {
    return { movedNotes: 0, mergedTags: [], removedAnnId: null };
  }

  if (!Array.isArray(keepTarget.notes)) keepTarget.notes = [];
  if (!keepTarget.pdf_file_id && trueId) keepTarget.pdf_file_id = trueId;

  const touchedPageSet = new Set([
    ...getAnnotationPages(keepTarget),
    ...getAnnotationPages(removeTarget),
  ]);
  const affectedSelAnnIds = new Set([String(keepTarget.id)]);

  let movedNotes = 0;
  const mergedTags = [];

  autosave('saving');
  try {
    const keepPlains = keepTarget.notes
      .map(n => _htmlToNormalizedPlain(n?.note_html))
      .filter(Boolean);

    for (const cand of (Array.isArray(removeTarget.notes) ? removeTarget.notes : [])) {
      const rawHtml = String(cand?.note_html ?? '');
      if (!rawHtml.trim()) continue;
      const candPlain = _htmlToNormalizedPlain(rawHtml);
      const isDup = candPlain
        ? keepPlains.some(kp => _textSimilarity(kp, candPlain) >= 0.8)
        : keepTarget.notes.some(n => String(n?.note_html ?? '') === rawHtml);
      if (isDup) continue;

      const created = await dbCreateNote(keepTarget.id, rawHtml, keepTarget.notes.length, { skipBroadcast: true });
      keepTarget.notes.push(created);
      if (candPlain) keepPlains.push(candPlain);
      movedNotes++;
    }

    const removeTagCandidates = _collectAnnTagsForTarget({ ann: removeTarget, trueId, isOpen });
    const keepTagSet = _collectAnnTagsForTarget({ ann: keepTarget, trueId, isOpen });

    for (const rawTag of removeTagCandidates) {
      const tag = String(rawTag || '').trim();
      if (!tag || keepTagSet.has(tag)) continue;
      await addTagToAnn(keepTarget, tag, { skipSaveAnn: true, skipRedraw: !isOpen });
      keepTagSet.add(tag);
      mergedTags.push(tag);
    }

    if (trueId) {
      if (!S.annCounts || typeof S.annCounts !== 'object') S.annCounts = {};
      S.annCounts[trueId] = Math.max(0, (S.annCounts[trueId] || 1) - 1);
    }
    if (isOpen) {
      if (S.selAnn && String(S.selAnn.id) === String(removeTarget.id)) {
        closeAnnPanel();
      }
      clearAnnMark(removeTarget.id);
    }
    if (!Array.isArray(S.annotations)) S.annotations = [];
    await dbDelAnnotation(removeTarget.id);
    if (!isOpen) {
      _removeAnnFromListInPlace(annsList, removeTarget.id);
    }
    _cleanupDeletedAnnTags({ annId: removeTarget.id, trueId, isOpen });

    _finalizeTargetMutation({
      trueId,
      isOpen,
      annsList: isOpen ? S.annotations : annsList,
      touchedPageSet,
      affectedSelAnnIds,
    });
    return { movedNotes, mergedTags, removedAnnId: removeTarget.id };
  } catch (e) {
    autosave('err');
    throw e;
  }
}

/**
 * Delete a single note from an annotation (for both open and non-open PDFs).
 */
export async function deleteSingleNoteFromAnn(ann, noteId, { targetPdfId, targetAnnotations } = {}) {
  if (!ann || !noteId) return { deleted: false, annId: null, noteId: noteId || null };
  const effectivePdfId = targetPdfId || (typeof ann === 'object' ? ann.pdf_file_id : '');
  const { trueId, isOpen, annsList } = _resolveBatchTarget({
    targetPdfId: effectivePdfId,
    targetAnnotations,
  });

  const annId = typeof ann === 'object' ? ann.id : ann;
  const targetAnn = (annId ? annsList.find(a => String(a.id) === String(annId)) : null)
    || (typeof ann === 'object' ? ann : null);
  if (!targetAnn || !Array.isArray(targetAnn.notes)) {
    return { deleted: false, annId: annId || null, noteId };
  }

  const idx = targetAnn.notes.findIndex(n => String(n?.id) === String(noteId));
  if (idx === -1) {
    return { deleted: false, annId: targetAnn.id, noteId };
  }

  autosave('saving');
  try {
    targetAnn.notes.splice(idx, 1);
    await dbDelNote(noteId);

    const touchedPageSet = new Set(getAnnotationPages(targetAnn));
    const affectedSelAnnIds = new Set([String(targetAnn.id)]);
    _finalizeTargetMutation({
      trueId,
      isOpen,
      annsList: isOpen ? S.annotations : annsList,
      touchedPageSet,
      affectedSelAnnIds,
    });
    return { deleted: true, annId: targetAnn.id, noteId };
  } catch (e) {
    autosave('err');
    throw e;
  }
}

let activeNoteTab = 'general'; // 'general' | 'case'

export function getNoteType(note) {
  if (!note || !note.note_html) return 'general';
  if (note.note_html.includes('data-note-type="case"') || note.note_html.includes("data-note-type='case'")) {
    return 'case';
  }
  return 'general';
}

export function getNoteBody(note) {
  if (!note || !note.note_html) return '';
  let html = note.note_html;
  const match = html.match(/^<div\s+data-note-type=["'](?:case|general)["'][^>]*>([\s\S]*)<\/div>$/i);
  if (match) html = match[1];

  // Auto-clean any legacy corrupted markup (e.g. copied PDF highlight rects / canvas / hi-grp / absolute elements)
  if (html.includes('class="hr"') || html.includes('class="hi-grp"') || html.includes('class="ann-ov"') || html.includes('class="txt-layer"') || html.includes('position: absolute') || html.includes('position:absolute')) {
    const d = new DOMParser().parseFromString(html, 'text/html');
    d.querySelectorAll('.hi-grp, .hr, .ann-ov, .txt-layer, .draw-canvas, canvas, .srch-ov, #sel-menu, #drag-ghost').forEach(el => el.remove());
    d.querySelectorAll('*').forEach(el => {
      if (el.style.position === 'absolute' || el.style.position === 'fixed') el.remove();
    });
    html = d.body.innerHTML;
  }

  // Ensure tables have containment styling
  if (html.includes('<table') && !html.includes('note-table')) {
    html = html.replace(/<table(?:\s+[^>]*)?>/gi, '<table class="note-table" style="width:100%; max-width:100%; border-collapse:collapse; margin:10px 0; table-layout:auto; word-break:break-word;">');
  }

  return html;
}

export function wrapNoteHtml(html, type) {
  if (type === 'case') {
    return `<div data-note-type="case">${html}</div>`;
  }
  return html;
}

const LEGACY_BASE_SCALE = 1.5;

function _escAttrVal(val) {
  const s = String(val ?? '');
  return (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
    ? CSS.escape(s)
    : s.replace(/["\\]/g, '\\$&');
}

function hexToRgba(hex, alpha) {
  const norm = normalizeHexColor(hex) || '#c9a84c';
  const r = parseInt(norm.slice(1, 3), 16);
  const g = parseInt(norm.slice(3, 5), 16);
  const b = parseInt(norm.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function _clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function _hexToHsl(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (d !== 0) {
    s = d / (1 - Math.abs(2 * l - 1));
    switch (max) {
      case r: h = ((g - b) / d) % 6; break;
      case g: h = (b - r) / d + 2; break;
      case b: h = (r - g) / d + 4; break;
    }
    h = (h * 60 + 360) % 360;
  }
  return { h, s, l };
}

function _hslToHex(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hh = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hh % 2) - 1));
  let r1 = 0, g1 = 0, b1 = 0;
  if (hh < 1)      { r1 = c; g1 = x; b1 = 0; }
  else if (hh < 2) { r1 = x; g1 = c; b1 = 0; }
  else if (hh < 3) { r1 = 0; g1 = c; b1 = x; }
  else if (hh < 4) { r1 = 0; g1 = x; b1 = c; }
  else if (hh < 5) { r1 = x; g1 = 0; b1 = c; }
  else             { r1 = c; g1 = 0; b1 = x; }
  const m = l - c / 2;
  const toHex = v => Math.round(_clamp((v + m) * 255, 0, 255)).toString(16).padStart(2, '0');
  return `#${toHex(r1)}${toHex(g1)}${toHex(b1)}`;
}

/**
 * Compute an alternating A/B tone for adjacent same-color highlights.
 */
export function computeAlternatingTone(hex, isAlt) {
  const base = normalizeHexColor(hex) || '#c9a84c';
  if (!isAlt) return base;
  let { h, s, l } = _hexToHsl(base);
  if (s < 0.08) {
    l = _clamp(l > 0.72 ? l - 0.10 : l + 0.10, 0, 1);
  } else {
    h = ((h + (h >= 30 && h <= 170 ? -16 : 16)) % 360 + 360) % 360;
    s = _clamp(s + 0.06, 0.18, 0.85);
    l = l > 0.65 ? _clamp(l - 0.07, 0.36, 0.78) : _clamp(l + 0.08, 0.36, 0.78);
  }
  return _hslToHex(h, s, l);
}

// ── Multi-page rect helpers ──
export function getRectPage(r, fallbackPage) {
  const rp = Number(r?.p);
  if (Number.isFinite(rp) && rp > 0) return rp;
  const fp = Number(fallbackPage);
  if (Number.isFinite(fp) && fp > 0) return fp;
  return 0;
}

export function getAnnotationPages(ann) {
  const pages = new Set();
  const fallback = Number(ann?.page) || 0;
  if (Array.isArray(ann?.rects)) {
    for (const r of ann.rects) {
      if (!r) continue;
      const p = getRectPage(r, fallback);
      if (p > 0) pages.add(p);
    }
  }
  if (!pages.size && fallback > 0) {
    pages.add(fallback);
  }
  return Array.from(pages).sort((a, b) => a - b);
}

export function getAnnotationRectsForPage(ann, pageNum) {
  const target = Number(pageNum);
  if (!Array.isArray(ann?.rects) || !Number.isFinite(target) || target <= 0) return [];
  return ann.rects.filter(r => r && getRectPage(r, ann.page) === target);
}

// ── Quick Highlight Style Toggle ('soft' | 'underline' | 'marker') ──
const HL_STYLE_LS_KEY = 'la_highlight_style_v1';
const HL_STYLE_ORDER = ['soft', 'underline', 'marker'];
const HL_STYLE_META = {
  soft: {
    label: 'Soft',
    title: 'Highlight style: Soft + Underline (click to switch)',
    ariaLabel: 'Highlight style: Soft + Underline',
  },
  underline: {
    label: 'Line',
    title: 'Highlight style: Underline Only (click to switch)',
    ariaLabel: 'Highlight style: Underline Only',
  },
  marker: {
    label: 'Marker',
    title: 'Highlight style: Classic Marker (click to switch)',
    ariaLabel: 'Highlight style: Classic Marker',
  },
};

export function getHighlightStyle() {
  const raw = safeStorageGet(HL_STYLE_LS_KEY, 'soft');
  return HL_STYLE_ORDER.includes(raw) ? raw : 'soft';
}

export function setHighlightStyle(style) {
  const next = HL_STYLE_ORDER.includes(style) ? style : 'soft';
  safeStorageSet(HL_STYLE_LS_KEY, next);
  if (typeof document !== 'undefined') {
    if (document.documentElement) {
      document.documentElement.dataset.hlStyle = next;
    }
    const btn = document.getElementById('btn-hl-style');
    if (btn) {
      const meta = HL_STYLE_META[next];
      btn.dataset.hlStyle = next;
      btn.title = meta.title;
      btn.setAttribute('aria-label', meta.ariaLabel);
      const labelEl = btn.querySelector('.hl-style-btn__label');
      if (labelEl) labelEl.textContent = meta.label;
    }
  }
  return next;
}

export function cycleHighlightStyle() {
  const curAttr = typeof document !== 'undefined' ? document.documentElement?.dataset?.hlStyle : null;
  const cur = HL_STYLE_ORDER.includes(curAttr) ? curAttr : getHighlightStyle();
  const nextIdx = (HL_STYLE_ORDER.indexOf(cur) + 1) % HL_STYLE_ORDER.length;
  return setHighlightStyle(HL_STYLE_ORDER[nextIdx]);
}

export function initHighlightStyle() {
  const style = setHighlightStyle(getHighlightStyle());
  if (typeof document !== 'undefined') {
    const btn = document.getElementById('btn-hl-style');
    if (btn && btn.dataset.hlStyleBound !== '1') {
      btn.dataset.hlStyleBound = '1';
      btn.addEventListener('click', () => {
        cycleHighlightStyle();
      });
    }
  }
  return style;
}

/**
 * Convert a stored highlight rect (normalized [0..1] when r.n === 1, or legacy px at 1.5 scale)
 * into CSS pixel coordinates { x, y, w, h } for the page's current rendered size.
 */
export function rectToPx(r, pageOrWrap) {
  if (!r) return { x: 0, y: 0, w: 0, h: 0 };
  const rx = Number(r.x) || 0;
  const ry = Number(r.y) || 0;
  const rw = Number(r.w) || 0;
  const rh = Number(r.h) || 0;

  if (r.n === 1) {
    let pw = 0, ph = 0;
    if (typeof pageOrWrap === 'number') {
      const pg = S.pages?.[pageOrWrap];
      pw = pg?.viewport?.width || pg?.wrap?.clientWidth || 0;
      ph = pg?.viewport?.height || pg?.wrap?.clientHeight || 0;
    } else if (pageOrWrap && typeof pageOrWrap === 'object') {
      pw = pageOrWrap.width || pageOrWrap.clientWidth || pageOrWrap.offsetWidth || 0;
      ph = pageOrWrap.height || pageOrWrap.clientHeight || pageOrWrap.offsetHeight || 0;
    }
    if (!(pw > 0 && ph > 0)) {
      const fallbackPg = Object.values(S.pages || {}).find(p => p?.viewport?.width > 0 || p?.wrap?.clientWidth > 0);
      pw = fallbackPg?.viewport?.width || fallbackPg?.wrap?.clientWidth || (612 * (S.scale || LEGACY_BASE_SCALE));
      ph = fallbackPg?.viewport?.height || fallbackPg?.wrap?.clientHeight || (792 * (S.scale || LEGACY_BASE_SCALE));
    }
    return { x: rx * pw, y: ry * ph, w: rw * pw, h: rh * ph };
  }

  const ratio = (S.scale || LEGACY_BASE_SCALE) / LEGACY_BASE_SCALE;
  return { x: rx * ratio, y: ry * ratio, w: rw * ratio, h: rh * ratio };
}

/**
 * Normalize a stored rect (normalized or legacy px) into [0..1] page coordinates.
 */
export function rectToNorm(r, page) {
  if (!r) return { x: 0, y: 0, w: 0, h: 0 };
  if (r.n === 1) {
    return {
      x: Number(r.x) || 0,
      y: Number(r.y) || 0,
      w: Number(r.w) || 0,
      h: Number(r.h) || 0,
    };
  }
  const pg = typeof page === 'number' ? S.pages?.[page] : null;
  const pw = pg?.viewport?.width || pg?.wrap?.clientWidth || (612 * (S.scale || LEGACY_BASE_SCALE));
  const ph = pg?.viewport?.height || pg?.wrap?.clientHeight || (792 * (S.scale || LEGACY_BASE_SCALE));
  const px = rectToPx(r, pg?.viewport || page);
  return {
    x: pw > 0 ? px.x / pw : 0,
    y: ph > 0 ? px.y / ph : 0,
    w: pw > 0 ? px.w / pw : 0,
    h: ph > 0 ? px.h / ph : 0,
  };
}

function _compareNormReadingOrder(pageA, rA, idA, pageB, rB, idB) {
  const pageDiff = pageA - pageB;
  if (pageDiff !== 0) return pageDiff;

  const xA = rA.x, yA = rA.y, hA = rA.h;
  const xB = rB.x, yB = rB.y, hB = rB.h;

  const minH = Math.min(hA, hB);
  const overlapY = Math.min(yA + hA, yB + hB) - Math.max(yA, yB);
  const sameLine = (minH > 0 && overlapY > minH * 0.45) || (Math.abs(yA - yB) < Math.max(0.008, minH * 0.5));

  if (sameLine) {
    if (xA !== xB) return xA - xB;
  } else {
    if (yA !== yB) return yA - yB;
  }
  if (yA !== yB) return yA - yB;
  if (xA !== xB) return xA - xB;
  return idA.localeCompare(idB);
}

/**
 * Compare two annotations in natural PDF reading order:
 * page ascending -> top-to-bottom -> same-line left-to-right -> id tie-break.
 */
export function compareAnnotationsReadingOrder(a, b) {
  return _compareNormReadingOrder(
    Number(a?.page) || 0,
    rectToNorm(a?.rects?.[0], getRectPage(a?.rects?.[0], a?.page)),
    String(a?.id ?? ''),
    Number(b?.page) || 0,
    rectToNorm(b?.rects?.[0], getRectPage(b?.rects?.[0], b?.page)),
    String(b?.id ?? '')
  );
}

/**
 * Return annotations sorted in natural PDF reading order (O(1) cached for S.annotations).
 */
export function getReadingOrderAnnotations(anns = S.annotations) {
  if (!Array.isArray(anns)) return [];
  if (anns === S.annotations) {
    _ensureAnnotationIndex();
    return _orderedAnnotations || [];
  }
  return [...anns].sort(compareAnnotationsReadingOrder);
}

// ── Fast Page & ID Annotation Index ──
let _annsByPage = new Map();
let _annById = new Map();
let _annAltToneMap = new Map();
let _indexedAnnsRef = null;
let _indexedAnnsLen = -1;
let _orderedAnnotations = null;
const _tooltipHtmlCache = new Map();

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('la:codal-backlinks-updated', () => {
    _tooltipHtmlCache.clear();
    if (S.selAnn && typeof document !== 'undefined' && document.getElementById('ann-panel')?.classList.contains('open')) {
      renderAnnPanelBacklinks(S.selAnn);
    }
  });
}

export function invalidateAnnotationPageIndex() {
  _indexedAnnsRef = null;
  _indexedAnnsLen = -1;
  _orderedAnnotations = null;
  _annsByPage.clear();
  _annById.clear();
  _annAltToneMap.clear();
  _tooltipHtmlCache.clear();
}

function _ensureAnnotationIndex() {
  const anns = Array.isArray(S.annotations) ? S.annotations : [];
  if (anns !== _indexedAnnsRef || anns.length !== _indexedAnnsLen || !_orderedAnnotations) {
    _annsByPage = new Map();
    _annById = new Map();
    _annAltToneMap = new Map();
    const sortable = [];
    for (const ann of anns) {
      if (!ann) continue;
      const pages = getAnnotationPages(ann);
      const indexPages = pages.length ? pages : [Number(ann.page) || 0];
      for (const p of indexPages) {
        let list = _annsByPage.get(p);
        if (!list) {
          list = [];
          _annsByPage.set(p, list);
        }
        list.push(ann);
      }
      if (ann.id != null) _annById.set(String(ann.id), ann);
      const firstRect = ann.rects?.[0];
      const sortPage = Number(ann.page) || pages[0] || 0;
      sortable.push({
        ann,
        page: sortPage,
        norm: rectToNorm(firstRect, getRectPage(firstRect, ann.page)),
        id: String(ann.id ?? ''),
      });
    }
    sortable.sort((a, b) => _compareNormReadingOrder(a.page, a.norm, a.id, b.page, b.norm, b.id));
    _orderedAnnotations = sortable.map(item => item.ann);
    let prevColor = null;
    let prevAlt = 0;
    for (const ann of _orderedAnnotations) {
      const colorKey = (normalizeHexColor(ann?.hex_color) || String(ann?.hex_color || '#c9a84c')).toLowerCase();
      const alt = (prevColor !== null && colorKey === prevColor) ? (1 - prevAlt) : 0;
      if (ann?.id != null) {
        _annAltToneMap.set(String(ann.id), alt);
      }
      prevColor = colorKey;
      prevAlt = alt;
    }
    _indexedAnnsRef = anns;
    _indexedAnnsLen = anns.length;
  }
}

function _getAnnotationsForPage(pageNum) {
  _ensureAnnotationIndex();
  return _annsByPage.get(Number(pageNum) || 0) || [];
}

export function getAnnotationsForPage(pageNum) {
  return _getAnnotationsForPage(pageNum);
}

function _findAnnotationById(id) {
  if (id == null) return null;
  _ensureAnnotationIndex();
  const key = String(id);
  let found = _annById.get(key);
  if (!found && Array.isArray(S.annotations)) {
    found = S.annotations.find(a => String(a?.id) === key) || null;
    if (found) _annById.set(key, found);
  }
  return found || null;
}

export function getAnnotationById(id) {
  return _findAnnotationById(id) || null;
}

function _sortRectsReadingOrder(rects, pageNum) {
  if (!Array.isArray(rects)) return [];
  const valid = rects.filter(Boolean);
  if (valid.length <= 1) return valid;
  const items = valid.map((r, idx) => ({ r, norm: rectToNorm(r, pageNum), idx }));
  items.sort((a, b) => {
    const rA = a.norm;
    const rB = b.norm;
    const minH = Math.min(rA.h, rB.h);
    const overlapY = Math.min(rA.y + rA.h, rB.y + rB.h) - Math.max(rA.y, rB.y);
    const sameLine = (minH > 0 && overlapY > minH * 0.45) || (Math.abs(rA.y - rB.y) < Math.max(0.008, minH * 0.5));
    if (sameLine) {
      if (rA.x !== rB.x) return rA.x - rB.x;
    } else {
      if (rA.y !== rB.y) return rA.y - rB.y;
    }
    if (rA.y !== rB.y) return rA.y - rB.y;
    if (rA.x !== rB.x) return rA.x - rB.x;
    return a.idx - b.idx;
  });
  return items.map(it => it.r);
}

function _getHighlightTruePdfId(ann) {
  return ann?.pdf_file_id || S.curPDF?.linked_pdf_id || S.curPDF?.id || null;
}

function _getAnnTooltipSig(ann, backlinksData) {
  const notes = Array.isArray(ann?.notes) ? ann.notes : [];
  const notesSig = notes
    .map(n => `${n?.id ?? ''}:${n?.updated_at ?? n?.updatedAt ?? ''}:${n?.note_html ?? ''}`)
    .join('\x1e');
  const tags = Array.isArray(ann?.tags) ? ann.tags.join(',') : '';
  const bl = backlinksData !== undefined
    ? backlinksData
    : getBacklinksForHighlight(ann, _getHighlightTruePdfId(ann));
  const activeMentions = Array.isArray(bl?.activeMentions)
    ? bl.activeMentions
    : (Array.isArray(bl?.mentions) ? bl.mentions : []);
  const archivedCount = Number.isFinite(bl?.archivedCount)
    ? bl.archivedCount
    : (Array.isArray(bl?.archivedMentions) ? bl.archivedMentions.length : 0);
  const blSig = (activeMentions.length || archivedCount)
    ? `${bl?.provisionKey || ''}:${activeMentions.length}:${archivedCount}:${activeMentions.map(m => `${m.folderId || ''}:${m.blockIndex ?? ''}:${m.snippet || ''}`).join('\x1e')}`
    : '0';
  return [
    ann?.hex_color ?? ann?.color ?? '',
    ann?.highlighted_text ?? ann?.text ?? '',
    ann?.note ?? '',
    notes.length,
    notesSig,
    tags,
    blSig,
    S.semesters?.updatedAt || 0,
    S.archivedSubjects?.size || 0,
  ].join('\x1f');
}

function _buildAnnTooltipHtml(ann, opts = {}) {
  const trueId = opts?.truePdfId || _getHighlightTruePdfId(ann);
  const getBacklinks = typeof opts?.getBacklinks === 'function' ? opts.getBacklinks : getBacklinksForHighlight;
  const backlinks = ann ? getBacklinks(ann, trueId) : null;
  const activeMentions = Array.isArray(backlinks?.activeMentions)
    ? backlinks.activeMentions
    : (Array.isArray(backlinks?.mentions) ? backlinks.mentions : []);
  const archivedCount = Number.isFinite(backlinks?.archivedCount)
    ? backlinks.archivedCount
    : (Array.isArray(backlinks?.archivedMentions) ? backlinks.archivedMentions.length : 0);

  const cacheKey = ann?.id != null ? String(ann.id) : null;
  const sig = cacheKey ? _getAnnTooltipSig(ann, backlinks) : null;
  if (cacheKey) {
    const cached = _tooltipHtmlCache.get(cacheKey);
    if (cached && cached.sig === sig) return cached.html;
  }

  const notes = Array.isArray(ann?.notes) ? ann.notes : [];
  const genNotes = notes.filter(n => getNoteType(n) === 'general');
  const caseCount = notes.filter(n => getNoteType(n) === 'case').length;
  if (!genNotes.length && !caseCount && !activeMentions.length && !archivedCount) {
    if (cacheKey) _tooltipHtmlCache.set(cacheKey, { sig, html: '' });
    return '';
  }

  let html = '';
  const catInfo = getColorCategoryForHex(ann.hex_color);
  const dotColor = catInfo.hex_color || ann.hex_color || '#c9a84c';
  html += `<div style="display:inline-flex; align-items:center; gap:6px; font-size:11px; font-weight:600; color:var(--ink-muted, var(--muted, #b0aaa0)); margin-bottom:6px;"><span style="width:9px; height:9px; border-radius:50%; background:${_escHtml(dotColor)}; display:inline-block; flex-shrink:0;"></span><span>${_escHtml(catInfo.name)}</span></div>`;
  if (caseCount > 0) {
    const caseLabel = caseCount === 1 ? 'case' : 'cases';
    html += `<div style="display:flex; align-items:center; gap:6px; font-size:0.9em; font-weight:600; color:var(--accent, #c9a84c); background:var(--accent-soft, rgba(201,168,76,0.12)); border:1px solid var(--border-strong, rgba(201,168,76,0.35)); border-radius:6px; padding:4px 10px; margin-bottom:${(genNotes.length || activeMentions.length || archivedCount) ? '8px' : '0'};"><svg class="icon" style="width:14px;height:14px;flex-shrink:0" aria-hidden="true"><use href="#i-scale"/></svg> (${caseCount}) ${caseLabel}</div>`;
  }

  const toShow = Math.min(genNotes.length, 3);
  for (let i = 0; i < toShow; i++) {
    if (i > 0) html += '<div style="border-top: 1px solid var(--border, rgba(255,255,255,0.15)); margin: 6px 0; padding-top: 6px;"></div>';
    html += getNoteBody(genNotes[i]);
  }

  if (genNotes.length > 3) {
    html += `<div style="border-top: 1px solid var(--border, rgba(255,255,255,0.15)); margin: 6px 0; padding-top: 6px; font-size: 0.9em; color: var(--ink-muted, var(--muted, #b0aaa0)); text-align: center; font-style: italic;">...and ${genNotes.length - 3} more notes (click to view)</div>`;
  } else if (genNotes.length > 1) {
    html += `<div style="border-top: 1px solid var(--border, rgba(255,255,255,0.15)); margin: 6px 0; padding-top: 6px; font-size: 0.9em; color: var(--ink-muted, var(--muted, #b0aaa0)); text-align: center; font-style: italic;">(click to manage notes)</div>`;
  }

  if (activeMentions.length > 0 || archivedCount > 0) {
    const hasNotesAbove = genNotes.length > 0 || caseCount > 0;
    html += `<div class="ann-tooltip-backlinks" style="${hasNotesAbove ? 'border-top: 1px solid var(--border, rgba(255,255,255,0.15)); margin-top: 8px; padding-top: 8px;' : ''}">`;
    if (activeMentions.length > 0) {
      html += `<div style="font-size:10.5px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; color:var(--accent, #c9a84c); margin-bottom:5px;">Mentioned in Folder Notes (${activeMentions.length})</div>`;
      const topMentions = activeMentions.slice(0, 3);
      for (let i = 0; i < topMentions.length; i++) {
        const m = topMentions[i];
        const folderLabel = m.parentName
          ? `${m.parentName} › ${m.folderName || 'Untitled'}`
          : (m.folderName || 'Folder Notes');
        const rawSnip = String(m.snippet || '').replace(/\s+/g, ' ').trim();
        const shortSnip = rawSnip.length > 110 ? rawSnip.slice(0, 107).trimEnd() + '…' : rawSnip;
        html += `<div style="margin-bottom:${i < topMentions.length - 1 ? '5px' : '0'}; font-size:0.9em; line-height:1.35;">`;
        html += `<div style="font-weight:600; color:var(--ink, #ece6da);">${_escHtml(folderLabel)}</div>`;
        if (shortSnip) {
          html += `<div style="color:var(--ink-muted, var(--muted, #b0aaa0));">${_escHtml(shortSnip)}</div>`;
        }
        html += `</div>`;
      }
      if (activeMentions.length > 3) {
        html += `<div style="margin-top:5px; font-size:0.85em; color:var(--ink-muted, var(--muted, #b0aaa0)); font-style:italic;">+ ${activeMentions.length - 3} more (click highlight to view &amp; jump)</div>`;
      }
    }
    if (archivedCount > 0) {
      html += `<div class="ann-tip-past-note">+ ${archivedCount} mention${archivedCount === 1 ? '' : 's'} from past semesters</div>`;
    }
    html += `</div>`;
  }

  if (cacheKey) _tooltipHtmlCache.set(cacheKey, { sig, html });
  return html;
}

export function buildAnnTooltipHtmlForTest(ann, opts) {
  return _buildAnnTooltipHtml(ann, opts);
}

function _ensureAnnHiLayer(annOv) {
  if (!annOv) return null;
  let layer = annOv.querySelector('.ann-hi-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.className = 'ann-hi-layer';
    annOv.insertBefore(layer, annOv.firstChild || null);
  } else if (annOv.firstChild !== layer) {
    annOv.insertBefore(layer, annOv.firstChild);
  }
  return layer;
}

let _hoveredAnnId = null;
let _hoveredGrp = null;
let _hoverGraceTimer = null;

function _getHiGroupsById(annId) {
  if (typeof document === 'undefined' || annId == null || annId === '') return [];
  const safeId = _escAttrVal(annId);
  return Array.from(document.querySelectorAll(`.hi-grp[data-id="${safeId}"]`))
    .filter(g => !g.closest?.('#canvas-scroll-b'));
}

function _syncSpotlightClasses() {
  if (typeof document === 'undefined') return;
  const scrollEl = document.getElementById('canvas-scroll');
  if (!scrollEl) return;
  scrollEl.classList.toggle('has-hi-hover', Boolean(_hoveredAnnId));
  scrollEl.classList.toggle('has-hi-selected', Boolean(S.selAnn?.id && !S.selAnn?._isAmendmentPhrase));
}

export function syncHighlightSpotlight() {
  _syncSpotlightClasses();
}

function _setSelectedAnnHighlight(annId) {
  if (typeof document !== 'undefined') {
    document.querySelectorAll('.hi-grp.selected').forEach(g => g.classList.remove('selected'));
    if (annId != null && annId !== '') {
      for (const g of _getHiGroupsById(annId)) {
        g.classList.add('selected');
      }
    }
  }
  _syncSpotlightClasses();
}

function _setHoveredAnn(annId, grp = null) {
  const nextId = (annId != null && annId !== '') ? String(annId) : null;
  if (_hoveredAnnId && _hoveredAnnId !== nextId) {
    for (const g of _getHiGroupsById(_hoveredAnnId)) {
      g.classList.remove('is-hovered');
    }
  }
  if (_hoveredGrp && (!nextId || String(_hoveredGrp.dataset?.id ?? '') !== nextId)) {
    _hoveredGrp.classList.remove('is-hovered');
  }
  _hoveredAnnId = nextId;
  _hoveredGrp = grp;
  if (nextId) {
    const grps = _getHiGroupsById(nextId);
    for (const g of grps) g.classList.add('is-hovered');
    if (grp && !grps.includes(grp)) grp.classList.add('is-hovered');
  }
  _syncSpotlightClasses();
}

function _clearHoverState() {
  if (_hoverGraceTimer) {
    clearTimeout(_hoverGraceTimer);
    _hoverGraceTimer = null;
  }
  if (_hoveredAnnId) {
    for (const g of _getHiGroupsById(_hoveredAnnId)) {
      g.classList.remove('is-hovered');
    }
  }
  if (_hoveredGrp) {
    _hoveredGrp.classList.remove('is-hovered');
    _hoveredGrp = null;
  }
  if (typeof document !== 'undefined') {
    document.querySelectorAll('.hi-grp.is-hovered').forEach(g => g.classList.remove('is-hovered'));
  }
  _hoveredAnnId = null;
  _syncSpotlightClasses();
}

function _ensureAnnOverlayDelegation(annOv) {
  if (!annOv || annOv.dataset.annDelegated === '1') return;
  annOv.dataset.annDelegated = '1';

  annOv.addEventListener('click', (e) => {
    const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
    const hr = e.target?.closest?.('.hr');
    if (!hr) return;
    const grp = hr.closest('.hi-grp');
    if (!grp || !annOv.contains(grp)) return;
    const ann = _findAnnotationById(grp.dataset.id);
    if (!ann) return;
    e.stopPropagation();
    openAnnPanel(ann);
  });

  annOv.addEventListener('contextmenu', (e) => {
    if (e.target?.closest?.('#canvas-scroll-b') || annOv.closest?.('#canvas-scroll-b')) return;
    const hr = e.target?.closest?.('.hr');
    if (!hr) return;
    const grp = hr.closest('.hi-grp');
    if (!grp || !annOv.contains(grp)) return;
    const ann = _findAnnotationById(grp.dataset.id);
    if (!ann) return;
    openAnnContextMenu(e, ann);
  });

  annOv.addEventListener('pointerover', (e) => {
    if (annOv.closest?.('#canvas-scroll-b')) return;
    const hr = e.target?.closest?.('.hr');
    if (!hr) return;
    const grp = hr.closest('.hi-grp');
    if (!grp || !annOv.contains(grp)) return;
    const annId = String(grp.dataset.id ?? '');
    if (_hoverGraceTimer) {
      clearTimeout(_hoverGraceTimer);
      _hoverGraceTimer = null;
    }
    if (_hoveredAnnId === annId) {
      _hoveredGrp = grp;
      for (const g of _getHiGroupsById(annId)) g.classList.add('is-hovered');
      grp.classList.add('is-hovered');
      _syncSpotlightClasses();
      if (tip && tip.style.display !== 'none') moveTip(e);
      return;
    }
    _setHoveredAnn(annId, grp);
    const ann = _findAnnotationById(annId);
    if (!ann) {
      hideTip();
      return;
    }
    const html = _buildAnnTooltipHtml(ann);
    if (html) showTip(e, html);
    else hideTip();
  });

  annOv.addEventListener('pointerout', (e) => {
    if (annOv.closest?.('#canvas-scroll-b')) return;
    const hr = e.target?.closest?.('.hr');
    if (!hr) return;
    const grp = hr.closest('.hi-grp');
    if (!grp || !annOv.contains(grp)) return;
    const annId = String(grp.dataset.id ?? '');
    const relatedGrp = e.relatedTarget?.closest?.('.hi-grp');
    if (relatedGrp && String(relatedGrp.dataset?.id ?? '') === annId) return;
    if (_hoverGraceTimer) clearTimeout(_hoverGraceTimer);
    _hoverGraceTimer = setTimeout(() => {
      _hoverGraceTimer = null;
      if (_hoveredAnnId === annId && (!_hoveredGrp || _hoveredGrp === grp || !_hoveredGrp.isConnected)) {
        _clearHoverState();
        hideTip();
      }
    }, 45);
  });

  annOv.addEventListener('pointermove', (e) => {
    if (!tip || tip.style.display === 'none') return;
    if (_hoveredAnnId && _hoveredGrp) {
      moveTip(e);
      return;
    }
    const hr = e.target?.closest?.('.hr');
    if (!hr || !hr.closest('.hi-grp')) return;
    moveTip(e);
  });
}

function _buildHiGroupEl(ann, pageDims, pageNum) {
  _ensureAnnotationIndex();
  const targetPage = Number(pageNum) || Number(ann.page) || 0;
  const grp = document.createElement('div');
  const isSelected = Boolean(S.selAnn && String(S.selAnn.id) === String(ann.id));
  const isHovered = Boolean(_hoveredAnnId && _hoveredAnnId === String(ann.id));
  const isAlt = _annAltToneMap.get(String(ann.id)) === 1;
  grp.className = 'hi-grp' + (isSelected ? ' selected' : '') + (isHovered ? ' is-hovered' : '');
  grp.dataset.id = ann.id;
  grp.dataset.alt = isAlt ? '1' : '0';

  const baseColor = normalizeHexColor(ann.hex_color) || ann.hex_color || '#c9a84c';
  const toneHex = computeAlternatingTone(baseColor, isAlt);
  const markerBg = hexToRgba(toneHex, isAlt ? 0.25 : 0.38);
  grp.style.setProperty('--hi-bg-marker', markerBg);
  grp.style.setProperty('--hi-bg-soft', hexToRgba(toneHex, isAlt ? 0.08 : 0.16));
  grp.style.setProperty('--hi-bg-hover', hexToRgba(toneHex, isAlt ? 0.36 : 0.44));
  grp.style.setProperty('--hi-edge', hexToRgba(toneHex, isAlt ? 0.68 : 0.86));
  grp.style.setProperty('--hi-outline', hexToRgba(toneHex, 0.90));
  grp.style.setProperty('--hi-bg', markerBg);

  const annPages = getAnnotationPages(ann);
  const isFirstPage = annPages.length ? (targetPage === annPages[0]) : true;
  const isLastPage = annPages.length ? (targetPage === annPages[annPages.length - 1]) : true;
  const pageRects = _sortRectsReadingOrder(getAnnotationRectsForPage(ann, targetPage), targetPage);
  const pageWidthPx = pageDims?.width || pageDims?.clientWidth || 0;

  for (let i = 0; i < pageRects.length; i++) {
    const r = pageRects[i];
    const isStart = isFirstPage && i === 0;
    const isEnd = isLastPage && i === pageRects.length - 1;
    const isContStart = !isFirstPage && i === 0;
    const isContEnd = !isLastPage && i === pageRects.length - 1;
    const d = document.createElement('div');
    d.className = 'hr'
      + (isStart ? ' hr-start' : '')
      + (isEnd ? ' hr-end' : '')
      + (isContStart ? ' hr-cont-start' : '')
      + (isContEnd ? ' hr-cont-end' : '');

    if (r && r.n === 1) {
      const rw = Number(r.w) || 0;
      const xPct = ((Number(r.x) || 0) * 100).toFixed(5);
      const yPct = ((Number(r.y) || 0) * 100).toFixed(5);
      const wPct = (rw * 100).toFixed(5);
      const hPct = ((Number(r.h) || 0) * 100).toFixed(5);

      // Apply 2px inset on start/end edges for clean 4px phrase gutters.
      const approxPxW = pageWidthPx > 0 ? rw * pageWidthPx : Infinity;
      const edgeInset = approxPxW > 8 ? 2 : approxPxW > 4 ? 1 : 0;
      const insetLeft = isStart ? edgeInset : 0;
      const insetRight = isEnd ? edgeInset : 0;
      const totalInset = insetLeft + insetRight;
      const leftCss = insetLeft ? `calc(${xPct}% + ${insetLeft}px)` : `${xPct}%`;
      const widthCss = totalInset ? `max(2px, calc(${wPct}% - ${totalInset}px))` : `${wPct}%`;
      d.style.cssText = `left:${leftCss};top:${yPct}%;width:${widthCss};height:${hPct}%;`;
    } else {
      const px = rectToPx(r, pageDims || targetPage);
      const edgeInset = px.w > 8 ? 2 : px.w > 4 ? 1 : 0;
      const insetLeft = isStart ? edgeInset : 0;
      const insetRight = isEnd ? edgeInset : 0;
      const totalInset = insetLeft + insetRight;
      const leftPx = px.x + insetLeft;
      const widthPx = totalInset ? Math.max(2, px.w - totalInset) : px.w;
      d.style.cssText = `left:${leftPx}px;top:${px.y}px;width:${widthPx}px;height:${px.h}px;`;
    }
    grp.appendChild(d);
  }
  return grp;
}

// ── Draw all annotations for a single rendered page (O(pageAnns)) ──
export function drawPageAnnotations(pageNum) {
  const pg = S.pages?.[pageNum];
  if (!pg || !pg.rendered || !pg.annOv) return;
  const annOv = pg.annOv;
  _ensureAnnOverlayDelegation(annOv);
  const layer = _ensureAnnHiLayer(annOv);
  layer.textContent = '';
  if (_hoveredGrp && !_hoveredGrp.isConnected) {
    _clearHoverState();
    hideTip();
  }
  annOv.querySelectorAll('.ann-tag-pill-badge').forEach(el => el.remove());

  if (_codalAmendMod?.drawPageAmendments) {
    _codalAmendMod.drawPageAmendments(pageNum);
  } else {
    _getCodalAmendMod().then(m => m.drawPageAmendments?.(pageNum)).catch(() => {});
  }

  const pageAnns = _getAnnotationsForPage(pageNum);
  if (!pageAnns.length) return;

  const pageDims = pg.viewport || pg.wrap;
  const frag = document.createDocumentFragment();
  for (const ann of pageAnns) {
    frag.appendChild(_buildHiGroupEl(ann, pageDims, pageNum));
  }
  layer.appendChild(frag);
}

// ── Draw annotation overlay ──
export function drawAnnotation(ann) {
  if (!ann) return;
  _ensureAnnotationIndex();
  const pages = getAnnotationPages(ann);
  const toDraw = pages.length ? pages : (Number(ann.page) > 0 ? [Number(ann.page)] : []);
  for (const p of toDraw) {
    if (S.pages?.[p]?.rendered && S.pages[p]?.annOv) {
      drawPageAnnotations(p);
    }
  }
}

export function redrawAllAnnotations() {
  invalidateAnnotationPageIndex();
  for (const [pKey, pg] of Object.entries(S.pages || {})) {
    if (pg?.rendered) {
      drawPageAnnotations(Number(pKey));
    }
  }
  _notifyAnnotationsChanged();
}

export function clearAnnMark(id) {
  if (_hoveredAnnId === String(id)) {
    _clearHoverState();
    hideTip();
  }
  const safeId = _escAttrVal(id);
  document.querySelectorAll(`[data-id="${safeId}"]`).forEach(el => el.remove());
}

// ── Annotation badge helper ──
export function updateAnnBadge(pdfId) {
  document.querySelectorAll(`.li-pdf[data-id="${pdfId}"] .ann-badge`).forEach(b => {
    const count = S.annCounts[pdfId] || 0;
    if (count > 0) { b.textContent = count; b.style.display = ''; }
    else b.style.display = 'none';
  });
}

// ── Tooltip ──
let tip = null;
let _tipHtml = '';
let _tipW = 0;
let _tipH = 0;
let _tipRaf = 0;
let _pendingTipX = 0;
let _pendingTipY = 0;
// Track the real input device: touchscreen laptops report maxTouchPoints > 0
// even when the user is hovering with a mouse/touchpad, so only skip the
// hover tooltip when the last interaction was an actual finger touch.
let _lastPointerType = 'mouse';
const _trackPointer = e => { if (e.pointerType) _lastPointerType = e.pointerType; };
window.addEventListener('pointerdown', _trackPointer, { capture: true, passive: true });
window.addEventListener('pointermove', _trackPointer, { capture: true, passive: true });
window.addEventListener('resize', () => { _tipW = 0; _tipH = 0; }, { passive: true });

function _applyTipPosition(clientX, clientY) {
  if (!tip) return;
  const pad = 12;
  const w = _tipW || 420;
  const h = _tipH || 160;
  let x = clientX + 14;
  let y = clientY - 10;
  if (x + w + pad > window.innerWidth) {
    x = Math.max(pad, clientX - w - 14);
  }
  if (y + h + pad > window.innerHeight) {
    y = Math.max(pad, window.innerHeight - h - pad);
  }
  if (y < pad) y = pad;
  tip.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
}

function showTip(e, html) {
  if (_lastPointerType === 'touch' || e?.sourceCapabilities?.firesTouchEvents) return;
  if (!tip) {
    tip = document.createElement('div');
    tip.className = 'ann-hover-tip note-body';
    tip.style.cssText = 'position:fixed;left:0;top:0;will-change:transform;background:var(--surface-paper, var(--navy, #1a2540));border:1px solid var(--border-strong, var(--accent, #c9a84c));border-radius:10px;padding:14px 18px;font-size:13.5px;min-width:260px;width:max-content;max-width:min(520px,85vw);max-height:80vh;overflow-y:auto;line-height:1.6;z-index:700;pointer-events:none;color:var(--ink, var(--text, #e8e4db));box-shadow:var(--shadow-float, 0 8px 28px rgba(0,0,0,.22));word-break:break-word;';
    document.body.appendChild(tip);
  }
  if (_tipRaf) {
    cancelAnimationFrame(_tipRaf);
    _tipRaf = 0;
  }
  const htmlChanged = _tipHtml !== html;
  if (htmlChanged) {
    tip.innerHTML = html;
    _tipHtml = html;
  }
  tip.style.display = 'block';
  if (htmlChanged || !_tipW || !_tipH) {
    _tipW = tip.offsetWidth || 420;
    _tipH = tip.offsetHeight || 160;
  }
  _applyTipPosition(e.clientX, e.clientY);
}
function moveTip(e) {
  if (!tip) return;
  _pendingTipX = e.clientX;
  _pendingTipY = e.clientY;
  if (_tipRaf) return;
  _tipRaf = requestAnimationFrame(() => {
    _tipRaf = 0;
    _applyTipPosition(_pendingTipX, _pendingTipY);
  });
}
function hideTip() {
  if (_tipRaf) {
    cancelAnimationFrame(_tipRaf);
    _tipRaf = 0;
  }
  if (tip) tip.style.display = 'none';
}

export function updateAnnPanelNav(ann = S.selAnn) {
  const prevBtn = document.getElementById('ap-prev-hi');
  const nextBtn = document.getElementById('ap-next-hi');
  const posEl = document.getElementById('ap-nav-pos');
  if (!prevBtn && !nextBtn && !posEl) return;

  if (ann?._isAmendmentPhrase) {
    if (posEl) posEl.textContent = 'Amended';
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    return;
  }

  const ordered = getReadingOrderAnnotations(S.annotations);
  const total = ordered.length;
  const idx = ann ? ordered.findIndex(a => String(a.id) === String(ann.id)) : -1;

  if (posEl) {
    if (total === 0) posEl.textContent = '0 / 0';
    else if (idx === -1) posEl.textContent = `— / ${total}`;
    else posEl.textContent = `${idx + 1} / ${total}`;
  }
  if (prevBtn) prevBtn.disabled = idx <= 0;
  if (nextBtn) nextBtn.disabled = idx === -1 || idx >= total - 1;
}

export async function navigateAnnPanel(delta) {
  if (S.selAnn?._isAmendmentPhrase) return null;
  const ordered = getReadingOrderAnnotations(S.annotations);
  if (!ordered.length) return null;
  const curIdx = S.selAnn ? ordered.findIndex(a => String(a.id) === String(S.selAnn.id)) : -1;
  const nextIdx = curIdx === -1 ? (delta >= 0 ? 0 : ordered.length - 1) : curIdx + (delta >= 0 ? 1 : -1);
  if (nextIdx < 0 || nextIdx >= ordered.length) return null;

  const target = ordered[nextIdx];
  openAnnPanel(target);

  if (S.curPage !== target.page) {
    await jumpToPage(target.page, false);
  }
  if (!S.pages?.[target.page]?.rendered) {
    const { ensurePageRendered } = await import('./viewer.js');
    await ensurePageRendered(target.page);
  }
  if (String(S.selAnn?.id) !== String(target.id)) return target;

  const grps = _getHiGroupsById(target.id);
  const grp = grps[0] || document.querySelector(`.hi-grp[data-id="${_escAttrVal(target.id)}"]`);
  if (grp || grps.length) {
    _setSelectedAnnHighlight(target.id);
    if (grp) {
      (grp.querySelector('.hr') || grp).scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    }
  }
  return target;
}

let _backlinksExpanded = true;
let _backlinksIncludeArchived = false;
let _backlinksPastOpen = false;
let _backlinksRefreshing = false;
const _archivedScannedPdfs = new Set();

function _createBacklinkItemEl(m, { isArchived = false } = {}) {
  const item = document.createElement('button');
  item.type = 'button';
  item.className = isArchived ? 'ann-backlink-item is-archived' : 'ann-backlink-item';

  const folderEl = document.createElement('span');
  folderEl.className = 'ann-backlink-folder';
  const baseFolder = m.parentName
    ? `${m.parentName} › ${m.folderName || 'Untitled'}`
    : (m.folderName || 'Folder Notes');
  folderEl.textContent = (isArchived && m.subjectName)
    ? `${m.subjectName} · ${baseFolder}`
    : baseFolder;

  const snippetEl = document.createElement('span');
  snippetEl.className = 'ann-backlink-snippet';
  const rawSnip = String(m.snippet || '').replace(/\s+/g, ' ').trim();
  snippetEl.textContent = rawSnip.length > 140 ? rawSnip.slice(0, 137).trimEnd() + '…' : rawSnip;

  item.appendChild(folderEl);
  if (rawSnip) item.appendChild(snippetEl);

  item.addEventListener('click', () => {
    const folder = (S.folders || []).find(f => f && f.id === m.folderId) || {
      id: m.folderId,
      name: m.folderName || 'Folder Notes',
    };
    import('./viewer.js').then(mod => {
      mod.openFolderDocAtSnippet(folder, m.snippet, m.blockIndex);
    }).catch(err => console.error(err));
  });

  return item;
}

export function renderAnnPanelBacklinks(ann) {
  const sec = document.getElementById('ann-backlinks-section');
  if (!sec) return;
  if (!ann || ann._isAmendmentPhrase) {
    sec.hidden = true;
    sec.innerHTML = '';
    return;
  }

  const trueId = _getHighlightTruePdfId(ann);
  const bl = getBacklinksForHighlight(ann, trueId, { includeArchived: true });
  const activeMentions = Array.isArray(bl?.activeMentions)
    ? bl.activeMentions
    : (Array.isArray(bl?.mentions) ? bl.mentions : []);
  const archivedMentions = Array.isArray(bl?.archivedMentions) ? bl.archivedMentions : [];
  const archivedByTerm = Array.isArray(bl?.archivedByTerm) ? bl.archivedByTerm : [];
  const archivedCount = Number.isFinite(bl?.archivedCount) ? bl.archivedCount : archivedMentions.length;
  const totalCount = activeMentions.length + archivedCount;
  const hasArchivedLinkedFolders = Boolean(
    trueId && (S.folders || []).some(f => {
      if (!f || !f.id || !isFolderArchived(f.id)) return false;
      const res = resolveDefaultRefPdfForFolder(f.id);
      return Boolean(res && res.truePdfId === trueId);
    })
  );

  const isEligible = totalCount > 0 || Boolean(
    trueId && resolveHighlightProvisionKey(ann, getCachedProvisionTextPages(trueId))
  );

  if (!isEligible || (!totalCount && !_backlinksIncludeArchived && !hasArchivedLinkedFolders)) {
    sec.hidden = true;
    sec.innerHTML = '';
    return;
  }

  sec.hidden = false;
  sec.innerHTML = '';

  const hd = document.createElement('div');
  hd.className = 'ann-backlinks__hd';

  const headerCount = (_backlinksIncludeArchived || _backlinksPastOpen) ? totalCount : activeMentions.length;
  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'ann-backlinks__toggle';
  toggleBtn.setAttribute('aria-expanded', String(_backlinksExpanded));
  toggleBtn.style.cssText = 'background:none;border:0;padding:0;color:inherit;font:inherit;letter-spacing:inherit;text-transform:inherit;cursor:pointer;display:inline-flex;align-items:center;gap:4px;';
  toggleBtn.textContent = `${_backlinksExpanded ? '▾' : '▸'} Mentioned in Folder Notes (${headerCount})`;

  const controls = document.createElement('div');
  controls.className = 'ann-backlinks__controls';

  const archLbl = document.createElement('label');
  archLbl.style.cssText = 'display:inline-flex;align-items:center;gap:4px;cursor:pointer;color:var(--ink-muted);';
  const archChk = document.createElement('input');
  archChk.type = 'checkbox';
  archChk.className = 'ann-backlinks__arch-chk';
  archChk.checked = _backlinksIncludeArchived;
  const archTxt = document.createElement('span');
  archTxt.textContent = 'Include archived';
  archLbl.appendChild(archChk);
  archLbl.appendChild(archTxt);

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'note-act-btn ann-backlinks__refresh';
  refreshBtn.title = 'Refresh folder backlinks';
  refreshBtn.disabled = _backlinksRefreshing || !trueId;
  refreshBtn.textContent = _backlinksRefreshing ? 'Refreshing…' : '↻ Refresh';

  controls.appendChild(archLbl);
  controls.appendChild(refreshBtn);
  hd.appendChild(toggleBtn);
  hd.appendChild(controls);
  sec.appendChild(hd);

  const listEl = document.createElement('div');
  listEl.className = 'ann-backlinks__list';
  listEl.hidden = !_backlinksExpanded;

  // Current Semester section (expanded)
  const currentGroup = document.createElement('div');
  currentGroup.className = 'ann-backlinks__group ann-backlinks__group--current';
  const currentTitle = document.createElement('div');
  currentTitle.className = 'backlinks-group-hdr';
  currentTitle.textContent = `Current Semester (${activeMentions.length})`;
  currentGroup.appendChild(currentTitle);

  if (!activeMentions.length) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'ann-backlink-snippet';
    emptyEl.textContent = 'No mentions in current semester notes.';
    currentGroup.appendChild(emptyEl);
  } else {
    for (const m of activeMentions) {
      currentGroup.appendChild(_createBacklinkItemEl(m, { isArchived: false }));
    }
  }
  listEl.appendChild(currentGroup);

  const triggerRefresh = async ({ forceRefresh = true, includeArchived = _backlinksIncludeArchived } = {}) => {
    if (!trueId || _backlinksRefreshing) return;
    _backlinksRefreshing = true;
    refreshBtn.disabled = true;
    refreshBtn.textContent = 'Refreshing…';
    if (includeArchived) _archivedScannedPdfs.add(trueId);
    try {
      await ensurePdfBacklinksIndex(trueId, {
        forceRefresh,
        includeArchived,
      });
    } catch (e) {
      console.error(e);
    } finally {
      _backlinksRefreshing = false;
      if (S.selAnn && String(S.selAnn.id) === String(ann.id)) {
        renderAnnPanelBacklinks(S.selAnn);
      }
    }
  };

  // Collapsible Past Semesters section (sub-grouped by term)
  if (archivedCount > 0 || _backlinksIncludeArchived || hasArchivedLinkedFolders) {
    const pastDetails = document.createElement('details');
    pastDetails.className = 'backlinks-past-details';
    pastDetails.open = Boolean(_backlinksPastOpen || _backlinksIncludeArchived);

    const pastSummary = document.createElement('summary');
    pastSummary.className = 'backlinks-past-summary';
    pastSummary.textContent = `Past Semesters (${archivedCount})`;
    pastDetails.appendChild(pastSummary);

    if (archivedCount > 0) {
      const termGroups = archivedByTerm.length > 0
        ? archivedByTerm
        : [{ termId: '__legacy__', termName: 'Archived Subjects', mentions: archivedMentions }];
      for (const tg of termGroups) {
        const tgEl = document.createElement('div');
        tgEl.className = 'ann-backlinks__term-group';

        const tgTitle = document.createElement('div');
        tgTitle.className = 'backlinks-term-subhdr';
        tgTitle.textContent = `${tg.termName || 'Past Semester'} (${tg.mentions.length})`;
        tgEl.appendChild(tgTitle);

        for (const m of tg.mentions) {
          tgEl.appendChild(_createBacklinkItemEl(m, { isArchived: true }));
        }
        pastDetails.appendChild(tgEl);
      }
    } else {
      const emptyPast = document.createElement('div');
      emptyPast.className = 'ann-backlink-snippet';
      emptyPast.textContent = _backlinksRefreshing
        ? 'Loading mentions from past semesters…'
        : 'No mentions found in past semesters.';
      pastDetails.appendChild(emptyPast);
    }

    pastDetails.addEventListener('toggle', () => {
      const isOpen = Boolean(pastDetails.open);
      const wasOpen = _backlinksPastOpen;
      _backlinksPastOpen = isOpen;
      if (isOpen && !wasOpen) {
        _backlinksIncludeArchived = true;
        archChk.checked = true;
        toggleBtn.textContent = `${_backlinksExpanded ? '▾' : '▸'} Mentioned in Folder Notes (${totalCount})`;
        if (trueId && !_archivedScannedPdfs.has(trueId)) {
          triggerRefresh({ forceRefresh: false, includeArchived: true });
        }
      } else if (!isOpen && wasOpen) {
        _backlinksIncludeArchived = false;
        archChk.checked = false;
        toggleBtn.textContent = `${_backlinksExpanded ? '▾' : '▸'} Mentioned in Folder Notes (${activeMentions.length})`;
      }
    });

    listEl.appendChild(pastDetails);
  }

  sec.appendChild(listEl);

  toggleBtn.addEventListener('click', () => {
    _backlinksExpanded = !_backlinksExpanded;
    const liveCount = (_backlinksIncludeArchived || _backlinksPastOpen) ? totalCount : activeMentions.length;
    toggleBtn.setAttribute('aria-expanded', String(_backlinksExpanded));
    toggleBtn.textContent = `${_backlinksExpanded ? '▾' : '▸'} Mentioned in Folder Notes (${liveCount})`;
    listEl.hidden = !_backlinksExpanded;
  });

  refreshBtn.addEventListener('click', () => {
    if (trueId && _backlinksIncludeArchived) _archivedScannedPdfs.delete(trueId);
    triggerRefresh({ forceRefresh: true, includeArchived: _backlinksIncludeArchived });
  });
  archChk.addEventListener('change', () => {
    _backlinksIncludeArchived = Boolean(archChk.checked);
    _backlinksPastOpen = _backlinksIncludeArchived;
    if (_backlinksIncludeArchived) {
      triggerRefresh({ forceRefresh: false, includeArchived: true });
    } else if (S.selAnn && String(S.selAnn.id) === String(ann.id)) {
      renderAnnPanelBacklinks(S.selAnn);
    }
  });
}

async function _mutateAmendmentPhraseTags(ann, nextTags) {
  if (!ann?._isAmendmentPhrase) return;
  const cleaned = Array.from(new Set(
    (Array.isArray(nextTags) ? nextTags : [])
      .map(t => String(t ?? '').trim())
      .filter(Boolean)
  ));
  autosave('saving');
  try {
    ann.tags = cleaned;
    if (S.selAnn?.id === ann.id && S.selAnn?._isAmendmentPhrase) {
      S.selAnn.tags = cleaned;
      _renderPanelTagsSection(S.selAnn);
    }
    const m = await _getCodalAmendMod();
    await m.updateAmendmentPhrase(
      ann._amendmentPdfId || ann.pdf_file_id,
      ann._amendmentId,
      ann._phraseId,
      { tags: cleaned }
    );
    autosave('saved');
  } catch (e) {
    console.error(e);
    autosave('err');
  }
}

function _renderPanelTagsSection(ann) {
  renderAnnPanelTagsSection(ann);
  if (!ann?._isAmendmentPhrase || typeof document === 'undefined') return;
  const container = document.getElementById('ap-tags-container');
  if (!container) return;

  const replaceWithClone = (el) => {
    if (!el || !el.parentNode) return el;
    const clone = el.cloneNode(true);
    el.parentNode.replaceChild(clone, el);
    return clone;
  };

  container.querySelectorAll('.ap-tag-pill-del').forEach(btn => {
    const tag = btn.closest('.ap-tag-pill')?.dataset?.tag || '';
    const cloned = replaceWithClone(btn);
    cloned?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!tag) return;
      const next = (Array.isArray(ann.tags) ? ann.tags : []).filter(t => t !== tag);
      _mutateAmendmentPhraseTags(ann, next);
    });
  });

  container.querySelectorAll('[data-add-tag]').forEach(btn => {
    const tag = btn.dataset?.addTag || '';
    const cloned = replaceWithClone(btn);
    cloned?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!tag) return;
      const cur = Array.isArray(ann.tags) ? ann.tags : [];
      _mutateAmendmentPhraseTags(ann, [...cur, tag]);
    });
  });

  const input = replaceWithClone(container.querySelector('#ap-tag-input'));
  const addBtn = replaceWithClone(container.querySelector('#ap-btn-add-tag'));
  const doAdd = () => {
    const val = input?.value?.trim() || '';
    if (!val) return;
    if (input) input.value = '';
    const cur = Array.isArray(ann.tags) ? ann.tags : [];
    _mutateAmendmentPhraseTags(ann, [...cur, val]);
  };
  addBtn?.addEventListener('click', doAdd);
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      doAdd();
    }
  });
}

// ── Annotation Panel ──
export function openAmendmentPhrasePanel(amendment, phraseId) {
  if (!amendment || phraseId == null) return null;
  const phrases = Array.isArray(amendment.phrases) ? amendment.phrases : [];
  const phrase = phrases.find(p => p && String(p.id) === String(phraseId));
  if (!phrase) return null;
  const virtualAnn = {
    id: phrase.id,
    pdf_file_id: amendment.pdf_file_id,
    page: amendment.page,
    highlighted_text: phrase.quote || '',
    hex_color: normalizeHexColor(phrase.hex_color) || phrase.hex_color || '#c9a84c',
    tags: Array.isArray(phrase.tags) ? [...phrase.tags] : [],
    notes: Array.isArray(phrase.notes) ? phrase.notes.map(n => ({ ...n })) : [],
    _isAmendmentPhrase: true,
    _amendmentId: amendment.id,
    _amendmentPdfId: amendment.pdf_file_id,
    _phraseId: phrase.id,
  };
  openAnnPanel(virtualAnn);
  return virtualAnn;
}

export function openAnnPanel(ann) {
  S.selAnn = ann;
  const notes = Array.isArray(ann.notes) ? ann.notes : [];
  const genCount = notes.filter(n => getNoteType(n) === 'general').length;
  const caseCount = notes.filter(n => getNoteType(n) === 'case').length;
  activeNoteTab = (genCount === 0 && caseCount > 0) ? 'case' : 'general';
  document.querySelectorAll('.ap-tab').forEach(b => {
    b.classList.toggle('active', b.dataset.aptab === activeNoteTab);
  });
  _setSelectedAnnHighlight(ann._isAmendmentPhrase ? null : ann.id);
  const exEl = document.getElementById('ap-ex');
  if (exEl) {
    const txt = ann.highlighted_text || '';
    exEl.textContent = txt.length > 90 ? txt.slice(0, 90) + '…' : txt;
  }
  updateAnnPanelNav(ann);
  renderAnnColors();
  _renderPanelTagsSection(ann);
  renderAnnPanelBacklinks(ann);
  renderNotes(ann);
  const ed = document.getElementById('note-editor');
  if (ed) ed.innerHTML = '';
  closeOtherPanels('ann-panel');
  document.getElementById('ann-panel')?.classList.add('open');
}

export function closeAnnPanel() {
  document.getElementById('ann-panel')?.classList.remove('open');
  S.selAnn = null;
  _setSelectedAnnHighlight(null);
}

/**
 * Update an annotation's highlight color across memory, local cache, PDF overlay,
 * open annotation panel, Highlights tab, and cloud DB.
 */
export async function updateAnnotationColor(ann, nextHex) {
  if (!ann) return;
  const norm = normalizeHexColor(nextHex) || nextHex;
  if (!norm) return;
  if (ann._isAmendmentPhrase) {
    autosave('saving');
    try {
      ann.hex_color = norm;
      if (S.selAnn?.id === ann.id && S.selAnn?._isAmendmentPhrase) {
        S.selAnn.hex_color = norm;
        renderAnnColors();
        renderNotes(S.selAnn);
      }
      const m = await _getCodalAmendMod();
      await m.updateAmendmentPhrase(
        ann._amendmentPdfId || ann.pdf_file_id,
        ann._amendmentId,
        ann._phraseId,
        { hex_color: norm }
      );
      autosave('saved');
      toast('Color updated');
    } catch (e) {
      console.error(e);
      autosave('err');
    }
    return;
  }
  autosave('saving');
  try {
    ann.hex_color = norm;
    const inList = Array.isArray(S.annotations) ? S.annotations.find(a => a.id === ann.id) : null;
    if (inList && inList !== ann) inList.hex_color = norm;
    invalidateAnnotationPageIndex();

    const trueId = ann.pdf_file_id || S.curPDF?.linked_pdf_id || S.curPDF?.id;
    if (trueId) {
      scheduleDebouncedLocalAnnsSave(trueId, () => S.annotations);
    }

    drawAnnotation(ann);
    if (S.selAnn?.id === ann.id) {
      S.selAnn.hex_color = norm;
      _setSelectedAnnHighlight(ann.id);
      renderAnnColors();
    } else {
      _syncSpotlightClasses();
    }
    _notifyAnnotationsChanged();
    await dbUpdateAnnColor(ann.id, norm);
    autosave('saved');
    toast('Color updated');
  } catch (e) {
    console.error(e);
    autosave('err');
  }
}

/**
 * Delete an annotation from memory, overlay, tags, panel, and cloud DB.
 */
export async function deleteAnnotation(targetAnn) {
  if (!targetAnn) return;
  if (targetAnn._isAmendmentPhrase) {
    autosave('saving');
    try {
      if (S.selAnn?.id === targetAnn.id && S.selAnn?._isAmendmentPhrase) {
        closeAnnPanel();
      }
      const m = await _getCodalAmendMod();
      await m.deleteAmendmentPhrase(
        targetAnn._amendmentPdfId || targetAnn.pdf_file_id,
        targetAnn._amendmentId,
        targetAnn._phraseId
      );
      autosave('saved');
      toast('Highlight deleted');
    } catch (e) {
      console.error(e);
      autosave('err');
    }
    return;
  }
  const affectedPages = getAnnotationPages(targetAnn);
  if (_hoveredAnnId === String(targetAnn.id)) _clearHoverState();
  hideTip();
  autosave('saving');
  try {
    S.annotations = S.annotations.filter(x => x.id !== targetAnn.id);
    invalidateAnnotationPageIndex();
    const trueId = targetAnn.pdf_file_id || S.curPDF?.linked_pdf_id || S.curPDF?.id;
    if (trueId) {
      S.annCounts[trueId] = Math.max(0, (S.annCounts[trueId] || 1) - 1);
      updateAnnBadge(trueId);
      scheduleDebouncedLocalAnnsSave(trueId, () => S.annotations);
    }
    clearAnnMark(targetAnn.id);
    if (S.selAnn?.id === targetAnn.id) closeAnnPanel();
    else if (S.selAnn && document.getElementById('ann-panel')?.classList.contains('open')) {
      updateAnnPanelNav(S.selAnn);
    }
    const pagesToRedraw = affectedPages.length ? affectedPages : (Number(targetAnn.page) > 0 ? [Number(targetAnn.page)] : []);
    for (const p of pagesToRedraw) {
      if (S.pages?.[p]?.rendered && S.pages[p]?.annOv) {
        drawPageAnnotations(p);
      }
    }
    _syncSpotlightClasses();
    onAnnDeleted(targetAnn.id);
    _notifyAnnotationsChanged();
    await dbDelAnnotation(targetAnn.id);
    autosave('saved');
    toast('Highlight deleted');
  } catch (e) {
    console.error(e);
    autosave('err');
  }
}

let _annCtxHandlersBound = false;

/** Close the highlight right-click context menu if open. */
export function closeAnnContextMenu() {
  const menu = document.getElementById('ann-ctx-menu');
  if (!menu) return;
  menu.classList.remove('open', 'show');
}

function _ensureAnnCtxCloseHandlers() {
  if (_annCtxHandlersBound) return;
  _annCtxHandlersBound = true;
  document.addEventListener('pointerdown', (ev) => {
    if (!ev.target?.closest?.('#ann-ctx-menu')) closeAnnContextMenu();
  }, true);
  document.addEventListener('contextmenu', (ev) => {
    if (!ev.target?.closest?.('#ann-ctx-menu')) closeAnnContextMenu();
  }, true);
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') closeAnnContextMenu();
  });
  window.addEventListener('scroll', (ev) => {
    const menu = document.getElementById('ann-ctx-menu');
    if (!menu || (!menu.classList.contains('open') && !menu.classList.contains('show'))) return;
    if (ev.target === menu || menu.contains(ev.target)) return;
    closeAnnContextMenu();
  }, { capture: true, passive: true });
  window.addEventListener('resize', closeAnnContextMenu);
  window.addEventListener('blur', closeAnnContextMenu);
}

/**
 * Open the highlight right-click context menu for changing color, opening notes,
 * or deleting the annotation.
 */
export function openAnnContextMenu(e, ann) {
  if (!e || !ann) return;
  if (e.target?.closest?.('#canvas-scroll-b')) return;
  e.preventDefault();
  e.stopPropagation();
  hideTip();

  document.querySelectorAll('.ctx-menu').forEach(m => {
    if (m.id === 'ann-ctx-menu') return;
    m.classList.remove('open', 'show');
    if (m.id === 'subj-ctx-menu' || m.id === 'folder-ctx-menu' || m.id === 'multi-folder-ctx-menu') {
      m.hidden = true;
    }
    if (m.id === 'table-ctx-menu') {
      m.style.display = 'none';
    }
  });

  const menu = document.getElementById('ann-ctx-menu');
  if (!menu) return;
  _ensureAnnCtxCloseHandlers();
  menu.innerHTML = '';

  const header = document.createElement('div');
  header.className = 'ctx-menu__label';
  header.textContent = 'Change color';
  menu.appendChild(header);

  const currentNorm = normalizeHexColor(ann.hex_color);
  for (const cat of S.colorCats || []) {
    const catNorm = normalizeHexColor(cat.hex_color) || cat.hex_color;
    const isActive = Boolean(currentNorm && normalizeHexColor(catNorm) === currentNorm);

    const item = document.createElement('div');
    item.className = 'ctx-item ctx-item--color' + (isActive ? ' ctx-item--active' : '');
    item.setAttribute('role', 'menuitemradio');
    item.setAttribute('aria-checked', String(isActive));

    const dot = document.createElement('span');
    dot.className = 'ctx-color-dot';
    dot.style.background = catNorm;
    dot.setAttribute('aria-hidden', 'true');

    const name = document.createElement('span');
    name.className = 'ctx-item__name';
    name.textContent = cat.name || catNorm;

    item.append(dot, name);
    if (isActive) {
      const chk = document.createElement('span');
      chk.className = 'ctx-item__check';
      chk.textContent = '✓';
      chk.setAttribute('aria-hidden', 'true');
      item.appendChild(chk);
    }

    item.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeAnnContextMenu();
      updateAnnotationColor(ann, catNorm);
    });
    menu.appendChild(item);
  }

  const sep = document.createElement('div');
  sep.className = 'ctx-sep';
  menu.appendChild(sep);

  const openItem = document.createElement('div');
  openItem.className = 'ctx-item';
  openItem.setAttribute('role', 'menuitem');
  openItem.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-note"/></svg><span>Open notes</span>';
  openItem.addEventListener('click', (ev) => {
    ev.stopPropagation();
    closeAnnContextMenu();
    openAnnPanel(ann);
  });
  menu.appendChild(openItem);

  const delItem = document.createElement('div');
  delItem.className = 'ctx-item ctx-item--danger';
  delItem.setAttribute('role', 'menuitem');
  delItem.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-trash"/></svg><span>Delete highlight</span>';
  delItem.addEventListener('click', (ev) => {
    ev.stopPropagation();
    closeAnnContextMenu();
    deleteAnnotation(ann);
  });
  menu.appendChild(delItem);

  menu.hidden = false;
  menu.style.left = '-9999px';
  menu.style.top = '-9999px';
  menu.classList.add('open');

  const pad = 6;
  const mw = menu.offsetWidth || 210;
  const mh = menu.offsetHeight || 240;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let left = e.clientX;
  let top = e.clientY;
  if (left + mw + pad > vw) left = Math.max(pad, e.clientX - mw);
  if (top + mh + pad > vh) top = Math.max(pad, e.clientY - mh);
  left = Math.max(pad, Math.min(left, Math.max(pad, vw - mw - pad)));
  top = Math.max(pad, Math.min(top, Math.max(pad, vh - mh - pad)));
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
}

function renderAnnColors() {
  const c = document.getElementById('ap-colors');
  if (!c) return;
  const manageBtn = c.querySelector('#btn-panel-manage-colors');
  if (manageBtn && manageBtn.parentNode === c) manageBtn.remove();

  const selInfo = getColorCategoryForHex(S.selAnn?.hex_color);
  const selNorm = selInfo.hex_color;

  c.innerHTML = '';
  const lbl = document.createElement('div');
  lbl.className = 'ap-colors-lbl';
  lbl.textContent = S.selAnn ? `Highlight Color — ${selInfo.name}` : 'Highlight Color';
  c.appendChild(lbl);

  for (const cat of S.colorCats || []) {
    const norm = normalizeHexColor(cat.hex_color) || cat.hex_color;
    const d = document.createElement('div');
    d.className = 'apc-dot' + (selNorm && normalizeHexColor(norm) === selNorm ? ' sel' : '');
    if (norm) d.dataset.color = norm;
    d.style.background = norm;
    d.title = cat.name;
    d.setAttribute('aria-label', cat.name);
    d.addEventListener('click', () => {
      if (S.selAnn) updateAnnotationColor(S.selAnn, norm);
    });
    c.appendChild(d);
  }

  if (S.selAnn && selInfo.isLegacy && selNorm) {
    const legacyDot = document.createElement('div');
    legacyDot.className = 'apc-dot sel apc-legacy';
    legacyDot.dataset.color = selNorm;
    legacyDot.style.background = selNorm;
    legacyDot.title = selInfo.name;
    legacyDot.setAttribute('aria-label', selInfo.name);
    c.appendChild(legacyDot);
  }

  if (manageBtn) c.appendChild(manageBtn);
}

function updateTabBadges(ann) {
  if (!ann) return;
  const genCount = ann.notes.filter(n => getNoteType(n) === 'general').length;
  const caseCount = ann.notes.filter(n => getNoteType(n) === 'case').length;
  const bgGen = document.getElementById('badge-general');
  const bgCase = document.getElementById('badge-case');
  if (bgGen) bgGen.textContent = genCount;
  if (bgCase) bgCase.textContent = caseCount;
}

function updateEditorState() {
  const ed = document.getElementById('note-editor');
  const addBtn = document.getElementById('btn-add-note');
  if (activeNoteTab === 'case') {
    if (ed) ed.setAttribute('data-ph', 'Case Title / G.R. No. (e.g. Laurel v. Garcia), Ruling, Ratio…');
    if (addBtn) addBtn.textContent = 'Add Case Summary';
  } else {
    if (ed) ed.setAttribute('data-ph', 'Add a note, doctrine, citation…');
    if (addBtn) addBtn.textContent = 'Add Note';
  }
}

function renderNotes(ann) {
  if (!ann) return;
  const list = document.getElementById('ann-notes');
  if (!list) return;
  list.innerHTML = '';
  updateTabBadges(ann);
  updateEditorState();

  const filtered = (Array.isArray(ann.notes) ? ann.notes : []).filter(n => getNoteType(n) === activeNoteTab);

  if (!filtered.length) {
    const emptyMsg = activeNoteTab === 'case'
      ? 'No case summaries yet — add a case digest or ruling below.'
      : 'No notes yet — add one below.';
    list.innerHTML = `<div class="note-empty">${emptyMsg}</div>`;
    return;
  }

  const catInfo = getColorCategoryForHex(ann.hex_color);
  const annColor = catInfo.hex_color || normalizeHexColor(ann.hex_color) || ann.hex_color || '#c9a84c';
  const rawHighlight = String(ann.highlighted_text || '').replace(/\s+/g, ' ').trim();
  const excerpt = rawHighlight.length > 140 ? rawHighlight.slice(0, 137).trimEnd() + '…' : rawHighlight;

  filtered.forEach((note, i) => {
    const card = document.createElement('div');
    const isCase = activeNoteTab === 'case';
    card.className = 'note-card' + (isCase ? ' case-card' : '');
    const cleanBody = getNoteBody(note);
    const hasTable = /<table[\s>]/i.test(cleanBody);
    const sourceMeta = parseNoteSourceMeta(note.note_html);
    const topicChipHtml = sourceMeta?.topic
      ? `<button type="button" class="note-topic-chip" title="Open source folder: ${_escHtml(sourceMeta.topic)}" data-source-folder-id="${_escHtml(sourceMeta.folderId || '')}">${_escHtml(sourceMeta.topic)}</button>`
      : '';

    card.innerHTML = `
      <div class="note-card-header note-card__head">
        <span class="note-card__meta">
          <span class="note-card__swatch" style="background:${_escHtml(annColor)}" aria-hidden="true"></span>
          <span class="note-num">${isCase ? `<svg class="icon" style="width:12px;height:12px;vertical-align:-2px;margin-right:4px" aria-hidden="true"><use href="#i-scale"/></svg>` : ''}Page ${_escHtml(ann.page || '?')} · #${i + 1}</span>
        </span>
        <span class="note-card__ink">${_escHtml(catInfo.name || 'Highlight')}</span>
        ${topicChipHtml}
        <div class="note-actions">
          ${hasTable ? `<button class="note-act-btn copy-tbl-btn" title="Copy 1st summary table preserving formatting (ignores untabled text below)"><svg class="icon" style="width:12px;height:12px;vertical-align:-2px;margin-right:4px" aria-hidden="true"><use href="#i-copy"/></svg>Copy Summary Table</button>` : ''}
          <button class="note-act-btn edit-btn" title="Edit Note"><svg class="icon" style="width:12px;height:12px;vertical-align:-2px;margin-right:3px" aria-hidden="true"><use href="#i-pen"/></svg>Edit</button>
          <button class="note-act-btn del" title="Delete Note"><svg class="icon" style="width:12px;height:12px;vertical-align:-2px;margin-right:3px" aria-hidden="true"><use href="#i-trash"/></svg>Delete</button>
        </div>
      </div>
      ${i === 0 && excerpt ? `<blockquote class="note-card__quote">“${_escHtml(excerpt)}”</blockquote>` : ''}
      <div class="note-body">${cleanBody}</div>
    `;

    const topicChip = card.querySelector('.note-topic-chip');
    if (topicChip) {
      topicChip.addEventListener('click', (e) => {
        e.stopPropagation();
        const folderId = sourceMeta.folderId;
        const folder = folderId ? (S.folders || []).find(f => f && f.id === folderId) : null;
        if (folder) {
          import('./viewer.js').then(m => m.openFolderDoc(folder)).catch(err => console.error(err));
        } else {
          toast('Source folder not found');
        }
      });
    }
    
    // Intercept PDF links
    card.querySelectorAll('[data-pdf-link]').forEach(link => {
      link.addEventListener('click', (e) => {
        e.preventDefault();
        const pdfId = link.getAttribute('data-pdf-link');
        const pdf = S.pdfs.find(p => p.id === pdfId);
        if (pdf) {
          import('./viewer.js').then(m => m.openPDFFromLibrary(pdf));
        } else {
          import('./ui.js').then(m => m.toast('PDF not found or deleted'));
        }
      });
    });

    card.querySelector('.note-act-btn.copy-tbl-btn')?.addEventListener('click', () => {
      copyFirstSummaryTable(card.querySelector('.note-body'));
    });

    card.querySelector('.note-act-btn.edit-btn').addEventListener('click', () => {
      S.editingNoteId = note.id;
      const modalTitle = document.getElementById('mo-edit-note-title');
      if (modalTitle) modalTitle.textContent = isCase ? 'Edit Case Summary' : 'Edit Note';
      document.getElementById('edit-note-ed').innerHTML = cleanBody;
      import('./ui.js').then(m => m.openModal('mo-edit-note'));
    });

    card.querySelector('.note-act-btn.del').addEventListener('click', async () => {
      if (ann._isAmendmentPhrase) {
        autosave('saving');
        try {
          const nextNotes = (Array.isArray(ann.notes) ? ann.notes : []).filter(n => n.id !== note.id);
          ann.notes = nextNotes;
          if (S.selAnn?.id === ann.id && S.selAnn?._isAmendmentPhrase) {
            S.selAnn.notes = nextNotes;
          }
          renderNotes(ann);
          const m = await _getCodalAmendMod();
          await m.updateAmendmentPhrase(
            ann._amendmentPdfId || ann.pdf_file_id,
            ann._amendmentId,
            ann._phraseId,
            { notes: nextNotes }
          );
          autosave('saved');
          import('./ui.js').then(ui => ui.toast(isCase ? 'Case summary deleted' : 'Note deleted'));
        } catch (e) {
          console.error(e);
          autosave('err');
        }
        return;
      }
      autosave('saving');
      try {
        ann.notes = ann.notes.filter(n => n.id !== note.id);
        invalidateAnnotationPageIndex();
        const trueId = ann.pdf_file_id;
        if (trueId) {
          scheduleDebouncedLocalAnnsSave(trueId, () => S.annotations);
        }
        renderNotes(ann);
        _notifyAnnotationsChanged();
        await dbDelNote(note.id);
        autosave('saved');
        import('./ui.js').then(m => m.toast(isCase ? 'Case summary deleted' : 'Note deleted'));
      } catch (e) {
        console.error(e);
        autosave('err');
      }
    });

    list.appendChild(card);
  });
}

let _annNavKeysBound = false;

// ── Wire annotation panel buttons ──
export function initAnnPanel() {
  initTagsPanel();
  initHighlightStyle();
  document.getElementById('ap-close').addEventListener('click', closeAnnPanel);
  document.getElementById('ap-prev-hi')?.addEventListener('click', () => navigateAnnPanel(-1));
  document.getElementById('ap-next-hi')?.addEventListener('click', () => navigateAnnPanel(1));

  if (!_annNavKeysBound) {
    _annNavKeysBound = true;
    document.addEventListener('keydown', (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const panel = document.getElementById('ann-panel');
      if (!panel || !panel.classList.contains('open')) return;
      const active = document.activeElement;
      const tag = active?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active?.isContentEditable || active?.contentEditable === 'true') {
        return;
      }
      e.preventDefault();
      navigateAnnPanel(e.key === 'ArrowLeft' ? -1 : 1);
    });
  }

  // Tab switching
  document.querySelectorAll('.ap-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      activeNoteTab = btn.dataset.aptab;
      document.querySelectorAll('.ap-tab').forEach(b => b.classList.toggle('active', b === btn));
      if (S.selAnn) renderNotes(S.selAnn);
      else updateEditorState();
    });
  });

  document.getElementById('btn-del-hi').addEventListener('click', () => {
    if (S.selAnn) deleteAnnotation(S.selAnn);
  });

  // Add note / Case summary — with empty-editor shake (fixes bug #5)
  document.getElementById('btn-add-note').addEventListener('click', async () => {
    const ed = document.getElementById('note-editor');
    const rawHtml = ed.innerHTML.trim();
    const targetAnn = S.selAnn;
    if (!rawHtml || rawHtml === '<br>' || !targetAnn) {
      ed.classList.remove('shake');
      void ed.offsetWidth; // reflow to restart animation
      ed.classList.add('shake');
      return;
    }
    const savedTab = activeNoteTab;
    const htmlToSave = wrapNoteHtml(rawHtml, savedTab);
    if (targetAnn._isAmendmentPhrase) {
      autosave('saving');
      try {
        const existingNotes = Array.isArray(targetAnn.notes) ? targetAnn.notes : [];
        const newNote = {
          id: 'anote_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
          note_html: htmlToSave,
          order_index: existingNotes.length,
          created_at: new Date().toISOString(),
        };
        const nextNotes = [...existingNotes, newNote];
        targetAnn.notes = nextNotes;
        if (S.selAnn?.id === targetAnn.id && S.selAnn?._isAmendmentPhrase) {
          S.selAnn.notes = nextNotes;
        }
        ed.innerHTML = '';
        if (S.selAnn?.id === targetAnn.id) renderNotes(targetAnn);
        const m = await _getCodalAmendMod();
        await m.updateAmendmentPhrase(
          targetAnn._amendmentPdfId || targetAnn.pdf_file_id,
          targetAnn._amendmentId,
          targetAnn._phraseId,
          { notes: nextNotes }
        );
        autosave('saved');
        toast(savedTab === 'case' ? 'Case summary added' : 'Note added');
      } catch (e) {
        console.error(e);
        autosave('err');
      }
      return;
    }
    autosave('saving');
    try {
      const note = await dbCreateNote(targetAnn.id, htmlToSave, targetAnn.notes.length);
      targetAnn.notes.push(note);
      invalidateAnnotationPageIndex();
      const trueId = targetAnn.pdf_file_id;
      if (trueId) {
        scheduleDebouncedLocalAnnsSave(trueId, () => S.annotations);
      }
      ed.innerHTML = '';
      if (S.selAnn?.id === targetAnn.id) renderNotes(targetAnn);
      _notifyAnnotationsChanged();
      autosave('saved');
      toast(savedTab === 'case' ? 'Case summary added' : 'Note added');
    } catch (e) {
      console.error(e);
      autosave('err');
    }
  });

  // Save edited note / Case summary
  document.getElementById('save-edit-note').addEventListener('click', async () => {
    const rawHtml = document.getElementById('edit-note-ed').innerHTML.trim();
    if (!rawHtml) return;
    let targetAnn = S.selAnn;
    let note = targetAnn?.notes.find(n => n.id === S.editingNoteId);
    if (!note && S.editingNoteId && !targetAnn?._isAmendmentPhrase) {
      for (const a of (S.annotations || [])) {
        const found = a.notes?.find(n => n.id === S.editingNoteId);
        if (found) { targetAnn = a; note = found; break; }
      }
    }
    const noteType = getNoteType(note);
    const sourceMeta = parseNoteSourceMeta(note?.note_html);
    const htmlToSave = (sourceMeta.folderId || sourceMeta.topic)
      ? wrapNoteWithSourceMeta(rawHtml, {
          folderId: sourceMeta.folderId || '',
          topic: sourceMeta.topic || '',
          type: noteType,
        })
      : wrapNoteHtml(rawHtml, noteType);
    if (targetAnn?._isAmendmentPhrase) {
      autosave('saving');
      try {
        if (note) {
          note.note_html = htmlToSave;
          const nextNotes = Array.isArray(targetAnn.notes) ? [...targetAnn.notes] : [];
          if (S.selAnn?.id === targetAnn.id) renderNotes(targetAnn);
          closeModal('mo-edit-note');
          const m = await _getCodalAmendMod();
          await m.updateAmendmentPhrase(
            targetAnn._amendmentPdfId || targetAnn.pdf_file_id,
            targetAnn._amendmentId,
            targetAnn._phraseId,
            { notes: nextNotes }
          );
        } else {
          closeModal('mo-edit-note');
        }
        autosave('saved');
        toast(noteType === 'case' ? 'Case summary updated' : 'Note updated');
      } catch (e) {
        console.error(e);
        autosave('err');
      }
      return;
    }
    autosave('saving');
    try {
      if (note) {
        note.note_html = htmlToSave;
        invalidateAnnotationPageIndex();
        const trueId = targetAnn?.pdf_file_id;
        if (trueId) {
          scheduleDebouncedLocalAnnsSave(trueId, () => S.annotations);
        }
        if (S.selAnn?.id === targetAnn?.id) renderNotes(targetAnn);
        _notifyAnnotationsChanged();
      }
      closeModal('mo-edit-note');
      await dbUpdateNote(S.editingNoteId, htmlToSave);
      autosave('saved');
      toast(noteType === 'case' ? 'Case summary updated' : 'Note updated');
    } catch (e) {
      console.error(e);
      autosave('err');
    }
  });

  // Format buttons (add-note editor)
  document.querySelectorAll('#add-note-area .fmt-btn').forEach(b => {
    b.addEventListener('mousedown', e => e.preventDefault());
    b.addEventListener('click', () => {
      const ed = document.getElementById('note-editor');
      if (!ed) return;

      const cmd = b.dataset.cmd;
      let val = b.dataset.val || null;
      if (cmd === 'formatBlock' && val && !val.startsWith('<')) {
        val = `<${val}>`;
      }

      if (cmd === 'insertTable') {
        showTablePicker(b, ed);
      } else if (cmd === 'insertBanner') {
        insertBannerHeader(ed);
      } else if (cmd === 'grayOut') {
        toggleGrayOut(ed);
      } else if (cmd === 'outdent') {
        outdentLine(ed);
      } else if (cmd === 'indent') {
        indentLine(ed);
      } else if (b.id === 'btn-add-pdflink') {
        openPdfLinkModal(ed);
      } else if (b.id === 'btn-add-weblink') {
        insertWebLink(ed);
      } else if (cmd) {
        ed.focus();
        document.execCommand(cmd, false, val);
      }
    });
  });

  // Format buttons (edit-note editor)
  document.querySelectorAll('#mo-edit-note .fmt-btn').forEach(b => {
    b.addEventListener('mousedown', e => e.preventDefault());
    b.addEventListener('click', () => {
      const ed = document.getElementById('edit-note-ed');
      if (!ed) return;

      const cmd = b.dataset.cmd2;
      let val = b.dataset.val2 || null;
      if (cmd === 'formatBlock' && val && !val.startsWith('<')) {
        val = `<${val}>`;
      }

      if (cmd === 'insertTable') {
        showTablePicker(b, ed);
      } else if (cmd === 'insertBanner') {
        insertBannerHeader(ed);
      } else if (cmd === 'grayOut') {
        toggleGrayOut(ed);
      } else if (cmd === 'outdent') {
        outdentLine(ed);
      } else if (cmd === 'indent') {
        indentLine(ed);
      } else if (b.id === 'btn-edit-copy-table') {
        copyFirstSummaryTable(ed);
      } else if (b.id === 'btn-edit-pdflink') {
        openPdfLinkModal(ed);
      } else if (b.id === 'btn-edit-weblink') {
        insertWebLink(ed);
      } else if (cmd) {
        ed.focus();
        document.execCommand(cmd, false, val);
      }
    });
  });

  // Attach sanitized paste & copy handling to note editors
  document.getElementById('note-editor')?.addEventListener('paste', handlePaste);
  document.getElementById('note-editor')?.addEventListener('copy', handleCopy);
  document.getElementById('edit-note-ed')?.addEventListener('paste', handlePaste);
  document.getElementById('edit-note-ed')?.addEventListener('copy', handleCopy);
  document.getElementById('ann-notes')?.addEventListener('copy', handleCopy);

  document.getElementById('edit-note-ed')?.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      document.getElementById('save-edit-note')?.click();
      return;
    }
    handleEditorKeyDown(e, document.getElementById('edit-note-ed'));
  });

  // Selection confirm/cancel (works for both PDF text and folder/notepad editors)
  document.getElementById('sel-confirm').addEventListener('mousedown', e => e.preventDefault());
  document.getElementById('sel-confirm').addEventListener('click', () => {
    if (S.pendingEditorSel) {
      const { editor, range } = S.pendingEditorSel;
      document.getElementById('sel-menu').classList.remove('open');
      applyEditorHighlight(editor, range, normalizeHexColor(S.activeColor) || S.activeColor || '#c9a84c');
      S.pendingEditorSel = null;
      window.getSelection()?.removeAllRanges();
      updateSelMenuMassTagButton([]);
      return;
    }
    if (!S.pendingSel) return;
    window.getSelection()?.removeAllRanges();
    document.getElementById('sel-menu').classList.remove('open');
    if (!S.pendingSel.rects?.length) {
      S.pendingSel = null;
      updateSelMenuMassTagButton([]);
      return;
    }
    createAnnotation(S.pendingSel.pageNum, S.pendingSel.rects, S.pendingSel.text, 'text');
    S.pendingSel = null;
    updateSelMenuMassTagButton([]);
  });
  document.getElementById('sel-cancel').addEventListener('click', () => {
    window.getSelection()?.removeAllRanges();
    document.getElementById('sel-menu').classList.remove('open');
    S.pendingSel = null;
    S.pendingEditorSel = null;
    updateSelMenuMassTagButton([]);
  });

  // Auto-close selection menu when clicking outside
  document.addEventListener('mousedown', e => {
    const selMenu = document.getElementById('sel-menu');
    if ((S.pendingSel || S.pendingEditorSel) && selMenu.classList.contains('open')) {
      if (e.target?.closest?.('#mass-tag-popover')) return;
      if (!selMenu.contains(e.target)) {
        selMenu.classList.remove('open');
        S.pendingSel = null;
        S.pendingEditorSel = null;
        updateSelMenuMassTagButton([]);
      }
    }
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('la:color-cats-changed', () => {
      _tooltipHtmlCache.clear();
      if (S.selAnn && document.getElementById('ann-panel')?.classList.contains('open')) {
        renderAnnColors();
      }
    });
  }

  initAnnPanelResizer();
}

function initAnnPanelResizer() {
  const panel = document.getElementById('ann-panel');
  const handle = document.getElementById('ap-resize-handle');
  if (!handle || !panel) return;

  // Restore saved width from localStorage
  const savedWidth = safeStorageGet('ann_panel_width');
  if (savedWidth) {
    const w = parseInt(savedWidth);
    if (w >= 260 && w <= window.innerWidth * 0.85) {
      panel.style.width = w + 'px';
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
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('resizing');
    panel.style.transition = 'none'; // disable CSS transition while dragging for instant responsiveness
    document.body.style.cursor = 'ew-resize';
    document.body.style.userSelect = 'none';
  });

  handle.addEventListener('pointermove', (e) => {
    if (!isResizing) return;
    const deltaX = startX - e.clientX; // dragging left increases width
    const minW = 260;
    const maxW = Math.floor(window.innerWidth * 0.85);
    const newWidth = Math.max(minW, Math.min(maxW, startWidth + deltaX));
    panel.style.width = newWidth + 'px';
  });

  const stopResize = (e) => {
    if (!isResizing) return;
    isResizing = false;
    handle.classList.remove('resizing');
    panel.style.transition = '';
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    try {
      handle.releasePointerCapture(e.pointerId);
    } catch {}
    safeStorageSet('ann_panel_width', panel.offsetWidth);
  };

  handle.addEventListener('pointerup', stopResize);
  handle.addEventListener('pointercancel', stopResize);
}
