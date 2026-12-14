// ═══════════════════════════════════════════════
// BULK ANNOTATE STORE — Sync Status, Undo History & Page Token Cache
// Pure persistence/cache layer (no DOM mutations; dispatches window events only)
// ═══════════════════════════════════════════════

import { safeStorageGet, safeStorageSet } from './storage.js';
import { getCodalRefCache, setCodalRefCache, deleteCodalRefCache } from './pdfcache.js';

export const FOLDER_SYNC_STORAGE_KEY = 'la_ba_folder_sync_v1';
export const UNDO_HISTORY_STORAGE_KEY = 'la_ba_undo_history_v1';
export const MAX_UNDO_HISTORY = 10;

const BULK_TOKENS_KEY_PREFIX = 'ba_tokens_v1:';
const BULK_TOKENS_VERSION = 1;

// ───────────────────────────────────────────────────────────────
// Deterministic Folder Notes Hashing (FNV-1a 32-bit hex)
// ───────────────────────────────────────────────────────────────

function _decodeBasicHtmlEntities(str) {
  return str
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
    });
}

/**
 * Compute deterministic 8-char FNV-1a hex hash of folder notes HTML.
 * Strips transient `.folder-ref-flash` markup, comments, HTML tags, and
 * decodes/collapses whitespace. Returns '' for empty content.
 */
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

  const normalized = _decodeBasicHtmlEntities(stripped)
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

// ───────────────────────────────────────────────────────────────
// Folder Auto-Annotate Sync Registry
// ───────────────────────────────────────────────────────────────

