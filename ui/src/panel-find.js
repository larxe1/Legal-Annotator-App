// ═══════════════════════════════════════════════
// PANEL FIND & UNIFIED CTRL+F ROUTER
// Single capture-phase Ctrl+F authority across the entire app:
// - Focus-aware routing between open side panels (#notepad-panel, #ann-panel, #group-notes-panel)
//   and the expandable multi-scope search panel (#search-panel).
// - Uses CSS Custom Highlight API so editable note HTML is never mutated.
// ═══════════════════════════════════════════════

import { openSearch } from './search.js';

export const PANEL_IDS = ['notepad-panel', 'ann-panel', 'group-notes-panel'];
const MAIN_SURFACE_IDS = ['folder-doc-viewer', 'canvas-scroll', 'viewer-wrap', 'content-area', 'search-panel', 'goodnotes-home'];

const HL_ALL = 'panel-find-all';
const HL_CUR = 'panel-find-cur';
const HL_JUMP = 'panel-find-jump';

function _hasHighlightAPI() {
  return typeof CSS !== 'undefined' && Boolean(CSS.highlights) && typeof Highlight !== 'undefined';
}

let _bar = null;
let _panel = null; // panel element the bar is attached to
let _ranges = [];
let _idx = -1;
let _debounce = null;
let _lastSurfaceId = null; // 'notepad-panel' | 'ann-panel' | 'group-notes-panel' | 'main' | null
let _jumpClearTimer = null;
const _observedPanels = new WeakSet();
let _wiredGlobal = false;

export function getPanelSearchRootIds(panelId) {
  if (panelId === 'notepad-panel') {
    return ['np-editor', 'np-digest-editor', 'np-highlights-pane'];
  }
  if (panelId === 'ann-panel') {
    return ['ann-notes', 'note-editor'];
  }
  if (panelId === 'group-notes-panel') {
    return ['gnotes-doc-body'];
  }
  return [];
}

function isVisible(el) {
  if (!el) return false;
  if (el.hidden) return false;
  if (el.style && el.style.display === 'none') return false;
  if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
  if (typeof getComputedStyle === 'function') {
    try {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    } catch {}
  }
  return true;
}

function _nodeContains(container, node) {
  if (!container || !node) return false;
  if (container === node) return true;
  if (typeof container.contains === 'function') {
    try {
      if (container.contains(node)) return true;
    } catch {}
  }
  // Walk parentNode fallback for lightweight test mocks
  let cur = node.parentNode || node.parentElement || null;
  let guard = 0;
  while (cur && guard++ < 40) {
    if (cur === container) return true;
    cur = cur.parentNode || cur.parentElement || null;
  }
  return false;
}

function _isPanelOpen(el) {
  return Boolean(el && el.classList && el.classList.contains('open'));
}

// Pure, testable Ctrl+F focus-aware router
export function resolveCtrlFTarget(opts = {}) {
  const getById = opts.getElementById || ((id) => (typeof document !== 'undefined' ? document.getElementById(id) : null));
  const activeEl = opts.activeElement !== undefined
    ? opts.activeElement
    : (typeof document !== 'undefined' ? document.activeElement : null);
  const selNode = opts.selectionAnchorNode !== undefined
    ? opts.selectionAnchorNode
    : (typeof window !== 'undefined' ? window.getSelection?.()?.anchorNode || null : null);
  const lastSurface = opts.lastSurfaceId !== undefined ? opts.lastSurfaceId : _lastSurfaceId;

  const openPanels = [];
  for (const id of PANEL_IDS) {
    const el = getById(id);
    if (_isPanelOpen(el)) openPanels.push(el);
  }

  if (!openPanels.length) {
    return { target: 'global', panel: null };
  }

  // 1. Active element inside an open side panel -> route to that panel
  if (activeEl) {
    for (const p of openPanels) {
      if (_nodeContains(p, activeEl)) {
        return { target: 'panel', panel: p };
      }
    }
    // Explicitly focused inside main viewer, folder notes editor, or global search -> route to global
    for (const mid of MAIN_SURFACE_IDS) {
      const mEl = getById(mid);
      if (mEl && _nodeContains(mEl, activeEl)) {
        return { target: 'global', panel: null };
      }
    }
  }

  // 2. Current non-empty text selection inside an open side panel -> route to that panel
  if (selNode) {
    for (const p of openPanels) {
      if (_nodeContains(p, selNode)) {
        return { target: 'panel', panel: p };
      }
    }
    for (const mid of MAIN_SURFACE_IDS) {
      const mEl = getById(mid);
      if (mEl && _nodeContains(mEl, selNode)) {
        return { target: 'global', panel: null };
      }
    }
  }

  // 3. Most recently interacted surface is an open side panel -> route to that panel
  if (lastSurface && lastSurface !== 'main') {
    const matched = openPanels.find((p) => p.id === lastSurface);
    if (matched) return { target: 'panel', panel: matched };
  }

  // 4. Default -> global multi-scope search (never hijacked by background side panel)
  return { target: 'global', panel: null };
}

