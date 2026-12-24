// ─── Syllabus-to-Folder Scaffolding Modal UI ────────────────────────────────
import { S } from './state.js';
import { dbCreateFolder } from './db.js';
import { toast } from './ui.js';
import { resolveDefaultRefPdfForFolder } from './codal-ref.js';
import {
  parseSyllabusToFolderTree,
  flattenSelectedScaffoldNodes,
} from './syllabus-scaffold-engine.js';

let _state = {
  subjectId: null,
  parentFolderId: null,
  nodes: [],
  stats: { totalParsed: 0, toCreate: 0, existingReused: 0, skippedCases: 0 },
  isCreating: false,
};

function _escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function _resolveInheritedRefPdfName(subjectId, parentFolderId) {
  if (parentFolderId) {
    const resolved = resolveDefaultRefPdfForFolder(parentFolderId);
    return resolved?.pdf?.name || null;
  }
  const rawPdfId = subjectId ? S.codalDefaultPdfs?.subjects?.[subjectId] : null;
  if (!rawPdfId) return null;
  const pdfs = S.pdfs || [];
  const rawRec = pdfs.find(p => p && p.id === rawPdfId) || null;
  const canonId = rawRec?.linked_pdf_id || rawPdfId;
  const pdf =
    pdfs.find(p => p && p.id === canonId && !p.linked_pdf_id) ||
    pdfs.find(p => p && p.id === canonId) ||
    rawRec;
  return pdf?.name || null;
}

