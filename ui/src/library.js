// ═══════════════════════════════════════════════
// LIBRARY — sidebar rendering with all upgrades:
//   - Annotation count badges
//   - Rename (subject, folder, PDF)
//   - Drag-to-reorder folders
//   - Recent PDFs
// ═══════════════════════════════════════════════
import {
  S,
  isSubjectArchived,
  getVisibleSubjects,
  getArchivedSubjects,
  isCoreCodalPdf,
  getCoreCodalPdfs,
  getActiveTerm,
  getPastTerms,
} from './state.js';
import { toast, openModal, closeModal, syncSpin, syncOK, syncErr } from './ui.js';
import {
  dbLoad,
  dbCreateSubject, dbRenameSubject, dbDelSubject, setSubjectArchived,
  dbCreateFolder,  dbRenameFolder,  dbDelFolder, dbReorderFolder, dbMoveFolder,
  dbRegisterPDF,   dbRenamePDF,     dbDelPDF,    dbMovePDF, dbReorderPDF,
  dbLoadAnnCounts, dbUpdateFolderNotes, dbSetSetting, dbGetSetting,
  setCoreCodalPinned, dbSetTermArchived,
} from './db.js';
import { updateTermLabels, openStartNewSemesterModal } from './semester-ui.js';
import { safeStorageGet, safeStorageSet, safeStorageRemove } from './storage.js';
import { isFolderOfflineReady, makeFolderAvailableOffline, removeFolderOfflineCache } from './offline.js';
import { driveUploadPDF, driveDeleteFile, driveEnsureSubFolder, driveResolveFolderPath, scheduleDriveOrganize } from './drive.js';
import { openPDFFromLibrary, updateActivePDF, openFolderDoc, renderRecentPDFs } from './viewer.js';
import { closeSidebar } from './ui.js';
import { exportFolderToPDF, exportPdfsToPDF } from './export.js';
import {
  getSubjectBinderColor,
  hasCaseDigest,
  getFolderDigestProgress,
  openCaseDigestForPdf,
  renderStudyDesk,
  renderDocTabs,
} from './goodnotes-ui.js';
import { renderEditableSchedule } from './schedule.js';
import { resolveDefaultRefPdfForFolder } from './codal-ref.js';
import { getFolderSyncStatus } from './bulk-annotate-store.js';

let _folderSyncListenerBound = false;
function _bindFolderSyncListenerOnce() {
  if (_folderSyncListenerBound) return;
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  _folderSyncListenerBound = true;
  window.addEventListener('la:folder-sync-changed', () => {
    if (typeof document !== 'undefined' && document.getElementById('lib-tree')) {
      renderLibrary();
    }
  });
}
_bindFolderSyncListenerOnce();

function _safeFolderSyncStatus(fold) {
  if (!fold || !fold.id) return { state: 'none', record: null };
  try {
    if (typeof localStorage === 'undefined') return { state: 'none', record: null };
    return getFolderSyncStatus(fold.id, fold.notes) || { state: 'none', record: null };
  } catch {
    return { state: 'none', record: null };
  }
}

function _formatSyncDate(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return '';
  }
}

function _buildFolderSyncDotHtml(fold) {
  const status = _safeFolderSyncStatus(fold);
  if (!status || status.state === 'none') return '';
  const rec = status.record || {};
  const pdfLabel = rec.pdfName ? String(rec.pdfName) : 'Reference PDF';
  const dateStr = _formatSyncDate(rec.syncedAt);
  if (status.state === 'stale') {
    const title = dateStr
      ? `Notes edited since last sync (${pdfLabel}, ${dateStr})`
      : `Notes edited since last sync (${pdfLabel})`;
    return `<span class="fld-sync-dot fld-sync-dot--stale" title="${escLibHtml(title)}" aria-label="${escLibHtml(title)}"></span>`;
  }
  const title = dateStr
    ? `Synced to ${pdfLabel} on ${dateStr}`
    : `Synced to ${pdfLabel}`;
  return `<span class="fld-sync-dot fld-sync-dot--synced" title="${escLibHtml(title)}" aria-label="${escLibHtml(title)}"></span>`;
}

let _pdfToLink = null;
let _folderNotesId = null;

// ── Library Right-Click Context Menu ──
let _ctxTarget = null;
let _ctxIsFolder = false;
let _ctxSubj = null;
let _ctxSubjEl = null;

function escLibHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function svgIcon(id, cls = 'icon icon-sm') {
  return `<svg class="${cls}" aria-hidden="true"><use href="#${id}"/></svg>`;
}

function setCtxItemLabel(el, iconId, text) {
  if (!el) return;
  el.innerHTML = `${svgIcon(iconId)}<span>${escLibHtml(text)}</span>`;
}

function ensureLibCtxMenuItems() {
  const menu = document.getElementById('lib-ctx-menu');
  if (!menu) return;
  const linkBtn = document.getElementById('lib-ctx-link');
  if (!document.getElementById('ctx-move-folder')) {
    const moveItem = document.createElement('div');
    moveItem.className = 'ctx-item';
    moveItem.id = 'ctx-move-folder';
    setCtxItemLabel(moveItem, 'i-folder', 'Move to Folder…');
    if (linkBtn && linkBtn.nextSibling) {
      menu.insertBefore(moveItem, linkBtn.nextSibling);
    } else {
      menu.appendChild(moveItem);
    }
  }
  if (!document.getElementById('ctx-set-syllabus')) {
    const sylItem = document.createElement('div');
    sylItem.className = 'ctx-item';
    sylItem.id = 'ctx-set-syllabus';
    setCtxItemLabel(sylItem, 'i-bookmark', 'Set as Subject Syllabus');
    const moveItem = document.getElementById('ctx-move-folder');
    if (moveItem && moveItem.nextSibling) {
      menu.insertBefore(sylItem, moveItem.nextSibling);
    } else {
      menu.appendChild(sylItem);
    }
  }
  if (!document.getElementById('ctx-ocr-studio')) {
    const ocrItem = document.createElement('div');
    ocrItem.className = 'ctx-item';
    ocrItem.id = 'ctx-ocr-studio';
    setCtxItemLabel(ocrItem, 'i-scan', 'OCR & Compress PDF (Studio)…');
    const sylItem = document.getElementById('ctx-set-syllabus');
    if (sylItem && sylItem.nextSibling) {
      menu.insertBefore(ocrItem, sylItem.nextSibling);
    } else {
      menu.appendChild(ocrItem);
    }
  }
  if (!document.getElementById('ctx-perplexity-digest')) {
    const pplxPdfItem = document.createElement('div');
    pplxPdfItem.className = 'ctx-item';
    pplxPdfItem.id = 'ctx-perplexity-digest';
    pplxPdfItem.style.color = 'var(--gold)';
    pplxPdfItem.style.fontWeight = '600';
    setCtxItemLabel(pplxPdfItem, 'i-spark', 'Perplexity Digest (Auto Case Digest)');
    const ocrItem = document.getElementById('ctx-ocr-studio');
    if (ocrItem && ocrItem.nextSibling) {
      menu.insertBefore(pplxPdfItem, ocrItem.nextSibling);
    } else {
      menu.appendChild(pplxPdfItem);
    }
    pplxPdfItem.addEventListener('click', async () => {
      if (!_ctxTarget || _ctxIsFolder) return;
      const pdf = Array.isArray(_ctxTarget) ? _ctxTarget[0] : _ctxTarget;
      hideLibCtxMenu();
      const { runPerplexityDigestForPdf } = await import('./smart-copy.js');
      await runPerplexityDigestForPdf(pdf);
    });
  }
  if (!document.getElementById('ctx-gemini-digest')) {
    const gemPdfItem = document.createElement('div');
    gemPdfItem.className = 'ctx-item ctx-item--gemini';
    gemPdfItem.id = 'ctx-gemini-digest';
    setCtxItemLabel(gemPdfItem, 'i-spark', 'Gemini Digest (Auto Case Digest)');
    const pplxPdfEl = document.getElementById('ctx-perplexity-digest');
    if (pplxPdfEl && pplxPdfEl.nextSibling) {
      menu.insertBefore(gemPdfItem, pplxPdfEl.nextSibling);
    } else {
      menu.appendChild(gemPdfItem);
    }
    gemPdfItem.addEventListener('click', async () => {
      if (!_ctxTarget || _ctxIsFolder) return;
      const target = _ctxTarget;
      hideLibCtxMenu();
      if (Array.isArray(target)) {
        const { runBatchGeminiDigestForPdfs } = await import('./smart-copy.js');
        await runBatchGeminiDigestForPdfs(target);
      } else {
        const { runGeminiDigestForPdf } = await import('./smart-copy.js');
        await runGeminiDigestForPdf(target);
      }
    });
  }
  if (!document.getElementById('ctx-folder-perplexity-digest')) {
    const pplxFoldItem = document.createElement('div');
    pplxFoldItem.className = 'ctx-item';
    pplxFoldItem.id = 'ctx-folder-perplexity-digest';
    pplxFoldItem.style.color = 'var(--gold)';
    pplxFoldItem.style.fontWeight = '600';
    setCtxItemLabel(pplxFoldItem, 'i-spark', 'Perplexity Digest All PDFs in Folder');
    const exportBtn = document.getElementById('lib-ctx-export-pdf');
    if (exportBtn) {
      menu.insertBefore(pplxFoldItem, exportBtn);
    } else {
      menu.appendChild(pplxFoldItem);
    }
    pplxFoldItem.addEventListener('click', async () => {
      if (!_ctxTarget || !_ctxIsFolder) return;
      const folderTarget = _ctxTarget;
      hideLibCtxMenu();
      const { runBatchPerplexityDigestForFolders } = await import('./smart-copy.js');
      await runBatchPerplexityDigestForFolders(folderTarget);
    });
  }
  if (!document.getElementById('ctx-folder-gemini-digest')) {
    const gemFoldItem = document.createElement('div');
    gemFoldItem.className = 'ctx-item ctx-item--gemini';
    gemFoldItem.id = 'ctx-folder-gemini-digest';
    setCtxItemLabel(gemFoldItem, 'i-spark', 'Gemini Digest All PDFs in Folder');
    const exportBtn = document.getElementById('lib-ctx-export-pdf');
    if (exportBtn) {
      menu.insertBefore(gemFoldItem, exportBtn);
    } else {
      menu.appendChild(gemFoldItem);
    }
    gemFoldItem.addEventListener('click', async () => {
      if (!_ctxTarget || !_ctxIsFolder) return;
      const folderTarget = _ctxTarget;
      hideLibCtxMenu();
      const { runBatchGeminiDigestForFolders } = await import('./smart-copy.js');
      await runBatchGeminiDigestForFolders(folderTarget);
    });
  }
  const offlinePdfBtn = document.getElementById('lib-ctx-offline');
  if (!document.getElementById('ctx-pdf-offline-remove')) {
    const remPdfItem = document.createElement('div');
    remPdfItem.className = 'ctx-item';
    remPdfItem.id = 'ctx-pdf-offline-remove';
    setCtxItemLabel(remPdfItem, 'i-trash', 'Remove Offline Copy');
    if (offlinePdfBtn && offlinePdfBtn.nextSibling) {
      menu.insertBefore(remPdfItem, offlinePdfBtn.nextSibling);
    } else {
      menu.appendChild(remPdfItem);
    }
    remPdfItem.addEventListener('click', async () => {
      if (!_ctxTarget || _ctxIsFolder) return;
      const pdf = _ctxTarget;
      hideLibCtxMenu();
      const driveId = pdf.drive_file_id || S.pdfs.find(p => p.id === pdf.linked_pdf_id)?.drive_file_id;
      if (!driveId) return;
      if (S.pdfCache) delete S.pdfCache[driveId];
      const { deleteCachedPDF } = await import('./pdfcache.js');
      await deleteCachedPDF(driveId);
      toast(`Removed offline copy of "${pdf.name}".`);
    });
  }
  if (!document.getElementById('ctx-folder-offline-save')) {
    const saveFoldItem = document.createElement('div');
    saveFoldItem.className = 'ctx-item';
    saveFoldItem.id = 'ctx-folder-offline-save';
    setCtxItemLabel(saveFoldItem, 'i-download', 'Make Folder Available Offline');
    const forceSyncBtn = document.getElementById('lib-ctx-force-sync');
    if (forceSyncBtn) {
      menu.insertBefore(saveFoldItem, forceSyncBtn);
    } else {
      menu.appendChild(saveFoldItem);
    }
    saveFoldItem.addEventListener('click', async () => {
      if (!_ctxTarget || !_ctxIsFolder) return;
      const folderTarget = _ctxTarget;
      hideLibCtxMenu();
      await makeFolderAvailableOffline(folderTarget);
    });
  }
  if (!document.getElementById('lib-ctx-pin-codal')) {
    const pinCodalItem = document.createElement('div');
    pinCodalItem.className = 'ctx-item';
    pinCodalItem.id = 'lib-ctx-pin-codal';
    setCtxItemLabel(pinCodalItem, 'i-pin', 'Pin to Core Codals');
    const anchor = document.getElementById('lib-ctx-set-page') || document.getElementById('lib-ctx-link');
    if (anchor && anchor.nextSibling) {
      menu.insertBefore(pinCodalItem, anchor.nextSibling);
    } else {
      menu.appendChild(pinCodalItem);
    }
  }
  if (!document.getElementById('lib-ctx-scaffold-syllabus')) {
    const scaffoldItem = document.createElement('div');
    scaffoldItem.className = 'ctx-item';
    scaffoldItem.id = 'lib-ctx-scaffold-syllabus';
    setCtxItemLabel(scaffoldItem, 'i-folder', 'Scaffold Subfolders from Syllabus…');
    const sylBtn = document.getElementById('lib-ctx-syllabus');
    if (sylBtn && sylBtn.nextSibling) {
      menu.insertBefore(scaffoldItem, sylBtn.nextSibling);
    } else if (sylBtn) {
      menu.appendChild(scaffoldItem);
    } else {
      const exportBtn = document.getElementById('lib-ctx-export-pdf');
      if (exportBtn) menu.insertBefore(scaffoldItem, exportBtn);
      else menu.appendChild(scaffoldItem);
    }
  }
  const subjMenuEl = document.getElementById('subj-ctx-menu');
  if (subjMenuEl && !document.getElementById('subj-ctx-scaffold-syllabus')) {
    const subjScaffoldItem = document.createElement('div');
    subjScaffoldItem.className = 'ctx-item';
    subjScaffoldItem.id = 'subj-ctx-scaffold-syllabus';
    setCtxItemLabel(subjScaffoldItem, 'i-list', 'Scaffold Folders from Syllabus…');
    const refAnchor = document.getElementById('subj-ctx-ref-pdf');
    if (refAnchor && refAnchor.nextSibling) {
      subjMenuEl.insertBefore(subjScaffoldItem, refAnchor.nextSibling);
    } else {
      subjMenuEl.appendChild(subjScaffoldItem);
    }
  }
  if (!document.getElementById('lib-ctx-ref-pdf')) {
    const refPdfItem = document.createElement('div');
    refPdfItem.className = 'ctx-item';
    refPdfItem.id = 'lib-ctx-ref-pdf';
    setCtxItemLabel(refPdfItem, 'i-book', 'Set Reference PDF (Override)…');
    const sylBtn = document.getElementById('lib-ctx-syllabus');
    if (sylBtn && sylBtn.nextSibling) {
      menu.insertBefore(refPdfItem, sylBtn.nextSibling);
    } else if (sylBtn) {
      menu.appendChild(refPdfItem);
    } else {
      const exportBtn = document.getElementById('lib-ctx-export-pdf');
      if (exportBtn) menu.insertBefore(refPdfItem, exportBtn);
      else menu.appendChild(refPdfItem);
    }
    refPdfItem.addEventListener('click', () => {
      if (!_ctxTarget || !_ctxIsFolder || Array.isArray(_ctxTarget)) return;
      const fold = _ctxTarget;
      hideLibCtxMenu();
      import('./codal-ref.js')
        .then(m => m.openRefPdfPickerModal?.({ mode: 'folder', folderId: fold.id, subjectId: fold.subject_id }))
        .catch(() => {});
    });
  }
  if (!document.getElementById('lib-ctx-auto-annotate')) {
    const autoAnnItem = document.createElement('div');
    autoAnnItem.className = 'ctx-item';
    autoAnnItem.id = 'lib-ctx-auto-annotate';
    setCtxItemLabel(autoAnnItem, 'i-highlight', 'Auto-Annotate Folder Notes…');
    const refPdfItem = document.getElementById('lib-ctx-ref-pdf');
    if (refPdfItem && refPdfItem.nextSibling) {
      menu.insertBefore(autoAnnItem, refPdfItem.nextSibling);
    } else if (refPdfItem) {
      menu.appendChild(autoAnnItem);
    } else {
      const exportBtn = document.getElementById('lib-ctx-export-pdf');
      if (exportBtn) menu.insertBefore(autoAnnItem, exportBtn);
      else menu.appendChild(autoAnnItem);
    }
    autoAnnItem.addEventListener('click', () => {
      if (!_ctxTarget || !_ctxIsFolder || Array.isArray(_ctxTarget)) return;
      const target = _ctxTarget;
      hideLibCtxMenu();
      import('./bulk-annotate.js')
        .then(m => m.openBulkAnnotateForFolder?.(target))
        .catch(() => {});
    });
  }
  if (!document.getElementById('lib-ctx-auto-annotate-tree')) {
    const autoAnnTreeItem = document.createElement('div');
    autoAnnTreeItem.className = 'ctx-item';
    autoAnnTreeItem.id = 'lib-ctx-auto-annotate-tree';
    setCtxItemLabel(autoAnnTreeItem, 'i-highlight', 'Auto-Annotate Folder & Subfolders…');
    const autoAnnItem = document.getElementById('lib-ctx-auto-annotate');
    if (autoAnnItem && autoAnnItem.nextSibling) {
      menu.insertBefore(autoAnnTreeItem, autoAnnItem.nextSibling);
    } else if (autoAnnItem) {
      menu.appendChild(autoAnnTreeItem);
    } else {
      const exportBtn = document.getElementById('lib-ctx-export-pdf');
      if (exportBtn) menu.insertBefore(autoAnnTreeItem, exportBtn);
      else menu.appendChild(autoAnnTreeItem);
    }
    autoAnnTreeItem.addEventListener('click', () => {
      if (!_ctxTarget || !_ctxIsFolder || Array.isArray(_ctxTarget)) return;
      const target = _ctxTarget;
      hideLibCtxMenu();
      import('./bulk-annotate.js')
        .then(m => m.openBulkAnnotateForFolderTree?.(target))
        .catch(() => {});
    });
  }
  if (!document.getElementById('ctx-folder-offline-remove')) {
    const remFoldItem = document.createElement('div');
    remFoldItem.className = 'ctx-item';
    remFoldItem.id = 'ctx-folder-offline-remove';
    setCtxItemLabel(remFoldItem, 'i-trash', 'Remove Folder Offline Copy');
    const forceSyncBtn = document.getElementById('lib-ctx-force-sync');
    if (forceSyncBtn) {
      menu.insertBefore(remFoldItem, forceSyncBtn);
    } else {
      menu.appendChild(remFoldItem);
    }
    remFoldItem.addEventListener('click', async () => {
      if (!_ctxTarget || !_ctxIsFolder) return;
      const folderTarget = _ctxTarget;
      hideLibCtxMenu();
      await removeFolderOfflineCache(folderTarget);
    });
  }
}

