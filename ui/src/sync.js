// ═══════════════════════════════════════════════
// SYNC — Real-time synchronization across tabs & devices
// ═══════════════════════════════════════════════
import { S } from './state.js';
import {
  db,
  dbLoad,
  dbLoadAnnCounts,
  dbLoadAnnotations,
  dbLoadDrawings,
  dbLoadFolderNotes,
  applyArchivedSubjectsList,
  applySubjectGroupNotesMap,
  applyCodalDefaultPdfsMap,
  applyCoreCodalsState,
  applySemestersState,
  dbGetSetting,
} from './db.js';
import { safeStorageGet, safeStorageSet } from './storage.js';

const TAB_ID = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
  ? crypto.randomUUID()
  : 'tab_' + Math.random().toString(36).slice(2) + '_' + Date.now().toString(36);

let _channel = null;
let _refreshTimer = null;
let _renderLibTimer = null;
let _annTimer = null;
let _notepadTimer = null;
let _colorCatTimer = null;

function _hasMeaningfulHtml(html) {
  if (!html || typeof html !== 'string') return false;
  const stripped = html.replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').trim();
  return stripped.length > 0 || /<img\b|<table\b/i.test(html);
}

function _stripFolderNotes(folders) {
  return (folders || []).map(f => {
    if (!f || !Object.prototype.hasOwnProperty.call(f, 'notes')) return f;
    const { notes: _omit, ...rest } = f;
    return rest;
  });
}

function _saveIncrementalLibSnapshot() {
  try {
    safeStorageSet('local_lib_snapshot', JSON.stringify({
      subjects: S.subjects || [],
      folders: _stripFolderNotes(S.folders),
      pdfs: S.pdfs || [],
      colorCats: S.colorCats || [],
      saved_at: Date.now(),
    }));
  } catch {}
}

function _scheduleIncrementalLibRender() {
  clearTimeout(_renderLibTimer);
  _renderLibTimer = setTimeout(async () => {
    try {
      _saveIncrementalLibSnapshot();
      const { renderLibrary } = await import('./library.js');
      renderLibrary();
    } catch (err) {
      console.error('[Sync] Incremental library render error', err);
    }
  }, 100);
}

export function broadcastSync(msg) {
  try {
    if (!_channel && typeof BroadcastChannel !== 'undefined') {
      _channel = new BroadcastChannel('legal_annotator_realtime');
    }
    if (_channel) {
      _channel.postMessage({ ...msg, senderId: TAB_ID, timestamp: Date.now() });
    }
  } catch (e) {
    console.warn('[Sync] broadcast failed', e);
  }
}

async function handleLibraryRefresh() {
  clearTimeout(_refreshTimer);
  _refreshTimer = setTimeout(async () => {
    try {
      await dbLoad();
      await dbLoadAnnCounts();
      const { renderLibrary } = await import('./library.js');
      renderLibrary();
      import('./colors.js').then(m => m.refreshColorCategoryUI?.()).catch(() => {});
    } catch (err) {
      console.error('[Sync] Library refresh error', err);
    }
  }, 100);
}

async function handleFolderNotesRefresh(folderId) {
  if (!folderId) return;
  const fdv = document.getElementById('folder-doc-viewer');
  const isViewerOpen = !!(fdv && fdv.style.display && fdv.style.display !== 'none' && S.activeFolderId === folderId);
  const existing = (S.folders || []).find(f => f.id === folderId);
  const isCached = !!(existing && existing.notes !== undefined);
  if (!isViewerOpen && !isCached) return;

  try {
    const notes = await dbLoadFolderNotes(folderId);
    if (isViewerOpen) {
      const ed = document.getElementById('folder-doc-editor');
      if (ed && document.activeElement !== ed) {
        ed.innerHTML = notes || '';
      }
    }
  } catch (err) {
    console.error('[Sync] Folder notes refresh error', err);
  }
}

