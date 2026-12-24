// ═══════════════════════════════════════════════
// MAIN — entry point, wires everything together
// ═══════════════════════════════════════════════
import { S }                  from './state.js';
import { db, dbLoad, dbLoadAnnCounts, dbCreateBookmark, dbDelBookmark, dbClearAllBookmarks, dbLoadLinks, dbSaveLinks, dbGetSetting, dbSetSetting } from './db.js';
import { initDriveBar }       from './drive.js';
import { renderLibrary, initLibraryModals, initLibrarySelection, initContextMenu, renderArchivedSubjectsSettings } from './library.js';
import { updateTermLabels } from './semester-ui.js';
import { renderColorDots, initColors, applySavedColorOrder } from './colors.js';
import { setMode }            from './viewer.js';
import { initAnnPanel }       from './annotate.js';
import { initSearch, openSearch, closeSearch, setGroupDocsSearchProvider } from './search.js';
import { initDrawControls, initPinchZoom } from './draw.js';
import {
  initModals, initSidebar, initZoom, initNavButtons,
  initKeyboard, exportAnnotations, toast, syncErr,
  openModal, closeModal, autosave, updateAppTitle,
  flushCurrentReadingPosition
} from './ui.js';
import { initNotepad } from './notepad.js';
import { initGroupNotes, getLinkedGroupDocsForSubject, getGroupDocPlainText, openGroupDocAndHighlight } from './group-notes.js';
import { initPanelFind } from './panel-find.js';
import { initTableContextMenu, initTableLightbox } from './tablepicker.js';
import { initDualView } from './dualview.js';
import { initRealtimeSync } from './sync.js';
import { initOutbox } from './outbox.js';
import { initDiagramStudio } from './diagram.js';
import { initGlobalPdfLinks } from './pdflink.js';
import { initStorageManager, safeStorageGet, safeStorageSet, safeStorageRemove } from './storage.js';
import { initGoodNotesUI, openSubjectBinderByTitle } from './goodnotes-ui.js';
import { initEditableSchedule, renderEditableSchedule, openSubjectSyllabus } from './schedule.js';

// Global Error Boundary to prevent tab-freezing crashes
function setupGlobalErrorBoundary() {
  let errorCount = 0;
  window.addEventListener('error', (event) => {
    console.error('[Global Crash Boundary caught error]', event.error || event.message);
    errorCount++;
    if (errorCount <= 3) {
      document.querySelectorAll('#ann-panel, #notepad-panel, #group-notes-panel, #search-panel')
        .forEach(el => el.classList.remove('open'));
    }
  });

  window.addEventListener('unhandledrejection', (event) => {
    console.warn('[Global Crash Boundary caught unhandled promise]', event.reason);
  });
}

