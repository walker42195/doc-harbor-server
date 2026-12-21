/* Doc-Harbor delad bildvisare:
 * - DHImageViewer.initInline(opts)   -> inbäddad bildbläddrare på /browse/<bild> (file.html)
 * - DHImageViewer.createLightbox(opts) -> helskärms-lightbox (<dialog>) i mappvyn (directory.html)
 */
(function (global) {
  'use strict';

  const STRIP_PREF_KEY = 'dh_image_strip_visible';
  const reducedMotion = () =>
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function loadStripPref() {
    try {
      const v = localStorage.getItem(STRIP_PREF_KEY);
      return v === null ? true : v === '1';
    } catch (_) {
      return true;
    }
  }

  function saveStripPref(visible) {
    try {
      localStorage.setItem(STRIP_PREF_KEY, visible ? '1' : '0');
    } catch (_) {}
  }

  function formatMeta(imgEl, sizeFmt) {
    const parts = [];
    if (imgEl && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
      parts.push(imgEl.naturalWidth + ' × ' + imgEl.naturalHeight);
    }
    if (sizeFmt) {
      parts.push(sizeFmt);
    }
    return parts.join(' · ');
  }

  function preloadNeighbors(images, index) {
    if (!images || images.length <= 1) return;
    const n = images.length;
    const nextIdx = (index + 1) % n;
    const prevIdx = (index - 1 + n) % n;
    [nextIdx, prevIdx].forEach((i) => {
      if (i !== index && images[i] && images[i].image_url) {
        const pre = new Image();
        pre.src = images[i].image_url;
      }
    });
  }

  function attachSwipe(stageEl, getZoomed, onNext, onPrev) {
    let startX = 0;
    let startY = 0;
    let active = false;

    stageEl.addEventListener(
      'touchstart',
      (e) => {
        if (getZoomed() || e.touches.length !== 1) {
          active = false;
          return;
        }
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        active = true;
      },
      { passive: true }
    );

    stageEl.addEventListener(
      'touchend',
      (e) => {
        if (!active || getZoomed() || e.changedTouches.length !== 1) {
          active = false;
          return;
        }
        active = false;
        const dx = e.changedTouches[0].clientX - startX;
        const dy = e.changedTouches[0].clientY - startY;
        if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.3) {
          if (dx < 0) onNext();
          else onPrev();
        }
      },
      { passive: true }
    );
  }

  function buildFilmstrip(stripEl, images, activeIndex, onSelect) {
    stripEl.innerHTML = '';
    if (!images || images.length <= 1) {
      stripEl.hidden = true;
      return [];
    }
    const buttons = [];
    const frag = document.createDocumentFragment();
    images.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dh-iv-thumb' + (idx === activeIndex ? ' active' : '');
      btn.title = item.name;
      btn.setAttribute('aria-label', 'Visa bild ' + (idx + 1) + ' av ' + images.length + ': ' + item.name);
      if (idx === activeIndex) {
        btn.setAttribute('aria-current', 'true');
      }
      const thumbImg = document.createElement('img');
      thumbImg.src = item.image_url;
      thumbImg.alt = '';
      thumbImg.loading = 'lazy';
      thumbImg.decoding = 'async';
      btn.appendChild(thumbImg);
      btn.addEventListener('click', () => onSelect(idx));
      frag.appendChild(btn);
      buttons.push(btn);
    });
    stripEl.appendChild(frag);
    return buttons;
  }

  function updateFilmstripActive(buttons, index, instant) {
    buttons.forEach((btn, idx) => {
      const isAct = idx === index;
      btn.classList.toggle('active', isAct);
      if (isAct) {
        btn.setAttribute('aria-current', 'true');
        if (typeof btn.scrollIntoView === 'function') {
          btn.scrollIntoView({
            behavior: instant || reducedMotion() ? 'auto' : 'smooth',
            inline: 'center',
            block: 'nearest',
          });
        }
      } else {
        btn.removeAttribute('aria-current');
      }
    });
  }

  function isEditableFocused() {
    const el = document.activeElement;
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  }

  // ── 1. Inline bildvisare för templates/file.html ──────────────────────────
  function initInline(opts) {
    const images = Array.isArray(opts.images) ? opts.images : [];
    if (!images.length) return null;

    let index = Math.max(0, Math.min(opts.initialIndex || 0, images.length - 1));
    let zoomed = false;
    let stripVisible = loadStripPref();
    let loadToken = 0;

    const stageEl = document.getElementById('dh-iv-stage');
    const imgEl = document.getElementById('dh-iv-img');
    const prevEl = document.getElementById('dh-iv-prev');
    const nextEl = document.getElementById('dh-iv-next');
    const headerPrevEl = document.getElementById('dh-iv-header-prev');
    const headerNextEl = document.getElementById('dh-iv-header-next');
    const counterEl = document.getElementById('dh-iv-counter');
    const metaEl = document.getElementById('dh-iv-meta');
    const titleEl = document.getElementById('dh-iv-title');
    const downloadEl = document.getElementById('dh-iv-download');
    const historyEl = document.getElementById('dh-iv-history');
    const deleteFormEl = document.getElementById('dh-iv-delete-form');
    const zoomBtnEl = document.getElementById('dh-iv-zoom-btn');
    const stripToggleEl = document.getElementById('dh-iv-strip-toggle');
    const stripEl = document.getElementById('dh-iv-strip');
    const liveEl = document.getElementById('dh-iv-live');
    const crumbCurrentEl = document.querySelector('.breadcrumb .current');

    if (!stageEl || !imgEl) return null;

    let thumbButtons = [];

    function applyZoomUI() {
      stageEl.classList.toggle('is-zoomed', zoomed);
      if (zoomBtnEl) {
        zoomBtnEl.textContent = zoomed ? '🔍 Anpassa' : '🔍 100%';
        zoomBtnEl.setAttribute('aria-pressed', zoomed ? 'true' : 'false');
      }
      if (!zoomed) {
        stageEl.scrollTop = 0;
        stageEl.scrollLeft = 0;
      }
    }

    function applyStripUI() {
      if (!stripEl) return;
      const show = images.length > 1 && stripVisible;
      stripEl.hidden = !show;
      if (stripToggleEl) {
        stripToggleEl.hidden = images.length <= 1;
        stripToggleEl.setAttribute('aria-pressed', show ? 'true' : 'false');
      }
    }

    function updateMeta(item) {
      if (metaEl) {
        metaEl.textContent = formatMeta(imgEl, item.size_fmt);
      }
    }

    function show(newIndex, initial) {
      const n = images.length;
      index = ((newIndex % n) + n) % n;
      const item = images[index];
      const prevItem = images[(index - 1 + n) % n];
      const nextItem = images[(index + 1) % n];

      zoomed = false;
      applyZoomUI();

      if (titleEl) titleEl.textContent = item.name;
      if (crumbCurrentEl) crumbCurrentEl.textContent = item.name;
      document.title = item.name + ' — doc-harbor';

      if (counterEl && n > 1) {
        counterEl.textContent = (index + 1) + ' / ' + n;
      }
      if (downloadEl) downloadEl.href = item.download_url;

      if (historyEl) {
        if (item.version_count > 0) {
          historyEl.href = item.history_url;
          historyEl.textContent = '🕓 Historik (' + item.version_count + ')';
          historyEl.hidden = false;
        } else {
          historyEl.hidden = true;
        }
      }

      if (deleteFormEl) {
        deleteFormEl.action = item.delete_url;
        deleteFormEl.dataset.filename = item.name;
      }

      window.dispatchEvent(new CustomEvent('dh:imagechange', { detail: item }));

      [prevEl, headerPrevEl].forEach((el) => {
        if (el && prevItem) el.href = prevItem.url;
      });
      [nextEl, headerNextEl].forEach((el) => {
        if (el && nextItem) el.href = nextItem.url;
      });

      if (!initial && window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState({ imageIndex: index }, '', item.url);
      }

      const token = ++loadToken;
      const targetSrc = item.image_url;
      const currentAttrSrc = imgEl.getAttribute('src');

      if (currentAttrSrc !== targetSrc) {
        stageEl.classList.add('is-loading');
        imgEl.classList.add('is-loading');
        if (metaEl) metaEl.textContent = item.size_fmt || '';
        imgEl.onload = function () {
          if (token !== loadToken) return;
          stageEl.classList.remove('is-loading');
          imgEl.classList.remove('is-loading');
          updateMeta(item);
        };
        imgEl.onerror = function () {
          if (token !== loadToken) return;
          stageEl.classList.remove('is-loading');
          imgEl.classList.remove('is-loading');
        };
        imgEl.src = targetSrc;
      } else {
        if (imgEl.complete && imgEl.naturalWidth > 0) {
          updateMeta(item);
        } else {
          imgEl.addEventListener('load', () => updateMeta(item), { once: true });
        }
      }
      imgEl.alt = item.name;

      if (thumbButtons.length) {
        updateFilmstripActive(thumbButtons, index, initial);
      }

      if (liveEl && !initial) {
        liveEl.textContent = 'Bild ' + (index + 1) + ' av ' + n + ': ' + item.name;
      }

      preloadNeighbors(images, index);
    }

    function next() {
      if (images.length > 1) show(index + 1, false);
    }
    function prev() {
      if (images.length > 1) show(index - 1, false);
    }
    function toggleZoom() {
      zoomed = !zoomed;
      applyZoomUI();
    }

    function interceptLink(el, fn) {
      if (!el) return;
      el.addEventListener('click', (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        fn();
      });
    }

    interceptLink(prevEl, prev);
    interceptLink(nextEl, next);
    interceptLink(headerPrevEl, prev);
    interceptLink(headerNextEl, next);

    imgEl.addEventListener('click', toggleZoom);
    if (zoomBtnEl) zoomBtnEl.addEventListener('click', toggleZoom);

    if (stripEl) {
      thumbButtons = buildFilmstrip(stripEl, images, index, (i) => show(i, false));
      applyStripUI();
    }
    if (stripToggleEl) {
      stripToggleEl.addEventListener('click', () => {
        stripVisible = !stripVisible;
        saveStripPref(stripVisible);
        applyStripUI();
        if (stripVisible && thumbButtons.length) {
          updateFilmstripActive(thumbButtons, index, true);
        }
      });
    }

    attachSwipe(stageEl, () => zoomed, next, prev);

    document.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || isEditableFocused()) return;
      if (e.key === 'ArrowRight') {
        if (images.length > 1) {
          e.preventDefault();
          next();
        }
      } else if (e.key === 'ArrowLeft') {
        if (images.length > 1) {
          e.preventDefault();
          prev();
        }
      } else if (e.key === 'Home') {
        if (images.length > 1) {
          e.preventDefault();
          show(0, false);
        }
      } else if (e.key === 'End') {
        if (images.length > 1) {
          e.preventDefault();
          show(images.length - 1, false);
        }
      } else if (e.key === 'z' || e.key === 'Z') {
        e.preventDefault();
        toggleZoom();
      } else if (e.key === 'Escape' && opts.upUrl) {
        e.preventDefault();
        window.location.href = opts.upUrl;
      }
    });

    show(index, true);
    return { show, next, prev, toggleZoom };
  }

  // ── 2. Lightbox (<dialog>) för templates/directory.html ───────────────────
  function createLightbox(opts) {
    const dialog = document.getElementById('dh-lightbox');
    if (!dialog) return null;

    const isReadOnly = Boolean(opts && opts.isReadOnly);
    const onDelete = opts && typeof opts.onDelete === 'function' ? opts.onDelete : null;

    const titleEl = dialog.querySelector('#dh-lb-title');
    const counterEl = dialog.querySelector('#dh-lb-counter');
    const metaEl = dialog.querySelector('#dh-lb-meta');
    const stageEl = dialog.querySelector('#dh-lb-stage');
    const imgEl = dialog.querySelector('#dh-lb-img');
    const prevBtn = dialog.querySelector('#dh-lb-prev');
    const nextBtn = dialog.querySelector('#dh-lb-next');
    const zoomBtn = dialog.querySelector('#dh-lb-zoom');
    const stripToggleBtn = dialog.querySelector('#dh-lb-strip-toggle');
    const openPageLink = dialog.querySelector('#dh-lb-open-page');
    const downloadLink = dialog.querySelector('#dh-lb-download');
    const deleteBtn = dialog.querySelector('#dh-lb-delete');
    const closeBtn = dialog.querySelector('#dh-lb-close');
    const stripEl = dialog.querySelector('#dh-lb-strip');
    const liveEl = dialog.querySelector('#dh-lb-live');

    let images = [];
    let index = 0;
    let zoomed = false;
    let stripVisible = loadStripPref();
    let thumbButtons = [];
    let loadToken = 0;

    function applyZoomUI() {
      stageEl.classList.toggle('is-zoomed', zoomed);
      if (zoomBtn) {
        zoomBtn.textContent = zoomed ? '🔍 Anpassa' : '🔍 100%';
        zoomBtn.setAttribute('aria-pressed', zoomed ? 'true' : 'false');
      }
      if (!zoomed) {
        stageEl.scrollTop = 0;
        stageEl.scrollLeft = 0;
      }
    }

    function applyStripUI() {
      const show = images.length > 1 && stripVisible;
      stripEl.hidden = !show;
      if (stripToggleBtn) {
        stripToggleBtn.hidden = images.length <= 1;
        stripToggleBtn.setAttribute('aria-pressed', show ? 'true' : 'false');
      }
    }

    function updateMeta(item) {
      if (metaEl) {
        metaEl.textContent = formatMeta(imgEl, item.size_fmt);
      }
    }

    function show(newIndex, instant) {
      if (!images.length) {
        dialog.close();
        return;
      }
      const n = images.length;
      index = ((newIndex % n) + n) % n;
      const item = images[index];

      zoomed = false;
      applyZoomUI();

      titleEl.textContent = item.name;
      counterEl.textContent = (index + 1) + ' / ' + n;
      counterEl.hidden = n <= 1;
      prevBtn.hidden = n <= 1;
      nextBtn.hidden = n <= 1;

      if (openPageLink) openPageLink.href = item.url;
      if (downloadLink) downloadLink.href = item.download_url;
      if (deleteBtn) deleteBtn.hidden = isReadOnly;

      const token = ++loadToken;
      stageEl.classList.add('is-loading');
      imgEl.classList.add('is-loading');
      if (metaEl) metaEl.textContent = item.size_fmt || '';

      imgEl.onload = function () {
        if (token !== loadToken) return;
        stageEl.classList.remove('is-loading');
        imgEl.classList.remove('is-loading');
        updateMeta(item);
      };
      imgEl.onerror = function () {
        if (token !== loadToken) return;
        stageEl.classList.remove('is-loading');
        imgEl.classList.remove('is-loading');
      };
      imgEl.src = item.image_url;
      imgEl.alt = item.name;
      if (imgEl.complete && imgEl.naturalWidth > 0) {
        stageEl.classList.remove('is-loading');
        imgEl.classList.remove('is-loading');
        updateMeta(item);
      }

      if (thumbButtons.length) {
        updateFilmstripActive(thumbButtons, index, instant);
      }
      if (liveEl) {
        liveEl.textContent = 'Bild ' + (index + 1) + ' av ' + n + ': ' + item.name;
      }

      preloadNeighbors(images, index);
    }

    function next() {
      if (images.length > 1) show(index + 1, false);
    }
    function prev() {
      if (images.length > 1) show(index - 1, false);
    }
    function toggleZoom() {
      zoomed = !zoomed;
      applyZoomUI();
    }

    function open(imageList, startIndex) {
      images = imageList.slice();
      if (!images.length) return;
      index = Math.max(0, Math.min(startIndex || 0, images.length - 1));
      thumbButtons = buildFilmstrip(stripEl, images, index, (i) => show(i, false));
      applyStripUI();
      if (!dialog.open) {
        dialog.showModal();
      }
      show(index, true);
    }

    prevBtn.addEventListener('click', prev);
    nextBtn.addEventListener('click', next);
    if (zoomBtn) zoomBtn.addEventListener('click', toggleZoom);
    imgEl.addEventListener('click', toggleZoom);
    if (closeBtn) closeBtn.addEventListener('click', () => dialog.close());

    // Klick på tom bakgrund i bildytan stänger lightboxen (när bilden inte är inzoomad)
    stageEl.addEventListener('click', (e) => {
      if (e.target === stageEl && !zoomed) {
        dialog.close();
      }
    });

    if (stripToggleBtn) {
      stripToggleBtn.addEventListener('click', () => {
        stripVisible = !stripVisible;
        saveStripPref(stripVisible);
        applyStripUI();
        if (stripVisible && thumbButtons.length) {
          updateFilmstripActive(thumbButtons, index, true);
        }
      });
    }

    if (deleteBtn && !isReadOnly) {
      deleteBtn.addEventListener('click', async () => {
        const current = images[index];
        if (!current) return;
        if (!confirm('Radera ' + current.name + '? Detta går inte att ångra.')) return;
        deleteBtn.disabled = true;
        try {
          const ok = onDelete ? await onDelete(current) : false;
          if (ok) {
            images.splice(index, 1);
            if (!images.length) {
              dialog.close();
              return;
            }
            if (index >= images.length) index = 0;
            thumbButtons = buildFilmstrip(stripEl, images, index, (i) => show(i, false));
            applyStripUI();
            show(index, true);
          }
        } finally {
          deleteBtn.disabled = false;
        }
      });
    }

    attachSwipe(stageEl, () => zoomed, next, prev);

    dialog.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || isEditableFocused()) return;
      if (e.key === 'ArrowRight') {
        if (images.length > 1) {
          e.preventDefault();
          next();
        }
      } else if (e.key === 'ArrowLeft') {
        if (images.length > 1) {
          e.preventDefault();
          prev();
        }
      } else if (e.key === 'Home') {
        if (images.length > 1) {
          e.preventDefault();
          show(0, false);
        }
      } else if (e.key === 'End') {
        if (images.length > 1) {
          e.preventDefault();
          show(images.length - 1, false);
        }
      } else if (e.key === 'z' || e.key === 'Z') {
        e.preventDefault();
        toggleZoom();
      }
    });

    dialog.addEventListener('close', () => {
      zoomed = false;
      applyZoomUI();
      dialog.returnValue = '';
    });

    return { open, close: () => dialog.close(), next, prev, isOpen: () => dialog.open };
  }

  global.DHImageViewer = {
    initInline: initInline,
    createLightbox: createLightbox,
  };
})(window);
