/* Återanvändbar delningsmodal för file.html och directory.html */
(function (global) {
  'use strict';

  let modalEl = null;
  let currentRel = '';
  let currentIsDir = false;
  let currentCanEdit = false;

  const EDITABLE_EXTS = new Set([
    '.md', '.txt', '.ts', '.js', '.mjs', '.json', '.dart', '.py',
    '.sh', '.bash', '.zsh', '.yaml', '.yml', '.html', '.css',
    '.kt', '.kts', '.java', '.gradle', '.toml', '.ini', '.cfg',
    '.xml', '.env', '.gitignore', '.lock', '.sql', '.swift',
    '.rs', '.go', '.rb', '.php', '.c', '.cpp', '.h', '.tsx', '.jsx',
  ]);

  function isEditableRel(rel, isDir) {
    if (isDir) return true;
    const name = String(rel || '').split('/').pop() || '';
    const dot = name.lastIndexOf('.');
    if (dot <= 0) return true;
    return EDITABLE_EXTS.has(name.slice(dot).toLowerCase());
  }

  function esc(str) {
    return String(str || '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function fmtDate(ts) {
    if (!ts) return 'Ingen gräns';
    const d = new Date(ts * 1000);
    return d.toLocaleString('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function ensureModal() {
    if (modalEl) return modalEl;
    const style = document.createElement('style');
    style.textContent = `
      .dh-share-backdrop { position:fixed; inset:0; background:rgba(0,0,0,0.5); z-index:1200; display:none; align-items:center; justify-content:center; padding:1rem; }
      .dh-share-box { background:var(--surface); border:1px solid var(--border); border-radius:10px; width:100%; max-width:520px; max-height:90vh; overflow-y:auto; padding:1.25rem 1.5rem; box-shadow:0 12px 40px rgba(0,0,0,0.28); color:var(--text); }
      .dh-share-head { display:flex; align-items:center; justify-content:space-between; margin-bottom:0.9rem; gap:0.5rem; }
      .dh-share-head h3 { margin:0; font-size:1.05rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .dh-share-close { background:none; border:none; color:var(--text-muted); font-size:1.4rem; cursor:pointer; line-height:1; }
      .dh-share-grid { display:grid; grid-template-columns:1fr 1fr; gap:0.65rem; margin-bottom:0.75rem; }
      @media (max-width:520px) { .dh-share-grid { grid-template-columns:1fr; } }
      .dh-share-field label { display:block; font-size:0.78rem; color:var(--text-muted); margin-bottom:0.25rem; }
      .dh-share-field input, .dh-share-field select { width:100%; padding:0.45rem 0.6rem; border:1px solid var(--border); border-radius:6px; background:var(--bg); color:var(--text); font-size:0.88rem; }
      .dh-share-created { background:rgba(26,127,55,0.12); border:1px solid #1a7f37; border-radius:8px; padding:0.7rem 0.85rem; margin:0.75rem 0; display:none; }
      .dh-share-url-row { display:flex; gap:0.4rem; margin-top:0.4rem; }
      .dh-share-url-row input { flex:1; padding:0.4rem 0.55rem; border:1px solid var(--border); border-radius:6px; background:var(--surface); color:var(--text); font-size:0.82rem; font-family:monospace; }
      .dh-share-list { margin-top:1rem; border-top:1px solid var(--border); padding-top:0.75rem; }
      .dh-share-list h4 { font-size:0.8rem; text-transform:uppercase; letter-spacing:0.05em; color:var(--text-muted); margin:0 0 0.5rem; }
      .dh-share-item { display:flex; align-items:center; justify-content:space-between; gap:0.5rem; padding:0.5rem 0.6rem; border:1px solid var(--border); border-radius:6px; margin-bottom:0.45rem; background:var(--bg); font-size:0.82rem; }
      .dh-share-meta { min-width:0; flex:1; }
      .dh-share-badges { display:flex; flex-wrap:wrap; gap:0.35rem; margin-top:0.2rem; font-size:0.74rem; color:var(--text-muted); }
      .dh-share-badge { background:var(--surface); border:1px solid var(--border); border-radius:4px; padding:0.05rem 0.35rem; }
      .dh-share-badge.inactive { color:#cf222e; border-color:#cf222e; }
      .dh-share-toggle { background:var(--surface); border:1px solid var(--border); border-radius:999px; padding:0.08rem 0.45rem; font-size:0.73rem; font-weight:600; color:var(--text-muted); cursor:pointer; }
      .dh-share-toggle:hover:not(:disabled) { border-color:var(--accent); color:var(--text); }
      .dh-share-toggle.on { color:#0969da; border-color:#0969da; background:rgba(9,105,218,0.12); }
      html.dark .dh-share-toggle.on { color:#58a6ff; border-color:#58a6ff; background:rgba(88,166,255,0.18); }
      .dh-share-btns { display:flex; gap:0.3rem; flex-shrink:0; }
      .dh-share-err { color:#cf222e; font-size:0.82rem; margin-top:0.4rem; }
    `;
    document.head.appendChild(style);

    modalEl = document.createElement('div');
    modalEl.className = 'dh-share-backdrop';
    modalEl.id = 'dh-share-modal';
    modalEl.innerHTML = `
      <div class="dh-share-box" role="dialog" aria-modal="true" aria-labelledby="dh-share-title">
        <div class="dh-share-head">
          <h3 id="dh-share-title">🔗 Dela publik länk</h3>
          <button type="button" class="dh-share-close" id="dh-share-close" aria-label="Stäng">&times;</button>
        </div>
        <form id="dh-share-form">
          <div class="dh-share-grid">
            <div class="dh-share-field">
              <label for="dh-share-exp">Giltighetstid</label>
              <select id="dh-share-exp">
                <option value="24">24 timmar</option>
                <option value="168" selected>7 dagar</option>
                <option value="720">30 dagar</option>
                <option value="">Ingen gräns</option>
              </select>
            </div>
            <div class="dh-share-field">
              <label for="dh-share-max">Max visningar (valfritt)</label>
              <input type="number" id="dh-share-max" min="1" placeholder="Obegränsat (t.ex. 1)">
            </div>
            <div class="dh-share-field">
              <label for="dh-share-pw">Lösenord (valfritt)</label>
              <input type="password" id="dh-share-pw" autocomplete="new-password" placeholder="Lämna tomt för öppen länk">
            </div>
            <div class="dh-share-field">
              <label for="dh-share-label">Etikett / anteckning (valfritt)</label>
              <input type="text" id="dh-share-label" maxlength="200" placeholder="t.ex. Till kund">
            </div>
            <div class="dh-share-field" style="grid-column:1 / -1;">
              <label for="dh-share-email">📧 Skicka länk till e-postadress (valfritt)</label>
              <input type="email" id="dh-share-email" maxlength="254" placeholder="t.ex. mottagare@exempel.se">
            </div>
            <div class="dh-share-field" id="dh-share-edit-wrap" style="grid-column:1 / -1;display:none;">
              <label style="display:flex;align-items:center;gap:0.45rem;cursor:pointer;font-size:0.84rem;color:var(--text);margin:0.15rem 0 0;">
                <input type="checkbox" id="dh-share-edit" style="width:auto;accent-color:var(--accent);">
                <span id="dh-share-edit-label">✏️ Tillåt att mottagaren redigerar befintliga filer</span>
              </label>
            </div>
            <div class="dh-share-field" id="dh-share-upload-wrap" style="grid-column:1 / -1;display:none;">
              <label style="display:flex;align-items:center;gap:0.45rem;cursor:pointer;font-size:0.84rem;color:var(--text);margin:0.15rem 0 0;">
                <input type="checkbox" id="dh-share-upload" style="width:auto;accent-color:var(--accent);">
                <span>📤 Tillåt att mottagaren laddar upp filer till den här mappen</span>
              </label>
            </div>
          </div>
          <div style="display:flex;justify-content:flex-end;gap:0.5rem;">
            <a href="/shares" class="btn" style="margin-right:auto;font-size:0.8rem;">Alla delningar</a>
            <button type="submit" class="btn btn-primary" id="dh-share-submit">Skapa delningslänk</button>
          </div>
          <div class="dh-share-err" id="dh-share-err"></div>
        </form>

        <div class="dh-share-created" id="dh-share-created">
          <div id="dh-share-created-msg" style="font-size:0.82rem;font-weight:600;">✓ Delningslänk skapad:</div>
          <div class="dh-share-url-row">
            <input type="text" id="dh-share-new-url" readonly>
            <button type="button" class="btn btn-primary" id="dh-share-copy-new">Kopiera</button>
          </div>
        </div>

        <div class="dh-share-list">
          <h4>Befintliga länkar för detta objekt</h4>
          <div id="dh-share-items" style="font-size:0.84rem;color:var(--text-muted);">Laddar...</div>
        </div>
      </div>
    `;
    document.body.appendChild(modalEl);

    modalEl.addEventListener('click', (e) => {
      if (e.target === modalEl) close();
    });
    document.getElementById('dh-share-close').addEventListener('click', close);
    document.getElementById('dh-share-copy-new').addEventListener('click', () => {
      const inp = document.getElementById('dh-share-new-url');
      copyText(inp.value, document.getElementById('dh-share-copy-new'));
    });
    document.getElementById('dh-share-form').addEventListener('submit', createShare);
    return modalEl;
  }

  async function copyText(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    if (btn) {
      const prev = btn.textContent;
      btn.textContent = '✓ Kopierad';
      setTimeout(() => { btn.textContent = prev; }, 1500);
    }
  }

  async function loadShares() {
    const listEl = document.getElementById('dh-share-items');
    listEl.textContent = 'Laddar...';
    try {
      const res = await fetch('/api/shares?rel=' + encodeURIComponent(currentRel));
      const data = await res.json();
      const shares = data.shares || [];
      if (!shares.length) {
        listEl.textContent = 'Inga aktiva länkar ännu.';
        return;
      }
      listEl.innerHTML = '';
      shares.forEach(s => {
        const item = document.createElement('div');
        item.className = 'dh-share-item';
        const statusBadge = s.expired
          ? '<span class="dh-share-badge inactive">Utgången</span>'
          : (s.exhausted ? '<span class="dh-share-badge inactive">Förbrukad</span>' : '<span class="dh-share-badge">Aktiv</span>');
        const views = s.max_views ? `${s.view_count}/${s.max_views} visn.` : `${s.view_count} visn.`;
        const canEdit = typeof s.can_edit === 'boolean' ? s.can_edit : isEditableRel(s.rel, s.is_dir);
        item.innerHTML = `
          <div class="dh-share-meta">
            <div style="font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(s.label || s.token.slice(0, 12) + '…')}</div>
            <div class="dh-share-badges">
              ${statusBadge}
              <span class="dh-share-badge">⏱ ${esc(fmtDate(s.expires_at))}</span>
              <span class="dh-share-badge">👁 ${esc(views)}</span>
              ${s.has_password ? '<span class="dh-share-badge">🔒 Lösenord</span>' : ''}
              ${canEdit ? `<button type="button" class="dh-share-toggle${s.allow_edit ? ' on' : ''}" data-toggle="allow_edit" aria-pressed="${s.allow_edit ? 'true' : 'false'}" title="Klicka för att slå på/av redigering">✏️ Redigering</button>` : ''}
              ${s.is_dir ? `<button type="button" class="dh-share-toggle${s.allow_upload ? ' on' : ''}" data-toggle="allow_upload" aria-pressed="${s.allow_upload ? 'true' : 'false'}" title="Klicka för att slå på/av uppladdning">📤 Uppladdning</button>` : ''}
            </div>
          </div>
          <div class="dh-share-btns">
            <button type="button" class="btn" data-copy>Kopiera</button>
            <button type="button" class="btn" data-del style="color:#cf222e;border-color:#cf222e;">Återkalla</button>
          </div>
        `;
        item.querySelectorAll('[data-toggle]').forEach(btn => {
          btn.addEventListener('click', async () => {
            const field = btn.getAttribute('data-toggle');
            const errEl = document.getElementById('dh-share-err');
            if (errEl) errEl.textContent = '';
            btn.disabled = true;
            try {
              const r = await fetch('/api/shares/' + s.id, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ [field]: !s[field] }),
              });
              const d = await r.json();
              if (!r.ok || !d.success) throw new Error(d.error || 'Kunde inte uppdatera rättighet.');
              s.allow_edit = Boolean(d.share.allow_edit);
              s.allow_upload = Boolean(d.share.allow_upload);
              const on = Boolean(s[field]);
              btn.classList.toggle('on', on);
              btn.setAttribute('aria-pressed', on ? 'true' : 'false');
            } catch (err) {
              if (errEl) errEl.textContent = err.message || 'Kunde inte uppdatera rättighet.';
            } finally {
              btn.disabled = false;
            }
          });
        });
        item.querySelector('[data-copy]').addEventListener('click', (e) => copyText(s.url, e.currentTarget));
        item.querySelector('[data-del]').addEventListener('click', async () => {
          if (!confirm('Återkalla den här delningslänken?')) return;
          await fetch('/api/shares/' + s.id, { method: 'DELETE' });
          loadShares();
        });
        listEl.appendChild(item);
      });
    } catch (e) {
      listEl.textContent = 'Kunde inte hämta delningslänkar.';
    }
  }

  async function createShare(e) {
    e.preventDefault();
    const errEl = document.getElementById('dh-share-err');
    errEl.textContent = '';
    const expVal = document.getElementById('dh-share-exp').value;
    const maxVal = document.getElementById('dh-share-max').value.trim();
    const pwVal = document.getElementById('dh-share-pw').value;
    const labelVal = document.getElementById('dh-share-label').value.trim();
    const emailVal = document.getElementById('dh-share-email').value.trim();
    const uploadCb = document.getElementById('dh-share-upload');
    const allowUpload = Boolean(currentIsDir && uploadCb && uploadCb.checked);
    const editCb = document.getElementById('dh-share-edit');
    const allowEdit = Boolean(currentCanEdit && editCb && editCb.checked);

    const payload = {
      rel: currentRel,
      expires_in_hours: expVal ? Number(expVal) : null,
      max_views: maxVal ? Number(maxVal) : null,
      password: pwVal || null,
      label: labelVal,
      recipient_email: emailVal || null,
      allow_upload: allowUpload,
      allow_edit: allowEdit,
    };
    try {
      const res = await fetch('/api/shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        errEl.textContent = data.error || 'Kunde inte skapa delningslänk.';
        return;
      }
      document.getElementById('dh-share-pw').value = '';
      document.getElementById('dh-share-max').value = '';
      document.getElementById('dh-share-label').value = '';
      document.getElementById('dh-share-email').value = '';
      if (uploadCb) uploadCb.checked = false;
      if (editCb) editCb.checked = false;

      const createdBox = document.getElementById('dh-share-created');
      const createdMsg = document.getElementById('dh-share-created-msg');
      const urlInput = document.getElementById('dh-share-new-url');
      urlInput.value = data.share.url;
      let perms = [];
      if (data.share.allow_edit) perms.push('redigering');
      if (data.share.allow_upload) perms.push('uppladdning');
      let msg = perms.length
        ? `✓ Delningslänk skapad (med ${perms.join(' & ')})`
        : '✓ Delningslänk skapad (skrivskyddad)';
      if (data.email_sent && data.email_to) {
        msg += ` och skickad till ${data.email_to}`;
      }
      createdMsg.textContent = msg + ':';
      if (data.email_error) {
        errEl.textContent = data.email_error;
      }
      createdBox.style.display = 'block';
      copyText(data.share.url, document.getElementById('dh-share-copy-new'));
      loadShares();
    } catch (err) {
      errEl.textContent = 'Nätverksfel: ' + err.message;
    }
  }

  function open(rel, displayName, isDir) {
    ensureModal();
    currentRel = String(rel || '').replace(/^\/+/, '');
    currentIsDir = Boolean(isDir);
    currentCanEdit = isEditableRel(currentRel, currentIsDir);
    document.getElementById('dh-share-title').textContent = '🔗 Dela: ' + (displayName || currentRel.split('/').pop() || currentRel);
    document.getElementById('dh-share-err').textContent = '';
    document.getElementById('dh-share-created').style.display = 'none';
    const editWrap = document.getElementById('dh-share-edit-wrap');
    const editCb = document.getElementById('dh-share-edit');
    const editLbl = document.getElementById('dh-share-edit-label');
    if (editWrap) editWrap.style.display = currentCanEdit ? 'block' : 'none';
    if (editCb) editCb.checked = false;
    if (editLbl) {
      editLbl.textContent = currentIsDir
        ? '✏️ Tillåt att mottagaren redigerar befintliga filer i mappen'
        : '✏️ Tillåt att mottagaren redigerar den här filen';
    }
    const upWrap = document.getElementById('dh-share-upload-wrap');
    const upCb = document.getElementById('dh-share-upload');
    if (upWrap) upWrap.style.display = currentIsDir ? 'block' : 'none';
    if (upCb) upCb.checked = false;
    modalEl.style.display = 'flex';
    loadShares();
  }

  function close() {
    if (modalEl) modalEl.style.display = 'none';
  }

  global.DHShareModal = { open, close };
})(window);