export function setLastInteractedSurface(surfaceId) {
  _lastSurfaceId = surfaceId || null;
}

export function getLastInteractedSurface() {
  return _lastSurfaceId;
}

// Areas of the open panel that contain readable note/doc text
export function searchRoots(panel, getById = (id) => document.getElementById(id)) {
  if (!panel) return [];
  return getPanelSearchRootIds(panel.id)
    .map((id) => getById(id))
    .filter(isVisible);
}

// Build DOM Range matches across text nodes inside a root element, handling inline tags & whitespace
function _findRangesInElement(root, rawQuery) {
  const normQ = String(rawQuery || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!root || !normQ || typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') {
    return [];
  }

  const walker = document.createTreeWalker(root, typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4);
  const chars = [];
  const charNodes = [];
  const charOffsets = [];
  let prevWasSpace = true;

  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const pTag = n.parentElement?.tagName;
    if (pTag === 'SCRIPT' || pTag === 'STYLE' || pTag === 'NOSCRIPT') continue;
    const val = n.nodeValue || '';
    if (!val) continue;

    // Insert soft boundary between adjacent block elements if text ran together without whitespace
    for (let i = 0; i < val.length; i++) {
      const ch = val[i];
      if (/\s/.test(ch)) {
        if (!prevWasSpace) {
          chars.push(' ');
          charNodes.push(n);
          charOffsets.push(i);
          prevWasSpace = true;
        }
      } else {
        chars.push(ch);
        charNodes.push(n);
        charOffsets.push(i);
        prevWasSpace = false;
      }
    }
  }

  if (!chars.length) return [];
  const hay = chars.join('').toLowerCase();
  const ranges = [];
  let pos = 0;

  while (pos < hay.length) {
    const idx = hay.indexOf(normQ, pos);
    if (idx < 0) break;
    const endIdx = idx + normQ.length - 1;
    const startNode = charNodes[idx];
    const startOff = charOffsets[idx];
    const endNode = charNodes[endIdx];
    const endOff = charOffsets[endIdx] + 1;

    if (startNode && endNode) {
      try {
        const r = document.createRange();
        r.setStart(startNode, Math.min(startOff, startNode.nodeValue.length));
        r.setEnd(endNode, Math.min(endOff, endNode.nodeValue.length));
        ranges.push(r);
      } catch {}
    }
    pos = idx + normQ.length;
  }

  return ranges;
}

