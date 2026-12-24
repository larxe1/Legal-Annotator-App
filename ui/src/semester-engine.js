// ═══════════════════════════════════════════════════════════════════════════
// SEMESTER ENGINE — Pure, DOM-free logic for Core Codals, Semesters,
// Safe Linked-PDF Deletion Reparenting & Backlink Grouping
// ═══════════════════════════════════════════════════════════════════════════

function _cleanId(val) {
  if (typeof val !== 'string') return '';
  return val.trim();
}

function _uniqueStrings(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const id = _cleanId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function _parseJsonSafe(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try { return JSON.parse(trimmed); } catch { return null; }
  }
  return raw;
}

function _toNonNegativeNumber(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function _makeTermId(ts, suffix = '') {
  const rand = Math.random().toString(36).slice(2, 6);
  return suffix ? `term_${ts}_${suffix}_${rand}` : `term_${ts}_${rand}`;
}

function _resolveSubjectIdForFolder(folderId, folderMap) {
  if (!folderId || !folderMap) return null;
  const visited = new Set();
  let currId = folderId;
  while (currId) {
    if (visited.has(currId)) return null;
    visited.add(currId);
    const folder = folderMap.get(currId);
    if (!folder) return null;
    if (folder.subject_id) return folder.subject_id;
    currId = folder.parent_folder_id || null;
  }
  return null;
}

function _canonicalPdfIdFromList(pdfId, pdfMap) {
  const clean = _cleanId(pdfId);
  if (!clean) return '';
  const visited = new Set();
  let currId = clean;
  while (currId) {
    if (visited.has(currId)) return currId;
    visited.add(currId);
    const pdf = pdfMap?.get(currId);
    if (!pdf || !pdf.linked_pdf_id) return currId;
    const next = _cleanId(pdf.linked_pdf_id);
    if (!next) return currId;
    currId = next;
  }
  return clean;
}

/**
 * Normalize Core Codals state into `{ updatedAt: number, pdfIds: string[] }`.
 */
export function normalizeCoreCodals(raw) {
  const parsed = _parseJsonSafe(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { updatedAt: 0, pdfIds: [] };
  }
  return {
    updatedAt: _toNonNegativeNumber(parsed.updatedAt, 0),
    pdfIds: _uniqueStrings(parsed.pdfIds),
  };
}

/**
 * Normalize Semesters state into:
 * `{ updatedAt, activeTermId, terms: [{ id, name, archived, createdAt, archivedAt, subjectIds }], coreCodalSubjectIds }`
 */
export function normalizeSemestersState(raw, legacyArchivedIds = []) {
  const parsed = _parseJsonSafe(raw);
  const empty = {
    updatedAt: 0,
    activeTermId: null,
    terms: [],
    coreCodalSubjectIds: [],
  };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return empty;
  }

  const seenTerms = new Set();
  const terms = [];
  if (Array.isArray(parsed.terms)) {
    for (const t of parsed.terms) {
      if (!t || typeof t !== 'object') continue;
      const id = _cleanId(t.id);
      if (!id || seenTerms.has(id)) continue;
      seenTerms.add(id);
      const archived = Boolean(t.archived);
      const createdAt = _toNonNegativeNumber(t.createdAt, 0);
      const archivedAt = archived
        ? (t.archivedAt !== null && t.archivedAt !== undefined && Number.isFinite(Number(t.archivedAt)) && Number(t.archivedAt) >= 0
          ? Number(t.archivedAt)
          : (createdAt || 0))
        : null;
      const name = (typeof t.name === 'string' && t.name.trim()) ? t.name.trim() : 'Untitled Semester';
      terms.push({
        id,
        name,
        archived,
        createdAt,
        archivedAt,
        subjectIds: _uniqueStrings(t.subjectIds),
      });
    }
  }

  let activeTermId = _cleanId(parsed.activeTermId) || null;
  if (activeTermId) {
    const match = terms.find(t => t.id === activeTermId && !t.archived);
    if (!match) {
      const firstOpen = terms.find(t => !t.archived);
      activeTermId = firstOpen ? firstOpen.id : null;
    }
  } else {
    const firstOpen = terms.find(t => !t.archived);
    activeTermId = firstOpen ? firstOpen.id : null;
  }

  return {
    updatedAt: _toNonNegativeNumber(parsed.updatedAt, 0),
    activeTermId,
    terms,
    coreCodalSubjectIds: _uniqueStrings(parsed.coreCodalSubjectIds),
  };
}

