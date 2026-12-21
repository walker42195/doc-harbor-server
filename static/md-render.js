/* Delad Markdown-hjälp för file.html, edit.html och share_view.html:
 * - Mermaid-diagram med automatiskt tema (ljust/mörkt)
 * - Kopiera-knapp på kodblock
 * - Omskrivning av relativa bildlänkar i live-förhandsgranskning
 */
(function (global) {
  'use strict';

  let mermaidSeq = 0;

  function isDark() {
    return document.documentElement.classList.contains('dark');
  }

  function normalizePosix(path) {
    const out = [];
    for (const part of String(path || '').split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (out.length) out.pop();
        else return null;
      } else {
        out.push(part);
      }
    }
    return out.join('/');
  }

  function rewriteRelativeImages(container, baseDir, imagePrefix) {
    if (!container || baseDir === undefined || baseDir === null) return;
    const prefix = imagePrefix || '/image/';
    container.querySelectorAll('img[src]').forEach(img => {
      const raw = (img.getAttribute('src') || '').trim();
      if (!raw || /^(https?:|\/|data:|\/\/|#)/i.test(raw)) return;
      const clean = decodeURIComponent(raw.split('?')[0].split('#')[0]);
      const joined = normalizePosix(baseDir ? (baseDir + '/' + clean) : clean);
      if (!joined) return;
      const encoded = joined.split('/').map(encodeURIComponent).join('/');
      img.setAttribute('src', prefix + encoded);
    });
  }

  function disableTaskCheckboxes(container) {
    if (!container) return;
    container.querySelectorAll('input[type="checkbox"]').forEach(cb => {
      cb.disabled = true;
      cb.classList.add('md-task-cb');
      const li = cb.closest('li');
      if (li) li.classList.add('md-task-item');
    });
  }

  function addCopyButtons(container) {
    if (!container) return;
    container.querySelectorAll('pre').forEach(pre => {
      const code = pre.querySelector('code');
      if (!code || code.classList.contains('language-mermaid')) return;
      if (pre.querySelector('.md-copy-btn')) return;
      pre.style.position = 'relative';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'md-copy-btn';
      btn.textContent = 'Kopiera';
      btn.title = 'Kopiera kodblock';
      btn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(code.textContent || '');
          btn.textContent = '✓ Kopierat';
          setTimeout(() => { btn.textContent = 'Kopiera'; }, 1500);
        } catch (_) {}
      });
      pre.appendChild(btn);
    });
  }

  async function renderMermaid(container) {
    if (!container || typeof global.mermaid === 'undefined') return;
    const nodes = [];

    // 1. Nya kodblock från Markdown
    container.querySelectorAll('pre > code.language-mermaid').forEach(code => {
      const src = code.textContent || '';
      const pre = code.parentElement;
      const wrap = document.createElement('div');
      wrap.className = 'dh-mermaid';
      wrap.dataset.mermaidSrc = src;
      pre.replaceWith(wrap);
      nodes.push(wrap);
    });

    // 2. Redan konverterade noder (vid temabyte)
    container.querySelectorAll('.dh-mermaid[data-mermaid-src]').forEach(wrap => {
      if (!nodes.includes(wrap)) nodes.push(wrap);
    });

    if (!nodes.length) return;

    global.mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: isDark() ? 'dark' : 'default',
    });

    for (const wrap of nodes) {
      const src = wrap.dataset.mermaidSrc || '';
      const id = 'dh-mmd-' + (++mermaidSeq);
      try {
        const res = await global.mermaid.render(id, src);
        wrap.innerHTML = res.svg;
        wrap.classList.remove('dh-mermaid-error');
      } catch (err) {
        wrap.classList.add('dh-mermaid-error');
        wrap.innerHTML = '';
        const pre = document.createElement('pre');
        pre.textContent = src;
        const msg = document.createElement('div');
        msg.className = 'dh-mermaid-err-msg';
        msg.textContent = 'Mermaid-diagram kunde inte renderas: ' + (err && err.message ? err.message : String(err));
        wrap.appendChild(msg);
        wrap.appendChild(pre);
        // Städa bort eventuella temporära fel-element från Mermaid
        const junk = document.getElementById('d' + id);
        if (junk) junk.remove();
      }
    }
  }

  function enhance(container, opts) {
    opts = opts || {};
    if (!container) return;
    disableTaskCheckboxes(container);
    if (opts.baseDir !== undefined) {
      rewriteRelativeImages(container, opts.baseDir, opts.imagePrefix || '/image/');
    }
    if (opts.copyButtons !== false) {
      addCopyButtons(container);
    }
    renderMermaid(container);
  }

  // Re-rendera Mermaid automatiskt när användaren växlar ljust/mörkt tema
  global.addEventListener('dh:themechange', () => {
    document.querySelectorAll('.markdown-body, .md-preview').forEach(el => {
      if (el.querySelector('.dh-mermaid[data-mermaid-src]')) {
        renderMermaid(el);
      }
    });
  });

  global.DHMarkdown = {
    enhance,
    renderMermaid,
    rewriteRelativeImages,
    disableTaskCheckboxes,
    addCopyButtons,
  };
})(window);
