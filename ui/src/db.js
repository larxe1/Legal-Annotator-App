// ═══════════════════════════════════════════════
// DB — all Supabase interactions
// ═══════════════════════════════════════════════
import { S } from './state.js';
import {
  driveDeleteFile,
  driveResolveSubjectPath,
  driveResolveFolderPath,
  driveSyncPdfLocation,
  scheduleDriveOrganize,
} from './drive.js';
import { broadcastSync } from './sync.js';
import { safeDbWrite, enqueueAction } from './outbox.js';
import { safeStorageSet, safeStorageGet, safeStorageRemove, scheduleDebouncedLocalAnnsSave, isNetworkError } from './storage.js';
import { logNotepadDiagnostic } from './diag.js';
import {
  normalizeCoreCodals,
  normalizeSemestersState,
  computeArchivedSubjectIds,
  planArchiveTermToggle,
  planSubjectArchiveSync,
  planSafeDeletionReparents,
} from './semester-engine.js';

// Inline sync helpers (avoids circular dep with ui.js)
const _el = id => document.getElementById(id);
function syncSpin(m) { const d=_el('sdot'),t=_el('stxt'); if(d) d.className='sdot spin'; if(t) t.textContent=m||'Working…'; }
function syncOK(m)   { const d=_el('sdot'),t=_el('stxt'); if(d) d.className='sdot ok';   if(t) t.textContent=m||'Synced'; }
function syncErr(m)  { const d=_el('sdot'),t=_el('stxt'); if(d) d.className='sdot err';  if(t) t.textContent=m||'Error'; }

// Supabase client — loaded via CDN in index.html, available as window.supabase
const SURL = window.APP_CONFIG.SUPABASE_URL;
const SKEY = window.APP_CONFIG.SUPABASE_KEY;
export const db = supabase.createClient(SURL, SKEY);

const ARCHIVED_SUBJECTS_SETTING_KEY = 'archived_subjects_v1';
const GROUP_NOTES_SETTING_KEY = 'subject_group_notes_v1';
const CODAL_DEFAULT_PDFS_SETTING_KEY = 'codal_default_pdfs_v1';
const LOCAL_CODAL_DEFAULT_PDFS_KEY = 'local_codal_default_pdfs_v1';
export const CORE_CODALS_SETTING_KEY = 'core_codals_v1';
export const SEMESTERS_SETTING_KEY = 'semesters_v1';
const DEFAULT_PAGE_SYNC_COOLDOWN_MS = 10 * 60 * 1000;
const FOLDER_META_COLS = 'id, subject_id, name, folder_type, sort_order, created_at, parent_folder_id';
let _lastDefaultPageSyncAt = 0;
let _folderIdSeq = 0;

function _stripFolderNotesForSnapshot(folders) {
  return (folders || []).map(f => {
    if (!f || !Object.prototype.hasOwnProperty.call(f, 'notes')) return f;
    const { notes: _omit, ...rest } = f;
    return rest;
  });
}

/**
 * Fetch every row from a Supabase select query by paging in 1,000-row slices
 * so PostgREST's default max_rows=1000 never silently truncates large tables.
 * Callers should include a deterministic .order(...) on makeQuery().
 */
export async function dbFetchAll(makeQuery, pageSize = 1000) {
  const all = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await makeQuery().range(from, from + pageSize - 1);
    if (error) return { data: null, error };
    if (data && data.length) all.push(...data);
    if (!data || data.length < pageSize) break;
  }
  return { data: all, error: null };
}

/** Replace S.archivedSubjects from an array of IDs and cache to localStorage. */
export function applyArchivedSubjectsList(ids) {
  const cleanIds = Array.isArray(ids)
    ? [...new Set(ids.filter(id => typeof id === 'string' && id.trim()))]
    : [];
  S.archivedSubjects = new Set(cleanIds);
  safeStorageSet(ARCHIVED_SUBJECTS_SETTING_KEY, JSON.stringify(cleanIds));
  return S.archivedSubjects;
}

/** Archive or unarchive a subject non-destructively (persists to app_settings + localStorage + BroadcastChannel, synced with semesters_v1). */
export async function setSubjectArchived(subjId, archived) {
  if (!subjId || typeof subjId !== 'string') return false;
  const cleanId = subjId.trim();
  if (!cleanId) return false;
  if (!(S.archivedSubjects instanceof Set)) {
    S.archivedSubjects = new Set();
  }
  const plan = planSubjectArchiveSync({
    semestersState: S.semesters,
    currentArchivedIds: [...S.archivedSubjects],
    subjectId: cleanId,
    archived: Boolean(archived),
  });
  S.archivedSubjects = new Set(plan.archivedSubjectIds);
  S.semesters = plan.semestersState;
  safeStorageSet(ARCHIVED_SUBJECTS_SETTING_KEY, JSON.stringify(plan.archivedSubjectIds));
  safeStorageSet(SEMESTERS_SETTING_KEY, JSON.stringify(plan.semestersState));
  await dbSetSetting(ARCHIVED_SUBJECTS_SETTING_KEY, JSON.stringify(plan.archivedSubjectIds));
  await dbSetSetting(SEMESTERS_SETTING_KEY, JSON.stringify(plan.semestersState));
  broadcastSync({ type: 'archived_subjects_changed', ids: plan.archivedSubjectIds });
  broadcastSync({ type: 'semesters_changed', state: plan.semestersState });
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('la:semesters-changed', { detail: { source: 'local' } }));
  }
  return true;
}

function _normalizeGroupNotesMap(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { obj = {}; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [subjId, list] of Object.entries(obj)) {
    if (!subjId || typeof subjId !== 'string' || !Array.isArray(list)) continue;
    const seen = new Set();
    const cleanList = [];
    list.forEach((item, idx) => {
      if (!item || typeof item.id !== 'string') return;
      const id = item.id.trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      cleanList.push({
        id,
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : 'Untitled Google Doc',
        webViewLink: typeof item.webViewLink === 'string' && item.webViewLink.trim()
          ? item.webViewLink.trim()
          : `https://docs.google.com/document/d/${encodeURIComponent(id)}/edit`,
        modifiedTime: typeof item.modifiedTime === 'string' ? item.modifiedTime : '',
        addedAt: Number.isFinite(Number(item.addedAt)) ? Number(item.addedAt) : Date.now(),
        order: Number.isFinite(Number(item.order)) ? Number(item.order) : idx,
      });
    });
    cleanList.sort((a, b) => (a.order - b.order) || (a.addedAt - b.addedAt));
    if (cleanList.length) out[subjId] = cleanList;
  }
  return out;
}

/** Replace S.groupNotesBySubject from a raw map or JSON string and cache to localStorage. */
export function applySubjectGroupNotesMap(raw) {
  const cleanMap = _normalizeGroupNotesMap(raw);
  S.groupNotesBySubject = cleanMap;
  safeStorageSet(GROUP_NOTES_SETTING_KEY, JSON.stringify(cleanMap));
  return S.groupNotesBySubject;
}

/** Save subject -> linked Google Docs map to localStorage, app_settings, BroadcastChannel, and dispatch event. */
export async function dbSaveSubjectGroupNotes(map, { source = 'local' } = {}) {
  const cleanMap = applySubjectGroupNotesMap(map);
  await dbSetSetting(GROUP_NOTES_SETTING_KEY, JSON.stringify(cleanMap));
  broadcastSync({ type: 'GROUP_NOTES_CHANGED', map: cleanMap });
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('la:group-notes-changed', { detail: { source } }));
  }
  return cleanMap;
}

function _normalizeCodalDefaultPdfsIdMap(rawObj) {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(rawObj)) {
    if (typeof k !== 'string' || typeof v !== 'string') continue;
    const cleanKey = k.trim();
    const cleanVal = v.trim();
    if (cleanKey && cleanVal) out[cleanKey] = cleanVal;
  }
  return out;
}

function _normalizeCodalDefaultPdfsMap(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const rawTs = Number(obj.updatedAt);
  const updatedAt = Number.isFinite(rawTs) && rawTs >= 0 ? rawTs : 0;
  return {
    updatedAt,
    subjects: _normalizeCodalDefaultPdfsIdMap(obj.subjects),
    folders: _normalizeCodalDefaultPdfsIdMap(obj.folders),
  };
}

/** Normalize { updatedAt, subjects, folders }, apply timestamp-wins merge against S.codalDefaultPdfs, and cache locally. */
export function applyCodalDefaultPdfsMap(raw) {
  const cur = _normalizeCodalDefaultPdfsMap(S.codalDefaultPdfs) || { updatedAt: 0, subjects: {}, folders: {} };
  const incoming = _normalizeCodalDefaultPdfsMap(raw);
  if (!incoming) {
    S.codalDefaultPdfs = cur;
    return cur;
  }
  if (incoming.updatedAt < cur.updatedAt) {
    S.codalDefaultPdfs = cur;
    return cur;
  }
  if (
    incoming.updatedAt === 0 &&
    cur.updatedAt === 0 &&
    Object.keys(incoming.subjects).length === 0 &&
    Object.keys(incoming.folders).length === 0 &&
    (Object.keys(cur.subjects).length > 0 || Object.keys(cur.folders).length > 0)
  ) {
    S.codalDefaultPdfs = cur;
    return cur;
  }
  S.codalDefaultPdfs = incoming;
  safeStorageSet(LOCAL_CODAL_DEFAULT_PDFS_KEY, JSON.stringify(incoming));
  return incoming;
}

/** Normalize & apply codal default PDFs map, persist to localStorage + app_settings, and notify listeners. */
export async function dbSaveCodalDefaultPdfs(map, { source = 'local' } = {}) {
  const prevTs = Number(S.codalDefaultPdfs?.updatedAt) || 0;
  let parsed = map;
  if (typeof map === 'string') {
    try { parsed = JSON.parse(map); } catch { parsed = null; }
  }
  const candidate = (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
    ? { ...parsed }
    : { subjects: {}, folders: {} };
  const rawTs = Number(candidate.updatedAt);
  if (!Number.isFinite(rawTs) || rawTs <= prevTs) {
    candidate.updatedAt = Math.max(Date.now(), prevTs + 1);
  }
  const cleanMap = applyCodalDefaultPdfsMap(candidate);
  await dbSetSetting(CODAL_DEFAULT_PDFS_SETTING_KEY, JSON.stringify(cleanMap));
  broadcastSync({ type: 'CODAL_DEFAULT_PDFS_CHANGED', map: cleanMap });
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('la:codal-default-pdfs-changed', { detail: { source } }));
  }
  return cleanMap;
}

// ── Core Codals State (timestamp-wins merge) ──
function _canonicalPdfIdInDb(pdfOrId) {
  const startId = typeof pdfOrId === 'string'
    ? pdfOrId.trim()
    : (pdfOrId?.linked_pdf_id || pdfOrId?.id || '').trim();
  if (!startId) return '';
  const visited = new Set();
  let currId = startId;
  while (currId) {
    if (visited.has(currId)) return currId;
    visited.add(currId);
    const pdf = (S.pdfs || []).find(p => p && p.id === currId);
    if (!pdf || !pdf.linked_pdf_id) return currId;
    currId = String(pdf.linked_pdf_id).trim();
  }
  return startId;
}