/**
 * Return the active (non-archived) term object or null.
 */
export function getActiveTerm(semestersState) {
  const state = normalizeSemestersState(semestersState);
  if (state.activeTermId) {
    const exact = state.terms.find(t => t.id === state.activeTermId && !t.archived);
    if (exact) return exact;
  }
  return state.terms.find(t => !t.archived) || null;
}

/**
 * Return all archived term objects sorted newest-first by `archivedAt || createdAt`.
 */
export function getPastTerms(semestersState) {
  const state = normalizeSemestersState(semestersState);
  return state.terms
    .filter(t => t.archived)
    .sort((a, b) => ((b.archivedAt || b.createdAt || 0) - (a.archivedAt || a.createdAt || 0)));
}

/**
 * Return the term object containing `subjectId` (preferring an active term if duplicated), or null.
 */
export function getTermForSubject(semestersState, subjectId) {
  const sid = _cleanId(subjectId);
  if (!sid) return null;
  const state = normalizeSemestersState(semestersState);
  const activeHit = state.terms.find(t => !t.archived && t.subjectIds.includes(sid));
  if (activeHit) return activeHit;
  const archivedHits = state.terms
    .filter(t => t.archived && t.subjectIds.includes(sid))
    .sort((a, b) => ((b.archivedAt || b.createdAt || 0) - (a.archivedAt || a.createdAt || 0)));
  return archivedHits[0] || null;
}

/**
 * Compute synchronized archived subject IDs:
 * union of all archived terms' subjectIds + legacy archived subjectIds not in an active term.
 */
export function computeArchivedSubjectIds(semestersState, legacyArchivedIds = []) {
  const state = normalizeSemestersState(semestersState, legacyArchivedIds);
  const activeSubjectIds = new Set();
  const archivedSet = new Set();

  for (const term of state.terms) {
    if (term.archived) {
      for (const sid of term.subjectIds) archivedSet.add(sid);
    } else {
      for (const sid of term.subjectIds) activeSubjectIds.add(sid);
    }
  }

  const legacyList = _uniqueStrings(legacyArchivedIds);
  for (const sid of legacyList) {
    if (!activeSubjectIds.has(sid)) {
      archivedSet.add(sid);
    }
  }

  return [...archivedSet];
}

/**
 * Plan a Start New Semester rollover cleanly keeping `semesters_v1` and
 * `archived_subjects_v1` synchronized while protecting Core Codal subjects
 * unless explicitly included in `archiveSubjectIds`.
 */
