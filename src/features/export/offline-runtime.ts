/** Lightweight progressive-enhancement client runtime embedded into standalone
 *  offline HTML exports (`buildOfflineHtml`). Works directly over `file://` or
 *  any static HTTP server. */
export const OFFLINE_RUNTIME_JS = `(() => {
  const doc = document;
  const rootEl = doc.documentElement;
  rootEl.classList.add("has-js");
  const shell = doc.querySelector(".offline-shell");
  if (!shell) return;
  const rootId = shell.getAttribute("data-root-id") || "";
  const surface = shell.querySelector(".offline-surface");
  const pageEls = Array.from(shell.querySelectorAll(".offline-page"));
  const pageMap = new Map(pageEls.map((el) => [el.getAttribute("data-page-id"), el]));
  const navLinks = Array.from(shell.querySelectorAll("[data-offline-nav]"));
  const drawer = doc.getElementById("offline-drawer");
  const searchBackdrop = doc.getElementById("offline-search");
  const searchInput = doc.getElementById("offline-search-input");
  const searchList = doc.getElementById("offline-search-list");
  const lightbox = doc.getElementById("offline-lightbox");
  const lightboxImg = lightbox ? lightbox.querySelector("img") : null;
  const themeBtn = shell.querySelector("[data-offline-theme]");
  const navPane = shell.querySelector(".offline-nav-pane");
  const navResize = shell.querySelector(".offline-nav-resize");
  const mobilePillTitle = shell.querySelector("[data-offline-mobile-title]");
  let activeId = rootId;

  function pageIdFromHash() {
    const raw = window.location.hash.replace(/^#/, "");
    if (!raw) return rootId;
    const params = new URLSearchParams(raw);
    const id = params.get("page");
    if (id && pageMap.has(id)) return id;
    if (raw.startsWith("offline-page-")) {
      const legacy = raw.slice("offline-page-".length);
      if (pageMap.has(legacy)) return legacy;
    }
    return rootId;
  }

  function activatePage(nextId, scrollTop) {
    const targetId = pageMap.has(nextId) ? nextId : rootId;
    activeId = targetId;
    for (const [id, el] of pageMap) {
      el.classList.toggle("is-active", id === targetId);
    }
    for (const link of navLinks) {
      const isCurrent = link.getAttribute("data-offline-nav") === targetId;
      if (isCurrent) {
        link.setAttribute("aria-current", "page");
        if (link.closest(".offline-nav-pane")) {
          link.scrollIntoView({ block: "nearest" });
        }
      } else {
        link.removeAttribute("aria-current");
      }
    }
    const activeEl = pageMap.get(targetId);
    const title = (activeEl && activeEl.getAttribute("data-page-title")) || "";
    if (title) {
      doc.title = title + " · HeiNote";
      if (mobilePillTitle) mobilePillTitle.textContent = title;
    }
    if (scrollTop && surface) surface.scrollTop = 0;
  }

  function closeDrawer() {
    if (drawer) drawer.hidden = true;
    const pill = shell.querySelector("[data-offline-open-nav]");
    if (pill) pill.setAttribute("aria-expanded", "false");
  }

  function openDrawer() {
    if (!drawer) return;
    drawer.hidden = false;
    const pill = shell.querySelector("[data-offline-open-nav]");
    if (pill) pill.setAttribute("aria-expanded", "true");
  }

  // Initial route sync
  activatePage(pageIdFromHash(), false);
  window.addEventListener("hashchange", () => {
    activatePage(pageIdFromHash(), true);
    closeDrawer();
  });

  // Intercept internal #page= clicks for instant switching & drawer close
  doc.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const dbTab = target.closest("[data-offline-db-tab]");
    if (dbTab) {
      const dbv = dbTab.closest(".dbv");
      const tabId = dbTab.getAttribute("data-offline-db-tab");
      if (dbv && tabId) {
        for (const btn of dbv.querySelectorAll("[data-offline-db-tab]")) {
          const on = btn.getAttribute("data-offline-db-tab") === tabId;
          btn.classList.toggle("is-active", on);
          btn.setAttribute("aria-selected", on ? "true" : "false");
          btn.tabIndex = on ? 0 : -1;
        }
        for (const panel of dbv.querySelectorAll("[data-offline-db-panel]")) {
          panel.hidden = panel.getAttribute("data-offline-db-panel") !== tabId;
        }
      }
      return;
    }

    const link = target.closest('a[href^="#page="]');
    if (link) {
      const href = link.getAttribute("href") || "";
      const params = new URLSearchParams(href.slice(1));
      const id = params.get("page");
      if (id && pageMap.has(id)) {
        event.preventDefault();
        if (window.location.hash !== href) window.location.hash = href;
        else activatePage(id, true);
        closeDrawer();
        closeSearch();
      }
      return;
    }

    if (target.closest("[data-offline-open-nav]")) {
      openDrawer();
      return;
    }
    if (target.closest("[data-offline-close-nav]") || target === drawer) {
      closeDrawer();
      return;
    }
    if (target.closest("[data-offline-open-search]")) {
      openSearch();
      return;
    }
    if (target === searchBackdrop) {
      closeSearch();
      return;
    }
    if (target.closest("[data-offline-fullscreen]")) {
      shell.classList.add("offline-shell--fullscreen");
      return;
    }
    if (target.closest("[data-offline-exit-fullscreen]")) {
      shell.classList.remove("offline-shell--fullscreen");
      return;
    }
    if (target.closest("[data-offline-theme]")) {
      toggleTheme();
      return;
    }
    if (target === lightbox || target === lightboxImg) {
      closeLightbox();
      return;
    }
    const img = target.closest(".offline-page img.public-reader__image");
    if (img && lightbox && lightboxImg) {
      const src = img.getAttribute("src");
      if (src && src !== "#") {
        lightboxImg.src = src;
        lightboxImg.alt = img.getAttribute("alt") || "";
        lightbox.hidden = false;
      }
    }
  });

  // Theme toggle
  function currentTheme() {
    const explicit = rootEl.getAttribute("data-theme");
    if (explicit === "dark" || explicit === "light") return explicit;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  function syncThemeLabel() {
    if (!themeBtn) return;
    const dark = currentTheme() === "dark";
    themeBtn.setAttribute("aria-label", dark ? "切换到浅色模式" : "切换到深色模式");
    const span = themeBtn.querySelector("span");
    if (span) span.textContent = dark ? "浅色" : "深色";
  }
  function toggleTheme() {
    const next = currentTheme() === "dark" ? "light" : "dark";
    rootEl.setAttribute("data-theme", next);
    syncThemeLabel();
  }
  syncThemeLabel();

  // Lightbox
  function closeLightbox() {
    if (!lightbox) return;
    lightbox.hidden = true;
    if (lightboxImg) lightboxImg.removeAttribute("src");
  }

  // Sidebar width resize
  if (navResize && navPane) {
    navResize.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startW = navPane.getBoundingClientRect().width;
      navResize.classList.add("is-dragging");
      const onMove = (move) => {
        const w = Math.max(180, Math.min(480, Math.round(startW + move.clientX - startX)));
        shell.style.setProperty("--offline-nav-w", w + "px");
      };
      const onUp = () => {
        navResize.classList.remove("is-dragging");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
    navResize.addEventListener("dblclick", () => {
      shell.style.setProperty("--offline-nav-w", "256px");
    });
  }

  // Full-text search
  const indexEl = doc.getElementById("heinote-offline-index");
  let indexData = [];
  if (indexEl && indexEl.textContent) {
    try { indexData = JSON.parse(indexEl.textContent); } catch { indexData = []; }
  }
  let searchHits = [];
  let searchCursor = 0;

  function appendHighlighted(parent, text, query) {
    if (!query) {
      parent.textContent = text;
      return;
    }
    const lower = text.toLowerCase();
    const q = query.toLowerCase();
    let pos = 0;
    let found = lower.indexOf(q, pos);
    while (found !== -1) {
      if (found > pos) parent.appendChild(doc.createTextNode(text.slice(pos, found)));
      const mark = doc.createElement("mark");
      mark.textContent = text.slice(found, found + query.length);
      parent.appendChild(mark);
      pos = found + query.length;
      found = lower.indexOf(q, pos);
    }
    if (pos < text.length) parent.appendChild(doc.createTextNode(text.slice(pos)));
  }

  function makeExcerpt(text, query) {
    if (!text) return "";
    const lower = text.toLowerCase();
    const q = query.toLowerCase();
    const at = q ? lower.indexOf(q) : -1;
    if (at === -1) return text.length > 90 ? text.slice(0, 90) + "…" : text;
    const start = Math.max(0, at - 32);
    const end = Math.min(text.length, at + query.length + 56);
    return (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
  }

  function renderSearchHits(query) {
    if (!searchList) return;
    const trimmed = query.trim();
    const q = trimmed.toLowerCase();
    const scored = [];
    for (let i = 0; i < indexData.length; i += 1) {
      const item = indexData[i];
      if (!q) {
        scored.push({ rank: 0, order: i, item, excerpt: "" });
        if (scored.length >= 16) break;
        continue;
      }
      const titleLower = (item.title || "").toLowerCase();
      const textLower = (item.text || "").toLowerCase();
      const crumbLower = (item.crumb || "").toLowerCase();
      let rank = -1;
      if (titleLower.startsWith(q)) rank = 0;
      else if (titleLower.includes(q)) rank = 1;
      else if (textLower.includes(q)) rank = 2;
      else if (crumbLower.includes(q)) rank = 3;
      if (rank === -1) continue;
      scored.push({
        rank,
        order: i,
        item,
        excerpt: rank === 2 ? makeExcerpt(item.text, trimmed) : (item.text ? makeExcerpt(item.text, trimmed) : ""),
      });
    }
    scored.sort((a, b) => a.rank - b.rank || a.order - b.order);
    searchHits = scored.slice(0, 20);
    searchCursor = 0;
    searchList.textContent = "";
    if (!searchHits.length) {
      const empty = doc.createElement("div");
      empty.className = "offline-search__empty";
      empty.textContent = trimmed ? "没有找到包含「" + trimmed + "」的页面" : "暂无可搜索页面";
      searchList.appendChild(empty);
      return;
    }
    searchHits.forEach((entry, idx) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "offline-search__hit" + (idx === 0 ? " is-active" : "");
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", idx === 0 ? "true" : "false");
      const head = doc.createElement("div");
      head.className = "offline-search__hit-head";
      const titleEl = doc.createElement("span");
      titleEl.className = "offline-search__hit-title";
      appendHighlighted(titleEl, entry.item.title || "无标题", trimmed);
      head.appendChild(titleEl);
      if (entry.item.crumb) {
        const crumbEl = doc.createElement("span");
        crumbEl.className = "offline-search__hit-crumb";
        crumbEl.textContent = entry.item.crumb;
        head.appendChild(crumbEl);
      }
      btn.appendChild(head);
      if (entry.excerpt) {
        const exc = doc.createElement("div");
        exc.className = "offline-search__hit-excerpt";
        appendHighlighted(exc, entry.excerpt, trimmed);
        btn.appendChild(exc);
      }
      btn.addEventListener("pointermove", () => setSearchCursor(idx));
      btn.addEventListener("click", () => selectSearchHit(entry.item.id));
      searchList.appendChild(btn);
    });
  }

  function setSearchCursor(next) {
    if (!searchList || !searchHits.length) return;
    searchCursor = (next + searchHits.length) % searchHits.length;
    const buttons = searchList.querySelectorAll(".offline-search__hit");
    buttons.forEach((btn, idx) => {
      const on = idx === searchCursor;
      btn.classList.toggle("is-active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
      if (on) btn.scrollIntoView({ block: "nearest" });
    });
  }

  function selectSearchHit(id) {
    closeSearch();
    const href = "#page=" + encodeURIComponent(id);
    if (window.location.hash !== href) window.location.hash = href;
    else activatePage(id, true);
  }

  function openSearch() {
    if (!searchBackdrop || !searchInput) return;
    searchBackdrop.hidden = false;
    searchInput.value = "";
    renderSearchHits("");
    searchInput.focus();
  }

  function closeSearch() {
    if (!searchBackdrop) return;
    searchBackdrop.hidden = true;
  }

  if (searchInput) {
    searchInput.addEventListener("input", () => renderSearchHits(searchInput.value));
    searchInput.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSearchCursor(searchCursor + 1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setSearchCursor(searchCursor - 1);
      } else if (event.key === "Enter" && searchHits[searchCursor]) {
        event.preventDefault();
        selectSearchHit(searchHits[searchCursor].item.id);
      }
    });
  }

  // Global keyboard shortcuts
  window.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k" && searchBackdrop) {
      event.preventDefault();
      if (searchBackdrop.hidden) openSearch();
      else closeSearch();
      return;
    }
    if (event.key === "Escape") {
      if (lightbox && !lightbox.hidden) { closeLightbox(); return; }
      if (searchBackdrop && !searchBackdrop.hidden) { closeSearch(); return; }
      if (drawer && !drawer.hidden) { closeDrawer(); return; }
      if (shell.classList.contains("offline-shell--fullscreen")) {
        shell.classList.remove("offline-shell--fullscreen");
      }
    }
  });

  // Update shortcut hint for non-Apple platforms
  const kbd = shell.querySelector("[data-offline-search-kbd]");
  if (kbd && typeof navigator !== "undefined" && !/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)) {
    kbd.textContent = "Ctrl K";
  }
})();`;