async function init() {
  // 0. Storage health check (prevent quota exceeded crashes & prune old cache)
  try { initStorageManager(); } catch (e) { console.warn('[Init] StorageManager error:', e); }

  // 0b. If launched as standalone "Legal OCR & Compressor Studio" (Legal OCR Studio.exe / --ocr-studio),
  // boot directly into the dedicated Studio interface and skip loading the main reader UI.
  try {
    const { checkAndBootOcrStudioApp } = await import('./ocr-studio.js');
    if (await checkAndBootOcrStudioApp()) return;
  } catch (e) {
    console.warn('[Init] OCR Studio check warning:', e);
  }

  // 0c. If launched as standalone "Legal Print Studio" (?print-studio=1 / --print-studio),
  // boot directly into the dedicated Print Studio interface and skip loading the main reader UI.
  try {
    const { checkAndBootPrintStudioApp } = await import('./print-studio.js');
    if (await checkAndBootPrintStudioApp()) return;
  } catch (e) {
    console.warn('[Init] Print Studio check warning:', e);
  }

  // 1. Setup crash boundary and pre-flight reset
  setupGlobalErrorBoundary();
  document.querySelectorAll('#ann-panel, #notepad-panel, #group-notes-panel, #search-panel')
    .forEach(el => el.classList.remove('open'));

  // 2. Init Google Drive bar (guarded)
  try { initDriveBar(); } catch (e) { console.error('[Init] DriveBar error:', e); }

  // 3. Load data from Supabase (guarded)
  try {
    await dbLoad();
    await dbLoadAnnCounts();
  } catch (err) {
    console.error('[Init] Database load error:', err);
  }

  // 4. Render library (guarded)
  try { renderLibrary(); } catch (e) { console.error('[Init] Library render error:', e); }
  try { updateTermLabels(); } catch (e) { console.error('[Init] Term labels error:', e); }

  // 4b. Automatically organize Google Drive folder structure once in background if not yet migrated
  if (!safeStorageGet('drive_organized_v2')) {
    import('./drive.js').then(m => m.scheduleDriveOrganize?.(3000)).catch(() => {});
  }

  // 5. Active color (guarded)
  try {
    applySavedColorOrder(S.colorCats);
    if (S.colorCats.length) S.activeColor = S.colorCats[0].hex_color;
    renderColorDots();
  } catch (e) { console.error('[Init] Colors render error:', e); }

  // 6. Wire all UI independently (a failure in one module never breaks the others)
  const safeInit = (fn, name) => {
    try { fn(); } catch (err) { console.error(`[Init] ${name} error:`, err); }
  };

  safeInit(initModals, 'Modals');
  safeInit(initGoodNotesUI, 'GoodNotesUI');
  document.getElementById('app-title')?.addEventListener('click', async () => {
    const { closeActivePDF } = await import('./viewer.js');
    await closeActivePDF();
  });

  safeInit(initSidebar, 'Sidebar');
  safeInit(initLibraryModals, 'LibraryModals');
  safeInit(initLibrarySelection, 'LibrarySelection');
  safeInit(initColors, 'Colors');
  safeInit(initAnnPanel, 'AnnPanel');
  safeInit(initSearch, 'Search');
  safeInit(initDrawControls, 'DrawControls');
  safeInit(initPinchZoom, 'PinchZoom');
  // Pen (Apple Pencil) support — optional add-on; loaded lazily so it can never break startup.
  safeInit(() => import('./pen.js').then(m => m.initPen()).catch(e => console.warn('[Init] Pen module unavailable:', e)), 'Pen');
  safeInit(initZoom, 'Zoom');
  safeInit(initNavButtons, 'NavButtons');
  safeInit(initNotepad, 'Notepad');
  safeInit(initGroupNotes, 'GroupNotes');
  safeInit(() => setGroupDocsSearchProvider({
    getLinkedGroupDocsForSubject,
    getGroupDocPlainText,
    openGroupDocAndHighlight,
  }), 'GroupDocsSearchProvider');
  safeInit(initPanelFind, 'PanelFind');
  safeInit(initTableContextMenu, 'TableContextMenu');
  safeInit(initTableLightbox, 'TableLightbox');
  safeInit(initDualView, 'DualView');
  safeInit(initContextMenu, 'ContextMenu');
  safeInit(initCalendar, 'Calendar');
  safeInit(initEditableSchedule, 'EditableSchedule');
  safeInit(initLinks, 'Links');
  safeInit(initRealtimeSync, 'RealtimeSync');
  safeInit(() => initOutbox(db), 'OutboxSync');
  safeInit(updateAppTitle, 'AppTitle');
  safeInit(initDiagramStudio, 'DiagramStudio');
  safeInit(initGlobalPdfLinks, 'GlobalPdfLinks');
  safeInit(() => import('./ocr.js').then(m => m.initOcrTool?.()).catch(e => console.warn('[Init] OcrTool unavailable:', e)), 'OcrTool');
  safeInit(() => import('./ocr-studio.js').then(m => m.initReaderOcrStatusPill?.()).catch(e => console.warn('[Init] OcrStatusPill unavailable:', e)), 'OcrStatusPill');
  safeInit(() => import('./smart-copy.js').then(m => m.initSmartCopy?.()).catch(e => console.warn('[Init] SmartCopy unavailable:', e)), 'SmartCopy');
  safeInit(() => import('./tags.js').then(m => m.initTagsPanel?.()).catch(e => console.warn('[Init] TagsPanel unavailable:', e)), 'TagsPanel');
  safeInit(() => import('./bulk-annotate.js').then(m => m.initBulkAnnotate?.()).catch(e => console.warn('[Init] BulkAnnotate unavailable:', e)), 'BulkAnnotate');
  safeInit(() => import('./codal-ref-hover.js').then(m => m.initCodalRef?.()).catch(e => console.warn('[Init] CodalRef unavailable:', e)), 'CodalRef');

  document.getElementById('btn-ocr-pdf')?.addEventListener('click', () => {
    import('./ocr.js').then(m => m.openOcrToolModal?.()).catch(e => console.warn('[OCR] openOcrToolModal error:', e));
  });
  document.getElementById('btn-bulk-annotate')?.addEventListener('click', () => {
    import('./bulk-annotate.js').then(m => m.openBulkAnnotateModal?.()).catch(e => console.warn('[BulkAnnotate] openBulkAnnotateModal error:', e));
  });
  document.getElementById('btn-tags')?.addEventListener('click', () => {
    import('./tags.js').then(m => m.toggleTagsPanel?.()).catch(e => console.warn('[Tags] toggleTagsPanel error:', e));
  });
  document.getElementById('btn-print-studio')?.addEventListener('click', async () => {
    try {
      const [{ openPrintStudio }, { stripEmojis }] = await Promise.all([
        import('./print-studio.js'),
        import('./export.js'),
      ]);
      const folderViewer = document.getElementById('folder-doc-viewer');
      const isFolderViewerOpen = Boolean(
        folderViewer &&
        (folderViewer.classList.contains('open') || (folderViewer.style.display && folderViewer.style.display !== 'none'))
      );
      const fTitle = document.getElementById('folder-doc-title')?.textContent?.trim();
      const activeFolder = isFolderViewerOpen
        ? ((S.activeFolderId && S.folders.find(f => f.id === S.activeFolderId)) ||
           (fTitle ? S.folders.find(f => stripEmojis(f.name).trim() === stripEmojis(fTitle || '').trim()) : null))
        : null;

      const selectedFolders = [...(S.selectedIds || [])]
        .map(id => S.folders.find(f => f.id === id))
        .filter(Boolean);
      const selectedPdfs = [...(S.selectedIds || [])]
        .map(id => S.pdfs.find(p => p.id === id))
        .filter(Boolean);

      if (isFolderViewerOpen && activeFolder) {
        const folderIds = selectedFolders.length > 1
          ? selectedFolders.map(f => f.id)
          : [activeFolder.id];
        await openPrintStudio({
          targetType: 'folder',
          folderIds,
          includeFolderDocs: true,
          title: folderIds.length > 1
            ? `${folderIds.length} Folders — Print Studio`
            : `${activeFolder.name} — Print Studio`,
        });
      } else if (selectedFolders.length > 0) {
        await openPrintStudio({
          targetType: 'folder',
          folderIds: selectedFolders.map(f => f.id),
          title: selectedFolders.length > 1
            ? `${selectedFolders.length} Folders — Print Studio`
            : `${selectedFolders[0].name} — Print Studio`,
        });
      } else if (selectedPdfs.length > 0) {
        await openPrintStudio({
          targetType: 'pdf',
          pdfIds: selectedPdfs.map(p => p.id),
          title: selectedPdfs.length > 1
            ? `${selectedPdfs.length} Cases — Print Studio`
            : `${(selectedPdfs[0].name || 'Case').replace(/\.pdf$/i, '')} — Print Studio`,
        });
      } else if (S.curPDF) {
        await openPrintStudio({
          targetType: 'pdf',
          pdfIds: [S.curPDF.id],
          title: `${(S.curPDF.name || 'Case').replace(/\.pdf$/i, '')} — Print Studio`,
        });
      } else {
        await openPrintStudio({ targetType: 'library', title: 'Legal Print Studio' });
      }
    } catch (e) {
      console.warn('[PrintStudio] openPrintStudio error:', e);
    }
  });

  // ── Save reading position on tab hide / close & auto-sync when returning ──
  const _saveReadingPos = (opts = {}) => {
    flushCurrentReadingPosition(opts);
  };

  const READ_POS_CHECK_COOLDOWN_MS = 30_000;
  const _readPosLastChecked = new Map();

  const _checkCloudReadingPos = async () => {
    if (!S.curPDF) {
      const folderViewer = document.getElementById('folder-doc-viewer');
      const folderId = S.activeFolderId;
      const isFolderOpen = !!(folderViewer && folderViewer.style && folderViewer.style.display && folderViewer.style.display !== 'none');
      if (!isFolderOpen || !folderId) return;
      const folderEditor = document.getElementById('folder-doc-editor');
      if (folderEditor && document.activeElement === folderEditor) return;

      const cooldownKey = 'folder:' + folderId;
      const now = Date.now();
      const lastChecked = _readPosLastChecked.get(cooldownKey) || 0;
      if (now - lastChecked < READ_POS_CHECK_COOLDOWN_MS) return;
      _readPosLastChecked.set(cooldownKey, now);

      try {
        const { parseFolderReadPosPayload, restoreFolderScrollPosition } = await import('./ui.js');
        const localPos = parseFolderReadPosPayload(safeStorageGet('folder_read_pos_' + folderId));
        const cloudRaw = await dbGetSetting('folder_read_pos_' + folderId);
        if (!cloudRaw) return;
        if (S.curPDF || S.activeFolderId !== folderId) return;
        if (!folderViewer.style?.display || folderViewer.style.display === 'none') return;
        if (folderEditor && document.activeElement === folderEditor) return;

        const cloudPos = parseFolderReadPosPayload(cloudRaw);
        if (cloudPos.updatedAt > (localPos.updatedAt || 0)) {
          const sh = Math.round(folderViewer.scrollHeight || 0);
          const ch = Math.round(folderViewer.clientHeight || 0);
          const maxScroll = Math.max(0, sh - ch);
          const targetTop = (cloudPos.scrollHeight > 0 && Math.abs(sh - cloudPos.scrollHeight) <= 40)
            ? Math.max(0, Math.min(maxScroll, Math.round(cloudPos.scrollTop)))
            : (cloudPos.ratio > 0
              ? Math.max(0, Math.min(maxScroll, Math.round(cloudPos.ratio * maxScroll)))
              : Math.max(0, Math.min(maxScroll, Math.round(cloudPos.scrollTop || 0))));
          const curTop = Math.round(folderViewer.scrollTop || 0);
          if (Math.abs(targetTop - curTop) > 24) {
            safeStorageSet('folder_read_pos_' + folderId, JSON.stringify(cloudPos));
            restoreFolderScrollPosition(folderId, cloudPos, true);
          }
        }
      } catch (e) {
        console.warn('[Sync] Focus folder reading position sync check error:', e);
      }
      return;
    }

    if (!S.curPage) return;
    const trueId = S.curPDF.linked_pdf_id || S.curPDF.id;
    const now = Date.now();
    const lastChecked = _readPosLastChecked.get(trueId) || 0;
    if (now - lastChecked < READ_POS_CHECK_COOLDOWN_MS) return;
    _readPosLastChecked.set(trueId, now);
    try {
      const { parseReadPosPayload, scrollToPageAndRatio } = await import('./ui.js');
      const localRaw = safeStorageGet('read_pos_meta_' + trueId) || safeStorageGet('bookmark_' + trueId);
      const localPos = parseReadPosPayload(localRaw);
      const cloudRaw = await dbGetSetting('read_pos_' + trueId);
      if (!cloudRaw) return;
      const cloudPos = parseReadPosPayload(cloudRaw);
      if (cloudPos && cloudPos.page >= 1 && cloudPos.page <= S.totalPages) {
        if (cloudPos.updatedAt > localPos.updatedAt && (cloudPos.page !== S.curPage || Math.abs(cloudPos.ratio - (localPos.ratio || 0)) > 0.05)) {
          safeStorageSet('bookmark_' + trueId, cloudPos.page);
          if (S.curPDF.linked_pdf_id) safeStorageSet('bookmark_' + S.curPDF.id, cloudPos.page);
          const metaStr = JSON.stringify(cloudPos);
          safeStorageSet('read_pos_meta_' + trueId, metaStr);
          safeStorageSet('read_pos_meta_' + S.curPDF.id, metaStr);
          S.curPage = cloudPos.page;
          document.getElementById('pg-input').value = cloudPos.page;
          await scrollToPageAndRatio(cloudPos.page, cloudPos.ratio, true);
        }
      }
    } catch (e) {
      console.warn('[Sync] Focus reading position sync check error:', e);
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') _saveReadingPos();
    else if (document.visibilityState === 'visible') _checkCloudReadingPos();
  });
  window.addEventListener('beforeunload', () => _saveReadingPos({ useKeepalive: true }));
  window.addEventListener('pagehide', () => _saveReadingPos({ useKeepalive: true })); // iOS Safari
  window.addEventListener('focus', _checkCloudReadingPos);

  // Mode buttons
  document.querySelectorAll('.mode-btn').forEach(btn =>
    btn.addEventListener('click', () => setMode(btn.dataset.mode))
  );

  // Add custom bookmark
  document.getElementById('btn-add-bm').addEventListener('click', async () => {
    if (!S.curPDF || !S.curPage) return;
    const inp = document.getElementById('bm-title');
    const title = inp.value.trim() || `Page ${S.curPage}`;
    
    try {
      autosave('saving');
      const trueId = S.curPDF.linked_pdf_id || S.curPDF.id;
      await dbCreateBookmark(trueId, S.curPage, title);
      S.bookmarks.push({ pdf_id: trueId, page: S.curPage, title });
      S.bookmarks.sort((a, b) => a.page - b.page);
      inp.value = '';
      autosave('saved');
      // Re-render TOC
      document.getElementById('btn-toc').click();
    } catch (e) {
      autosave('err');
      console.error('Bookmark Error:', e);
      alert('Supabase Error: ' + (e.message || JSON.stringify(e)));
      toast('Failed to add bookmark.');
    }
  });

  document.getElementById('bm-title').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') document.getElementById('btn-add-bm').click();
  });

  // Table of Contents
  document.getElementById('btn-toc').addEventListener('click', async () => {
    if (!S.pdfDoc) return;
    openModal('mo-toc');
    const list = document.getElementById('toc-list');
    list.innerHTML = '<div style="color:#888;font-style:italic;padding:10px">Loading contents...</div>';

    try {
      const outline = await S.pdfDoc.getOutline();
      list.innerHTML = '';

      // ── 1. Custom bookmarks (always shown first) ──
      if (S.bookmarks && S.bookmarks.length > 0) {
        const custHeader = document.createElement('div');
        custHeader.style.cssText = 'padding:10px 10px 4px; display:flex; justify-content:space-between; align-items:center;';

        const custLabel = document.createElement('span');
        custLabel.style.cssText = 'color:var(--gold); font-size:11px; text-transform:uppercase; font-weight:bold;';
        custLabel.textContent = 'Saved Contents';

        const clearAllBtn = document.createElement('button');
        clearAllBtn.className = 'btn-sec';
        clearAllBtn.style.cssText = 'font-size:10px; padding:2px 8px; color:#e44; border-color:#e44;';
        clearAllBtn.textContent = '🗑️ Clear all';
        clearAllBtn.title = 'Delete all saved bookmarks for this PDF';
        clearAllBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (!confirm('Delete all saved bookmarks for this PDF?')) return;
          const trueId = S.curPDF?.linked_pdf_id || S.curPDF?.id;
          if (!trueId) return;
          clearAllBtn.disabled = true;
          clearAllBtn.textContent = 'Clearing…';
          try {
            await dbClearAllBookmarks(trueId);
            document.getElementById('btn-toc').click(); // refresh
          } catch (err) {
            clearAllBtn.textContent = '✗ Error';
            console.error(err);
          }
        });

        custHeader.appendChild(custLabel);
        custHeader.appendChild(clearAllBtn);
        list.appendChild(custHeader);

        // Visual style per depth level
        const levelStyles = [
          // level 0: chapter — full width, normal weight
          { paddingLeft: '10px', fontSize: '13px', fontWeight: '600', color: '' },
          // level 1: section — indented, slightly smaller
          { paddingLeft: '24px', fontSize: '12px', fontWeight: '400', color: 'rgba(232,228,219,0.8)' },
          // level 2: subsection — more indented, muted
          { paddingLeft: '38px', fontSize: '11px', fontWeight: '400', color: 'rgba(232,228,219,0.55)' },
        ];

        S.bookmarks.forEach(bm => {
          const lv = Math.min(bm.level || 0, 2);
          const ls = levelStyles[lv];

          const div = document.createElement('div');
          div.style.cssText = `display:flex; justify-content:space-between; align-items:center; padding:7px ${ls.paddingLeft}; cursor:pointer; border-bottom:1px solid rgba(255,255,255,0.04);`;

          const label = document.createElement('div');
          label.textContent = `${bm.title}`;
          label.style.cssText = `font-size:${ls.fontSize}; font-weight:${ls.fontWeight}; color:${ls.color}; flex:1;`;
          label.addEventListener('click', () => {
            closeModal('mo-toc');
            import('./ui.js').then(m => m.jumpToPage(bm.page));
          });
          label.addEventListener('mouseover', () => label.style.color = 'var(--gold)');
          label.addEventListener('mouseout', () => label.style.color = ls.color);

          const right = document.createElement('div');
          right.style.cssText = 'display:flex; align-items:center; gap:6px; flex-shrink:0;';

          const pg = document.createElement('span');
          pg.textContent = `p.${bm.page}`;
          pg.style.cssText = 'color:#888; font-size:10px;';

          const del = document.createElement('span');
          del.textContent = '✕';
          del.style.cssText = 'color:#666; font-size:11px; cursor:pointer; padding:0 2px;';
          del.addEventListener('click', async (e) => {
            e.stopPropagation();
            await dbDelBookmark(bm.id);
            document.getElementById('btn-toc').click();
          });

          right.appendChild(pg);
          right.appendChild(del);
          div.appendChild(label);
          div.appendChild(right);
          list.appendChild(div);
        });
      }

      // ── 2. Native PDF outline (if present) ──
      if (outline && outline.length > 0) {
        const natHeader = document.createElement('div');
        natHeader.style.cssText = 'padding:16px 10px 4px; color:#888; font-size:11px; text-transform:uppercase; font-weight:bold;';
        natHeader.textContent = 'PDF Bookmarks';
        list.appendChild(natHeader);

        const renderToc = (items, depth = 0) => {
          items.forEach(item => {
            const div = document.createElement('div');
            div.style.cssText = `padding-left:${10 + depth * 16}px; padding-top:8px; padding-bottom:8px; cursor:pointer; border-bottom:1px solid rgba(255,255,255,0.05); font-size:14px;`;
            div.textContent = item.title;

            div.addEventListener('mouseover', () => div.style.color = 'var(--gold)');
            div.addEventListener('mouseout', () => div.style.color = '');
            div.addEventListener('click', async (e) => {
              e.stopPropagation();
              const doc = S.pdfDoc;
              if (!doc) return;
              try {
                let dest = item.dest;
                if (!dest && item.action?.dest) dest = item.action.dest;
                if (typeof dest === 'string') dest = await doc.getDestination(dest);
                if (!Array.isArray(dest)) { closeModal('mo-toc'); return; }

                let pageIdx = -1;
                const ref = dest[0];
                if (typeof ref === 'object' && ref !== null) {
                  pageIdx = await doc.getPageIndex(ref);
                } else if (Number.isInteger(ref)) {
                  pageIdx = ref;
                }
                const page = pageIdx + 1;
                if (pageIdx >= 0 && page <= S.totalPages) {
                  closeModal('mo-toc');
                  import('./ui.js').then(m => m.jumpToPage(page));
                } else {
                  closeModal('mo-toc');
                }
              } catch (err) {
                console.warn('Failed to resolve PDF bookmark destination:', err);
                closeModal('mo-toc');
              }
            });

            list.appendChild(div);
            if (item.items && item.items.length) renderToc(item.items, depth + 1);
          });
        };
        renderToc(outline);

      } else {
        // ── 3. No native outline → AI-only ToC reading ──
        renderTocAiSection(list);
      }

    } catch (e) {
      list.innerHTML = '<div style="color:red;padding:10px">Failed to load contents.</div>';
      console.error(e);
    }
  });

  // ── AI-powered ToC (no heuristics — just a button + result area) ──
  function renderTocAiSection(list) {
    const msg = document.createElement('div');
    msg.style.cssText = 'padding:12px 10px 4px; color:#888; font-size:13px;';
    msg.textContent = 'No coded PDF outline found.';
    list.appendChild(msg);

    const detectedContainer = document.createElement('div');
    detectedContainer.id = 'toc-detected-results';

    const aiRow = document.createElement('div');
    aiRow.style.cssText = 'padding:4px 10px 12px; display:flex; gap:8px; align-items:center;';

    const aiBtn = document.createElement('button');
    aiBtn.className = 'btn-gold';
    aiBtn.style.cssText = 'font-size:12px; padding:6px 12px;';
    aiBtn.textContent = '✨ Read ToC with AI';
    aiBtn.addEventListener('click', () => runAiTocGeneration(detectedContainer, aiRow));

    aiRow.appendChild(aiBtn);
    list.appendChild(aiRow);
    list.appendChild(detectedContainer);
  }

  function renderDetectedEntries(container, entries) {
    container.innerHTML = '';

    const levelStyles = [
      { paddingLeft: '10px', fontSize: '13px', fontWeight: '600', color: '' },
      { paddingLeft: '24px', fontSize: '12px', fontWeight: '400', color: 'rgba(232,228,219,0.8)' },
      { paddingLeft: '38px', fontSize: '11px', fontWeight: '400', color: 'rgba(232,228,219,0.55)' },
    ];

    entries.forEach(entry => {
      const lv = Math.min(entry.level || 0, 2);
      const ls = levelStyles[lv];

      const row = document.createElement('div');
      row.style.cssText = `display:flex; justify-content:space-between; align-items:center; padding:7px ${ls.paddingLeft}; cursor:pointer; border-bottom:1px solid rgba(255,255,255,0.04);`;

      const lbl = document.createElement('span');
      lbl.textContent = entry.title;
      lbl.style.cssText = `flex:1; font-size:${ls.fontSize}; font-weight:${ls.fontWeight}; color:${ls.color};`;
      lbl.addEventListener('click', () => {
        closeModal('mo-toc');
        import('./ui.js').then(m => m.jumpToPage(entry.page));
      });
      lbl.addEventListener('mouseover', () => lbl.style.color = 'var(--gold)');
      lbl.addEventListener('mouseout', () => lbl.style.color = ls.color);

      const pg = document.createElement('span');
      pg.textContent = `p.${entry.page}`;
      pg.style.cssText = 'color:#888; font-size:10px; margin-left:8px; flex-shrink:0;';

      row.appendChild(lbl);
      row.appendChild(pg);
      container.appendChild(row);
    });

    // Save as Bookmarks button — passes level so hierarchy is preserved
    const saveBtn = document.createElement('button');
    saveBtn.className = 'btn-sec';
    saveBtn.style.cssText = 'margin:10px; font-size:12px; padding:6px 12px;';
    saveBtn.textContent = '💾 Save all as Bookmarks';
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
      try {
        const trueId = S.curPDF?.linked_pdf_id || S.curPDF?.id;
        if (!trueId) return;
        for (const entry of entries) {
          if (!S.bookmarks.some(b => b.page === entry.page && b.title === entry.title)) {
            await dbCreateBookmark(trueId, entry.page, entry.title, entry.level || 0);
          }
        }
        saveBtn.textContent = '✓ Saved!';
        setTimeout(() => document.getElementById('btn-toc').click(), 600);
      } catch (e) {
        saveBtn.textContent = '✗ Error';
        console.error(e);
      }
    });
    container.appendChild(saveBtn);
  }


  async function runAiTocGeneration(detectedContainer, aiRow) {
    // Resolve Gemini key: localStorage cache first, then Supabase
    let key = safeStorageGet('gemini_api_key');
    if (!key) {
      try { key = await dbGetSetting('gemini_api_key'); } catch { /* ignore */ }
      if (key) safeStorageSet('gemini_api_key', key);
    }
    if (!key) {
      detectedContainer.innerHTML = `<div style="color:#888; font-size:13px; padding:10px;">
        No Gemini API key found. Open <strong>⚙️ Settings</strong> to enter your free Gemini API key.
      </div>`;
      return;
    }

    // Hide the button while working
    if (aiRow) aiRow.style.display = 'none';

    // Scan first 40 pages — enough to cover any front matter + start of first chapter
    const SCAN_PAGES = Math.min(40, S.totalPages);
    detectedContainer.innerHTML = `<div style="color:var(--gold); padding:10px; font-size:13px;">✨ AI is reading the document… (first ${SCAN_PAGES} pages)</div>`;

    try {
      const { extractPageText } = await import('./search.js');
      const textChunks = [];
      for (let p = 1; p <= SCAN_PAGES; p++) {
        const items = await extractPageText(S.pdfDoc, p);
        // Label every page with its ACTUAL PDF page number so AI never confuses
        // book page numbers (which reset to 1 after front matter) with PDF page numbers
        textChunks.push(`--- PDF Page ${p} ---\n${items.map(i => i.str).join(' ')}`);
      }
      const fullText = textChunks.join('\n').substring(0, 80000);

      const { callGemini } = await import('./ai.js');
      const schema = {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING', description: 'Heading title — clean text only, no page numbers or dot-leaders' },
            page:  { type: 'INTEGER', description: 'Actual PDF page number (NOT the book\'s internal page number)' },
            level: { type: 'INTEGER', description: '0 = chapter/main division, 1 = section within chapter, 2 = subsection' }
          },
          required: ['title', 'page', 'level']
        }
      };

      const sys = `You are a legal document analyst extracting a hierarchical table of contents from a PDF.
The PDF has ${S.totalPages} pages total, but you are only shown the first ${SCAN_PAGES}.

UNDERSTANDING PAGE NUMBERS — THIS IS CRITICAL:
The text you receive is labeled with real PDF page numbers: "--- PDF Page N ---"
A book's internal page numbers printed in the ToC (e.g. "Chapter 1 ..... 1") are DIFFERENT.
Books reset their internal page counter to 1 after front matter (cover, copyright, preface, ToC pages).
Example: A ToC says "Chapter 1 ... 1", but Chapter 1 actually starts at PDF page 14 → offset = 13.

YOUR METHOD (follow this exactly):
STEP 1: Find the Table of Contents page in the text. Extract all entries with their titles, book page numbers, and depth/indentation level.
STEP 2: Find where the FIRST chapter/section heading actually appears in the labeled text. Calculate: offset = PDF_page_of_first_heading - book_page_of_first_entry.
STEP 3: For EVERY entry: pdf_page = book_page_number + offset. Apply this to ALL entries, including ones beyond the scanned pages.
STEP 4: Return all entries with the calculated pdf_page and the correct level (0, 1, or 2).

HIERARCHY LEVELS:
- level 0: Top-level divisions — Chapters, Parts, Articles, Titles, Books (e.g. "Chapter 1", "Part II", "Article 1")
- level 1: Sections within chapters (e.g. "Section 1.1", "A. Definitions", "I. Overview")
- level 2: Subsections (e.g. "1.1.1", "(a) General Rule", sub-items with further indentation in the ToC)
Assign the level based on the visual indentation or numbering hierarchy shown in the ToC page.

RULES:
- Include all levels 0, 1, and 2. Do not go deeper than level 2.
- Do not include the ToC page itself, cover page, preface, or other front matter as entries.
- If you cannot find a ToC page, return an empty array [].
- The "page" field MUST be the calculated PDF page number, not the book page number.
- Strip any dot-leaders (....) and page numbers from the title field — title should be clean text only.`;

      const result = await callGemini(key, sys, `DOCUMENT (first ${SCAN_PAGES} of ${S.totalPages} PDF pages):\n${fullText}`, schema);
      // Clamp page to valid range; ensure level is 0/1/2
      const valid = (result || [])
        .filter(e => e.title && Number.isInteger(e.page))
        .map(e => ({
          ...e,
          page:  Math.max(1, Math.min(S.totalPages, e.page)),
          level: Math.min(Math.max(Number.isInteger(e.level) ? e.level : 0, 0), 2)
        }));

      if (valid.length === 0) {
        detectedContainer.innerHTML = `<div style="color:#888; font-size:13px; padding:10px;">
          No table of contents found in the first ${SCAN_PAGES} pages. Try adding bookmarks manually above.
        </div>`;
        if (aiRow) aiRow.style.display = 'flex';
      } else {
        renderDetectedEntries(detectedContainer, valid);
      }
    } catch (e) {
      console.error('[AI ToC]', e);
      detectedContainer.innerHTML = `<div style="color:#e44; font-size:13px; padding:10px;">AI Error: ${e.message}</div>`;
      if (aiRow) aiRow.style.display = 'flex';
    }
  }

  // Settings & Storage Manager
  async function refreshCacheStats() {
    try {
      const { getCacheStorageStats, getDownloadFolderName } = await import('./pdfcache.js');
      const stats = await getCacheStorageStats();
      const lbl = document.getElementById('cache-stats-lbl');
      if (lbl) {
        lbl.textContent = `${stats.count} PDF${stats.count === 1 ? '' : 's'} (${stats.formattedSize})`;
      }

      const dirNameEl = document.getElementById('cache-dir-name');
      const resetBtn = document.getElementById('btn-reset-folder');
      const chooseBtn = document.getElementById('btn-choose-folder');

      if (!stats.isCustomSupported && chooseBtn) {
        chooseBtn.style.display = 'none';
      }

      if (stats.customDir) {
        if (dirNameEl) dirNameEl.textContent = stats.customDir;
        if (resetBtn) resetBtn.style.display = 'inline-block';
      } else {
        if (dirNameEl) dirNameEl.textContent = 'Default Browser Storage';
        if (resetBtn) resetBtn.style.display = 'none';
      }

      // Update download folder display
      const dlFolderName = getDownloadFolderName();
      const dlFolderNameEl = document.getElementById('dl-folder-name');
      const dlClearBtn = document.getElementById('btn-clear-dl-folder');
      const dlChooseBtn = document.getElementById('btn-choose-dl-folder');
      if (dlFolderNameEl) {
        dlFolderNameEl.textContent = dlFolderName || 'None set — uses Downloads folder';
        dlFolderNameEl.style.color = dlFolderName ? 'var(--gold)' : '';
      }
      if (dlClearBtn) dlClearBtn.style.display = dlFolderName ? 'inline-block' : 'none';
      // Hide choose button on unsupported browsers (Firefox, Safari)
      if (dlChooseBtn && !('showDirectoryPicker' in window)) {
        dlChooseBtn.textContent = '⚠ Not supported in this browser';
        dlChooseBtn.disabled = true;
      }

      // Update Offline Study status (all notes + pinned folders)
      const {
        getAllNotesOfflineMeta,
        getOfflineFoldersMap,
        removeFolderOfflineCache,
      } = await import('./offline.js');
      const notesMeta = getAllNotesOfflineMeta();
      const notesLbl = document.getElementById('offline-notes-status-lbl');
      const notesBtn = document.getElementById('btn-offline-all-notes');
      if (notesLbl) {
        if (notesMeta && notesMeta.savedAt) {
          const dStr = new Date(notesMeta.savedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
          notesLbl.textContent = `✓ Saved (${notesMeta.pdfCount || 0} cases · ${dStr})`;
          notesLbl.style.color = '#4ade80';
        } else {
          notesLbl.textContent = 'On-demand';
          notesLbl.style.color = 'var(--muted)';
        }
      }
      if (notesBtn) {
        notesBtn.textContent = notesMeta?.savedAt
          ? '🔄 Refresh All Offline Notes'
          : '📥 Download All Notes for Offline';
      }

      const foldMap = getOfflineFoldersMap();
      const foldEntries = Object.values(foldMap || {});
      const foldWrap = document.getElementById('offline-folders-wrap');
      const foldList = document.getElementById('offline-folders-list');
      if (foldWrap && foldList) {
        if (foldEntries.length === 0) {
          foldWrap.style.display = 'none';
          foldList.innerHTML = '';
        } else {
          foldWrap.style.display = 'block';
          foldList.innerHTML = '';
          for (const entry of foldEntries) {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 6px;background:rgba(255,255,255,0.04);border-radius:4px;font-size:11px;color:#e8e4db;';
            const nameSpan = document.createElement('span');
            nameSpan.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;';
            const liveFold = (S.folders || []).find(f => f.id === entry.folderId);
            nameSpan.textContent = `📁 ${liveFold?.name || entry.name || 'Folder'} (${entry.pdfCount || 0} cases)`;
            const delBtn = document.createElement('button');
            delBtn.className = 'btn-sec';
            delBtn.style.cssText = 'padding:2px 7px;font-size:10px;color:var(--red);flex-shrink:0;';
            delBtn.textContent = '🗑 Remove';
            delBtn.addEventListener('click', async () => {
              const targetFold = liveFold || { id: entry.folderId, name: entry.name || 'Folder' };
              await removeFolderOfflineCache(targetFold);
              await refreshCacheStats();
            });
            row.append(nameSpan, delBtn);
            foldList.appendChild(row);
          }
        }
      }
    } catch {}
  }

  async function refreshGeminiKey() {
    const keyInp = document.getElementById('settings-gemini-key');
    const statusEl = document.getElementById('settings-gemini-status');
    if (!keyInp) return;
    let key = safeStorageGet('gemini_api_key');
    if (!key) {
      try {
        key = await dbGetSetting('gemini_api_key');
        if (key) safeStorageSet('gemini_api_key', key);
      } catch {}
    }
    if (key) {
      keyInp.value = key;
      if (statusEl) {
        statusEl.textContent = '✓ Key configured and ready for AI Table of Contents.';
        statusEl.style.color = '#4ade80';
      }
    } else {
      keyInp.value = '';
      if (statusEl) {
        statusEl.textContent = 'No key set. AI Table of Contents is currently inactive.';
        statusEl.style.color = 'var(--muted)';
      }
    }
  }

  const refreshAutoCloseTabsSetting = async () => {
    const badge = document.getElementById('auto-close-tabs-badge');
    const btn = document.getElementById('btn-auto-close-tabs-setting');
    if (!badge && !btn) return;
    try {
      const gn = await import('./goodnotes-ui.js');
      const enabled = typeof gn.isAutoCloseTabsEnabled === 'function'
        ? gn.isAutoCloseTabsEnabled()
        : (safeStorageGet('gn_auto_close_tabs_enabled') !== 'false');
      if (badge) {
        badge.textContent = enabled ? 'Enabled' : 'Disabled';
        badge.style.background = enabled ? 'rgba(34,197,94,0.18)' : 'rgba(239,68,68,0.18)';
        badge.style.color = enabled ? '#4ade80' : '#f87171';
      }
      if (btn) {
        btn.textContent = enabled ? 'Disable Auto-Close (Keep all tabs)' : 'Enable Auto-Close Inactive Tabs';
      }
    } catch (e) {
      console.warn('[Settings] refreshAutoCloseTabsSetting error:', e);
    }
  };

  document.getElementById('btn-auto-close-tabs-setting')?.addEventListener('click', async () => {
    try {
      const gn = await import('./goodnotes-ui.js');
      let nextState;
      if (typeof gn.isAutoCloseTabsEnabled === 'function' && typeof gn.setAutoCloseTabsEnabled === 'function') {
        nextState = !gn.isAutoCloseTabsEnabled();
        gn.setAutoCloseTabsEnabled(nextState);
      } else {
        const cur = safeStorageGet('gn_auto_close_tabs_enabled') !== 'false';
        nextState = !cur;
        safeStorageSet('gn_auto_close_tabs_enabled', String(nextState));
        try { await dbSetSetting('gn_auto_close_tabs_enabled', String(nextState)); } catch {}
      }
      toast(nextState ? '✓ Auto-close inactive tabs (10m) enabled' : 'Auto-close inactive tabs disabled');
      refreshAutoCloseTabsSetting();
    } catch (e) {
      console.warn('[Settings] toggle auto-close error:', e);
    }
  });

  document.getElementById('btn-settings')?.addEventListener('click', () => {
    openModal('mo-settings');
    refreshCacheStats();
    refreshGeminiKey();
    refreshAutoCloseTabsSetting();
    renderArchivedSubjectsSettings();
    updateTermLabels();
    import('./smart-copy.js').then(m => m.refreshGeminiDigestSettingsCard?.()).catch(() => {});
  });

  document.getElementById('settings-btn-save-gemini')?.addEventListener('click', async () => {
    const inp = document.getElementById('settings-gemini-key');
    const val = inp?.value.trim() || '';
    if (!val) {
      toast('Please enter a key, or click ✕ to clear');
      return;
    }
    safeStorageSet('gemini_api_key', val);
    try { await dbSetSetting('gemini_api_key', val); } catch {}
    toast('✓ Gemini API key saved');
    refreshGeminiKey();
  });

  document.getElementById('settings-btn-clear-gemini')?.addEventListener('click', async () => {
    safeStorageRemove('gemini_api_key');
    try { await dbSetSetting('gemini_api_key', ''); } catch {}
    toast('Gemini API key removed');
    refreshGeminiKey();
  });
  document.getElementById('btn-export-settings')?.addEventListener('click', () => {
    closeModal('mo-settings');
    exportAnnotations();
  });
  document.getElementById('btn-open-keys')?.addEventListener('click', () => {
    closeModal('mo-settings');
    openModal('mo-keys');
  });
  document.getElementById('settings-btn-organize-drive')?.addEventListener('click', async () => {
    closeModal('mo-settings');
    const { driveOrganizeAll } = await import('./drive.js');
    await driveOrganizeAll({ silent: false });
  });

  // Custom Cache Folder Picker (File System Access API)
  document.getElementById('btn-choose-folder')?.addEventListener('click', async () => {
    try {
      const { chooseCustomDirectory } = await import('./pdfcache.js');
      const dirName = await chooseCustomDirectory();
      if (dirName) {
        await refreshCacheStats();
        toast(`📁 Storage folder set to: ${dirName}`);
      }
    } catch (e) {
      console.error(e);
      toast('Failed to set storage folder.');
    }
  });

  // Reset to Default Sandbox Storage
  document.getElementById('btn-reset-folder')?.addEventListener('click', async () => {
    try {
      const { resetToDefaultStorage } = await import('./pdfcache.js');
      await resetToDefaultStorage();
      await refreshCacheStats();
      toast('Reset to default browser storage.');
    } catch (e) {
      console.error(e);
    }
  });

  document.getElementById('btn-offline-all-notes')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-offline-all-notes');
    const lbl = document.getElementById('offline-notes-status-lbl');
    if (btn) btn.disabled = true;
    try {
      const { downloadAllNotesOffline } = await import('./offline.js');
      await downloadAllNotesOffline((msg) => {
        if (lbl) {
          lbl.textContent = msg;
          lbl.style.color = 'var(--gold)';
        }
      });
      await refreshCacheStats();
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('btn-clear-offline-notes')?.addEventListener('click', async () => {
    const { removeAllNotesOffline } = await import('./offline.js');
    await removeAllNotesOffline();
    await refreshCacheStats();
  });

  document.getElementById('btn-clear-cache')?.addEventListener('click', async () => {
    if (!confirm('Clear all offline-cached PDFs from this device? (Your annotations and cloud files in Google Drive will remain safe)')) return;
    try {
      const { clearAllCachedPDFs } = await import('./pdfcache.js');
      await clearAllCachedPDFs();
      safeStorageRemove('offline_folders_map');
      S.pdfCache = {};
      import('./library.js').then(m => m.renderLibrary?.()).catch(() => {});
      await refreshCacheStats();
      toast('Offline PDF cache cleared.');
    } catch (e) {
      console.error(e);
      toast('Failed to clear cache.');
    }
  });

  // Download Folder Picker (File System Access API)
  document.getElementById('btn-choose-dl-folder')?.addEventListener('click', async () => {
    try {
      const { chooseDownloadFolder } = await import('./pdfcache.js');
      const folderName = await chooseDownloadFolder();
      if (folderName) {
        await refreshCacheStats();
        toast(`📁 Download folder set to: ${folderName}`);
      } else if ('showDirectoryPicker' in window) {
        // Picker was dismissed (no error), do nothing
      } else {
        toast('⚠ Custom folder not supported in this browser. Downloads go to your Downloads folder.');
      }
    } catch (e) {
      console.error(e);
      toast('Failed to set download folder.');
    }
  });

  document.getElementById('btn-clear-dl-folder')?.addEventListener('click', async () => {
    try {
      const { clearDownloadFolderHandle } = await import('./pdfcache.js');
      await clearDownloadFolderHandle();
      await refreshCacheStats();
      toast('Download folder cleared — will use Downloads folder.');
    } catch (e) {
      console.error(e);
    }
  });

  document.getElementById('btn-export')?.addEventListener('click', exportAnnotations);

  // Request persistent storage in background so OS never purges our PDF cache
  import('./pdfcache.js').then(m => m.requestPersistentStorage?.()).catch(()=>{});

  // Keyboard shortcuts (with deps injected)
  initKeyboard({
    setMode,
    openSearch,
    closeSearch,
    closeAnnPanel: () => import('./annotate.js').then(m => m.closeAnnPanel()),
  });

  // Hide recent wrap initially (no recents yet)
  document.getElementById('recent-wrap').style.display = 'none';
}

let curSubj = null;
function initCalendar() {
  document.addEventListener('click', e => {
    const item = e.target.closest('.cal-item');
    if (!item) return;

    // If edit button or Group Notes button was clicked, let their own handlers handle it
    if (e.target.closest('.cal-edit-btn') || e.target.closest('.gn-cal-gnotes-btn')) return;

    const strong = item.querySelector('strong');
    if (!strong) return;
    curSubj = strong.textContent.trim();

    // If user clicked the "📝 Note" button on the schedule card, open subject quick notes
    if (e.target.closest('.gn-cal-note-btn')) {
      e.stopPropagation();
      document.getElementById('mo-subj-notes-title').textContent = curSubj + ' Notes';
      const notes = safeStorageGet('subj_notes_' + curSubj, '') || '';
      document.getElementById('subj-notes-ta').value = notes;
      openModal('mo-subj-notes');
      return;
    }

    // If user clicked "📖 Open Syllabus ↗", open or choose the syllabus directly
    if (e.target.closest('.gn-cal-open-syllabus') || e.target.closest('.gn-cal-open-binder')) {
      e.stopPropagation();
      openSubjectSyllabus(curSubj);
      return;
    }

    // Clicking the schedule card body opens the subject binder in the sidebar AND opens its syllabus (or prompts if none)
    openSubjectBinderByTitle(curSubj);
    openSubjectSyllabus(curSubj);
  });

  // Dynamically set title on hover to show notes (scoped to #welcome-calendar)
  const calEl = document.getElementById('welcome-calendar');
  if (calEl) {
    calEl.addEventListener('mouseover', e => {
      const item = e.target.closest('.cal-item');
      if (!item) return;
      const strong = item.querySelector('strong');
      if (!strong) return;
      const subj = strong.textContent.trim();
      const notes = safeStorageGet('subj_notes_' + subj);
      if (notes) {
        // Limit notes preview length and escape quotes if needed, but native title handles raw strings fine
        item.title = notes.length > 500 ? notes.substring(0, 500) + '...' : notes;
      } else {
        item.title = 'Click to add notes';
      }
    });
  }

  document.getElementById('save-subj-notes')?.addEventListener('click', () => {
    if (!curSubj) return;
    const notes = document.getElementById('subj-notes-ta').value;
    safeStorageSet('subj_notes_' + curSubj, notes);
    closeModal('mo-subj-notes');
  });
}

function initLinks() {
  const btnLinks = document.getElementById('btn-links');
  if (!btnLinks) return;
  
  // 1. Prime cache immediately from localStorage (instant 0ms response)
  try {
    S.links = JSON.parse(safeStorageGet('local_sys_links') || safeStorageGet('law_school_links') || '[]');
  } catch {
    S.links = [];
  }

  // 2. Synchronous click handler — opens modal instantly!
  btnLinks.addEventListener('click', () => {
    renderLinks();
    openModal('mo-links');
    setTimeout(() => document.getElementById('new-link-title')?.focus(), 50);
  });

  // 3. Add link handlers
  const addBtn = document.getElementById('btn-add-link');
  const titleInp = document.getElementById('new-link-title');
  const urlInp = document.getElementById('new-link-url');

  const doAddLink = async () => {
    const title = titleInp?.value.trim();
    let url = urlInp?.value.trim();
    if (!title || !url) return;

    if (!/^https?:\/\//i.test(url)) {
      url = 'https://' + url;
    }

    const newLink = { id: 'link_' + Date.now(), title, url, created_at: Date.now() };
    S.links.push(newLink);
    renderLinks();
    if (titleInp) titleInp.value = '';
    if (urlInp) urlInp.value = '';

    try {
      await dbSaveLinks(S.links);
      toast('Link saved!');
    } catch {
      toast('Saved locally (offline)');
    }
  };

  addBtn?.addEventListener('click', doAddLink);
  titleInp?.addEventListener('keydown', e => { if (e.key === 'Enter') urlInp?.focus(); });
  urlInp?.addEventListener('keydown', e => { if (e.key === 'Enter') doAddLink(); });

  // 4. Background non-blocking sync with database
  (async () => {
    try {
      let links = await dbLoadLinks();
      const localLinks = JSON.parse(safeStorageGet('law_school_links', '[]') || '[]');
      
      if (localLinks.length > 0) {
        const existingUrls = new Set(links.map(l => l.url));
        let added = false;
        for (const l of localLinks) {
          if (!existingUrls.has(l.url)) {
            links.push(l);
            added = true;
          }
        }
        if (added) await dbSaveLinks(links);
        safeStorageRemove('law_school_links');
      }
      
      if (links && links.length > 0) {
        S.links = links;
        if (document.getElementById('mo-links')?.classList.contains('open')) {
          renderLinks();
        }
      }
    } catch (err) {
      console.warn('[initLinks background sync]', err);
    }
  })();
}

function renderLinks() {
  const list = document.getElementById('links-list');
  if (!list) return;
  list.innerHTML = '';
  if (!S.links || S.links.length === 0) {
    list.innerHTML = '<div style="color:var(--muted); font-size:12px; text-align:center; padding:10px">No links added yet.</div>';
    return;
  }
  S.links.forEach(l => {
    const d = document.createElement('div');
    d.style.cssText = 'display:flex; justify-content:space-between; align-items:center; background:var(--navy); padding:8px 10px; border:1px solid rgba(255,255,255,0.05); border-radius:6px';
    d.innerHTML = `
      <a href="${l.url}" target="_blank" style="color:var(--gold); text-decoration:none; font-size:13px; font-weight:500; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1" title="${l.url}">${l.title}</a>
      <button class="btn-sec btn-del-link" data-id="${l.id}" style="padding:4px 8px; font-size:11px; margin-left:8px; flex-shrink:0">×</button>
    `;
    list.appendChild(d);
  });
  list.querySelectorAll('.btn-del-link').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const id = e.target.dataset.id;
      S.links = S.links.filter(x => x.id !== id);
      await dbSaveLinks(S.links);
      renderLinks();
    });
  });
}

init();