function handleLibraryRowChange(table, payload) {
  const stateKey = table === 'subjects' ? 'subjects' : (table === 'folders' ? 'folders' : (table === 'pdf_files' ? 'pdfs' : null));
  if (!stateKey || !payload) {
    handleLibraryRefresh();
    return;
  }

  const ev = payload.eventType;
  const list = Array.isArray(S[stateKey]) ? [...S[stateKey]] : [];

  if (ev === 'DELETE') {
    const delId = payload.old?.id || payload.new?.id;
    if (!delId) {
      handleLibraryRefresh();
      return;
    }
    S[stateKey] = list.filter(item => item.id !== delId);
    if (table === 'folders' && S.folderNotesMap?.[delId]) {
      delete S.folderNotesMap[delId];
      safeStorageSet('local_folder_notes_map', JSON.stringify(S.folderNotesMap));
    }
    _scheduleIncrementalLibRender();
    return;
  }

  if (ev === 'INSERT' || ev === 'UPDATE') {
    const row = payload.new;
    if (!row || !row.id) {
      handleLibraryRefresh();
      return;
    }
    const idx = list.findIndex(item => item.id === row.id);
    const hasInsertFields = table === 'pdf_files'
      ? (row.name !== undefined && row.folder_id !== undefined)
      : (row.name !== undefined);

    if ((ev === 'INSERT' || idx < 0) && !hasInsertFields) {
      handleLibraryRefresh();
      return;
    }

    const existing = idx >= 0 ? list[idx] : null;
    const merged = existing ? { ...existing, ...row } : { ...row };

    if (table === 'folders') {
      if (row.notes === undefined && existing && existing.notes !== undefined) {
        merged.notes = existing.notes;
      } else if (row.notes !== undefined) {
        if (!S.folderNotesMap) S.folderNotesMap = {};
        if (_hasMeaningfulHtml(row.notes)) S.folderNotesMap[row.id] = true;
        else delete S.folderNotesMap[row.id];
        safeStorageSet('local_folder_notes_map', JSON.stringify(S.folderNotesMap));
        safeStorageSet('local_folder_notes_' + row.id, row.notes || '');
        const fdv = document.getElementById('folder-doc-viewer');
        if (fdv && fdv.style.display && fdv.style.display !== 'none' && S.activeFolderId === row.id) {
          const ed = document.getElementById('folder-doc-editor');
          if (ed && document.activeElement !== ed) {
            ed.innerHTML = row.notes || '';
          }
        }
      }
    }

    if (idx >= 0) list[idx] = merged;
    else list.push(merged);
    S[stateKey] = list;
    _scheduleIncrementalLibRender();
    return;
  }

  handleLibraryRefresh();
}

let _colorCatNeedsFullFetch = false;

function handleColorCategoriesRefresh(payload) {
  const ev = payload?.eventType;
  const row = ev === 'DELETE' ? (payload?.old || payload?.new) : payload?.new;
  const list = [...(S.colorCats || [])];
  const idx = row?.id ? list.findIndex(c => c.id === row.id) : -1;
  const canApplyIncrementally = Boolean(
    (ev === 'DELETE' && row?.id) ||
    (ev === 'INSERT' && row?.id && row.name !== undefined) ||
    (ev === 'UPDATE' && row?.id && (idx >= 0 || row.name !== undefined))
  );

  if (canApplyIncrementally) {
    if (ev === 'DELETE') {
      S.colorCats = list.filter(c => c.id !== row.id);
    } else {
      if (idx >= 0) list[idx] = { ...list[idx], ...row };
      else list.push(row);
      S.colorCats = list;
    }
  } else {
    _colorCatNeedsFullFetch = true;
  }

  clearTimeout(_colorCatTimer);
  _colorCatTimer = setTimeout(async () => {
    try {
      if (_colorCatNeedsFullFetch && db && db.from) {
        _colorCatNeedsFullFetch = false;
        const { data, error } = await db.from('color_categories').select('*').order('created_at');
        if (!error && Array.isArray(data)) S.colorCats = data;
      } else {
        _colorCatNeedsFullFetch = false;
      }

      try {
        const raw = safeStorageGet('local_lib_snapshot');
        const snap = raw ? JSON.parse(raw) : {};
        snap.colorCats = S.colorCats || [];
        snap.saved_at = Date.now();
        safeStorageSet('local_lib_snapshot', JSON.stringify(snap));
      } catch {}

      const { refreshColorCategoryUI } = await import('./colors.js');
      refreshColorCategoryUI?.();
    } catch (err) {
      console.error('[Sync] Color categories refresh error', err);
    }
  }, 100);
}

async function handleAnnotationsRefresh(pdfId) {
  if (!S.curPDF) return;
  const trueId = S.curPDF.linked_pdf_id || S.curPDF.id;
  if (pdfId && pdfId !== trueId) return;

  clearTimeout(_annTimer);
  _annTimer = setTimeout(async () => {
    try {
      await dbLoadAnnotations(trueId);
      await dbLoadDrawings(trueId);
      const { redrawAllAnnotations } = await import('./annotate.js');
      const { redrawAllDrawings }    = await import('./draw.js');
      redrawAllAnnotations();
      redrawAllDrawings();
    } catch (err) {
      console.error('[Sync] Annotations refresh error', err);
    }
  }, 150);
}

