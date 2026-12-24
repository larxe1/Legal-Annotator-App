// ═══════════════════════════════════════════════════════════════════════════
// Codal Reference PDF Inheritance, Provision Indexer & Backlink Cache
// ═══════════════════════════════════════════════════════════════════════════

import { S, isFolderArchived, getCoreCodalPdfs, isCoreCodalPdf } from './state.js';
import { dbSaveCodalDefaultPdfs, dbLoadFolderNotes } from './db.js';
import {
  getCodalRefCache,
  setCodalRefCache,
  getCachedPdfTextIndex,
  setCachedPdfTextIndex,
  getCachedPDF,
} from './pdfcache.js';
import { safeStorageGet } from './storage.js';
import { openModal, closeModal, toast } from './ui.js';
import {
  canonicalPdfId,
  resolveDefaultRefPdf,
  parseProvisionsFromPages,
  extractMentionsFromFolderHtml,
  resolveHighlightProvisionKey,
} from './codal-ref-engine.js';
import { groupBacklinksBySemester } from './semester-engine.js';

const WARM_SCAN_BATCH_SIZE = 8;

// In-memory fast caches (keyed by canonical truePdfId)
const _provisionIndexMem = new Map(); // truePdfId -> { provisions, pages, total_pages, text_updated_at }
const _textPagesMem = new Map();      // truePdfId -> string[]
const _backlinksIndexMem = new Map(); // truePdfId -> { key, pdf_id, updated_at, folderHashes, mentionsByKey }
const _provisionInflight = new Map(); // truePdfId -> Promise
const _backlinksInflight = new Map(); // cacheKey -> Promise

export function _resetCodalRefMemForTest() {
  _provisionIndexMem.clear();
  _textPagesMem.clear();
  _backlinksIndexMem.clear();
  _provisionInflight.clear();
  _backlinksInflight.clear();
}

function _dispatchWindowEvent(type, detail) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(type, { detail }));
  }
}