function _readJsonObject(key) {
  const raw = safeStorageGet(key, null);
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function getAllFolderSyncRecords() {
  return _readJsonObject(FOLDER_SYNC_STORAGE_KEY);
}

export function getFolderSyncStatus(folderId, currentNotesHtml) {
  if (!folderId) return { state: 'none', record: null };
  const all = getAllFolderSyncRecords();
  const record = all[String(folderId)] || null;
  if (!record || typeof record !== 'object') {
    return { state: 'none', record: null };
  }
  if (currentNotesHtml === undefined) {
    return { state: 'synced', record };
  }
  const currentHash = computeFolderNotesHash(String(currentNotesHtml || ''));
  if (currentHash === String(record.contentHash || '')) {
    return { state: 'synced', record };
  }
  return { state: 'stale', record };
}

export function markFolderSynced(folderId, opts = {}) {
  if (!folderId) return null;
  const fid = String(folderId);
  const {
    pdfId = '',
    pdfName = '',
    notesHtml = '',
    contentHash = '',
    itemCount = 0,
    tag = '',
  } = opts || {};

  const finalHash = (typeof contentHash === 'string' && contentHash)
    ? contentHash
    : computeFolderNotesHash(String(notesHtml || ''));

  const record = {
    folderId: fid,
    pdfId: pdfId ? String(pdfId) : '',
    pdfName: String(pdfName || ''),
    contentHash: finalHash,
    syncedAt: Date.now(),
    itemCount: Number.isFinite(Number(itemCount)) ? Number(itemCount) : 0,
    tag: String(tag || ''),
  };

  try {
    const all = getAllFolderSyncRecords();
    all[fid] = record;
    safeStorageSet(FOLDER_SYNC_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Non-fatal if storage fails
  }

  if (
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function' &&
    typeof CustomEvent === 'function'
  ) {
    try {
      window.dispatchEvent(new CustomEvent('la:folder-sync-changed', {
        detail: { folderId: fid, record },
      }));
    } catch {
      // Ignore event dispatch failure in constrained environments
    }
  }

  return record;
}

// ───────────────────────────────────────────────────────────────
// Persistent Multi-Run Undo History
// ───────────────────────────────────────────────────────────────

function _sanitizeBatchResult(batchResult) {
  if (!batchResult || typeof batchResult !== 'object') return {};
  return {
    ...batchResult,
    createdAnnIds: Array.isArray(batchResult.createdAnnIds) ? [...batchResult.createdAnnIds] : [],
    appendedNotes: Array.isArray(batchResult.appendedNotes) ? [...batchResult.appendedNotes] : [],
    replacedNotes: Array.isArray(batchResult.replacedNotes) ? [...batchResult.replacedNotes] : [],
    touchedPages: Array.isArray(batchResult.touchedPages) ? [...batchResult.touchedPages] : [],
    itemResults: Array.isArray(batchResult.itemResults) ? [...batchResult.itemResults] : [],
  };
}

function _normalizeUndoEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const runId = entry.runId
    ? String(entry.runId)
    : `ba_run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  const rawBatches = Array.isArray(entry.batches) ? entry.batches : [];
  const batches = rawBatches
    .filter(b => b && typeof b === 'object' && b.targetPdfId && b.batchResult)
    .map(b => ({
      targetPdfId: String(b.targetPdfId),
      pdfName: String(b.pdfName || ''),
      batchResult: _sanitizeBatchResult(b.batchResult),
    }));

  return {
    runId,
    createdAt: Number.isFinite(Number(entry.createdAt)) ? Number(entry.createdAt) : Date.now(),
    pdfId: entry.pdfId ? String(entry.pdfId) : (batches[0]?.targetPdfId || ''),
    pdfName: String(entry.pdfName || batches[0]?.pdfName || ''),
    sourceLabel: String(entry.sourceLabel || ''),
    tag: String(entry.tag || ''),
    totalItems: Number.isFinite(Number(entry.totalItems)) ? Number(entry.totalItems) : 0,
    batches,
  };
}

function _persistUndoHistory(entries) {
  const list = Array.isArray(entries) ? entries.slice(0, MAX_UNDO_HISTORY) : [];
  let candidate = list;

  while (candidate.length > 0) {
    try {
      const ok = safeStorageSet(UNDO_HISTORY_STORAGE_KEY, JSON.stringify(candidate));
      if (ok !== false) return candidate;
    } catch {
      // Fall through to trim oldest entry on QuotaExceededError or serialize error
    }
    candidate = candidate.slice(0, candidate.length - 1);
  }

  try {
    safeStorageSet(UNDO_HISTORY_STORAGE_KEY, '[]');
  } catch {
    // Ignore
  }
  return [];
}

export function getUndoHistory() {
  const raw = safeStorageGet(UNDO_HISTORY_STORAGE_KEY, null);
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(e => e && typeof e === 'object' && e.runId);
  } catch {
    return [];
  }
}

export function pushUndoHistoryEntry(entry) {
  const normalized = _normalizeUndoEntry(entry);
  if (!normalized) return getUndoHistory();

  const existing = getUndoHistory().filter(e => String(e.runId) !== normalized.runId);
  const next = [normalized, ...existing].slice(0, MAX_UNDO_HISTORY);
  return _persistUndoHistory(next);
}

export function removeUndoHistoryEntry(runId) {
  if (!runId) return getUndoHistory();
  const idStr = String(runId);
  const next = getUndoHistory().filter(e => String(e.runId) !== idStr);
  return _persistUndoHistory(next);
}

function _itemResMatchesCandidate(cand, itemRes, undoneNoteIds, restoredIds) {
  if (!cand || typeof cand !== 'object') return false;
  if (itemRes.action === 'create' && itemRes.annId && cand.annId) {
    return String(cand.annId) === String(itemRes.annId);
  }
  if (undoneNoteIds.size > 0 && Array.isArray(cand.createdNoteIds)) {
    return cand.createdNoteIds.some(id => undoneNoteIds.has(String(id)));
  }
  if (restoredIds.size > 0 && Array.isArray(cand.deletedNotes)) {
    return cand.deletedNotes.some(n => restoredIds.has(String(n?.id ?? '')));
  }
  return false;
}

export function pruneItemFromUndoHistory(targetPdfId, itemRes) {
  const history = getUndoHistory();
  if (!targetPdfId || !itemRes || typeof itemRes !== 'object' || !history.length) {
    return history;
  }

  const tid = String(targetPdfId);
  const undoneNoteIds = new Set(
    Array.isArray(itemRes.createdNoteIds) ? itemRes.createdNoteIds.map(id => String(id)) : []
  );
  const restoredIds = new Set(
    Array.isArray(itemRes.deletedNotes)
      ? itemRes.deletedNotes.map(n => String(n?.id ?? '')).filter(Boolean)
      : []
  );

  let changed = false;
  const nextHistory = [];

  for (const entry of history) {
    const rawBatches = Array.isArray(entry.batches) ? entry.batches : [];
    const nextBatches = [];

    for (const batch of rawBatches) {
      if (!batch || String(batch.targetPdfId) !== tid || !batch.batchResult) {
        if (batch) nextBatches.push(batch);
        continue;
      }

      const br = _sanitizeBatchResult(batch.batchResult);
      let batchChanged = false;

      if (itemRes.action === 'create' && itemRes.annId) {
        const before = br.createdAnnIds.length;
        br.createdAnnIds = br.createdAnnIds.filter(id => String(id) !== String(itemRes.annId));
        if (br.createdAnnIds.length !== before) batchChanged = true;
      } else if (undoneNoteIds.size > 0) {
        const before = br.appendedNotes.length;
        br.appendedNotes = br.appendedNotes.filter(
          n => !undoneNoteIds.has(String(n?.noteId ?? n?.id ?? ''))
        );
        if (br.appendedNotes.length !== before) batchChanged = true;
      }

      if (restoredIds.size > 0) {
        const before = br.replacedNotes.length;
        br.replacedNotes = br.replacedNotes.filter(
          rep => !restoredIds.has(String(rep?.id ?? ''))
        );
        if (br.replacedNotes.length !== before) batchChanged = true;
      }

      if (br.itemResults.length > 0) {
        const before = br.itemResults.length;
        br.itemResults = br.itemResults.filter(
          cand => !_itemResMatchesCandidate(cand, itemRes, undoneNoteIds, restoredIds)
        );
        if (br.itemResults.length !== before) batchChanged = true;
      }

      if (batchChanged) changed = true;

      const hasRemaining =
        br.createdAnnIds.length > 0 ||
        br.appendedNotes.length > 0 ||
        br.replacedNotes.length > 0;

      if (hasRemaining) {
        nextBatches.push({ ...batch, batchResult: br });
      } else {
        changed = true;
      }
    }

    if (nextBatches.length > 0) {
      nextHistory.push({ ...entry, batches: nextBatches });
    } else {
      changed = true;
    }
  }

  return changed ? _persistUndoHistory(nextHistory) : history;
}

// ───────────────────────────────────────────────────────────────
// Persistent PDF Page-Token Cache (Reuses IDB v5 `codal_ref_cache`)
// ───────────────────────────────────────────────────────────────

export function computeOcrSignature(truePdfId, numPages, getOcrFn) {
  const n = Math.max(0, Math.floor(Number(numPages) || 0));
  if (!truePdfId || n <= 0 || typeof getOcrFn !== 'function') {
    return `${n}:0`;
  }
  const ocrPages = [];
  for (let p = 1; p <= n; p++) {
    try {
      const ocrData = getOcrFn(truePdfId, p);
      const lineCount = ocrData?.lines?.length || 0;
      if (lineCount > 0) {
        ocrPages.push(`${p}:${lineCount}`);
      }
    } catch {
      // Ignore individual page OCR lookup error
    }
  }
  if (!ocrPages.length) return `${n}:0`;

  const joined = ocrPages.join(',');
  let h = 2166136261 >>> 0;
  for (let i = 0; i < joined.length; i++) {
    h ^= joined.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return `${n}:${ocrPages.length}:${h.toString(16).padStart(8, '0')}`;
}

export async function getCachedBulkPageTokens(truePdfId, expectedNumPages, expectedOcrSig) {
  if (!truePdfId) return null;
  const tid = String(truePdfId);
  try {
    const rec = await getCodalRefCache(BULK_TOKENS_KEY_PREFIX + tid);
    if (!rec || typeof rec !== 'object') return null;
    if (rec.version !== BULK_TOKENS_VERSION) return null;
    if (String(rec.pdfId || '') !== tid) return null;

    if (
      expectedNumPages !== undefined &&
      expectedNumPages !== null &&
      Number(rec.numPages) !== Number(expectedNumPages)
    ) {
      return null;
    }

    if (
      expectedOcrSig !== undefined &&
      String(rec.ocrSig ?? '') !== String(expectedOcrSig ?? '')
    ) {
      return null;
    }

    if (!Array.isArray(rec.pages)) return null;

    const map = new Map();
    for (const item of rec.pages) {
      if (!item || typeof item !== 'object') return null;
      const p = Number(item.pageNum);
      if (!Number.isFinite(p) || p <= 0 || !item.pageData || typeof item.pageData !== 'object') {
        return null;
      }
      map.set(p, {
        pageData: item.pageData,
        hadOcr: Boolean(item.hadOcr),
      });
    }
    return map;
  } catch {
    return null;
  }
}

export async function setCachedBulkPageTokens(truePdfId, numPages, ocrSig, pageMap) {
  if (!truePdfId || !pageMap) return false;
  const tid = String(truePdfId);
  try {
    const pages = [];
    const entries = pageMap instanceof Map
      ? pageMap.entries()
      : Array.isArray(pageMap)
        ? pageMap.map(item => [item?.pageNum, item])
        : [];

    for (const [pageNum, val] of entries) {
      const p = Number(pageNum);
      if (!Number.isFinite(p) || p <= 0 || !val || typeof val !== 'object' || !val.pageData) {
        continue;
      }
      pages.push({
        pageNum: p,
        pageData: val.pageData,
        hadOcr: Boolean(val.hadOcr),
      });
    }

    pages.sort((a, b) => a.pageNum - b.pageNum);

    const ok = await setCodalRefCache({
      key: BULK_TOKENS_KEY_PREFIX + tid,
      version: BULK_TOKENS_VERSION,
      pdfId: tid,
      numPages: Number(numPages) || 0,
      ocrSig: String(ocrSig ?? ''),
      pages,
    });
    return Boolean(ok);
  } catch {
    return false;
  }
}

export async function clearCachedBulkPageTokens(truePdfId) {
  if (!truePdfId) return false;
  try {
    return Boolean(await deleteCodalRefCache(BULK_TOKENS_KEY_PREFIX + String(truePdfId)));
  } catch {
    return false;
  }
}