export function planStartNewSemester({
  semestersState,
  currentArchivedIds = [],
  subjects = [],
  closingTermName = '',
  newTermName = '',
  archiveSubjectIds = [],
  coreCodalPdfIds = [],
  pdfs = [],
  folders = [],
  now = Date.now(),
} = {}) {
  const ts = _toNonNegativeNumber(now, Date.now());
  const prev = normalizeSemestersState(semestersState, currentArchivedIds);
  const prevActive = getActiveTerm(prev);
  const archiveSet = new Set(_uniqueStrings(archiveSubjectIds));
  const legacySet = new Set(_uniqueStrings(currentArchivedIds));

  // Derive host subject IDs for pinned Core Codal master PDFs
  const pdfList = Array.isArray(pdfs) ? pdfs.filter(Boolean) : [];
  const folderList = Array.isArray(folders) ? folders.filter(Boolean) : [];
  const pdfMap = new Map(pdfList.map(p => [p.id, p]));
  const folderMap = new Map(folderList.map(f => [f.id, f]));
  const coreCodalSubjSet = new Set(prev.coreCodalSubjectIds);
  for (const rawPid of _uniqueStrings(coreCodalPdfIds)) {
    const canonId = _canonicalPdfIdFromList(rawPid, pdfMap);
    const master = pdfMap.get(canonId);
    if (!master) continue;
    const sid = master.folder_id
      ? _resolveSubjectIdForFolder(master.folder_id, folderMap)
      : _cleanId(master.subject_id);
    if (sid) coreCodalSubjSet.add(sid);
  }

  // Track subjects already belonging to older archived terms (excluding prevActive)
  const priorArchivedTerms = prev.terms.filter(t => t.archived);
  const priorArchivedSet = new Set();
  for (const t of priorArchivedTerms) {
    for (const sid of t.subjectIds) priorArchivedSet.add(sid);
  }
  const prevActiveSubjSet = new Set(prevActive ? prevActive.subjectIds : []);

  // Build closing term (only if there was an active term, subjects to archive, or an explicit closing name)
  const cleanClosingName = _cleanId(closingTermName) || prevActive?.name || 'Past Semester';
  const cleanNewName = _cleanId(newTermName) || 'New Semester';

  const nextTerms = [];
  let closingTerm = null;

  for (const term of prev.terms) {
    if (prevActive && term.id === prevActive.id) {
      closingTerm = {
        ...term,
        name: cleanClosingName,
        archived: true,
        archivedAt: ts,
        subjectIds: [...archiveSet],
      };
      nextTerms.push(closingTerm);
    } else if (!term.archived) {
      // Remove any archived subjects from any other non-archived term
      nextTerms.push({
        ...term,
        subjectIds: term.subjectIds.filter(sid => !archiveSet.has(sid)),
      });
    } else {
      nextTerms.push({
        ...term,
        subjectIds: [...term.subjectIds],
      });
    }
  }

  if (!closingTerm && (archiveSet.size > 0 || _cleanId(closingTermName))) {
    closingTerm = {
      id: _makeTermId(ts, 'prev'),
      name: cleanClosingName,
      archived: true,
      createdAt: ts,
      archivedAt: ts,
      subjectIds: [...archiveSet],
    };
    nextTerms.push(closingTerm);
  }

  // Determine subjects staying active in the new term:
  // All known current subjects (plus prevActive subjects) that are NOT being archived
  // and were NOT already archived in an older term/legacy archive (unless explicitly active before).
  const candidateActiveIds = [];
  const seenCand = new Set();
  for (const s of (Array.isArray(subjects) ? subjects : [])) {
    const sid = typeof s === 'string' ? _cleanId(s) : _cleanId(s?.id);
    if (!sid || seenCand.has(sid)) continue;
    seenCand.add(sid);
    candidateActiveIds.push(sid);
  }
  for (const sid of prevActiveSubjSet) {
    if (!seenCand.has(sid)) {
      seenCand.add(sid);
      candidateActiveIds.push(sid);
    }
  }

  const newActiveSubjectIds = candidateActiveIds.filter(sid => {
    if (archiveSet.has(sid)) return false;
    // If the subject holds a core codal and wasn't explicitly archived, keep it active
    if (coreCodalSubjSet.has(sid)) return true;
    // Don't silently unarchive subjects that were already in prior archived terms or legacy archive
    if (!prevActiveSubjSet.has(sid) && (priorArchivedSet.has(sid) || legacySet.has(sid))) return false;
    return true;
  });

  // Also ensure kept subjects are removed from legacy archive set
  const newActiveSet = new Set(newActiveSubjectIds);
  const nextLegacyArchived = [...legacySet].filter(sid => !newActiveSet.has(sid));
  for (const sid of archiveSet) {
    if (!nextLegacyArchived.includes(sid)) nextLegacyArchived.push(sid);
  }

  // Also prune kept core codal subjects from older archived terms if they were not explicitly archived
  for (const term of nextTerms) {
    if (term.archived && (!closingTerm || term.id !== closingTerm.id)) {
      term.subjectIds = term.subjectIds.filter(sid => !(newActiveSet.has(sid) && coreCodalSubjSet.has(sid)));
    }
  }

  const activeTerm = {
    id: _makeTermId(ts),
    name: cleanNewName,
    archived: false,
    createdAt: ts,
    archivedAt: null,
    subjectIds: newActiveSubjectIds,
  };
  nextTerms.push(activeTerm);

  const nextState = normalizeSemestersState({
    updatedAt: Math.max(ts, prev.updatedAt + 1),
    activeTermId: activeTerm.id,
    terms: nextTerms,
    coreCodalSubjectIds: [...coreCodalSubjSet],
  });

  const archivedSubjectIds = computeArchivedSubjectIds(nextState, nextLegacyArchived);

  return {
    semestersState: nextState,
    archivedSubjectIds,
    archivedCount: archiveSet.size,
    activeTerm,
    closingTerm,
  };
}

/**
 * Toggle archived state for an entire term and sync `archived_subjects_v1`.
 */