export function applyCoreCodalsState(raw) {
  const cur = normalizeCoreCodals(S.coreCodals);
  const incoming = normalizeCoreCodals(raw);
  if (incoming.updatedAt < cur.updatedAt) {
    S.coreCodals = cur;
    return cur;
  }
  if (incoming.updatedAt === 0 && cur.updatedAt === 0 && incoming.pdfIds.length === 0 && cur.pdfIds.length > 0) {
    S.coreCodals = cur;
    return cur;
  }
  S.coreCodals = incoming;
  safeStorageSet(CORE_CODALS_SETTING_KEY, JSON.stringify(incoming));
  return incoming;
}

export async function dbSaveCoreCodals(next, { source = 'local' } = {}) {
  const prevTs = Number(S.coreCodals?.updatedAt) || 0;
  let parsed = next;
  if (typeof next === 'string') {
    try { parsed = JSON.parse(next); } catch { parsed = null; }
  }
  const candidate = (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
    ? { ...parsed }
    : { pdfIds: [] };
  const rawTs = Number(candidate.updatedAt);
  if (!Number.isFinite(rawTs) || rawTs <= prevTs) {
    candidate.updatedAt = Math.max(Date.now(), prevTs + 1);
  }
  const clean = applyCoreCodalsState(candidate);
  await dbSetSetting(CORE_CODALS_SETTING_KEY, JSON.stringify(clean));
  broadcastSync({ type: 'core_codals_changed', state: clean });
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('la:core-codals-changed', { detail: { source } }));
  }
  return clean;
}

export async function setCoreCodalPinned(pdfId, pinned) {
  const canonId = _canonicalPdfIdInDb(pdfId);
  if (!canonId) return normalizeCoreCodals(S.coreCodals);
  const cur = normalizeCoreCodals(S.coreCodals);
  const set = new Set(cur.pdfIds);
  if (pinned) {
    set.add(canonId);
  } else {
    set.delete(canonId);
  }
  return dbSaveCoreCodals({ updatedAt: Math.max(Date.now(), cur.updatedAt + 1), pdfIds: [...set] });
}

// ── Semesters State (timestamp-wins merge) ──
export function applySemestersState(raw) {
  const legacyIds = S.archivedSubjects instanceof Set ? [...S.archivedSubjects] : [];
  const cur = normalizeSemestersState(S.semesters, legacyIds);
  if (raw === null || raw === undefined) {
    S.semesters = cur;
    return cur;
  }
  const incoming = normalizeSemestersState(raw, legacyIds);
  if (incoming.updatedAt < cur.updatedAt) {
    S.semesters = cur;
    return cur;
  }
  if (
    incoming.updatedAt === 0 &&
    cur.updatedAt === 0 &&
    incoming.terms.length === 0 &&
    cur.terms.length > 0
  ) {
    S.semesters = cur;
    return cur;
  }
  S.semesters = incoming;
  safeStorageSet(SEMESTERS_SETTING_KEY, JSON.stringify(incoming));
  return incoming;
}

export async function dbSaveSemesters(next, { syncArchived = true, archivedSubjectIds = null, source = 'local' } = {}) {
  const prevTs = Number(S.semesters?.updatedAt) || 0;
  let parsed = next;
  if (typeof next === 'string') {
    try { parsed = JSON.parse(next); } catch { parsed = null; }
  }
  const candidate = (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
    ? { ...parsed }
    : { terms: [], activeTermId: null, coreCodalSubjectIds: [] };
  const rawTs = Number(candidate.updatedAt);
  if (!Number.isFinite(rawTs) || rawTs <= prevTs) {
    candidate.updatedAt = Math.max(Date.now(), prevTs + 1);
  }
  const clean = applySemestersState(candidate);
  await dbSetSetting(SEMESTERS_SETTING_KEY, JSON.stringify(clean));
  broadcastSync({ type: 'semesters_changed', state: clean });

  if (syncArchived) {
    const nextArchIds = Array.isArray(archivedSubjectIds)
      ? [...new Set(archivedSubjectIds.filter(id => typeof id === 'string' && id.trim()))]
      : computeArchivedSubjectIds(clean, S.archivedSubjects instanceof Set ? [...S.archivedSubjects] : []);
    applyArchivedSubjectsList(nextArchIds);
    await dbSetSetting(ARCHIVED_SUBJECTS_SETTING_KEY, JSON.stringify(nextArchIds));
    broadcastSync({ type: 'archived_subjects_changed', ids: nextArchIds });
  }

  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('la:semesters-changed', { detail: { source } }));
  }
  return clean;
}

export async function dbApplyStartNewSemester(planResult) {
  if (!planResult || typeof planResult !== 'object') return null;
  const saved = await dbSaveSemesters(planResult.semestersState, {
    syncArchived: true,
    archivedSubjectIds: Array.isArray(planResult.archivedSubjectIds) ? planResult.archivedSubjectIds : null,
    source: 'start_new_semester',
  });
  return {
    semestersState: saved,
    archivedSubjectIds: S.archivedSubjects instanceof Set ? [...S.archivedSubjects] : [],
  };
}

export async function dbSetTermArchived(termId, archived) {
  const plan = planArchiveTermToggle({
    semestersState: S.semesters,
    currentArchivedIds: S.archivedSubjects instanceof Set ? [...S.archivedSubjects] : [],
    termId,
    archived: Boolean(archived),
  });
  const saved = await dbSaveSemesters(plan.semestersState, {
    syncArchived: true,
    archivedSubjectIds: plan.archivedSubjectIds,
    source: 'term_toggle',
  });
  return {
    semestersState: saved,
    archivedSubjectIds: S.archivedSubjects instanceof Set ? [...S.archivedSubjects] : [],
  };
}

// ── Load all library data (with offline local snapshot restore) ──
export async function dbLoad(retries = 3, opts = {}) {
  const includeFolderNotes = !!opts?.includeFolderNotes;
  syncSpin(retries < 3 ? `Retrying load... (${3 - retries})` : 'Loading…');
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('OFFLINE');
    const folderCols = includeFolderNotes ? '*' : FOLDER_META_COLS;
    const [s, f, p, c, arch, gnotes, codalDefs, coreCodalsRes, semestersRes] = await Promise.all([
      dbFetchAll(() => db.from('subjects').select('*').order('created_at').order('id')),
      dbFetchAll(() => db.from('folders').select(folderCols).order('sort_order').order('created_at').order('id')),
      dbFetchAll(() => db.from('pdf_files').select('*').order('created_at').order('id')),
      dbFetchAll(() => db.from('color_categories').select('*').order('created_at').order('id')),
      db.from('app_settings').select('value').eq('key', ARCHIVED_SUBJECTS_SETTING_KEY).maybeSingle().then(r => r, err => ({ error: err })),
      db.from('app_settings').select('value').eq('key', GROUP_NOTES_SETTING_KEY).maybeSingle().then(r => r, err => ({ error: err })),
      db.from('app_settings').select('value').eq('key', CODAL_DEFAULT_PDFS_SETTING_KEY).maybeSingle().then(r => r, err => ({ error: err })),
      db.from('app_settings').select('value').eq('key', CORE_CODALS_SETTING_KEY).maybeSingle().then(r => r, err => ({ error: err })),
      db.from('app_settings').select('value').eq('key', SEMESTERS_SETTING_KEY).maybeSingle().then(r => r, err => ({ error: err })),
    ]);
    const firstErr = s.error || f.error || p.error || c.error;
    if (firstErr) {
      const errTable = s.error ? 'subjects' : (f.error ? 'folders' : (p.error ? 'pdf_files' : 'color_categories'));
      const dbErr = new Error(`Supabase query on "${errTable}" failed: ${firstErr.message}`);
      dbErr.code = firstErr.code || 'PGRST';
      dbErr.details = firstErr.details || firstErr.hint || '';
      throw dbErr;
    }
    const prevFolderNotes = new Map();
    if (!includeFolderNotes) {
      for (const prev of (S.folders || [])) {
        if (prev && prev.id && prev.notes !== undefined) {
          prevFolderNotes.set(prev.id, prev.notes);
        }
      }
    }
    const remoteFolders = (f.data || []).map(rf => {
      if (!includeFolderNotes && rf && rf.notes === undefined && prevFolderNotes.has(rf.id)) {
        return { ...rf, notes: prevFolderNotes.get(rf.id) };
      }
      return rf;
    });
    const localPendingFolds = (S.folders || []).filter(lf =>
      !remoteFolders.some(rf => rf.id === lf.id) &&
      (Date.now() - (lf._created_locally_at || 0) < 60000)
    );
    const remotePdfs = p.data || [];
    const localPendingPdfs = (S.pdfs || []).filter(lp =>
      !remotePdfs.some(rp => rp.id === lp.id) &&
      (Date.now() - (lp._created_locally_at || 0) < 60000)
    );
    S.subjects   = s.data || [];
    S.folders    = [...remoteFolders, ...localPendingFolds];
    S.pdfs       = [...remotePdfs, ...localPendingPdfs];
    S.colorCats  = c.data || [];

    if (arch && !arch.error && arch.data && typeof arch.data.value === 'string') {
      try {
        const parsedArch = JSON.parse(arch.data.value);
        if (Array.isArray(parsedArch)) applyArchivedSubjectsList(parsedArch);
      } catch {}
    }
    if (gnotes && !gnotes.error && gnotes.data && typeof gnotes.data.value === 'string') {
      try {
        applySubjectGroupNotesMap(gnotes.data.value);
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('la:group-notes-changed', { detail: { source: 'sync' } }));
        }
      } catch {}
    }
    if (codalDefs && !codalDefs.error && codalDefs.data && typeof codalDefs.data.value === 'string') {
      try {
        const prevUpdatedAt = Number(S.codalDefaultPdfs?.updatedAt) || 0;
        const merged = applyCodalDefaultPdfsMap(codalDefs.data.value);
        if (
          merged.updatedAt > prevUpdatedAt &&
          typeof window !== 'undefined' &&
          typeof window.dispatchEvent === 'function' &&
          typeof CustomEvent === 'function'
        ) {
          window.dispatchEvent(new CustomEvent('la:codal-default-pdfs-changed', { detail: { source: 'sync' } }));
        }
      } catch {}
    }
    if (coreCodalsRes && !coreCodalsRes.error && coreCodalsRes.data && typeof coreCodalsRes.data.value === 'string') {
      try {
        const prevUpdatedAt = Number(S.coreCodals?.updatedAt) || 0;
        const merged = applyCoreCodalsState(coreCodalsRes.data.value);
        if (
          merged.updatedAt > prevUpdatedAt &&
          typeof window !== 'undefined' &&
          typeof window.dispatchEvent === 'function' &&
          typeof CustomEvent === 'function'
        ) {
          window.dispatchEvent(new CustomEvent('la:core-codals-changed', { detail: { source: 'sync' } }));
        }
      } catch {}
    }
    if (semestersRes && !semestersRes.error && semestersRes.data && typeof semestersRes.data.value === 'string') {
      try {
        const prevUpdatedAt = Number(S.semesters?.updatedAt) || 0;
        const merged = applySemestersState(semestersRes.data.value);
        if (
          merged.updatedAt > prevUpdatedAt &&
          typeof window !== 'undefined' &&
          typeof window.dispatchEvent === 'function' &&
          typeof CustomEvent === 'function'
        ) {
          window.dispatchEvent(new CustomEvent('la:semesters-changed', { detail: { source: 'sync' } }));
        }
      } catch {}
    }
    
    // Sanitize circular references caused by drag-and-drop bug
    for (const folder of S.folders) {
      if (!folder.parent_folder_id) continue;
      let curr = folder.parent_folder_id;
      let isCycle = false;
      const seen = new Set([folder.id]);
      while (curr) {
        if (seen.has(curr)) { isCycle = true; break; }
        seen.add(curr);
        const par = S.folders.find(x => x.id === curr);
        curr = par ? par.parent_folder_id : null;
      }
      if (isCycle) {
        console.warn('Fixed circular folder reference:', folder.name);
        folder.parent_folder_id = null;
        db.from('folders').update({ parent_folder_id: null }).eq('id', folder.id).then();
      }
    }

    // Save snapshot to local disk for offline startup (strip folder notes to keep snapshot lean)
    safeStorageSet('local_lib_snapshot', JSON.stringify({
      subjects: S.subjects,
      folders: _stripFolderNotesForSnapshot(S.folders),
      pdfs: S.pdfs,
      colorCats: S.colorCats,
      saved_at: Date.now()
    }));

    // In background, sync cloud default pages into local cache (with 10-minute cooldown)
    const now = Date.now();
    if (now - _lastDefaultPageSyncAt >= DEFAULT_PAGE_SYNC_COOLDOWN_MS) {
      _lastDefaultPageSyncAt = now;
      db.from('app_settings').select('key, value').like('key', 'default_page_%').then(({ data }) => {
        if (data) {
          data.forEach(row => {
            if (row.value) safeStorageSet(row.key, row.value);
          });
        }
      }).catch(() => {});
    }

    syncOK('DB Sync Active');
  } catch (e) {
    // No internet: skip the retry loop (it only delays startup) and go straight
    // to the local copy of the library.
    const offline = isNetworkError(e) || isNetworkError(e?.details);
    if (retries > 0 && !(offline && safeStorageGet('local_lib_snapshot'))) {
      await new Promise(r => setTimeout(r, 1500));
      return dbLoad(retries - 1, opts);
    }

    if (!offline) import('./ui.js').then(m => m.recordError(e, 'Database Load'));

    // Fallback: Restore from local snapshot if device is offline
    const snapStr = safeStorageGet('local_lib_snapshot');
    if (snapStr) {
      try {
        const snap = JSON.parse(snapStr);
        const prevFolderNotes = new Map();
        for (const prev of (S.folders || [])) {
          if (prev && prev.id && prev.notes !== undefined) {
            prevFolderNotes.set(prev.id, prev.notes);
          }
        }
        S.subjects   = snap.subjects  || [];
        S.folders    = (snap.folders || []).map(sf => (
          sf && sf.notes === undefined && prevFolderNotes.has(sf.id)
            ? { ...sf, notes: prevFolderNotes.get(sf.id) }
            : sf
        ));
        S.pdfs       = snap.pdfs      || [];
        S.colorCats  = snap.colorCats || [];
        try {
          const rawArch = safeStorageGet(ARCHIVED_SUBJECTS_SETTING_KEY);
          if (rawArch) {
            const parsedArch = JSON.parse(rawArch);
            if (Array.isArray(parsedArch)) applyArchivedSubjectsList(parsedArch);
          }
          const rawGn = safeStorageGet(GROUP_NOTES_SETTING_KEY);
          if (rawGn) applySubjectGroupNotesMap(rawGn);
          const rawCodalDefs = safeStorageGet(LOCAL_CODAL_DEFAULT_PDFS_KEY);
          if (rawCodalDefs) applyCodalDefaultPdfsMap(rawCodalDefs);
          const rawCoreCodals = safeStorageGet(CORE_CODALS_SETTING_KEY);
          if (rawCoreCodals) applyCoreCodalsState(rawCoreCodals);
          const rawSemesters = safeStorageGet(SEMESTERS_SETTING_KEY);
          if (rawSemesters) applySemestersState(rawSemesters);
        } catch {}
        syncOK(navigator.onLine ? 'Local Cache (DB Sync Error)' : 'Offline Mode (Local Cache)');
        console.log('[DB] Restored library from local offline snapshot');
        return;
      } catch {}
    }

    const errCode = e?.code ? ` [${e.code}]` : '';
    syncErr(`Connection failed${errCode}`);
    throw e; // re-throw so init() can handle it (Bug #12 fix)
  }
}

