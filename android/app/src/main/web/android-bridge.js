(function () {
  'use strict';

  if (!window.AndroidUpdater) return;

  const DRIVE_FOLDER_URL = 'https://drive.google.com/drive/folders/17OED0x8a5nmOBfgkW7gQklIR8xoZno6J';
  const GITHUB_RELEASES_URL = 'https://github.com/larxe1/Legal-Annotator-App/releases';

  let currentVersion = { version: 'unknown', build: 0 };
  let lastState = { status: 'idle' };
  let lastReleaseJson = null;
  let pillDismissedForKey = null;

  function escapeHtml(val) {
    return String(val == null ? '' : val).replace(/[&<>"']/g, function (ch) {
      return {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      }[ch];
    });
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function sourceLabel(source) {
    if (source === 'gdrive') return 'Google Drive';
    if (source === 'github') return 'GitHub';
    return '';
  }

  function sourceBadgeHtml(source) {
    const label = sourceLabel(source);
    if (!label) return '';
    return '<span class="aub-source-badge" data-source="' + escapeHtml(source) + '">' + escapeHtml(label) + '</span>';
  }

  function svgIcon(name, size) {
    const s = size || 13;
    const paths = {
      tag: '<path d="M12 2H2v10l9.29 9.29a2.41 2.41 0 0 0 3.42 0l6.58-6.58a2.41 2.41 0 0 0 0-3.42L12 2Z"/><path d="M7 7h.01"/>',
      sync: '<path d="M21 12a9 9 0 0 0-15.5-6.3L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 15.5 6.3L21 16"/><path d="M21 21v-5h-5"/>',
      download: '<path d="M12 4v11"/><path d="m8 11 4 4 4-4"/><path d="M4 19h16"/>',
      check: '<path d="M20 6 9 17l-5-5"/>',
      alert: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16.5h.01"/>',
      close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
      shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    };
    return (
      '<svg class="aub-svg-icon" width="' + s + '" height="' + s + '" viewBox="0 0 24 24" ' +
      'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      (paths[name] || '') +
      '</svg>'
    );
  }

  function readCurrentVersion() {
    try {
      const raw = window.AndroidUpdater.getCurrentVersion();
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        currentVersion = {
          version: String(parsed.version || 'unknown'),
          build: Number(parsed.build || 0),
        };
      }
    } catch (err) {
      console.warn('[Android Bridge] getCurrentVersion failed:', err);
    }
    return currentVersion;
  }

  function ensureStyles() {
    if (document.getElementById('android-bridge-styles')) return;
    const style = document.createElement('style');
    style.id = 'android-bridge-styles';
    style.textContent = [
      '.aub-inline-row { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }',
      '.aub-svg-icon { flex-shrink: 0; vertical-align: middle; }',
      '.aub-source-badge {',
      '  display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 999px;',
      '  font-size: 10px; font-weight: 700; letter-spacing: 0.02em;',
      '  background: var(--surface-paper, rgba(255,255,255,0.08));',
      '  border: 1px solid var(--rule-strong, var(--rule, #332d27));',
      '  color: var(--ink-muted, #8a8073);',
      '}',
      '.aub-source-badge[data-source="gdrive"] { border-color: var(--accent, #164a38); color: var(--accent, #164a38); }',
      '.aub-source-badge[data-source="github"] { border-color: var(--gilt, #c7a455); color: var(--gilt, #c7a455); }',
      '#settings-version-card {',
      '  background: var(--surface-2, var(--surface, #25211d));',
      '  border: 1px solid var(--rule, #332d27);',
      '  border-radius: var(--radius-m, 7px);',
      '  padding: 10px 12px;',
      '  font-family: var(--font-ui, "Public Sans", system-ui, sans-serif);',
      '  font-size: 12px;',
      '  line-height: 1.55;',
      '  color: var(--ink, #e6dfd4);',
      '}',
      '.aub-svc-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 6px; }',
      '.aub-svc-title { color: var(--ink, #e6dfd4); font-size: 12.5px; font-weight: 700; display: inline-flex; align-items: center; gap: 6px; }',
      '.aub-svc-title .aub-svg-icon { color: var(--accent, #164a38); }',
      '.aub-svc-val { color: var(--accent, #164a38); font-variant-numeric: tabular-nums; }',
      '.aub-svc-status { margin-top: 6px; }',
      '.aub-svc-notes { margin-top: 4px; font-size: 11px; color: var(--ink-muted, #8a8073); white-space: pre-wrap; word-break: break-word; }',
      '.aub-svc-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }',
      '.aub-svc-links { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 6px; font-size: 11px; }',
      '.aub-svc-links a { color: var(--accent, #164a38); text-decoration: underline; }',
      '.aub-progress-track { width: 100%; height: 6px; border-radius: 999px; background: var(--rule, rgba(128,128,128,0.25)); overflow: hidden; margin-top: 6px; }',
      '.aub-progress-fill { height: 100%; background: var(--accent, #164a38); transition: width 0.15s ease; }',
      '.aub-ok { color: var(--cb-sage-text, var(--accent, #164a38)); font-weight: 600; }',
      '.aub-warn { color: var(--gilt, #c7a455); font-weight: 600; }',
      '.aub-err { color: var(--danger, #c64540); font-weight: 600; }',
      '#android-update-pill {',
      '  position: fixed; bottom: 16px; left: 12px; right: 12px; z-index: 1250;',
      '  margin: 0 auto; max-width: 520px; display: none;',
      '  flex-direction: column; gap: 8px; padding: 10px 14px;',
      '  background: var(--surface-paper, var(--surface, #1c1916));',
      '  border: 1px solid var(--accent, #164a38);',
      '  border-radius: var(--radius-m, 7px);',
      '  box-shadow: var(--shadow-lift, 0 8px 24px rgba(0, 0, 0, 0.35));',
      '  color: var(--ink, #e6dfd4);',
      '  font-family: var(--font-ui, "Public Sans", system-ui, sans-serif);',
      '  font-size: 12px; line-height: 1.4;',
      '}',
      '#android-update-pill[data-tone="error"] { border-color: var(--danger, #c64540); }',
      '#android-update-pill[data-tone="warn"] { border-color: var(--gilt, #c7a455); }',
      '.aub-pill-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }',
      '.aub-pill-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }',
      '.aub-btn {',
      '  display: inline-flex; align-items: center; gap: 5px;',
      '  background: var(--surface-2, #25211d);',
      '  border: 1px solid var(--rule-strong, var(--rule, #332d27));',
      '  color: var(--ink, #e6dfd4);',
      '  border-radius: var(--radius-s, 4px);',
      '  padding: 4px 9px; font-family: inherit; font-size: 11px; font-weight: 600; cursor: pointer;',
      '}',
      '.aub-btn--primary {',
      '  background: var(--accent, #164a38);',
      '  border-color: var(--accent, #164a38);',
      '  color: var(--accent-ink, #f7f8f5);',
      '}',
      '.aub-btn--dismiss {',
      '  background: transparent; border: none; color: var(--ink-muted, #8a8073);',
      '  cursor: pointer; padding: 2px; display: inline-flex; align-items: center;',
      '}',
    ].join('\n');
    document.head.appendChild(style);
  }

  function getUpdatePill() {
    ensureStyles();
    let pill = document.getElementById('android-update-pill');
    if (!pill) {
      pill = document.createElement('div');
      pill.id = 'android-update-pill';
      document.body.appendChild(pill);
    }
    return pill;
  }

  function injectSettingsVersionCard() {
    ensureStyles();
    const modal = document.getElementById('mo-settings');
    if (!modal || document.getElementById('settings-version-card')) return;
    const list = modal.querySelector('.modal-box > div[style*="flex-direction:column"]');
    if (!list) return;

    const card = document.createElement('div');
    card.id = 'settings-version-card';
    card.innerHTML =
      '<div class="aub-svc-head">' +
        '<strong class="aub-svc-title">' + svgIcon('tag', 13) + '<span>App Version &amp; Updates</span></strong>' +
        '<button id="svc-check" type="button" class="btn-sec aub-inline-row" style="padding:3px 9px;font-size:11px;">' +
          svgIcon('sync', 12) + '<span>Check now</span>' +
        '</button>' +
      '</div>' +
      '<div>This device: <strong id="svc-local" class="aub-svc-val"></strong></div>' +
      '<div>Latest available: <strong id="svc-remote" class="aub-svc-val">Not checked yet</strong> <span id="svc-source"></span></div>' +
      '<div id="svc-status" class="aub-svc-status"></div>' +
      '<div id="svc-progress-wrap"></div>' +
      '<div id="svc-notes" class="aub-svc-notes" style="display:none;"></div>' +
      '<div id="svc-actions" class="aub-svc-actions"></div>' +
      '<div id="svc-manual-links" class="aub-svc-links" style="display:none;">' +
        '<a href="' + DRIVE_FOLDER_URL + '" target="_blank" rel="noopener">Manual download (Google Drive)</a>' +
        '<a href="' + GITHUB_RELEASES_URL + '" target="_blank" rel="noopener">GitHub Releases</a>' +
      '</div>';

    list.prepend(card);

    card.querySelector('#svc-check')?.addEventListener('click', function () {
      pillDismissedForKey = null;
      try {
        window.AndroidUpdater.checkForUpdate();
      } catch (err) {
        console.warn('[Android Bridge] checkForUpdate failed:', err);
      }
    });

    new MutationObserver(function () {
      if (modal.classList.contains('open')) {
        const busy = lastState.status === 'downloading' ||
          lastState.status === 'verifying' ||
          lastState.status === 'installing' ||
          lastState.status === 'checking';
        if (!busy) {
          try {
            window.AndroidUpdater.checkForUpdate();
          } catch (err) {
            console.warn('[Android Bridge] checkForUpdate on open failed:', err);
          }
        }
      }
    }).observe(modal, { attributes: true, attributeFilter: ['class'] });

    renderCard(lastState);
  }

  function wireActionButtons(container) {
    if (!container) return;
    container.querySelector('[data-aub-act="start"]')?.addEventListener('click', function () {
      const payload = lastState.releaseJson || lastReleaseJson;
      if (!payload) return;
      pillDismissedForKey = null;
      try {
        window.AndroidUpdater.startUpdate(payload);
      } catch (err) {
        console.warn('[Android Bridge] startUpdate failed:', err);
      }
    });
    container.querySelector('[data-aub-act="cancel"]')?.addEventListener('click', function () {
      try {
        window.AndroidUpdater.cancelDownload();
      } catch (err) {
        console.warn('[Android Bridge] cancelDownload failed:', err);
      }
    });
    container.querySelector('[data-aub-act="retry"]')?.addEventListener('click', function () {
      pillDismissedForKey = null;
      try {
        window.AndroidUpdater.retryCachedInstall();
      } catch (err) {
        console.warn('[Android Bridge] retryCachedInstall failed:', err);
      }
    });
    container.querySelector('[data-aub-act="confirm"]')?.addEventListener('click', function () {
      try {
        window.AndroidUpdater.confirmPendingInstall();
      } catch (err) {
        console.warn('[Android Bridge] confirmPendingInstall failed:', err);
      }
    });
    container.querySelector('[data-aub-act="fallback"]')?.addEventListener('click', function () {
      try {
        window.AndroidUpdater.openFallbackInstaller();
      } catch (err) {
        console.warn('[Android Bridge] openFallbackInstaller failed:', err);
      }
    });
    container.querySelector('[data-aub-act="recheck"]')?.addEventListener('click', function () {
      pillDismissedForKey = null;
      try {
        window.AndroidUpdater.checkForUpdate();
      } catch (err) {
        console.warn('[Android Bridge] checkForUpdate failed:', err);
      }
    });
  }

  function renderCard(state) {
    const card = document.getElementById('settings-version-card');
    if (!card) return;

    const localEl = card.querySelector('#svc-local');
    const remoteEl = card.querySelector('#svc-remote');
    const sourceEl = card.querySelector('#svc-source');
    const statusEl = card.querySelector('#svc-status');
    const progEl = card.querySelector('#svc-progress-wrap');
    const notesEl = card.querySelector('#svc-notes');
    const actionsEl = card.querySelector('#svc-actions');
    const linksEl = card.querySelector('#svc-manual-links');
    const checkBtn = card.querySelector('#svc-check');

    localEl.textContent = 'v' + currentVersion.version + ' (Build #' + currentVersion.build + ')';
    sourceEl.innerHTML = sourceBadgeHtml(state.source);
    progEl.innerHTML = '';
    actionsEl.innerHTML = '';
    linksEl.style.display = 'none';

    if (state.notes) {
      notesEl.textContent = state.notes;
      notesEl.style.display = 'block';
    } else {
      notesEl.textContent = '';
      notesEl.style.display = 'none';
    }

    const isBusy = state.status === 'checking' || state.status === 'downloading' || state.status === 'verifying' || state.status === 'installing';
    if (checkBtn) {
      checkBtn.disabled = isBusy;
      checkBtn.innerHTML = state.status === 'checking'
        ? svgIcon('sync', 12) + '<span>Checking...</span>'
        : svgIcon('sync', 12) + '<span>Check now</span>';
    }

    switch (state.status) {
      case 'checking':
        remoteEl.textContent = 'Checking...';
        statusEl.innerHTML = '<span class="aub-inline-row">' + svgIcon('sync', 12) + '<span>Checking Google Drive and GitHub for updates...</span></span>';
        break;

      case 'up_to_date':
        remoteEl.textContent = 'v' + (state.version || currentVersion.version) + ' (Build #' + (state.build || currentVersion.build) + ')';
        statusEl.innerHTML = '<span class="aub-ok aub-inline-row">' + svgIcon('check', 12) + '<span>Up to date.</span></span>';
        break;

      case 'available':
        remoteEl.textContent = 'v' + (state.version || '?') + ' (Build #' + (state.build || 0) + ')';
        statusEl.innerHTML = '<span class="aub-warn aub-inline-row">' + svgIcon('download', 12) + '<span>Update available.</span></span>';
        actionsEl.innerHTML = '<button type="button" class="aub-btn aub-btn--primary" data-aub-act="start">' + svgIcon('download', 12) + '<span>Download &amp; Install</span></button>';
        break;

      case 'downloading': {
        remoteEl.textContent = 'v' + (state.version || '?') + ' (Build #' + (state.build || 0) + ')';
        const pct = typeof state.progress === 'number' && state.progress >= 0 ? state.progress : null;
        const downloadedText = formatBytes(state.bytesDownloaded);
        const totalText = formatBytes(state.totalBytes);
        const detail = pct !== null
          ? pct + '%' + (downloadedText && totalText ? ' (' + downloadedText + ' / ' + totalText + ')' : '')
          : (downloadedText || 'Starting...');
        statusEl.innerHTML = '<span class="aub-inline-row">' + svgIcon('download', 12) + '<span>Downloading APK: ' + escapeHtml(detail) + '</span></span>';
        if (pct !== null) {
          progEl.innerHTML = '<div class="aub-progress-track"><div class="aub-progress-fill" style="width:' + pct + '%"></div></div>';
        }
        actionsEl.innerHTML = '<button type="button" class="aub-btn" data-aub-act="cancel">Cancel</button>';
        break;
      }

      case 'verifying':
        remoteEl.textContent = 'v' + (state.version || '?') + ' (Build #' + (state.build || 0) + ')';
        statusEl.innerHTML = '<span class="aub-inline-row">' + svgIcon('shield', 12) + '<span>Verifying APK integrity and signature...</span></span>';
        break;

      case 'permission_required':
        remoteEl.textContent = 'v' + (state.version || '?') + ' (Build #' + (state.build || 0) + ')';
        statusEl.innerHTML = '<span class="aub-warn aub-inline-row">' + svgIcon('shield', 12) + '<span>Allow "Install unknown apps" for Legal Annotator, then return here to continue.</span></span>';
        actionsEl.innerHTML =
          '<button type="button" class="aub-btn aub-btn--primary" data-aub-act="retry">Grant Permission / Resume</button>' +
          '<button type="button" class="aub-btn" data-aub-act="fallback">Open Installer</button>';
        break;

      case 'installing':
        remoteEl.textContent = 'v' + (state.version || '?') + ' (Build #' + (state.build || 0) + ')';
        statusEl.innerHTML = '<span class="aub-inline-row">' + svgIcon('sync', 12) + '<span>Preparing Android installer...</span></span>';
        break;

      case 'confirm_required':
        remoteEl.textContent = 'v' + (state.version || '?') + ' (Build #' + (state.build || 0) + ')';
        statusEl.innerHTML = '<span class="aub-warn aub-inline-row">' + svgIcon('shield', 12) + '<span>Tap Confirm Install to finish updating.</span></span>';
        actionsEl.innerHTML =
          '<button type="button" class="aub-btn aub-btn--primary" data-aub-act="confirm">Confirm Install</button>' +
          '<button type="button" class="aub-btn" data-aub-act="fallback">Fallback Installer</button>';
        break;

      case 'error':
        if (state.version) {
          remoteEl.textContent = 'v' + state.version + ' (Build #' + (state.build || 0) + ')';
        } else {
          remoteEl.textContent = 'Unavailable';
        }
        statusEl.innerHTML = '<span class="aub-err aub-inline-row">' + svgIcon('alert', 12) + '<span>' + escapeHtml(state.message || 'Update failed.') + '</span></span>';
        if (state.releaseJson || lastReleaseJson) {
          actionsEl.innerHTML =
            '<button type="button" class="aub-btn aub-btn--primary" data-aub-act="retry">Retry Cached Install</button>' +
            '<button type="button" class="aub-btn" data-aub-act="start">Re-download</button>' +
            '<button type="button" class="aub-btn" data-aub-act="fallback">Fallback Installer</button>';
        } else {
          actionsEl.innerHTML = '<button type="button" class="aub-btn" data-aub-act="recheck">Retry Check</button>';
        }
        linksEl.style.display = 'flex';
        break;

      default:
        statusEl.innerHTML = '';
        break;
    }

    wireActionButtons(actionsEl);
  }

  function renderPill(state) {
    const pill = getUpdatePill();
    const showStatuses = new Set([
      'available',
      'downloading',
      'verifying',
      'permission_required',
      'installing',
      'confirm_required',
      'error',
    ]);

    if (!showStatuses.has(state.status)) {
      pill.style.display = 'none';
      return;
    }

    const dismissKey = state.status + ':' + (state.build || '') + ':' + (state.message || '');
    if (pillDismissedForKey === dismissKey) {
      pill.style.display = 'none';
      return;
    }

    let tone = 'ok';
    let titleHtml = '';
    let extraHtml = '';
    let actionsHtml = '';
    let dismissible = true;

    switch (state.status) {
      case 'available':
        titleHtml = svgIcon('download', 14) +
          '<span>Update available: v' + escapeHtml(state.version || '?') + ' (Build #' + escapeHtml(state.build || 0) + ')</span>' +
          sourceBadgeHtml(state.source);
        actionsHtml = '<button type="button" class="aub-btn aub-btn--primary" data-aub-act="start">Download &amp; Install</button>';
        break;

      case 'downloading': {
        dismissible = false;
        const pct = typeof state.progress === 'number' && state.progress >= 0 ? state.progress : null;
        const dl = formatBytes(state.bytesDownloaded);
        const tot = formatBytes(state.totalBytes);
        const info = pct !== null
          ? pct + '%' + (dl && tot ? ' (' + dl + ' / ' + tot + ')' : '')
          : (dl || 'Starting...');
        titleHtml = svgIcon('download', 14) +
          '<span>Downloading update ' + escapeHtml(info) + '</span>' +
          sourceBadgeHtml(state.source);
        if (pct !== null) {
          extraHtml = '<div class="aub-progress-track"><div class="aub-progress-fill" style="width:' + pct + '%"></div></div>';
        }
        actionsHtml = '<button type="button" class="aub-btn" data-aub-act="cancel">Cancel</button>';
        break;
      }

      case 'verifying':
        dismissible = false;
        titleHtml = svgIcon('shield', 14) + '<span>Verifying APK signature and checksum...</span>';
        break;

      case 'permission_required':
        tone = 'warn';
        titleHtml = svgIcon('shield', 14) + '<span>Allow "Install unknown apps" to finish installing v' + escapeHtml(state.version || '?') + '.</span>';
        actionsHtml =
          '<button type="button" class="aub-btn aub-btn--primary" data-aub-act="retry">Grant Permission</button>' +
          '<button type="button" class="aub-btn" data-aub-act="fallback">Fallback Installer</button>';
        break;

      case 'installing':
        dismissible = false;
        titleHtml = svgIcon('sync', 14) + '<span>Installing update...</span>';
        break;

      case 'confirm_required':
        tone = 'warn';
        titleHtml = svgIcon('shield', 14) + '<span>Ready to install v' + escapeHtml(state.version || '?') + '.</span>';
        actionsHtml =
          '<button type="button" class="aub-btn aub-btn--primary" data-aub-act="confirm">Confirm Install</button>' +
          '<button type="button" class="aub-btn" data-aub-act="fallback">Fallback Installer</button>';
        break;

      case 'error':
        tone = 'error';
        titleHtml = svgIcon('alert', 14) + '<span>Update error: ' + escapeHtml(state.message || 'Unknown error') + '</span>';
        actionsHtml =
          ((state.releaseJson || lastReleaseJson)
            ? '<button type="button" class="aub-btn aub-btn--primary" data-aub-act="retry">Retry</button>' +
              '<button type="button" class="aub-btn" data-aub-act="fallback">Fallback Installer</button>'
            : '<button type="button" class="aub-btn" data-aub-act="recheck">Retry Check</button>') +
          '<a class="aub-btn" href="' + DRIVE_FOLDER_URL + '" target="_blank" rel="noopener">Drive</a>' +
          '<a class="aub-btn" href="' + GITHUB_RELEASES_URL + '" target="_blank" rel="noopener">GitHub</a>';
        break;
    }

    pill.dataset.tone = tone;
    pill.style.display = 'flex';
    pill.innerHTML =
      '<div class="aub-pill-top">' +
        '<div class="aub-inline-row">' + titleHtml + '</div>' +
        (dismissible
          ? '<button type="button" class="aub-btn--dismiss" id="aub-pill-dismiss" aria-label="Dismiss update notification">' + svgIcon('close', 14) + '</button>'
          : '') +
      '</div>' +
      extraHtml +
      (actionsHtml ? '<div class="aub-pill-actions">' + actionsHtml + '</div>' : '');

    pill.querySelector('#aub-pill-dismiss')?.addEventListener('click', function () {
      pillDismissedForKey = dismissKey;
      pill.style.display = 'none';
    });

    wireActionButtons(pill);
  }

  function handleUpdateState(detail) {
    if (!detail || typeof detail !== 'object') return;
    lastState = detail;
    if (detail.releaseJson) {
      lastReleaseJson = detail.releaseJson;
    }
    if (detail.status === 'up_to_date') {
      readCurrentVersion();
    }
    renderCard(detail);
    renderPill(detail);
  }

  window.addEventListener('android-update-state', function (event) {
    handleUpdateState(event && event.detail);
  });

  function initAndroidBridge() {
    readCurrentVersion();
    try {
      injectSettingsVersionCard();
    } catch (err) {
      console.warn('[Android Bridge] injectSettingsVersionCard failed:', err);
    }

    // Auto-check 2.5 seconds after load
    setTimeout(function () {
      if (lastState.status === 'idle') {
        try {
          window.AndroidUpdater.checkForUpdate();
        } catch (err) {
          console.warn('[Android Bridge] initial checkForUpdate failed:', err);
        }
      }
    }, 2500);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAndroidBridge);
  } else {
    initAndroidBridge();
  }
})();