export function showLibCtxMenu(item, x, y, isFolder = false) {
  let target = item;
  _ctxIsFolder = isFolder;

  const exportBtn = document.getElementById('lib-ctx-export-pdf');
  const exportTablesBtn = document.getElementById('lib-ctx-export-tables-pdf');
  const printStudioBtn = document.getElementById('lib-ctx-open-print-studio');
  const forceSyncBtn = document.getElementById('lib-ctx-force-sync');
  let isMultiFolder = false;
  let isMultiPdf = false;

  // Check if multiple folders or multiple PDFs are currently selected and the clicked item is among them
  if (isFolder && S.selectedIds && S.selectedIds.size > 1 && S.selectedIds.has(item.id)) {
    const selectedFolders = [...S.selectedIds]
      .map(id => S.folders.find(f => f.id === id))
      .filter(Boolean);
    if (selectedFolders.length > 1) {
      target = selectedFolders; // Retains exact insertion/selection order
      isMultiFolder = true;
      setCtxItemLabel(exportBtn, 'i-download', `Export ${selectedFolders.length} Folders to PDF`);
      setCtxItemLabel(exportTablesBtn, 'i-table', `Export ${selectedFolders.length} Folders (Tables Only)`);
      setCtxItemLabel(printStudioBtn, 'i-printer', `Open ${selectedFolders.length} Folders in Print Studio…`);
      setCtxItemLabel(forceSyncBtn, 'i-cloud', `Force Sync ${selectedFolders.length} Folders & PDFs`);
    } else {
      setCtxItemLabel(exportBtn, 'i-download', 'Export Notes to PDF');
      setCtxItemLabel(exportTablesBtn, 'i-table', 'Export Summary Tables Only');
      setCtxItemLabel(printStudioBtn, 'i-printer', 'Open in Print Studio…');
      setCtxItemLabel(forceSyncBtn, 'i-cloud', 'Force Sync Folder & PDFs');
    }
  } else if (!isFolder && S.selectedIds && S.selectedIds.size > 1 && S.selectedIds.has(item.id)) {
    const flatPdfs = getFlatLibraryItems()
      .filter(entry => entry.type === 'pdf' && S.selectedIds.has(entry.id))
      .map(entry => entry.obj);
    const flatPdfIds = new Set(flatPdfs.map(p => p.id));
    const extraPdfs = [...S.selectedIds]
      .filter(id => !flatPdfIds.has(id))
      .map(id => S.pdfs.find(p => p.id === id))
      .filter(Boolean);
    const selectedPdfs = [...flatPdfs, ...extraPdfs];

    if (selectedPdfs.length > 1) {
      target = selectedPdfs; // Retains exact library order
      isMultiPdf = true;
      setCtxItemLabel(exportBtn, 'i-download', `Export ${selectedPdfs.length} PDFs to PDF`);
      setCtxItemLabel(exportTablesBtn, 'i-table', `Export ${selectedPdfs.length} PDFs (Tables Only)`);
      setCtxItemLabel(printStudioBtn, 'i-printer', `Open ${selectedPdfs.length} PDFs in Print Studio…`);
    } else {
      setCtxItemLabel(exportBtn, 'i-download', 'Export Notes to PDF');
      setCtxItemLabel(exportTablesBtn, 'i-table', 'Export Summary Tables Only');
      setCtxItemLabel(printStudioBtn, 'i-printer', 'Open in Print Studio…');
      setCtxItemLabel(forceSyncBtn, 'i-cloud', 'Force Sync PDF to Cloud');
    }
  } else {
    setCtxItemLabel(exportBtn, 'i-download', 'Export Notes to PDF');
    setCtxItemLabel(exportTablesBtn, 'i-table', 'Export Summary Tables Only');
    setCtxItemLabel(printStudioBtn, 'i-printer', 'Open in Print Studio…');
    setCtxItemLabel(forceSyncBtn, 'i-cloud', isFolder ? 'Force Sync Folder & PDFs' : 'Force Sync PDF to Cloud');
  }

  _ctxTarget = target;
  ensureLibCtxMenuItems();
  const menu = document.getElementById('lib-ctx-menu');
  if (!menu) return;

  const hideSinglePdfItems = isFolder || isMultiFolder || isMultiPdf;

  // Toggle visibility of context items
  document.getElementById('lib-ctx-open').style.display = hideSinglePdfItems ? 'none' : 'flex';
  document.getElementById('lib-ctx-reference').style.display = hideSinglePdfItems ? 'none' : 'flex';
  const setPageBtn = document.getElementById('lib-ctx-set-page');
  if (setPageBtn) setPageBtn.style.display = hideSinglePdfItems ? 'none' : 'flex';
  const pinCodalBtn = document.getElementById('lib-ctx-pin-codal');
  if (pinCodalBtn) {
    pinCodalBtn.style.display = hideSinglePdfItems ? 'none' : 'flex';
    if (!hideSinglePdfItems && item) {
      setCtxItemLabel(
        pinCodalBtn,
        'i-pin',
        isCoreCodalPdf(item) ? 'Unpin from Core Codals' : 'Pin to Core Codals'
      );
    }
  }
  document.getElementById('lib-ctx-link').style.display = hideSinglePdfItems ? 'none' : 'flex';
  const moveFolderBtn = document.getElementById('ctx-move-folder');
  if (moveFolderBtn) moveFolderBtn.style.display = (isMultiFolder || isMultiPdf) ? 'none' : 'flex';
  const setSylBtn = document.getElementById('ctx-set-syllabus');
  if (setSylBtn) setSylBtn.style.display = (!isFolder && !isMultiFolder && !isMultiPdf) ? 'flex' : 'none';
  const ocrStudioBtn = document.getElementById('ctx-ocr-studio');
  if (ocrStudioBtn) ocrStudioBtn.style.display = (!isFolder && !isMultiFolder && !isMultiPdf) ? 'flex' : 'none';
  const pplxPdfBtn = document.getElementById('ctx-perplexity-digest');
  if (pplxPdfBtn) pplxPdfBtn.style.display = (!isFolder && !isMultiFolder && !isMultiPdf) ? 'flex' : 'none';
  const gemPdfBtn = document.getElementById('ctx-gemini-digest');
  if (gemPdfBtn) {
    gemPdfBtn.style.display = (!isFolder && !isMultiFolder) ? 'flex' : 'none';
    setCtxItemLabel(
      gemPdfBtn,
      'i-spark',
      (isMultiPdf && Array.isArray(target))
        ? `Gemini Digest (${target.length} Selected PDFs)`
        : 'Gemini Digest (Auto Case Digest)'
    );
  }
  const pplxFoldBtn = document.getElementById('ctx-folder-perplexity-digest');
  if (pplxFoldBtn) {
    pplxFoldBtn.style.display = (isFolder || isMultiFolder) ? 'flex' : 'none';
    setCtxItemLabel(
      pplxFoldBtn,
      'i-spark',
      (isMultiFolder && Array.isArray(target))
        ? `Perplexity Digest All PDFs (${target.length} Folders)`
        : 'Perplexity Digest All PDFs in Folder'
    );
  }
  const gemFoldBtn = document.getElementById('ctx-folder-gemini-digest');
  if (gemFoldBtn) {
    gemFoldBtn.style.display = (isFolder || isMultiFolder) ? 'flex' : 'none';
    setCtxItemLabel(
      gemFoldBtn,
      'i-spark',
      (isMultiFolder && Array.isArray(target))
        ? `Gemini Digest All PDFs (${target.length} Folders)`
        : 'Gemini Digest All PDFs in Folder'
    );
  }
  document.getElementById('lib-ctx-offline').style.display = hideSinglePdfItems ? 'none' : 'flex';
  const pdfOfflineRemBtn = document.getElementById('ctx-pdf-offline-remove');
  if (pdfOfflineRemBtn) pdfOfflineRemBtn.style.display = hideSinglePdfItems ? 'none' : 'flex';
  const foldOfflineSaveBtn = document.getElementById('ctx-folder-offline-save');
  const foldOfflineRemBtn = document.getElementById('ctx-folder-offline-remove');
  if (foldOfflineSaveBtn) {
    foldOfflineSaveBtn.style.display = (isFolder || isMultiFolder) ? 'flex' : 'none';
    if (isMultiFolder && Array.isArray(target)) {
      setCtxItemLabel(foldOfflineSaveBtn, 'i-download', `Make ${target.length} Folders Available Offline`);
    } else if (isFolder && item && isFolderOfflineReady(item.id)) {
      setCtxItemLabel(foldOfflineSaveBtn, 'i-sync', 'Refresh Folder Offline Copy');
    } else {
      setCtxItemLabel(foldOfflineSaveBtn, 'i-download', 'Make Folder Available Offline');
    }
  }
  if (foldOfflineRemBtn) {
    foldOfflineRemBtn.style.display = (isFolder || isMultiFolder) ? 'flex' : 'none';
    setCtxItemLabel(
      foldOfflineRemBtn,
      'i-trash',
      (isMultiFolder && Array.isArray(target))
        ? `Remove Offline Copy (${target.length} Folders)`
        : 'Remove Folder Offline Copy'
    );
  }
  document.getElementById('lib-ctx-download').style.display = hideSinglePdfItems ? 'none' : 'flex';
  document.getElementById('lib-ctx-gdrive').style.display = hideSinglePdfItems ? 'none' : 'flex';
  const sylBtn = document.getElementById('lib-ctx-syllabus');
  if (sylBtn) sylBtn.style.display = (isFolder && !isMultiFolder) ? 'flex' : 'none';
  const scaffoldFoldBtn = document.getElementById('lib-ctx-scaffold-syllabus');
  if (scaffoldFoldBtn) scaffoldFoldBtn.style.display = (isFolder && !isMultiFolder) ? 'flex' : 'none';
  const refPdfBtn = document.getElementById('lib-ctx-ref-pdf');
  if (refPdfBtn) refPdfBtn.style.display = (isFolder && !isMultiFolder) ? 'flex' : 'none';
  const autoAnnBtn = document.getElementById('lib-ctx-auto-annotate');
  if (autoAnnBtn) {
    const showAutoAnn = Boolean(isFolder && !isMultiFolder && item);
    autoAnnBtn.style.display = showAutoAnn ? 'flex' : 'none';
    if (showAutoAnn) {
      const ref = resolveDefaultRefPdfForFolder(item.id);
      const label = ref?.pdf?.name
        ? `Auto-Annotate Folder Notes → ${ref.pdf.name}`
        : 'Auto-Annotate Folder Notes…';
      setCtxItemLabel(autoAnnBtn, 'i-highlight', label);
    }
  }
  const autoAnnTreeBtn = document.getElementById('lib-ctx-auto-annotate-tree');
  if (autoAnnTreeBtn) {
    const hasChildFolders = Boolean(
      isFolder && !isMultiFolder && item &&
      (S.folders || []).some(f => f && f.parent_folder_id === item.id)
    );
    autoAnnTreeBtn.style.display = hasChildFolders ? 'flex' : 'none';
  }
  if (exportBtn) exportBtn.style.display = 'flex';
  if (exportTablesBtn) exportTablesBtn.style.display = 'flex';
  if (printStudioBtn) printStudioBtn.style.display = 'flex';
  if (forceSyncBtn) forceSyncBtn.style.display = isMultiPdf ? 'none' : 'flex';
  document.getElementById('subj-ctx-menu')?.classList.remove('open');
  const subjMenu = document.getElementById('subj-ctx-menu');
  if (subjMenu) subjMenu.hidden = true;
  _ctxSubj = null;
  _ctxSubjEl = null;

  positionCtxMenu(menu, x, y);
}

function positionCtxMenu(menu, x, y) {
  if (!menu) return;
  // Position off-screen first so we can measure actual rendered dimensions
  menu.hidden = false;
  menu.style.left = '-9999px';
  menu.style.top  = '-9999px';
  menu.classList.add('open');

  // Measure actual size after it's visible
  const mw = menu.offsetWidth  || 200;
  const mh = menu.offsetHeight || 200;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const GAP = 4;

  // Flip left if it would overflow the right edge
  const left = (x + mw + GAP > vw) ? Math.max(0, x - mw) : x;
  // Flip up if it would overflow the bottom edge
  const top  = (y + mh + GAP > vh) ? Math.max(0, y - mh) : y;

  menu.style.left = left + 'px';
  menu.style.top  = top  + 'px';
}

function showSubjCtxMenu(subj, subjEl, x, y) {
  const menu = document.getElementById('subj-ctx-menu');
  if (!menu || !subj) return;
  hideLibCtxMenu();
  _ctxSubj = subj;
  _ctxSubjEl = subjEl;
  positionCtxMenu(menu, x, y);
}

function hideLibCtxMenu() {
  document.getElementById('lib-ctx-menu')?.classList.remove('open');
  const subjMenu = document.getElementById('subj-ctx-menu');
  if (subjMenu) {
    subjMenu.classList.remove('open');
    subjMenu.hidden = true;
  }
  _ctxTarget = null;
  _ctxSubj = null;
  _ctxSubjEl = null;
}

// ── Export options modal: lets user pick content mode & portrait / landscape before exporting ──
function showExportOptsModal(targetsOrTarget, defaultMode = 'all', isFolder = true) {
  const targets = (Array.isArray(targetsOrTarget) ? targetsOrTarget : [targetsOrTarget]).filter(Boolean);
  if (!targets.length) return;

  const modal = document.getElementById('export-opts-modal');
  if (!modal) {
    // Fallback: export directly without modal
    const opts = { tablesOnly: defaultMode === 'tables-only' };
    if (isFolder) exportFolderToPDF(targets, opts);
    else exportPdfsToPDF(targets, opts);
    return;
  }

  const titleEl = document.getElementById('export-opts-title');
  const descEl  = document.getElementById('export-opts-desc');

  function formatOrderDesc(list, fallbackLabel) {
    const shown = list.slice(0, 5).map((item, i) => {
      const label = (item.name || fallbackLabel).replace(/\.pdf$/i, '').trim() || fallbackLabel;
      return `${i + 1}. ${label}`;
    });
    if (list.length > 5) shown.push(`… (+${list.length - 5} more)`);
    return `Export order: ${shown.join(' → ')}`;
  }

  function updateModalHeader(mode) {
    const isTables = mode === 'tables-only';
    if (titleEl) {
      let titleText = '';
      if (isFolder) {
        if (targets.length > 1) {
          titleText = isTables
            ? `Export ${targets.length} Folders (Tables Only)`
            : `Export ${targets.length} Folders to PDF`;
        } else {
          titleText = isTables
            ? 'Export Summary Tables Only'
            : 'Export Notes to PDF';
        }
      } else {
        if (targets.length > 1) {
          titleText = isTables
            ? `Export ${targets.length} PDFs (Tables Only)`
            : `Export ${targets.length} PDFs to PDF`;
        } else {
          titleText = isTables
            ? 'Export Summary Tables Only'
            : 'Export Notes to PDF';
        }
      }
      titleEl.innerHTML = `<span style="display:inline-flex;align-items:center;gap:6px;">${svgIcon(isTables ? 'i-table' : 'i-note')}<span>${escLibHtml(titleText)}</span></span>`;
    }
    if (descEl) {
      if (isFolder) {
        const folderLabel = targets[0].name || 'Folder';
        descEl.textContent = targets.length > 1
          ? formatOrderDesc(targets, 'Folder')
          : (isTables
              ? `Exports only the 1st summary table of each case in "${folderLabel}" (skips facts & notes).`
              : `Folder: "${folderLabel}" — Choose what to include and page orientation before exporting.`);
      } else {
        const pdfLabel = (targets[0].name || 'PDF').replace(/\.pdf$/i, '').trim() || 'PDF';
        descEl.textContent = targets.length > 1
          ? formatOrderDesc(targets, 'PDF')
          : (isTables
              ? `Exports the 1st summary table for "${pdfLabel}".`
              : `PDF: "${pdfLabel}" — Exports Case Digest and Notes.`);
      }
    }
  }

  // Content Mode Radios
  const modeAllRadio    = document.getElementById('export-opt-mode-all');
  const modeTablesRadio = document.getElementById('export-opt-mode-tables');
  const modeAllLbl      = document.getElementById('export-opt-mode-all-lbl');
  const modeTablesLbl   = document.getElementById('export-opt-mode-tables-lbl');

  function selectContentMode(val) {
    const isTables = val === 'tables-only';
    if (modeAllRadio)    modeAllRadio.checked    = !isTables;
    if (modeTablesRadio) modeTablesRadio.checked = isTables;
    if (modeAllLbl) {
      modeAllLbl.style.border     = !isTables ? '2px solid #2e6bd6' : '2px solid #2e3f5c';
      modeAllLbl.style.background = !isTables ? 'rgba(46,107,214,0.12)' : 'transparent';
    }
    if (modeTablesLbl) {
      modeTablesLbl.style.border     = isTables ? '2px solid #c9a84c' : '2px solid #2e3f5c';
      modeTablesLbl.style.background = isTables ? 'rgba(201,168,76,0.15)' : 'transparent';
    }
    updateModalHeader(val);
  }

  selectContentMode(defaultMode);
  if (modeAllLbl)    modeAllLbl.onclick    = () => selectContentMode('all');
  if (modeTablesLbl) modeTablesLbl.onclick = () => selectContentMode('tables-only');

  // Reset to portrait selection each time
  const portraitRadio   = document.getElementById('export-opt-portrait');
  const landscapeRadio  = document.getElementById('export-opt-landscape');
  const portraitLbl     = document.getElementById('export-opt-portrait-lbl');
  const landscapeLbl    = document.getElementById('export-opt-landscape-lbl');

  if (portraitRadio)  portraitRadio.checked = true;
  if (landscapeRadio) landscapeRadio.checked = false;
  if (portraitLbl)  { portraitLbl.style.border = '2px solid #2e6bd6'; portraitLbl.style.background = 'rgba(46,107,214,0.12)'; }
  if (landscapeLbl) { landscapeLbl.style.border = '2px solid #2e3f5c'; landscapeLbl.style.background = 'transparent'; }

  // Wire up click-to-select visuals
  function selectOrientation(val) {
    if (portraitRadio)  portraitRadio.checked  = val === 'portrait';
    if (landscapeRadio) landscapeRadio.checked = val === 'landscape';
    if (portraitLbl)  { portraitLbl.style.border  = val === 'portrait'  ? '2px solid #2e6bd6' : '2px solid #2e3f5c'; portraitLbl.style.background  = val === 'portrait'  ? 'rgba(46,107,214,0.12)' : 'transparent'; }
    if (landscapeLbl) { landscapeLbl.style.border = val === 'landscape' ? '2px solid #2e6bd6' : '2px solid #2e3f5c'; landscapeLbl.style.background = val === 'landscape' ? 'rgba(46,107,214,0.12)' : 'transparent'; }
  }

  if (portraitLbl)  portraitLbl.onclick  = () => selectOrientation('portrait');
  if (landscapeLbl) landscapeLbl.onclick = () => selectOrientation('landscape');

  // Show modal
  modal.style.display = 'flex';

  // Cancel
  const cancelBtn = document.getElementById('export-opts-cancel');
  const goBtn     = document.getElementById('export-opts-go');
  const studioBtn = document.getElementById('export-opts-studio-btn');

  const cleanup = () => { modal.style.display = 'none'; };

  if (cancelBtn) cancelBtn.onclick = cleanup;

  if (goBtn) {
    goBtn.onclick = async () => {
      const orientation = landscapeRadio?.checked ? 'landscape' : 'portrait';
      const tablesOnly  = Boolean(modeTablesRadio?.checked);
      cleanup();
      if (isFolder) {
        await exportFolderToPDF(targets, { orientation, tablesOnly });
      } else {
        await exportPdfsToPDF(targets, { orientation, tablesOnly });
      }
    };
  }

  if (studioBtn) {
    studioBtn.onclick = async () => {
      const orientation = landscapeRadio?.checked ? 'landscape' : 'portrait';
      const defaultMode = modeTablesRadio?.checked ? 'tables-only' : 'all';
      cleanup();
      const { openPrintStudio } = await import('./print-studio.js');
      if (isFolder) {
        await openPrintStudio({
          targetType: 'folder',
          folderIds: targets.map(t => t.id),
          defaultMode,
          orientation,
          title: targets.length > 1
            ? `${targets.length} Folders — Print Studio`
            : `${targets[0]?.name || 'Folder'} — Print Studio`,
        });
      } else {
        await openPrintStudio({
          targetType: 'pdf',
          pdfIds: targets.map(t => t.id),
          defaultMode,
          orientation,
          title: targets.length > 1
            ? `${targets.length} Cases — Print Studio`
            : `${(targets[0]?.name || 'Case').replace(/\.pdf$/i, '')} — Print Studio`,
        });
      }
    };
  }

  // Also close on backdrop click
  modal.onclick = (e) => { if (e.target === modal) cleanup(); };
}