export function planArchiveTermToggle({
  semestersState,
  currentArchivedIds = [],
  termId,
  archived,
  now = Date.now(),
} = {}) {
  const ts = _toNonNegativeNumber(now, Date.now());
  const prev = normalizeSemestersState(semestersState, currentArchivedIds);
  const targetId = _cleanId(termId);
  const targetIdx = prev.terms.findIndex(t => t.id === targetId);
  if (targetIdx === -1) {
    return {
      semestersState: prev,
      archivedSubjectIds: computeArchivedSubjectIds(prev, currentArchivedIds),
    };
  }

  const isArchiving = Boolean(archived);
  const nextTerms = prev.terms.map((t, idx) => {
    if (idx !== targetIdx) return { ...t, subjectIds: [...t.subjectIds] };
    return {
      ...t,
      archived: isArchiving,
      archivedAt: isArchiving ? ts : null,
      subjectIds: [...t.subjectIds],
    };
  });

  const targetTerm = nextTerms[targetIdx];
  const targetSubjSet = new Set(targetTerm.subjectIds);

  let nextActiveTermId = prev.activeTermId;
  if (isArchiving && nextActiveTermId === targetId) {
    const fallbackOpen = nextTerms.find(t => !t.archived);
    nextActiveTermId = fallbackOpen ? fallbackOpen.id : null;
  } else if (!isArchiving) {
    const curActiveValid = nextActiveTermId && nextTerms.some(t => t.id === nextActiveTermId && !t.archived);
    if (!curActiveValid) nextActiveTermId = targetId;
  }

  const legacyBase = _uniqueStrings(currentArchivedIds);
  const nextLegacy = isArchiving
    ? _uniqueStrings([...legacyBase, ...targetTerm.subjectIds])
    : legacyBase.filter(sid => !targetSubjSet.has(sid));

  const nextState = normalizeSemestersState({
    updatedAt: Math.max(ts, prev.updatedAt + 1),
    activeTermId: nextActiveTermId,
    terms: nextTerms,
    coreCodalSubjectIds: prev.coreCodalSubjectIds,
  });

  return {
    semestersState: nextState,
    archivedSubjectIds: computeArchivedSubjectIds(nextState, nextLegacy),
  };
}

/**
 * Keep `semesters_v1` and `archived_subjects_v1` in sync when an individual
 * subject is archived or unarchived.
 */
export function planSubjectArchiveSync({
  semestersState,
  currentArchivedIds = [],
  subjectId,
  archived,
  now = Date.now(),
} = {}) {
  const ts = _toNonNegativeNumber(now, Date.now());
  const prev = normalizeSemestersState(semestersState, currentArchivedIds);
  const sid = _cleanId(subjectId);
  if (!sid) {
    return {
      semestersState: prev,
      archivedSubjectIds: computeArchivedSubjectIds(prev, currentArchivedIds),
    };
  }

  const isArchiving = Boolean(archived);
  const legacySet = new Set(_uniqueStrings(currentArchivedIds));
  const nextTerms = prev.terms.map(t => ({ ...t, subjectIds: [...t.subjectIds] }));

  if (isArchiving) {
    legacySet.add(sid);
    for (const term of nextTerms) {
      if (!term.archived) {
        term.subjectIds = term.subjectIds.filter(id => id !== sid);
      }
    }
  } else {
    legacySet.delete(sid);
    for (const term of nextTerms) {
      if (term.archived) {
        term.subjectIds = term.subjectIds.filter(id => id !== sid);
      }
    }
    const active = (prev.activeTermId && nextTerms.find(t => t.id === prev.activeTermId && !t.archived))
      || nextTerms.find(t => !t.archived)
      || null;
    if (active && !active.subjectIds.includes(sid)) {
      active.subjectIds.push(sid);
    }
  }

  const nextState = normalizeSemestersState({
    updatedAt: Math.max(ts, prev.updatedAt + 1),
    activeTermId: prev.activeTermId,
    terms: nextTerms,
    coreCodalSubjectIds: prev.coreCodalSubjectIds,
  });

  return {
    semestersState: nextState,
    archivedSubjectIds: computeArchivedSubjectIds(nextState, [...legacySet]),
  };
}

/**
 * Plan safe deletions for PDFs when deleting a subject or folder.
 * If a master PDF M has surviving shortcuts outside `deletingPdfIds`,
 * promotes the first surviving shortcut L's location onto M so all
 * annotations, notes, amendments, tags, and remaining shortcuts stay intact.
 */
