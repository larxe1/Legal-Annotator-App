// ═══════════════════════════════════════════════════════════════
// PAGE-RANGE.JS — Pure helpers for "Copy Pages" (no imports, node-testable)
// ═══════════════════════════════════════════════════════════════

const DASH_RE = /[\u2010-\u2015\u2212]/g;

/**
 * Parses a page spec such as "50-100", "5, 8, 12-15" or "90-" into a sorted, unique page list.
 *
 * @param {string} spec
 * @param {number} totalPages
 * @returns {{ok:true, pages:number[], clamped:boolean} | {ok:false, error:string}}
 */
export function parsePageRangeSpec(spec, totalPages) {
  const raw = String(spec == null ? '' : spec).trim();
  if (!raw) return { ok: false, error: 'Enter pages, e.g. 50-100' };

  const total = Math.floor(Number(totalPages));
  if (!Number.isFinite(total) || total < 1) {
    return { ok: false, error: 'No PDF is currently open' };
  }

  const normalized = raw.replace(DASH_RE, '-');
  const tokens = normalized.split(/[,;]/).map(t => t.trim()).filter(Boolean);
  if (!tokens.length) return { ok: false, error: 'Enter pages, e.g. 50-100' };

  const set = new Set();
  let clamped = false;

  for (const token of tokens) {
    const m = token.match(/^(\d+)\s*(?:(-)\s*(\d*))?$/);
    if (!m) {
      return { ok: false, error: `Couldn't read "${token}". Use 50-100 or 5, 8, 12-15.` };
    }

    let start = parseInt(m[1], 10);
    let end;
    if (!m[2]) {
      end = start;
    } else if (m[3] === '' || m[3] === undefined) {
      if (start < 1) {
        return { ok: false, error: `Page numbers start at 1 ("${token}").` };
      }
      if (start > total) {
        return { ok: false, error: `Page ${start} is past the last page (${total}).` };
      }
      end = total; // open-ended "A-"
    } else {
      end = parseInt(m[3], 10);
      if (start > end) {
        const tmp = start;
        start = end;
        end = tmp;
      }
    }

    if (start < 1 || end < 1) {
      return { ok: false, error: `Page numbers start at 1 ("${token}").` };
    }
    if (start > total) {
      return { ok: false, error: `Page ${start} is past the last page (${total}).` };
    }
    if (end > total) {
      end = total;
      clamped = true;
    }

    for (let p = start; p <= end; p++) set.add(p);
  }

  const pages = Array.from(set).sort((a, b) => a - b);
  return { ok: true, pages, clamped };
}

/**
 * Extracts text for the given pages in concurrent batches and joins it.
 *
 * @param {number[]} pages
 * @param {(pageNum:number) => Promise<string>|string} getPageText
 * @param {{pageMarkers?:boolean, batchSize?:number, isCancelled?:() => boolean, onProgress?:(done:number,total:number)=>void}} [opts]
 * @returns {Promise<{text:string, pagesWithText:number, emptyPages:number[]}>}
 */
export async function buildPageRangeText(pages, getPageText, opts = {}) {
  const {
    pageMarkers = false,
    batchSize = 10,
    isCancelled = () => false,
    onProgress = () => {},
  } = opts || {};

  const size = Math.max(1, Math.floor(Number(batchSize)) || 10);
  const list = Array.isArray(pages) ? pages : [];
  const texts = new Array(list.length);

  for (let i = 0; i < list.length; i += size) {
    if (isCancelled()) throw new Error('cancelled');

    const slice = list.slice(i, i + size);
    await Promise.all(slice.map(async (pageNum, j) => {
      let t = '';
      try {
        const r = await getPageText(pageNum);
        t = typeof r === 'string' ? r.trim() : '';
      } catch (_) {
        t = '';
      }
      texts[i + j] = t;
    }));

    const done = Math.min(i + size, list.length);
    if (isCancelled()) throw new Error('cancelled');
    onProgress(done, list.length);

    if (i + size < list.length) {
      await new Promise(r => setTimeout(r, 0));
    }
  }

  if (isCancelled()) throw new Error('cancelled');

  const parts = [];
  const emptyPages = [];
  for (let k = 0; k < list.length; k++) {
    const t = texts[k];
    if (t) {
      parts.push(pageMarkers ? `--- Page ${list[k]} ---\n${t}` : t);
    } else {
      emptyPages.push(list[k]);
    }
  }

  return { text: parts.join('\n\n'), pagesWithText: parts.length, emptyPages };
}