function _hashText(str) {
  const s = String(str || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${s.length}:${(h >>> 0).toString(36)}`;
}

function _cloneDefaultMap() {
  const cur = S.codalDefaultPdfs || {};
  return {
    updatedAt: Number(cur.updatedAt) || 0,
    subjects: { ...(cur.subjects || {}) },
    folders: { ...(cur.folders || {}) },
  };
}

function _cloneMentionsByKey(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, arr] of Object.entries(raw)) {
    if (Array.isArray(arr) && arr.length > 0) {
      out[k] = arr.map(m => ({ ...m }));
    }
  }
  return out;
}

function _removeFolderMentions(mentionsByKey, folderId) {
  for (const key of Object.keys(mentionsByKey)) {
    const filtered = mentionsByKey[key].filter(m => m && m.folderId !== folderId);
    if (filtered.length > 0) {
      mentionsByKey[key] = filtered;
    } else {
      delete mentionsByKey[key];
    }
  }
}

function _getFolderParentName(folder) {
  if (!folder || !folder.parent_folder_id) return '';
  const parent = (S.folders || []).find(f => f && f.id === folder.parent_folder_id);
  return String(parent?.name || '').trim();
}

function _getActiveFolderId() {
  return S.activeFolderId || S.activeFolderDoc?.id || '';
}

function _findPdfRecordByCanonicalId(canonId) {
  const pdfs = S.pdfs || [];
  return (
    pdfs.find(p => p && p.id === canonId && !p.linked_pdf_id) ||
    pdfs.find(p => p && p.id === canonId) ||
    pdfs.find(p => p && canonicalPdfId(p, pdfs) === canonId) ||
    null
  );
}

// ─── 1. Default Reference PDF Resolution & Persistence ──────────────────────

export function resolveDefaultRefPdfForFolder(folderId) {
  if (!folderId) return null;
  return resolveDefaultRefPdf(folderId, {
    folders: S.folders || [],
    subjects: S.subjects || [],
    pdfs: S.pdfs || [],
    defaultMap: S.codalDefaultPdfs || { updatedAt: 0, subjects: {}, folders: {} },
  });
}

export async function setSubjectDefaultRefPdf(subjectId, pdfOrId) {
  if (!subjectId) return;
  const next = _cloneDefaultMap();
  const truePdfId = canonicalPdfId(pdfOrId, S.pdfs || []);
  if (truePdfId) {
    next.subjects[subjectId] = truePdfId;
  } else {
    delete next.subjects[subjectId];
  }
  next.updatedAt = Math.max(Date.now(), (Number(S.codalDefaultPdfs?.updatedAt) || 0) + 1);
  await dbSaveCodalDefaultPdfs(next, { source: 'codal-ref' });
  const activeId = _getActiveFolderId();
  if (activeId) {
    updateFolderDocRefPill(activeId);
  }
}

export async function setFolderDefaultRefPdf(folderId, pdfOrId) {
  if (!folderId) return;
  const next = _cloneDefaultMap();
  const truePdfId = canonicalPdfId(pdfOrId, S.pdfs || []);
  if (truePdfId) {
    next.folders[folderId] = truePdfId;
  } else {
    delete next.folders[folderId];
  }
  next.updatedAt = Math.max(Date.now(), (Number(S.codalDefaultPdfs?.updatedAt) || 0) + 1);
  await dbSaveCodalDefaultPdfs(next, { source: 'codal-ref' });
  const activeId = _getActiveFolderId();
  if (activeId) {
    updateFolderDocRefPill(activeId);
  }
}

export async function clearFolderDefaultRefPdf(folderId) {
  if (!folderId) return;
  const next = _cloneDefaultMap();
  if (Object.prototype.hasOwnProperty.call(next.folders, folderId)) {
    delete next.folders[folderId];
    next.updatedAt = Math.max(Date.now(), (Number(S.codalDefaultPdfs?.updatedAt) || 0) + 1);
    await dbSaveCodalDefaultPdfs(next, { source: 'codal-ref' });
  }
  const activeId = _getActiveFolderId();
  if (activeId) {
    updateFolderDocRefPill(activeId);
  }
}

export function updateFolderDocRefPill(folderId = _getActiveFolderId()) {
  if (typeof document === 'undefined') return;
  const pill = document.getElementById('folder-doc-ref-pill');
  if (!pill) return;
  const labelEl = pill.querySelector('.folder-doc-ref-pill__label');

  const resolved = folderId ? resolveDefaultRefPdfForFolder(folderId) : null;
  if (resolved && resolved.pdf) {
    const pdfName = String(resolved.pdf.name || 'Reference PDF').trim();
    const via = resolved.source === 'folder'
      ? `override on ${resolved.sourceName || 'folder'}`
      : `inherited from ${resolved.sourceName || 'subject'}`;
    if (labelEl) {
      labelEl.textContent = `Ref: ${pdfName}`;
    } else {
      pill.textContent = `Ref: ${pdfName}`;
    }
    pill.title = `Reference PDF: ${pdfName} (${via}). Click to change.`;
    pill.classList.add('has-ref');
  } else {
    if (labelEl) {
      labelEl.textContent = 'Set Reference PDF';
    } else {
      pill.textContent = 'Set Reference PDF';
    }
    pill.title = 'Set Default Reference PDF for Codal Auto-Reference';
    pill.classList.remove('has-ref');
  }
}

// ─── 2. Reference PDF Picker Modal (#mo-ref-pdf) ────────────────────────────

let _pickerState = null;
let _pickerWired = false;

function _getSubjectIdOfPdf(pdf) {
  if (!pdf) return null;
  if (pdf.subject_id) return pdf.subject_id;
  if (pdf.folder_id) {
    const f = (S.folders || []).find(x => x && x.id === pdf.folder_id);
    if (f?.subject_id) return f.subject_id;
  }
  return null;
}

function _getSubjectName(subjectId) {
  if (!subjectId) return '';
  const subj = (S.subjects || []).find(s => s && s.id === subjectId);
  return String(subj?.name || '').trim();
}

function _renderRefPdfPickerList() {
  if (typeof document === 'undefined' || !_pickerState) return;
  const listEl = document.getElementById('ref-pdf-list');
  const searchEl = document.getElementById('ref-pdf-search');
  const scopeToggle = document.getElementById('ref-pdf-scope-toggle');
  if (!listEl) return;

  const { mode, subjectId, currentTruePdfId } = _pickerState;
  const showAll = Boolean(scopeToggle?.checked);
  const query = String(searchEl?.value || '').trim().toLowerCase();
  const pdfs = S.pdfs || [];
  const corePdfs = getCoreCodalPdfs();

  // Deduplicate by canonical truePdfId; always include pinned Core Codals first even when showAll is false
  const byCanon = new Map();
  for (const pdf of corePdfs) {
    if (!pdf || !pdf.id) continue;
    const canonId = canonicalPdfId(pdf, pdfs);
    if (!canonId) continue;
    const pdfSubjId = _getSubjectIdOfPdf(pdf);
    const inTargetSubj = Boolean(subjectId && pdfSubjId === subjectId);
    if (!byCanon.has(canonId)) {
      byCanon.set(canonId, { pdf, canonId, pdfSubjId, inTargetSubj, isCore: true });
    }
  }

  for (const pdf of pdfs) {
    if (!pdf || !pdf.id) continue;
    const canonId = canonicalPdfId(pdf, pdfs);
    if (!canonId) continue;
    const pdfSubjId = _getSubjectIdOfPdf(pdf);
    const inTargetSubj = Boolean(subjectId && pdfSubjId === subjectId);
    const isCore = isCoreCodalPdf(canonId) || byCanon.has(canonId);
    if (!showAll && subjectId && !inTargetSubj && !isCore) continue;

    const existing = byCanon.get(canonId);
    if (!existing) {
      byCanon.set(canonId, { pdf, canonId, pdfSubjId, inTargetSubj, isCore });
    } else if (isCore && !existing.isCore) {
      byCanon.set(canonId, { pdf, canonId, pdfSubjId, inTargetSubj, isCore: true });
    } else if (inTargetSubj && !existing.inTargetSubj && !existing.isCore) {
      byCanon.set(canonId, { pdf, canonId, pdfSubjId, inTargetSubj, isCore });
    } else if (!pdf.linked_pdf_id && existing.pdf.linked_pdf_id && existing.inTargetSubj === inTargetSubj) {
      byCanon.set(canonId, { pdf, canonId, pdfSubjId, inTargetSubj, isCore: existing.isCore || isCore });
    }
  }

  let items = Array.from(byCanon.values());
  if (query) {
    items = items.filter(it => {
      const name = String(it.pdf.name || '').toLowerCase();
      const subjName = _getSubjectName(it.pdfSubjId).toLowerCase();
      return name.includes(query) || subjName.includes(query) || (it.isCore && 'core codal'.includes(query));
    });
  }

  items.sort((a, b) => {
    if (a.canonId === currentTruePdfId && b.canonId !== currentTruePdfId) return -1;
    if (b.canonId === currentTruePdfId && a.canonId !== currentTruePdfId) return 1;
    if (a.isCore !== b.isCore) return a.isCore ? -1 : 1;
    if (a.inTargetSubj !== b.inTargetSubj) return a.inTargetSubj ? -1 : 1;
    return String(a.pdf.name || '').localeCompare(String(b.pdf.name || ''));
  });

  listEl.innerHTML = '';

  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'padding:18px 10px;text-align:center;font-size:12px;color:var(--ink-muted);';
    empty.textContent = showAll
      ? 'No matching PDFs found in your library.'
      : 'No PDFs found in this subject. Check "Show all library PDFs" to pick from another subject.';
    listEl.appendChild(empty);
    return;
  }

  for (const item of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ref-pdf-item' + (item.canonId === currentTruePdfId ? ' is-selected' : '');

    const leftWrap = document.createElement('span');
    leftWrap.style.cssText = 'display:inline-flex;align-items:center;gap:6px;min-width:0;overflow:hidden;';

    const nameSpan = document.createElement('span');
    nameSpan.textContent = item.pdf.name || 'Untitled PDF';
    nameSpan.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    leftWrap.appendChild(nameSpan);

    if (item.isCore) {
      const badge = document.createElement('span');
      badge.className = 'ref-core-badge';
      badge.textContent = 'Core Codal';
      leftWrap.appendChild(badge);
    }

    btn.appendChild(leftWrap);

    const metaSpan = document.createElement('span');
    metaSpan.style.cssText = 'font-size:11px;color:var(--ink-muted);flex-shrink:0;';
    const subjLabel = _getSubjectName(item.pdfSubjId);
    metaSpan.textContent = item.canonId === currentTruePdfId
      ? (subjLabel ? `Current · ${subjLabel}` : 'Current')
      : subjLabel;
    btn.appendChild(metaSpan);

    btn.addEventListener('click', async () => {
      try {
        if (mode === 'folder' && _pickerState.folderId) {
          await setFolderDefaultRefPdf(_pickerState.folderId, item.pdf);
          toast(`Reference PDF override set to "${item.pdf.name}".`);
        } else if (_pickerState.subjectId) {
          await setSubjectDefaultRefPdf(_pickerState.subjectId, item.pdf);
          toast(`Default Reference PDF set to "${item.pdf.name}".`);
        }
        closeModal('mo-ref-pdf');
      } catch (err) {
        console.warn('[CodalRef] Failed to save reference PDF:', err);
        toast('Could not save Reference PDF setting.');
      }
    });

    listEl.appendChild(btn);
  }
}

function _ensureRefPdfPickerWired() {
  if (_pickerWired || typeof document === 'undefined') return;
  _pickerWired = true;

  const searchEl = document.getElementById('ref-pdf-search');
  const scopeToggle = document.getElementById('ref-pdf-scope-toggle');
  const clearBtn = document.getElementById('ref-pdf-clear-btn');
  const closeBtn = document.getElementById('ref-pdf-close-btn');

  searchEl?.addEventListener('input', () => _renderRefPdfPickerList());
  scopeToggle?.addEventListener('change', () => _renderRefPdfPickerList());
  closeBtn?.addEventListener('click', () => closeModal('mo-ref-pdf'));

  clearBtn?.addEventListener('click', async () => {
    if (!_pickerState) return;
    try {
      if (_pickerState.mode === 'folder' && _pickerState.folderId) {
        await clearFolderDefaultRefPdf(_pickerState.folderId);
        toast('Folder override cleared — using inherited Reference PDF.');
      } else if (_pickerState.subjectId) {
        await setSubjectDefaultRefPdf(_pickerState.subjectId, null);
        toast('Subject Default Reference PDF cleared.');
      }
      closeModal('mo-ref-pdf');
    } catch (err) {
      console.warn('[CodalRef] Failed to clear reference PDF:', err);
    }
  });
}

export function openRefPdfPickerModal({ mode = 'subject', subjectId = null, folderId = null } = {}) {
  if (typeof document === 'undefined') return;
  const modal = document.getElementById('mo-ref-pdf');
  if (!modal) return;

  _ensureRefPdfPickerWired();

  const fold = folderId ? (S.folders || []).find(f => f && f.id === folderId) : null;
  const resolvedSubjId = subjectId || fold?.subject_id || null;
  const subj = resolvedSubjId ? (S.subjects || []).find(s => s && s.id === resolvedSubjId) : null;

  const titleEl = document.getElementById('ref-pdf-modal-title');
  const subEl = document.getElementById('ref-pdf-modal-subtitle');
  const searchEl = document.getElementById('ref-pdf-search');
  const scopeToggle = document.getElementById('ref-pdf-scope-toggle');
  const clearBtn = document.getElementById('ref-pdf-clear-btn');

  let currentTruePdfId = '';

  if (mode === 'folder' && fold) {
    const directOverride = S.codalDefaultPdfs?.folders?.[fold.id] || '';
    const resolved = resolveDefaultRefPdfForFolder(fold.id);
    currentTruePdfId = resolved?.truePdfId || '';

    if (titleEl) titleEl.textContent = `Reference PDF — ${fold.name}`;
    if (subEl) {
      if (directOverride && resolved?.pdf) {
        subEl.textContent = `Override active: ${resolved.pdf.name}`;
      } else if (resolved?.pdf) {
        subEl.textContent = `Inheriting: ${resolved.pdf.name} (from ${resolved.sourceName || 'Subject'})`;
      } else {
        subEl.textContent = 'No inherited Reference PDF set for this folder yet.';
      }
    }
    if (clearBtn) {
      clearBtn.textContent = 'Use Inherited Default';
      clearBtn.disabled = !directOverride;
      clearBtn.style.display = '';
    }
  } else {
    const directSubj = resolvedSubjId ? (S.codalDefaultPdfs?.subjects?.[resolvedSubjId] || '') : '';
    currentTruePdfId = canonicalPdfId(directSubj, S.pdfs || []);
    const curPdf = currentTruePdfId ? _findPdfRecordByCanonicalId(currentTruePdfId) : null;

    if (titleEl) titleEl.textContent = `Default Reference PDF — ${subj?.name || 'Subject'}`;
    if (subEl) {
      subEl.textContent = curPdf
        ? `Current default: ${curPdf.name} (inherited by all folders in this subject)`
        : 'Choose a primary codal PDF for all folders in this subject.';
    }
    if (clearBtn) {
      clearBtn.textContent = 'Clear Default';
      clearBtn.disabled = !currentTruePdfId;
      clearBtn.style.display = '';
    }
  }

  _pickerState = {
    mode: mode === 'folder' ? 'folder' : 'subject',
    subjectId: resolvedSubjId,
    folderId: fold?.id || null,
    currentTruePdfId,
  };

  if (searchEl) searchEl.value = '';
  if (scopeToggle) {
    // Default to showing subject PDFs unless the subject has zero PDFs
    const hasSubjPdfs = Boolean(
      resolvedSubjId && (S.pdfs || []).some(p => _getSubjectIdOfPdf(p) === resolvedSubjId),
    );
    scopeToggle.checked = !hasSubjPdfs;
  }

  _renderRefPdfPickerList();
  openModal('mo-ref-pdf');
  setTimeout(() => searchEl?.focus?.(), 30);
}

// ─── 3. Local Codal Provision Indexer ───────────────────────────────────────

function _textItemsToPageString(items) {
  if (!Array.isArray(items) || items.length === 0) return '';
  let out = '';
  for (const item of items) {
    if (!item || typeof item.str !== 'string') continue;
    out += item.str;
    out += item.hasEOL ? '\n' : ' ';
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function _extractPagesFromPdfDoc(pdfDoc, canonId, { onProgress, getOcrPage } = {}) {
  const total = pdfDoc?.numPages || 0;
  const pages = new Array(total);
  for (let p = 1; p <= total; p++) {
    let pageStr = '';
    try {
      const page = await pdfDoc.getPage(p);
      const tc = await page.getTextContent();
      pageStr = _textItemsToPageString(tc?.items);
    } catch {
      pageStr = '';
    }

    // OCR fallback when native text is empty/sparse
    if (pageStr.length < 20 && typeof getOcrPage === 'function') {
      try {
        const ocrData = getOcrPage(canonId, p);
        if (ocrData && Array.isArray(ocrData.lines) && ocrData.lines.length > 0) {
          const ocrText = ocrData.lines.map(l => (l && l.str ? l.str : '')).filter(Boolean).join('\n');
          if (ocrText.length > pageStr.length) pageStr = ocrText;
        }
      } catch {}
    }

    pages[p - 1] = pageStr;
    if (typeof onProgress === 'function' && (p === 1 || p % 15 === 0 || p === total)) {
      onProgress({ stage: 'extract', page: p, totalPages: total });
    }
  }
  return { pages, total_pages: total };
}

export function getCachedProvisionIndexSync(truePdfId) {
  const canonId = canonicalPdfId(truePdfId, S.pdfs || []);
  if (!canonId) return null;
  return _provisionIndexMem.get(canonId) || null;
}

export async function ensurePdfProvisionIndex(
  truePdfId,
  { onProgress = null, forceRebuild = false, allowRemoteFetch = true, deps = {} } = {},
) {
  const canonId = canonicalPdfId(truePdfId, S.pdfs || []);
  if (!canonId) return null;

  if (!forceRebuild && _provisionIndexMem.has(canonId)) {
    return _provisionIndexMem.get(canonId);
  }

  const prevInflight = !forceRebuild ? _provisionInflight.get(canonId) : null;
  if (prevInflight && (!allowRemoteFetch || prevInflight.allowRemoteFetch)) {
    return prevInflight.promise;
  }

  const getRefCache = deps.getCodalRefCache || getCodalRefCache;
  const setRefCache = deps.setCodalRefCache || setCodalRefCache;
  const getTextIndex = deps.getCachedPdfTextIndex || getCachedPdfTextIndex;
  const setTextIndex = deps.setCachedPdfTextIndex || setCachedPdfTextIndex;
  const getPdfCache = deps.getCachedPDF || getCachedPDF;

  const task = (async () => {
    try {
      if (allowRemoteFetch && prevInflight && !prevInflight.allowRemoteFetch) {
        const localRes = await prevInflight.promise.catch(() => null);
        if (localRes) return localRes;
      }

      const cacheKey = `provisions:${canonId}`;
      const [cachedProv, cachedText] = await Promise.all([
        forceRebuild ? Promise.resolve(null) : getRefCache(cacheKey).catch(() => null),
        getTextIndex(canonId).catch(() => null),
      ]);

      if (cachedText && Array.isArray(cachedText.pages) && cachedText.pages.length > 0) {
        _textPagesMem.set(canonId, cachedText.pages);
      }

      // Fast path: cached provisions match cached pdf_text_index timestamp
      if (
        !forceRebuild &&
        cachedProv &&
        cachedProv.provisions &&
        cachedText &&
        Array.isArray(cachedText.pages) &&
        cachedText.pages.length > 0 &&
        Number(cachedProv.text_updated_at || 0) === Number(cachedText.updated_at || 0)
      ) {
        const memRec = {
          provisions: cachedProv.provisions,
          pages: cachedText.pages,
          total_pages: cachedProv.total_pages || cachedText.pages.length,
          text_updated_at: cachedText.updated_at || 0,
        };
        _provisionIndexMem.set(canonId, memRec);
        return memRec;
      }

      // Path 2: pdf_text_index exists -> parse provisions without downloading PDF
      if (cachedText && Array.isArray(cachedText.pages) && cachedText.pages.length > 0) {
        const { provisions } = parseProvisionsFromPages(cachedText.pages);
        const textUpdatedAt = Number(cachedText.updated_at) || Date.now();
        const totalPages = cachedText.total_pages || cachedText.pages.length;
        await setRefCache({
          key: cacheKey,
          pdf_id: canonId,
          total_pages: totalPages,
          text_updated_at: textUpdatedAt,
          provisions,
        }).catch(() => false);
        const memRec = {
          provisions,
          pages: cachedText.pages,
          total_pages: totalPages,
          text_updated_at: textUpdatedAt,
        };
        _provisionIndexMem.set(canonId, memRec);
        return memRec;
      }

      // Path 3: Cached provisions exist even if pdf_text_index was cleared
      if (!forceRebuild && cachedProv && cachedProv.provisions) {
        const memRec = {
          provisions: cachedProv.provisions,
          pages: _textPagesMem.get(canonId) || [],
          total_pages: cachedProv.total_pages || 0,
          text_updated_at: cachedProv.text_updated_at || 0,
        };
        _provisionIndexMem.set(canonId, memRec);
        return memRec;
      }

      // Path 4: Extract pages live from S.pdfDoc or PDF blob (IDB cache / Drive)
      let getOcrPage = deps.getOcrPageData || null;
      if (!getOcrPage) {
        try {
          const ocrMod = await import('./ocr.js');
          getOcrPage = ocrMod.getOcrPageData;
        } catch {
          getOcrPage = null;
        }
      }

      let extracted = null;
      const openCanonId = S.curPDF ? canonicalPdfId(S.curPDF, S.pdfs || []) : '';
      if (openCanonId === canonId && S.pdfDoc) {
        extracted = await _extractPagesFromPdfDoc(S.pdfDoc, canonId, { onProgress, getOcrPage });
      } else {
        const pdfObj = _findPdfRecordByCanonicalId(canonId);
        const driveId = pdfObj?.drive_file_id || null;
        let data = null;

        if (deps.fetchPdfBytes) {
          if (allowRemoteFetch) {
            data = await deps.fetchPdfBytes(canonId, pdfObj);
          }
        } else if (driveId) {
          if (S.pdfCache && S.pdfCache[driveId]) {
            data = S.pdfCache[driveId];
          } else {
            data = await getPdfCache(driveId).catch(() => null);
          }
          if (!data && allowRemoteFetch) {
            const { driveFetchPDF } = await import('./drive.js');
            if (typeof onProgress === 'function') {
              onProgress({ stage: 'download', message: `Downloading ${pdfObj?.name || 'Reference PDF'}…` });
            }
            data = await driveFetchPDF(driveId, null, pdfObj?.name || '');
          }
        }

        if (data && typeof pdfjsLib !== 'undefined') {
          const bytes = data instanceof Uint8Array
            ? data
            : data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : typeof data.arrayBuffer === 'function'
                ? new Uint8Array(await data.arrayBuffer())
                : null;
          if (bytes) {
            const loadingTask = pdfjsLib.getDocument({ data: bytes.slice(0) });
            let pdfDoc = null;
            try {
              pdfDoc = await loadingTask.promise;
              extracted = await _extractPagesFromPdfDoc(pdfDoc, canonId, { onProgress, getOcrPage });
            } finally {
              try { await pdfDoc?.destroy?.(); } catch {}
            }
          }
        }
      }

      if (!extracted || !Array.isArray(extracted.pages) || extracted.pages.length === 0) {
        return null;
      }

      const updatedAt = Date.now();
      await setTextIndex({
        pdf_id: canonId,
        total_pages: extracted.total_pages,
        pages: extracted.pages,
        updated_at: updatedAt,
      }).catch(() => false);

      const { provisions } = parseProvisionsFromPages(extracted.pages);
      await setRefCache({
        key: cacheKey,
        pdf_id: canonId,
        total_pages: extracted.total_pages,
        text_updated_at: updatedAt,
        provisions,
      }).catch(() => false);

      _textPagesMem.set(canonId, extracted.pages);
      const memRec = {
        provisions,
        pages: extracted.pages,
        total_pages: extracted.total_pages,
        text_updated_at: updatedAt,
      };
      _provisionIndexMem.set(canonId, memRec);
      return memRec;
    } finally {
      if (_provisionInflight.get(canonId)?.promise === task) {
        _provisionInflight.delete(canonId);
      }
    }
  })();

  if (!forceRebuild) {
    _provisionInflight.set(canonId, { promise: task, allowRemoteFetch: Boolean(allowRemoteFetch) });
  }
  return task;
}

export function getCachedProvisionTextPages(truePdfId) {
  const canonId = canonicalPdfId(truePdfId, S.pdfs || []);
  if (!canonId) return [];
  const mem = _provisionIndexMem.get(canonId);
  if (mem && Array.isArray(mem.pages) && mem.pages.length > 0) {
    return mem.pages;
  }
  return _textPagesMem.get(canonId) || [];
}

// ─── 4. Scoped Incremental Backlink Indexer ─────────────────────────────────

function _getLinkedFoldersForPdf(canonId, { includeArchived = false } = {}) {
  const folders = S.folders || [];
  const linked = [];
  for (const f of folders) {
    if (!f || !f.id) continue;
    if (!includeArchived && isFolderArchived(f.id)) continue;
    const resolved = resolveDefaultRefPdfForFolder(f.id);
    if (resolved && resolved.truePdfId === canonId) {
      linked.push(f);
    }
  }
  return linked;
}

function _getLocalFolderHtml(folder) {
  if (!folder || !folder.id) return null;
  if (typeof folder.notes === 'string') return folder.notes;
  const local = safeStorageGet(`local_folder_notes_${folder.id}`, null);
  return typeof local === 'string' ? local : null;
}

export async function ensurePdfBacklinksIndex(
  truePdfId,
  { forceRefresh = false, includeArchived = false, deps = {} } = {},
) {
  const canonId = canonicalPdfId(truePdfId, S.pdfs || []);
  if (!canonId) {
    return { mentionsByKey: {}, folderHashes: {}, updated_at: Date.now() };
  }

  const inflightKey = `${canonId}|${includeArchived ? 'all' : 'active'}|${forceRefresh ? 'force' : 'norm'}`;
  if (_backlinksInflight.has(inflightKey)) {
    return _backlinksInflight.get(inflightKey);
  }

  const getRefCache = deps.getCodalRefCache || getCodalRefCache;
  const setRefCache = deps.setCodalRefCache || setCodalRefCache;
  const getTextIndex = deps.getCachedPdfTextIndex || getCachedPdfTextIndex;
  const loadFolderNotes = deps.loadFolderNotes || dbLoadFolderNotes;

  const task = (async () => {
    try {
      // Prime text pages in memory from IDB pdf_text_index so paragraph anchors resolve synchronously
      if (!_textPagesMem.has(canonId) && !_provisionIndexMem.has(canonId)) {
        const textIdx = await getTextIndex(canonId).catch(() => null);
        if (textIdx && Array.isArray(textIdx.pages) && textIdx.pages.length > 0) {
          _textPagesMem.set(canonId, textIdx.pages);
        }
      }

      const cacheKey = `backlinks:${canonId}`;
      const cached = await getRefCache(cacheKey).catch(() => null);

      const folderHashes = { ...(cached?.folderHashes || {}) };
      const mentionsByKey = _cloneMentionsByKey(cached?.mentionsByKey);

      const allLinkedFolders = _getLinkedFoldersForPdf(canonId, { includeArchived: true });
      const allLinkedFolderIds = new Set(allLinkedFolders.map(f => f.id));
      const linkedFolders = _getLinkedFoldersForPdf(canonId, { includeArchived });

      let dirty = false;

      // Only prune folders genuinely no longer linked to this PDF across ALL folders
      // (preserves cached archived folder hashes & mentions when includeArchived === false)
      for (const fid of Object.keys(folderHashes)) {
        if (!allLinkedFolderIds.has(fid)) {
          _removeFolderMentions(mentionsByKey, fid);
          delete folderHashes[fid];
          dirty = true;
        }
      }
      // Also strip any stray mentions for folders no longer linked anywhere
      for (const key of Object.keys(mentionsByKey)) {
        const kept = mentionsByKey[key].filter(m => m && allLinkedFolderIds.has(m.folderId));
        if (kept.length > 0) mentionsByKey[key] = kept;
        else {
          delete mentionsByKey[key];
          dirty = true;
        }
      }

      const toWarmFetch = [];

      // Pass A: Index locally available folder HTML immediately
      for (const fold of linkedFolders) {
        const localHtml = _getLocalFolderHtml(fold);
        if (localHtml !== null && (!forceRefresh || typeof fold.notes === 'string')) {
          const hash = _hashText(localHtml);
          if (forceRefresh || folderHashes[fold.id] !== hash) {
            _removeFolderMentions(mentionsByKey, fold.id);
            const parsed = extractMentionsFromFolderHtml(localHtml, {
              folderId: fold.id,
              folderName: fold.name || '',
              parentName: _getFolderParentName(fold),
            });
            for (const m of parsed) {
              if (!mentionsByKey[m.key]) mentionsByKey[m.key] = [];
              mentionsByKey[m.key].push(m);
            }
            folderHashes[fold.id] = hash;
            dirty = true;
          }
        } else if (S.folderNotesMap?.[fold.id] === true && (forceRefresh || !folderHashes[fold.id])) {
          toWarmFetch.push(fold);
        }
      }

      // Pass B: One-time-per-device throttled warm scan in batches of 8 for uncached linked folders
      for (let i = 0; i < toWarmFetch.length; i += WARM_SCAN_BATCH_SIZE) {
        const batch = toWarmFetch.slice(i, i + WARM_SCAN_BATCH_SIZE);
        const fetched = await Promise.all(
          batch.map(async (fold) => {
            try {
              const html = await loadFolderNotes(fold.id, { onlyIfUnloaded: !forceRefresh });
              return { fold, html: typeof html === 'string' ? html : '' };
            } catch {
              return { fold, html: null };
            }
          }),
        );

        for (const { fold, html } of fetched) {
          if (html === null) continue;
          const hash = _hashText(html);
          if (forceRefresh || folderHashes[fold.id] !== hash) {
            _removeFolderMentions(mentionsByKey, fold.id);
            const parsed = extractMentionsFromFolderHtml(html, {
              folderId: fold.id,
              folderName: fold.name || '',
              parentName: _getFolderParentName(fold),
            });
            for (const m of parsed) {
              if (!mentionsByKey[m.key]) mentionsByKey[m.key] = [];
              mentionsByKey[m.key].push(m);
            }
            folderHashes[fold.id] = hash;
            dirty = true;
          }
          // Raw HTML is intentionally NOT retained in codal_ref_cache
        }
      }

      const record = {
        key: cacheKey,
        pdf_id: canonId,
        updated_at: Date.now(),
        folderHashes,
        mentionsByKey,
      };

      _backlinksIndexMem.set(canonId, record);

      if (dirty || !cached) {
        await setRefCache(record).catch(() => false);
      }

      _dispatchWindowEvent('la:codal-backlinks-updated', { pdfId: canonId, includeArchived });
      return {
        mentionsByKey: record.mentionsByKey,
        folderHashes: record.folderHashes,
        updated_at: record.updated_at,
      };
    } finally {
      _backlinksInflight.delete(inflightKey);
    }
  })();

  _backlinksInflight.set(inflightKey, task);
  return task;
}

export async function updateFolderBacklinksForFolder(folderId, html, { deps = {} } = {}) {
  if (!folderId) return;
  const resolved = resolveDefaultRefPdfForFolder(folderId);
  if (!resolved || !resolved.truePdfId) return;

  const canonId = resolved.truePdfId;
  const fold = (S.folders || []).find(f => f && f.id === folderId);
  const folderName = String(fold?.name || '').trim();
  const parentName = _getFolderParentName(fold);

  const getRefCache = deps.getCodalRefCache || getCodalRefCache;
  const setRefCache = deps.setCodalRefCache || setCodalRefCache;
  const cacheKey = `backlinks:${canonId}`;

  const existing = _backlinksIndexMem.get(canonId) || (await getRefCache(cacheKey).catch(() => null));
  const folderHashes = { ...(existing?.folderHashes || {}) };
  const mentionsByKey = _cloneMentionsByKey(existing?.mentionsByKey);

  // Remove previous mentions for this folder so deleted citations vanish immediately
  _removeFolderMentions(mentionsByKey, folderId);

  const safeHtml = typeof html === 'string' ? html : '';
  const parsed = extractMentionsFromFolderHtml(safeHtml, {
    folderId,
    folderName,
    parentName,
  });

  for (const m of parsed) {
    if (!mentionsByKey[m.key]) mentionsByKey[m.key] = [];
    mentionsByKey[m.key].push(m);
  }

  folderHashes[folderId] = _hashText(safeHtml);

  const record = {
    key: cacheKey,
    pdf_id: canonId,
    updated_at: Date.now(),
    folderHashes,
    mentionsByKey,
  };

  _backlinksIndexMem.set(canonId, record);
  await setRefCache(record).catch(() => false);

  _dispatchWindowEvent('la:codal-backlinks-updated', { pdfId: canonId, folderId });
}

export function getBacklinksForHighlight(ann, truePdfId, { includeArchived = false } = {}) {
  if (!ann) return null;
  const canonId = canonicalPdfId(truePdfId || ann.pdf_file_id || S.curPDF, S.pdfs || []);
  if (!canonId) return null;

  const pageTexts = getCachedProvisionTextPages(canonId);
  const prov = resolveHighlightProvisionKey(ann, pageTexts);
  if (!prov) return null;

  const cached = _backlinksIndexMem.get(canonId);
  if (!cached || !cached.mentionsByKey) return null;

  const rawMentions = cached.mentionsByKey[prov.key];
  if (!Array.isArray(rawMentions) || rawMentions.length === 0) return null;

  const targetPar = prov.par ? String(prov.par).toLowerCase() : null;
  const baseMentions = rawMentions.map((m, idx) => ({
    folderId: m.folderId,
    folderName: m.folderName,
    parentName: m.parentName || '',
    par: m.par ?? null,
    snippet: m.snippet || '',
    blockIndex: typeof m.blockIndex === 'number' ? m.blockIndex : -1,
    exactPar: Boolean(targetPar && m.par && String(m.par).toLowerCase() === targetPar),
    _idx: idx,
  }));

  baseMentions.sort((a, b) => {
    if (a.exactPar !== b.exactPar) return a.exactPar ? -1 : 1;
    return a._idx - b._idx;
  });

  const sortedMentions = baseMentions.map(({ _idx, ...rest }) => rest);
  const grouped = groupBacklinksBySemester(sortedMentions, {
    semestersState: S.semesters,
    subjects: S.subjects || [],
    folders: S.folders || [],
    archivedSet: S.archivedSubjects || new Set(),
  });

  return {
    provisionKey: prov.key,
    par: targetPar,
    mentions: includeArchived ? [...grouped.active, ...grouped.archived] : grouped.active,
    activeMentions: grouped.active,
    archivedMentions: grouped.archived,
    archivedByTerm: grouped.archivedByTerm,
    archivedCount: grouped.archived.length,
  };
}

// ─── 5. Event Listeners (Live Sync) ─────────────────────────────────────────

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('la:folder-notes-updated', (e) => {
    const folderId = e?.detail?.folderId;
    const notes = e?.detail?.notes;
    if (folderId) {
      updateFolderBacklinksForFolder(folderId, notes).catch(() => {});
    }
  });

  window.addEventListener('la:codal-default-pdfs-changed', () => {
    const activeId = _getActiveFolderId();
    if (activeId) {
      updateFolderDocRefPill(activeId);
    }
    if (S.curPDF) {
      const trueId = canonicalPdfId(S.curPDF, S.pdfs || []);
      if (trueId) {
        ensurePdfBacklinksIndex(trueId).catch(() => {});
      }
    }
  });
}