function buildBar() {
  const bar = document.createElement('div');
  bar.id = 'panel-find-bar';
  bar.innerHTML = `
    <input id="pf-input" type="text" placeholder="Find in panel…" autocomplete="off" spellcheck="false">
    <span id="pf-count"></span>
    <button id="pf-prev" type="button" title="Previous (Shift+Enter)">▲</button>
    <button id="pf-next" type="button" title="Next (Enter)">▼</button>
    <button id="pf-expand-global" type="button" title="Expand to multi-scope search">Expand ↗</button>
    <button id="pf-close" type="button" title="Close (Esc)">✕</button>`;

  const input = bar.querySelector('#pf-input');
  input.addEventListener('input', () => {
    clearTimeout(_debounce);
    _debounce = setTimeout(() => runFind(true), 150);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      step(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePanelFind();
    }
  });
  bar.querySelector('#pf-prev').addEventListener('click', () => step(-1));
  bar.querySelector('#pf-next').addEventListener('click', () => step(1));
  bar.querySelector('#pf-expand-global').addEventListener('click', () => {
    const currentQuery = input.value.trim();
    const fromGroupSubjId = _panel?.id === 'group-notes-panel'
      ? (_panel.dataset?.subjectId || null)
      : null;
    closePanelFind();
    openSearch({ query: currentQuery, expanded: true, activeGroupSubjectId: fromGroupSubjId });
  });
  bar.querySelector('#pf-close').addEventListener('click', closePanelFind);
  return bar;
}

function _ensurePanelObserved(panel) {
  if (!panel || _observedPanels.has(panel)) return;
  _observedPanels.add(panel);

  const refresh = () => {
    if (!_bar || _bar.style.display === 'none' || _panel !== panel) return;
    clearTimeout(_debounce);
    _debounce = setTimeout(() => runFind(false), 250);
  };

  panel.addEventListener('input', (e) => {
    if (e.target?.id !== 'pf-input') refresh();
  });
  panel.addEventListener('click', (e) => {
    if (e.target?.closest?.('.ap-tab, .gn-doc-tab, .np-tab')) refresh();
  });

  if (typeof MutationObserver !== 'undefined') {
    let wasOpen = _isPanelOpen(panel);
    new MutationObserver(() => {
      const nowOpen = _isPanelOpen(panel);
      if (nowOpen && !wasOpen) {
        _lastSurfaceId = panel.id;
      } else if (!nowOpen && wasOpen) {
        if (_lastSurfaceId === panel.id) _lastSurfaceId = 'main';
        if (_panel === panel) closePanelFind();
      }
      wasOpen = nowOpen;
    }).observe(panel, { attributes: true, attributeFilter: ['class'] });
  }
}

export function openPanelFind(panel, initialQuery = null) {
  if (!panel) return;
  _ensurePanelObserved(panel);
  if (!_bar) _bar = buildBar();
  if (_panel !== panel || !_bar.isConnected) {
    _panel = panel;
    // Sit directly under the panel header so nothing is covered
    const header = panel.querySelector(':scope > .np-hd, :scope > .ap-hd, :scope > .gn-panel-hd');
    if (header) header.after(_bar);
    else panel.prepend(_bar);
  }
  _bar.style.display = 'flex';
  _lastSurfaceId = panel.id;

  const input = _bar.querySelector('#pf-input');
  if (typeof initialQuery === 'string') {
    input.value = initialQuery;
  } else {
    // Pre-fill with currently selected text inside this panel (if any)
    const selObj = typeof window !== 'undefined' ? window.getSelection?.() : null;
    const sel = selObj?.toString().trim();
    if (sel && sel.length < 100 && !sel.includes('\n') && (!selObj.anchorNode || _nodeContains(panel, selObj.anchorNode))) {
      input.value = sel;
    }
  }
  input.focus();
  input.select();
  runFind(true);
}

export function closePanelFind() {
  if (_bar) _bar.style.display = 'none';
  clearHighlights();
  _ranges = [];
  _idx = -1;
}

function clearHighlights() {
  if (_hasHighlightAPI()) {
    CSS.highlights.delete(HL_ALL);
    CSS.highlights.delete(HL_CUR);
    CSS.highlights.delete(HL_JUMP);
  }
}

