// ═══════════════════════════════════════════════════════════════════════════
// SEMESTER UI — Dynamic Term Labels & "Start New Semester" Rollover Wizard
// ═══════════════════════════════════════════════════════════════════════════
import {
  S,
  getActiveTerm,
  getVisibleSubjects,
  getSubjectIdsHoldingCoreCodals,
} from './state.js';
import { planStartNewSemester } from './semester-engine.js';
import { dbApplyStartNewSemester } from './db.js';
import { toast, openModal, closeModal } from './ui.js';

function _escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function _countSubjectContents(subjId) {
  const folderIds = new Set(
    (S.folders || []).filter(f => f && f.subject_id === subjId).map(f => f.id)
  );
  const pdfCount = (S.pdfs || []).filter(p => p && folderIds.has(p.folder_id)).length;
  return { folderCount: folderIds.size, pdfCount };
}

function _bindTermLabelTrigger(el) {
  if (!el || el.dataset.laBound) return;
  el.dataset.laBound = '1';
  el.setAttribute('role', 'button');
  el.setAttribute('tabindex', '0');
  el.title = 'Click to manage semester / Start New Semester…';
  el.addEventListener('click', () => openStartNewSemesterModal());
  el.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openStartNewSemesterModal();
    }
  });
}

/**
 * Update dynamic semester/term labels in the sidebar and Study Desk.
 */
export function updateTermLabels() {
  if (typeof document === 'undefined') return;
  const termName = getActiveTerm()?.name?.trim() || '';
  const sidebarEl = document.getElementById('sidebar-term-label');
  if (sidebarEl) {
    sidebarEl.textContent = termName || 'Juris Doctor';
    _bindTermLabelTrigger(sidebarEl);
  }
  const deskEl = document.getElementById('desk-term-label');
  if (deskEl) {
    deskEl.textContent = termName || 'Active Semester';
    _bindTermLabelTrigger(deskEl);
  }
}

