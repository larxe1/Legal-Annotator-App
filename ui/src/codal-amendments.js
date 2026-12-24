// ═══════════════════════════════════════════════════════════════════════════
// Amended Codal Overlay — Store, Page Badges, Floating Reader Card & Editor
// ═══════════════════════════════════════════════════════════════════════════

import { db } from './db.js';
import { S } from './state.js';
import { safeStorageGet, safeStorageSet, safeStorageRemove } from './storage.js';
import { canonicalPdfId, parseNoteSourceMeta } from './codal-ref-engine.js';
import { buildAmendedTextHtmlWithHighlights, findMatchingAmendment } from './bulk-annotate-engine.js';
import { openModal, closeModal, toast, toastError } from './ui.js';

const LOCAL_AMEND_PREFIX = 'local_amendments_';

// Per-truePdfId in-memory cache and inflight request deduplication
const _amendCacheByPdf = new Map();
const _amendInflightByPdf = new Map();

let _initialized = false;
let _activeCardState = null; // { pdfId, amendmentId, locked, anchorRect }
let _editorState = null;     // { pdfId, page, anchorRects, provisionKey, altKeys, ruleContext, existingAmendment }
let _pendingCardSelection = null; // { amendmentId, quote, startOffset, endOffset }

// ─── Internal Helpers ────────────────────────────────────────────────────────

function _resolveTruePdfId(pdfOrId) {
  if (!pdfOrId) return '';
  const resolved = canonicalPdfId(pdfOrId, S.pdfs || []);
  if (resolved) return resolved;
  if (typeof pdfOrId === 'string') return pdfOrId.trim();
  if (typeof pdfOrId === 'object') return String(pdfOrId.linked_pdf_id || pdfOrId.id || '').trim();
  return '';
}