// ── Annotation counts & Case Digest presence (for library badges) ──
function _hasMeaningfulDigest(html) {
  if (!html || typeof html !== 'string') return false;
  const stripped = html.replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').trim();
  return stripped.length > 0 || /<img\b|<table\b/i.test(html);
}

export async function dbLoadAnnCounts() {
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('OFFLINE');
    const rpcRes = await db.rpc('get_library_badges');
    const rawPayload = Array.isArray(rpcRes?.data) ? rpcRes.data[0] : rpcRes?.data;
    if (!rpcRes?.error && rawPayload && typeof rawPayload === 'object') {
      const nextCounts = {};
      if (rawPayload.ann_counts && typeof rawPayload.ann_counts === 'object') {
        for (const [pdfId, count] of Object.entries(rawPayload.ann_counts)) {
          const n = Number(count);
          if (pdfId && n > 0) nextCounts[pdfId] = n;
        }
      }
      const nextDigests = {};
      if (Array.isArray(rawPayload.digest_ids)) {
        for (const pdfId of rawPayload.digest_ids) {
          if (pdfId) nextDigests[pdfId] = true;
        }
      }
      const nextFolderNotes = {};
      if (Array.isArray(rawPayload.folder_note_ids)) {
        for (const folderId of rawPayload.folder_note_ids) {
          if (folderId) nextFolderNotes[folderId] = true;
        }
      }
      S.annCounts = nextCounts;
      S.digestMap = nextDigests;
      S.folderNotesMap = nextFolderNotes;
      safeStorageSet('local_ann_counts', JSON.stringify(S.annCounts));
      safeStorageSet('local_digest_map', JSON.stringify(S.digestMap));
      safeStorageSet('local_folder_notes_map', JSON.stringify(S.folderNotesMap));
      return;
    }

    // Legacy fallback if get_library_badges RPC errors or is unavailable
    const [annRes, notesRes, foldRes] = await Promise.all([
      dbFetchAll(() => db.from('annotations').select('pdf_file_id').order('id')),
      dbFetchAll(() => db.from('pdf_notes').select('pdf_id, digest').not('digest', 'is', null).neq('digest', '').order('pdf_id')),
      dbFetchAll(() => db.from('folders').select('id, notes').not('notes', 'is', null).neq('notes', '').order('id')),
    ]);
    if (annRes.error || notesRes.error) throw annRes.error || notesRes.error;
    if (annRes.data) {
      S.annCounts = {};
      for (const row of annRes.data) {
        S.annCounts[row.pdf_file_id] = (S.annCounts[row.pdf_file_id] || 0) + 1;
      }
      safeStorageSet('local_ann_counts', JSON.stringify(S.annCounts));
    }
    if (notesRes.data) {
      S.digestMap = {};
      for (const row of notesRes.data) {
        if (row.pdf_id && _hasMeaningfulDigest(row.digest)) {
          S.digestMap[row.pdf_id] = true;
        }
      }
      safeStorageSet('local_digest_map', JSON.stringify(S.digestMap));
    }
    if (!foldRes.error && foldRes.data) {
      S.folderNotesMap = {};
      for (const row of foldRes.data) {
        if (row.id && _hasMeaningfulDigest(row.notes)) {
          S.folderNotesMap[row.id] = true;
        }
      }
      safeStorageSet('local_folder_notes_map', JSON.stringify(S.folderNotesMap));
    }
  } catch {
    try {
      S.annCounts = JSON.parse(safeStorageGet('local_ann_counts', '{}') || '{}');
    } catch {}
    try {
      S.digestMap = JSON.parse(safeStorageGet('local_digest_map', '{}') || '{}');
    } catch {}
    try {
      S.folderNotesMap = JSON.parse(safeStorageGet('local_folder_notes_map', '{}') || '{}');
    } catch {}
  }
}

// ── Subjects ──
export async function dbCreateSubject(name, hex_color) {
  const id = 'subj_' + Date.now();
  await safeDbWrite(db, 'subjects', 'upsert', { id, name, hex_color });
  S.subjects.push({ id, name, hex_color });
  broadcastSync({ type: 'LIBRARY_CHANGED' });
  driveResolveSubjectPath(id).catch(() => {});
  return id;
}

export async function dbRenameSubject(id, name) {
  await safeDbWrite(db, 'subjects', 'update', { name }, { id });
  const subj = S.subjects.find(s => s.id === id);
  if (subj) subj.name = name;
  broadcastSync({ type: 'LIBRARY_CHANGED' });
  scheduleDriveOrganize(600);
}

// ── Modular Helper: Safely purge a single PDF and its related records ──
export async function purgePdfData(pdfId, driveFileId = null) {
  if (!pdfId || typeof pdfId !== 'string' || !pdfId.trim()) {
    console.warn('[DB] purgePdfData: Skipped invalid or empty pdfId');
    return;
  }

  const cleanId = pdfId.trim();

  // 1. Delete annotation notes specifically attached to this PDF's annotations
  try {
    const { data: anns } = await db.from('annotations').select('id').eq('pdf_file_id', cleanId);
    const annIds = (anns || []).map(a => a.id).filter(Boolean);
    for (const aId of annIds) {
      await safeDbWrite(db, 'annotation_notes', 'delete', null, { annotation_id: aId });
    }
  } catch (err) {
    console.warn(`[DB] Error fetching annotations during purge for ${cleanId}:`, err);
  }

  // 2. Delete all records strictly matching this specific PDF ID
  await safeDbWrite(db, 'annotations', 'delete', null, { pdf_file_id: cleanId });
  await safeDbWrite(db, 'drawings', 'delete', null, { pdf_file_id: cleanId });
  await safeDbWrite(db, 'pdf_bookmarks', 'delete', null, { pdf_file_id: cleanId });
  await safeDbWrite(db, 'pdf_notes', 'delete', null, { pdf_id: cleanId });
  await safeDbWrite(db, 'codal_amendments', 'delete', null, { pdf_file_id: cleanId });
  await safeDbWrite(db, 'pdf_files', 'delete', null, { id: cleanId });
  await safeDbWrite(db, 'app_settings', 'delete', null, { key: 'pdf_tags_v1_' + cleanId });

  // 3. Clear local storage cache keys for this PDF
  safeStorageRemove('local_anns_' + cleanId);
  safeStorageRemove('local_bms_' + cleanId);
  safeStorageRemove('local_draws_' + cleanId);
  safeStorageRemove('local_drawings_' + cleanId);
  safeStorageRemove('local_notepad_' + cleanId);
  safeStorageRemove('local_digest_' + cleanId);
  safeStorageRemove('local_amendments_' + cleanId);
  safeStorageRemove('local_pdf_tags_v1_' + cleanId);

  // 3b. Evict in-memory amendment cache and IndexedDB text index (skip for shortcuts so surviving master cache stays intact)
  const isShortcut = Boolean((S.pdfs || []).find(p => p && p.id === cleanId)?.linked_pdf_id);
  if (!isShortcut) {
    try {
      await import('./codal-amendments.js').then(m => m.evictCodalAmendmentsCache?.(cleanId)).catch(() => {});
    } catch {}
    try {
      await import('./pdfcache.js').then(m => m.deleteCachedPdfTextIndex?.(cleanId)).catch(() => {});
    } catch {}
  }

  // 3c. Prune deleted PDF ID from Core Codals and Default Reference PDFs
  try {
    const curCore = normalizeCoreCodals(S.coreCodals);
    if (curCore.pdfIds.includes(cleanId)) {
      await dbSaveCoreCodals({
        updatedAt: Math.max(Date.now(), curCore.updatedAt + 1),
        pdfIds: curCore.pdfIds.filter(id => id !== cleanId),
      }, { source: 'purge' });
    }
  } catch {}
  try {
    const curDefs = _normalizeCodalDefaultPdfsMap(S.codalDefaultPdfs);
    if (curDefs) {
      let defsChanged = false;
      const nextSubjs = {};
      for (const [k, v] of Object.entries(curDefs.subjects)) {
        if (v === cleanId) defsChanged = true;
        else nextSubjs[k] = v;
      }
      const nextFolds = {};
      for (const [k, v] of Object.entries(curDefs.folders)) {
        if (v === cleanId) defsChanged = true;
        else nextFolds[k] = v;
      }
      if (defsChanged) {
        await dbSaveCodalDefaultPdfs({
          updatedAt: Math.max(Date.now(), curDefs.updatedAt + 1),
          subjects: nextSubjs,
          folders: nextFolds,
        }, { source: 'purge' });
      }
    }
  } catch {}

  // 4. If Google Drive file ID is provided, clean up Drive & local PDF file cache
  if (driveFileId) {
    try {
      await driveDeleteFile(driveFileId);
    } catch (e) {
      console.error(`[DB] Drive deletion error for ${cleanId}:`, e);
    }
  }
}