export function initContextMenu() {
  const menu = document.getElementById('lib-ctx-menu');
  if (!menu) return;
  ensureLibCtxMenuItems();

  // "Open" — normal open in primary pane
  document.getElementById('lib-ctx-open').addEventListener('click', () => {
    if (!_ctxTarget || _ctxIsFolder) return;
    hideLibCtxMenu();
    openPDFFromLibrary(_ctxTarget);
    closeSidebar();
  });

  // "Open as Reference" — open in pane B
  document.getElementById('lib-ctx-reference').addEventListener('click', async () => {
    if (!_ctxTarget || _ctxIsFolder) return;
    const pdf = _ctxTarget;
    hideLibCtxMenu();

    if (!S.curPDF) {
      // No primary PDF open yet — open it normally first
      openPDFFromLibrary(pdf);
      closeSidebar();
      return;
    }
    if (pdf.id === (S.curPDF?.id)) {
      toast('This PDF is already open as the primary.');
      return;
    }
    const { openPDFInPaneB } = await import('./dualview.js');
    openPDFInPaneB(pdf);
    closeSidebar();
  });

  // "Set Default Opening Page"
  document.getElementById('lib-ctx-set-page')?.addEventListener('click', () => {
    if (!_ctxTarget || _ctxIsFolder) return;
    const pdf = _ctxTarget;
    hideLibCtxMenu();
    openDefaultPageModal(pdf);
  });

  // "Create Shortcut"
  document.getElementById('lib-ctx-link')?.addEventListener('click', () => {
    if (!_ctxTarget || _ctxIsFolder) return;
    const pdf = _ctxTarget;
    hideLibCtxMenu();
    openLinkPdfModal(pdf);
  });

  // "Move to Folder…"
  document.getElementById('ctx-move-folder')?.addEventListener('click', () => {
    if (!_ctxTarget) return;
    const target = Array.isArray(_ctxTarget) ? _ctxTarget[0] : _ctxTarget;
    const isFolder = _ctxIsFolder;
    hideLibCtxMenu();
    openMoveToFolderModal(target, isFolder);
  });

  // "Set as Subject Syllabus"
  const ctxSetSylEl = document.getElementById('ctx-set-syllabus');
  if (ctxSetSylEl) ctxSetSylEl.dataset.libCtxHandled = '1';
  ctxSetSylEl?.addEventListener('click', async () => {
    if (!_ctxTarget || _ctxIsFolder) return;
    const pdf = Array.isArray(_ctxTarget) ? _ctxTarget[0] : _ctxTarget;
    hideLibCtxMenu();
    if (typeof window.__setSubjectSyllabusPdf === 'function') {
      window.__setSubjectSyllabusPdf(pdf);
    } else {
      const folder = S.folders.find(f => f.id === pdf.folder_id);
      let subjectId = folder ? folder.subject_id : null;
      let cur = folder;
      let depth = 0;
      while (cur && !subjectId && cur.parent_folder_id && depth < 20) {
        cur = S.folders.find(f => f.id === cur.parent_folder_id);
        if (cur?.subject_id) subjectId = cur.subject_id;
        depth++;
      }
      if (subjectId) {
        safeStorageSet(`subject_syllabus_pdf_${subjectId}`, pdf.id);
        const subj = S.subjects.find(s => s.id === subjectId);
        toast(`"${pdf.name}" set as syllabus for ${subj ? subj.name : 'subject'}`);
      } else {
        toast(`Set "${pdf.name}" as subject syllabus`);
      }
    }
  });

  // "OCR & Compress PDF (Studio)…"
  document.getElementById('ctx-ocr-studio')?.addEventListener('click', async () => {
    if (!_ctxTarget || _ctxIsFolder) return;
    const pdf = Array.isArray(_ctxTarget) ? _ctxTarget[0] : _ctxTarget;
    hideLibCtxMenu();
    const { launchLinkedOcrStudioForPdf } = await import('./ocr-studio.js');
    await launchLinkedOcrStudioForPdf(pdf, 'balanced', false);
  });

  // "Open in Google Drive" — opens file directly in Google Drive in new tab
  document.getElementById('lib-ctx-gdrive')?.addEventListener('click', async () => {
    if (!_ctxTarget || _ctxIsFolder) return;
    const pdf = Array.isArray(_ctxTarget) ? _ctxTarget[0] : _ctxTarget;
    hideLibCtxMenu();

    const driveId = pdf?.drive_file_id
      || pdf?.driveFileId
      || pdf?.driveId
      || S.pdfs.find(p => p.id === pdf?.linked_pdf_id)?.drive_file_id
      || S.pdfs.find(p => p.id === pdf?.id)?.drive_file_id;
    if (!driveId) {
      toast('No Google Drive file linked to this PDF.');
      return;
    }

    const driveUrl = `https://drive.google.com/file/d/${encodeURIComponent(driveId)}/view`;
    if (typeof window.desktopOpenUrl === 'function') {
      const ok = await window.desktopOpenUrl(driveUrl);
      if (ok) {
        toast('☁ Opening in Google Drive…');
        return;
      }
    } else if (typeof window.__TAURI_INTERNALS__?.invoke === 'function') {
      try {
        const ok = await window.__TAURI_INTERNALS__.invoke('desktop_open_url', { url: driveUrl });
        if (ok) {
          toast('☁ Opening in Google Drive…');
          return;
        }
      } catch {}
    }
    const win = window.open(driveUrl, '_blank', 'noopener,noreferrer');
    if (!win) {
      const a = document.createElement('a');
      a.href = driveUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  });

  // "Save for Offline" — pre-cache PDF to IndexedDB
  document.getElementById('lib-ctx-offline')?.addEventListener('click', async () => {
    if (!_ctxTarget || _ctxIsFolder) return;
    const pdf = _ctxTarget;
    hideLibCtxMenu();
    const { preCachePDF } = await import('./pdfcache.js');
    await preCachePDF(pdf);
  });

  // "Download to PC" — save PDF file to local PC folder or browser Downloads
  document.getElementById('lib-ctx-download')?.addEventListener('click', async () => {
    if (!_ctxTarget || _ctxIsFolder) return;
    const pdf = _ctxTarget;
    hideLibCtxMenu();

    const { S } = await import('./state.js');
    const { toast } = await import('./ui.js');
    const { downloadPDFToPC } = await import('./pdfcache.js');

    const driveId = pdf.drive_file_id || S.pdfs.find(p => p.id === pdf.linked_pdf_id)?.drive_file_id;
    if (!driveId) {
      toast('❌ No Google Drive file linked to this PDF.');
      return;
    }

    if (!S.driveToken) {
      // Fallback: open Drive download URL directly
      const dlUrl = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(driveId)}`;
      window.open(dlUrl, '_blank', 'noopener,noreferrer');
      toast('Opening Google Drive download link…');
      return;
    }

    toast(`⬇ Downloading "${pdf.name}"…`);
    try {
      // Fetch PDF bytes via Drive API (reuses cached blob if already in IndexedDB)
      const { driveFetchPDF } = await import('./drive.js');
      const blob = await driveFetchPDF(driveId, (pct, loadedMB, totalMB) => {
        if (pct !== null) toast(`⬇ Downloading: ${pct}% (${loadedMB}/${totalMB} MB)`);
        else toast(`⬇ Downloading: ${loadedMB} MB…`);
      }, pdf.name);

      const result = await downloadPDFToPC(blob, pdf.name);
      if (result.folder) {
        toast(`✅ Saved "${pdf.name}" to folder: ${result.folder}`);
      } else {
        toast(`✅ "${pdf.name}" downloading to your Downloads folder.`);
      }
    } catch (err) {
      console.error('[Download to PC] Failed:', err);
      toast(`❌ Download failed: ${err.message || 'Unknown error'}`);
    }
  });

  // "Import / Order from Syllabus"
  document.getElementById('lib-ctx-syllabus')?.addEventListener('click', async () => {
    if (!_ctxTarget || !_ctxIsFolder || Array.isArray(_ctxTarget)) return;
    const folder = _ctxTarget;
    hideLibCtxMenu();
    const { openSyllabusModal } = await import('./syllabus.js');
    openSyllabusModal(folder.id);
  });

  // "Pin / Unpin Core Codal"
  const pinCodalClickEl = document.getElementById('lib-ctx-pin-codal');
  if (pinCodalClickEl && !pinCodalClickEl.dataset.laBound) {
    pinCodalClickEl.dataset.laBound = '1';
    pinCodalClickEl.addEventListener('click', async () => {
      if (!_ctxTarget || _ctxIsFolder || Array.isArray(_ctxTarget)) return;
      const pdf = _ctxTarget;
      const trueId = pdf.linked_pdf_id || pdf.id;
      const nextPinned = !isCoreCodalPdf(pdf);
      hideLibCtxMenu();
      try {
        await setCoreCodalPinned(trueId, nextPinned);
        renderLibrary();
        toast(nextPinned ? `Pinned "${pdf.name}" to Core Codals` : `Removed "${pdf.name}" from Core Codals`);
      } catch (err) {
        toast(`Could not update Core Codals: ${err?.message || 'Unknown error'}`);
      }
    });
  }

  // "Scaffold Subfolders from Syllabus…"
  const foldScaffoldClickEl = document.getElementById('lib-ctx-scaffold-syllabus');
  if (foldScaffoldClickEl && !foldScaffoldClickEl.dataset.laBound) {
    foldScaffoldClickEl.dataset.laBound = '1';
    foldScaffoldClickEl.addEventListener('click', async () => {
      if (!_ctxTarget || !_ctxIsFolder || Array.isArray(_ctxTarget)) return;
      const folder = _ctxTarget;
      hideLibCtxMenu();
      const { openSyllabusScaffoldModal } = await import('./syllabus-scaffold.js');
      openSyllabusScaffoldModal({ subjectId: folder.subject_id, parentFolderId: folder.id });
    });
  }

  // "Export Notes to PDF"
  document.getElementById('lib-ctx-export-pdf')?.addEventListener('click', () => {
    if (!_ctxTarget) return;
    const target = _ctxTarget;
    const isFolder = _ctxIsFolder;
    hideLibCtxMenu();
    showExportOptsModal(target, 'all', isFolder);
  });

  // "Export Summary Tables Only"
  document.getElementById('lib-ctx-export-tables-pdf')?.addEventListener('click', () => {
    if (!_ctxTarget) return;
    const target = _ctxTarget;
    const isFolder = _ctxIsFolder;
    hideLibCtxMenu();
    showExportOptsModal(target, 'tables-only', isFolder);
  });

  // "Open in Print Studio…"
  document.getElementById('lib-ctx-open-print-studio')?.addEventListener('click', async () => {
    if (!_ctxTarget) return;
    const target = _ctxTarget;
    const isFolder = _ctxIsFolder;
    hideLibCtxMenu();
    const list = (Array.isArray(target) ? target : [target]).filter(Boolean);
    if (!list.length) return;
    const { openPrintStudio } = await import('./print-studio.js');
    if (isFolder) {
      await openPrintStudio({
        targetType: 'folder',
        folderIds: list.map(f => f.id),
        title: list.length > 1
          ? `${list.length} Folders — Print Studio`
          : `${list[0]?.name || 'Folder'} — Print Studio`,
      });
    } else {
      await openPrintStudio({
        targetType: 'pdf',
        pdfIds: list.map(p => p.id),
        title: list.length > 1
          ? `${list.length} Cases — Print Studio`
          : `${(list[0]?.name || 'Case').replace(/\.pdf$/i, '')} — Print Studio`,
      });
    }
  });

  // "Force Sync to Cloud" (Folder + all child PDFs/Notes/Digests, or Single PDF)
  document.getElementById('lib-ctx-force-sync')?.addEventListener('click', async () => {
    if (!_ctxTarget) return;
    const target = _ctxTarget;
    const isFolder = _ctxIsFolder;
    hideLibCtxMenu();
    const { forceSyncFolders, forceSyncPdf } = await import('./notepad.js');
    if (isFolder) {
      await forceSyncFolders(target);
    } else if (!Array.isArray(target)) {
      await forceSyncPdf(target);
    }
  });

  // Subject right-click context menu actions
  document.getElementById('subj-ctx-archive')?.addEventListener('click', async () => {
    const subj = _ctxSubj;
    hideLibCtxMenu();
    if (!subj) return;
    await archiveSubject(subj);
  });

  document.getElementById('subj-ctx-group-notes')?.addEventListener('click', () => {
    const subj = _ctxSubj;
    hideLibCtxMenu();
    if (!subj) return;
    import('./group-notes.js').then(m => m.openGroupNotesForSubject?.(subj.id)).catch(() => {});
  });

  document.getElementById('subj-ctx-ref-pdf')?.addEventListener('click', () => {
    const subj = _ctxSubj;
    hideLibCtxMenu();
    if (!subj) return;
    import('./codal-ref.js').then(m => m.openRefPdfPickerModal?.({ mode: 'subject', subjectId: subj.id })).catch(() => {});
  });

  const subjScaffoldClickEl = document.getElementById('subj-ctx-scaffold-syllabus');
  if (subjScaffoldClickEl && !subjScaffoldClickEl.dataset.laBound) {
    subjScaffoldClickEl.dataset.laBound = '1';
    subjScaffoldClickEl.addEventListener('click', async () => {
      const subj = _ctxSubj;
      hideLibCtxMenu();
      if (!subj) return;
      const { openSyllabusScaffoldModal } = await import('./syllabus-scaffold.js');
      openSyllabusScaffoldModal({ subjectId: subj.id });
    });
  }

  document.getElementById('subj-ctx-add-fold')?.addEventListener('click', () => {
    const subj = _ctxSubj;
    hideLibCtxMenu();
    if (!subj) return;
    openNewFolderModal(subj.id);
  });

  document.getElementById('subj-ctx-rename')?.addEventListener('click', () => {
    const subj = _ctxSubj;
    const subjEl = _ctxSubjEl;
    hideLibCtxMenu();
    if (!subj) return;
    renameSubjectRow(subj, subjEl);
  });

  document.getElementById('subj-ctx-del')?.addEventListener('click', () => {
    const subj = _ctxSubj;
    hideLibCtxMenu();
    if (!subj) return;
    deleteSubjectWithConfirm(subj);
  });

  // Dismiss on outside click
  document.addEventListener('mousedown', e => {
    if (!e.target.closest('#lib-ctx-menu') && !e.target.closest('#subj-ctx-menu')) hideLibCtxMenu();
  });

  // Dismiss on Escape
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') hideLibCtxMenu();
  });

  // Refresh subject Group Notes count badges when linked docs change
  window.addEventListener('la:group-notes-changed', () => renderLibrary());
}

// ── Selection Logic ──
function getFlatLibraryItems() {
  const items = [];
  getVisibleSubjects().forEach(subj => {
    // We don't select subjects, but we iterate their contents
    const rootFolds = S.folders.filter(f => f.subject_id === subj.id && !f.parent_folder_id)
      .sort((a,b) => (a.sort_order??0)-(b.sort_order??0));
    
    function traverseFolder(fold) {
      items.push({ type: 'folder', id: fold.id, obj: fold });
      const children = [
        ...S.folders.filter(f => f.parent_folder_id === fold.id).map(f => ({ type: 'folder', id: f.id, obj: f, sort: f.sort_order??0 })),
        ...S.pdfs.filter(p => p.folder_id === fold.id).map(p => ({ type: 'pdf', id: p.id, obj: p, sort: p.sort_order??0 }))
      ].sort((a, b) => a.sort - b.sort);
      
      children.forEach(c => {
        if (c.type === 'folder') traverseFolder(c.obj);
        else items.push(c);
      });
    }
    rootFolds.forEach(traverseFolder);
  });
  return items;
}

export function handleSelection(id, e) {
  if (e.button === 2 && S.selectedIds.has(id)) return;
  if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
    S.selectedIds.clear();
    S.selectedIds.add(id);
    S.lastSelectedId = id;
  } else if (e.ctrlKey || e.metaKey) {
    if (S.selectedIds.has(id)) S.selectedIds.delete(id);
    else S.selectedIds.add(id);
    S.lastSelectedId = id;
  } else if (e.shiftKey && S.lastSelectedId) {
    const items = getFlatLibraryItems();
    const idx1 = items.findIndex(i => i.id === S.lastSelectedId);
    const idx2 = items.findIndex(i => i.id === id);
    if (idx1 !== -1 && idx2 !== -1) {
      const start = Math.min(idx1, idx2);
      const end = Math.max(idx1, idx2);
      for (let i = start; i <= end; i++) {
        S.selectedIds.add(items[i].id);
      }
    }
    // DO NOT update lastSelectedId on shift-click
  }
  updateSelectionUI();
}

export function updateSelectionUI() {
  document.querySelectorAll('.li-fold, .li-pdf').forEach(el => {
    if (S.selectedIds.has(el.dataset.id)) {
      el.classList.add('li-selected');
    } else {
      el.classList.remove('li-selected');
    }
  });
}

// ── Drag & Drop Hint & Visual Helper ──
const _dragState = {
  active: false,
  isDraggingOnlyPdfs: false,
  invalidFolderTargetSet: new Set(),
  treeEl: null,
  winW: 0,
  winH: 0,
  cachedRectEl: null,
  cachedRect: null,
  cachedScrollTop: -1,
  activeEl: null,
  activeWrap: null,
  activeZone: '',
  sourceEls: [],
  ghostEl: null,
  ghostRaf: 0,
  startRaf: 0,
  hintRaf: 0,
  hintText: '',
  hintVisible: false,
  pendingHintX: 0,
  pendingHintY: 0,
  pendingHintText: ''
};

function getOrCreateDropHint() {
  let hint = document.getElementById('lib-drop-hint');
  if (!hint) {
    hint = document.createElement('div');
    hint.id = 'lib-drop-hint';
    document.body.appendChild(hint);
  }
  return hint;
}

function showDropHint(text, clientX, clientY) {
  _dragState.pendingHintText = text;
  _dragState.pendingHintX = clientX;
  _dragState.pendingHintY = clientY;
  if (_dragState.hintRaf) return;
  _dragState.hintRaf = requestAnimationFrame(() => {
    _dragState.hintRaf = 0;
    const hint = getOrCreateDropHint();
    if (_dragState.hintText !== _dragState.pendingHintText) {
      hint.textContent = _dragState.pendingHintText;
      _dragState.hintText = _dragState.pendingHintText;
    }
    if (!_dragState.hintVisible) {
      hint.style.display = 'block';
      _dragState.hintVisible = true;
    }
    const winW = _dragState.winW || window.innerWidth;
    const winH = _dragState.winH || window.innerHeight;
    const x = Math.max(10, Math.min(_dragState.pendingHintX + 14, winW - 220));
    const y = Math.max(10, Math.min(_dragState.pendingHintY + 14, winH - 40));
    hint.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  });
}

function hideDropHint() {
  if (_dragState.hintRaf) {
    cancelAnimationFrame(_dragState.hintRaf);
    _dragState.hintRaf = 0;
  }
  const hint = document.getElementById('lib-drop-hint');
  if (_dragState.hintVisible) {
    if (hint) hint.style.display = 'none';
    _dragState.hintVisible = false;
  } else if (hint && hint.style.display && hint.style.display !== 'none') {
    hint.style.display = 'none';
  }
}

function getCachedRowRect(el) {
  const scrollTop = _dragState.treeEl ? _dragState.treeEl.scrollTop : -1;
  if (
    _dragState.cachedRectEl === el &&
    _dragState.cachedRect &&
    _dragState.cachedScrollTop === scrollTop
  ) {
    return _dragState.cachedRect;
  }
  const rect = el.getBoundingClientRect();
  _dragState.cachedRectEl = el;
  _dragState.cachedRect = rect;
  _dragState.cachedScrollTop = scrollTop;
  return rect;
}

function clearActiveDropVisual() {
  const { activeEl, activeWrap, activeZone } = _dragState;
  if (activeEl && activeZone) {
    activeEl.classList.remove(activeZone);
  }
  if (activeWrap) {
    activeWrap.classList.remove('drag-over');
  }
  _dragState.activeEl = null;
  _dragState.activeWrap = null;
  _dragState.activeZone = '';
}

function setActiveDropVisual(el, zone, wrap = null) {
  if (
    _dragState.activeEl === el &&
    _dragState.activeZone === zone &&
    _dragState.activeWrap === wrap
  ) {
    return;
  }
  clearActiveDropVisual();
  if (el && zone) {
    el.classList.add(zone);
  }
  if (wrap && zone === 'drop-inside') {
    wrap.classList.add('drag-over');
  }
  _dragState.activeEl = el;
  _dragState.activeWrap = wrap;
  _dragState.activeZone = zone;
}

function beginLibraryDrag(e, label) {
  clearAllDragVisuals();

  const isPdfId = id => {
    const cleanId = id.startsWith('pdf:') ? id.slice(4) : id;
    return S.pdfs.some(p => p.id === cleanId) || cleanId.startsWith('pdf_');
  };

  const selectedIds = Array.from(S.selectedIds);
  _dragState.active = true;
  _dragState.isDraggingOnlyPdfs = selectedIds.length > 0 && selectedIds.every(isPdfId);

  const invalidSet = new Set();
  const draggedFolderIds = selectedIds
    .map(id => id.startsWith('pdf:') ? id.slice(4) : id)
    .filter(id => !isPdfId(id));

  if (draggedFolderIds.length > 0) {
    const childrenByParent = new Map();
    for (const f of S.folders) {
      if (f.parent_folder_id) {
        let list = childrenByParent.get(f.parent_folder_id);
        if (!list) {
          list = [];
          childrenByParent.set(f.parent_folder_id, list);
        }
        list.push(f.id);
      }
    }
    const queue = [];
    for (const fid of draggedFolderIds) {
      if (!invalidSet.has(fid)) {
        invalidSet.add(fid);
        queue.push(fid);
      }
    }
    while (queue.length > 0) {
      const curr = queue.pop();
      const kids = childrenByParent.get(curr);
      if (!kids) continue;
      for (const kidId of kids) {
        if (!invalidSet.has(kidId)) {
          invalidSet.add(kidId);
          queue.push(kidId);
        }
      }
    }
  }
  _dragState.invalidFolderTargetSet = invalidSet;

  const treeEl = document.getElementById('lib-tree');
  _dragState.treeEl = treeEl;
  _dragState.winW = window.innerWidth;
  _dragState.winH = window.innerHeight;

  const ghost = document.createElement('div');
  ghost.className = 'lib-drag-ghost';
  ghost.textContent = label || 'Moving item';
  document.body.appendChild(ghost);
  _dragState.ghostEl = ghost;
  e.dataTransfer?.setDragImage?.(ghost, 14, 14);
  _dragState.ghostRaf = requestAnimationFrame(() => {
    _dragState.ghostRaf = 0;
    if (_dragState.ghostEl === ghost) {
      ghost.remove();
      _dragState.ghostEl = null;
    }
  });

  const sourceEls = [];
  (treeEl || document).querySelectorAll('.li-selected').forEach(el => {
    el.classList.add('lib-dragging-source');
    sourceEls.push(el);
  });
  _dragState.sourceEls = sourceEls;

  _dragState.startRaf = requestAnimationFrame(() => {
    _dragState.startRaf = 0;
    if (_dragState.active) {
      document.body.classList.add('lib-dragging');
    }
  });
}

let _autoOpenTimer = null;
let _autoOpenFolderId = null;
function clearAutoOpenTimer() {
  if (_autoOpenTimer) {
    clearTimeout(_autoOpenTimer);
    _autoOpenTimer = null;
  }
  _autoOpenFolderId = null;
}

export function clearAllDragVisuals() {
  if (_dragState.startRaf) {
    cancelAnimationFrame(_dragState.startRaf);
    _dragState.startRaf = 0;
  }
  if (_dragState.ghostRaf) {
    cancelAnimationFrame(_dragState.ghostRaf);
    _dragState.ghostRaf = 0;
  }
  if (_dragState.ghostEl) {
    _dragState.ghostEl.remove();
    _dragState.ghostEl = null;
  }
  hideDropHint();
  clearAutoOpenTimer();
  clearActiveDropVisual();
  if (_dragState.sourceEls.length > 0) {
    for (const el of _dragState.sourceEls) {
      el.classList.remove('lib-dragging-source');
    }
    _dragState.sourceEls = [];
  }
  document.body.classList.remove('lib-dragging');
  document
    .querySelectorAll('#lib-tree .drag-over, #lib-tree .drop-above, #lib-tree .drop-inside, #lib-tree .drop-below, #lib-tree .lib-dragging-source')
    .forEach(el => {
      el.classList.remove('drag-over', 'drop-above', 'drop-inside', 'drop-below', 'lib-dragging-source');
    });

  _dragState.active = false;
  _dragState.isDraggingOnlyPdfs = false;
  _dragState.invalidFolderTargetSet.clear();
  _dragState.treeEl = null;
  _dragState.winW = 0;
  _dragState.winH = 0;
  _dragState.cachedRectEl = null;
  _dragState.cachedRect = null;
  _dragState.cachedScrollTop = -1;
  _dragState.hintText = '';
}

if (typeof window !== 'undefined') {
  window.addEventListener('dragend', clearAllDragVisuals);
}

// ── Unified Drag & Drop Logic ──
async function handleReorder(targetId, targetType, draggedIds, insertAfter = false) {
  const pdfIds = draggedIds
    .map(id => id.startsWith('pdf:') ? id.slice(4) : id)
    .filter(id => S.pdfs.some(p => p.id === id) || id.startsWith('pdf_'));
  const foldIds = draggedIds
    .map(id => id.startsWith('pdf:') ? id.slice(4) : id)
    .filter(id => !pdfIds.includes(id));
  
  let parentId = null;
  let subjectId = null;

  if (targetType === 'folder') {
    const f = S.folders.find(x => x.id === targetId);
    if (!f) return;
    parentId = f.parent_folder_id;
    subjectId = f.subject_id;
  } else {
    const p = S.pdfs.find(x => x.id === targetId);
    if (!p) return;
    parentId = p.folder_id;
    const f = S.folders.find(x => x.id === parentId);
    if (f) subjectId = f.subject_id;
  }

  let sibFolds = S.folders.filter(f => f.parent_folder_id === parentId && f.subject_id === subjectId);
  let sibPdfs = parentId ? S.pdfs.filter(p => p.folder_id === parentId) : [];

  sibFolds = sibFolds.filter(f => !foldIds.includes(f.id));
  sibPdfs = sibPdfs.filter(p => !pdfIds.includes(p.id));

  let siblings = [
    ...sibFolds.map(f => ({ id: f.id, type: 'folder', obj: f })),
    ...sibPdfs.map(p => ({ id: p.id, type: 'pdf', obj: p }))
  ].sort((a, b) => (a.obj.sort_order ?? 0) - (b.obj.sort_order ?? 0));

  let dropIdx = siblings.findIndex(s => s.id === targetId && s.type === targetType);
  if (dropIdx === -1) dropIdx = siblings.length;
  if (insertAfter) dropIdx++;

  const draggedObjects = [
    ...foldIds.map(id => {
      const f = S.folders.find(x => x.id === id);
      if (f) return { id: f.id, type: 'folder', obj: f };
      return null;
    }),
    ...pdfIds.map(id => {
      const p = S.pdfs.find(x => x.id === id);
      if (p) return { id: p.id, type: 'pdf', obj: p };
      return null;
    })
  ].filter(Boolean);

  if (draggedObjects.length === 0) return;

  snapshotMove();

  siblings.splice(dropIdx, 0, ...draggedObjects);

  siblings.forEach((s, i) => {
    const prevOrder = s.obj.sort_order;
    s.obj.sort_order = i;
    if (s.type === 'folder') {
      // Prevent circular cycles
      let isCircular = false;
      let curr = parentId;
      while (curr) {
        if (curr === s.id) { isCircular = true; break; }
        const par = S.folders.find(x => x.id === curr);
        curr = par ? par.parent_folder_id : null;
      }
      
      if (!isCircular && (s.obj.parent_folder_id !== parentId || s.obj.subject_id !== subjectId)) {
        dbMoveFolder(s.id, parentId, subjectId).catch(()=>{});
        s.obj.parent_folder_id = parentId;
        s.obj.subject_id = subjectId;
      }
      if (!isCircular && prevOrder !== i) {
        dbReorderFolder(s.id, i).catch(()=>{});
      }
    } else {
      if (parentId && s.obj.folder_id !== parentId) {
        dbMovePDF(s.id, parentId).catch(()=>{});
        s.obj.folder_id = parentId;
      }
      if (prevOrder !== i) {
        dbReorderPDF(s.id, i).catch(()=>{});
      }
    }
  });
  renderLibrary();
}

async function handleMoveInto(targetFolderId, draggedIds) {
  const pdfIds = draggedIds
    .map(id => id.startsWith('pdf:') ? id.slice(4) : id)
    .filter(id => S.pdfs.some(p => p.id === id) || id.startsWith('pdf_'));
  const foldIds = draggedIds
    .map(id => id.startsWith('pdf:') ? id.slice(4) : id)
    .filter(id => !pdfIds.includes(id));
  
  snapshotMove();
  
  let changed = false;
  for (const pdfId of pdfIds) {
    const pdf = S.pdfs.find(p => p.id === pdfId);
    if (pdf && pdf.folder_id !== targetFolderId) {
      dbMovePDF(pdfId, targetFolderId).catch(()=>{});
      pdf.folder_id = targetFolderId;
      changed = true;
    }
  }

  const targetFolder = S.folders.find(f => f.id === targetFolderId);
  if (targetFolder) {
    for (const foldId of foldIds) {
      const folder = S.folders.find(f => f.id === foldId);
      
      // Prevent circular cycles
      let isCircular = false;
      let curr = targetFolderId;
      while (curr) {
        if (curr === foldId) { isCircular = true; break; }
        const par = S.folders.find(x => x.id === curr);
        curr = par ? par.parent_folder_id : null;
      }

      if (!isCircular && folder && folder.parent_folder_id !== targetFolderId) {
        dbMoveFolder(foldId, targetFolderId, targetFolder.subject_id).catch(()=>{});
        folder.parent_folder_id = targetFolderId;
        folder.subject_id = targetFolder.subject_id;
        changed = true;
      }
    }
  }

  if (changed) {
    S.expandedFold[targetFolderId] = true;
    renderLibrary();
  }
}


let _pastSemestersOpen = false;
const _expandedPastTerms = new Set();
const _expandedPastSubjs = new Set();
const _expandedPastFolds = new Set();

function _collectFolderSubtreeIds(rootFolderId) {
  const ids = new Set([rootFolderId]);
  const stack = [rootFolderId];
  while (stack.length) {
    const cur = stack.pop();
    for (const f of (S.folders || [])) {
      if (f && f.parent_folder_id === cur && !ids.has(f.id)) {
        ids.add(f.id);
        stack.push(f.id);
      }
    }
  }
  return ids;
}

function _getDeletionSafetyNote(deletingPdfIds) {
  const delSet = new Set(deletingPdfIds);
  if (!delSet.size) return '';
  let hasSurvivingShortcuts = false;
  let deletesCoreCodal = false;
  for (const p of (S.pdfs || [])) {
    if (!p || !delSet.has(p.id)) continue;
    if (isCoreCodalPdf(p)) deletesCoreCodal = true;
    if (!p.linked_pdf_id) {
      if ((S.pdfs || []).some(other => other && other.linked_pdf_id === p.id && !delSet.has(other.id))) {
        hasSurvivingShortcuts = true;
      }
    }
  }
  let note = '';
  if (hasSurvivingShortcuts) {
    note += '\n\nShared codals linked in other subjects will be preserved automatically.';
  }
  if (deletesCoreCodal) {
    note += '\n\nNote: This includes a pinned Core Codal.';
  }
  return note;
}

function renderCoreCodalsShelf() {
  const shelf = document.getElementById('core-codals-shelf');
  if (!shelf) return;
  const codals = getCoreCodalPdfs();
  if (!codals.length) {
    shelf.hidden = true;
    shelf.innerHTML = '';
    return;
  }
  shelf.hidden = false;
  shelf.innerHTML = '';

  const header = document.createElement('div');
  header.className = 'core-codals-shelf__hd';
  header.innerHTML = `<span class="core-codals-shelf__title">${svgIcon('i-book')}<span>Core Codals &amp; Statutes</span></span><span class="core-codals-shelf__count">${codals.length}</span>`;
  shelf.appendChild(header);

  const list = document.createElement('div');
  list.className = 'core-codals-shelf__list';

  codals.forEach(pdf => {
    const row = document.createElement('div');
    row.className = 'core-codal-row' + (S.curPDF?.id === pdf.id ? ' active' : '');
    row.dataset.id = pdf.id;
    row.title = pdf.name || 'Core Codal';

    const iconWrap = document.createElement('span');
    iconWrap.className = 'core-codal-icon';
    iconWrap.innerHTML = svgIcon('i-book');

    const nameEl = document.createElement('span');
    nameEl.className = 'core-codal-name';
    nameEl.textContent = pdf.name || 'Untitled PDF';

    const unpinBtn = document.createElement('button');
    unpinBtn.type = 'button';
    unpinBtn.className = 'core-codal-unpin';
    unpinBtn.title = 'Unpin from Core Codals';
    unpinBtn.setAttribute('aria-label', `Unpin ${pdf.name || 'PDF'} from Core Codals`);
    unpinBtn.textContent = '×';
    unpinBtn.addEventListener('click', async e => {
      e.stopPropagation();
      unpinBtn.disabled = true;
      try {
        await setCoreCodalPinned(pdf.id, false);
        renderLibrary();
        toast(`Removed "${pdf.name}" from Core Codals`);
      } finally {
        if (unpinBtn.isConnected) unpinBtn.disabled = false;
      }
    });

    row.addEventListener('click', () => {
      openPDFFromLibrary(pdf);
      closeSidebar();
    });
    row.addEventListener('contextmenu', e => {
      e.preventDefault();
      e.stopPropagation();
      showLibCtxMenu(pdf, e.clientX, e.clientY);
    });

    row.appendChild(iconWrap);
    row.appendChild(nameEl);
    row.appendChild(unpinBtn);
    list.appendChild(row);
  });

  shelf.appendChild(list);
}

function _buildReadOnlyPastFolderEl(fold, depth = 0) {
  const wrap = document.createElement('div');
  wrap.className = 'past-fold';
  wrap.dataset.id = fold.id;
  const exp = _expandedPastFolds.has(fold.id);

  const hd = document.createElement('div');
  hd.className = 'past-fold-hd';
  hd.style.paddingLeft = `${18 + depth * 12}px`;
  hd.innerHTML = `
    <span class="li-chev tree__chevron ${exp ? 'open' : 'closed'}" aria-hidden="true">${svgIcon('i-chevron')}</span>
    <span class="li-fold-icon" style="display:inline-flex;align-items:center;">${svgIcon('i-folder')}</span>
    <span class="past-item-name" title="${escLibHtml(fold.name || 'Folder')}">${escLibHtml(fold.name || 'Untitled Folder')}</span>
  `;

  const ch = document.createElement('div');
  ch.className = 'past-fold-ch';
  ch.style.display = exp ? 'flex' : 'none';
  ch.style.flexDirection = 'column';

  hd.addEventListener('click', e => {
    if (e.target.closest('.li-chev')) {
      const next = !_expandedPastFolds.has(fold.id);
      if (next) _expandedPastFolds.add(fold.id);
      else _expandedPastFolds.delete(fold.id);
      const chev = hd.querySelector('.li-chev');
      chev?.classList.toggle('open', next);
      chev?.classList.toggle('closed', !next);
      ch.style.display = next ? 'flex' : 'none';
    } else {
      S.activeFolderId = fold.id;
      openFolderDoc(fold);
      closeSidebar();
    }
  });

  const childFolds = (S.folders || [])
    .filter(f => f && f.parent_folder_id === fold.id)
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
  const childPdfs = (S.pdfs || [])
    .filter(p => p && p.folder_id === fold.id)
    .sort((a, b) => ((a.sort_order ?? 0) - (b.sort_order ?? 0)) || String(a.name || '').localeCompare(String(b.name || '')));

  childFolds.forEach(cf => ch.appendChild(_buildReadOnlyPastFolderEl(cf, depth + 1)));
  childPdfs.forEach(pdf => {
    const pRow = document.createElement('div');
    pRow.className = 'past-pdf' + (S.curPDF?.id === pdf.id ? ' active' : '');
    pRow.dataset.id = pdf.id;
    pRow.style.paddingLeft = `${32 + depth * 12}px`;
    pRow.title = pdf.name || 'PDF';
    pRow.innerHTML = `
      <span class="past-pdf-icon" style="display:inline-flex;align-items:center;">${svgIcon('i-note')}</span>
      <span class="past-item-name">${pdf.linked_pdf_id ? `<span style="color:var(--gold);margin-right:3px;display:inline-flex;vertical-align:middle;" title="Shortcut">${svgIcon('i-link')}</span>` : ''}${escLibHtml(pdf.name || 'Untitled PDF')}</span>
    `;
    pRow.addEventListener('click', () => {
      openPDFFromLibrary(pdf);
      closeSidebar();
    });
    ch.appendChild(pRow);
  });

  wrap.appendChild(hd);
  wrap.appendChild(ch);
  return wrap;
}

function buildPastSemestersSection() {
  const archivedSubjects = getArchivedSubjects();
  if (!archivedSubjects.length) return null;

  const archivedById = new Map(archivedSubjects.map(s => [s.id, s]));
  const assignedIds = new Set();
  const groups = [];

  for (const term of getPastTerms()) {
    const termSubjects = (term.subjectIds || [])
      .map(id => archivedById.get(id))
      .filter(Boolean);
    if (!termSubjects.length) continue;
    termSubjects.forEach(s => assignedIds.add(s.id));
    groups.push({ id: `term:${term.id}`, termId: term.id, name: term.name || 'Past Semester', subjects: termSubjects, isLegacy: false });
  }

  const legacySubjects = archivedSubjects.filter(s => !assignedIds.has(s.id));
  if (legacySubjects.length) {
    groups.push({ id: 'legacy:archived', termId: null, name: 'Archived Subjects', subjects: legacySubjects, isLegacy: true });
  }
  if (!groups.length) return null;

  const section = document.createElement('div');
  section.className = 'past-semesters-section';

  const hd = document.createElement('div');
  hd.className = 'past-semesters-toggle';
  hd.innerHTML = `
    <span class="li-chev tree__chevron ${_pastSemestersOpen ? 'open' : 'closed'}" aria-hidden="true">${svgIcon('i-chevron')}</span>
    <span class="past-semesters-title">Past Semesters (${archivedSubjects.length})</span>
  `;

  const body = document.createElement('div');
  body.className = 'past-semesters-body';
  body.style.display = _pastSemestersOpen ? 'flex' : 'none';
  body.style.flexDirection = 'column';

  hd.addEventListener('click', () => {
    _pastSemestersOpen = !_pastSemestersOpen;
    const chev = hd.querySelector('.li-chev');
    chev?.classList.toggle('open', _pastSemestersOpen);
    chev?.classList.toggle('closed', !_pastSemestersOpen);
    body.style.display = _pastSemestersOpen ? 'flex' : 'none';
  });

  groups.forEach(group => {
    const termWrap = document.createElement('div');
    termWrap.className = 'past-term-group';

    const termExp = _expandedPastTerms.has(group.id);
    const termHd = document.createElement('div');
    termHd.className = 'past-term-hdr';

    const termChev = document.createElement('span');
    termChev.className = `li-chev tree__chevron ${termExp ? 'open' : 'closed'}`;
    termChev.setAttribute('aria-hidden', 'true');
    termChev.innerHTML = svgIcon('i-chevron');

    const termName = document.createElement('span');
    termName.className = 'past-term-name';
    termName.textContent = group.name;
    termName.title = `${group.name} (${group.subjects.length} subject${group.subjects.length === 1 ? '' : 's'})`;

    termHd.appendChild(termChev);
    termHd.appendChild(termName);

    if (!group.isLegacy && group.termId) {
      const restoreTermBtn = document.createElement('button');
      restoreTermBtn.type = 'button';
      restoreTermBtn.className = 'past-term-restore';
      restoreTermBtn.textContent = 'Restore Term';
      restoreTermBtn.addEventListener('click', async e => {
        e.stopPropagation();
        restoreTermBtn.disabled = true;
        try {
          await dbSetTermArchived(group.termId, false);
          refreshArchivedSubjectDependents();
          toast(`Restored semester "${group.name}"`);
        } finally {
          if (restoreTermBtn.isConnected) restoreTermBtn.disabled = false;
        }
      });
      termHd.appendChild(restoreTermBtn);
    }

    const termBody = document.createElement('div');
    termBody.className = 'past-term-body';
    termBody.style.display = termExp ? 'flex' : 'none';
    termBody.style.flexDirection = 'column';

    termHd.addEventListener('click', () => {
      const next = !_expandedPastTerms.has(group.id);
      if (next) _expandedPastTerms.add(group.id);
      else _expandedPastTerms.delete(group.id);
      termChev.classList.toggle('open', next);
      termChev.classList.toggle('closed', !next);
      termBody.style.display = next ? 'flex' : 'none';
    });

    group.subjects.forEach((subj, idx) => {
      const subjWrap = document.createElement('div');
      subjWrap.className = 'past-subj-readonly';
      const subjExp = _expandedPastSubjs.has(subj.id);

      const subjHd = document.createElement('div');
      subjHd.className = 'past-subj-hd';

      const subjChev = document.createElement('span');
      subjChev.className = `li-chev tree__chevron ${subjExp ? 'open' : 'closed'}`;
      subjChev.setAttribute('aria-hidden', 'true');
      subjChev.innerHTML = svgIcon('i-chevron');

      const dot = document.createElement('span');
      dot.className = 'past-subj-dot';
      dot.style.background = getSubjectBinderColor(subj, idx);

      const sName = document.createElement('span');
      sName.className = 'past-item-name';
      sName.textContent = subj.name || 'Untitled Subject';
      sName.title = subj.name || '';

      const restoreSubjBtn = document.createElement('button');
      restoreSubjBtn.type = 'button';
      restoreSubjBtn.className = 'past-subj-restore';
      restoreSubjBtn.textContent = 'Restore';
      restoreSubjBtn.addEventListener('click', async e => {
        e.stopPropagation();
        restoreSubjBtn.disabled = true;
        try {
          await setSubjectArchiveState(subj, false);
        } finally {
          if (restoreSubjBtn.isConnected) restoreSubjBtn.disabled = false;
        }
      });

      subjHd.appendChild(subjChev);
      subjHd.appendChild(dot);
      subjHd.appendChild(sName);
      subjHd.appendChild(restoreSubjBtn);

      const subjBody = document.createElement('div');
      subjBody.className = 'past-subj-ch';
      subjBody.style.display = subjExp ? 'flex' : 'none';
      subjBody.style.flexDirection = 'column';

      subjHd.addEventListener('click', () => {
        const next = !_expandedPastSubjs.has(subj.id);
        if (next) _expandedPastSubjs.add(subj.id);
        else _expandedPastSubjs.delete(subj.id);
        subjChev.classList.toggle('open', next);
        subjChev.classList.toggle('closed', !next);
        subjBody.style.display = next ? 'flex' : 'none';
      });

      const rootFolds = (S.folders || [])
        .filter(f => f && f.subject_id === subj.id && !f.parent_folder_id)
        .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
      rootFolds.forEach(f => subjBody.appendChild(_buildReadOnlyPastFolderEl(f, 0)));

      subjWrap.appendChild(subjHd);
      subjWrap.appendChild(subjBody);
      termBody.appendChild(subjWrap);
    });

    termWrap.appendChild(termHd);
    termWrap.appendChild(termBody);
    body.appendChild(termWrap);
  });

  section.appendChild(hd);
  section.appendChild(body);
  return section;
}

function refreshArchivedSubjectDependents() {
  updateTermLabels();
  renderLibrary();
  renderRecentPDFs?.();
  renderEditableSchedule?.();
  renderArchivedSubjectsSettings();
}

async function setSubjectArchiveState(subj, archived) {
  if (!subj?.id) return;
  await setSubjectArchived(subj.id, archived);
  refreshArchivedSubjectDependents();
  if (archived) {
    toast(`Archived "${subj.name}" — preserved in Past Semesters`);
  } else {
    toast(`Restored "${subj.name}"`);
  }
}

async function archiveSubject(subj) {
  await setSubjectArchiveState(subj, true);
}

function renameSubjectRow(subj, subjEl) {
  const nameEl = subjEl?.querySelector('.li-subj-name')
    || document.querySelector(`.li-subj[data-id="${CSS.escape(subj.id)}"] .li-subj-name`);
  if (!nameEl) return;
  startInlineRename(nameEl, async newName => {
    await dbRenameSubject(subj.id, newName);
    renderArchivedSubjectsSettings();
    toast('Renamed');
  });
}

function deleteSubjectWithConfirm(subj) {
  if (!subj?.id) return;
  const subjFolderIds = new Set(S.folders.filter(f => f.subject_id === subj.id).map(f => f.id));
  const deletingPdfIds = S.pdfs.filter(p => subjFolderIds.has(p.folder_id)).map(p => p.id);
  const safetyNote = _getDeletionSafetyNote(deletingPdfIds);
  if (!confirm(`Delete subject "${subj.name}" and all its content?${safetyNote}`)) return;
  dbDelSubject(subj.id).then(() => {
    refreshArchivedSubjectDependents();
    toast('Deleted');
  });
}

function _buildSettingsArchivedSubjectRow(subj, idx) {
  const subjFolderIds = new Set(S.folders.filter(f => f.subject_id === subj.id).map(f => f.id));
  const folderCount = subjFolderIds.size;
  const pdfCount = S.pdfs.filter(p => subjFolderIds.has(p.folder_id)).length;

  const row = document.createElement('div');
  row.className = 'archived-subj-row';

  const dot = document.createElement('span');
  dot.className = 'archived-subj-dot';
  dot.style.background = getSubjectBinderColor(subj, idx);

  const info = document.createElement('div');
  info.className = 'archived-subj-info';

  const nameEl = document.createElement('div');
  nameEl.className = 'archived-subj-name';
  nameEl.textContent = subj.name || 'Untitled Subject';
  nameEl.title = subj.name || '';

  const metaEl = document.createElement('div');
  metaEl.className = 'archived-subj-meta';
  metaEl.textContent = `${folderCount} folder${folderCount === 1 ? '' : 's'} · ${pdfCount} PDF${pdfCount === 1 ? '' : 's'}`;

  info.appendChild(nameEl);
  info.appendChild(metaEl);

  const restoreBtn = document.createElement('button');
  restoreBtn.type = 'button';
  restoreBtn.className = 'archived-subj-restore';
  restoreBtn.textContent = 'Restore';
  restoreBtn.addEventListener('click', async () => {
    restoreBtn.disabled = true;
    try {
      await setSubjectArchiveState(subj, false);
    } finally {
      if (restoreBtn.isConnected) restoreBtn.disabled = false;
    }
  });

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'archived-subj-del';
  delBtn.textContent = 'Delete';
  delBtn.addEventListener('click', () => deleteSubjectWithConfirm(subj));

  row.appendChild(dot);
  row.appendChild(info);
  row.appendChild(restoreBtn);
  row.appendChild(delBtn);
  return row;
}

export function renderArchivedSubjectsSettings() {
  const listEl = document.getElementById('settings-archived-subjects-list');
  if (!listEl) return;
  const archived = getArchivedSubjects();
  const pastTerms = getPastTerms();
  const activeTerm = getActiveTerm();
  listEl.textContent = '';

  const topBar = document.createElement('div');
  topBar.className = 'semester-settings-bar';

  const termInfo = document.createElement('div');
  termInfo.className = 'semester-settings-active';
  const termLabel = document.createElement('span');
  termLabel.className = 'semester-settings-label';
  termLabel.textContent = 'Active Semester';
  const termVal = document.createElement('strong');
  termVal.className = 'semester-settings-name';
  termVal.textContent = activeTerm?.name || 'Not set';
  termInfo.appendChild(termLabel);
  termInfo.appendChild(termVal);

  const startBtn = document.createElement('button');
  startBtn.type = 'button';
  startBtn.className = 'btn-gold semester-settings-start-btn';
  startBtn.textContent = 'Start New Semester…';
  startBtn.addEventListener('click', () => openStartNewSemesterModal());

  topBar.appendChild(termInfo);
  topBar.appendChild(startBtn);
  listEl.appendChild(topBar);

  if (!archived.length && !pastTerms.length) {
    const empty = document.createElement('div');
    empty.className = 'archived-subj-empty';
    empty.textContent = 'No archived subjects. Use "Start New Semester…" above or right-click any subject in the sidebar to archive it safely.';
    listEl.appendChild(empty);
    return;
  }

  const archivedById = new Map(archived.map(s => [s.id, s]));
  const assignedIds = new Set();

  pastTerms.forEach(term => {
    const termSubjects = (term.subjectIds || [])
      .map(id => archivedById.get(id))
      .filter(Boolean);
    termSubjects.forEach(s => assignedIds.add(s.id));

    const termBlock = document.createElement('div');
    termBlock.className = 'settings-past-term';

    const termHd = document.createElement('div');
    termHd.className = 'settings-past-term-hd';

    const tTitle = document.createElement('div');
    tTitle.className = 'settings-past-term-title';
    tTitle.textContent = term.name || 'Past Semester';

    const tMeta = document.createElement('span');
    tMeta.className = 'settings-past-term-meta';
    tMeta.textContent = `${termSubjects.length} subject${termSubjects.length === 1 ? '' : 's'}`;

    const restoreTermBtn = document.createElement('button');
    restoreTermBtn.type = 'button';
    restoreTermBtn.className = 'archived-subj-restore';
    restoreTermBtn.textContent = 'Restore Term';
    restoreTermBtn.addEventListener('click', async () => {
      restoreTermBtn.disabled = true;
      try {
        await dbSetTermArchived(term.id, false);
        refreshArchivedSubjectDependents();
        toast(`Restored semester "${term.name}"`);
      } finally {
        if (restoreTermBtn.isConnected) restoreTermBtn.disabled = false;
      }
    });

    termHd.appendChild(tTitle);
    termHd.appendChild(tMeta);
    termHd.appendChild(restoreTermBtn);
    termBlock.appendChild(termHd);

    termSubjects.forEach((subj, idx) => {
      termBlock.appendChild(_buildSettingsArchivedSubjectRow(subj, idx));
    });
    listEl.appendChild(termBlock);
  });

  const legacySubjects = archived.filter(s => !assignedIds.has(s.id));
  if (legacySubjects.length) {
    const legacyBlock = document.createElement('div');
    legacyBlock.className = 'settings-past-term';

    if (pastTerms.length) {
      const legacyHd = document.createElement('div');
      legacyHd.className = 'settings-past-term-hd';
      const lTitle = document.createElement('div');
      lTitle.className = 'settings-past-term-title';
      lTitle.textContent = 'Archived Subjects';
      const lMeta = document.createElement('span');
      lMeta.className = 'settings-past-term-meta';
      lMeta.textContent = `${legacySubjects.length} subject${legacySubjects.length === 1 ? '' : 's'}`;
      legacyHd.appendChild(lTitle);
      legacyHd.appendChild(lMeta);
      legacyBlock.appendChild(legacyHd);
    }

    legacySubjects.forEach((subj, idx) => {
      legacyBlock.appendChild(_buildSettingsArchivedSubjectRow(subj, idx));
    });
    listEl.appendChild(legacyBlock);
  }
}

window._refreshArchivedSubjectsUI = renderArchivedSubjectsSettings;

// ── Render full library tree ──
export function renderLibrary() {
  renderCoreCodalsShelf();
  const tree = document.getElementById('lib-tree');
  const visibleSubjects = getVisibleSubjects();
  if (!visibleSubjects.length) {
    const hasArchived = getArchivedSubjects().length > 0;
    tree.innerHTML = hasArchived
      ? '<div class="lib-empty">All subjects are archived.<br>Browse them under Past Semesters below, restore one in Settings, or click "+ New Subject".</div>'
      : '<div class="lib-empty">No subjects yet.<br>Click "+ New Subject" to start.</div>';
    const pastSection = buildPastSemestersSection();
    if (pastSection) tree.appendChild(pastSection);
    renderStudyDesk();
    renderDocTabs();
    return;
  }
  tree.innerHTML = '';
  visibleSubjects.forEach((subj, idx) => tree.appendChild(buildSubjectEl(subj, idx)));
  const pastSection = buildPastSemestersSection();
  if (pastSection) tree.appendChild(pastSection);
  updateSelectionUI();
  renderStudyDesk();
  renderDocTabs();
}

// ── Subject node ──
function buildSubjectEl(subj, idx = 0) {
  const w   = document.createElement('div');
  w.className   = 'li-subj';
  w.dataset.id  = subj.id;
  const exp = !S.collapsedSubj[subj.id];
  const binderColor = getSubjectBinderColor(subj, idx);
  w.style.setProperty('--subj-color', binderColor);
  w.style.setProperty('--spine', binderColor);

  // Count total cases under this subject
  const subjFolderIds = new Set(S.folders.filter(f => f.subject_id === subj.id).map(f => f.id));
  const subjPdfCount = S.pdfs.filter(p => subjFolderIds.has(p.folder_id)).length;
  const gnotesCount = Array.isArray(S.groupNotesBySubject?.[subj.id]) ? S.groupNotesBySubject[subj.id].length : 0;

  w.innerHTML = `
    <div class="li-subj-hd">
      <span class="li-dot tree__spine" style="--spine:${binderColor};background:${binderColor}"></span>
      <span class="li-subj-name" title="${subj.name.replace(/"/g, '&quot;')}">${subj.name}</span>
      ${subjPdfCount > 0 ? `<span class="subj-count-pill tree__count" style="font-variant-numeric:tabular-nums;" title="${subjPdfCount} cases in binder">${subjPdfCount}</span>` : ''}
      <span class="li-chev tree__chevron ${exp ? 'open' : 'closed'}" aria-hidden="true">${svgIcon('i-chevron')}</span>
      <div class="li-acts">
        <button class="li-act-btn li-act-btn--gnotes" title="Group Notes (Google Docs)" aria-label="Group Notes (Google Docs)" data-act="group-notes">${svgIcon('i-book')}${gnotesCount > 0 ? `<span class="gn-subj-badge">${gnotesCount}</span>` : ''}</button>
        <button class="li-act-btn" title="Add folder" aria-label="Add folder" data-act="add-fold">${svgIcon('i-folder')}</button>
        <button class="li-act-btn" title="Rename" aria-label="Rename" data-act="rename">${svgIcon('i-pen')}</button>
        <button class="li-act-btn del" title="Delete" aria-label="Delete" data-act="del">${svgIcon('i-trash')}</button>
      </div>
    </div>
    <div class="li-subj-ch" style="display:${exp ? 'flex' : 'none'}"></div>`;

  const hd   = w.querySelector('.li-subj-hd');
  const ch   = w.querySelector('.li-subj-ch');
  const chev = w.querySelector('.li-chev');

  hd.addEventListener('click', e => {
    if (e.target.closest('.li-acts')) return;
    S.collapsedSubj[subj.id] = !S.collapsedSubj[subj.id];
    chev.classList.toggle('closed');
    chev.classList.toggle('open', !S.collapsedSubj[subj.id]);
    ch.style.display = S.collapsedSubj[subj.id] ? 'none' : 'flex';
  });

  hd.addEventListener('contextmenu', e => {
    e.preventDefault();
    e.stopPropagation();
    showSubjCtxMenu(subj, w, e.clientX, e.clientY);
  });

  w.querySelector('[data-act="group-notes"]')?.addEventListener('click', e => {
    e.stopPropagation();
    import('./group-notes.js').then(m => m.openGroupNotesForSubject?.(subj.id)).catch(() => {});
  });

  w.querySelector('[data-act="add-fold"]').addEventListener('click', e => {
    e.stopPropagation();
    openNewFolderModal(subj.id);
  });

  w.querySelector('[data-act="rename"]').addEventListener('click', e => {
    e.stopPropagation();
    renameSubjectRow(subj, w);
  });

  w.querySelector('[data-act="del"]').addEventListener('click', e => {
    e.stopPropagation();
    deleteSubjectWithConfirm(subj);
  });

  hd.addEventListener('dragover', e => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    setActiveDropVisual(hd, 'drop-inside');
    showDropHint(`Move to root of "${subj.name}"`, e.clientX, e.clientY);
  });
  hd.addEventListener('dragleave', e => {
    if (!hd.contains(e.relatedTarget) && _dragState.activeEl === hd) {
      clearActiveDropVisual();
      hideDropHint();
    }
  });
  hd.addEventListener('drop', async e => {
    e.preventDefault();
    e.stopPropagation();
    clearAllDragVisuals();
    const rawData = e.dataTransfer ? e.dataTransfer.getData('text/plain') : null;
    if (!rawData) return;
    let payload;
    try { payload = JSON.parse(rawData); } catch { payload = { type: 'single', id: rawData }; }
    const draggedIds = payload.type === 'multi' ? payload.ids : [payload.id];
    const foldIds = draggedIds
      .map(id => id.startsWith('pdf:') ? id.slice(4) : id)
      .filter(id => S.folders.some(f => f.id === id));
    
    snapshotMove();
    
    let changed = false;
    for (const foldId of foldIds) {
      const folder = S.folders.find(f => f.id === foldId);
      if (folder && (folder.parent_folder_id !== null || folder.subject_id !== subj.id)) {
        dbMoveFolder(foldId, null, subj.id).catch(()=>{});
        folder.parent_folder_id = null;
        folder.subject_id = subj.id;
        changed = true;
      }
    }
    if (changed) renderLibrary();
  });

  const folds = S.folders
    .filter(f => f.subject_id === subj.id && !f.parent_folder_id) // root folders only
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
  for (const f of folds) ch.appendChild(buildFolderEl(f));
  return w;
}

// ── Folder node ──
function buildFolderEl(fold) {
  const w  = document.createElement('div');
  w.className  = 'li-fold';
  w.dataset.id = fold.id;
  const exp  = !!S.expandedFold[fold.id];
  const foldIcons = { codal: 'i-book', cases: 'i-scale', laws: 'i-list', others: 'i-folder', custom: 'i-folder' };
  const foldIconId = foldIcons[fold.folder_type] || 'i-folder';
  const prog = getFolderDigestProgress(fold.id);
  const allDigested = prog.total > 0 && prog.digested === prog.total;
  const progBadgeHtml = prog.total > 0
    ? `<span class="fold-prog-badge ${allDigested ? 'done' : ''}" style="display:inline-flex;align-items:center;gap:3px;font-variant-numeric:tabular-nums;" title="${prog.digested} of ${prog.total} cases have a Case Digest">${svgIcon(allDigested ? 'i-check' : 'i-scale')}<span>${prog.digested}/${prog.total}</span></span>`
    : '';
  const offlineBadgeHtml = isFolderOfflineReady(fold.id)
    ? `<span class="fold-offline-badge" title="Folder cases & notes are saved on this device for offline study" style="font-size:9px;padding:1px 5px;border-radius:4px;background:rgba(16,185,129,0.16);color:#34d399;border:1px solid rgba(16,185,129,0.35);font-weight:600;margin-left:3px;flex-shrink:0;display:inline-flex;align-items:center;gap:3px;">${svgIcon('i-save')}<span>Offline</span></span>`
    : '';
  const syncDotHtml = _buildFolderSyncDotHtml(fold);

  w.innerHTML = `
    <div class="li-fold-hd">
      <span class="li-chev tree__chevron ${exp ? 'open' : 'closed'}" title="Expand / collapse folder" aria-hidden="true">${svgIcon('i-chevron')}</span>
      <span class="li-fold-icon" style="display:inline-flex;align-items:center;">${svgIcon(foldIconId)}</span>
      <span class="li-fold-name" title="${fold.name.replace(/"/g, '&quot;')}">${fold.name}</span>
      ${syncDotHtml}${progBadgeHtml}${offlineBadgeHtml}
      <div class="li-acts">
        <button class="li-act-btn" title="Import / Auto-Order from Syllabus" aria-label="Import / Auto-Order from Syllabus" data-act="syllabus">${svgIcon('i-list')}</button>
        <button class="li-act-btn" title="Add subfolder" aria-label="Add subfolder" data-act="subfolder">${svgIcon('i-folder')}</button>
        <button class="li-act-btn" title="Add PDF" aria-label="Add PDF" data-act="upload">${svgIcon('i-plus')}</button>
        <button class="li-act-btn" title="Move folder" aria-label="Move folder" data-act="move">${svgIcon('i-arrow-right')}</button>
        <button class="li-act-btn" title="Rename" aria-label="Rename" data-act="rename">${svgIcon('i-pen')}</button>
        <button class="li-act-btn del" title="Delete" aria-label="Delete" data-act="del">${svgIcon('i-trash')}</button>
      </div>
    </div>
    <div class="li-fold-ch" style="display:${exp ? 'flex' : 'none'}"></div>`;

  const hd   = w.querySelector('.li-fold-hd');
  const ch   = w.querySelector('.li-fold-ch');
  const chev = w.querySelector('.li-chev');
  hd.draggable = true;

  // Handle selection on pointerdown
  hd.addEventListener('pointerdown', e => {
    if (e.target.closest('.li-acts')) return;
    
    // If holding modifier, handle selection
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      handleSelection(fold.id, e);
      return;
    }
  });

  // Right-click context menu for folder
  hd.addEventListener('contextmenu', e => {
    e.preventDefault();
    e.stopPropagation();
    showLibCtxMenu(fold, e.clientX, e.clientY, true);
  });

  // Handle expand/collapse on chevron OR open general notes on folder click
  hd.addEventListener('click', e => {
    if (e.target.closest('.li-acts')) return;
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    
    if (e.target.closest('.li-chev')) {
      S.expandedFold[fold.id] = !S.expandedFold[fold.id];
      chev.classList.toggle('closed');
      chev.classList.toggle('open', !!S.expandedFold[fold.id]);
      ch.style.display = S.expandedFold[fold.id] ? 'flex' : 'none';
    } else {
      // Clicking the folder immediately opens the folder's general notes
      S.activeFolderId = fold.id;
      S.selectedIds = new Set([fold.id]);
      S.lastClickedId = fold.id;
      S.lastSelectedId = fold.id;
      updateSelectionUI();
      openFolderDoc(fold);
      closeSidebar();
    }
  });

  w.querySelector('[data-act="syllabus"]').addEventListener('click', async e => {
    e.stopPropagation();
    const { openSyllabusModal } = await import('./syllabus.js');
    openSyllabusModal(fold.id);
  });

  w.querySelector('[data-act="subfolder"]').addEventListener('click', e => {
    e.stopPropagation();
    const subjId = fold.subject_id || S.folders.find(f => f.id === fold.parent_folder_id)?.subject_id;
    openNewSubfolderModal(fold.id, subjId);
  });

  w.querySelector('[data-act="upload"]').addEventListener('click', e => {
    e.stopPropagation();
    triggerPDFUpload(fold.id);
  });

  w.querySelector('[data-act="move"]').addEventListener('click', e => {
    e.stopPropagation();
    openMoveToFolderModal(fold, true);
  });

  w.querySelector('[data-act="rename"]').addEventListener('click', e => {
    e.stopPropagation();
    startInlineRename(w.querySelector('.li-fold-name'), async newName => {
      await dbRenameFolder(fold.id, newName);
      toast('Renamed');
    });
  });

  w.querySelector('[data-act="del"]').addEventListener('click', e => {
    e.stopPropagation();
    const subtreeFolderIds = _collectFolderSubtreeIds(fold.id);
    const deletingPdfIds = (S.pdfs || []).filter(p => p && subtreeFolderIds.has(p.folder_id)).map(p => p.id);
    const safetyNote = _getDeletionSafetyNote(deletingPdfIds);
    if (!confirm(`Delete folder "${fold.name}" and all its PDFs?${safetyNote}`)) return;
    dbDelFolder(fold.id).then(() => { renderLibrary(); toast('Deleted'); });
  });

  // Unify and render children
  const childFolds = S.folders.filter(f => f.parent_folder_id === fold.id).map(f => ({ ...f, _type: 'folder' }));
  const childPdfs = S.pdfs.filter(p => p.folder_id === fold.id).map(p => ({ ...p, _type: 'pdf' }));
  
  const children = [...childFolds, ...childPdfs].sort((a, b) => {
    const sA = a.sort_order ?? 0;
    const sB = b.sort_order ?? 0;
    if (sA === sB) return a.name.localeCompare(b.name);
    return sA - sB;
  });

  for (const child of children) {
    if (child._type === 'folder') {
      const childEl = buildFolderEl(child);
      childEl.style.marginLeft = '12px';
      childEl.style.borderLeft = '2px solid rgba(201,168,76,0.2)';
      ch.appendChild(childEl);
    } else {
      ch.appendChild(buildPdfEl(child));
    }
  }

  // ── Drag-to-reorder/move ──
  hd.addEventListener('dragstart', e => {
    if (e.target.closest('.li-acts, input, textarea, button')) {
      e.preventDefault();
      return;
    }
    e.stopPropagation();
    if (!S.selectedIds.has(fold.id)) {
      S.selectedIds.clear();
      S.selectedIds.add(fold.id);
      updateSelectionUI();
    }
    const dragPayload = JSON.stringify({
      type: 'multi',
      ids: Array.from(S.selectedIds).map(id => {
        if (id.startsWith('pdf:')) return id;
        if (S.pdfs.some(p => p.id === id) || id.startsWith('pdf_')) return 'pdf:' + id;
        return id;
      })
    });
    if (e.dataTransfer) {
      e.dataTransfer.setData('text/plain', dragPayload);
      e.dataTransfer.effectAllowed = 'move';
    }
    beginLibraryDrag(e, S.selectedIds.size > 1 ? `${S.selectedIds.size} items` : fold.name);
  });
  hd.addEventListener('dragend', clearAllDragVisuals);

  hd.addEventListener('dragover', e => {
    if (S.selectedIds.has(fold.id) || _dragState.invalidFolderTargetSet.has(fold.id)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';

    // Distinguish 3 clear zones by cursor Y within hd.getBoundingClientRect()
    const rect = getCachedRowRect(hd);
    const y = e.clientY - rect.top;

    const isDraggingOnlyPdfs = _dragState.active
      ? _dragState.isDraggingOnlyPdfs
      : (S.selectedIds.size > 0 && Array.from(S.selectedIds).every(id => {
          const cleanId = id.startsWith('pdf:') ? id.slice(4) : id;
          return S.pdfs.some(p => p.id === cleanId) || cleanId.startsWith('pdf_');
        }));

    const allowReorder = !isDraggingOnlyPdfs || Boolean(fold.parent_folder_id);

    if (allowReorder && y < rect.height * 0.22) {
      setActiveDropVisual(hd, 'drop-above');
      clearAutoOpenTimer();
      showDropHint(`↑ Place above "${fold.name}"`, e.clientX, e.clientY);
    } else if (allowReorder && y > rect.height * 0.78) {
      setActiveDropVisual(hd, 'drop-below');
      clearAutoOpenTimer();
      showDropHint(`↓ Place below "${fold.name}"`, e.clientX, e.clientY);
    } else {
      setActiveDropVisual(hd, 'drop-inside', w);
      showDropHint(`Move inside "${fold.name}"`, e.clientX, e.clientY);

      // Auto-open if hovering in drop-inside on a collapsed folder for 650ms
      if (!S.expandedFold[fold.id]) {
        if (_autoOpenFolderId !== fold.id) {
          clearAutoOpenTimer();
          _autoOpenFolderId = fold.id;
          _autoOpenTimer = setTimeout(() => {
            if (_autoOpenFolderId === fold.id) {
              S.expandedFold[fold.id] = true;
              chev.classList.remove('closed');
              chev.classList.add('open');
              ch.style.display = 'flex';
              w.classList.add('open');
              _dragState.cachedRectEl = null;
            }
          }, 650);
        }
      } else {
        clearAutoOpenTimer();
      }
    }
  });

  hd.addEventListener('dragleave', e => {
    if (!hd.contains(e.relatedTarget) && _dragState.activeEl === hd) {
      clearActiveDropVisual();
      clearAutoOpenTimer();
      hideDropHint();
    }
  });

  hd.addEventListener('drop', async e => {
    e.preventDefault();
    e.stopPropagation();
    clearAllDragVisuals();

    const rawData = e.dataTransfer ? e.dataTransfer.getData('text/plain') : null;
    if (!rawData) return;
    
    let payload;
    try { payload = JSON.parse(rawData); } catch { payload = { type: 'single', id: rawData }; }
    const draggedIds = payload.type === 'multi' ? payload.ids : [payload.id];

    if (draggedIds.includes(fold.id)) return;

    const rect = hd.getBoundingClientRect();
    const y = e.clientY - rect.top;

    const isDraggingOnlyPdfs = draggedIds.every(id => {
      const cleanId = id.startsWith('pdf:') ? id.slice(4) : id;
      return S.pdfs.some(p => p.id === cleanId) || cleanId.startsWith('pdf_');
    });

    const allowReorder = !isDraggingOnlyPdfs || Boolean(fold.parent_folder_id);

    if (allowReorder && y < rect.height * 0.22) {
      await handleReorder(fold.id, 'folder', draggedIds, false);
    } else if (allowReorder && y > rect.height * 0.78) {
      await handleReorder(fold.id, 'folder', draggedIds, true);
    } else {
      await handleMoveInto(fold.id, draggedIds);
    }
  });

  ch.addEventListener('dragover', e => {
    if (e.target === ch && !S.selectedIds.has(fold.id) && !_dragState.invalidFolderTargetSet.has(fold.id)) {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      clearActiveDropVisual();
      showDropHint(`Move inside "${fold.name}"`, e.clientX, e.clientY);
    }
  });
  ch.addEventListener('dragleave', e => {
    if (!ch.contains(e.relatedTarget)) {
      hideDropHint();
    }
  });
  ch.addEventListener('drop', async e => {
    if (e.target !== ch) return;
    e.preventDefault();
    e.stopPropagation();
    clearAllDragVisuals();
    const rawData = e.dataTransfer ? e.dataTransfer.getData('text/plain') : null;
    if (!rawData) return;
    let payload;
    try { payload = JSON.parse(rawData); } catch { payload = { type: 'single', id: rawData }; }
    const draggedIds = payload.type === 'multi' ? payload.ids : [payload.id];
    if (draggedIds.includes(fold.id)) return;
    await handleMoveInto(fold.id, draggedIds);
  });

  return w;
}

function buildPdfEl(pdf) {
  const el = document.createElement('div');
  const digested = hasCaseDigest(pdf);
  el.className  = 'li-pdf' + (S.curPDF?.id === pdf.id ? ' active' : '') + (digested ? ' has-digest' : '');
  el.dataset.id = pdf.id;
  el.draggable  = true;

  const count = S.annCounts[pdf.id] || 0;
  const trueId = pdf.linked_pdf_id || pdf.id;
  const defPage = safeStorageGet('default_page_' + pdf.id)
    || (pdf.folder_id ? safeStorageGet('default_page_f_' + pdf.folder_id + '_' + trueId) : null);
  const defBadgeHtml = defPage ? `<span class="def-page-badge" title="Opens at page ${defPage} by default (Click to change)">p.${defPage}</span>` : '';

  const statusIconId = digested ? 'i-scale' : 'i-note';
  const statusTitle = digested
    ? 'Has Case Digest (Click to open Case Digest)'
    : 'No Case Digest yet (Click to write Case Digest)';

  el.innerHTML = `
    <button type="button" class="case-status-btn ${digested ? 'digested' : ''}" title="${statusTitle}" aria-label="${statusTitle}">${svgIcon(statusIconId)}</button>
    <span class="li-pdf-name" title="${pdf.name.replace(/"/g, '&quot;')}">
      ${pdf.linked_pdf_id ? `<span style="color:var(--gold);margin-right:4px;display:inline-flex;vertical-align:middle;" title="Shortcut">${svgIcon('i-link')}</span>` : ''}
      ${pdf.name}
    </span>
    ${defBadgeHtml}
    <span class="ann-badge" style="${count ? '' : 'display:none'}">${count}</span>
    <div class="li-acts">
      <button class="li-act-btn" title="Move to folder" aria-label="Move to folder" data-act="move">${svgIcon('i-folder')}</button>
      <button class="li-act-btn" title="Create Shortcut in another folder" aria-label="Create Shortcut in another folder" data-act="link">${svgIcon('i-link')}</button>
      <button class="li-act-btn" title="Rename" aria-label="Rename" data-act="rename">${svgIcon('i-pen')}</button>
      <button class="li-act-btn del" title="Delete" aria-label="Delete" data-act="del">${svgIcon('i-trash')}</button>
    </div>`;

  const stBtn = el.querySelector('.case-status-btn');
  if (stBtn) {
    stBtn.addEventListener('pointerdown', e => e.stopPropagation());
    stBtn.addEventListener('click', e => {
      e.stopPropagation();
      openCaseDigestForPdf(pdf);
      closeSidebar();
    });
  }

  el.addEventListener('dragstart', e => {
    if (e.target.closest('.li-acts, input, textarea, button')) {
      e.preventDefault();
      return;
    }
    e.stopPropagation();

    if (!S.selectedIds.has(pdf.id)) {
      S.selectedIds.clear();
      S.selectedIds.add(pdf.id);
      updateSelectionUI();
    }

    const dragPayload = JSON.stringify({
      type: 'multi',
      ids: Array.from(S.selectedIds).map(id => {
        if (id.startsWith('pdf:')) return id;
        if (S.pdfs.some(p => p.id === id) || id.startsWith('pdf_')) return 'pdf:' + id;
        return id;
      })
    });
    if (e.dataTransfer) {
      e.dataTransfer.setData('text/plain', dragPayload);
      e.dataTransfer.effectAllowed = 'move';
    }

    beginLibraryDrag(e, S.selectedIds.size > 1 ? `${S.selectedIds.size} items` : pdf.name);
  });
  el.addEventListener('dragend', clearAllDragVisuals);

  el.addEventListener('dragover', e => {
    if (S.selectedIds.has(pdf.id)) return;
    e.preventDefault();
    e.stopPropagation(); // prevent folder from also highlighting
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';

    const rect = getCachedRowRect(el);
    const y = e.clientY - rect.top;
    if (y < rect.height / 2) {
      setActiveDropVisual(el, 'drop-above');
      showDropHint(`↑ Place above "${pdf.name}"`, e.clientX, e.clientY);
    } else {
      setActiveDropVisual(el, 'drop-below');
      showDropHint(`↓ Place below "${pdf.name}"`, e.clientX, e.clientY);
    }
  });
  el.addEventListener('dragleave', e => {
    if (!el.contains(e.relatedTarget) && _dragState.activeEl === el) {
      clearActiveDropVisual();
      hideDropHint();
    }
  });
  el.addEventListener('drop', async e => {
    e.preventDefault();
    e.stopPropagation();
    clearAllDragVisuals();

    const rawData = e.dataTransfer ? e.dataTransfer.getData('text/plain') : null;
    if (!rawData) return;
    
    let payload;
    try { payload = JSON.parse(rawData); } catch { payload = { type: 'single', id: rawData }; }
    const draggedIds = payload.type === 'multi' ? payload.ids : [payload.id];
    
    if (draggedIds.includes(pdf.id) || draggedIds.includes(`pdf:${pdf.id}`)) return;

    const rect = el.getBoundingClientRect();
    const y = e.clientY - rect.top;
    await handleReorder(pdf.id, 'pdf', draggedIds, y > rect.height / 2);
  });

  el.addEventListener('pointerdown', e => {
    if (e.target.closest('.li-acts')) return;
    handleSelection(pdf.id, e);
  });
  
  el.addEventListener('click', e => {
    if (e.target.closest('.li-acts')) return;
    // Only open PDF if we are not multi-selecting
    if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
      openPDFFromLibrary(pdf);
      closeSidebar();
    }
  });

  // Right-click context menu
  el.addEventListener('contextmenu', e => {
    e.preventDefault();
    e.stopPropagation();
    showLibCtxMenu(pdf, e.clientX, e.clientY);
  });

  const defBadgeEl = el.querySelector('.def-page-badge');
  if (defBadgeEl) {
    defBadgeEl.addEventListener('click', e => {
      e.stopPropagation();
      openDefaultPageModal(pdf);
    });
  }

  el.querySelector('[data-act="move"]')?.addEventListener('click', e => {
    e.stopPropagation();
    openMoveToFolderModal(pdf, false);
  });

  el.querySelector('[data-act="link"]').addEventListener('click', e => {
    e.stopPropagation();
    openLinkPdfModal(pdf);
  });

  el.querySelector('[data-act="rename"]').addEventListener('click', e => {
    e.stopPropagation();
    startInlineRename(el.querySelector('.li-pdf-name'), async newName => {
      await dbRenamePDF(pdf.id, newName);
      toast('Renamed');
    });
  });

  el.querySelector('[data-act="del"]').addEventListener('click', e => {
    e.stopPropagation();

    const isMaster = !pdf.linked_pdf_id && S.pdfs.some(p => p.linked_pdf_id === pdf.id);
    const pinnedCore = isCoreCodalPdf(pdf);
    let msg = `Delete "${pdf.name}"?`;
    if (isMaster) {
      msg = `WARNING: "${pdf.name}" has shortcuts linked to it! Deleting this Master PDF will also delete ALL its shortcuts across other folders. Proceed?`;
    }
    if (pinnedCore) {
      msg += '\n\nNote: This PDF is pinned as a Core Codal.';
    }

    if (!confirm(msg)) return;

    dbDelPDF(pdf.id).then(() => {
      renderLibrary();
      if (S.curPDF?.id === pdf.id || S.curPDF?.linked_pdf_id === pdf.id) {
        S.curPDF = null;
        document.getElementById('canvas-scroll').innerHTML =
          '<div id="welcome" style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:40px;text-align:center"><p style="color:var(--muted);font-size:13px">PDF removed. Select another from the library.</p></div>';
      }
      toast('PDF deleted');
    });
  });

  return el;
}

// ── Inline rename helper ──
function startInlineRename(nameEl, onSave) {
  const old = nameEl.textContent;
  const inp = document.createElement('input');
  inp.className = 'rename-input';
  inp.value = old;
  nameEl.replaceWith(inp);
  inp.focus();
  inp.select();

  const finish = async (save) => {
    const val = inp.value.trim();
    inp.replaceWith(nameEl);
    if (save && val && val !== old) {
      nameEl.textContent = val;
      nameEl.title = val;
      try { await onSave(val); }
      catch { 
        nameEl.textContent = old; 
        nameEl.title = old;
        toast('Rename failed'); 
      }
    } else {
      nameEl.textContent = old;
      nameEl.title = old;
    }
  };

  inp.addEventListener('keydown', e => {
    if (e.key === 'Enter')  finish(true);
    if (e.key === 'Escape') finish(false);
  });
  inp.addEventListener('blur', () => finish(true));
}

// ── Normalize PDF filename by stripping download duplicate suffixes like (1), (2), - Copy, etc. ──
export function normalizePdfName(filename) {
  if (!filename) return '';
  let base = filename.trim().replace(/\.pdf$/i, '').trim();
  let prev;
  do {
    prev = base;
    base = base
      // Match trailing (1), (2), [1], [2], up to 2 digits so 4-digit legal citation years like (2024) are preserved
      .replace(/\s*[\(\[]\s*\d{1,2}\s*[\)\]]$/, '')
      // Match Windows duplicate copy suffixes like " - Copy", " - Copy (1)", "_copy"
      .replace(/\s*-\s*copy(?:\s*[\(\[]\s*\d{1,2}\s*[\)\]])?$/i, '')
      .replace(/_copy(?:\s*[\(\[]\s*\d{1,2}\s*[\)\]])?$/i, '')
      .trim();
  } while (base !== prev && base.length > 0);

  return base.toLowerCase().trim();
}

// ── Prompt for Duplicate PDF Resolution (Shortcut vs Independent Copy vs Cancel) ──
function promptDuplicateResolution(duplicateItems) {
  return new Promise((resolve) => {
    const modal = document.getElementById('mo-dup-upload');
    const desc = document.getElementById('dup-upload-desc');
    const list = document.getElementById('dup-upload-list');
    const btnShortcut = document.getElementById('dup-btn-shortcut');
    const btnCopy = document.getElementById('dup-btn-copy');
    const btnCancel = document.getElementById('dup-btn-cancel');

    if (!modal || !btnShortcut || !btnCopy) {
      const ans = confirm('This file is already in your library.\n\nClick OK to create a linked shortcut, or Cancel to skip.');
      return resolve(ans ? 'SHORTCUT' : 'CANCEL');
    }

    const formatLoc = (folderId) => {
      const folder = S.folders.find(f => f.id === folderId);
      if (!folder) return 'Library';
      const parts = [folder.name];
      let curr = folder;
      let depth = 0;
      while (curr.parent_folder_id && depth < 10) {
        const parent = S.folders.find(f => f.id === curr.parent_folder_id);
        if (!parent) break;
        parts.unshift(parent.name);
        curr = parent;
        depth++;
      }
      const subject = S.subjects.find(s => s.id === folder.subject_id);
      if (subject) parts.unshift(subject.name);
      return parts.join(' > ');
    };

    if (duplicateItems.length === 1) {
      const item = duplicateItems[0];
      const loc = formatLoc(item.match.folder_id);
      const isExact = item.file.name.toLowerCase().trim() === item.match.name.toLowerCase().trim();
      const matchMsg = isExact
        ? `already exists in your library under <b>${loc}</b>.`
        : `substantially matches existing file <b>"${item.match.name}"</b> in <b>${loc}</b>.`;
      desc.innerHTML = `The file <b>"${item.file.name}"</b> ${matchMsg}`;
      list.style.display = 'none';
    } else {
      desc.textContent = `${duplicateItems.length} files you selected already exist or match files in your library:`;
      list.style.display = 'block';
      list.innerHTML = duplicateItems.map(d => {
        const isExact = d.file.name.toLowerCase().trim() === d.match.name.toLowerCase().trim();
        const loc = formatLoc(d.match.folder_id);
        const detail = isExact ? `in ${loc}` : `matches "${d.match.name}" in ${loc}`;
        return `• <b>${d.file.name}</b> (${detail})`;
      }).join('<br>');
    }

    openModal('mo-dup-upload');

    function cleanup() {
      btnShortcut.removeEventListener('click', onShortcut);
      btnCopy.removeEventListener('click', onCopy);
      btnCancel?.removeEventListener('click', onCancel);
    }

    function onShortcut() {
      cleanup();
      closeModal('mo-dup-upload');
      resolve('SHORTCUT');
    }

    function onCopy() {
      cleanup();
      closeModal('mo-dup-upload');
      resolve('COPY');
    }

    function onCancel() {
      cleanup();
      closeModal('mo-dup-upload');
      resolve('CANCEL');
    }

    btnShortcut.addEventListener('click', onShortcut, { once: true });
    btnCopy.addEventListener('click', onCopy, { once: true });
    btnCancel?.addEventListener('click', onCancel, { once: true });
  });
}

// ── Modal wiring (subjects, folders, upload) ──
export function initLibraryModals() {
  initRefreshButton();
  document.getElementById('new-subj-btn').addEventListener('click', () => {
    const inp = document.getElementById('subj-name');
    if (inp) {
      inp.value = '';
      setTimeout(() => inp.focus(), 50);
    }
    openModal('mo-subj');
  });

  document.getElementById('save-subj').addEventListener('click', async () => {
    const name = document.getElementById('subj-name').value.trim();
    if (!name) return;
    await dbCreateSubject(name, document.getElementById('subj-color').value);
    renderLibrary();
    closeModal('mo-subj');
    toast('Subject created');
  });

  document.getElementById('subj-name')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('save-subj')?.click();
    }
  });

  // Preset color clicks
  document.querySelectorAll('.subj-cpre').forEach(btn => {
    btn.addEventListener('click', () => {
      document.getElementById('subj-color').value = btn.dataset.c;
    });
  });

  // Preset emoji clicks
  document.querySelectorAll('.subj-emo').forEach(btn => {
    btn.addEventListener('click', () => {
      const inp = document.getElementById('subj-name');
      inp.value = btn.textContent + ' ' + inp.value;
      inp.focus();
    });
  });

  document.querySelectorAll('.ftype-btn').forEach(b =>
    b.addEventListener('click', () => {
      document.querySelectorAll('.ftype-btn').forEach(x => x.classList.remove('sel'));
      b.classList.add('sel');
    })
  );
  
  // ── Link PDF Shortcut Modal ──
  document.getElementById('confirm-link-pdf')?.addEventListener('click', async () => {
    if (!_pdfToLink) return;
    const targetFolderId = document.getElementById('link-target-folder')?.value;
    if (!targetFolderId) {
      toast('Please select a target folder.');
      return;
    }

    if (targetFolderId === _pdfToLink.folder_id) {
      toast('This PDF is already in this folder.');
      return;
    }
    
    // The true master ID is the original linked_pdf_id (if it's already a shortcut) or the id itself
    const trueId = _pdfToLink.linked_pdf_id || _pdfToLink.id;
    const driveId = _pdfToLink.drive_file_id || (S.pdfs.find(p => p.id === trueId)?.drive_file_id) || '';

    // Check if target folder already contains this PDF or a shortcut to it
    const alreadyExists = S.pdfs.some(p => p.folder_id === targetFolderId && (p.id === trueId || p.linked_pdf_id === trueId));
    if (alreadyExists) {
      toast('A copy or shortcut of this PDF is already in the selected folder!');
      return;
    }
    
    try {
      import('./ui.js').then(m => m.autosave('saving'));
      const newRec = await dbRegisterPDF(targetFolderId, _pdfToLink.name, driveId, trueId);
      S.annCounts[newRec.id] = S.annCounts[trueId] || 0;

      // Auto-expand destination folder and ancestors so user immediately sees the new shortcut
      S.expandedFold[targetFolderId] = true;
      let currF = S.folders.find(f => f.id === targetFolderId);
      while (currF && currF.parent_folder_id) {
        S.expandedFold[currF.parent_folder_id] = true;
        currF = S.folders.find(f => f.id === currF.parent_folder_id);
      }
      if (currF?.subject_id) {
        S.collapsedSubj[currF.subject_id] = false;
      }

      renderLibrary();
      import('./ui.js').then(m => {
        m.closeModal('mo-link-pdf');
        m.toast('✓ Shortcut created!');
        m.autosave('saved');
      });
    } catch (e) {
      console.error(e);
      import('./ui.js').then(m => {
        m.toast('Failed to create shortcut');
        m.autosave('err');
      });
    }
  });
  
  // Removed mo-fold-notes listener

  document.getElementById('save-fold').addEventListener('click', async () => {
    const inp = document.getElementById('fold-name');
    const name = inp.value.trim();
    if (!name || !S.newFolderSubjId) return;
    const subjId = S.newFolderSubjId;
    const type = document.querySelector('.ftype-btn.sel')?.dataset.type || 'custom';
    inp.value = '';
    closeModal('mo-fold');
    try {
      const newId = await dbCreateFolder(subjId, name, type);
      S.collapsedSubj[subjId] = false;
      if (newId) S.expandedFold[newId] = true;
      renderLibrary();
      toast('Folder created');
    } catch (e) {
      const { toastError } = await import('./ui.js');
      toastError(e, 'Folder creation failed');
    }
  });

  document.getElementById('fold-name')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('save-fold')?.click();
    }
  });

  // Save subfolder (nested inside an existing folder)
  document.getElementById('save-subfold').addEventListener('click', async () => {
    const inp = document.getElementById('subfold-name');
    const name = inp.value.trim();
    if (!name || !S.newSubfolderParentId) return;
    const parentId = S.newSubfolderParentId;
    const subjId = S.newFolderSubjId || S.folders.find(f => f.id === parentId)?.subject_id;
    inp.value = '';
    closeModal('mo-subfold');
    try {
      const newId = await dbCreateFolder(subjId, name, 'custom', parentId);
      S.expandedFold[parentId] = true;
      if (newId) S.expandedFold[newId] = true;
      renderLibrary();
      toast('Subfolder created');
    } catch (e) {
      const { toastError } = await import('./ui.js');
      toastError(e, 'Subfolder creation failed');
    }
  });

  document.getElementById('subfold-name')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('save-subfold')?.click();
    }
  });

  // PDF upload via Drive
  document.getElementById('pdf-file-in').addEventListener('change', async function () {
    // Snapshot the target folder immediately — before any await — so a second upload
    // triggered while this one is in-flight cannot overwrite S.uploadFolderId on us.
    const targetFolderId = S.uploadFolderId;
    if (!this.files || this.files.length === 0 || !targetFolderId) return;
    try {
      const files = Array.from(this.files);

      // ── Duplicate detection (including re-downloads with (1), (2), etc.) ──
      const duplicatesInSameFolder = [];
      const duplicatesInOtherFolders = [];
      const newFiles = [];

      for (const f of files) {
        const cleanName = f.name.toLowerCase().trim();

        // 1. Exact match first
        let match = S.pdfs.find(p => p.name.toLowerCase().trim() === cleanName);

        // 2. If no exact match, detect substantial matches (e.g. re-downloads like "People v. Santos (1).pdf")
        if (!match) {
          const normUpload = normalizePdfName(f.name);
          if (normUpload) {
            const candidates = S.pdfs.filter(p => normalizePdfName(p.name) === normUpload);
            if (candidates.length > 0) {
              // Priority:
              // a) A match in the target folder if one exists
              // b) A master PDF (!linked_pdf_id)
              // c) First match found
              match = candidates.find(p => p.folder_id === targetFolderId)
                   || candidates.find(p => !p.linked_pdf_id)
                   || candidates[0];
            }
          }
        }

        if (!match) {
          newFiles.push(f);
        } else if (match.folder_id === targetFolderId) {
          duplicatesInSameFolder.push({ file: f, match });
        } else {
          duplicatesInOtherFolders.push({ file: f, match });
        }
      }

      // If all selected files are already in this exact folder
      if (duplicatesInSameFolder.length > 0 && duplicatesInOtherFolders.length === 0 && newFiles.length === 0) {
        const names = duplicatesInSameFolder.map(d => {
          const isExact = d.file.name.toLowerCase().trim() === d.match.name.toLowerCase().trim();
          return isExact ? `• ${d.file.name}` : `• ${d.file.name} (matches "${d.match.name}")`;
        }).join('\n');
        toast(`Already in this folder:\n${names}`);
        this.value = '';
        return;
      }

      const shortcutsToCreate = [];
      const filesToUpload = [...newFiles];

      // If files exist in another folder in the library
      if (duplicatesInOtherFolders.length > 0) {
        const choice = await promptDuplicateResolution(duplicatesInOtherFolders);
        if (choice === 'SHORTCUT') {
          shortcutsToCreate.push(...duplicatesInOtherFolders);
        } else if (choice === 'COPY') {
          for (const d of duplicatesInOtherFolders) {
            filesToUpload.push(d.file);
          }
        } else {
          // User chose Cancel
          if (newFiles.length === 0) {
            this.value = '';
            return;
          }
        }
      }

      let lastRec = null;
      let shortcutCount = 0;
      let uploadCount = 0;

      // 1. Create shortcuts (instant, 0 extra Google Drive storage used)
      for (const item of shortcutsToCreate) {
        const trueId = item.match.linked_pdf_id || item.match.id;
        const driveId = item.match.drive_file_id || (S.pdfs.find(p => p.id === trueId)?.drive_file_id);
        lastRec = await dbRegisterPDF(targetFolderId, item.match.name, driveId, trueId);
        S.annCounts[lastRec.id] = S.annCounts[trueId] || 0;
        shortcutCount++;
      }

      // 2. Upload any brand new files or independent duplicate copies
      if (filesToUpload.length > 0) {
        toast(`Uploading ${filesToUpload.length} PDF${filesToUpload.length > 1 ? 's' : ''}…`);

        // ── Resolve full Drive folder hierarchy (Legal Annotator / Subject / Folder / Subfolder / ...) ──
        let driveFolderId = null;
        try {
          driveFolderId = await driveResolveFolderPath(targetFolderId);
        } catch (e) {
          console.warn('Could not resolve Drive subfolder path, uploading to root:', e);
        }

        for (const file of filesToUpload) {
          // Upload to Drive (inside the resolved subject/folder/subfolder path)
          const driveFile = await driveUploadPDF(file, driveFolderId);
          // Register in Supabase
          lastRec = await dbRegisterPDF(targetFolderId, file.name, driveFile.id);
          // Also persist local disk cache copy (4MB chunked streaming) for Desktop PDFium & Legal OCR Studio
          if (typeof window !== 'undefined' && window.__DESKTOP_PDFIUM__?.savePdfBlobToCacheChunked && lastRec?.id) {
            await window.__DESKTOP_PDFIUM__.savePdfBlobToCacheChunked(lastRec.id, file, driveFile.id).catch(() => {});
          }
          S.annCounts[lastRec.id] = 0;
          uploadCount++;
        }
      }

      renderLibrary();

      // Feedback toast
      if (shortcutCount > 0 && uploadCount > 0) {
        toast(`✓ Uploaded ${uploadCount} PDF${uploadCount > 1 ? 's' : ''} and created ${shortcutCount} shortcut${shortcutCount > 1 ? 's' : ''}!`);
      } else if (shortcutCount > 0) {
        toast(`🔗 Created ${shortcutCount} shortcut${shortcutCount > 1 ? 's' : ''}!`);
      } else if (uploadCount > 0) {
        toast('Upload complete!');
      }

      // If user uploaded or shortcutted a single file, open it automatically
      if ((shortcutCount + uploadCount === 1) && lastRec) {
        await openPDFFromLibrary(lastRec);
      }
    } catch (e) {
      console.error('[Upload Error]', e);
      const { toastError, recordError } = await import('./ui.js');
      const msg = e.message || '';
      let tip = '';
      if (msg.includes('signed') || msg.includes('Drive') || msg.includes('token')) {
        tip = 'Sign in to Google Drive first (button is in the sidebar)!';
      } else if (msg.includes('401') || msg.includes('403')) {
        tip = 'Google auth expired [401] — sign out and sign in again.';
      } else if (msg.includes('quota')) {
        tip = 'Google Drive is full [403 quota exceeded]!';
      } else if (msg.includes('drive_file_id') || msg.includes('column')) {
        tip = 'DB error [Column Missing]: run the SQL migration in Supabase';
      }
      if (tip) {
        recordError(e, 'Upload');
        toast(`⚠️ ${tip}`);
      } else {
        toastError(e, 'Upload failed');
      }
    }
    this.value = '';
  });

  // Default Opening Page Modal wiring
  document.getElementById('btn-save-default-page')?.addEventListener('click', async () => {
    if (!_pdfForDefaultPage) return;
    const inp = document.getElementById('inp-default-page-num');
    const val = parseInt(inp?.value?.trim() || '');
    if (!val || isNaN(val) || val < 1) {
      toast('Please enter a valid page number (1 or greater)');
      return;
    }

    const pdf = _pdfForDefaultPage;
    const trueId = pdf.linked_pdf_id || pdf.id;

    safeStorageSet('default_page_' + pdf.id, val);
    if (pdf.folder_id) safeStorageSet('default_page_f_' + pdf.folder_id + '_' + trueId, val);

    dbSetSetting('default_page_' + pdf.id, String(val)).catch(() => {});
    if (pdf.folder_id) dbSetSetting('default_page_f_' + pdf.folder_id + '_' + trueId, String(val)).catch(() => {});

    closeModal('mo-default-page');
    renderLibrary();

    const folder = S.folders.find(f => f.id === pdf.folder_id);
    const folderName = folder ? folder.name : 'folder';
    toast(`Default opening page set to ${val} for "${folderName}"`);

    // If this PDF is already open in the viewer, jump to the newly set page immediately
    if (S.curPDF && (S.curPDF.id === pdf.id || S.curPDF.id === trueId || S.curPDF.linked_pdf_id === trueId)) {
      const { jumpToPage } = await import('./ui.js');
      jumpToPage(val);
    }
  });

  document.getElementById('btn-clear-default-page')?.addEventListener('click', async () => {
    if (!_pdfForDefaultPage) return;
    const pdf = _pdfForDefaultPage;
    const trueId = pdf.linked_pdf_id || pdf.id;

    safeStorageRemove('default_page_' + pdf.id);
    if (pdf.folder_id) safeStorageRemove('default_page_f_' + pdf.folder_id + '_' + trueId);

    dbSetSetting('default_page_' + pdf.id, '').catch(() => {});
    if (pdf.folder_id) dbSetSetting('default_page_f_' + pdf.folder_id + '_' + trueId, '').catch(() => {});

    closeModal('mo-default-page');
    renderLibrary();

    const folder = S.folders.find(f => f.id === pdf.folder_id);
    const folderName = folder ? folder.name : 'folder';
    toast(`Reset to automatic last-read resume for "${folderName}"`);
  });

  document.getElementById('inp-default-page-num')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('btn-save-default-page')?.click();
    }
  });
}

// ── Open Set Default Opening Page Modal ──
let _pdfForDefaultPage = null;

export function openDefaultPageModal(pdf) {
  if (!pdf) return;
  _pdfForDefaultPage = pdf;

  const trueId = pdf.linked_pdf_id || pdf.id;
  const folder = S.folders.find(f => f.id === pdf.folder_id);
  const folderName = folder ? folder.name : 'Root Library';

  const nameEl = document.getElementById('def-page-pdf-name');
  const folderEl = document.getElementById('def-page-folder-name');
  const statusEl = document.getElementById('def-page-current-status');
  const inputEl = document.getElementById('inp-default-page-num');
  const curPageBtn = document.getElementById('btn-use-cur-page');
  const clearBtn = document.getElementById('btn-clear-default-page');

  if (nameEl) nameEl.textContent = pdf.name;
  if (folderEl) folderEl.innerHTML = `<span style="display:inline-flex;align-items:center;gap:5px;">${svgIcon('i-folder')}<span>Folder: ${escLibHtml(folderName)}</span></span>`;

  const currentVal = safeStorageGet('default_page_' + pdf.id)
    || (pdf.folder_id ? safeStorageGet('default_page_f_' + pdf.folder_id + '_' + trueId) : null);

  if (currentVal) {
    if (statusEl) statusEl.textContent = `Currently set to: Page ${currentVal} (Overrides last-read)`;
    if (inputEl) inputEl.value = currentVal;
    if (clearBtn) clearBtn.style.display = 'inline-block';
  } else {
    if (statusEl) statusEl.textContent = 'Currently: Automatic (resumes where you last left reading)';
    if (inputEl) inputEl.value = '';
    if (clearBtn) clearBtn.style.display = 'none';
  }

  // Check if this PDF is currently open in the viewer
  const isThisOpen = S.curPDF && (S.curPDF.id === pdf.id || S.curPDF.id === trueId || S.curPDF.linked_pdf_id === trueId);
  if (curPageBtn) {
    if (isThisOpen && S.curPage) {
      curPageBtn.style.display = 'inline-block';
      curPageBtn.textContent = `Use Current Page (${S.curPage})`;
      curPageBtn.onclick = () => { if (inputEl) inputEl.value = S.curPage; };
    } else {
      curPageBtn.style.display = 'none';
    }
  }

  openModal('mo-default-page');
  setTimeout(() => { if (inputEl) { inputEl.focus(); inputEl.select(); } }, 50);
}

// ── Open Link PDF (Create Shortcut) Modal with structured folder tree ──
export function openLinkPdfModal(pdf) {
  if (!pdf) return;
  _pdfToLink = pdf;

  const modal = document.getElementById('mo-link-pdf');
  const srcNameEl = document.getElementById('link-pdf-source-name');
  const searchInput = document.getElementById('link-folder-search');
  const treeContainer = document.getElementById('link-folder-tree');
  const previewEl = document.getElementById('link-target-path-preview');
  const hiddenInput = document.getElementById('link-target-folder');
  const confirmBtn = document.getElementById('confirm-link-pdf');

  if (!modal || !treeContainer) return;

  // Display source PDF name
  if (srcNameEl) srcNameEl.textContent = pdf.name;

  // Reset selection and inputs
  if (searchInput) searchInput.value = '';
  if (hiddenInput) hiddenInput.value = '';
  if (previewEl) {
    previewEl.textContent = 'Select a folder above…';
    previewEl.style.color = 'var(--gold)';
  }
  if (confirmBtn) {
    confirmBtn.disabled = true;
    confirmBtn.style.opacity = '0.45';
    confirmBtn.style.cursor = 'not-allowed';
  }

  const foldIcons = { codal: 'i-book', cases: 'i-scale', laws: 'i-list', others: 'i-folder', custom: 'i-folder' };

  if (!S.folders.length) {
    treeContainer.innerHTML = '<div class="lft-empty">No folders found in your library.<br>Create a folder first before creating shortcuts.</div>';
    import('./ui.js').then(m => m.openModal('mo-link-pdf'));
    return;
  }

  treeContainer.innerHTML = '';

  // Breadcrumb path helper
  function getFolderPath(folder) {
    const parts = [folder.name];
    let curr = folder;
    let depth = 0;
    while (curr.parent_folder_id && depth < 10) {
      const parent = S.folders.find(f => f.id === curr.parent_folder_id);
      if (!parent) break;
      parts.unshift(parent.name);
      curr = parent;
      depth++;
    }
    const subject = S.subjects.find(s => s.id === folder.subject_id);
    if (subject) parts.unshift(subject.name);
    return parts.join(' > ');
  }

  let selectedRowEl = null;

  function selectFolder(folder, rowEl) {
    if (folder.id === pdf.folder_id) {
      import('./ui.js').then(m => m.toast('This file is already in this folder.'));
      return;
    }

    if (selectedRowEl) selectedRowEl.classList.remove('selected');
    selectedRowEl = rowEl;
    rowEl.classList.add('selected');

    if (hiddenInput) hiddenInput.value = folder.id;
    if (previewEl) {
      previewEl.textContent = getFolderPath(folder);
      previewEl.style.color = '#fff';
    }
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.style.opacity = '1';
      confirmBtn.style.cursor = 'pointer';
    }
  }

  let totalSelectable = 0;

  // Build tree matching left sidebar
  getVisibleSubjects().forEach(subj => {
    const subjFolders = S.folders.filter(f => f.subject_id === subj.id);
    if (!subjFolders.length) return;

    const subjEl = document.createElement('div');
    subjEl.className = 'lft-subj';

    const subjHd = document.createElement('div');
    subjHd.className = 'lft-subj-hd';
    subjHd.innerHTML = `
      <span class="lft-chev">▼</span>
      <span class="lft-dot" style="background:${subj.hex_color || '#c9a84c'}"></span>
      <span class="lft-subj-name" title="${subj.name.replace(/"/g, '&quot;')}">${subj.name}</span>
      <span class="lft-count">${subjFolders.length} folder${subjFolders.length === 1 ? '' : 's'}</span>
    `;

    const subjCh = document.createElement('div');
    subjCh.className = 'lft-subj-ch';

    subjHd.addEventListener('click', () => {
      const chev = subjHd.querySelector('.lft-chev');
      const isClosed = chev.classList.toggle('closed');
      subjCh.style.display = isClosed ? 'none' : 'flex';
    });

    subjEl.appendChild(subjHd);
    subjEl.appendChild(subjCh);

    // Root folders for this subject
    const rootFolds = subjFolders
      .filter(f => !f.parent_folder_id)
      .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name));

    function buildFolderNode(folder) {
      const foldEl = document.createElement('div');
      foldEl.className = 'lft-fold';
      foldEl.dataset.folderId = folder.id;
      foldEl.dataset.folderName = folder.name.toLowerCase();

      const childFolds = S.folders
        .filter(f => f.parent_folder_id === folder.id)
        .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name));

      const hasChildren = childFolds.length > 0;
      const isCurrent = folder.id === pdf.folder_id;
      if (!isCurrent) totalSelectable++;

      const row = document.createElement('div');
      row.className = 'lft-fold-row' + (isCurrent ? ' current' : '');
      row.title = isCurrent ? 'Current location of this PDF' : `Place shortcut in: ${getFolderPath(folder)}`;

      row.innerHTML = `
        <span class="lft-chev" style="${hasChildren ? '' : 'visibility:hidden; width:12px'}">▼</span>
        <span class="lft-fold-icon" style="display:inline-flex;align-items:center;">${svgIcon(foldIcons[folder.folder_type] || 'i-folder')}</span>
        <span class="lft-fold-name">${folder.name}</span>
        ${isCurrent ? '<span class="lft-badge-current">Current</span>' : ''}
      `;

      let childContainer = null;
      if (hasChildren) {
        childContainer = document.createElement('div');
        childContainer.className = 'lft-fold-ch';

        childFolds.forEach(cf => {
          childContainer.appendChild(buildFolderNode(cf));
        });
      }

      // Chevron click toggles child subfolders
      const chevEl = row.querySelector('.lft-chev');
      if (hasChildren && chevEl) {
        chevEl.addEventListener('click', e => {
          e.stopPropagation();
          const closed = chevEl.classList.toggle('closed');
          childContainer.style.display = closed ? 'none' : 'flex';
        });
      }

      // Click selects folder
      row.addEventListener('click', e => {
        if (e.target === chevEl && hasChildren) return;
        selectFolder(folder, row);
      });

      // Double-click selects and immediately submits
      row.addEventListener('dblclick', e => {
        if (isCurrent) return;
        selectFolder(folder, row);
        confirmBtn?.click();
      });

      foldEl.appendChild(row);
      if (childContainer) foldEl.appendChild(childContainer);

      return foldEl;
    }

    rootFolds.forEach(rf => {
      subjCh.appendChild(buildFolderNode(rf));
    });

    treeContainer.appendChild(subjEl);
  });

  if (totalSelectable === 0) {
    treeContainer.innerHTML = '<div class="lft-empty">No other folders available to place a shortcut into.<br>Create another folder first.</div>';
  }

  // Filter search handling
  if (searchInput) {
    searchInput.oninput = () => {
      const q = searchInput.value.toLowerCase().trim();
      const allSubjs = treeContainer.querySelectorAll('.lft-subj');

      if (!q) {
        // Reset view
        allSubjs.forEach(s => {
          s.style.display = 'block';
          s.querySelector('.lft-subj-ch').style.display = 'flex';
          s.querySelector('.lft-chev')?.classList.remove('closed');
          s.querySelectorAll('.lft-fold').forEach(f => {
            f.style.display = 'flex';
            const ch = f.querySelector('.lft-fold-ch');
            if (ch) ch.style.display = 'flex';
            f.querySelector('.lft-chev')?.classList.remove('closed');
          });
        });
        return;
      }

      // Match folders against query
      allSubjs.forEach(s => {
        const foldNodes = s.querySelectorAll('.lft-fold');
        let subjHasMatch = false;

        foldNodes.forEach(fn => {
          const name = fn.dataset.folderName || '';
          const matches = name.includes(q);

          if (matches) {
            subjHasMatch = true;
            fn.style.display = 'flex';
            let parent = fn.parentElement;
            while (parent && parent !== s) {
              if (parent.classList.contains('lft-fold') || parent.classList.contains('lft-fold-ch') || parent.classList.contains('lft-subj-ch')) {
                parent.style.display = 'flex';
              }
              parent = parent.parentElement;
            }
          } else {
            const hasMatchingChild = Array.from(fn.querySelectorAll('.lft-fold')).some(child =>
              (child.dataset.folderName || '').includes(q)
            );
            if (hasMatchingChild) {
              subjHasMatch = true;
              fn.style.display = 'flex';
              const ch = fn.querySelector('.lft-fold-ch');
              if (ch) ch.style.display = 'flex';
            } else {
              fn.style.display = 'none';
            }
          }
        });

        s.style.display = subjHasMatch ? 'block' : 'none';
        if (subjHasMatch) {
          s.querySelector('.lft-subj-ch').style.display = 'flex';
          s.querySelector('.lft-chev')?.classList.remove('closed');
        }
      });
    };

    // Press Enter to submit if a folder is selected or single folder matches
    searchInput.onkeydown = e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (confirmBtn && !confirmBtn.disabled) {
          confirmBtn.click();
        } else {
          // If 1 visible non-current folder matches, auto-select it
          const visibleRows = Array.from(treeContainer.querySelectorAll('.lft-fold-row:not(.current)'))
            .filter(r => r.offsetParent !== null);
          if (visibleRows.length === 1) {
            visibleRows[0].click();
            confirmBtn?.click();
          }
        }
      }
    };
  }

  import('./ui.js').then(m => m.openModal('mo-link-pdf'));
  setTimeout(() => searchInput?.focus(), 80);
}

// ── Move to Folder Modal (Strictly Within That Same Subject) ──
function ensureMoveToFolderModal() {
  if (document.getElementById('mo-move-to-folder')) return;

  const modal = document.createElement('div');
  modal.className = 'modal-bg';
  modal.id = 'mo-move-to-folder';
  modal.innerHTML = `
    <div class="modal" style="max-width: 460px; width: 92vw; max-height: 85vh; display: flex; flex-direction: column;">
      <div class="modal-hd">
        <h3 id="move-folder-modal-title" style="display:inline-flex;align-items:center;gap:6px;">${svgIcon('i-folder')}<span>Move to Folder…</span></h3>
        <button class="modal-close" id="close-move-folder-modal" aria-label="Close">${svgIcon('i-close')}</button>
      </div>
      <div class="modal-body" style="display: flex; flex-direction: column; gap: 10px; overflow: hidden; flex: 1; padding: 12px 16px;">
        <div style="font-size: 12px; color: var(--muted);" id="move-folder-target-desc">
          Item: <strong id="move-folder-item-name" style="color: #e8e4db; display: inline-flex; align-items: center; gap: 5px;"></strong>
        </div>
        <input type="text" id="move-folder-search" class="mo-input" placeholder="Filter folders in this subject…" style="width: 100%; box-sizing: border-box;" />
        <div id="move-folder-tree" class="lft-container" style="flex: 1; min-height: 220px; max-height: 380px;"></div>
      </div>
      <div class="modal-ft" style="display: flex; justify-content: flex-end; gap: 8px;">
        <button class="btn btn-ghost" id="cancel-move-folder-modal">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  const closeBtn = document.getElementById('close-move-folder-modal');
  const cancelBtn = document.getElementById('cancel-move-folder-modal');
  if (closeBtn) closeBtn.onclick = () => closeModal('mo-move-to-folder');
  if (cancelBtn) cancelBtn.onclick = () => closeModal('mo-move-to-folder');
  modal.onclick = e => { if (e.target === modal) closeModal('mo-move-to-folder'); };
}