function _ensureStartSemesterModal() {
  if (document.getElementById('mo-start-semester')) return;

  if (!document.getElementById('mo-start-semester-style')) {
    const style = document.createElement('style');
    style.id = 'mo-start-semester-style';
    style.textContent = `
      #mo-start-semester .sem-box {
        width: min(560px, 95vw);
        max-height: 90vh;
        display: flex;
        flex-direction: column;
        gap: 12px;
        padding: 20px 22px;
      }
      #mo-start-semester .sem-hd {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
      }
      #mo-start-semester .sem-hd h3 {
        margin: 0;
        font-family: var(--font-display);
        font-size: 18px;
        color: var(--ink);
      }
      #mo-start-semester .sem-subtitle {
        font-size: 12px;
        color: var(--ink-muted);
        margin-top: 3px;
        line-height: 1.4;
      }
      #mo-start-semester .sem-close-btn {
        padding: 3px 8px;
        border: none;
        background: transparent;
        color: var(--ink-muted);
        font-size: 17px;
        line-height: 1;
        cursor: pointer;
        border-radius: var(--radius-s);
      }
      #mo-start-semester .sem-close-btn:hover {
        background: var(--surface-2);
        color: var(--ink);
      }
      #mo-start-semester .sem-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
      }
      @media (max-width: 520px) {
        #mo-start-semester .sem-grid {
          grid-template-columns: 1fr;
        }
      }
      #mo-start-semester .sem-field label {
        display: block;
        font-size: 11px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: var(--ink-muted);
        margin-bottom: 4px;
      }
      #mo-start-semester .sem-input {
        width: 100%;
        box-sizing: border-box;
        padding: 8px 10px;
        border-radius: var(--radius-s);
        border: 1px solid var(--border);
        background: var(--surface);
        color: var(--ink);
        font-family: var(--font-ui);
        font-size: 13px;
        outline: none;
      }
      [data-skin="casebook"] #mo-start-semester .sem-input {
        background: var(--surface-2);
      }
      #mo-start-semester .sem-input:focus {
        border-color: var(--accent);
      }
      #mo-start-semester .sem-error {
        display: none;
        font-size: 12px;
        color: #dc2626;
        margin-top: 2px;
      }
      #mo-start-semester .sem-section-hd {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 5px;
      }
      #mo-start-semester .sem-section-title {
        font-size: 11px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: var(--ink-muted);
      }
      #mo-start-semester .sem-section-meta {
        font-size: 11.5px;
        color: var(--ink-muted);
      }
      #mo-start-semester .sem-subj-list {
        max-height: 220px;
        overflow-y: auto;
        border: 1px solid var(--border);
        border-radius: var(--radius-s);
        background: var(--surface);
      }
      [data-skin="casebook"] #mo-start-semester .sem-subj-list {
        background: var(--surface-2);
      }
      #mo-start-semester .sem-subj-row {
        display: flex;
        align-items: center;
        gap: 9px;
        padding: 8px 10px;
        border-bottom: 1px solid var(--border);
        cursor: pointer;
        user-select: none;
      }
      #mo-start-semester .sem-subj-row:last-child {
        border-bottom: none;
      }
      #mo-start-semester .sem-subj-row:hover {
        background: var(--surface-2);
      }
      #mo-start-semester .sem-subj-info {
        flex: 1;
        min-width: 0;
      }
      #mo-start-semester .sem-subj-name {
        font-size: 13px;
        font-weight: 500;
        color: var(--ink);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #mo-start-semester .sem-subj-meta {
        font-size: 11px;
        color: var(--ink-muted);
      }
      #mo-start-semester .sem-codal-badge {
        flex-shrink: 0;
        font-size: 10px;
        font-weight: 600;
        padding: 2px 6px;
        border-radius: 999px;
        border: 1px solid var(--accent);
        background: var(--accent-soft);
        color: var(--accent-ink, var(--accent));
      }
      #mo-start-semester .sem-empty {
        padding: 14px 12px;
        font-size: 12px;
        color: var(--ink-muted);
        text-align: center;
      }
      #mo-start-semester .sem-opts {
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      #mo-start-semester .sem-check-lbl {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 12.5px;
        color: var(--ink);
        cursor: pointer;
        user-select: none;
      }
      #mo-start-semester .sem-note {
        font-size: 11.5px;
        line-height: 1.45;
        padding: 8px 10px;
        border-radius: var(--radius-s);
        border: 1px solid var(--border);
        background: var(--surface);
        color: var(--ink-muted);
      }
      #mo-start-semester .sem-ft {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
        margin-top: 2px;
      }
    `;
    document.head.appendChild(style);
  }

  const ov = document.createElement('div');
  ov.id = 'mo-start-semester';
  ov.className = 'modal-ov';
  ov.setAttribute('role', 'dialog');
  ov.setAttribute('aria-modal', 'true');
  ov.setAttribute('aria-labelledby', 'sem-modal-title');
  ov.innerHTML = `
    <div class="modal-box sem-box">
      <div class="sem-hd">
        <div>
          <h3 id="sem-modal-title">Start New Semester</h3>
          <div class="sem-subtitle">Archive completed subjects into a closed semester and set up a clean workspace.</div>
        </div>
        <button type="button" class="sem-close-btn" id="sem-btn-close" aria-label="Close">×</button>
      </div>

      <div class="sem-grid">
        <div class="sem-field">
          <label for="sem-closing-name">Closing Semester Name</label>
          <input type="text" id="sem-closing-name" class="sem-input" placeholder="Previous Semester" />
        </div>
        <div class="sem-field">
          <label for="sem-new-name">New Semester Name</label>
          <input type="text" id="sem-new-name" class="sem-input" placeholder="2nd Year, 2nd Semester" />
        </div>
      </div>
      <div id="sem-error-msg" class="sem-error" role="alert"></div>

      <div>
        <div class="sem-section-hd">
          <span class="sem-section-title">Subjects to Archive</span>
          <span id="sem-subj-summary" class="sem-section-meta">0 selected</span>
        </div>
        <div id="sem-subj-list" class="sem-subj-list"></div>
      </div>

      <div class="sem-opts">
        <label class="sem-check-lbl">
          <input type="checkbox" id="sem-opt-clear-schedule" checked />
          <span>Clear weekly class schedule for the new semester</span>
        </label>
        <label class="sem-check-lbl">
          <input type="checkbox" id="sem-opt-clear-syllabi" checked />
          <span>Clear syllabus PDF links for archived subjects</span>
        </label>
      </div>

      <div class="sem-note">
        Your pinned Core Codals stay visible across semesters, and archived subjects remain readable anytime under Past Semesters.
      </div>

      <div class="sem-ft">
        <button type="button" class="btn-sec" id="sem-btn-cancel">Cancel</button>
        <button type="button" class="btn-gold" id="sem-btn-submit">Start New Semester</button>
      </div>
    </div>
  `;
  document.body.appendChild(ov);

  const dismiss = () => closeModal('mo-start-semester');
  ov.addEventListener('click', e => {
    if (e.target === ov) dismiss();
  });
  document.getElementById('sem-btn-close')?.addEventListener('click', dismiss);
  document.getElementById('sem-btn-cancel')?.addEventListener('click', dismiss);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && ov.classList.contains('open')) dismiss();
  });

  document.getElementById('sem-btn-submit')?.addEventListener('click', _handleStartSemesterSubmit);
}