async function _executeSafeDeletionReparents(reparents) {
  const reparentedShortcutIds = new Set();
  for (const rep of (reparents || [])) {
    const master = rep.masterPdf;
    const survivor = rep.survivorShortcut;
    if (!master || !survivor) continue;
    await safeDbWrite(db, 'pdf_files', 'update', {
      folder_id: rep.newFolderId,
      sort_order: rep.newSortOrder,
      name: rep.newName,
    }, { id: master.id });
    await safeDbWrite(db, 'pdf_files', 'delete', null, { id: survivor.id });
    const memMaster = S.pdfs.find(p => p.id === master.id);
    if (memMaster) {
      memMaster.folder_id = rep.newFolderId;
      memMaster.sort_order = rep.newSortOrder;
      memMaster.name = rep.newName;
    }
    if (S.curPDF && S.curPDF.id === survivor.id) {
      S.curPDF = memMaster || { ...master, folder_id: rep.newFolderId, sort_order: rep.newSortOrder, name: rep.newName };
    }
    S.pdfs = S.pdfs.filter(p => p.id !== survivor.id);
    reparentedShortcutIds.add(survivor.id);
    driveSyncPdfLocation(memMaster || { ...master, folder_id: rep.newFolderId, sort_order: rep.newSortOrder, name: rep.newName }).catch(() => {});
  }
  return reparentedShortcutIds;
}

export async function dbDelSubject(id) {
  if (!id || typeof id !== 'string') return;
  const cleanId = id.trim();

  // Get all folder IDs under this subject
  const fids = S.folders.filter(f => f.subject_id === cleanId).map(f => f.id);
  // Get all PDFs under those folders
  const pdfsToDelete = S.pdfs.filter(p => fids.includes(p.folder_id));

  // Reparent masters that still have surviving shortcuts outside this subject
  const plan = planSafeDeletionReparents({
    deletingPdfIds: pdfsToDelete.map(p => p.id),
    allPdfs: S.pdfs,
  });
  const reparentedShortcutIds = await _executeSafeDeletionReparents(plan.reparents);

  // Purge non-reparented shortcuts (never touches their master)
  for (const scId of plan.shortcutIdsToDelete) {
    if (!reparentedShortcutIds.has(scId)) {
      await purgePdfData(scId, null);
    }
  }

  // Only purge master PDFs with zero surviving shortcuts
  const allDeletingIds = new Set([...plan.safeToPurgePdfIds, ...plan.shortcutIdsToDelete]);
  for (const pid of plan.safeToPurgePdfIds) {
    const pdf = S.pdfs.find(p => p.id === pid);
    const stillUsedOutside = pdf?.drive_file_id && S.pdfs.some(
      other => !allDeletingIds.has(other.id) && other.drive_file_id === pdf.drive_file_id
    );
    await purgePdfData(pid, (!pdf?.linked_pdf_id && pdf?.drive_file_id && !stillUsedOutside) ? pdf.drive_file_id : null);
  }

  // Delete child folders and the subject itself
  for (const fid of fids) {
    await safeDbWrite(db, 'folders', 'delete', null, { id: fid });
  }
  await safeDbWrite(db, 'subjects', 'delete', null, { id: cleanId });

  S.pdfs     = S.pdfs.filter(p => !allDeletingIds.has(p.id));
  S.folders  = S.folders.filter(f => f.subject_id !== cleanId);
  S.subjects = S.subjects.filter(x => x.id !== cleanId);
  if (S.folderNotesMap) {
    let mapChanged = false;
    for (const fid of fids) {
      if (S.folderNotesMap[fid]) {
        delete S.folderNotesMap[fid];
        mapChanged = true;
      }
    }
    if (mapChanged) safeStorageSet('local_folder_notes_map', JSON.stringify(S.folderNotesMap));
  }

  // Prune deleted subject & its folders from S.semesters and S.codalDefaultPdfs
  try {
    const curSem = normalizeSemestersState(S.semesters);
    let semChanged = false;
    const nextTerms = curSem.terms.map(t => {
      if (t.subjectIds.includes(cleanId)) {
        semChanged = true;
        return { ...t, subjectIds: t.subjectIds.filter(sid => sid !== cleanId) };
      }
      return t;
    });
    const nextCoreSubjs = curSem.coreCodalSubjectIds.filter(sid => sid !== cleanId);
    if (nextCoreSubjs.length !== curSem.coreCodalSubjectIds.length) semChanged = true;
    const wasArchived = S.archivedSubjects instanceof Set && S.archivedSubjects.has(cleanId);
    if (semChanged || wasArchived) {
      const nextArch = (S.archivedSubjects instanceof Set ? [...S.archivedSubjects] : []).filter(sid => sid !== cleanId);
      await dbSaveSemesters({
        ...curSem,
        updatedAt: Math.max(Date.now(), curSem.updatedAt + 1),
        terms: nextTerms,
        coreCodalSubjectIds: nextCoreSubjs,
      }, { syncArchived: true, archivedSubjectIds: nextArch, source: 'delete_subject' });
    }
  } catch {}
  try {
    const curDefs = _normalizeCodalDefaultPdfsMap(S.codalDefaultPdfs);
    if (curDefs) {
      let defsChanged = false;
      const nextSubjs = { ...curDefs.subjects };
      if (Object.prototype.hasOwnProperty.call(nextSubjs, cleanId)) {
        delete nextSubjs[cleanId];
        defsChanged = true;
      }
      const nextFolds = { ...curDefs.folders };
      for (const fid of fids) {
        if (Object.prototype.hasOwnProperty.call(nextFolds, fid)) {
          delete nextFolds[fid];
          defsChanged = true;
        }
      }
      if (defsChanged) {
        await dbSaveCodalDefaultPdfs({
          updatedAt: Math.max(Date.now(), curDefs.updatedAt + 1),
          subjects: nextSubjs,
          folders: nextFolds,
        }, { source: 'delete_subject' });
      }
    }
  } catch {}

  broadcastSync({ type: 'LIBRARY_CHANGED' });
  scheduleDriveOrganize(600);
}

// ── Folders ──
export async function dbCreateFolder(subject_id, name, folder_type = 'custom', parent_folder_id = null, opts = {}) {
  if (!subject_id && parent_folder_id) {
    const par = S.folders.find(f => f.id === parent_folder_id);
    if (par) subject_id = par.subject_id;
  }
  const id = 'fold_' + Date.now() + '_' + (++_folderIdSeq) + '_' + Math.random().toString(36).slice(2, 6);
  
  const sibFolds = S.folders.filter(f => f.parent_folder_id === parent_folder_id && f.subject_id === subject_id);
  const sibPdfs = parent_folder_id ? S.pdfs.filter(p => p.folder_id === parent_folder_id) : [];
  const m1 = sibFolds.reduce((max, f) => Math.max(max, f.sort_order || 0), -1);
  const m2 = sibPdfs.reduce((max, p) => Math.max(max, p.sort_order || 0), -1);
  const sort_order = Math.max(m1, m2) + 1;

  const rec = { id, subject_id, name, folder_type, sort_order, parent_folder_id, _created_locally_at: Date.now() };
  S.folders.push(rec);

  // Save snapshot immediately so reload / dbLoad doesn't lose it
  try {
    const snap = JSON.parse(safeStorageGet('local_lib_snapshot', '{}') || '{}');
    snap.folders = _stripFolderNotesForSnapshot(S.folders);
    safeStorageSet('local_lib_snapshot', JSON.stringify(snap));
  } catch {}

  const dbPayload = { id, subject_id, name, folder_type, sort_order };
  if (parent_folder_id) dbPayload.parent_folder_id = parent_folder_id;

  try {
    await safeDbWrite(db, 'folders', 'upsert', dbPayload);
  } catch (err) {
    console.warn('[dbCreateFolder] safeDbWrite error:', err);
  }

  broadcastSync({ type: 'LIBRARY_CHANGED' });
  if (!opts?.skipDriveSync) {
    driveResolveFolderPath(id).catch(() => {});
  }
  return id;
}

export async function dbRenameFolder(id, name) {
  await safeDbWrite(db, 'folders', 'update', { name }, { id });
  const fold = S.folders.find(f => f.id === id);
  if (fold) fold.name = name;
  broadcastSync({ type: 'LIBRARY_CHANGED' });
  scheduleDriveOrganize(600);
}

export async function dbReorderFolder(id, sort_order) {
  await safeDbWrite(db, 'folders', 'update', { sort_order }, { id });
  const fold = S.folders.find(f => f.id === id);
  if (fold) fold.sort_order = sort_order;
  broadcastSync({ type: 'LIBRARY_CHANGED' });
}

const _folderNotesWriteGen = new Map();

export async function dbLoadFolderNotes(folderId, { onlyIfUnloaded = false } = {}) {
  if (!folderId) return '';
  const initialFold = (S.folders || []).find(f => f.id === folderId);
  if (onlyIfUnloaded && initialFold && initialFold.notes !== undefined) {
    return initialFold.notes || '';
  }
  const startGen = _folderNotesWriteGen.get(folderId) || 0;
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('OFFLINE');
    const { data, error } = await db.from('folders').select('notes').eq('id', folderId).maybeSingle();
    if (error) throw error;
    const notes = data?.notes ?? '';
    const fold = (S.folders || []).find(f => f.id === folderId);
    const currentGen = _folderNotesWriteGen.get(folderId) || 0;
    if ((onlyIfUnloaded && fold && fold.notes !== undefined) || currentGen !== startGen) {
      if (fold && fold.notes !== undefined) return fold.notes || '';
      return safeStorageGet('local_folder_notes_' + folderId, '') || '';
    }
    if (fold) fold.notes = notes;
    if (!S.folderNotesMap) S.folderNotesMap = {};
    if (_hasMeaningfulDigest(notes)) {
      S.folderNotesMap[folderId] = true;
    } else {
      delete S.folderNotesMap[folderId];
    }
    safeStorageSet('local_folder_notes_map', JSON.stringify(S.folderNotesMap));
    safeStorageSet('local_folder_notes_' + folderId, notes);
    return notes;
  } catch {
    const fold = (S.folders || []).find(f => f.id === folderId);
    const local = safeStorageGet('local_folder_notes_' + folderId, '') || '';
    if (fold && fold.notes !== undefined) return fold.notes || '';
    return local;
  }
}