export function openMoveToFolderModal(item, isFolder) {
  if (!item) return;
  ensureMoveToFolderModal();

  const titleEl = document.getElementById('move-folder-modal-title');
  const nameEl = document.getElementById('move-folder-item-name');
  const searchInput = document.getElementById('move-folder-search');
  const treeContainer = document.getElementById('move-folder-tree');

  if (titleEl) titleEl.innerHTML = `${svgIcon('i-folder')}<span>${isFolder ? 'Move Folder…' : 'Move PDF to Folder…'}</span>`;
  if (nameEl) nameEl.innerHTML = `${svgIcon(isFolder ? 'i-folder' : 'i-note')}<span>${escLibHtml(item.name || 'Item')}</span>`;
  if (searchInput) searchInput.value = '';

  // 1. Resolve Subject by walking up folder_id / parent_folder_id -> subject_id
  let subjectId = null;
  if (isFolder) {
    let cur = item;
    let depth = 0;
    while (cur && !subjectId && depth < 20) {
      if (cur.subject_id) { subjectId = cur.subject_id; break; }
      cur = cur.parent_folder_id ? S.folders.find(f => f.id === cur.parent_folder_id) : null;
      depth++;
    }
  } else {
    let cur = S.folders.find(f => f.id === item.folder_id);
    let depth = 0;
    while (cur && !subjectId && depth < 20) {
      if (cur.subject_id) { subjectId = cur.subject_id; break; }
      cur = cur.parent_folder_id ? S.folders.find(f => f.id === cur.parent_folder_id) : null;
      depth++;
    }
  }

  const subj = S.subjects.find(s => s.id === subjectId);
  const subjectName = subj ? subj.name : 'Current Subject';

  // 2. Identify forbidden IDs (prevent cycle when moving folder into itself or its descendants)
  const forbiddenFolderIds = new Set();
  if (isFolder) {
    forbiddenFolderIds.add(item.id);
    let added = true;
    while (added) {
      added = false;
      for (const f of S.folders) {
        if (f.parent_folder_id && forbiddenFolderIds.has(f.parent_folder_id) && !forbiddenFolderIds.has(f.id)) {
          forbiddenFolderIds.add(f.id);
          added = true;
        }
      }
    }
  }

  // 3. Current folder location
  const currentParentId = isFolder ? (item.parent_folder_id || null) : (item.folder_id || null);

  // 4. Get all folders strictly in this subject
  const subjectFolders = S.folders.filter(f => {
    let cur = f;
    let depth = 0;
    while (cur && depth < 20) {
      if (cur.subject_id === subjectId) return true;
      if (!cur.parent_folder_id) break;
      cur = S.folders.find(p => p.id === cur.parent_folder_id);
      depth++;
    }
    return false;
  });

  treeContainer.innerHTML = '';

  const foldIcons = { codal: 'i-book', cases: 'i-scale', laws: 'i-list', others: 'i-folder', custom: 'i-folder' };

  // If moving a folder, include top level option (Make Root Folder)
  if (isFolder) {
    const isRootCurrent = currentParentId === null;
    const rootRow = document.createElement('div');
    rootRow.className = 'lft-fold-row' + (isRootCurrent ? ' current' : '');
    rootRow.style.marginBottom = '6px';
    rootRow.style.border = '1px dashed rgba(201,168,76,0.4)';
    rootRow.title = isRootCurrent ? 'Already at top level' : `Move to Top Level of ${subjectName}`;
    rootRow.innerHTML = `
      <span class="lft-fold-icon" style="display:inline-flex;align-items:center;">${svgIcon('i-book')}</span>
      <span class="lft-fold-name" style="font-weight:600;">Top Level of "${subjectName}" (Make Root Folder)</span>
      ${isRootCurrent ? '<span class="lft-badge-current">Current</span>' : ''}
    `;

    if (!isRootCurrent) {
      rootRow.addEventListener('click', async () => {
        closeModal('mo-move-to-folder');
        snapshotMove();
        await dbMoveFolder(item.id, null, subjectId);
        item.parent_folder_id = null;
        item.subject_id = subjectId;
        renderLibrary();
        toast(`Moved "${item.name}" to top level of ${subjectName}`);
      });
    }
    treeContainer.appendChild(rootRow);
  }

  // Build recursive tree for subject folders
  const rootFolds = subjectFolders
    .filter(f => !f.parent_folder_id && !forbiddenFolderIds.has(f.id))
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name));

  if (!rootFolds.length && !isFolder) {
    treeContainer.innerHTML = `<div class="lft-empty">No folders available in "${subjectName}".<br>Create a folder first.</div>`;
    openModal('mo-move-to-folder');
    return;
  }

  function buildFolderNode(folder) {
    const isCurrent = folder.id === currentParentId;
    const foldEl = document.createElement('div');
    foldEl.className = 'lft-fold';
    foldEl.dataset.folderId = folder.id;
    foldEl.dataset.folderName = folder.name.toLowerCase();

    const childFolds = subjectFolders
      .filter(f => f.parent_folder_id === folder.id && !forbiddenFolderIds.has(f.id))
      .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name));
    const hasChildren = childFolds.length > 0;

    const row = document.createElement('div');
    row.className = 'lft-fold-row' + (isCurrent ? ' current' : '');
    row.title = isCurrent ? 'Current location' : `Move to: ${folder.name}`;
    row.innerHTML = `
      <span class="lft-chev" style="${hasChildren ? '' : 'visibility:hidden; width:12px'}">▼</span>
      <span class="lft-fold-icon" style="display:inline-flex;align-items:center;">${svgIcon(foldIcons[folder.folder_type] || 'i-folder')}</span>
      <span class="lft-fold-name">${folder.name}</span>
      ${isCurrent ? '<span class="lft-badge-current">Current</span>' : ''}
    `;

    if (!isCurrent) {
      row.addEventListener('click', async e => {
        if (e.target.closest('.lft-chev')) return;
        closeModal('mo-move-to-folder');
        await handleMoveInto(folder.id, [item.id]);
        toast(`Moved "${item.name}" to "${folder.name}"`);
      });
    }

    let childContainer = null;
    if (hasChildren) {
      childContainer = document.createElement('div');
      childContainer.className = 'lft-fold-ch';
      for (const ch of childFolds) {
        childContainer.appendChild(buildFolderNode(ch));
      }

      const chevEl = row.querySelector('.lft-chev');
      chevEl.addEventListener('click', e => {
        e.stopPropagation();
        const isClosed = chevEl.classList.toggle('closed');
        childContainer.style.display = isClosed ? 'none' : 'flex';
      });
    }

    foldEl.appendChild(row);
    if (childContainer) foldEl.appendChild(childContainer);
    return foldEl;
  }

  for (const rf of rootFolds) {
    treeContainer.appendChild(buildFolderNode(rf));
  }

  // Filter functionality
  if (searchInput) {
    searchInput.oninput = () => {
      const q = searchInput.value.trim().toLowerCase();
      const allFolds = treeContainer.querySelectorAll('.lft-fold');
      if (!q) {
        allFolds.forEach(f => {
          f.style.display = 'flex';
          const ch = f.querySelector('.lft-fold-ch');
          if (ch) ch.style.display = 'flex';
          f.querySelector('.lft-chev')?.classList.remove('closed');
        });
        return;
      }
      allFolds.forEach(f => {
        const name = f.dataset.folderName || '';
        const matches = name.includes(q);
        const hasMatchingChild = Array.from(f.querySelectorAll('.lft-fold')).some(child => 
          (child.dataset.folderName || '').includes(q)
        );
        if (matches || hasMatchingChild) {
          f.style.display = 'flex';
          const ch = f.querySelector('.lft-fold-ch');
          if (ch) ch.style.display = 'flex';
          f.querySelector('.lft-chev')?.classList.remove('closed');
        } else {
          f.style.display = 'none';
        }
      });
    };
  }

  openModal('mo-move-to-folder');
  setTimeout(() => { if (searchInput) searchInput.focus(); }, 60);
}