function _makeId(prefix = 'amend') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function _escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function _sanitizeInlineHtml(rawHtml) {
  let html = String(rawHtml ?? '');
  html = html.replace(/<(script|iframe|object|embed|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  html = html.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  html = html.replace(/href\s*=\s*["']\s*javascript:[^"']*["']/gi, 'href="#"');
  return html.trim();
}

function _stripHtmlToPlain(html) {
  return String(html ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function _stripOuterNoteWrapper(noteHtml) {
  const s = String(noteHtml || '');
  const m = s.match(/^\s*<div\s+data-note-type=["'](?:case|general)["'][^>]*>([\s\S]*)<\/div>\s*$/i);
  return _sanitizeInlineHtml(m ? m[1] : s);
}

function _normalizeAnchorRects(rects) {
  if (!Array.isArray(rects)) return [];
  const out = [];
  for (const r of rects) {
    if (!r || typeof r !== 'object') continue;
    const item = {
      x: Number(r.x) || 0,
      y: Number(r.y) || 0,
      w: Number(r.w) || 0,
      h: Number(r.h) || 0,
      n: 1,
    };
    const pNum = Number(r.p);
    if (Number.isFinite(pNum) && pNum > 0) {
      item.p = Math.floor(pNum);
    }
    out.push(item);
  }
  return out;
}

function _normalizeNoteEntry(n, idx = 0) {
  if (!n || typeof n !== 'object') return null;
  return {
    id: String(n.id || _makeId('anote')),
    note_html: String(n.note_html || ''),
    order_index: Number.isFinite(Number(n.order_index)) ? Number(n.order_index) : idx,
    created_at: String(n.created_at || new Date().toISOString()),
  };
}

function _dedupeNoteEntries(notes = []) {
  if (!Array.isArray(notes)) return [];
  const seenIds = new Set();
  const seenSignatures = new Set();
  const out = [];
  for (let i = 0; i < notes.length; i++) {
    const norm = _normalizeNoteEntry(notes[i], out.length);
    if (!norm) continue;
    if (seenIds.has(norm.id)) continue;
    const { folderId } = parseNoteSourceMeta(norm.note_html);
    const plain = _stripHtmlToPlain(norm.note_html);
    const sig = plain ? `${folderId || ''}::${plain}` : '';
    if (sig && seenSignatures.has(sig)) continue;
    seenIds.add(norm.id);
    if (sig) seenSignatures.add(sig);
    norm.order_index = out.length;
    out.push(norm);
  }
  return out;
}

function _phraseQuoteKey(quote) {
  return String(quote || '').trim().replace(/\s+/g, ' ');
}

function _normalizePhraseEntry(p) {
  if (!p || typeof p !== 'object') return null;
  const quote = String(p.quote || '').trim();
  const startOffset = Number.isFinite(Number(p.startOffset)) ? Math.max(0, Number(p.startOffset)) : 0;
  const endOffset = Number.isFinite(Number(p.endOffset)) ? Math.max(startOffset, Number(p.endOffset)) : startOffset;
  const tags = Array.isArray(p.tags)
    ? [...new Set(p.tags.map(t => String(t || '').trim()).filter(Boolean))]
    : [];
  const notes = _dedupeNoteEntries(Array.isArray(p.notes) ? p.notes : []);
  return {
    id: String(p.id || _makeId('aphrase')),
    quote,
    startOffset,
    endOffset,
    hex_color: String(p.hex_color || S.activeColor || '#c9a84c'),
    tags,
    notes,
  };
}

function _mergePhraseEntries(existingPhrases = [], incomingPhrases = [], mergePhrases = true) {
  const baseList = mergePhrases && Array.isArray(existingPhrases) ? existingPhrases : [];
  const nextList = [];
  const byId = new Map();
  const byQuoteKey = new Map();

  const register = (raw, isIncoming) => {
    const norm = _normalizePhraseEntry(raw);
    if (!norm || !norm.quote) return;
    const qKey = _phraseQuoteKey(norm.quote);
    const existing = byId.get(norm.id) || (qKey ? byQuoteKey.get(qKey) : null);
    if (existing) {
      existing.tags = [...new Set([...(existing.tags || []), ...norm.tags])];
      existing.notes = _dedupeNoteEntries([...(existing.notes || []), ...norm.notes]);
      if (isIncoming && raw.hex_color) {
        existing.hex_color = norm.hex_color;
      }
      if (norm.endOffset > norm.startOffset && (existing.endOffset <= existing.startOffset || !isIncoming)) {
        existing.startOffset = norm.startOffset;
        existing.endOffset = norm.endOffset;
      }
      return;
    }
    nextList.push(norm);
    byId.set(norm.id, norm);
    if (qKey) byQuoteKey.set(qKey, norm);
  };

  for (const p of baseList) register(p, false);
  for (const p of (Array.isArray(incomingPhrases) ? incomingPhrases : [])) register(p, true);
  return nextList;
}

function _normalizeAmendmentRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const nowIso = new Date().toISOString();
  const pdfFileId = _resolveTruePdfId(raw.pdf_file_id || raw.pdfId);
  const altRaw = Array.isArray(raw.alt_keys)
    ? raw.alt_keys
    : (Array.isArray(raw.altKeys) ? raw.altKeys : []);
  const altKeys = [...new Set(altRaw.map(k => String(k || '').trim().toLowerCase()).filter(Boolean))];
  const ruleRaw = raw.rule_context !== undefined ? raw.rule_context : raw.ruleContext;
  const ruleContext = ruleRaw != null && String(ruleRaw).trim() ? String(ruleRaw).trim() : null;
  const srcRaw = raw.amendment_source !== undefined ? raw.amendment_source : raw.amendmentSource;
  const amendmentSource = srcRaw != null && String(srcRaw).trim() ? String(srcRaw).trim() : null;

  return {
    id: String(raw.id || _makeId('amend')),
    pdf_file_id: pdfFileId,
    provision_key: String(raw.provision_key || raw.provisionKey || '').trim().toLowerCase(),
    alt_keys: altKeys,
    provision_label: String(raw.provision_label || raw.provisionLabel || 'Amended Provision').trim(),
    rule_context: ruleContext,
    page: Math.max(1, parseInt(raw.page, 10) || 1),
    anchor_rects: _normalizeAnchorRects(raw.anchor_rects || raw.anchorRects || []),
    amended_text: String(raw.amended_text ?? raw.amendedText ?? ''),
    amendment_source: amendmentSource,
    overview_notes: _dedupeNoteEntries(
      Array.isArray(raw.overview_notes) ? raw.overview_notes : (Array.isArray(raw.overviewNotes) ? raw.overviewNotes : [])
    ),
    phrases: _mergePhraseEntries([], Array.isArray(raw.phrases) ? raw.phrases : [], false),
    dim_old_text: Boolean(raw.dim_old_text ?? raw.dimOldText),
    updated_at: String(raw.updated_at || nowIso),
    created_at: String(raw.created_at || nowIso),
  };
}

function _saveLocalAmendments(truePdfId, list) {
  if (!truePdfId) return;
  const clean = Array.isArray(list) ? list : [];
  _amendCacheByPdf.set(truePdfId, clean);
  safeStorageSet(LOCAL_AMEND_PREFIX + truePdfId, JSON.stringify(clean), clean);
}

function _dispatchAmendmentsChanged(truePdfId, amendmentId = null) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  if (typeof CustomEvent !== 'function') return;
  try {
    window.dispatchEvent(new CustomEvent('la:amendments-changed', {
      detail: { pdfId: truePdfId, amendmentId },
    }));
  } catch {}
}

function _normalizeRuleContextToken(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  const mRule = s.match(/rule[\s:]*([0-9]+[a-z\-]*)/i);
  if (mRule) return `rule:${mRule[1].toLowerCase()}`;
  const mArt = s.match(/art(?:icle)?[\s:]*([ivxlcdm]+)/i);
  if (mArt) return `art:${mArt[1].toLowerCase()}`;
  return s;
}

function _extractRuleTokenFromKey(key) {
  const s = String(key || '').trim().toLowerCase();
  const pipe = s.indexOf('|');
  if (pipe <= 0) return '';
  return s.slice(0, pipe);
}

function _parseProvisionInput(provisionLabel, fallbackKey = '', fallbackRuleContext = '') {
  const label = String(provisionLabel || '').trim();
  const altKeys = new Set();
  let ruleContext = fallbackRuleContext ? String(fallbackRuleContext).trim() : '';
  let contextPrefix = '';

  const ruleMatch = label.match(/\bRule\s+(\d+[A-Za-z\-]*)\b/i);
  if (ruleMatch) {
    ruleContext = `Rule ${ruleMatch[1]}`;
    contextPrefix = `rule:${ruleMatch[1].toLowerCase()}`;
  } else {
    const romanMatch = label.match(/\b(?:Articles?|Arts?\.?)\s+(XX(?:V|IV|I{1,3})?|X(?:IX|VIII|VII|VI|V|IV|I{1,3})?|IX|VIII|VII|VI|V|IV|I{1,3})\b(?=[\s,]*(?:Sections?|Secs?\.?|§))/i);
    if (romanMatch) {
      const roman = romanMatch[1].toUpperCase();
      ruleContext = `Art. ${roman}`;
      contextPrefix = `art:${roman.toLowerCase()}`;
    } else if (ruleContext) {
      const normCtx = _normalizeRuleContextToken(ruleContext);
      if (normCtx.startsWith('rule:') || normCtx.startsWith('art:')) {
        contextPrefix = normCtx;
      }
    }
  }

  let baseKey = '';
  const secMatch = label.match(/(?:Sections?|Secs?\.?|§§?)\s*(\d+[A-Za-z\-]*)/i);
  const artMatch = !secMatch && label.match(/(?:Articles?|Arts?\.?)\s*(\d+[A-Za-z\-]*)/i);
  const bareRuleMatch = !secMatch && !artMatch && ruleMatch;

  if (secMatch) {
    baseKey = `section:${secMatch[1].toLowerCase()}`;
  } else if (artMatch) {
    baseKey = `article:${artMatch[1].toLowerCase()}`;
  } else if (bareRuleMatch) {
    baseKey = `rule:${bareRuleMatch[1].toLowerCase()}`;
    contextPrefix = '';
  }

  const provisionKey = baseKey
    ? (contextPrefix ? `${contextPrefix}|${baseKey}` : baseKey)
    : (String(fallbackKey || '').trim().toLowerCase() || `custom:${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`);

  if (baseKey) {
    altKeys.add(baseKey);
    if (contextPrefix) altKeys.add(`${contextPrefix}|${baseKey}`);
  }

  const formerlyMatch = label.match(/\(\s*(?:formerly|old|previously)\s+(?:Section|Sec\.?|Article|Art\.?)?\s*(\d+[A-Za-z\-]*)\s*\)/i);
  if (formerlyMatch) {
    const oldNum = formerlyMatch[1].toLowerCase();
    const oldKind = artMatch ? 'article' : 'section';
    const oldBase = `${oldKind}:${oldNum}`;
    altKeys.add(oldBase);
    if (contextPrefix) altKeys.add(`${contextPrefix}|${oldBase}`);
  }

  altKeys.delete(provisionKey);
  return {
    provisionKey,
    altKeys: [...altKeys],
    ruleContext: ruleContext || null,
  };
}

// ─── 1. Synchronous Cache & Async Cloud Load ─────────────────────────────────

export function getCachedAmendmentsForPdfSync(truePdfId) {
  const id = _resolveTruePdfId(truePdfId);
  if (!id) return [];
  if (_amendCacheByPdf.has(id)) {
    return _amendCacheByPdf.get(id);
  }
  const raw = safeStorageGet(LOCAL_AMEND_PREFIX + id, null);
  if (!raw) {
    _amendCacheByPdf.set(id, []);
    return [];
  }
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const list = Array.isArray(parsed)
      ? parsed.map(_normalizeAmendmentRecord).filter(Boolean)
      : [];
    _amendCacheByPdf.set(id, list);
    return list;
  } catch {
    _amendCacheByPdf.set(id, []);
    return [];
  }
}

export async function loadAmendmentsForPdf(truePdfId, { forceRefresh = false } = {}) {
  const id = _resolveTruePdfId(truePdfId);
  if (!id) return [];

  if (!forceRefresh && _amendInflightByPdf.has(id)) {
    return _amendInflightByPdf.get(id);
  }

  const promise = (async () => {
    try {
      if (!db || typeof db.from !== 'function') {
        return getCachedAmendmentsForPdfSync(id);
      }
      const { data, error } = await db
        .from('codal_amendments')
        .select('*')
        .eq('pdf_file_id', id)
        .order('page', { ascending: true });

      if (error) {
        console.warn('[CodalAmendments] Cloud fetch warning, using local cache:', error);
        return getCachedAmendmentsForPdfSync(id);
      }

      if (Array.isArray(data)) {
        const normalized = data.map(_normalizeAmendmentRecord).filter(Boolean);
        _saveLocalAmendments(id, normalized);
        return normalized;
      }
      return getCachedAmendmentsForPdfSync(id);
    } catch (err) {
      console.warn('[CodalAmendments] Offline/error loading amendments, using local cache:', err);
      return getCachedAmendmentsForPdfSync(id);
    } finally {
      if (_amendInflightByPdf.get(id) === promise) {
        _amendInflightByPdf.delete(id);
      }
    }
  })();

  _amendInflightByPdf.set(id, promise);
  return promise;
}

export function findAmendmentForCitationSync(truePdfId, citation, { ruleContext = '' } = {}) {
  const id = _resolveTruePdfId(truePdfId);
  if (!id || !citation) return null;
  const list = getCachedAmendmentsForPdfSync(id);
  if (!list.length) return null;

  const citeObj = typeof citation === 'string'
    ? { key: citation }
    : citation;

  let citeKey = String(citeObj.key || '').trim().toLowerCase();
  if (!citeKey && citeObj.kind && citeObj.num !== undefined && citeObj.num !== null) {
    citeKey = `${String(citeObj.kind).toLowerCase()}:${String(citeObj.num).toLowerCase()}`;
  }
  if (!citeKey) return null;

  const reqRuleTok = _normalizeRuleContextToken(ruleContext);
  const reqRomanTok = citeObj.parentArticleRoman
    ? `art:${String(citeObj.parentArticleRoman).trim().toLowerCase()}`
    : '';
  const activeCtxTok = reqRuleTok || reqRomanTok;
  const ctxKey = activeCtxTok ? `${activeCtxTok}|${citeKey}` : '';

  const isContextCompatible = (amend) => {
    const amendCtxTok = _normalizeRuleContextToken(amend.rule_context)
      || _extractRuleTokenFromKey(amend.provision_key);
    if (activeCtxTok && amendCtxTok && activeCtxTok !== amendCtxTok) {
      return false;
    }
    return true;
  };

  let best = null;
  let bestScore = -1;

  for (const amend of list) {
    if (!amend || !isContextCompatible(amend)) continue;

    const pKey = String(amend.provision_key || '').toLowerCase();
    const altKeys = Array.isArray(amend.alt_keys) ? amend.alt_keys.map(k => String(k).toLowerCase()) : [];
    const amendCtxTok = _normalizeRuleContextToken(amend.rule_context)
      || _extractRuleTokenFromKey(pKey);
    const sameCtxBoost = (activeCtxTok && amendCtxTok === activeCtxTok) ? 100 : 0;

    let score = -1;
    if (ctxKey && pKey === ctxKey) {
      score = 1000 + sameCtxBoost;
    } else if (pKey === citeKey) {
      score = 900 + sameCtxBoost;
    } else if (ctxKey && altKeys.includes(ctxKey)) {
      score = 800 + sameCtxBoost;
    } else if (altKeys.includes(citeKey)) {
      score = 700 + sameCtxBoost;
    } else if (pKey.endsWith(`|${citeKey}`)) {
      score = (activeCtxTok && !amendCtxTok) ? 600 : (activeCtxTok ? 550 : 650) + sameCtxBoost;
    } else if (altKeys.some(ak => ak.endsWith(`|${citeKey}`))) {
      score = 500 + sameCtxBoost;
    }

    if (score > bestScore) {
      bestScore = score;
      best = amend;
    }
  }

  if (best) return best;

  // Fallback delegation to engine matcher when citation provides kind/num
  if (typeof findMatchingAmendment === 'function' && citeObj.num != null) {
    const secNum = {
      kind: citeObj.kind || 'section',
      num: String(citeObj.num),
      altNums: Array.isArray(citeObj.altNums) ? citeObj.altNums : [],
      parentArticleRoman: citeObj.parentArticleRoman || null,
    };
    return findMatchingAmendment(list, secNum, ruleContext || '') || null;
  }

  return null;
}

// ─── 2. Mutations (Local-First + Cloud Upsert/Delete) ───────────────────────

export async function upsertCodalAmendment(record, { mergePhrases = true } = {}) {
  const truePdfId = _resolveTruePdfId(record?.pdf_file_id || record?.pdfId || S.curPDF);
  if (!truePdfId) {
    throw new Error('pdf_file_id is required to save a codal amendment.');
  }

  const incoming = _normalizeAmendmentRecord({ ...record, pdf_file_id: truePdfId });
  if (!incoming) {
    throw new Error('Invalid codal amendment record.');
  }

  const list = [...getCachedAmendmentsForPdfSync(truePdfId)];
  const incCtx = _normalizeRuleContextToken(incoming.rule_context) || _extractRuleTokenFromKey(incoming.provision_key);

  let existingIdx = -1;
  if (record?.id) {
    existingIdx = list.findIndex(a => a.id === incoming.id);
  }
  if (existingIdx < 0 && incoming.provision_key) {
    existingIdx = list.findIndex(a => {
      if (a.provision_key !== incoming.provision_key) return false;
      const aCtx = _normalizeRuleContextToken(a.rule_context) || _extractRuleTokenFromKey(a.provision_key);
      if (incCtx && aCtx && incCtx !== aCtx) return false;
      return true;
    });
  }

  const nowIso = new Date().toISOString();
  let saved;

  if (existingIdx >= 0) {
    const existing = list[existingIdx];
    const hasIncomingRects = Array.isArray(record?.anchor_rects || record?.anchorRects)
      && (record.anchor_rects || record.anchorRects).length > 0;
    const mergedAltKeys = [...new Set([...(existing.alt_keys || []), ...(incoming.alt_keys || [])])];

    saved = {
      id: existing.id,
      pdf_file_id: truePdfId,
      provision_key: incoming.provision_key || existing.provision_key,
      alt_keys: mergedAltKeys,
      provision_label: incoming.provision_label || existing.provision_label,
      rule_context: incoming.rule_context !== null ? incoming.rule_context : existing.rule_context,
      page: (record?.page !== undefined && Number(record.page) > 0) ? incoming.page : existing.page,
      anchor_rects: hasIncomingRects ? incoming.anchor_rects : existing.anchor_rects,
      amended_text: incoming.amended_text || existing.amended_text,
      amendment_source: record?.amendment_source !== undefined || record?.amendmentSource !== undefined
        ? incoming.amendment_source
        : existing.amendment_source,
      overview_notes: _dedupeNoteEntries(
        mergePhrases
          ? [...(existing.overview_notes || []), ...(incoming.overview_notes || [])]
          : incoming.overview_notes
      ),
      phrases: _mergePhraseEntries(existing.phrases || [], incoming.phrases || [], mergePhrases),
      dim_old_text: (record?.dim_old_text !== undefined || record?.dimOldText !== undefined)
        ? incoming.dim_old_text
        : existing.dim_old_text,
      updated_at: nowIso,
      created_at: existing.created_at || nowIso,
    };
    list[existingIdx] = saved;
  } else {
    saved = {
      ...incoming,
      updated_at: nowIso,
      created_at: incoming.created_at || nowIso,
    };
    list.push(saved);
  }

  _saveLocalAmendments(truePdfId, list);

  const openTrueId = S.curPDF ? _resolveTruePdfId(S.curPDF) : '';
  if (openTrueId && openTrueId === truePdfId) {
    drawPageAmendments(saved.page);
  }
  if (_activeCardState && _activeCardState.amendmentId === saved.id) {
    _renderAmendmentCard(saved);
  }
  _dispatchAmendmentsChanged(truePdfId, saved.id);

  try {
    if (db && typeof db.from === 'function') {
      const { error } = await db
        .from('codal_amendments')
        .upsert(saved, { onConflict: 'id' });
      if (error) {
        console.warn('[CodalAmendments] Cloud upsert warning (saved locally):', error);
      }
    }
  } catch (err) {
    console.warn('[CodalAmendments] Offline/error during cloud upsert (saved locally):', err);
  }

  return saved;
}

export async function deleteCodalAmendment(truePdfId, amendmentId) {
  const id = _resolveTruePdfId(truePdfId || S.curPDF);
  if (!id || !amendmentId) return false;

  const list = getCachedAmendmentsForPdfSync(id);
  const target = list.find(a => a.id === amendmentId);
  const next = list.filter(a => a.id !== amendmentId);
  const existed = next.length !== list.length;

  _saveLocalAmendments(id, next);

  if (_activeCardState && _activeCardState.amendmentId === amendmentId) {
    closeAmendmentCard();
  }

  const openTrueId = S.curPDF ? _resolveTruePdfId(S.curPDF) : '';
  if (openTrueId && openTrueId === id && target?.page) {
    drawPageAmendments(target.page);
  }
  _dispatchAmendmentsChanged(id, amendmentId);

  try {
    if (db && typeof db.from === 'function') {
      const { error } = await db
        .from('codal_amendments')
        .delete()
        .eq('id', amendmentId);
      if (error) {
        console.warn('[CodalAmendments] Cloud delete warning (deleted locally):', error);
      }
    }
  } catch (err) {
    console.warn('[CodalAmendments] Offline/error during cloud delete (deleted locally):', err);
  }

  return existed;
}

export async function updateAmendmentPhrase(truePdfId, amendmentId, phraseId, updaterOrPatch) {
  const id = _resolveTruePdfId(truePdfId || S.curPDF);
  if (!id || !amendmentId || !phraseId) return null;

  const list = getCachedAmendmentsForPdfSync(id);
  const amend = list.find(a => a.id === amendmentId);
  if (!amend) return null;

  const idx = (amend.phrases || []).findIndex(p => p.id === phraseId);
  if (idx < 0) return null;

  const current = amend.phrases[idx];
  const cloned = {
    ...current,
    tags: [...(current.tags || [])],
    notes: (current.notes || []).map(n => ({ ...n })),
  };
  const updatedRaw = typeof updaterOrPatch === 'function'
    ? updaterOrPatch(cloned)
    : { ...cloned, ...(updaterOrPatch || {}) };

  const normalizedPhrase = _normalizePhraseEntry({ ...updatedRaw, id: current.id });
  if (!normalizedPhrase) return null;

  const nextPhrases = [...amend.phrases];
  nextPhrases[idx] = normalizedPhrase;

  return upsertCodalAmendment(
    { ...amend, phrases: nextPhrases },
    { mergePhrases: false }
  );
}

export async function deleteAmendmentPhrase(truePdfId, amendmentId, phraseId) {
  const id = _resolveTruePdfId(truePdfId || S.curPDF);
  if (!id || !amendmentId || !phraseId) return null;

  const list = getCachedAmendmentsForPdfSync(id);
  const amend = list.find(a => a.id === amendmentId);
  if (!amend) return null;

  const nextPhrases = (amend.phrases || []).filter(p => p.id !== phraseId);
  if (nextPhrases.length === (amend.phrases || []).length) return amend;

  return upsertCodalAmendment(
    { ...amend, phrases: nextPhrases },
    { mergePhrases: false }
  );
}

// ─── 3. Page Overlay Badges & Dim Old Text Veil ──────────────────────────────

export function drawPageAmendments(pageNum) {
  const pNum = Number(pageNum);
  const pg = S.pages?.[pNum];
  if (!pg || !pg.rendered || !pg.annOv || typeof document === 'undefined') return;

  const annOv = pg.annOv;
  if (typeof annOv.querySelectorAll === 'function') {
    annOv.querySelectorAll('.amend-layer').forEach(el => el.remove());
  }

  const truePdfId = S.curPDF ? _resolveTruePdfId(S.curPDF) : '';
  if (!truePdfId) return;

  const pageAmends = getCachedAmendmentsForPdfSync(truePdfId)
    .filter(a => Number(a.page) === pNum);
  if (!pageAmends.length) return;

  const layer = document.createElement('div');
  layer.className = 'amend-layer';

  for (let i = 0; i < pageAmends.length; i++) {
    const amend = pageAmends[i];
    const rects = Array.isArray(amend.anchor_rects) ? amend.anchor_rects : [];

    if (amend.dim_old_text && rects.length > 0) {
      for (const r of rects) {
        const veil = document.createElement('div');
        veil.className = 'amend-dim-veil';
        veil.dataset.amendId = amend.id;
        veil.style.pointerEvents = 'none';
        if (r.n === 1) {
          veil.style.left = `${((Number(r.x) || 0) * 100).toFixed(5)}%`;
          veil.style.top = `${((Number(r.y) || 0) * 100).toFixed(5)}%`;
          veil.style.width = `${((Number(r.w) || 0) * 100).toFixed(5)}%`;
          veil.style.height = `${((Number(r.h) || 0) * 100).toFixed(5)}%`;
        } else {
          veil.style.left = `${Number(r.x) || 0}px`;
          veil.style.top = `${Number(r.y) || 0}px`;
          veil.style.width = `${Number(r.w) || 0}px`;
          veil.style.height = `${Number(r.h) || 0}px`;
        }
        layer.appendChild(veil);
      }
    }

    const badge = document.createElement('button');
    badge.type = 'button';
    badge.className = 'amend-badge';
    badge.dataset.amendId = amend.id;
    badge.textContent = `AMENDED · ${amend.provision_label}`;
    badge.title = amend.amendment_source
      ? `${amend.provision_label} (${amend.amendment_source})`
      : `${amend.provision_label} — Open Amended Overlay`;

    const r0 = rects[0];
    if (r0 && r0.n === 1) {
      const topPct = Math.max(0.015, Math.min(0.93, Number(r0.y) || 0.02)) * 100;
      badge.style.top = `calc(${topPct.toFixed(4)}% + ${i * 4}px)`;
      badge.style.right = '12px';
    } else if (r0) {
      badge.style.top = `${Math.max(8, (Number(r0.y) || 12) + i * 28)}px`;
      badge.style.right = '12px';
    } else {
      badge.style.top = `${12 + i * 28}px`;
      badge.style.right = '12px';
    }

    badge.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openAmendmentCard(amend, badge);
    });

    layer.appendChild(badge);
  }

  annOv.appendChild(layer);
}

// ─── 4. Floating Reader Card (#codal-amend-card) ─────────────────────────────

function _getCardElements() {
  if (typeof document === 'undefined') return {};
  return {
    card: document.getElementById('codal-amend-card'),
    hd: document.getElementById('codal-amend-card-hd'),
    title: document.getElementById('codal-amend-card-title'),
    meta: document.getElementById('codal-amend-card-meta'),
    lockBtn: document.getElementById('codal-amend-lock-btn'),
    dimBtn: document.getElementById('codal-amend-dim-btn'),
    editBtn: document.getElementById('codal-amend-edit-btn'),
    delBtn: document.getElementById('codal-amend-delete-btn'),
    closeBtn: document.getElementById('codal-amend-close-btn'),
    selBar: document.getElementById('codal-amend-sel-bar'),
    selHint: document.getElementById('codal-amend-sel-hint'),
    hlBtn: document.getElementById('codal-amend-hl-btn'),
    body: document.getElementById('codal-amend-card-body'),
    overview: document.getElementById('codal-amend-card-overview'),
  };
}

function _getActiveCardAmendment() {
  if (!_activeCardState) return null;
  const list = getCachedAmendmentsForPdfSync(_activeCardState.pdfId);
  return list.find(a => a.id === _activeCardState.amendmentId) || null;
}

function _positionCard(card, anchorElOrRect) {
  if (!card || typeof window === 'undefined') return;
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const cardW = Math.min(500, vw - 24);
  const cardH = card.offsetHeight || 400;

  let rect = null;
  if (anchorElOrRect && typeof anchorElOrRect.getBoundingClientRect === 'function') {
    rect = anchorElOrRect.getBoundingClientRect();
  } else if (anchorElOrRect && typeof anchorElOrRect === 'object' && Number.isFinite(anchorElOrRect.left)) {
    rect = anchorElOrRect;
  }

  let left;
  let top;
  if (rect) {
    left = rect.right - cardW;
    if (left < 12) left = rect.left;
    if (left + cardW > vw - 12) left = Math.max(12, vw - cardW - 12);
    top = (rect.bottom || rect.top || 60) + 8;
    if (top + cardH > vh - 12 && (rect.top || 0) - cardH - 8 >= 12) {
      top = rect.top - cardH - 8;
    } else if (top + cardH > vh - 12) {
      top = Math.max(12, vh - cardH - 12);
    }
  } else {
    left = Math.max(12, Math.round((vw - cardW) / 2));
    top = Math.max(24, Math.round((vh - cardH) / 3));
  }

  card.style.left = `${Math.round(Math.max(12, left))}px`;
  card.style.top = `${Math.round(Math.max(12, top))}px`;
}

function _resolveCardSelectionOffsets(bodyEl, amendedText) {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function' || !bodyEl) return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!bodyEl.contains(range.commonAncestorContainer)) return null;

  const rawText = sel.toString();
  const quote = rawText.trim();
  if (!quote || quote.length < 2) return null;

  let approxOffset = 0;
  try {
    const preRange = document.createRange();
    preRange.selectNodeContents(bodyEl);
    preRange.setEnd(range.startContainer, range.startOffset);
    approxOffset = preRange.toString().length;
  } catch {}

  const source = String(amendedText || '');
  let bestStart = -1;
  let bestEnd = -1;
  let bestDist = Infinity;

  let pos = source.indexOf(quote);
  while (pos !== -1) {
    const dist = Math.abs(pos - approxOffset);
    if (dist < bestDist) {
      bestDist = dist;
      bestStart = pos;
      bestEnd = pos + quote.length;
    }
    pos = source.indexOf(quote, pos + 1);
  }

  // Fallback whitespace-tolerant regex match when browser collapses newlines/spaces
  if (bestStart < 0) {
    const tokens = quote.split(/\s+/).filter(Boolean).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (tokens.length > 0) {
      const re = new RegExp(tokens.join('\\s+'), 'g');
      let m;
      while ((m = re.exec(source)) !== null) {
        const dist = Math.abs(m.index - approxOffset);
        if (dist < bestDist) {
          bestDist = dist;
          bestStart = m.index;
          bestEnd = m.index + m[0].length;
        }
      }
    }
  }

  if (bestStart < 0 || bestEnd <= bestStart) return null;
  return {
    quote: source.slice(bestStart, bestEnd),
    startOffset: bestStart,
    endOffset: bestEnd,
  };
}

function _updateCardSelectionBar() {
  const { card, selBar, selHint, body } = _getCardElements();
  if (!card || !selBar || !body || card.hidden || !_activeCardState) {
    _pendingCardSelection = null;
    if (selBar) selBar.hidden = true;
    return;
  }
  const amend = _getActiveCardAmendment();
  if (!amend) {
    _pendingCardSelection = null;
    selBar.hidden = true;
    return;
  }
  const hit = _resolveCardSelectionOffsets(body, amend.amended_text);
  if (!hit) {
    _pendingCardSelection = null;
    selBar.hidden = true;
    return;
  }
  _pendingCardSelection = {
    amendmentId: amend.id,
    ...hit,
  };
  if (selHint) {
    const preview = hit.quote.length > 42 ? `${hit.quote.slice(0, 39)}…` : hit.quote;
    selHint.textContent = `"${preview}"`;
  }
  selBar.hidden = false;
}

function _renderAmendmentCard(amendment) {
  const els = _getCardElements();
  if (!els.card || !amendment) return;

  const locked = Boolean(_activeCardState?.locked);
  els.card.classList.toggle('is-locked', locked);
  if (els.title) {
    els.title.textContent = amendment.provision_label || 'Amended Provision';
  }
  if (els.meta) {
    const parts = [];
    if (amendment.amendment_source) parts.push(amendment.amendment_source);
    if (amendment.page) parts.push(`p. ${amendment.page}`);
    if (amendment.rule_context && !(amendment.provision_label || '').toLowerCase().includes(amendment.rule_context.toLowerCase())) {
      parts.unshift(amendment.rule_context);
    }
    els.meta.textContent = parts.join(' · ') || 'Amended Codal Overlay';
  }
  if (els.lockBtn) {
    els.lockBtn.classList.toggle('is-active', locked);
    els.lockBtn.textContent = locked ? 'Unlock' : 'Lock';
  }
  if (els.dimBtn) {
    els.dimBtn.classList.toggle('is-active', Boolean(amendment.dim_old_text));
  }
  if (els.body) {
    els.body.innerHTML = typeof buildAmendedTextHtmlWithHighlights === 'function'
      ? buildAmendedTextHtmlWithHighlights(amendment.amended_text || '', amendment.phrases || [])
      : `<p>${_escHtml(amendment.amended_text || '')}</p>`;
  }
  if (els.overview) {
    const notes = Array.isArray(amendment.overview_notes) ? amendment.overview_notes : [];
    if (notes.length > 0) {
      els.overview.hidden = false;
      els.overview.innerHTML = '';
      const heading = document.createElement('div');
      heading.className = 'codal-amend-card__overview-hd';
      heading.textContent = `Section Notes (${notes.length})`;
      els.overview.appendChild(heading);

      for (const n of notes) {
        const item = document.createElement('div');
        item.className = 'codal-amend-card__overview-item';
        const { topic } = parseNoteSourceMeta(n.note_html);
        if (topic) {
          const chip = document.createElement('span');
          chip.className = 'note-topic-chip';
          chip.textContent = topic;
          item.appendChild(chip);
        }
        const content = document.createElement('div');
        content.className = 'codal-amend-card__overview-body';
        content.innerHTML = _stripOuterNoteWrapper(n.note_html);
        item.appendChild(content);
        els.overview.appendChild(item);
      }
    } else {
      els.overview.hidden = true;
      els.overview.innerHTML = '';
    }
  }
  _pendingCardSelection = null;
  if (els.selBar) els.selBar.hidden = true;
}

export function openAmendmentCard(amendment, anchorElOrRect = null) {
  if (!amendment || typeof document === 'undefined') return null;
  initCodalAmendments();

  const truePdfId = _resolveTruePdfId(amendment.pdf_file_id || S.curPDF);
  const latest = getCachedAmendmentsForPdfSync(truePdfId).find(a => a.id === amendment.id) || amendment;

  const { card } = _getCardElements();
  if (!card) return latest;

  _activeCardState = {
    pdfId: truePdfId,
    amendmentId: latest.id,
    locked: Boolean(_activeCardState?.locked && _activeCardState.amendmentId === latest.id),
  };

  _renderAmendmentCard(latest);
  card.hidden = false;
  card.classList.add('open');
  _positionCard(card, anchorElOrRect);
  return latest;
}

export function closeAmendmentCard() {
  _activeCardState = null;
  _pendingCardSelection = null;
  const { card, selBar } = _getCardElements();
  if (selBar) selBar.hidden = true;
  if (card) {
    card.classList.remove('open', 'is-locked');
    card.hidden = true;
  }
}

// ─── 5. Manual Editor Modal (#mo-codal-amend) ────────────────────────────────

export function openAmendmentEditorModal({
  pdfId = null,
  page = null,
  anchorRects = null,
  provisionKey = '',
  provisionLabel = '',
  ruleContext = '',
  amendedText = '',
  amendmentSource = '',
  existingAmendment = null,
} = {}) {
  if (typeof document === 'undefined') return;
  initCodalAmendments();

  const resolvedPdfId = _resolveTruePdfId(existingAmendment?.pdf_file_id || pdfId || S.curPDF);
  const targetPage = Math.max(1, parseInt(existingAmendment?.page ?? page ?? S.curPage, 10) || 1);
  const rects = _normalizeAnchorRects(
    anchorRects !== null ? anchorRects : (existingAmendment?.anchor_rects || [])
  );

  _editorState = {
    pdfId: resolvedPdfId,
    page: targetPage,
    anchorRects: rects,
    provisionKey: existingAmendment?.provision_key || provisionKey || '',
    altKeys: existingAmendment?.alt_keys || [],
    ruleContext: existingAmendment?.rule_context || ruleContext || '',
    existingAmendment: existingAmendment || null,
  };

  const labelEl = document.getElementById('ca-provision-label');
  const sourceEl = document.getElementById('ca-amendment-source');
  const textEl = document.getElementById('ca-amended-text');
  const dimEl = document.getElementById('ca-dim-old-text');
  const delBtn = document.getElementById('ca-delete-btn');
  const titleEl = document.getElementById('ca-modal-title');

  if (titleEl) {
    titleEl.textContent = existingAmendment ? 'Edit Amended Codal Overlay' : 'Add Amended Codal Overlay';
  }
  if (labelEl) labelEl.value = existingAmendment?.provision_label || provisionLabel || '';
  if (sourceEl) sourceEl.value = existingAmendment?.amendment_source || amendmentSource || '';
  if (textEl) textEl.value = existingAmendment?.amended_text || amendedText || '';
  if (dimEl) dimEl.checked = Boolean(existingAmendment?.dim_old_text);
  if (delBtn) delBtn.hidden = !existingAmendment;

  openModal('mo-codal-amend');
  if (labelEl && !labelEl.value.trim()) {
    try { labelEl.focus(); } catch {}
  } else if (textEl) {
    try { textEl.focus(); } catch {}
  }
}

// ─── 6. Initialization & Event Wiring ────────────────────────────────────────

function _attachCardDrag(card, hd) {
  if (!card || !hd || typeof window === 'undefined') return;
  hd.addEventListener('pointerdown', (e) => {
    if (e.target?.closest?.('button')) return;
    if (e.button !== 0) return;

    if (_activeCardState && !_activeCardState.locked) {
      _activeCardState.locked = true;
      card.classList.add('is-locked');
      const lockBtn = document.getElementById('codal-amend-lock-btn');
      if (lockBtn) {
        lockBtn.classList.add('is-active');
        lockBtn.textContent = 'Unlock';
      }
    }

    const startX = e.clientX;
    const startY = e.clientY;
    const rect = card.getBoundingClientRect();
    const origLeft = rect.left;
    const origTop = rect.top;

    const onMove = (mv) => {
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const nextLeft = Math.max(8, Math.min(vw - 80, origLeft + (mv.clientX - startX)));
      const nextTop = Math.max(8, Math.min(vh - 60, origTop + (mv.clientY - startY)));
      card.style.left = `${Math.round(nextLeft)}px`;
      card.style.top = `${Math.round(nextTop)}px`;
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
}

async function _handleSaveEditorModal() {
  if (!_editorState) return;
  const labelEl = document.getElementById('ca-provision-label');
  const sourceEl = document.getElementById('ca-amendment-source');
  const textEl = document.getElementById('ca-amended-text');
  const dimEl = document.getElementById('ca-dim-old-text');

  const provisionLabel = String(labelEl?.value || '').trim();
  const amendmentSource = String(sourceEl?.value || '').trim();
  const amendedText = String(textEl?.value || '').trim();
  const dimOldText = Boolean(dimEl?.checked);

  if (!provisionLabel) {
    toast('Please enter a provision label (e.g. Rule 112, Sec. 6).');
    return;
  }
  if (!amendedText) {
    toast('Please paste or enter the amended codal text.');
    return;
  }

  const parsed = _parseProvisionInput(
    provisionLabel,
    _editorState.provisionKey,
    _editorState.ruleContext
  );
  const existing = _editorState.existingAmendment;

  const payload = {
    ...(existing ? { id: existing.id, created_at: existing.created_at } : {}),
    pdf_file_id: _editorState.pdfId || _resolveTruePdfId(S.curPDF),
    provision_key: parsed.provisionKey,
    alt_keys: [...new Set([...(_editorState.altKeys || []), ...parsed.altKeys])],
    provision_label: provisionLabel,
    rule_context: parsed.ruleContext,
    page: _editorState.page,
    anchor_rects: _editorState.anchorRects,
    amended_text: amendedText,
    amendment_source: amendmentSource || null,
    overview_notes: existing?.overview_notes || [],
    phrases: existing?.phrases || [],
    dim_old_text: dimOldText,
  };

  try {
    const saved = await upsertCodalAmendment(payload, { mergePhrases: false });
    closeModal('mo-codal-amend');
    toast(`Saved amended overlay for ${saved.provision_label}`);
    openAmendmentCard(saved);
  } catch (err) {
    toastError(err, 'Save Amended Overlay');
  }
}

export function initCodalAmendments() {
  if (_initialized) return;
  _initialized = true;

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('la:amendments-changed', (ev) => {
      const pdfId = ev?.detail?.pdfId;
      if (!_activeCardState || !pdfId || _activeCardState.pdfId !== pdfId) return;
      const latest = _getActiveCardAmendment();
      if (latest) {
        _renderAmendmentCard(latest);
      } else {
        closeAmendmentCard();
      }
    });
  }

  if (typeof document === 'undefined') return;

  const els = _getCardElements();
  if (els.card && els.hd) {
    _attachCardDrag(els.card, els.hd);
  }

  els.closeBtn?.addEventListener('click', () => closeAmendmentCard());

  els.lockBtn?.addEventListener('click', () => {
    if (!_activeCardState || !els.card) return;
    _activeCardState.locked = !_activeCardState.locked;
    els.card.classList.toggle('is-locked', _activeCardState.locked);
    els.lockBtn.classList.toggle('is-active', _activeCardState.locked);
    els.lockBtn.textContent = _activeCardState.locked ? 'Unlock' : 'Lock';
  });

  els.dimBtn?.addEventListener('click', async () => {
    const amend = _getActiveCardAmendment();
    if (!amend) return;
    try {
      await upsertCodalAmendment(
        { ...amend, dim_old_text: !amend.dim_old_text },
        { mergePhrases: false }
      );
    } catch (err) {
      toastError(err, 'Toggle Dim Old Text');
    }
  });

  els.editBtn?.addEventListener('click', () => {
    const amend = _getActiveCardAmendment();
    if (!amend) return;
    openAmendmentEditorModal({ existingAmendment: amend });
  });

  els.delBtn?.addEventListener('click', async () => {
    const amend = _getActiveCardAmendment();
    if (!amend) return;
    await deleteCodalAmendment(amend.pdf_file_id, amend.id);
    toast(`Removed amended overlay for ${amend.provision_label}`);
  });

  els.body?.addEventListener('click', async (ev) => {
    const mark = ev.target?.closest?.('.amend-hl[data-phrase-id]');
    if (!mark) return;
    const phraseId = mark.dataset?.phraseId;
    const amend = _getActiveCardAmendment();
    if (!amend || !phraseId) return;
    try {
      const mod = await import('./annotate.js');
      mod.openAmendmentPhrasePanel?.(amend, phraseId);
    } catch (err) {
      toastError(err, 'Open Amendment Phrase');
    }
  });

  els.body?.addEventListener('mouseup', () => {
    setTimeout(_updateCardSelectionBar, 0);
  });
  els.body?.addEventListener('keyup', () => {
    setTimeout(_updateCardSelectionBar, 0);
  });

  els.hlBtn?.addEventListener('click', async () => {
    const amend = _getActiveCardAmendment();
    const sel = _pendingCardSelection;
    if (!amend || !sel || sel.amendmentId !== amend.id) return;

    const newPhrase = {
      id: _makeId('aphrase'),
      quote: sel.quote,
      startOffset: sel.startOffset,
      endOffset: sel.endOffset,
      hex_color: S.activeColor || '#c9a84c',
      tags: [],
      notes: [],
    };

    try {
      const updated = await upsertCodalAmendment(
        { ...amend, phrases: [...(amend.phrases || []), newPhrase] },
        { mergePhrases: false }
      );
      if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
        try { window.getSelection()?.removeAllRanges?.(); } catch {}
      }
      const createdPhrase = updated.phrases.find(p => p.id === newPhrase.id)
        || updated.phrases.find(p => _phraseQuoteKey(p.quote) === _phraseQuoteKey(newPhrase.quote));
      if (createdPhrase) {
        const mod = await import('./annotate.js');
        mod.openAmendmentPhrasePanel?.(updated, createdPhrase.id);
      }
    } catch (err) {
      toastError(err, 'Highlight Amendment Phrase');
    }
  });

  document.getElementById('ca-save-btn')?.addEventListener('click', _handleSaveEditorModal);

  document.getElementById('ca-delete-btn')?.addEventListener('click', async () => {
    if (!_editorState?.existingAmendment) return;
    const ex = _editorState.existingAmendment;
    await deleteCodalAmendment(ex.pdf_file_id, ex.id);
    closeModal('mo-codal-amend');
    toast(`Removed amended overlay for ${ex.provision_label}`);
  });
}

// ─── 7. Cache Eviction & Test Reset Helpers ──────────────────────────────────

export function evictCodalAmendmentsCache(pdfFileId) {
  const canonId = _resolveTruePdfId(pdfFileId) || String(pdfFileId || '').trim();
  if (!canonId) return false;
  _amendCacheByPdf.delete(canonId);
  _amendInflightByPdf.delete(canonId);
  safeStorageRemove(LOCAL_AMEND_PREFIX + canonId);
  return true;
}

export function _resetCodalAmendmentsForTest() {
  _amendCacheByPdf.clear();
  _amendInflightByPdf.clear();
  _activeCardState = null;
  _editorState = null;
  _pendingCardSelection = null;
  _initialized = false;
}