export function planSafeDeletionReparents({ deletingPdfIds = [], allPdfs = [] } = {}) {
  const deletingSet = new Set(_uniqueStrings(deletingPdfIds));
  const pdfs = Array.isArray(allPdfs) ? allPdfs.filter(Boolean) : [];

  const reparents = [];
  const safeToPurgePdfIds = [];
  const shortcutIdsToDelete = [];
  const seenMasters = new Set();
  const seenShortcuts = new Set();

  for (const pdf of pdfs) {
    const pid = _cleanId(pdf.id);
    if (!pid || !deletingSet.has(pid)) continue;

    if (pdf.linked_pdf_id) {
      if (!seenShortcuts.has(pid)) {
        seenShortcuts.add(pid);
        shortcutIdsToDelete.push(pid);
      }
      continue;
    }

    if (seenMasters.has(pid)) continue;
    seenMasters.add(pid);

    const survivors = pdfs.filter(
      other => other && _cleanId(other.linked_pdf_id) === pid && !deletingSet.has(_cleanId(other.id))
    );

    if (survivors.length > 0) {
      const L = survivors[0];
      const lId = _cleanId(L.id);
      reparents.push({
        masterPdf: pdf,
        survivorShortcut: L,
        newFolderId: L.folder_id,
        newSortOrder: L.sort_order ?? 0,
        newName: pdf.name || L.name,
      });
      if (lId && !seenShortcuts.has(lId)) {
        seenShortcuts.add(lId);
        shortcutIdsToDelete.push(lId);
      }
    } else {
      safeToPurgePdfIds.push(pid);
    }
  }

  return {
    reparents,
    safeToPurgePdfIds,
    shortcutIdsToDelete,
  };
}

/**
 * Group enriched backlink mentions into active vs archived (sub-grouped by term).
 */
export function groupBacklinksBySemester(
  mentions = [],
  { semestersState = null, subjects = [], folders = [], archivedSet = new Set() } = {}
) {
  const list = Array.isArray(mentions) ? mentions : [];
  const folderMap = new Map((Array.isArray(folders) ? folders : []).filter(Boolean).map(f => [f.id, f]));
  const subjMap = new Map((Array.isArray(subjects) ? subjects : []).filter(Boolean).map(s => [s.id, s]));
  const archSet = archivedSet instanceof Set
    ? archivedSet
    : new Set(_uniqueStrings(archivedSet));

  const state = normalizeSemestersState(semestersState);
  const activeTerm = getActiveTerm(state);
  const pastTerms = getPastTerms(state);

  const active = [];
  const archived = [];
  const bucketMap = new Map();

  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const folderId = _cleanId(m.folderId || m.folder_id || '');
    const subjectId = _cleanId(m.subjectId || m.subject_id || '') || _resolveSubjectIdForFolder(folderId, folderMap) || null;
    const subject = subjectId ? subjMap.get(subjectId) : null;
    const subjectName = (typeof m.subjectName === 'string' && m.subjectName) ? m.subjectName : (subject?.name || '');
    const term = subjectId ? getTermForSubject(state, subjectId) : null;
    const isArchived = Boolean(m.isArchived || (subjectId && archSet.has(subjectId)) || (term && term.archived));
    const termId = term ? term.id : (isArchived ? '__legacy__' : (activeTerm?.id || null));
    const termName = term ? term.name : (isArchived ? 'Archived Subjects' : (activeTerm?.name || 'Current Semester'));

    const enriched = {
      ...m,
      subjectId,
      subjectName,
      termId,
      termName,
      isArchived,
    };

    if (isArchived) {
      archived.push(enriched);
      const bKey = termId || '__legacy__';
      if (!bucketMap.has(bKey)) {
        bucketMap.set(bKey, { termId: bKey, termName, mentions: [] });
      }
      bucketMap.get(bKey).mentions.push(enriched);
    } else {
      active.push(enriched);
    }
  }

  const archivedByTerm = [];
  for (const pt of pastTerms) {
    if (bucketMap.has(pt.id)) {
      archivedByTerm.push(bucketMap.get(pt.id));
      bucketMap.delete(pt.id);
    }
  }
  const legacyBucket = bucketMap.get('__legacy__');
  if (legacyBucket) bucketMap.delete('__legacy__');
  for (const remaining of bucketMap.values()) {
    archivedByTerm.push(remaining);
  }
  if (legacyBucket) archivedByTerm.push(legacyBucket);

  return {
    active,
    archived,
    archivedByTerm,
  };
}
