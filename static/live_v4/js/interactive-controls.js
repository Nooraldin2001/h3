/**
 * H2 Live V4 — operator interactive controls on broadcast
 * (plate-adjacent nav, MIN/SOLD, LIST mini-plates +/−, compact editor).
 * Only boots when H2V4_DJANGO.canOperate is true.
 */
(function (global) {
  const cfg = global.H2V4_DJANGO;
  if (!cfg || cfg.mode !== "display" || !cfg.canOperate) return;

  const NAV_COOLDOWN_MS = 450;
  const ACTION_COOLDOWN_MS = 650;
  const NAV_GAP_PX = 10;
  const NAV_WIDTH_PX = 44;
  let navLockUntil = 0;
  let actionLockUntil = 0;
  let dialogOpen = false;
  let queuePage = 1;
  let lastQueueSig = "";
  let saveInFlight = false;
  let deleteInFlight = false;
  /** Stable per open dialog — retries reuse the same id to avoid duplicate creates. */
  let editorRequestId = "";

  function csrfToken() {
    const m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    if (m) return decodeURIComponent(m[1]);
    const inp = document.querySelector("input[name=csrfmiddlewaretoken]");
    if (inp && inp.value) return inp.value;
    const meta = document.querySelector('meta[name="csrf-token"]');
    if (meta && meta.content) return meta.content;
    return "";
  }

  function withOp(payload) {
    const body = Object.assign({}, payload || {});
    if (cfg.operatorToken) body.operator_token = cfg.operatorToken;
    return body;
  }

  function parseErr(e) {
    let msg = String((e && e.message) || e || "");
    try {
      const j = JSON.parse(msg);
      if (j && j.error) msg = String(j.error);
    } catch (err) {
      /* plain */
    }
    return msg.slice(0, 280);
  }

  async function patch(payload) {
    if (global.H2V4DjangoBridge?.sendPatch) {
      return global.H2V4DjangoBridge.sendPatch(withOp(payload));
    }
    const res = await fetch(cfg.stateUrl, {
      method: "PATCH",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-CSRFToken": csrfToken(),
        "X-H2-Operator-Token": cfg.operatorToken || "",
      },
      body: JSON.stringify(withOp(payload)),
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  }

  async function queueAction(payload, method) {
    if (global.H2V4DjangoBridge?.sendQueue) {
      return global.H2V4DjangoBridge.sendQueue(method || "POST", withOp(payload));
    }
    const res = await fetch(cfg.queueUrl || "/live/api/queue/", {
      method: method || "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-CSRFToken": csrfToken(),
        "X-H2-Operator-Token": cfg.operatorToken || "",
      },
      body: JSON.stringify(withOp(payload)),
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  }

  async function queueFetch(page) {
    const url = `${cfg.queueUrl || "/live/api/queue/"}?page=${page}&page_size=15&token=${encodeURIComponent(cfg.token || "")}&op=${encodeURIComponent(cfg.operatorToken || "")}`;
    const res = await fetch(url, {
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "X-H2-Operator-Token": cfg.operatorToken || "",
      },
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`queue ${res.status}`);
    return res.json();
  }

  function isInteractiveTarget(t) {
    if (!t || !t.closest) return false;
    return !!t.closest(
      "button, a, input, select, textarea, [role='dialog'], .v4-dialog, .v4-queue-panel, .v4-broadcast-actions, .v4-plate-nav, .v4-q-del, .v4-queue-add"
    );
  }

  function canNav() {
    return !dialogOpen && Date.now() >= navLockUntil;
  }

  function lockNav() {
    navLockUntil = Date.now() + NAV_COOLDOWN_MS;
  }

  function lockAction() {
    actionLockUntil = Date.now() + ACTION_COOLDOWN_MS;
  }

  function canAction() {
    return Date.now() >= actionLockUntil;
  }

  async function navigate(direction, zoneEl) {
    if (!canNav()) return;
    lockNav();
    if (zoneEl) {
      zoneEl.classList.add("is-active");
      window.setTimeout(() => zoneEl.classList.remove("is-active"), 280);
    }
    try {
      await patch({ queue_navigate: direction });
    } catch (e) {
      console.warn("[H2V4 interactive] nav", e);
    }
  }

  /**
   * Pin nav + toolbar to the plate's on-screen box via position:fixed.
   * Use getBoundingClientRect() directly — do NOT subtract visualViewport
   * offsets (that drifts the toolbar during native pinch-zoom/pan).
   * Re-run on visualViewport scroll/resize so controls stay under the plate.
   */
  function placeChromeAroundPlate(actions, leftNav, rightNav) {
    const plate = document.getElementById("plate");
    if (!plate) return;
    const rect = plate.getBoundingClientRect();
    if (!rect || rect.width < 8 || rect.height < 8) return;

    const plateMidY = rect.top + rect.height / 2;
    const plateCenterX = rect.left + rect.width / 2;
    const navW = Math.max(NAV_WIDTH_PX, Math.round(rect.height * 0.081));
    const gapBelow = 8;

    if (actions) {
      actions.style.position = "fixed";
      actions.style.left = `${Math.round(plateCenterX)}px`;
      actions.style.top = `${Math.round(rect.bottom + gapBelow)}px`;
      actions.style.right = "auto";
      actions.style.bottom = "auto";
      actions.style.transform = "translateX(-50%)";
    }

    const navH = Math.max(48, Math.min(rect.height, Math.round(rect.height * 0.55)));
    const navTop = Math.round(plateMidY - navH / 2);

    if (leftNav) {
      leftNav.style.position = "fixed";
      leftNav.style.width = `${navW}px`;
      leftNav.style.height = `${navH}px`;
      leftNav.style.top = `${navTop}px`;
      leftNav.style.left = `${Math.round(rect.left - NAV_GAP_PX - navW)}px`;
      leftNav.style.right = "auto";
      leftNav.style.bottom = "auto";
    }
    if (rightNav) {
      rightNav.style.position = "fixed";
      rightNav.style.width = `${navW}px`;
      rightNav.style.height = `${navH}px`;
      rightNav.style.top = `${navTop}px`;
      rightNav.style.left = `${Math.round(rect.right + NAV_GAP_PX)}px`;
      rightNav.style.right = "auto";
      rightNav.style.bottom = "auto";
    }
  }

  /** Layout viewport size (stable during pinch-zoom; visualViewport shrinks). */
  function layoutViewportBox() {
    return {
      w: document.documentElement.clientWidth || global.innerWidth || 1024,
      h: document.documentElement.clientHeight || global.innerHeight || 768,
    };
  }

  /**
   * Keep Add/Edit form fixed on-screen size while pinch-zooming.
   * Counter-scale by 1/visualViewport.scale; only shrink for soft keyboard.
   */
  function syncEditorKeyboardLayout() {
    const dlg = document.getElementById("v4-plate-edit");
    const card = dlg?.querySelector?.(".v4-dialog-card");
    if (!dlg || dlg.hidden || !card) return;
    const vv = global.visualViewport;
    const scale = Math.max(0.01, vv?.scale || 1);
    const { w: layoutW, h: layoutH } = layoutViewportBox();
    const designW = Math.min(377, Math.max(260, layoutW - 28));
    const designMaxH = Math.min(397, Math.max(220, layoutH - 28));

    if (vv) {
      dlg.style.position = "fixed";
      dlg.style.top = `${Math.round(vv.offsetTop)}px`;
      dlg.style.left = `${Math.round(vv.offsetLeft)}px`;
      dlg.style.width = `${Math.round(vv.width)}px`;
      dlg.style.height = `${Math.round(vv.height)}px`;
      dlg.style.bottom = "auto";
      dlg.style.right = "auto";
    } else {
      dlg.style.top = "";
      dlg.style.left = "";
      dlg.style.width = "";
      dlg.style.height = "";
    }

    // Soft keyboard: visual height drops without a large pinch scale.
    const keyboardOpen = scale < 1.08 && vv && vv.height < layoutH * 0.78;
    const availH = keyboardOpen ? Math.max(200, Math.round(vv.height - 16)) : designMaxH;

    card.style.width = `${designW}px`;
    card.style.maxWidth = `${designW}px`;
    card.style.maxHeight = `${Math.min(designMaxH, availH)}px`;
    card.style.transform = `scale(${1 / scale})`;
    card.style.transformOrigin = "center center";

    const focused = dlg.querySelector("input:focus, select:focus, textarea:focus");
    if (focused && typeof focused.scrollIntoView === "function") {
      focused.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  function viewportBox() {
    // Prefer layout size for LIST/form footprint; expose pinch scale separately.
    const layout = layoutViewportBox();
    const vv = global.visualViewport;
    return {
      w: layout.w,
      h: layout.h,
      scale: Math.max(0.01, vv?.scale || 1),
    };
  }

  function listGridShape(vw, vh) {
    // Portrait: 3×5; landscape / square: 5×3 — always 15 cells.
    if (vh > vw * 1.05) return { cols: 3, rows: 5 };
    return { cols: 5, rows: 3 };
  }

  let listLayoutRaf = 0;
  let lastListMiniW = 0;

  /**
   * Fixed LIST footprint on the physical screen.
   * Sized from the layout viewport (not shrinking visualViewport), then
   * counter-scaled by 1/pinch-zoom so width/height stay the same while zooming.
   */
  function layoutQueuePanel() {
    const panel = document.getElementById("v4-queue-panel");
    if (!panel || panel.hidden) return null;

    const vv = global.visualViewport;
    const { w: vw, h: vh, scale } = viewportBox();
    const { cols, rows } = listGridShape(vw, vh);
    const margin = Math.max(12, Math.round(Math.min(vw, vh) * 0.02));
    const maxW = Math.max(280, Math.floor(vw - margin * 2));
    const maxH = Math.max(240, Math.floor(vh - margin * 2));

    // Stable design width — same size on tablet regardless of pinch zoom.
    const widthBias = vh > vw ? 0.88 : 0.6;
    let panelW = Math.min(maxW, Math.max(300, Math.round(vw * widthBias)));
    if (vw >= 1200) panelW = Math.min(panelW, 762);

    const cx = vv ? vv.offsetLeft + vv.width / 2 : vw / 2;
    const cy = vv ? vv.offsetTop + vv.height / 2 : vh / 2;

    panel.style.position = "fixed";
    panel.style.left = `${Math.round(cx)}px`;
    panel.style.top = `${Math.round(cy)}px`;
    panel.style.right = "auto";
    panel.style.bottom = "auto";
    panel.style.transform = `translate(-50%, -50%) scale(${1 / scale})`;
    panel.style.transformOrigin = "center center";
    panel.style.zIndex = "220";
    panel.style.width = `${panelW}px`;
    panel.style.maxWidth = `${maxW}px`;
    panel.style.minWidth = "0";
    panel.style.maxHeight = `${maxH}px`;
    panel.style.minHeight = "0";
    panel.style.height = "auto";
    panel.dataset.listCols = String(cols);
    panel.dataset.listRows = String(rows);

    const body = panel.querySelector(".v4-queue-body");
    const grid = document.getElementById("v4-queue-grid");

    const bodyStyle = body ? getComputedStyle(body) : null;
    const bodyPadX =
      (parseFloat(bodyStyle?.paddingLeft) || 0) + (parseFloat(bodyStyle?.paddingRight) || 0) || 20;

    const gap = Math.max(4, Math.min(10, Math.round(panelW * 0.012)));
    const cellW = Math.floor((panelW - bodyPadX - gap * (cols - 1)) / cols);
    const miniW = Math.max(56, Math.min(136, cellW - 6));
    lastListMiniW = miniW;

    panel.style.setProperty("--v4-list-gap", `${gap}px`);
    panel.style.setProperty("--v4-mini-w", `${miniW}px`);
    panel.dataset.listFit = "fit";

    if (grid) {
      grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
      grid.style.gap = `${gap}px`;
      grid.style.alignContent = "start";
      grid.style.alignItems = "start";
    }
    if (body) {
      body.style.flex = "0 0 auto";
      body.style.minHeight = "0";
      body.style.height = "auto";
      body.style.overflowX = "hidden";
      body.style.overflowY = "hidden";
    }

    document.querySelectorAll("#v4-queue-grid .v4-mini-plate").forEach((el) => {
      el.style.width = `${miniW}px`;
      el.style.maxWidth = "100%";
    });

    void panel.offsetHeight;
    // scrollHeight is in layout px (before visual counter-scale) — correct for fit.
    let contentH = Math.ceil(panel.scrollHeight || 0);
    let cramped = contentH > maxH + 1;
    let panelH = contentH;

    if (cramped) {
      panel.style.height = `${maxH}px`;
      panel.dataset.listFit = "scroll";
      if (body) {
        body.style.flex = "1 1 auto";
        body.style.minHeight = "0";
        body.style.overflowY = "auto";
      }
      panelH = maxH;
    } else {
      panel.style.height = `${contentH}px`;
      panel.dataset.listFit = "fit";
      if (body) {
        body.style.flex = "0 0 auto";
        body.style.overflowY = "hidden";
      }
      panelH = contentH;
    }

    return { cols, rows, panelW, panelH, miniW, cramped, vw, vh, contentH, scale };
  }

  function scheduleListLayout() {
    if (listLayoutRaf) return;
    listLayoutRaf = global.requestAnimationFrame(() => {
      listLayoutRaf = 0;
      layoutQueuePanel();
    });
  }

  function miniPlateWidthPx() {
    if (lastListMiniW > 0) return lastListMiniW;
    const panel = document.getElementById("v4-queue-panel");
    const { w: vw, h: vh } = viewportBox();
    const { cols } = listGridShape(vw, vh);
    const w = panel?.clientWidth || Math.min(762, Math.round(vw * 0.6));
    const gap = 8;
    const pad = 20;
    return Math.max(56, Math.min(136, Math.floor((w - pad - gap * (cols - 1)) / cols)));
  }

  function bindNavReveal(btn) {
    if (!btn) return;
    let hideTimer = null;
    const show = () => {
      if (hideTimer) {
        window.clearTimeout(hideTimer);
        hideTimer = null;
      }
      btn.classList.add("is-hot");
    };
    const scheduleHide = () => {
      if (hideTimer) window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => {
        btn.classList.remove("is-hot");
        hideTimer = null;
      }, 160);
    };
    btn.addEventListener("pointerenter", show);
    btn.addEventListener("pointerleave", scheduleHide);
    btn.addEventListener("focus", show);
    btn.addEventListener("blur", scheduleHide);
    btn.addEventListener(
      "pointerdown",
      (ev) => {
        if (ev.pointerType === "touch" || ev.pointerType === "pen") {
          show();
          window.setTimeout(scheduleHide, 420);
        }
      },
      { passive: true }
    );
  }

  /**
   * Chrome MUST be a direct child of <body>, never under #stage-scaler.
   * A CSS transform on an ancestor makes position:fixed + vw sizes resolve
   * against the scaled stage — tablet LIST/Add then ignore the intended sizes.
   */
  function ensureChromeOnBody(chrome) {
    if (!chrome || !document.body) return;
    if (chrome.parentElement === document.body) return;
    document.body.appendChild(chrome);
  }

  function mountChrome() {
    // Outside #stage-scaler so LIST/Add/toolbar use real viewport CSS pixels
    // (stage fit-scale must not shrink or inflate touch UI on tablets).
    const host = document.body;
    if (!host) return;

    const existing = document.querySelector(".v4-op-chrome");
    if (existing) {
      ensureChromeOnBody(existing);
      return;
    }

    const chrome = document.createElement("div");
    chrome.className = "v4-op-chrome";
    chrome.setAttribute("data-h2-operator", "1");

    const left = document.createElement("button");
    left.type = "button";
    left.className = "v4-plate-nav v4-plate-nav-prev";
    left.setAttribute("aria-label", "Previous plate");
    left.innerHTML = '<span class="v4-plate-nav-hint" aria-hidden="true">‹</span>';

    const right = document.createElement("button");
    right.type = "button";
    right.className = "v4-plate-nav v4-plate-nav-next";
    right.setAttribute("aria-label", "Next plate");
    right.innerHTML = '<span class="v4-plate-nav-hint" aria-hidden="true">›</span>';

    left.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      navigate("prev", left);
    });
    right.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      navigate("next", right);
    });
    bindNavReveal(left);
    bindNavReveal(right);

    const actions = document.createElement("div");
    actions.className = "v4-broadcast-actions";
    actions.innerHTML = `
      <button type="button" class="v4-act v4-act-min" id="v4-btn-min" aria-label="Start one minute timer">MIN</button>
      <button type="button" class="v4-act v4-act-sold" id="v4-btn-sold" aria-label="Toggle sold">SOLD</button>
      <button type="button" class="v4-act v4-act-queue" id="v4-btn-queue" aria-label="Auction plate list" aria-expanded="false">LIST</button>
    `;

    const queuePanel = document.createElement("div");
    queuePanel.className = "v4-queue-panel";
    queuePanel.id = "v4-queue-panel";
    queuePanel.hidden = true;
    queuePanel.setAttribute("role", "dialog");
    queuePanel.setAttribute("aria-label", "Auction plate queue");
    queuePanel.innerHTML = `
      <div class="v4-queue-head">
        <button type="button" class="v4-queue-add" id="v4-queue-add" aria-label="Add plate">+</button>
        <strong>LIST</strong>
        <button type="button" class="v4-queue-close" id="v4-queue-close" aria-label="Close">×</button>
      </div>
      <div class="v4-queue-body">
        <div class="v4-queue-grid" id="v4-queue-grid"></div>
      </div>
      <div class="v4-queue-pager">
        <button type="button" id="v4-queue-prev" aria-label="Previous page">‹</button>
        <span id="v4-queue-page-label">1 / 1</span>
        <button type="button" id="v4-queue-next" aria-label="Next page">›</button>
      </div>
    `;

    const dialog = document.createElement("div");
    dialog.className = "v4-dialog";
    dialog.id = "v4-plate-edit";
    dialog.hidden = true;
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.dataset.mode = "add";
    dialog.innerHTML = `
      <div class="v4-dialog-card">
        <div class="v4-dialog-head">
          <h3 id="v4-edit-title">إضافة لوحة جديدة</h3>
          <button type="button" class="v4-dialog-x" id="v4-edit-x" aria-label="Close">×</button>
        </div>
        <div class="v4-dialog-body">
          <label>الإمارة
            <select id="v4-edit-type">
              <option value="dubai">دبي</option>
              <option value="dubai_yellow">دبي كلاسيك</option>
              <option value="abudhabi">أبوظبي</option>
              <option value="sharjah">الشارقة</option>
              <option value="ajman">عجمان</option>
              <option value="rasalkhimma">رأس الخيمة</option>
              <option value="ummalquain">أم القيوين</option>
              <option value="fujairah">الفجيرة</option>
              <option value="du">du</option>
              <option value="etisalat">Etisalat</option>
            </select>
          </label>
          <label>الكود
            <input id="v4-edit-code" type="text" maxlength="10" dir="ltr" autocomplete="off" />
          </label>
          <label>الرقم
            <input id="v4-edit-number" type="text" maxlength="10" dir="ltr" inputmode="numeric" autocomplete="off" />
          </label>
          <label class="v4-edit-phone-wrap" id="v4-edit-phone-label" hidden>الهاتف
            <input id="v4-edit-phone" type="text" maxlength="30" dir="ltr" inputmode="tel" autocomplete="off" />
          </label>
          <p class="v4-dialog-error" id="v4-edit-error" hidden></p>
        </div>
        <div class="v4-dialog-actions">
          <button type="button" id="v4-edit-cancel">إلغاء</button>
          <button type="button" class="primary v4-edit-add" id="v4-edit-add">إضافة وعرض</button>
        </div>
      </div>
    `;

    chrome.appendChild(left);
    chrome.appendChild(right);
    chrome.appendChild(actions);
    chrome.appendChild(queuePanel);
    chrome.appendChild(dialog);
    host.appendChild(chrome);
    ensureChromeOnBody(chrome);

    const reposition = () => {
      ensureChromeOnBody(chrome);
      placeChromeAroundPlate(actions, left, right);
      syncEditorKeyboardLayout();
      if (!document.getElementById("v4-queue-panel")?.hidden) scheduleListLayout();
    };
    reposition();
    window.addEventListener("resize", reposition);
    window.addEventListener("orientationchange", () => window.setTimeout(reposition, 80));
    if (global.visualViewport) {
      global.visualViewport.addEventListener("resize", reposition);
      global.visualViewport.addEventListener("scroll", reposition);
    }
    window.setTimeout(reposition, 120);
    window.setTimeout(reposition, 400);
    global.addEventListener("h2v4:django-state", () => {
      window.requestAnimationFrame(reposition);
    });

    document.getElementById("v4-btn-min")?.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (!canAction()) return;
      lockAction();
      try {
        await patch({ min_timer: true, timer_seconds: 60 });
      } catch (e) {
        console.warn("[H2V4 interactive] min", e);
      }
    });

    document.getElementById("v4-btn-sold")?.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (!canAction()) return;
      lockAction();
      const st = global.H2V4State?.getState?.() || {};
      const sold = plateIsSold(st);
      try {
        const next = sold
          ? await patch({ cancel_sold: true, clear_sold: true })
          : await patch({ trigger_sold: true, sold_style: "fireworks" });
        syncSoldButton(next || global.H2V4State?.getState?.());
        if (!document.getElementById("v4-queue-panel")?.hidden) renderQueuePage();
      } catch (e) {
        console.warn("[H2V4 interactive] sold", e);
        try {
          window.alert(parseErr(e));
        } catch (err) {
          /* ignore */
        }
        syncSoldButton(global.H2V4State?.getState?.() || cfg.initialState);
      }
    });

    document.getElementById("v4-btn-queue")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleQueue(true);
    });
    document.getElementById("v4-queue-close")?.addEventListener("click", () => toggleQueue(false));
    document.getElementById("v4-queue-add")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openAddPlateEditor();
    });
    document.getElementById("v4-queue-prev")?.addEventListener("click", () => {
      if (queuePage > 1) {
        queuePage -= 1;
        renderQueuePage();
      }
    });
    document.getElementById("v4-queue-next")?.addEventListener("click", () => {
      queuePage += 1;
      renderQueuePage();
    });

    const plate = document.getElementById("plate");
    plate?.addEventListener("click", (ev) => {
      if (isInteractiveTarget(ev.target) && ev.target !== plate && !ev.target.closest("#plate-shell")) {
        return;
      }
      if (dialogOpen) return;
      openAddPlateEditor();
    });
    plate?.classList.add("v4-plate-editable");

    document.getElementById("v4-edit-cancel")?.addEventListener("click", closeEditor);
    document.getElementById("v4-edit-x")?.addEventListener("click", closeEditor);
    document.getElementById("v4-edit-add")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      addAndDisplayPlate();
    });
    document.getElementById("v4-edit-type")?.addEventListener("change", syncPhoneFieldVisibility);
    dialog.addEventListener("focusin", () => {
      window.setTimeout(syncEditorKeyboardLayout, 60);
      window.setTimeout(syncEditorKeyboardLayout, 280);
    });
    dialog.addEventListener("click", (ev) => {
      if (ev.target === dialog) closeEditor();
    });

    global.addEventListener("h2v4:django-state", (ev) => {
      syncSoldButton(ev.detail);
      const q = ev.detail && ev.detail.queue;
      if (!q) return;
      const sig = `${q.total}:${q.active_queue_entry_id}:${q.sold_count}:${(q.entries || [])
        .map((e) => e.id + (e.is_sold ? "s" : ""))
        .join(",")}`;
      if (sig !== lastQueueSig) {
        lastQueueSig = sig;
        if (!document.getElementById("v4-queue-panel")?.hidden) renderQueuePage();
      }
    });
  }

  function plateIsSold(server) {
    if (!server) return false;
    if (server.active_queue_entry_id != null && server.active_queue_entry_id !== "") {
      return !!server.active_queue_entry_sold;
    }
    return !!(server.new_style && server.new_style.sold_imprint_active);
  }

  function syncSoldButton(server) {
    const btn = document.getElementById("v4-btn-sold");
    if (!btn || !server) return;
    const sold = plateIsSold(server);
    btn.textContent = sold ? "UNSOLD" : "SOLD";
    btn.classList.toggle("is-sold", sold);
  }

  /** Hide plate toolbar + nav while LIST / Add dialogs are open (no overlap). */
  function syncOverlayChrome() {
    const listOpen = !document.getElementById("v4-queue-panel")?.hidden;
    const addOpen = !document.getElementById("v4-plate-edit")?.hidden;
    const busy = !!(listOpen || addOpen);
    dialogOpen = busy;
    const actions = document.querySelector(".v4-broadcast-actions");
    if (actions) {
      actions.hidden = busy;
      actions.setAttribute("aria-hidden", busy ? "true" : "false");
    }
    document.querySelectorAll(".v4-plate-nav").forEach((nav) => {
      nav.hidden = busy;
      nav.setAttribute("aria-hidden", busy ? "true" : "false");
    });
    if (!busy) {
      // Re-pin under the plate after dialogs close (fixed coords may be stale).
      const chrome = document.querySelector(".v4-op-chrome");
      const act = document.querySelector(".v4-broadcast-actions");
      const left = document.querySelector(".v4-plate-nav-prev");
      const right = document.querySelector(".v4-plate-nav-next");
      if (act && left && right) placeChromeAroundPlate(act, left, right);
      else if (chrome) {
        /* chrome may not be ready during first paint */
      }
    }
  }

  function toggleQueue(show) {
    const panel = document.getElementById("v4-queue-panel");
    const btn = document.getElementById("v4-btn-queue");
    if (!panel) return;
    if (show == null) show = panel.hidden;
    panel.hidden = !show;
    btn?.setAttribute("aria-expanded", show ? "true" : "false");
    if (show) {
      renderQueuePage().then(() => {
        layoutQueuePanel();
        // Second pass after fonts/minis settle.
        global.requestAnimationFrame(() => layoutQueuePanel());
      });
    } else {
      panel.style.height = "";
      panel.style.width = "";
      panel.style.maxHeight = "";
      panel.style.maxWidth = "";
      panel.style.left = "";
      panel.style.top = "";
      panel.style.right = "";
      panel.style.bottom = "";
      panel.style.transform = "";
      panel.style.zIndex = "";
      panel.style.position = "";
      panel.removeAttribute("data-list-fit");
      panel.removeAttribute("data-list-cols");
      panel.removeAttribute("data-list-rows");
      lastListMiniW = 0;
    }
    syncOverlayChrome();
  }

  function buildQueueCell(entry) {
    const cell = document.createElement("div");
    cell.className =
      "v4-queue-cell" + (entry.is_active ? " is-active" : "") + (entry.is_sold ? " is-sold" : "");
    cell.dataset.entryId = String(entry.id);

    const top = document.createElement("div");
    top.className = "v4-queue-card-top";

    const badges = document.createElement("div");
    badges.className = "v4-queue-badges";
    badges.setAttribute("aria-hidden", "true");

    // Sale status first, then ACTIVE (not a sale state) — never stacked over the plate.
    const status = document.createElement("span");
    status.className = entry.is_sold ? "v4-q-sold" : "v4-q-available";
    status.textContent = entry.is_sold ? "SOLD" : "AVAILABLE";
    badges.appendChild(status);

    if (entry.is_active) {
      const active = document.createElement("span");
      active.className = "v4-q-active";
      active.textContent = "ACTIVE";
      badges.appendChild(active);
    }
    top.appendChild(badges);

    const del = document.createElement("button");
    del.type = "button";
    del.className = "v4-q-del";
    del.setAttribute("aria-label", "Delete plate");
    del.textContent = "×";
    del.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      deleteEntry(entry);
    });
    top.appendChild(del);
    cell.appendChild(top);

    const selectBtn = document.createElement("button");
    selectBtn.type = "button";
    selectBtn.className = "v4-queue-select";
    selectBtn.setAttribute(
      "aria-label",
      `Select ${entry.plate_type} ${entry.code || ""} ${entry.number || entry.phone_number || ""}`.trim()
    );

    const ps = global.H2PlateSystem;
    if (ps?.buildMiniPlate) {
      selectBtn.appendChild(
        ps.buildMiniPlate(
          {
            plate_type: entry.plate_type,
            code: entry.code,
            number: entry.number,
            phone_number: entry.phone_number,
          },
          { widthPx: miniPlateWidthPx() }
        )
      );
    } else {
      selectBtn.innerHTML = `
        <span class="v4-q-type">${entry.plate_type}</span>
        <span class="v4-q-code" dir="ltr">${entry.code || "—"}</span>
        <span class="v4-q-num" dir="ltr">${entry.number || entry.phone_number || "—"}</span>
      `;
    }

    selectBtn.addEventListener("click", async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (!canAction()) return;
      lockAction();
      try {
        // Selection only — must never change is_sold
        await patch({ queue_select_id: entry.id });
        toggleQueue(false);
      } catch (err) {
        console.warn(err);
        try {
          window.alert(parseErr(err));
        } catch (e2) {
          /* ignore */
        }
      }
    });
    cell.appendChild(selectBtn);
    return cell;
  }

  async function deleteEntry(entry) {
    if (deleteInFlight || !canAction()) return;
    const soldWarn = entry.is_sold
      ? "\n\nتحذير: هذه اللوحة معلّمة SOLD. الحذف يزيلها من طابور المزاد الحالي وقد يؤثر على توفر سجل البيع في الواجهة."
      : "";
    const ok = window.confirm(
      `حذف اللوحة ${entry.code || ""} ${entry.number || entry.phone_number || ""} من الطابور؟${soldWarn}`
    );
    if (!ok) return;
    deleteInFlight = true;
    lockAction();
    try {
      await queueAction({ id: entry.id }, "DELETE");
      await renderQueuePage();
    } catch (e) {
      try {
        window.alert(parseErr(e) || "فشل الحذف");
      } catch (err) {
        /* ignore */
      }
    } finally {
      deleteInFlight = false;
    }
  }

  async function renderQueuePage() {
    const grid = document.getElementById("v4-queue-grid");
    const label = document.getElementById("v4-queue-page-label");
    if (!grid) return;
    try {
      const data = await queueFetch(queuePage);
      queuePage = data.page || 1;
      const pages = data.pages || 1;
      if (queuePage > pages) queuePage = pages;
      if (label) label.textContent = `${queuePage} / ${pages}`;
      document.getElementById("v4-queue-prev").disabled = queuePage <= 1;
      document.getElementById("v4-queue-next").disabled = queuePage >= pages;
      // Layout first so miniPlateWidthPx uses the fitted size for this viewport.
      layoutQueuePanel();
      grid.innerHTML = "";
      (data.entries || []).forEach((e) => {
        grid.appendChild(buildQueueCell(e));
      });
      layoutQueuePanel();
    } catch (e) {
      grid.innerHTML = `<p class="v4-queue-err">تعذر تحميل القائمة</p>`;
    }
  }

  function newClientRequestId() {
    try {
      if (global.crypto?.randomUUID) return global.crypto.randomUUID();
    } catch (e) {
      /* fall through */
    }
    return `add-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function syncPhoneFieldVisibility() {
    const type = document.getElementById("v4-edit-type")?.value;
    const wrap = document.getElementById("v4-edit-phone-label");
    if (!wrap) return;
    const show = type === "du" || type === "etisalat";
    wrap.hidden = !show;
  }

  function openAddPlateEditor() {
    const dlg = document.getElementById("v4-plate-edit");
    if (!dlg) return;
    dlg.dataset.mode = "add";
    editorRequestId = newClientRequestId();
    const title = document.getElementById("v4-edit-title");
    if (title) title.textContent = "إضافة لوحة جديدة";
    document.getElementById("v4-edit-type").value = "dubai";
    document.getElementById("v4-edit-code").value = "";
    document.getElementById("v4-edit-number").value = "";
    document.getElementById("v4-edit-phone").value = "";
    syncPhoneFieldVisibility();
    const err = document.getElementById("v4-edit-error");
    if (err) {
      err.hidden = true;
      err.textContent = "";
      err.classList.remove("is-success");
    }
    dlg.hidden = false;
    syncOverlayChrome();
    syncEditorKeyboardLayout();
    window.setTimeout(() => {
      document.getElementById("v4-edit-code")?.focus?.();
      syncEditorKeyboardLayout();
    }, 40);
  }

  function setEditorBusy(busy) {
    const addBtn = document.getElementById("v4-edit-add");
    if (addBtn) addBtn.disabled = !!busy;
  }

  function closeEditor() {
    const dlg = document.getElementById("v4-plate-edit");
    if (dlg) {
      dlg.hidden = true;
      dlg.style.height = "";
      dlg.style.top = "";
      dlg.style.left = "";
      dlg.style.width = "";
      dlg.style.bottom = "";
      dlg.style.right = "";
      const card = dlg.querySelector(".v4-dialog-card");
      if (card) {
        card.style.maxHeight = "";
        card.style.width = "";
        card.style.maxWidth = "";
        card.style.transform = "";
        card.style.transformOrigin = "";
      }
    }
    saveInFlight = false;
    editorRequestId = "";
    setEditorBusy(false);
    syncOverlayChrome();
  }

  function readEditorFields() {
    return {
      plate_type: document.getElementById("v4-edit-type").value,
      code: document.getElementById("v4-edit-code").value.trim(),
      number: document.getElementById("v4-edit-number").value.trim(),
      phone_number: document.getElementById("v4-edit-phone").value.trim(),
    };
  }

  function validateEditorFields(fields, err) {
    if (!fields.number && fields.plate_type !== "du" && fields.plate_type !== "etisalat") {
      if (err) {
        err.hidden = false;
        err.classList.remove("is-success");
        err.textContent = "رقم اللوحة مطلوب";
      }
      return false;
    }
    if (
      (fields.plate_type === "du" || fields.plate_type === "etisalat") &&
      !fields.phone_number &&
      !fields.number
    ) {
      if (err) {
        err.hidden = false;
        err.classList.remove("is-success");
        err.textContent = "رقم الهاتف مطلوب";
      }
      return false;
    }
    return true;
  }

  /**
   * Atomic create + display via queue API add_and_display.
   * Never edits/overwrites the previously active entry.
   */
  async function addAndDisplayPlate() {
    if (saveInFlight) return;
    const err = document.getElementById("v4-edit-error");
    const fields = readEditorFields();
    if (!validateEditorFields(fields, err)) return;

    if (!editorRequestId) editorRequestId = newClientRequestId();
    saveInFlight = true;
    setEditorBusy(true);
    lockAction();
    try {
      const state = await queueAction({
        action: "add_and_display",
        plate_type: fields.plate_type,
        code: fields.code,
        number: fields.number,
        phone_number: fields.phone_number,
        client_request_id: editorRequestId,
      });
      // Bridge already applied authoritative state (clears SOLD imprint when new entry available)
      syncSoldButton(state && state.plate_type != null ? state : global.H2V4State?.getState?.());
      if (!document.getElementById("v4-queue-panel")?.hidden) {
        await renderQueuePage();
      }
      closeEditor();
    } catch (e) {
      if (err) {
        err.hidden = false;
        err.classList.remove("is-success");
        err.textContent = parseErr(e) || "فشلت الإضافة";
      }
      // Keep dialog open; retain values; keep same client_request_id for safe retry
    } finally {
      saveInFlight = false;
      setEditorBusy(false);
    }
  }

  function boot() {
    mountChrome();
    syncSoldButton(cfg.initialState);
    syncOverlayChrome();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => setTimeout(boot, 80));
  } else {
    setTimeout(boot, 80);
  }
})(window);