export function openNewFolderModal(id) {
  S.newFolderSubjId = id;
  const inp = document.getElementById('fold-name');
  if (inp) {
    inp.value = '';
    setTimeout(() => inp.focus(), 50);
  }
  openModal('mo-fold');
}

export function openNewSubfolderModal(folderId, subjId) {
  S.newSubfolderParentId = folderId;
  S.newFolderSubjId = subjId || S.folders.find(f => f.id === folderId)?.subject_id;
  const inp = document.getElementById('subfold-name');
  if (inp) {
    inp.value = '';
    setTimeout(() => inp.focus(), 50);
  }
  openModal('mo-subfold');
}

export function triggerPDFUpload(fid) {
  S.uploadFolderId = fid;
  document.getElementById('pdf-file-in').click();
}

// ── Marquee Selection ──
export function initLibrarySelection() {
  const tree = document.getElementById('lib-tree');
  let isDragging = false;
  let startX = 0, startY = 0;
  let marquee = null;

  tree.addEventListener('pointerdown', e => {
    // Only start marquee if clicking directly on the empty background, NOT on an item
    if (e.target.closest('.li-subj-hd') || e.target.closest('.li-fold-hd') || e.target.closest('.li-pdf') || e.target.closest('.li-acts')) return;
    
    isDragging = true;
    startX = e.clientX;
    startY = e.clientY;
    
    if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
      S.selectedIds.clear();
      updateSelectionUI();
    }

    marquee = document.createElement('div');
    marquee.className = 'selection-marquee';
    document.body.appendChild(marquee);
    updateMarquee(e.clientX, e.clientY);
  });

  document.addEventListener('pointermove', e => {
    if (!isDragging || !marquee) return;
    updateMarquee(e.clientX, e.clientY);
    
    // Calculate intersections
    const rect = marquee.getBoundingClientRect();
    const items = tree.querySelectorAll('.li-fold, .li-pdf');
    items.forEach(item => {
      const itemRect = item.getBoundingClientRect();
      const intersect = !(
        rect.right < itemRect.left || 
        rect.left > itemRect.right || 
        rect.bottom < itemRect.top || 
        rect.top > itemRect.bottom
      );
      
      const id = item.dataset.id;
      if (intersect) {
        S.selectedIds.add(id);
        S.lastSelectedId = id;
      } else if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
        S.selectedIds.delete(id);
      }
    });
    updateSelectionUI();
  });

  document.addEventListener('pointerup', () => {
    isDragging = false;
    if (marquee) {
      marquee.remove();
      marquee = null;
    }
  });

  function updateMarquee(endX, endY) {
    const left = Math.min(startX, endX);
    const top = Math.min(startY, endY);
    const width = Math.abs(startX - endX);
    const height = Math.abs(startY - endY);
    marquee.style.left = left + 'px';
    marquee.style.top = top + 'px';
    marquee.style.height = height + 'px';
  }
}