export async function dbUpdateFolderNotes(id, notes) {
  _folderNotesWriteGen.set(id, (_folderNotesWriteGen.get(id) || 0) + 1);
  safeStorageSet('local_folder_notes_' + id, notes ?? '');
  await safeDbWrite(db, 'folders', 'update', { notes }, { id });
  const fold = S.folders.find(f => f.id === id);
  if (fold) fold.notes = notes;
  if (!S.folderNotesMap) S.folderNotesMap = {};
  if (_hasMeaningfulDigest(notes)) {
    S.folderNotesMap[id] = true;
  } else {
    delete S.folderNotesMap[id];
  }
  safeStorageSet('local_folder_notes_map', JSON.stringify(S.folderNotesMap));
  broadcastSync({ type: 'FOLDER_NOTES_CHANGED', folderId: id });
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('la:folder-notes-updated', { detail: { folderId: id, notes } }));
  }
}

export async function dbDelFolder(id) {
  if (!id || typeof id !== 'string') return;
  const cleanId = id.trim();

  // Recursively collect all descendant folder IDs
  function collectFolderIds(foldId) {
    const children = S.folders.filter(f => f.parent_folder_id === foldId).map(f => f.id);
    return [foldId, ...children.flatMap(collectFolderIds)];
  }
  const allFoldIds = collectFolderIds(cleanId);
  const pdfsToDelete = S.pdfs.filter(p => allFoldIds.includes(p.folder_id));

  // Reparent masters that still have surviving shortcuts outside this folder subtree
  const plan = planSafeDeletionReparents({
    deletingPdfIds: pdfsToDelete.map(p => p.id),
    allPdfs: S.pdfs,
  });
  const reparentedShortcutIds = await _executeSafeDeletionReparents(plan.reparents);

  // Purge non-reparented shortcuts (never touches their master)
  for (const scId of plan.shortcutIdsToDelete) {
    if (!reparentedShortcutIds.has(scId)) {
      await purgePdfData(scId, null);
    }
  }

  // Only purge master PDFs with zero surviving shortcuts
  const allDeletingIds = new Set([...plan.safeToPurgePdfIds, ...plan.shortcutIdsToDelete]);
  for (const pid of plan.safeToPurgePdfIds) {
    const pdf = S.pdfs.find(p => p.id === pid);
    const stillUsedOutside = pdf?.drive_file_id && S.pdfs.some(
      other => !allDeletingIds.has(other.id) && other.drive_file_id === pdf.drive_file_id
    );
    await purgePdfData(pid, (!pdf?.linked_pdf_id && pdf?.drive_file_id && !stillUsedOutside) ? pdf.drive_file_id : null);
  }

  // Delete all descendant folders (deepest first) + self
  for (const fid of allFoldIds) {
    await safeDbWrite(db, 'folders', 'delete', null, { id: fid });
  }

  S.pdfs    = S.pdfs.filter(p => !allDeletingIds.has(p.id) && !allFoldIds.includes(p.folder_id));
  S.folders = S.folders.filter(f => !allFoldIds.includes(f.id));
  if (S.folderNotesMap) {
    let mapChanged = false;
    for (const fid of allFoldIds) {
      if (S.folderNotesMap[fid]) {
        delete S.folderNotesMap[fid];
        mapChanged = true;
      }
    }
    if (mapChanged) {
      safeStorageSet('local_folder_notes_map', JSON.stringify(S.folderNotesMap));
    }
  }
  try {
    const curDefs = _normalizeCodalDefaultPdfsMap(S.codalDefaultPdfs);
    if (curDefs) {
      let defsChanged = false;
      const nextFolds = { ...curDefs.folders };
      for (const fid of allFoldIds) {
        if (Object.prototype.hasOwnProperty.call(nextFolds, fid)) {
          delete nextFolds[fid];
          defsChanged = true;
        }
      }
      if (defsChanged) {
        await dbSaveCodalDefaultPdfs({
          updatedAt: Math.max(Date.now(), curDefs.updatedAt + 1),
          subjects: curDefs.subjects,
          folders: nextFolds,
        }, { source: 'delete_folder' });
      }
    }
  } catch {}
  broadcastSync({ type: 'LIBRARY_CHANGED' });
  scheduleDriveOrganize(600);
}

// ── PDFs (using Google Drive file ID instead of Supabase storage) ──
export async function dbRegisterPDF(folder_id, name, drive_file_id, linked_pdf_id = null) {
  const id = 'pdf_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  
  const folder = S.folders.find(f => f.id === folder_id);
  const subject_id = folder ? folder.subject_id : null;
  const sibFolds = S.folders.filter(f => f.parent_folder_id === folder_id && f.subject_id === subject_id);
  const sibPdfs = S.pdfs.filter(p => p.folder_id === folder_id);
  const m1 = sibFolds.reduce((max, f) => Math.max(max, f.sort_order || 0), -1);
  const m2 = sibPdfs.reduce((max, p) => Math.max(max, p.sort_order || 0), -1);
  const sort_order = Math.max(m1, m2) + 1;

  const dbPayload = { id, folder_id, name, drive_file_id, linked_pdf_id, storage_path: '', sort_order };
  const rec = { ...dbPayload, _created_locally_at: Date.now() };
  S.pdfs.push(rec);
  try {
    const snap = JSON.parse(safeStorageGet('local_lib_snapshot', '{}') || '{}');
    snap.pdfs = S.pdfs;
    safeStorageSet('local_lib_snapshot', JSON.stringify(snap));
  } catch {}
  await safeDbWrite(db, 'pdf_files', 'upsert', dbPayload);
  broadcastSync({ type: 'LIBRARY_CHANGED' });
  if (linked_pdf_id) {
    driveSyncPdfLocation(rec).catch(() => {});
  }
  return rec;
}

export async function dbRenamePDF(id, name) {
  await safeDbWrite(db, 'pdf_files', 'update', { name }, { id });
  const pdf = S.pdfs.find(p => p.id === id);
  if (pdf) {
    pdf.name = name;
    driveSyncPdfLocation(pdf).catch(() => {});
  }
  broadcastSync({ type: 'LIBRARY_CHANGED' });
}

export async function dbMovePDF(id, folder_id) {
  await safeDbWrite(db, 'pdf_files', 'update', { folder_id }, { id });
  const p = S.pdfs.find(x => x.id === id);
  if (p) {
    p.folder_id = folder_id;
    driveSyncPdfLocation(p).catch(() => {});
    scheduleDriveOrganize(1200);
  }
  broadcastSync({ type: 'LIBRARY_CHANGED' });
}

export async function dbMoveFolder(id, parent_folder_id, subject_id) {
  await safeDbWrite(db, 'folders', 'update', { parent_folder_id, subject_id }, { id });
  const f = S.folders.find(x => x.id === id);
  if (f) {
    f.parent_folder_id = parent_folder_id;
    f.subject_id = subject_id;

    // Also propagate subject_id to any nested subfolders inside this folder
    const propagateSubj = (parentId) => {
      for (const child of S.folders) {
        if (child.parent_folder_id === parentId && child.subject_id !== subject_id) {
          child.subject_id = subject_id;
          safeDbWrite(db, 'folders', 'update', { subject_id }, { id: child.id }).catch(() => {});
          propagateSubj(child.id);
        }
      }
    };
    if (subject_id) propagateSubj(id);
  }
  broadcastSync({ type: 'LIBRARY_CHANGED' });
  scheduleDriveOrganize(800);
}

export async function dbReorderPDF(id, sort_order) {
  await safeDbWrite(db, 'pdf_files', 'update', { sort_order }, { id });
  const p = S.pdfs.find(x => x.id === id);
  if (p) p.sort_order = sort_order;
  broadcastSync({ type: 'LIBRARY_CHANGED' });
}

export async function dbDelPDF(id) {
  if (!id || typeof id !== 'string') return;
  const cleanId = id.trim();
  const target = S.pdfs.find(p => p.id === cleanId);

  // Also remove any shortcuts that point to this master PDF
  const linkedShortcuts = S.pdfs.filter(p => p.linked_pdf_id === cleanId);
  for (const sc of linkedShortcuts) {
    await purgePdfData(sc.id, null);
  }

  await purgePdfData(cleanId, (!target?.linked_pdf_id && target?.drive_file_id) ? target.drive_file_id : null);

  // Remove from memory
  S.pdfs = S.pdfs.filter(p => p.id !== cleanId && p.linked_pdf_id !== cleanId);
  broadcastSync({ type: 'LIBRARY_CHANGED' });
  scheduleDriveOrganize(800);
}

// ── Offline fallback for per-PDF data ──
// When the cloud can't be reached, use this device's local copy first, then
// the Offline Study download (offline.js). Never overwrite local data with an
// empty result just because the network is down.
async function _loadOfflineCopy(pfid, localKey, field, emptyVal) {
  const raw = safeStorageGet(localKey);
  if (raw) {
    try { return JSON.parse(raw); } catch {}
  }
  try {
    const { getOfflineRecord } = await import('./offline.js');
    const rec = await getOfflineRecord(pfid);
    if (rec && rec[field] != null) return rec[field];
  } catch {}
  return emptyVal;
}

// ── Annotations ──
export async function dbLoadAnnotations(pfid) {
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('OFFLINE');
    const { data: anns, error: annErr } = await db
      .from('annotations').select('*')
      .eq('pdf_file_id', pfid).order('created_at');
    if (annErr) throw annErr;
    const ids = (anns || []).map(a => a.id);
    let notes = [];
    if (ids.length) {
      const { data: nd, error: noteErr } = await db
        .from('annotation_notes').select('*')
        .in('annotation_id', ids).order('order_index');
      if (noteErr) throw noteErr;
      notes = nd || [];
    }
    S.annotations = (anns || []).map(a => ({
      ...a,
      notes: notes.filter(n => n.annotation_id === a.id),
    }));
    const annsJson = JSON.stringify(S.annotations);
    if (annsJson.length > 1500000) {
      safeStorageRemove('local_anns_' + pfid);
      import('./offline.js')
        .then(m => m.putOfflineRecord?.(pfid, { annotations: S.annotations }))
        .catch(() => {});
    } else {
      safeStorageSet('local_anns_' + pfid, annsJson, S.annotations);
    }
  } catch {
    S.annotations = await _loadOfflineCopy(pfid, 'local_anns_' + pfid, 'annotations', []);
    if (!Array.isArray(S.annotations)) S.annotations = [];
    console.log(`[DB] Restored annotations for ${pfid} from local/offline copy`);
  }
}

