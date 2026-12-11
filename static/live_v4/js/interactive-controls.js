/**
 * H2 Live V4 — operator interactive controls on broadcast
 * (plate-adjacent nav, MIN/SOLD, LIST mini-plates, plate editor).
 * Only boots when H2V4_DJANGO.canOperate is true.
 */
(function (global) {
  const cfg = global.H2V4_DJANGO;
  if (!cfg || cfg.mode !== "display" || !cfg.canOperate) return;

  const NAV_COOLDOWN_MS = 450;
  const ACTION_COOLDOWN_MS = 600;
  const NAV_GAP_PX = 10;
  const NAV_WIDTH_PX = 52;
  let navLockUntil = 0;
  let actionLockUntil = 0;
  let dialogOpen = false;
  let queuePage = 1;
  let lastQueueSig = "";

  function csrfToken() {
    const m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : "";
  }

  function withOp(payload) {
    const body = Object.assign({}, payload || {});
    if (cfg.operatorToken) body.operator_token = cfg.operatorToken;
    return body;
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
      "button, a, input, select, textarea, [role='dialog'], .v4-dialog, .v4-queue-panel, .v4-broadcast-actions, .v4-plate-nav"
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
   * Position MIN/SOLD/LIST under the plate and prev/next beside it.
   * All coords are relative to .stage-scale (outside stage transform).
   */
  function placeChromeAroundPlate(host, actions, leftNav, rightNav) {
    if (!host) return;
    const plate = document.getElementById("plate");
    if (!plate) return;
    const pr = plate.getBoundingClientRect();
    const hr = host.getBoundingClientRect();
    if (pr.width < 8 || pr.height < 8) return;

    const plateLeft = pr.left - hr.left;
    const plateTop = pr.top - hr.top;
    const plateMidY = plateTop + pr.height / 2;
    const plateCenterX = plateLeft + pr.width / 2;

    if (actions) {
      actions.style.left = `${Math.round(plateCenterX)}px`;
      actions.style.top = `${Math.round(plateTop + pr.height + 10)}px`;
      actions.style.bottom = "auto";
      actions.style.transform = "translateX(-50%)";
    }

    const navH = Math.max(56, Math.min(pr.height, Math.round(pr.height * 0.72)));
    const navTop = Math.round(plateMidY - navH / 2);

    if (leftNav) {
      leftNav.style.width = `${NAV_WIDTH_PX}px`;
      leftNav.style.height = `${navH}px`;
      leftNav.style.top = `${navTop}px`;
      leftNav.style.left = `${Math.round(plateLeft - NAV_GAP_PX - NAV_WIDTH_PX)}px`;
      leftNav.style.right = "auto";
      leftNav.style.bottom = "auto";
    }
    if (rightNav) {
      rightNav.style.width = `${NAV_WIDTH_PX}px`;
      rightNav.style.height = `${navH}px`;
      rightNav.style.top = `${navTop}px`;
      rightNav.style.left = `${Math.round(plateLeft + pr.width + NAV_GAP_PX)}px`;
      rightNav.style.right = "auto";
      rightNav.style.bottom = "auto";
    }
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
        // Touch / pen: flash visible feedback without relying on hover
        if (ev.pointerType === "touch" || ev.pointerType === "pen") {
          show();
          window.setTimeout(scheduleHide, 420);
        }
      },
      { passive: true }
    );
  }

  function mountChrome() {
    const host = document.querySelector(".stage-scale") || document.body;
    if (!host || host.querySelector(".v4-op-chrome")) return;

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
        <strong>لوحات المزاد</strong>
        <span class="v4-queue-meta" id="v4-queue-meta"></span>
        <button type="button" class="v4-queue-close" id="v4-queue-close" aria-label="Close">×</button>
      </div>
      <div class="v4-queue-grid" id="v4-queue-grid" dir="rtl"></div>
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
    dialog.innerHTML = `
      <div class="v4-dialog-card">
        <h3>تعديل اللوحة</h3>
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
        <label>الرمز
          <input id="v4-edit-code" type="text" maxlength="10" dir="ltr" />
        </label>
        <label>الرقم
          <input id="v4-edit-number" type="text" maxlength="10" dir="ltr" />
        </label>
        <label class="v4-edit-phone-wrap">الهاتف
          <input id="v4-edit-phone" type="text" maxlength="30" dir="ltr" />
        </label>
        <p class="v4-dialog-error" id="v4-edit-error" hidden></p>
        <div class="v4-dialog-actions">
          <button type="button" id="v4-edit-cancel">إلغاء</button>
          <button type="button" class="primary" id="v4-edit-save">حفظ</button>
        </div>
      </div>
    `;

    chrome.appendChild(left);
    chrome.appendChild(right);
    chrome.appendChild(actions);
    chrome.appendChild(queuePanel);
    chrome.appendChild(dialog);
    host.appendChild(chrome);

    const reposition = () => placeChromeAroundPlate(host, actions, left, right);
    reposition();
    window.addEventListener("resize", reposition);
    window.addEventListener("orientationchange", () => window.setTimeout(reposition, 80));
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
      const sold = !!(st.new_style && st.new_style.sold_imprint_active) || !!st.active_queue_entry_sold;
      try {
        const next = sold
          ? await patch({ cancel_sold: true, clear_sold: true })
          : await patch({ trigger_sold: true, sold_style: "fireworks" });
        syncSoldButton(next || global.H2V4State?.getState?.());
      } catch (e) {
        console.warn("[H2V4 interactive] sold", e);
        let msg = String(e.message || e);
        try {
          const parsed = JSON.parse(msg);
          if (parsed && parsed.error) msg = String(parsed.error);
        } catch (err) {
          /* plain text */
        }
        try {
          window.alert(msg.slice(0, 280));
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
      openEditor();
    });
    plate?.classList.add("v4-plate-editable");

    document.getElementById("v4-edit-cancel")?.addEventListener("click", closeEditor);
    document.getElementById("v4-edit-save")?.addEventListener("click", saveEditor);
    dialog.addEventListener("click", (ev) => {
      if (ev.target === dialog) closeEditor();
    });

    global.addEventListener("h2v4:django-state", (ev) => {
      syncSoldButton(ev.detail);
      const q = ev.detail && ev.detail.queue;
      if (!q) return;
      const sig = `${q.total}:${q.active_queue_entry_id}:${q.sold_count}:${(q.entries || []).map((e) => e.id + (e.is_sold ? "s" : "")).join(",")}`;
      if (sig !== lastQueueSig) {
        lastQueueSig = sig;
        if (!document.getElementById("v4-queue-panel")?.hidden) renderQueuePage();
      }
    });
  }

  function syncSoldButton(server) {
    const btn = document.getElementById("v4-btn-sold");
    if (!btn || !server) return;
    const sold =
      !!(server.new_style && server.new_style.sold_imprint_active) ||
      !!server.active_queue_entry_sold;
    btn.textContent = sold ? "UNSOLD" : "SOLD";
    btn.classList.toggle("is-sold", sold);
  }

  function toggleQueue(show) {
    const panel = document.getElementById("v4-queue-panel");
    const btn = document.getElementById("v4-btn-queue");
    if (!panel) return;
    if (show == null) show = panel.hidden;
    panel.hidden = !show;
    btn?.setAttribute("aria-expanded", show ? "true" : "false");
    dialogOpen = show || !document.getElementById("v4-plate-edit")?.hidden;
    if (show) renderQueuePage();
  }

  function buildQueueCell(entry) {
    const cell = document.createElement("button");
    cell.type = "button";
    cell.className =
      "v4-queue-cell" + (entry.is_active ? " is-active" : "") + (entry.is_sold ? " is-sold" : "");
    cell.setAttribute("aria-label", `${entry.plate_type} ${entry.code || ""} ${entry.number || entry.phone_number || ""}`.trim());

    const badges = document.createElement("div");
    badges.className = "v4-queue-badges";
    if (entry.is_active) {
      const active = document.createElement("span");
      active.className = "v4-q-active";
      active.textContent = "ACTIVE";
      badges.appendChild(active);
    }
    if (entry.is_sold) {
      const sold = document.createElement("span");
      sold.className = "v4-q-sold";
      sold.textContent = "SOLD";
      badges.appendChild(sold);
    }
    cell.appendChild(badges);

    const ps = global.H2PlateSystem;
    if (ps?.buildMiniPlate) {
      const mini = ps.buildMiniPlate(
        {
          plate_type: entry.plate_type,
          code: entry.code,
          number: entry.number,
          phone_number: entry.phone_number,
        },
        { widthPx: 152 }
      );
      cell.appendChild(mini);
    } else {
      const fallback = document.createElement("div");
      fallback.className = "v4-queue-fallback";
      fallback.innerHTML = `
        <span class="v4-q-type">${entry.plate_type}</span>
        <span class="v4-q-code" dir="ltr">${entry.code || "—"}</span>
        <span class="v4-q-num" dir="ltr">${entry.number || entry.phone_number || "—"}</span>
      `;
      cell.appendChild(fallback);
    }

    cell.addEventListener("click", async () => {
      if (!canAction()) return;
      lockAction();
      try {
        await patch({ queue_select_id: entry.id });
        toggleQueue(false);
      } catch (err) {
        console.warn(err);
      }
    });
    return cell;
  }

  async function renderQueuePage() {
    const grid = document.getElementById("v4-queue-grid");
    const meta = document.getElementById("v4-queue-meta");
    const label = document.getElementById("v4-queue-page-label");
    if (!grid) return;
    try {
      const data = await queueFetch(queuePage);
      queuePage = data.page || 1;
      const pages = data.pages || 1;
      if (queuePage > pages) queuePage = pages;
      meta.textContent = `${data.available_count ?? 0} متاح · ${data.sold_count ?? 0} مباع · ${data.total ?? 0} إجمالي`;
      label.textContent = `${queuePage} / ${pages}`;
      document.getElementById("v4-queue-prev").disabled = queuePage <= 1;
      document.getElementById("v4-queue-next").disabled = queuePage >= pages;
      grid.innerHTML = "";
      (data.entries || []).forEach((e) => {
        grid.appendChild(buildQueueCell(e));
      });
    } catch (e) {
      grid.innerHTML = `<p class="v4-queue-err">تعذر تحميل القائمة</p>`;
    }
  }

  function openEditor() {
    const st = global.H2V4State?.getState?.() || cfg.initialState || {};
    const dlg = document.getElementById("v4-plate-edit");
    if (!dlg) return;
    document.getElementById("v4-edit-type").value = st.plate_type || "dubai";
    document.getElementById("v4-edit-code").value = st.code || "";
    document.getElementById("v4-edit-number").value = st.number || "";
    document.getElementById("v4-edit-phone").value = st.phone_number || "";
    const err = document.getElementById("v4-edit-error");
    if (err) {
      err.hidden = true;
      err.textContent = "";
    }
    dlg.hidden = false;
    dialogOpen = true;
    dlg.dataset.entryId = st.active_queue_entry_id || "";
  }

  function closeEditor() {
    const dlg = document.getElementById("v4-plate-edit");
    if (dlg) dlg.hidden = true;
    dialogOpen = !document.getElementById("v4-queue-panel")?.hidden;
  }

  async function saveEditor() {
    const dlg = document.getElementById("v4-plate-edit");
    const err = document.getElementById("v4-edit-error");
    const plate_type = document.getElementById("v4-edit-type").value;
    const code = document.getElementById("v4-edit-code").value.trim();
    const number = document.getElementById("v4-edit-number").value.trim();
    const phone_number = document.getElementById("v4-edit-phone").value.trim();
    const entry_id = dlg?.dataset.entryId ? Number(dlg.dataset.entryId) : null;
    if (!canAction()) return;
    lockAction();
    try {
      await patch({
        edit_active_queue: {
          entry_id: entry_id || undefined,
          plate_type,
          code,
          number,
          phone_number,
        },
        plate_type,
        code,
        number,
        phone_number,
      });
      closeEditor();
    } catch (e) {
      if (err) {
        err.hidden = false;
        err.textContent = String(e.message || e).slice(0, 180);
      }
    }
  }

  function boot() {
    mountChrome();
    syncSoldButton(cfg.initialState);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => setTimeout(boot, 80));
  } else {
    setTimeout(boot, 80);
  }
})(window);
