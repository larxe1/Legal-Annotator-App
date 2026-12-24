// ═══════════════════════════════════════════════
// STATE — single source of truth for entire app
// ═══════════════════════════════════════════════
import {
  normalizeCoreCodals,
  normalizeSemestersState,
  getActiveTerm as _getActiveTerm,
  getPastTerms as _getPastTerms,
  getTermForSubject as _getTermForSubject,
} from './semester-engine.js';

function _loadInitialArchivedSubjects() {
  try {
    if (typeof localStorage === 'undefined') return new Set();
    const raw = localStorage.getItem('archived_subjects_v1');
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string' && id) : []);
  } catch {
    return new Set();
  }
}

function _loadInitialGroupNotes() {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem('subject_group_notes_v1');
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
  } catch {
    return {};
  }
}

function _loadInitialCodalDefaultPdfs() {
  const empty = { updatedAt: 0, subjects: {}, folders: {} };
  try {
    if (typeof localStorage === 'undefined') return empty;
    const raw = localStorage.getItem('local_codal_default_pdfs_v1');
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const updatedAt = Number.isFinite(Number(parsed.updatedAt)) && Number(parsed.updatedAt) >= 0
      ? Number(parsed.updatedAt)
      : 0;
    const subjects = (parsed.subjects && typeof parsed.subjects === 'object' && !Array.isArray(parsed.subjects))
      ? parsed.subjects
      : {};
    const folders = (parsed.folders && typeof parsed.folders === 'object' && !Array.isArray(parsed.folders))
      ? parsed.folders
      : {};
    return { updatedAt, subjects, folders };
  } catch {
    return empty;
  }
}

function _loadInitialCoreCodals() {
  try {
    if (typeof localStorage === 'undefined') return { updatedAt: 0, pdfIds: [] };
    const raw = localStorage.getItem('core_codals_v1');
    return normalizeCoreCodals(raw);
  } catch {
    return { updatedAt: 0, pdfIds: [] };
  }
}

function _loadInitialSemesters(legacyArchivedSet) {
  try {
    if (typeof localStorage === 'undefined') return normalizeSemestersState(null, []);
    const raw = localStorage.getItem('semesters_v1');
    const legacyIds = legacyArchivedSet instanceof Set ? [...legacyArchivedSet] : [];
    return normalizeSemestersState(raw, legacyIds);
  } catch {
    return normalizeSemestersState(null, []);
  }
}

const _initialArchivedSubjects = _loadInitialArchivedSubjects();

export const S = {
  // Library data (from Supabase)
  subjects:    [],
  folders:     [],
  pdfs:        [],
  bookmarks:   [],
  colorCats:   [],

  // Archived subject IDs (non-destructive visibility filter)
  archivedSubjects: _initialArchivedSubjects,

  // Pinned Core Codals (always accessible even if host subject is archived)
  coreCodals: _loadInitialCoreCodals(),

  // Semester / Term metadata synced alongside archived_subjects_v1
  semesters: _loadInitialSemesters(_initialArchivedSubjects),

  // Subject Group Notes (linked Google Docs per subjectId)
  groupNotesBySubject: _loadInitialGroupNotes(),
  activeGroupSubjectId: null,

  // Default Reference PDFs per Subject / Folder
  codalDefaultPdfs: _loadInitialCodalDefaultPdfs(),

  // Multi-selection in library
  selectedIds: new Set(),
  lastSelectedId: null,

  // Current open PDF
  curPDF:      null,
  pdfDoc:      null,
  scale:       1.5,
  totalPages:  0,
  curPage:     1,

  // Rendered pages: pageNum → { wrap, pdfCanvas, drawCanvas, txtLayer, annOv, srchOv, textItems, viewport }
  pages: {},

  // Annotations for current PDF; each has .notes[]
  annotations: [],
  selAnn:      null,

  // Freehand drawing data: pageNum → [strokes]
  drawData:    {},
  isDrawing:   false,
  curPts:      [],

  // Interaction mode
  mode:        'text',   // 'text' | 'box' | 'draw'
  drawTool:    'pen',    // 'pen' | 'erase'
  activeColor: '#c9a84c',
  drawWidth:   2,

  // Pending text selection before confirm
  pendingSel:  null,
  pendingEditorSel: null,

  // Bulk Auto-Annotate Pick-on-PDF callback
  bulkPickCallback: null,

  // Upload / folder target
  uploadFolderId:      null,
  newFolderSubjId:     null,
  newSubfolderParentId: null,  // for creating a subfolder inside a folder

  // Note editing
  editingNoteId: null,

  // PDF bytes cache: drive_file_id → ArrayBuffer
  pdfCache: {},

  // UI collapse state
  collapsedSubj: {},
  expandedFold: {},
  
  // Organization Undo Stack
  undoStack: [],

  // Search
  searchMode:    'pdf',  // 'pdf' | 'ann'
  searchResults: [],     // pdf text results
  searchIdx:     0,

  // Google Drive auth
  driveToken:    null,
  driveUser:     null,
  driveFolderId: null,   // ID of "Legal Annotator" folder in Drive

  // Recent PDFs: [{ id, name, drive_file_id }] last 5
  recentPDFs: [],

  // Annotation counts cache: pdf_id → count
  annCounts: {},

  // Case Digest presence cache: pdf_id → boolean
  digestMap: {},

  // Folder notes presence cache: folder_id → boolean
  folderNotesMap: {},
  
  // Toolbar links
  links: [],
};

