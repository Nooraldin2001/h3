/**
 * H2 Live V4 — operator interactive controls on broadcast
 * (edge nav, MIN/SOLD, queue overlay, plate editor).
 * Only boots when H2V4_DJANGO.canOperate is true.
 */
(function (global) {
  const cfg = global.H2V4_DJANGO;
  if (!cfg || cfg.mode !== "display" || !cfg.canOperate) return;

  const NAV_COOLDOWN_MS = 450;
  const ACTION_COOLDOWN_MS = 600;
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
      "button, a, input, select, textarea, [role='dialog'], .v4-dialog, .v4-queue-panel, .v4-broadcast-actions"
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

  /** In LTR: left=prev, right=next. RTL stage still uses physical edges consistently. */
  async function navigate(direction) {
    if (!canNav()) return;
    lockNav();
    const zones = document.querySelectorAll(".v4-edge-nav");
    zones.forEach((z) => z.classList.add("is-active"));
    window.setTimeout(() => zones.forEach((z) => z.classList.remove("is-active")), 280);
    try {
      await patch({ queue_navigate: direction });
    } catch (e) {
      console.warn("[H2V4 interactive] nav", e);
    }
  }

  /**
   * Mount operator UI on .stage-scale (OUTSIDE #stage-scaler transform).
   * Controls inside the 1920×1080 stage were scaled to ~15px and looked "missing".
   */
  function placeActionsUnderPlate(host, actions) {
    if (!host || !actions) return;
    const plate = document.getElementById("plate");
    if (!plate) return;
    const pr = plate.getBoundingClientRect();
    const hr = host.getBoundingClientRect();
    if (pr.width < 8 || pr.height < 8) return;
    const left = pr.left + pr.width / 2 - hr.left;
    const top = pr.bottom - hr.top + 10;
    actions.style.left = `${Math.round(left)}px`;
    actions.style.top = `${Math.round(top)}px`;
    actions.style.bottom = "auto";
    actions.style.transform = "translateX(-50%)";
  }

  function mountChrome() {
    const host = document.querySelector(".stage-scale") || document.body;
    if (!host || host.querySelector(".v4-op-chrome")) return;

    const chrome = document.createElement("div");
    chrome.className = "v4-op-chrome";
    chrome.setAttribute("data-h2-operator", "1");

    const left = document.createElement("button");
    left.type = "button";
    left.className = "v4-edge-nav v4-edge-nav-left";
    left.setAttribute("aria-label", "Previous plate");
    left.innerHTML = '<span class="v4-edge-hint" aria-hidden="true">‹</span>';

    const right = document.createElement("button");
    right.type = "button";
    right.className = "v4-edge-nav v4-edge-nav-right";
    right.setAttribute("aria-label", "Next plate");
    right.innerHTML = '<span class="v4-edge-hint" aria-hidden="true">›</span>';

    left.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      navigate("prev");
    });
    right.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      navigate("next");
    });

    const actions = document.createElement("div");
    actions.className = "v4-broadcast-actions";
    actions.innerHTML = `
      <button type="button" class="v4-act v4-act-min" id="v4-btn-min" aria-label="Start one minute timer">MIN</button>
      <button type="button" class="v4-act v4-act-sold" id="v4-btn-sold" aria-label="Toggle sold">SOLD</button>
      <button type="button" class="v4-act v4-act-queue" id="v4-btn-queue" aria-label="Auction plate list" aria-expanded="false">قائمة</button>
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

    const reposition = () => placeActionsUnderPlate(host, actions);
    reposition();
    window.addEventListener("resize", reposition);
    // Stage scale settles after first layout ticks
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
        // Button label follows authoritative server state only (no optimistic flip)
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
        // Re-sync from last known state — never leave a misleading SOLD label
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
        const cell = document.createElement("button");
        cell.type = "button";
        cell.className = "v4-queue-cell" + (e.is_active ? " is-active" : "") + (e.is_sold ? " is-sold" : "");
        cell.innerHTML = `
          <span class="v4-q-type">${e.plate_type}</span>
          <span class="v4-q-code" dir="ltr">${e.code || "—"}</span>
          <span class="v4-q-num" dir="ltr">${e.number || e.phone_number || "—"}</span>
          ${e.is_sold ? '<span class="v4-q-sold">SOLD</span>' : ""}
        `;
        cell.addEventListener("click", async () => {
          if (!canAction()) return;
          lockAction();
          try {
            await patch({ queue_select_id: e.id });
            toggleQueue(false);
          } catch (err) {
            console.warn(err);
          }
        });
        grid.appendChild(cell);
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