export async function dbCreateAnnotation(ann, opts = {}) {
  const annRec = {
    id: ann.id,
    pdf_file_id: ann.pdf_file_id,
    page: ann.page,
    rects: ann.rects,
    highlighted_text: ann.highlighted_text,
    hex_color: ann.hex_color,
    highlight_mode: ann.highlight_mode,
  };
  await safeDbWrite(db, 'annotations', 'upsert', annRec);
  const pdfId = ann.pdf_file_id;
  scheduleDebouncedLocalAnnsSave(pdfId, () => S.annotations);
  if (!opts?.skipBroadcast) {
    broadcastSync({ type: 'ANNOTATIONS_CHANGED', pdfId });
  }
}

export async function dbUpdateAnnColor(id, hex_color) {
  await safeDbWrite(db, 'annotations', 'update', { hex_color }, { id });
  broadcastSync({ type: 'ANNOTATIONS_CHANGED' });
}

export async function dbDelAnnotation(id) {
  await safeDbWrite(db, 'annotation_notes', 'delete', null, { annotation_id: id });
  await safeDbWrite(db, 'annotations', 'delete', null, { id });
  S.annotations = S.annotations.filter(a => a.id !== id);
  if (S.currentPdfId) {
    const pdfId = S.currentPdfId;
    scheduleDebouncedLocalAnnsSave(pdfId, () => S.annotations);
  }
  broadcastSync({ type: 'ANNOTATIONS_CHANGED' });
}

// ── Custom Bookmarks (TOC) ──
export async function dbLoadBookmarks(pfid) {
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('OFFLINE');
    const { data, error } = await db.from('pdf_bookmarks').select('*').eq('pdf_file_id', pfid).order('page');
    if (error) throw error;
    S.bookmarks = data || [];
    safeStorageSet('local_bms_' + pfid, JSON.stringify(S.bookmarks));
  } catch {
    S.bookmarks = await _loadOfflineCopy(pfid, 'local_bms_' + pfid, 'bookmarks', []);
    if (!Array.isArray(S.bookmarks)) S.bookmarks = [];
  }
}

export async function dbCreateBookmark(pfid, page, title, level = 0) {
  const id = 'bm_' + Date.now();
  const bm = { id, pdf_file_id: pfid, page, title, level };
  await safeDbWrite(db, 'pdf_bookmarks', 'upsert', bm);
  S.bookmarks.push(bm);
  S.bookmarks.sort((a, b) => a.page - b.page);
  safeStorageSet('local_bms_' + pfid, JSON.stringify(S.bookmarks));
  broadcastSync({ type: 'ANNOTATIONS_CHANGED', pdfId: pfid });
  return bm;
}

export async function dbDelBookmark(id) {
  await safeDbWrite(db, 'pdf_bookmarks', 'delete', null, { id });
  S.bookmarks = S.bookmarks.filter(b => b.id !== id);
  if (S.currentPdfId) {
    safeStorageSet('local_bms_' + S.currentPdfId, JSON.stringify(S.bookmarks));
  }
  broadcastSync({ type: 'ANNOTATIONS_CHANGED' });
}

export async function dbClearAllBookmarks(pfid) {
  // Delete all bookmarks for this PDF one-by-one (safeDbWrite handles offline queuing)
  const toDelete = [...S.bookmarks];
  for (const bm of toDelete) {
    await safeDbWrite(db, 'pdf_bookmarks', 'delete', null, { id: bm.id });
  }
  S.bookmarks = [];
  safeStorageSet('local_bms_' + pfid, '[]');
  broadcastSync({ type: 'ANNOTATIONS_CHANGED', pdfId: pfid });
}

// ── Notes ──
let _noteIdSeq = 0;

export function broadcastAnnotationsChanged(pdfId = null) {
  broadcastSync(pdfId ? { type: 'ANNOTATIONS_CHANGED', pdfId } : { type: 'ANNOTATIONS_CHANGED' });
}

export async function dbCreateNote(annotation_id, note_html, order_index, opts = {}) {
  const id = 'note_' + Date.now() + '_' + (++_noteIdSeq).toString(36) + Math.random().toString(36).slice(2, 5);
  const noteRec = { id, annotation_id, note_html, order_index };
  await safeDbWrite(db, 'annotation_notes', 'upsert', noteRec);
  if (!opts?.skipBroadcast) {
    broadcastSync({ type: 'ANNOTATIONS_CHANGED' });
  }
  return noteRec;
}

export async function dbUpdateNote(id, note_html) {
  await safeDbWrite(db, 'annotation_notes', 'update', { note_html }, { id });
  broadcastSync({ type: 'ANNOTATIONS_CHANGED' });
}

export async function dbDelNote(id) {
  await safeDbWrite(db, 'annotation_notes', 'delete', null, { id });
  broadcastSync({ type: 'ANNOTATIONS_CHANGED' });
}

// ── Drawings ──
export async function dbLoadDrawings(pfid) {
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('OFFLINE');
    const { data, error } = await db.from('drawings').select('*').eq('pdf_file_id', pfid);
    if (error) throw error;
    S.drawData = {};
    for (const d of data || []) S.drawData[d.page] = d.strokes || [];
    safeStorageSet('local_draws_' + pfid, JSON.stringify(S.drawData));
  } catch {
    S.drawData = await _loadOfflineCopy(pfid, 'local_draws_' + pfid, 'drawings', {});
    if (!S.drawData || typeof S.drawData !== 'object') S.drawData = {};
  }
}

export async function dbSaveDrawings(pfid, page, strokes) {
  const id = `draw_${pfid}_${page}`;
  const drawObj = {
    id, pdf_file_id: pfid, page, strokes,
    updated_at: new Date().toISOString(),
  };
  await safeDbWrite(db, 'drawings', 'upsert', drawObj);
  safeStorageSet('local_draws_' + pfid, JSON.stringify(S.drawData));
  broadcastSync({ type: 'ANNOTATIONS_CHANGED', pdfId: pfid });
}

// ── Color Categories ──
function _normalizeColorHex(val) {
  if (typeof val !== 'string') return null;
  const s = val.trim().toLowerCase();
  if (!s) return null;
  const m6 = s.match(/^#?([0-9a-f]{6})$/);
  if (m6) return '#' + m6[1];
  const m3 = s.match(/^#?([0-9a-f]{3})$/);
  if (m3) return '#' + m3[1].split('').map(ch => ch + ch).join('');
  const mRgb = s.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)$/);
  if (mRgb) {
    const hex = [mRgb[1], mRgb[2], mRgb[3]].map(n => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, '0')).join('');
    return '#' + hex;
  }
  return null;
}

function _syncLocalSnapshotColors() {
  try {
    const raw = safeStorageGet('local_lib_snapshot');
    const snap = raw ? JSON.parse(raw) : {};
    snap.colorCats = S.colorCats || [];
    snap.saved_at = Date.now();
    safeStorageSet('local_lib_snapshot', JSON.stringify(snap));
  } catch {}
}

function _assertColorCatWriteResult(writeResult, fallbackMessage) {
  if (writeResult && writeResult.ok === false && !writeResult.offline && !writeResult.queued) {
    throw writeResult.error || new Error(fallbackMessage);
  }
}

export async function dbCreateColorCat(name, hex_color) {
  const id = 'cc_' + Date.now();
  const cleanName = String(name || '').trim() || 'Color';
  const cleanHex = _normalizeColorHex(hex_color) || '#c9a84c';
  const cat = { id, name: cleanName, hex_color: cleanHex };
  const writeResult = await safeDbWrite(db, 'color_categories', 'upsert', cat);
  _assertColorCatWriteResult(writeResult, 'Failed to create color category');
  if (!Array.isArray(S.colorCats)) S.colorCats = [];
  S.colorCats.push(cat);
  _syncLocalSnapshotColors();
  broadcastSync({ type: 'LIBRARY_CHANGED' });
  return cat;
}

export async function dbUpdateColorCat(id, name, hex_color) {
  const cleanId = id == null ? '' : String(id).trim();
  const cleanName = name == null ? '' : String(name).trim();
  if (!cleanId || !cleanName) {
    throw new Error('dbUpdateColorCat requires non-empty id and name');
  }
  const list = Array.isArray(S.colorCats) ? S.colorCats : (S.colorCats = []);
  const idx = list.findIndex(c => String(c.id) === cleanId);
  const existing = idx >= 0 ? list[idx] : null;
  const targetId = existing ? existing.id : cleanId;
  const cleanHex = _normalizeColorHex(hex_color) || _normalizeColorHex(existing?.hex_color) || '#c9a84c';
  const payload = { name: cleanName, hex_color: cleanHex };
  const writeResult = await safeDbWrite(db, 'color_categories', 'update', payload, { id: targetId });
  _assertColorCatWriteResult(writeResult, 'Failed to update color category');
  const updated = { ...(existing || { id: targetId }), ...payload };
  if (idx >= 0) list[idx] = updated;
  else list.push(updated);
  _syncLocalSnapshotColors();
  broadcastSync({ type: 'LIBRARY_CHANGED' });
  return updated;
}

export async function dbDelColorCat(id) {
  const cleanId = id == null ? '' : String(id).trim();
  const existing = Array.isArray(S.colorCats) ? S.colorCats.find(c => String(c.id) === cleanId) : null;
  const targetId = existing ? existing.id : id;
  const writeResult = await safeDbWrite(db, 'color_categories', 'delete', null, { id: targetId });
  _assertColorCatWriteResult(writeResult, 'Failed to delete color category');
  S.colorCats = (S.colorCats || []).filter(c => String(c.id) !== cleanId);
  _syncLocalSnapshotColors();
  broadcastSync({ type: 'LIBRARY_CHANGED' });
}