// ── Archived Subject Helpers (non-destructive visibility checks) ──
export function isSubjectArchived(subjId) {
  return Boolean(subjId && S.archivedSubjects?.has(subjId));
}

export function getSubjectIdForFolder(folderId) {
  if (!folderId) return null;
  const visited = new Set();
  let currId = folderId;
  while (currId) {
    if (visited.has(currId)) return null;
    visited.add(currId);
    const folder = (S.folders || []).find(f => f.id === currId);
    if (!folder) return null;
    if (folder.subject_id) return folder.subject_id;
    currId = folder.parent_folder_id || null;
  }
  return null;
}

export function isFolderArchived(folderId) {
  return isSubjectArchived(getSubjectIdForFolder(folderId));
}

export function isPdfArchived(pdfOrId) {
  if (!pdfOrId) return false;
  const pdf = typeof pdfOrId === 'string'
    ? (S.pdfs || []).find(p => p.id === pdfOrId)
    : pdfOrId;
  if (!pdf) return false;
  if (pdf.folder_id) {
    const subjId = getSubjectIdForFolder(pdf.folder_id);
    if (subjId) return isSubjectArchived(subjId);
  }
  if (pdf.subject_id) return isSubjectArchived(pdf.subject_id);
  return false;
}

export function getVisibleSubjects() {
  return (S.subjects || []).filter(s => !isSubjectArchived(s.id));
}

export function getArchivedSubjects() {
  return (S.subjects || []).filter(s => isSubjectArchived(s.id));
}

// ── Core Codal & Semester Helpers ──
function _canonicalPdfId(pdfOrId) {
  if (!pdfOrId) return '';
  if (typeof pdfOrId === 'object') {
    const direct = pdfOrId.linked_pdf_id || pdfOrId.id || '';
    if (!direct) return '';
    return _canonicalPdfId(direct);
  }
  const clean = typeof pdfOrId === 'string' ? pdfOrId.trim() : '';
  if (!clean) return '';
  const visited = new Set();
  let currId = clean;
  while (currId) {
    if (visited.has(currId)) return currId;
    visited.add(currId);
    const pdf = (S.pdfs || []).find(p => p && p.id === currId);
    if (!pdf || !pdf.linked_pdf_id) return currId;
    currId = String(pdf.linked_pdf_id).trim();
  }
  return clean;
}

export function isCoreCodalPdf(pdfOrId) {
  const canonId = _canonicalPdfId(pdfOrId);
  if (!canonId) return false;
  const ids = Array.isArray(S.coreCodals?.pdfIds) ? S.coreCodals.pdfIds : [];
  return ids.includes(canonId);
}

export function getCoreCodalPdfs() {
  const ids = Array.isArray(S.coreCodals?.pdfIds) ? S.coreCodals.pdfIds : [];
  if (!ids.length) return [];
  const pdfs = S.pdfs || [];
  const seen = new Set();
  const out = [];
  for (const rawId of ids) {
    const canonId = _canonicalPdfId(rawId);
    if (!canonId || seen.has(canonId)) continue;
    const master = pdfs.find(p => p && p.id === canonId && !p.linked_pdf_id)
      || pdfs.find(p => p && p.id === canonId);
    if (master) {
      seen.add(canonId);
      out.push(master);
    }
  }
  return out;
}

export function getSubjectIdsHoldingCoreCodals() {
  const out = new Set();
  for (const pdf of getCoreCodalPdfs()) {
    const sid = pdf.folder_id ? getSubjectIdForFolder(pdf.folder_id) : (pdf.subject_id || null);
    if (sid) out.add(sid);
  }
  return [...out];
}

export function getActiveTerm() {
  return _getActiveTerm(S.semesters);
}

export function getPastTerms() {
  return _getPastTerms(S.semesters);
}

export function getTermForSubject(subjectId) {
  return _getTermForSubject(S.semesters, subjectId);
}