// ── Undo functionality ──
export function snapshotMove() {
  const snap = {
    folders: S.folders.map(f => ({ id: f.id, sort_order: f.sort_order, parent_folder_id: f.parent_folder_id, subject_id: f.subject_id })),
    pdfs: S.pdfs.map(p => ({ id: p.id, sort_order: p.sort_order, folder_id: p.folder_id }))
  };
  S.undoStack.push(snap);
}

window.undoLastMove = async function() {
  if (!S.undoStack || S.undoStack.length === 0) {
    toast('Nothing to undo');
    return;
  }
  const snap = S.undoStack.pop();
  let changed = false;
  
  for (const sf of snap.folders) {
    const f = S.folders.find(x => x.id === sf.id);
    if (f && (f.sort_order !== sf.sort_order || f.parent_folder_id !== sf.parent_folder_id || f.subject_id !== sf.subject_id)) {
      f.sort_order = sf.sort_order;
      f.parent_folder_id = sf.parent_folder_id;
      f.subject_id = sf.subject_id;
      // We don't need to await each to update DB fast
      import('./db.js').then(db => {
        db.db.from('folders').update({ sort_order: sf.sort_order, parent_folder_id: sf.parent_folder_id, subject_id: sf.subject_id }).eq('id', sf.id).catch(()=>{});
      });
      changed = true;
    }
  }
  
  for (const sp of snap.pdfs) {
    const p = S.pdfs.find(x => x.id === sp.id);
    if (p && (p.sort_order !== sp.sort_order || p.folder_id !== sp.folder_id)) {
      p.sort_order = sp.sort_order;
      p.folder_id = sp.folder_id;
      import('./db.js').then(db => {
        db.db.from('pdf_files').update({ sort_order: sp.sort_order, folder_id: sp.folder_id }).eq('id', sp.id).catch(()=>{});
      });
      changed = true;
    }
  }
  
  if (changed) {
    renderLibrary();
    scheduleDriveOrganize(1000);
    toast('Undo successful');
  } else {
    toast('Nothing to undo');
  }
};