function _updateSubjectSummary() {
  const listEl = document.getElementById('sem-subj-list');
  const sumEl = document.getElementById('sem-subj-summary');
  if (!listEl || !sumEl) return;
  const boxes = Array.from(listEl.querySelectorAll('input[type="checkbox"][data-subj-id]'));
  const checked = boxes.filter(b => b.checked).length;
  sumEl.textContent = `${checked} of ${boxes.length} selected`;
}

async function _handleStartSemesterSubmit() {
  const closingInput = document.getElementById('sem-closing-name');
  const newInput = document.getElementById('sem-new-name');
  const errEl = document.getElementById('sem-error-msg');
  const submitBtn = document.getElementById('sem-btn-submit');
  const listEl = document.getElementById('sem-subj-list');
  const clearSchedChk = document.getElementById('sem-opt-clear-schedule');
  const clearSylChk = document.getElementById('sem-opt-clear-syllabi');

  const closingTermName = (closingInput?.value || '').trim() || getActiveTerm()?.name || 'Previous Semester';
  const newTermName = (newInput?.value || '').trim();

  if (!newTermName) {
    if (errEl) {
      errEl.textContent = 'Please enter a name for the new semester.';
      errEl.style.display = 'block';
    }
    newInput?.focus();
    return;
  }
  if (errEl) {
    errEl.textContent = '';
    errEl.style.display = 'none';
  }

  const archiveSubjectIds = listEl
    ? Array.from(listEl.querySelectorAll('input[type="checkbox"][data-subj-id]:checked'))
      .map(el => el.dataset.subjId)
      .filter(Boolean)
    : [];

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Starting…';
  }

  try {
    const plan = planStartNewSemester({
      semestersState: S.semesters,
      currentArchivedIds: S.archivedSubjects instanceof Set ? [...S.archivedSubjects] : [],
      subjects: S.subjects || [],
      closingTermName,
      newTermName,
      archiveSubjectIds,
      coreCodalPdfIds: Array.isArray(S.coreCodals?.pdfIds) ? S.coreCodals.pdfIds : [],
      pdfs: S.pdfs || [],
      folders: S.folders || [],
      now: Date.now(),
    });

    await dbApplyStartNewSemester(plan);

    const shouldClearSchedule = Boolean(clearSchedChk?.checked);
    const shouldClearSyllabi = Boolean(clearSylChk?.checked);
    if (shouldClearSchedule || (shouldClearSyllabi && archiveSubjectIds.length > 0)) {
      const schedMod = await import('./schedule.js');
      if (shouldClearSchedule) {
        schedMod.clearSemesterSchedule?.();
      }
      if (shouldClearSyllabi && archiveSubjectIds.length > 0) {
        schedMod.clearSemesterSyllabi?.({ subjectIds: archiveSubjectIds });
      }
    }

    updateTermLabels();

    const [libMod, viewerMod, schedMod] = await Promise.all([
      import('./library.js'),
      import('./viewer.js'),
      import('./schedule.js'),
    ]);
    libMod.renderLibrary?.();
    viewerMod.renderRecentPDFs?.();
    schedMod.renderEditableSchedule?.();
    window._refreshArchivedSubjectsUI?.();

    const archivedMsg = plan.archivedCount > 0
      ? `Archived ${plan.archivedCount} subject${plan.archivedCount === 1 ? '' : 's'} into "${plan.closingTerm?.name || closingTermName}".`
      : 'No subjects were archived.';
    toast(`Started "${plan.activeTerm.name}". ${archivedMsg}`);
    closeModal('mo-start-semester');
  } catch (err) {
    console.error('[StartNewSemester] Failed:', err);
    if (errEl) {
      errEl.textContent = err?.message || 'Could not start the new semester. Please try again.';
      errEl.style.display = 'block';
    }
    toast(`Could not start new semester: ${err?.message || 'Unknown error'}`);
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Start New Semester';
    }
  }
}