async function handleNotepadRefresh(pdfId) {
  if (!S.curPDF) return;
  const trueId = S.curPDF.linked_pdf_id || S.curPDF.id;
  if (pdfId && pdfId !== trueId) return;

  // Don't overwrite if notepad panel is not open
  const panel = document.getElementById('notepad-panel');
  if (!panel || !panel.classList.contains('open')) return;

  clearTimeout(_notepadTimer);
  _notepadTimer = setTimeout(async () => {
    try {
      const { dbLoadNotepad } = await import('./db.js');
      const { updateNotepadCacheFromRemote } = await import('./notepad.js');
      const { content, digest } = await dbLoadNotepad(trueId);
      const editor = document.getElementById('np-editor');
      const digestEditor = document.getElementById('np-digest-editor');
      // ANTI-WIPE GUARD: Don't overwrite non-empty editor content with empty remote data.
      const hasLocalContent = (editor && editor.innerHTML) || (digestEditor && digestEditor.innerHTML);
      if (!content && !digest && hasLocalContent) return;
      // Don't overwrite if user is actively typing in the editor
      if (editor && document.activeElement !== editor && content !== undefined) {
        editor.innerHTML = content || '';
      }
      if (digestEditor && document.activeElement !== digestEditor && digest !== undefined) {
        digestEditor.innerHTML = digest || '';
      }
      // Keep in-memory notepad cache fresh so PDF switching doesn't restore stale data
      updateNotepadCacheFromRemote(trueId, content, digest);
    } catch (err) {
      console.error('[Sync] Notepad refresh error', err);
    }
  }, 200);
}

function handleArchivedSubjectsRefresh(rawOrIds) {
  let ids = [];
  if (Array.isArray(rawOrIds)) {
    ids = rawOrIds;
  } else if (typeof rawOrIds === 'string' && rawOrIds.trim()) {
    try {
      const parsed = JSON.parse(rawOrIds);
      if (Array.isArray(parsed)) ids = parsed;
    } catch {
      return;
    }
  }
  applyArchivedSubjectsList(ids);
  import('./library.js').then(m => m.renderLibrary?.()).catch(() => {});
  import('./viewer.js').then(m => m.renderRecentPDFs?.()).catch(() => {});
  import('./schedule.js').then(m => m.renderEditableSchedule?.()).catch(() => {});
  import('./goodnotes-ui.js').then(m => m.renderStudyDesk?.()).catch(() => {});
  import('./annotate.js').then(m => { if (S.selAnn) m.renderAnnPanelBacklinks?.(S.selAnn); }).catch(() => {});
  try { window._refreshArchivedSubjectsUI?.(); } catch {}
}

function handleGroupNotesRefresh(rawOrMap) {
  applySubjectGroupNotesMap(rawOrMap ?? {});
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('la:group-notes-changed', { detail: { source: 'sync' } }));
  }
}

function handleCodalDefaultPdfsRefresh(rawOrMap) {
  if (!rawOrMap) return;
  applyCodalDefaultPdfsMap(rawOrMap);
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('la:codal-default-pdfs-changed', { detail: { source: 'sync' } }));
  }
  import('./library.js').then(m => m.renderLibrary?.()).catch(() => {});
  try { window._refreshSemesterUI?.(); } catch {}
}

function handleCoreCodalsRefresh(rawOrState) {
  if (!rawOrState) return;
  applyCoreCodalsState(rawOrState);
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('la:core-codals-changed', { detail: { source: 'sync' } }));
  }
  import('./library.js').then(m => m.renderLibrary?.()).catch(() => {});
  import('./goodnotes-ui.js').then(m => m.renderStudyDesk?.()).catch(() => {});
  try { window._refreshSemesterUI?.(); } catch {}
  try { window._refreshArchivedSubjectsUI?.(); } catch {}
}