function runFind(resetIdx) {
  if (!_panel || !_bar || _bar.style.display === 'none') return;
  const q = _bar.querySelector('#pf-input').value.trim();
  const countEl = _bar.querySelector('#pf-count');
  clearHighlights();
  _ranges = [];
  if (!q) {
    countEl.textContent = '';
    _idx = -1;
    return;
  }

  for (const root of searchRoots(_panel)) {
    const found = _findRangesInElement(root, q);
    for (let i = 0; i < found.length; i++) _ranges.push(found[i]);
  }

  if (!_ranges.length) {
    countEl.textContent = 'No matches';
    _idx = -1;
    return;
  }
  if (resetIdx || _idx < 0 || _idx >= _ranges.length) _idx = 0;
  if (_hasHighlightAPI()) CSS.highlights.set(HL_ALL, new Highlight(..._ranges));
  showCurrent();
}

function step(dir) {
  if (!_ranges.length) {
    runFind(true);
    return;
  }
  _idx = (_idx + dir + _ranges.length) % _ranges.length;
  showCurrent();
}

function showCurrent() {
  const r = _ranges[_idx];
  if (!r) return;
  _bar.querySelector('#pf-count').textContent = `${_idx + 1} / ${_ranges.length}`;
  if (_hasHighlightAPI()) {
    CSS.highlights.set(HL_CUR, new Highlight(r));
  } else if (typeof window !== 'undefined' && window.getSelection) {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  }
  const el = r.startContainer?.parentElement;
  el?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
}

// Highlight & scroll to a phrase inside any readable/editable DOM container
// (Folder Notes editor, Notepad, Case Digest, Group Docs viewer)
export function highlightAndScrollInElement(rootEl, query, occurrenceIdx = 0) {
  if (!rootEl || !query) return false;
  const ranges = _findRangesInElement(rootEl, query);
  if (!ranges.length) return false;

  const targetIdx = ((occurrenceIdx % ranges.length) + ranges.length) % ranges.length;
  const targetRange = ranges[targetIdx];

  clearTimeout(_jumpClearTimer);
  if (_hasHighlightAPI()) {
    CSS.highlights.set(HL_ALL, new Highlight(...ranges));
    CSS.highlights.set(HL_CUR, new Highlight(targetRange));
    CSS.highlights.set(HL_JUMP, new Highlight(targetRange));
    _jumpClearTimer = setTimeout(() => {
      if (!_bar || _bar.style.display === 'none') {
        clearHighlights();
      } else {
        CSS.highlights.delete(HL_JUMP);
      }
    }, 6000);
  } else if (typeof window !== 'undefined' && window.getSelection) {
    try {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(targetRange);
    } catch {}
  }

  const anchorEl = targetRange.startContainer?.parentElement || rootEl;
  if (typeof anchorEl?.scrollIntoView === 'function') {
    anchorEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  return true;
}

function _recordSurfaceFromTarget(target) {
  if (!target) return;
  // Check side panels first
  for (const id of PANEL_IDS) {
    const p = document.getElementById(id);
    if (p && _nodeContains(p, target)) {
      _lastSurfaceId = id;
      return;
    }
  }
  // Check main viewer / folder notes / search / desk surfaces
  for (const id of MAIN_SURFACE_IDS) {
    const m = document.getElementById(id);
    if (m && _nodeContains(m, target)) {
      _lastSurfaceId = 'main';
      return;
    }
  }
}

export function initPanelFind() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  if (!_wiredGlobal) {
    _wiredGlobal = true;

    // Track last interacted surface across panels vs main viewer/folder notes
    document.addEventListener('mousedown', (e) => _recordSurfaceFromTarget(e.target), true);
    document.addEventListener('focusin', (e) => _recordSurfaceFromTarget(e.target), true);

    // Single capture-phase Ctrl+F / Cmd+F router across the entire app
    window.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || String(e.key || '').toLowerCase() !== 'f') return;
      e.preventDefault();
      e.stopImmediatePropagation();

      const routed = resolveCtrlFTarget();
      if (routed.target === 'panel' && routed.panel) {
        openPanelFind(routed.panel);
      } else {
        openSearch({ prefillSelection: true });
      }
    }, true);
  }

  for (const id of PANEL_IDS) {
    const p = document.getElementById(id);
    if (p) _ensurePanelObserved(p);
  }
}