/**
 * Open the "Start New Semester" rollover wizard modal.
 */
export function openStartNewSemesterModal() {
  if (typeof document === 'undefined') return;
  _ensureStartSemesterModal();

  const activeTerm = getActiveTerm();
  const closingInput = document.getElementById('sem-closing-name');
  const newInput = document.getElementById('sem-new-name');
  const errEl = document.getElementById('sem-error-msg');
  const listEl = document.getElementById('sem-subj-list');
  const clearSchedChk = document.getElementById('sem-opt-clear-schedule');
  const clearSylChk = document.getElementById('sem-opt-clear-syllabi');

  if (closingInput) closingInput.value = activeTerm?.name || 'Previous Semester';
  if (newInput) newInput.value = '';
  if (errEl) {
    errEl.textContent = '';
    errEl.style.display = 'none';
  }
  if (clearSchedChk) clearSchedChk.checked = true;
  if (clearSylChk) clearSylChk.checked = true;

  const visibleSubjects = getVisibleSubjects();
  const coreCodalSubjectIds = new Set(getSubjectIdsHoldingCoreCodals());

  if (listEl) {
    listEl.textContent = '';
    if (!visibleSubjects.length) {
      const empty = document.createElement('div');
      empty.className = 'sem-empty';
      empty.textContent = 'No active subjects to archive yet. You can still name your new semester.';
      listEl.appendChild(empty);
    } else {
      visibleSubjects.forEach(subj => {
        const holdsCoreCodal = coreCodalSubjectIds.has(subj.id);
        const { folderCount, pdfCount } = _countSubjectContents(subj.id);

        const row = document.createElement('label');
        row.className = 'sem-subj-row';

        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.dataset.subjId = subj.id;
        chk.checked = !holdsCoreCodal;
        chk.addEventListener('change', _updateSubjectSummary);

        const info = document.createElement('div');
        info.className = 'sem-subj-info';

        const nameEl = document.createElement('div');
        nameEl.className = 'sem-subj-name';
        nameEl.textContent = subj.name || 'Untitled Subject';

        const metaEl = document.createElement('div');
        metaEl.className = 'sem-subj-meta';
        metaEl.textContent = `${folderCount} folder${folderCount === 1 ? '' : 's'} · ${pdfCount} PDF${pdfCount === 1 ? '' : 's'}`;

        info.appendChild(nameEl);
        info.appendChild(metaEl);

        row.appendChild(chk);
        row.appendChild(info);

        if (holdsCoreCodal) {
          const badge = document.createElement('span');
          badge.className = 'sem-codal-badge';
          badge.textContent = 'Holds Core Codal';
          badge.title = 'Unchecked by default so your pinned Core Codal subject stays active';
          row.appendChild(badge);
        }

        listEl.appendChild(row);
      });
    }
  }

  _updateSubjectSummary();
  openModal('mo-start-semester');
  setTimeout(() => newInput?.focus(), 20);
}

if (typeof window !== 'undefined') {
  window._refreshSemesterUI = () => {
    updateTermLabels();
    window._refreshArchivedSubjectsUI?.();
  };
}