function handleSemestersRefresh(rawOrState) {
  if (!rawOrState) return;
  applySemestersState(rawOrState);
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('la:semesters-changed', { detail: { source: 'sync' } }));
  }
  import('./library.js').then(m => m.renderLibrary?.()).catch(() => {});
  import('./goodnotes-ui.js').then(m => m.renderStudyDesk?.()).catch(() => {});
  import('./annotate.js').then(m => { if (S.selAnn) m.renderAnnPanelBacklinks?.(S.selAnn); }).catch(() => {});
  try { window._refreshSemesterUI?.(); } catch {}
  try { window._refreshArchivedSubjectsUI?.(); } catch {}
}

export function initRealtimeSync() {
  // 1. Cross-Tab Broadcast Channel (instant 0ms sync on same browser)
  if (typeof BroadcastChannel !== 'undefined') {
    _channel = new BroadcastChannel('legal_annotator_realtime');
    _channel.onmessage = (event) => {
      const data = event.data;
      if (!data || !data.type) return;
      if (data.senderId && data.senderId === TAB_ID) return;

      if (data.type === 'LIBRARY_CHANGED') {
        handleLibraryRefresh();
      } else if (data.type === 'FOLDER_NOTES_CHANGED') {
        handleFolderNotesRefresh(data.folderId);
      } else if (data.type === 'archived_subjects_changed') {
        handleArchivedSubjectsRefresh(Array.isArray(data.ids) ? data.ids : []);
      } else if (data.type === 'GROUP_NOTES_CHANGED') {
        handleGroupNotesRefresh(data.map || {});
      } else if (data.type === 'CODAL_DEFAULT_PDFS_CHANGED') {
        handleCodalDefaultPdfsRefresh(data.map || null);
      } else if (data.type === 'core_codals_changed') {
        handleCoreCodalsRefresh(data.state || null);
      } else if (data.type === 'semesters_changed') {
        handleSemestersRefresh(data.state || null);
      } else if (data.type === 'ANNOTATIONS_CHANGED') {
        handleAnnotationsRefresh(data.pdfId);
      } else if (data.type === 'NOTEPAD_CHANGED') {
        if (S.curPDF) {
          const trueId = S.curPDF.linked_pdf_id || S.curPDF.id;
          if (data.pdfId === trueId) {
            const editor = document.getElementById('np-editor');
            const digestEditor = document.getElementById('np-digest-editor');
            if (editor && document.activeElement !== editor && data.content !== undefined) {
              editor.innerHTML = data.content;
            }
            if (digestEditor && document.activeElement !== digestEditor && data.digest !== undefined) {
              digestEditor.innerHTML = data.digest;
            }
          }
        }
      }
    };
  }

  // 2. Supabase Postgres Realtime (cross-device live sync)
  try {
    if (db && db.channel) {
      db.channel('public:realtime_library')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'subjects' }, (payload) => handleLibraryRowChange('subjects', payload))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'folders' }, (payload) => handleLibraryRowChange('folders', payload))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'pdf_files' }, (payload) => handleLibraryRowChange('pdf_files', payload))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'color_categories' }, (payload) => handleColorCategoriesRefresh(payload))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'annotations' }, (payload) => {
          const pdfId = payload.new?.pdf_file_id || payload.old?.pdf_file_id;
          handleAnnotationsRefresh(pdfId);
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'drawings' }, (payload) => {
          const pdfId = payload.new?.pdf_file_id || payload.old?.pdf_file_id;
          handleAnnotationsRefresh(pdfId);
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'pdf_notes' }, (payload) => {
          const pdfId = payload.new?.pdf_id || payload.old?.pdf_id;
          handleNotepadRefresh(pdfId);
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'app_settings' }, async (payload) => {
          const key = payload.new?.key || payload.old?.key;
          if (!key) return;
          if (key === 'archived_subjects_v1') {
            if (payload.eventType === 'DELETE') {
              handleArchivedSubjectsRefresh([]);
            } else if (payload.new?.value !== undefined) {
              handleArchivedSubjectsRefresh(payload.new.value ?? '[]');
            } else {
              dbGetSetting('archived_subjects_v1').then(v => handleArchivedSubjectsRefresh(v ?? '[]')).catch(() => {});
            }
            return;
          }
          if (key === 'subject_group_notes_v1') {
            if (payload.eventType === 'DELETE') {
              handleGroupNotesRefresh({});
            } else if (payload.new?.value !== undefined) {
              handleGroupNotesRefresh(payload.new.value ?? '{}');
            } else {
              dbGetSetting('subject_group_notes_v1').then(v => handleGroupNotesRefresh(v ?? '{}')).catch(() => {});
            }
            return;
          }
          if (key === 'codal_default_pdfs_v1') {
            if (payload.eventType === 'DELETE') return;
            if (payload.new?.value !== undefined) {
              handleCodalDefaultPdfsRefresh(payload.new.value);
            } else {
              dbGetSetting('codal_default_pdfs_v1').then(v => { if (v) handleCodalDefaultPdfsRefresh(v); }).catch(() => {});
            }
            return;
          }
          if (key === 'core_codals_v1') {
            if (payload.eventType === 'DELETE') return;
            if (payload.new?.value !== undefined) {
              handleCoreCodalsRefresh(payload.new.value);
            } else {
              dbGetSetting('core_codals_v1').then(v => { if (v) handleCoreCodalsRefresh(v); }).catch(() => {});
            }
            return;
          }
          if (key === 'semesters_v1') {
            if (payload.eventType === 'DELETE') return;
            if (payload.new?.value !== undefined) {
              handleSemestersRefresh(payload.new.value);
            } else {
              dbGetSetting('semesters_v1').then(v => { if (v) handleSemestersRefresh(v); }).catch(() => {});
            }
            return;
          }
          if (key === 'gn_recent_reads_v3') {
            if (payload.eventType === 'DELETE') return;
            if (payload.new?.value !== undefined) {
              import('./goodnotes-ui.js').then(m => m.applyRemoteRecentReads?.(payload.new.value)).catch(() => {});
            } else {
              dbGetSetting('gn_recent_reads_v3')
                .then(v => {
                  if (v !== null && v !== undefined) {
                    import('./goodnotes-ui.js').then(m => m.applyRemoteRecentReads?.(v)).catch(() => {});
                  }
                })
                .catch(() => {});
            }
            return;
          }
          if (key.startsWith('folder_read_pos_')) {
            if (payload.eventType === 'DELETE' || !payload.new?.value) return;
            const folderId = key.slice('folder_read_pos_'.length);
            if (folderId) {
              try {
                const fdv = document.getElementById('folder-doc-viewer');
                const isViewerOpen = !!(fdv && fdv.style && fdv.style.display && fdv.style.display !== 'none' && S.activeFolderId === folderId);
                const ed = document.getElementById('folder-doc-editor');
                const isTyping = !!(ed && document.activeElement === ed);
                if (isViewerOpen && !isTyping) {
                  const { parseFolderReadPosPayload, restoreFolderScrollPosition } = await import('./ui.js');
                  const { safeStorageGet, safeStorageSet } = await import('./storage.js');
                  const localPos = parseFolderReadPosPayload(safeStorageGet('folder_read_pos_' + folderId));
                  const cloudPos = parseFolderReadPosPayload(payload.new.value);
                  if (cloudPos.updatedAt > (localPos.updatedAt || 0)) {
                    safeStorageSet('folder_read_pos_' + folderId, JSON.stringify(cloudPos));
                    restoreFolderScrollPosition(folderId, cloudPos, true);
                  }
                }
              } catch (err) {
                console.warn('[Sync] Realtime folder_read_pos update error', err);
              }
            }
            return;
          }
          if (!S.curPDF) {
            if (key === 'gn_open_tabs_v1') {
              import('./goodnotes-ui.js').then(m => m.renderDocTabs?.()).catch(() => {});
            }
            return;
          }
          const trueId = S.curPDF.linked_pdf_id || S.curPDF.id;
          if (key === 'read_pos_' + trueId && payload.new?.value) {
            try {
              const { parseReadPosPayload, scrollToPageAndRatio } = await import('./ui.js');
              const { safeStorageGet, safeStorageSet } = await import('./storage.js');
              const localRaw = safeStorageGet('read_pos_meta_' + trueId) || safeStorageGet('bookmark_' + trueId);
              const localPos = parseReadPosPayload(localRaw);
              const cloudPos = parseReadPosPayload(payload.new.value);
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
            } catch (err) {
              console.warn('[Sync] Realtime read_pos update error', err);
            }
          } else if (key === 'pdf_tags_v1_' + trueId) {
            import('./tags.js').then(m => m.loadTagsForPdf?.(trueId)).catch(() => {});
          } else if (key === 'gn_open_tabs_v1') {
            import('./goodnotes-ui.js').then(m => m.renderDocTabs?.()).catch(() => {});
          }
        })
        .subscribe();
    }
  } catch (err) {
    console.warn('[Sync] Supabase realtime subscription unavailable', err);
  }
}