// ── PDF Notepad & Case Digest ──
export async function dbLoadNotepad(pdf_id) {
  if (!pdf_id) {
    logNotepadDiagnostic(pdf_id, 'LOAD', 'ERR', 'ERR_NO_PDF_ID', 'Load aborted: missing pdf_id');
    return {
      content: '', digest: '',
      cloudContent: '', cloudDigest: '', cloudExists: false, cloudOk: false,
      code: 'ERR_NO_PDF_ID', status: 'ERR', source: 'none',
    };
  }
  const truePdfId = S.pdfs?.find(p => p.id === pdf_id)?.linked_pdf_id || pdf_id;
  let content = '';
  let digest = '';
  let cloudContent = '';
  let cloudDigest = '';
  let cloudExists = false;
  let cloudOk = false;
  let source = 'none';
  let diagCode = '200_OK';
  let diagStatus = 'OK';

  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('OFFLINE');
    let { data, error } = await db.from('pdf_notes').select('content, digest').eq('pdf_id', truePdfId).maybeSingle();
    
    // If not found or empty on truePdfId, and truePdfId differs from pdf_id, check alias ID
    if (!error && (!data || (!data.content && !data.digest)) && truePdfId !== pdf_id) {
      try {
        const alt = await db.from('pdf_notes').select('content, digest').eq('pdf_id', pdf_id).maybeSingle();
        if (alt.data && (alt.data.content || alt.data.digest)) {
          data = alt.data;
        }
      } catch {}
    }

    if (error) {
      diagCode = error.code || 'ERR_SELECT';
      diagStatus = 'WARN';
      logNotepadDiagnostic(truePdfId, 'LOAD', 'WARN', diagCode, `Supabase select error: ${error.message} (${diagCode}). Retrying without digest column.`, { error });
      
      // Fallback in case 'digest' column is not created in Supabase yet
      let fallback = await db.from('pdf_notes').select('content').eq('pdf_id', truePdfId).maybeSingle();
      if (!fallback.error && (!fallback.data || !fallback.data.content) && truePdfId !== pdf_id) {
        const altFb = await db.from('pdf_notes').select('content').eq('pdf_id', pdf_id).maybeSingle();
        if (altFb.data?.content) fallback = altFb;
      }
      if (!fallback.error && fallback.data) {
        content = fallback.data.content || '';
        cloudContent = content;
        cloudExists = true;
        cloudOk = true;
        source = 'cloud';
        diagCode = 'WARN_NO_DIGEST_COL';
        logNotepadDiagnostic(truePdfId, 'LOAD', 'WARN', 'WARN_NO_DIGEST_COL', `Loaded content only (${content.length} chars) from Supabase. "digest" column does not exist in DB table.`, { contentLen: content.length });
      } else if (!fallback.error) {
        cloudOk = true;
        cloudExists = false;
      } else if (fallback.error) {
        diagCode = fallback.error.code || 'ERR_FALLBACK_FAIL';
        diagStatus = 'ERR';
        logNotepadDiagnostic(truePdfId, 'LOAD', 'ERR', diagCode, `Fallback select also failed: ${fallback.error.message}`, { error: fallback.error });
      }
    } else if (data) {
      content = data.content || '';
      digest = data.digest || '';
      cloudContent = content;
      cloudDigest = digest;
      cloudExists = true;
      cloudOk = true;
      source = 'cloud';
      logNotepadDiagnostic(truePdfId, 'LOAD', 'OK', '200_OK', `Successfully loaded from Supabase (Notes: ${content.length} chars, Digest: ${digest.length} chars) ← row ${truePdfId} "${S.pdfs?.find(p => p.id === pdf_id)?.name || ''}"`, { contentLen: content.length, digestLen: digest.length });
    } else {
      cloudOk = true;
      cloudExists = false;
      logNotepadDiagnostic(truePdfId, 'LOAD', 'OK', '200_EMPTY', `Supabase has no existing row for PDF ${truePdfId}. Checking local cache.`);
    }
  } catch (err) {
    diagCode = !navigator.onLine ? 'ERR_OFFLINE' : (err?.code || 'ERR_NETWORK');
    diagStatus = 'ERR';
    logNotepadDiagnostic(truePdfId, 'LOAD', 'ERR', diagCode, `Exception during Supabase load: ${err?.message || String(err)}`, { error: String(err) });
  }

  // Fallback to local storage if cloud returned empty or missing
  const localC = safeStorageGet('local_notepad_' + truePdfId, '') || (truePdfId !== pdf_id ? safeStorageGet('local_notepad_' + pdf_id, '') : '') || '';
  const localD = safeStorageGet('local_digest_'  + truePdfId, '') || (truePdfId !== pdf_id ? safeStorageGet('local_digest_'  + pdf_id, '') : '') || '';

  // If cloud returned empty or errored, check if local storage has valid notes
  if (!content && localC) {
    content = localC;
    source = (source === 'none' || source === 'cloud') ? 'local' : source;
    logNotepadDiagnostic(truePdfId, 'LOAD', 'INFO', 'INFO_LOCAL_NOTES', `Restored notes from local storage (${content.length} chars)`);
  }
  if (!digest && localD) {
    digest = localD;
    source = (source === 'none' || source === 'cloud') ? 'local' : source;
    logNotepadDiagnostic(truePdfId, 'LOAD', 'INFO', 'INFO_LOCAL_DIGEST', `Restored digest from local storage (${digest.length} chars)`);
  }

  // Cloud unreachable and nothing on this device's local cache → use the
  // Offline Study download (offline.js), if this case was downloaded.
  if (!cloudOk && (!content || !digest)) {
    try {
      const { getOfflineRecord } = await import('./offline.js');
      const rec = (await getOfflineRecord(truePdfId)) || (truePdfId !== pdf_id ? await getOfflineRecord(pdf_id) : null);
      if (rec) {
        if (!content && rec.content) content = rec.content;
        if (!digest && rec.digest) digest = rec.digest;
        if (rec.content || rec.digest) {
          source = 'offline';
          logNotepadDiagnostic(truePdfId, 'LOAD', 'INFO', 'INFO_OFFLINE_COPY', `Loaded from Offline Study download (Notes: ${content.length} chars, Digest: ${digest.length} chars)`);
        }
      }
    } catch {}
  }

  // Fallback to history snapshot (both IndexedDB and localStorage) if still empty
  if (!content && !digest) {
    try {
      const { getNotepadHistoryIDB } = await import('./pdfcache.js');
      let hist = await getNotepadHistoryIDB(truePdfId);
      if ((!Array.isArray(hist) || hist.length === 0) && truePdfId !== pdf_id) {
        hist = await getNotepadHistoryIDB(pdf_id);
      }
      if (!Array.isArray(hist) || hist.length === 0) {
        hist = JSON.parse(safeStorageGet('notepad_history_' + truePdfId, '[]') || '[]');
        if ((!Array.isArray(hist) || hist.length === 0) && truePdfId !== pdf_id) {
          hist = JSON.parse(safeStorageGet('notepad_history_' + pdf_id, '[]') || '[]');
        }
      }
      if (Array.isArray(hist) && hist.length > 0) {
        // Find latest snapshot with actual content
        for (let i = hist.length - 1; i >= 0; i--) {
          const snap = hist[i];
          if (snap && (snap.content || snap.digest)) {
            content = snap.content || '';
            digest = snap.digest || '';
            source = 'snapshot';
            logNotepadDiagnostic(truePdfId, 'LOAD', 'INFO', 'INFO_SNAPSHOT_RESTORE', `Automatically recovered from snapshot history (Notes: ${content.length} chars, Digest: ${digest.length} chars)`);
            break;
          }
        }
      }
    } catch (e) {
      console.warn('[dbLoadNotepad] Snapshot recovery error:', e);
    }
  }

  // Only update local cache if we have content or if local was already empty
  if (content || digest || (!localC && !localD)) {
    safeStorageSet('local_notepad_' + truePdfId, content);
    safeStorageSet('local_digest_' + truePdfId, digest);
    if (truePdfId !== pdf_id) {
      safeStorageSet('local_notepad_' + pdf_id, content);
      safeStorageSet('local_digest_' + pdf_id, digest);
    }
  }

  return {
    content,
    digest,
    cloudContent,
    cloudDigest,
    cloudExists,
    cloudOk,
    code: diagCode,
    status: diagStatus,
    source,
  };
}