function _ensureScaffoldModal() {
  if (document.getElementById('mo-syllabus-scaffold')) return;

  const style = document.createElement('style');
  style.id = 'mo-syllabus-scaffold-style';
  style.textContent = `
    #mo-syllabus-scaffold .ss-box {
      width: min(700px, 95vw);
      max-height: 90vh;
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 20px 22px;
    }
    #mo-syllabus-scaffold .ss-hd {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
    }
    #mo-syllabus-scaffold .ss-hd h3 {
      margin: 0;
      font-family: var(--font-display);
      font-size: 17px;
      color: var(--ink);
    }
    #mo-syllabus-scaffold .ss-subtitle {
      font-size: 12px;
      color: var(--ink-muted);
      margin-top: 3px;
    }
    #mo-syllabus-scaffold .ss-close-btn {
      padding: 3px 8px;
      border: none;
      background: transparent;
      color: var(--ink-muted);
      font-size: 17px;
      line-height: 1;
      cursor: pointer;
      border-radius: var(--radius-s);
    }
    #mo-syllabus-scaffold .ss-close-btn:hover {
      background: var(--surface-2);
      color: var(--ink);
    }
    #mo-syllabus-scaffold .ss-ref-banner {
      font-size: 11.5px;
      line-height: 1.4;
      padding: 7px 10px;
      border-radius: var(--radius-s);
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink-muted);
    }
    [data-skin="casebook"] #mo-syllabus-scaffold .ss-ref-banner {
      background: var(--surface-2);
    }
    #mo-syllabus-scaffold .ss-ref-banner.has-ref {
      border-color: var(--accent);
      background: var(--accent-soft);
      color: var(--ink);
    }
    #mo-syllabus-scaffold .ss-label {
      display: block;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: .05em;
      color: var(--ink-muted);
      margin-bottom: 4px;
    }
    #mo-syllabus-scaffold .ss-textarea {
      width: 100%;
      min-height: 108px;
      max-height: 180px;
      resize: vertical;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-s);
      color: var(--ink);
      font-family: var(--font-ui);
      font-size: 12.5px;
      line-height: 1.45;
      padding: 8px 10px;
      outline: none;
      box-sizing: border-box;
    }
    [data-skin="casebook"] #mo-syllabus-scaffold .ss-textarea {
      background: var(--surface-2);
    }
    #mo-syllabus-scaffold .ss-textarea:focus {
      border-color: var(--accent);
    }
    #mo-syllabus-scaffold .ss-controls {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
      font-size: 12px;
      color: var(--ink);
    }
    #mo-syllabus-scaffold .ss-controls-group {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
    }
    #mo-syllabus-scaffold .ss-select {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-s);
      color: var(--ink);
      font-family: var(--font-ui);
      font-size: 12px;
      padding: 4px 8px;
      outline: none;
    }
    [data-skin="casebook"] #mo-syllabus-scaffold .ss-select {
      background: var(--surface-2);
    }
    #mo-syllabus-scaffold .ss-select:focus {
      border-color: var(--accent);
    }
    #mo-syllabus-scaffold .ss-check-lbl {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      color: var(--ink);
      cursor: pointer;
      user-select: none;
    }
    #mo-syllabus-scaffold .ss-cases-banner {
      display: none;
      font-size: 11.5px;
      padding: 6px 10px;
      border-radius: var(--radius-s);
      border: 1px solid var(--border-strong);
      background: var(--surface-2);
      color: var(--ink-muted);
    }
    #mo-syllabus-scaffold .ss-preview-meta {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 11.5px;
      color: var(--ink-muted);
    }
    #mo-syllabus-scaffold .ss-preview-list {
      flex: 1;
      min-height: 140px;
      max-height: 260px;
      overflow-y: auto;
      border: 1px solid var(--border);
      border-radius: var(--radius-s);
      background: var(--surface);
      padding: 6px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    [data-skin="casebook"] #mo-syllabus-scaffold .ss-preview-list {
      background: var(--surface-2);
    }
    #mo-syllabus-scaffold .ss-empty {
      text-align: center;
      color: var(--ink-muted);
      font-size: 12px;
      padding: 28px 14px;
    }
    #mo-syllabus-scaffold .ss-row {
      display: flex;
      align-items: center;
      gap: 7px;
      padding: 4px 8px;
      border-radius: var(--radius-s);
      border: 1px solid transparent;
      font-size: 12px;
    }
    #mo-syllabus-scaffold .ss-row:hover {
      background: var(--surface-2);
    }
    #mo-syllabus-scaffold .ss-row.is-exists {
      opacity: 0.85;
    }
    #mo-syllabus-scaffold .ss-row.is-skip-case {
      opacity: 0.58;
    }
    #mo-syllabus-scaffold .ss-name-input {
      flex: 1;
      min-width: 120px;
      background: transparent;
      border: 1px solid transparent;
      border-radius: var(--radius-s);
      color: var(--ink);
      font-family: var(--font-ui);
      font-size: 12.5px;
      padding: 3px 6px;
      outline: none;
    }
    #mo-syllabus-scaffold .ss-name-input:hover {
      border-color: var(--border);
    }
    #mo-syllabus-scaffold .ss-name-input:focus {
      background: var(--surface-paper);
      border-color: var(--accent);
    }
    [data-skin="casebook"] #mo-syllabus-scaffold .ss-name-input:focus {
      background: var(--surface);
    }
    #mo-syllabus-scaffold .ss-row-label {
      flex: 1;
      min-width: 120px;
      color: var(--ink-muted);
      font-size: 12px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      padding: 3px 6px;
    }
    #mo-syllabus-scaffold .ss-row.is-skip-case .ss-row-label {
      text-decoration: line-through;
    }
    #mo-syllabus-scaffold .ss-badge {
      font-size: 10.5px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: var(--radius-s);
      white-space: nowrap;
      flex-shrink: 0;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--ink-muted);
    }
    #mo-syllabus-scaffold .ss-badge.exists {
      border-color: var(--accent);
      background: var(--accent-soft);
      color: var(--accent);
    }
    #mo-syllabus-scaffold .ss-acts {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 2px;
    }
  `;
  document.head.appendChild(style);

  const modal = document.createElement('div');
  modal.className = 'modal-ov';
  modal.id = 'mo-syllabus-scaffold';
  modal.innerHTML = `
    <div class="modal-box ss-box" role="dialog" aria-modal="true" aria-labelledby="ss-title">
      <div class="ss-hd">
        <div>
          <h3 id="ss-title">Scaffold Folders from Syllabus</h3>
          <div class="ss-subtitle" id="ss-target-subtitle">Target: —</div>
        </div>
        <button type="button" class="ss-close-btn" id="ss-close-top" aria-label="Close">×</button>
      </div>

      <div class="ss-ref-banner" id="ss-ref-banner"></div>

      <div>
        <label class="ss-label" for="ss-paste-input">Paste Syllabus Outline</label>
        <textarea
          id="ss-paste-input"
          class="ss-textarea"
          placeholder="I. General Provisions&#10;  A. Concept of Sales&#10;  B. Essential Elements&#10;II. Capacity to Buy or Sell"
        ></textarea>
      </div>

      <div class="ss-controls">
        <div class="ss-controls-group">
          <label style="display:inline-flex; align-items:center; gap:6px;">
            <span style="color:var(--ink-muted);">Depth:</span>
            <select id="ss-depth-select" class="ss-select">
              <option value="1">Top-level only (1)</option>
              <option value="2" selected>Topics + Subtopics (2)</option>
              <option value="3">3 Levels</option>
            </select>
          </label>
          <label class="ss-check-lbl">
            <input type="checkbox" id="ss-skip-cases" checked>
            <span>Skip case citations</span>
          </label>
          <label class="ss-check-lbl">
            <input type="checkbox" id="ss-keep-prefix" checked>
            <span>Keep numbering</span>
          </label>
        </div>
        <button type="button" class="btn-sec" id="ss-clear-btn" style="padding:4px 9px; font-size:11.5px;">Clear</button>
      </div>

      <div class="ss-cases-banner" id="ss-cases-banner"></div>

      <div class="ss-preview-meta">
        <span id="ss-summary-lbl">Paste a syllabus outline above to preview folders.</span>
      </div>

      <div class="ss-preview-list" id="ss-preview-list">
        <div class="ss-empty">No folders parsed yet.</div>
      </div>

      <div class="modal-acts ss-acts">
        <button type="button" class="btn-sec" id="ss-cancel-btn">Cancel</button>
        <button type="button" class="btn-gold" id="ss-create-btn" disabled>Create 0 Folders</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  // Wire events once
  const closeModal = () => {
    if (_state.isCreating) return;
    modal.classList.remove('open');
  };

  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal.classList.contains('open')) {
      closeModal();
    }
  });

  document.getElementById('ss-close-top')?.addEventListener('click', closeModal);
  document.getElementById('ss-cancel-btn')?.addEventListener('click', closeModal);

  const reparse = () => _reparseAndRender();
  document.getElementById('ss-paste-input')?.addEventListener('input', reparse);
  document.getElementById('ss-depth-select')?.addEventListener('change', reparse);
  document.getElementById('ss-skip-cases')?.addEventListener('change', reparse);
  document.getElementById('ss-keep-prefix')?.addEventListener('change', reparse);

  document.getElementById('ss-clear-btn')?.addEventListener('click', () => {
    const ta = document.getElementById('ss-paste-input');
    if (ta) ta.value = '';
    _reparseAndRender();
    ta?.focus();
  });

  document.getElementById('ss-create-btn')?.addEventListener('click', () => {
    _submitScaffold().catch(err => {
      console.error('[syllabus-scaffold] submit failed:', err);
      toast('Could not finish creating folders. Please try again.');
      _setCreating(false);
    });
  });
}

function _getPlannedCreateCount() {
  return flattenSelectedScaffoldNodes(_state.nodes).filter(n => n.status === 'create' && String(n.name || '').trim()).length;
}

function _updateActionSummary() {
  const createBtn = document.getElementById('ss-create-btn');
  const summaryLbl = document.getElementById('ss-summary-lbl');
  const plannedCount = _getPlannedCreateCount();
  const existingCount = _state.stats.existingReused || 0;
  const skippedCount = _state.stats.skippedCases || 0;

  if (createBtn) {
    createBtn.disabled = _state.isCreating || plannedCount === 0;
    createBtn.textContent = _state.isCreating
      ? 'Creating folders...'
      : `Create ${plannedCount} Folder${plannedCount === 1 ? '' : 's'}`;
  }

  if (summaryLbl) {
    if (!_state.nodes.length) {
      summaryLbl.textContent = 'Paste a syllabus outline above to preview folders.';
    } else {
      const parts = [`${plannedCount} to create`];
      if (existingCount > 0) parts.push(`${existingCount} existing reused`);
      if (skippedCount > 0) parts.push(`${skippedCount} case${skippedCount === 1 ? '' : 's'} skipped`);
      summaryLbl.textContent = parts.join(' · ');
    }
  }
}

function _renderPreviewList() {
  const listEl = document.getElementById('ss-preview-list');
  const casesBanner = document.getElementById('ss-cases-banner');
  if (!listEl) return;

  const skippedCases = _state.stats.skippedCases || 0;
  if (casesBanner) {
    if (skippedCases > 0) {
      casesBanner.style.display = 'block';
      casesBanner.textContent =
        `Skipped ${skippedCases} case line${skippedCases === 1 ? '' : 's'} (use Folder -> Syllabus Auto-Import for cases).`;
    } else {
      casesBanner.style.display = 'none';
      casesBanner.textContent = '';
    }
  }

  if (!_state.nodes.length) {
    listEl.innerHTML = '<div class="ss-empty">No folders parsed yet.</div>';
    _updateActionSummary();
    return;
  }

  listEl.innerHTML = '';
  for (const node of _state.nodes) {
    const row = document.createElement('div');
    row.className = 'ss-row';
    if (node.status === 'exists') row.classList.add('is-exists');
    if (node.status === 'skip_case') row.classList.add('is-skip-case');
    row.style.paddingLeft = `${8 + Math.max(0, node.depth) * 22}px`;

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(node.checked);
    cb.disabled = node.status !== 'create' || _state.isCreating;
    cb.addEventListener('change', () => {
      node.checked = cb.checked;
      _updateActionSummary();
    });
    row.appendChild(cb);

    if (node.status === 'create') {
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'ss-name-input';
      inp.value = node.name;
      inp.disabled = _state.isCreating;
      inp.setAttribute('aria-label', `Folder name for ${node.rawName}`);
      inp.addEventListener('input', () => {
        node.name = inp.value;
        _updateActionSummary();
      });
      row.appendChild(inp);
    } else {
      const lbl = document.createElement('span');
      lbl.className = 'ss-row-label';
      lbl.textContent = node.name;
      lbl.title = node.name;
      row.appendChild(lbl);
    }

    if (node.status === 'exists') {
      const badge = document.createElement('span');
      badge.className = 'ss-badge exists';
      badge.textContent = 'Exists (will reuse)';
      row.appendChild(badge);
    } else if (node.status === 'skip_case') {
      const badge = document.createElement('span');
      badge.className = 'ss-badge';
      badge.textContent = 'Skipped case';
      row.appendChild(badge);
    }

    listEl.appendChild(row);
  }

  _updateActionSummary();
}

function _reparseAndRender() {
  const ta = document.getElementById('ss-paste-input');
  const depthSel = document.getElementById('ss-depth-select');
  const skipCb = document.getElementById('ss-skip-cases');
  const keepCb = document.getElementById('ss-keep-prefix');

  const rawText = ta?.value || '';
  const maxDepth = Number(depthSel?.value || 2);
  const skipCases = skipCb ? skipCb.checked : true;
  const keepPrefix = keepCb ? keepCb.checked : true;

  const parsed = parseSyllabusToFolderTree(rawText, {
    existingFolders: S.folders || [],
    subjectId: _state.subjectId,
    parentFolderId: _state.parentFolderId,
    maxDepth,
    skipCases,
    keepPrefix,
  });

  _state.nodes = parsed.nodes;
  _state.stats = parsed.stats;
  _renderPreviewList();
}

function _setCreating(flag) {
  _state.isCreating = Boolean(flag);
  const ids = [
    'ss-paste-input', 'ss-depth-select', 'ss-skip-cases',
    'ss-keep-prefix', 'ss-clear-btn', 'ss-cancel-btn', 'ss-close-top',
  ];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el) el.disabled = _state.isCreating;
  }
  _renderPreviewList();
}

async function _submitScaffold() {
  if (_state.isCreating) return;
  const plan = flattenSelectedScaffoldNodes(_state.nodes);
  const toCreateCount = plan.filter(n => n.status === 'create' && String(n.name || '').trim()).length;
  if (toCreateCount === 0) return;

  _setCreating(true);
  const idMap = new Map();
  const expandFolderIds = new Set();
  if (_state.parentFolderId) expandFolderIds.add(_state.parentFolderId);

  let createdCount = 0;

  try {
    for (const node of plan) {
      if (node.status === 'exists') {
        if (node.existingFolderId) {
          idMap.set(node.tempKey, node.existingFolderId);
        }
        continue;
      }
      if (node.status !== 'create') continue;

      const cleanName = String(node.name || '').trim();
      if (!cleanName) continue;

      const realParentId = node.parentTempKey
        ? (idMap.get(node.parentTempKey) ?? _state.parentFolderId ?? null)
        : (_state.parentFolderId || null);

      const created = await dbCreateFolder(
        _state.subjectId,
        cleanName,
        'custom',
        realParentId,
        { skipDriveSync: true },
      );
      const newId = typeof created === 'string' ? created : created?.id;
      if (newId) {
        idMap.set(node.tempKey, newId);
        createdCount += 1;
        if (realParentId) expandFolderIds.add(realParentId);
      }
    }

    // Expand target subject and parent folders so newly scaffolded tree is visible
    if (_state.subjectId && S.collapsedSubj && typeof S.collapsedSubj === 'object') {
      S.collapsedSubj[_state.subjectId] = false;
    }
    if (S.expandedFold && typeof S.expandedFold === 'object') {
      for (const fid of expandFolderIds) {
        S.expandedFold[fid] = true;
      }
    }

    try {
      const lib = await import('./library.js');
      lib.renderLibrary?.();
    } catch (err) {
      console.warn('[syllabus-scaffold] renderLibrary failed:', err);
    }

    if (S.driveToken) {
      try {
        const drive = await import('./drive.js');
        drive.scheduleDriveOrganize?.(800);
      } catch (err) {
        console.warn('[syllabus-scaffold] scheduleDriveOrganize failed:', err);
      }
    }

    toast(`Created ${createdCount} folder${createdCount === 1 ? '' : 's'}`);
    _setCreating(false);
    document.getElementById('mo-syllabus-scaffold')?.classList.remove('open');
  } catch (err) {
    _setCreating(false);
    throw err;
  }
}

/**
 * Opens the Syllabus-to-Folder Scaffolding modal.
 * @param {{ subjectId: string|null, parentFolderId?: string|null }} opts
 */
export function openSyllabusScaffoldModal({ subjectId, parentFolderId = null } = {}) {
  if (typeof document === 'undefined') return;
  _ensureScaffoldModal();

  const parentFolder = parentFolderId
    ? (S.folders || []).find(f => f && f.id === parentFolderId) || null
    : null;
  const resolvedSubjectId = subjectId || parentFolder?.subject_id || null;
  const subject = resolvedSubjectId
    ? (S.subjects || []).find(s => s && s.id === resolvedSubjectId) || null
    : null;

  _state = {
    subjectId: resolvedSubjectId,
    parentFolderId: parentFolder?.id || null,
    nodes: [],
    stats: { totalParsed: 0, toCreate: 0, existingReused: 0, skippedCases: 0 },
    isCreating: false,
  };

  const subtitleEl = document.getElementById('ss-target-subtitle');
  if (subtitleEl) {
    const subjLabel = subject?.name || 'Subject';
    subtitleEl.innerHTML = parentFolder
      ? `Target: <strong>${_escapeHtml(subjLabel)}</strong> / <strong>${_escapeHtml(parentFolder.name)}</strong>`
      : `Target Subject: <strong>${_escapeHtml(subjLabel)}</strong>`;
  }

  const refBanner = document.getElementById('ss-ref-banner');
  if (refBanner) {
    const pdfName = _resolveInheritedRefPdfName(resolvedSubjectId, parentFolder?.id || null);
    if (pdfName) {
      refBanner.className = 'ss-ref-banner has-ref';
      refBanner.textContent = `All created folders will automatically inherit Default Reference PDF: ${pdfName}`;
    } else {
      refBanner.className = 'ss-ref-banner';
      refBanner.textContent =
        'No Default Reference PDF is set for this subject yet. You can assign one anytime from the subject menu.';
    }
  }

  const ta = document.getElementById('ss-paste-input');
  if (ta) ta.value = '';
  const depthSel = document.getElementById('ss-depth-select');
  if (depthSel) depthSel.value = '2';
  const skipCb = document.getElementById('ss-skip-cases');
  if (skipCb) skipCb.checked = true;
  const keepCb = document.getElementById('ss-keep-prefix');
  if (keepCb) keepCb.checked = true;

  _reparseAndRender();

  const modal = document.getElementById('mo-syllabus-scaffold');
  modal?.classList.add('open');
  setTimeout(() => ta?.focus(), 20);
}