window.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'z') {
    // Check if user is typing in an input/textarea
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) return;
    e.preventDefault();
    window.undoLastMove();
  }
});

// ── Smart Refresh & Hard Reload ──
export async function forceHardReload() {
  try {
    toast('Purging cache & reloading…');
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map(k => caches.delete(k)));
    }
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      for (const reg of regs) {
        await reg.unregister();
      }
    }
  } catch (err) {
    console.warn('[forceHardReload] cache purge notice:', err);
  }
  const url = new URL(window.location.href);
  url.searchParams.set('_reload', Date.now().toString());
  window.location.href = url.toString();
}

let _isRefreshing = false;
export async function smartRefresh(e, forceHard = false) {
  if (forceHard || (e && (e.shiftKey || e.altKey))) {
    return forceHardReload();
  }

  if (_isRefreshing) return;
  _isRefreshing = true;

  const btn = document.getElementById('refresh-btn');
  if (btn) {
    btn.classList.add('spinning');
    btn.setAttribute('aria-busy', 'true');
  }

  const startTime = Date.now();
  try {
    syncSpin('Syncing library…');

    // Trigger background Service Worker update check
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistration().then(reg => {
        if (reg) reg.update().catch(() => {});
      }).catch(() => {});
    }

    // Re-fetch subjects, folders, PDFs, and categories from Supabase
    await dbLoad();
    await dbLoadAnnCounts();
    renderLibrary();

    // If an active PDF is currently open, quietly sync its annotations/drawings/bookmarks in background
    if (S.curPDF) {
      try {
        const trueId = S.curPDF.linked_pdf_id || S.curPDF.id;
        const { dbLoadAnnotations, dbLoadBookmarks, dbLoadDrawings } = await import('./db.js');
        await Promise.all([
          dbLoadAnnotations(trueId),
          dbLoadBookmarks(trueId),
          dbLoadDrawings(trueId)
        ]);
        if (typeof window.renderAnnotations === 'function') window.renderAnnotations();
        if (typeof window.renderBookmarks === 'function') window.renderBookmarks();
      } catch (pdfErr) {
        console.warn('[smartRefresh] active PDF sync skipped:', pdfErr);
      }
    }

    syncOK('Synced');
    toast('Library synced ✓');
  } catch (err) {
    console.error('[smartRefresh] Error syncing library:', err);
    syncErr('Sync failed');
    toast('Sync error: ' + (err.message || 'Check network connection'));
  } finally {
    // Keep spin animation visible for at least 450ms for positive visual confirmation
    const elapsed = Date.now() - startTime;
    const remainingDelay = Math.max(0, 450 - elapsed);
    setTimeout(() => {
      if (btn) {
        btn.classList.remove('spinning');
        btn.removeAttribute('aria-busy');
      }
      _isRefreshing = false;
    }, remainingDelay);
  }
}