// ── Read the RAW cloud row for a notepad (no local fallback, no side effects) ──
// Used by sync verification to find out what Supabase ACTUALLY holds.
// Returns { ok:true, exists:boolean, content, digest, digestKnown } or { ok:false, error }.
export async function dbFetchCloudNotepadRaw(pdf_id) {
  if (!pdf_id) return { ok: false, error: 'Missing pdf_id' };
  const truePdfId = S.pdfs?.find(p => p.id === pdf_id)?.linked_pdf_id || pdf_id;
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('OFFLINE');
    let { data, error } = await db.from('pdf_notes').select('content, digest').eq('pdf_id', truePdfId).maybeSingle();
    if (!error && (!data || (!data.content && !data.digest)) && truePdfId !== pdf_id) {
      try {
        const alt = await db.from('pdf_notes').select('content, digest').eq('pdf_id', pdf_id).maybeSingle();
        if (alt.data && (alt.data.content || alt.data.digest)) {
          data = alt.data;
        }
      } catch {}
    }
    if (error) {
      // Maybe the digest column is missing — retry content only
      let fb = await db.from('pdf_notes').select('content').eq('pdf_id', truePdfId).maybeSingle();
      if (!fb.error && (!fb.data || !fb.data.content) && truePdfId !== pdf_id) {
        const altFb = await db.from('pdf_notes').select('content').eq('pdf_id', pdf_id).maybeSingle();
        if (altFb.data?.content) fb = altFb;
      }
      if (fb.error) return { ok: false, error: fb.error.message || String(fb.error) };
      return { ok: true, exists: !!fb.data, content: fb.data?.content || '', digest: '', digestKnown: false };
    }
    return { ok: true, exists: !!data, content: data?.content || '', digest: data?.digest || '', digestKnown: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

// ── Fetch lightweight SHA-256 + length hashes for pdf_notes rows via RPC ──
// Accepts a single pdfId string or an array of pdfIds; resolves linked_pdf_id aliases.
// Returns { ok: true, rows: Map<pdfId, { exists, content_len, content_sha256, digest_len, digest_sha256, updated_at }> }
// or { ok: false, error }.
export async function dbFetchCloudNotepadHashes(pdfIds) {
  const inputList = Array.isArray(pdfIds) ? pdfIds : (pdfIds ? [pdfIds] : []);
  const cleanInputs = [...new Set(inputList.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))];
  if (!cleanInputs.length) {
    return { ok: true, rows: new Map() };
  }

  const queryIdsSet = new Set();
  const aliasToCanonical = new Map();
  for (const id of cleanInputs) {
    const pdf = S.pdfs?.find(p => p.id === id);
    const canonical = pdf?.linked_pdf_id || id;
    queryIdsSet.add(canonical);
    aliasToCanonical.set(id, canonical);
    if (canonical !== id) {
      queryIdsSet.add(id);
    }
  }

  const allQueryIds = [...queryIdsSet];
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('OFFLINE');
    const rows = new Map();
    const CHUNK = 500;
    for (let i = 0; i < allQueryIds.length; i += CHUNK) {
      const p_pdf_ids = allQueryIds.slice(i, i + CHUNK);
      const { data, error } = await db.rpc('get_pdf_note_hashes', { p_pdf_ids });
      if (error) {
        return { ok: false, error: error.message || String(error) };
      }
      if (Array.isArray(data)) {
        for (const r of data) {
          if (!r || !r.pdf_id) continue;
          rows.set(r.pdf_id, {
            exists: true,
            content_len: Number(r.content_len ?? 0),
            content_sha256: r.content_sha256 || '',
            digest_len: Number(r.digest_len ?? 0),
            digest_sha256: r.digest_sha256 || '',
            updated_at: r.updated_at || null,
          });
        }
      }
    }
    for (const [origId, canonical] of aliasToCanonical.entries()) {
      if (canonical !== origId && !rows.has(canonical) && rows.has(origId)) {
        rows.set(canonical, rows.get(origId));
      }
      if (canonical !== origId && !rows.has(origId) && rows.has(canonical)) {
        rows.set(origId, rows.get(canonical));
      }
    }
    return { ok: true, rows };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

// ── Ensure parent subject, ancestor folders, and pdf_files row exist in Supabase ──
export async function ensurePdfExistsInCloud(pdfId) {
  if (!pdfId) return false;
  const pdf = S.pdfs?.find(p => p.id === pdfId);
  if (!pdf) return false;

  try {
    // 1. Collect ancestor folder chain from root to leaf
    const folderChain = [];
    let curFold = S.folders?.find(f => f.id === pdf.folder_id);
    const visited = new Set();
    while (curFold && !visited.has(curFold.id)) {
      visited.add(curFold.id);
      folderChain.unshift(curFold);
      curFold = curFold.parent_folder_id
        ? S.folders?.find(f => f.id === curFold.parent_folder_id)
        : null;
    }

    // This is a HEAL: it must only CREATE rows that are missing in Supabase. `ignoreDuplicates`
    // guarantees it never overwrites a subject/folder/PDF (name, folder notes, order…) that
    // another device has since changed with this device's possibly stale copy.
    const createOnly = { onConflict: 'id', ignoreDuplicates: true };
    const healFail = (what, id, err) => {
      logNotepadDiagnostic(pdfId, 'HEAL', 'ERR', 'ERR_HEAL_' + what,
        `Could not create missing ${what} "${id}" in Supabase: ${err?.message || String(err)} (${err?.code || 'no code'})`,
        { error: err });
    };

    // 2. Ensure Subject exists in Supabase  (subjects table columns: id, name, hex_color)
    const subjectIds = new Set(folderChain.map(f => f.subject_id).filter(Boolean));
    for (const sid of subjectIds) {
      const subj = S.subjects?.find(s => s.id === sid);
      if (subj) {
        const { error: subjErr } = await db.from('subjects').upsert({
          id: subj.id,
          name: subj.name,
          hex_color: subj.hex_color || '#6366f1',
        }, createOnly);
        if (subjErr) healFail('SUBJECT', subj.id, subjErr);
      }
    }

    // 3. Ensure Folder hierarchy exists in Supabase (root-first)
    for (const fold of folderChain) {
      const localFoldNotes = safeStorageGet('local_folder_notes_' + fold.id, '');
      const foldPayload = {
        id: fold.id,
        subject_id: fold.subject_id,
        name: fold.name,
        parent_folder_id: fold.parent_folder_id || null,
        sort_order: fold.sort_order ?? 0,
      };
      if (fold.notes || localFoldNotes) {
        foldPayload.notes = fold.notes || localFoldNotes;
      }
      const { error: foldErr } = await db.from('folders').upsert(foldPayload, createOnly);
      if (foldErr && foldPayload.notes !== undefined) {
        // Fallback if 'notes' column does not exist on folders
        delete foldPayload.notes;
        const { error: foldErr2 } = await db.from('folders').upsert(foldPayload, createOnly);
        if (foldErr2) healFail('FOLDER', fold.id, foldErr2);
      } else if (foldErr) {
        healFail('FOLDER', fold.id, foldErr);
      }
    }

    // 4. If this PDF links to a master PDF, ensure master PDF exists first
    if (pdf.linked_pdf_id && pdf.linked_pdf_id !== pdf.id) {
      await ensurePdfExistsInCloud(pdf.linked_pdf_id);
    }

    // 5. Upsert the PDF row itself
    const pdfPayload = {
      id: pdf.id,
      folder_id: pdf.folder_id,
      name: pdf.name,
      drive_file_id: pdf.drive_file_id || '',
      linked_pdf_id: pdf.linked_pdf_id || null,
      storage_path: pdf.storage_path || '',
      sort_order: pdf.sort_order ?? 0,
    };
    const { error: pdfErr } = await db.from('pdf_files').upsert(pdfPayload, createOnly);
    if (pdfErr) healFail('PDF', pdf.id, pdfErr);
    return !pdfErr;
  } catch (err) {
    console.warn('[DB] ensurePdfExistsInCloud failed:', err);
    return false;
  }
}

export async function dbSaveNotepad(pdf_id, content, digest) {
  if (!pdf_id) {
    logNotepadDiagnostic(pdf_id, 'SAVE', 'ERR', 'ERR_NO_PDF_ID', 'Save aborted: missing pdf_id');
    return { error: 'Missing pdf_id', code: 'ERR_NO_PDF_ID', saved: false };
  }
  const truePdfId = S.pdfs?.find(p => p.id === pdf_id)?.linked_pdf_id || pdf_id;
  const payload = { pdf_id: truePdfId };
  if (content !== undefined) {
    const safeC = content ?? '';
    payload.content = safeC;
    safeStorageSet('local_notepad_' + truePdfId, safeC);
    // Also keep the original-id key in sync so callers that read by pdf_id stay consistent
    if (truePdfId !== pdf_id) safeStorageSet('local_notepad_' + pdf_id, safeC);
  }
  if (digest !== undefined) {
    const safeD = digest ?? '';
    payload.digest = safeD;
    safeStorageSet('local_digest_' + truePdfId, safeD);
    if (truePdfId !== pdf_id) safeStorageSet('local_digest_' + pdf_id, safeD);

    // Keep S.digestMap & library digest counters updated immediately
    if (!S.digestMap) S.digestMap = {};
    if (_hasMeaningfulDigest(safeD)) {
      S.digestMap[truePdfId] = true;
      S.digestMap[pdf_id] = true;
    } else {
      delete S.digestMap[truePdfId];
      delete S.digestMap[pdf_id];
    }
    safeStorageSet('local_digest_map', JSON.stringify(S.digestMap));
    import('./library.js').then(m => m.renderLibrary?.()).catch(() => {});
  }

  const cLen = payload.content?.length || 0;
  const dLen = payload.digest?.length || 0;
  // Saves are field-level: a field that wasn't sent is "unchanged", not "0 chars"
  const cTxt = payload.content === undefined ? 'unchanged' : `${cLen} chars`;
  const dTxt = payload.digest  === undefined ? 'unchanged' : `${dLen} chars`;

  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('OFFLINE');
    let { error } = await db.from('pdf_notes').upsert(payload, { onConflict: 'pdf_id' });

    // Auto-heal Foreign Key error (23503): ensure subject -> folder -> pdf_files exist in Supabase, then retry!
    if (error) {
      const initCode = error.code || 'ERR_UPSERT';
      const initMsg = error.message || JSON.stringify(error);
      if (initCode === '23503' || initMsg.includes('foreign key') || initMsg.includes('23503')) {
        logNotepadDiagnostic(truePdfId, 'SAVE', 'WARN', 'WARN_23503_HEAL', `Foreign key (23503) on "${truePdfId}". Auto-creating parent folder/PDF record in Supabase and retrying...`);
        const healed = await ensurePdfExistsInCloud(truePdfId);
        if (healed) {
          const retry = await db.from('pdf_notes').upsert(payload, { onConflict: 'pdf_id' });
          error = retry.error;
        }
      }
    }

    if (error) {
      const errCode = error.code || 'ERR_UPSERT';
      const errMsg = error.message || JSON.stringify(error);

      // 1. Foreign Key error (23503): PDF still does not exist in Supabase pdf_files
      if (errCode === '23503' || errMsg.includes('foreign key') || errMsg.includes('23503')) {
        logNotepadDiagnostic(truePdfId, 'SAVE', 'ERR', 'ERR_23503_FK', `Foreign key violation (23503): PDF "${truePdfId}" does not exist in Supabase "pdf_files" table. Saved locally.`, { error, payloadLength: { content: cLen, digest: dLen } });
        return { error: errMsg, code: 'ERR_23503_FK', localOnly: true, saved: false };
      }

      // 2. Missing 'digest' column error (PGRST204 / 42703)
      if (payload.digest !== undefined && (errMsg.includes('digest') || errCode === 'PGRST204' || errCode === '42703')) {
        logNotepadDiagnostic(truePdfId, 'SAVE', 'WARN', 'WARN_NO_DIGEST_COL', `Supabase table "pdf_notes" is missing column "digest". Falling back to saving content only.`, { error });
        const fallbackPayload = { pdf_id: truePdfId };
        if (content !== undefined) fallbackPayload.content = payload.content;
        const fallbackRes = await db.from('pdf_notes').upsert(fallbackPayload, { onConflict: 'pdf_id' });
        if (fallbackRes.error) {
          logNotepadDiagnostic(truePdfId, 'SAVE', 'ERR', fallbackRes.error.code || 'ERR_FALLBACK', `Fallback save failed: ${fallbackRes.error.message}`, { error: fallbackRes.error });
          return { error: fallbackRes.error.message, code: fallbackRes.error.code, saved: false };
        } else {
          logNotepadDiagnostic(truePdfId, 'SAVE', 'WARN', 'WARN_SAVED_WITHOUT_DIGEST', `Content saved to cloud (${cLen} chars), but digest (${dLen} chars) could not be saved to cloud because the "digest" column is missing in Supabase! Digest is safely saved locally.`, { payloadLength: { content: cLen, digest: dLen } });
          broadcastSync({ type: 'NOTEPAD_CHANGED', pdfId: truePdfId, content: payload.content, digest: payload.digest });
          return { saved: true, code: 'WARN_SAVED_WITHOUT_DIGEST', warning: 'Digest column missing in cloud database' };
        }
      }

      // 3. Other Supabase error: queue to outbox
      logNotepadDiagnostic(truePdfId, 'SAVE', 'ERR', errCode, `Supabase upsert failed: ${errMsg}. Queuing to offline outbox.`, { error, payloadLength: { content: cLen, digest: dLen } });
      enqueueAction('pdf_notes', 'upsert', payload);
      return { error: errMsg, code: errCode, queued: true, saved: false };
    }

    // Direct Success
    const pdfName = S.pdfs?.find(p => p.id === pdf_id)?.name || '';
    logNotepadDiagnostic(truePdfId, 'SAVE', 'OK', '200_OK', `Successfully saved to Supabase (Notes: ${cTxt}, Digest: ${dTxt}) → row ${truePdfId}${pdfName ? ` "${pdfName}"` : ''}`, { payloadLength: { content: cLen, digest: dLen } });
    broadcastSync({ type: 'NOTEPAD_CHANGED', pdfId: truePdfId, content: payload.content, digest: payload.digest });
    return { saved: true, code: '200_OK' };
  } catch (err) {
    const errCode = !navigator.onLine ? 'ERR_OFFLINE' : (err?.code || 'ERR_NETWORK');
    const errMsg = err?.message || String(err);
    logNotepadDiagnostic(truePdfId, 'SAVE', 'ERR', errCode, `Network/system exception during save: ${errMsg}. Queuing to outbox.`, { error: String(err), payloadLength: { content: cLen, digest: dLen } });
    enqueueAction('pdf_notes', 'upsert', payload);
    return { error: errMsg, code: errCode, queued: true, saved: false };
  }
}

// ───────────────────────────────────────────────
// IMPORTANT LINKS (Stored in DB)
// ───────────────────────────────────────────────
export async function dbLoadLinks() {
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('OFFLINE');
    const { data, error } = await db.from('dictionary').select('definition').eq('word', '__sys_links').maybeSingle();
    if (error) throw error; // offline → use the local copy below
    if (!data) return [];
    const links = JSON.parse(data.definition) || [];
    safeStorageSet('local_sys_links', JSON.stringify(links));
    return links;
  } catch {
    try {
      return JSON.parse(safeStorageGet('local_sys_links', '[]') || '[]');
    } catch {
      return [];
    }
  }
}

export async function dbSaveLinks(links) {
  await safeDbWrite(db, 'dictionary', 'upsert', { word: '__sys_links', definition: JSON.stringify(links) });
  safeStorageSet('local_sys_links', JSON.stringify(links));
}

// ── App Settings (cloud-synced key-value store) ──
// Used for Gemini API key and other cross-device settings.
export async function dbGetSetting(key) {
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
    const { data } = await db.from('app_settings').select('value').eq('key', key).maybeSingle();
    return data?.value || null;
  } catch { return null; }
}

export async function dbSetSetting(key, value) {
  try {
    await safeDbWrite(db, 'app_settings', 'upsert', { key, value });
  } catch { /* silently fail — localStorage is the fallback */ }
}