export function initRefreshButton() {
  const btn = document.getElementById('refresh-btn');
  if (!btn) return;

  // Expose globally so external scripts or fallbacks can invoke it
  window.smartRefresh = smartRefresh;
  window.forceHardReload = forceHardReload;

  let pressTimer = null;
  let startX = 0, startY = 0;
  let didLongPress = false;

  btn.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    startX = e.clientX;
    startY = e.clientY;
    didLongPress = false;

    clearTimeout(pressTimer);
    // Long press on touch / trackpad (650ms) triggers hard reload prompt
    pressTimer = setTimeout(() => {
      didLongPress = true;
      if (confirm('Hard Reload App?\n\nThis will purge cached assets and reload the latest version from the server.')) {
        forceHardReload();
      }
    }, 650);
  });

  btn.addEventListener('pointermove', e => {
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > 8) {
      clearTimeout(pressTimer);
    }
  });

  btn.addEventListener('pointerup', () => {
    clearTimeout(pressTimer);
  });

  btn.addEventListener('pointercancel', () => {
    clearTimeout(pressTimer);
  });

  btn.addEventListener('click', e => {
    e.preventDefault();
    if (didLongPress) {
      didLongPress = false;
      return;
    }
    smartRefresh(e);
  });

  // Right-click: provide option to hard reload & purge cache
  btn.addEventListener('contextmenu', e => {
    e.preventDefault();
    if (confirm('Hard Reload & Purge Shell Cache?\n\nUse this if updates from GitHub are not appearing.')) {
      forceHardReload();
    }
  });
}

