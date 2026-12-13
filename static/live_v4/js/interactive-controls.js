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
  const NAV_WIDTH_PX = 52;
  let navLockUntil = 0;
  let actionLockUntil = 0;
  let dialogOpen = false;
  let queuePage = 1;
  let lastQueueSig = "";
  let saveInFlight = false;
  let deleteInFlight = false;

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
        <button type="button" class="v4-queue-add" id="v4-queue-add" aria-label="Add plate">+</button>
        <strong>LIST</strong>
        <span class="v4-queue-meta" id="v4-queue-meta"></span>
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
    dialog.dataset.mode = "edit";
    dialog.innerHTML = `
      <div class="v4-dialog-card">
        <div class="v4-dialog-head">
          <h3 id="v4-edit-title">تعديل اللوحة</h3>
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
          <label>الرمز
            <input id="v4-edit-code" type="text" maxlength="10" dir="ltr" autocomplete="off" />
          </label>
          <label>الرقم
            <input id="v4-edit-number" type="text" maxlength="10" dir="ltr" inputmode="numeric" autocomplete="off" />
          </label>
          <label class="v4-edit-phone-wrap">الهاتف
            <input id="v4-edit-phone" type="text" maxlength="30" dir="ltr" inputmode="tel" autocomplete="off" />
          </label>
          <p class="v4-dialog-error" id="v4-edit-error" hidden></p>
        </div>
        <div class="v4-dialog-actions">
          <button type="button" id="v4-edit-cancel">إلغاء</button>
          <button type="button" id="v4-edit-add" class="v4-edit-add">إضافة للقائمة</button>
          <button type="button" class="primary" id="v4-edit-save">حفظ التعديلات</button>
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
      if (!canAction()) {
        // #region agent log
        try{(global.H2V4AgentLog||window.H2V4AgentLog)&&(global.H2V4AgentLog||window.H2V4AgentLog)({sessionId:'ddcc38',runId:'pre-fix',hypothesisId:'D',location:'interactive-controls.js:sold-click',message:'sold click blocked by canAction',data:{dialogOpen:dialogOpen,actionLockUntil:actionLockUntil,now:Date.now()},timestamp:Date.now()});}catch(_e){}
        // #endregion
        return;
      }
      lockAction();
      const st = global.H2V4State?.getState?.() || {};
      const sold = plateIsSold(st);
      // #region agent log
      try{(global.H2V4AgentLog||window.H2V4AgentLog)&&(global.H2V4AgentLog||window.H2V4AgentLog)({sessionId:'ddcc38',runId:'pre-fix',hypothesisId:'A',location:'interactive-controls.js:sold-click',message:'sold toggle click',data:{soldBefore:sold,btnText:document.getElementById('v4-btn-sold')?.textContent||null,imprint:!!(st.new_style&&st.new_style.sold_imprint_active),activeId:st.active_queue_entry_id||null,activeSold:!!st.active_queue_entry_sold,soldEventId:st.sold_event_id||0},timestamp:Date.now()});}catch(_e){}
      // #endregion
      try {
        const next = sold
          ? await patch({ cancel_sold: true, clear_sold: true })
          : await patch({ trigger_sold: true, sold_style: "fireworks" });
        // #region agent log
        try{(global.H2V4AgentLog||window.H2V4AgentLog)&&(global.H2V4AgentLog||window.H2V4AgentLog)({sessionId:'ddcc38',runId:'pre-fix',hypothesisId:'A',location:'interactive-controls.js:sold-response',message:'sold toggle response',data:{action:sold?'unsold':'sold',imprint:!!(next&&next.new_style&&next.new_style.sold_imprint_active),activeId:next&&next.active_queue_entry_id||null,activeSold:!!(next&&next.active_queue_entry_sold),soldEventId:next&&next.sold_event_id||0,clearEvent:next&&next.new_style&&next.new_style.events&&next.new_style.events.sold_clear_event_id,plateIsSoldAfter:plateIsSold(next)},timestamp:Date.now()});}catch(_e){}
        // #endregion
        syncSoldButton(next || global.H2V4State?.getState?.());
        if (!document.getElementById("v4-queue-panel")?.hidden) renderQueuePage();
      } catch (e) {
        console.warn("[H2V4 interactive] sold", e);
        // #region agent log
        try{(global.H2V4AgentLog||window.H2V4AgentLog)&&(global.H2V4AgentLog||window.H2V4AgentLog)({sessionId:'ddcc38',runId:'pre-fix',hypothesisId:'B',location:'interactive-controls.js:sold-error',message:'sold toggle failed',data:{action:sold?'unsold':'sold',error:parseErr(e)},timestamp:Date.now()});}catch(_e){}
        // #endregion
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
      openEditor({ mode: "add" });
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
      if (dialogOpen) {
        // #region agent log
        try{(global.H2V4AgentLog||window.H2V4AgentLog)&&(global.H2V4AgentLog||window.H2V4AgentLog)({sessionId:'ddcc38',runId:'pre-fix',hypothesisId:'E',location:'interactive-controls.js:plate-click',message:'plate click blocked dialogOpen',data:{dialogOpen:true,sold:plateIsSold(global.H2V4State?.getState?.()||{})},timestamp:Date.now()});}catch(_e){}
        // #endregion
        return;
      }
      // #region agent log
      try{(global.H2V4AgentLog||window.H2V4AgentLog)&&(global.H2V4AgentLog||window.H2V4AgentLog)({sessionId:'ddcc38',runId:'pre-fix',hypothesisId:'E',location:'interactive-controls.js:plate-click',message:'plate click open editor',data:{sold:plateIsSold(global.H2V4State?.getState?.()||{}),target:ev.target&&ev.target.id||ev.target&&ev.target.className||null},timestamp:Date.now()});}catch(_e){}
      // #endregion
      openEditor({ mode: "edit" });
    });
    plate?.classList.add("v4-plate-editable");

    document.getElementById("v4-edit-cancel")?.addEventListener("click", closeEditor);
    document.getElementById("v4-edit-x")?.addEventListener("click", closeEditor);
    document.getElementById("v4-edit-save")?.addEventListener("click", () => saveEditor("save"));
    document.getElementById("v4-edit-add")?.addEventListener("click", () => saveEditor("add"));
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
    const cell = document.createElement("div");
    cell.className =
      "v4-queue-cell" + (entry.is_active ? " is-active" : "") + (entry.is_sold ? " is-sold" : "");
    cell.dataset.entryId = String(entry.id);

    const badges = document.createElement("div");
    badges.className = "v4-queue-badges";
    badges.setAttribute("aria-hidden", "true");

    if (entry.is_active) {
      const active = document.createElement("span");
      active.className = "v4-q-active";
      active.textContent = "ACTIVE";
      badges.appendChild(active);
    }

    const status = document.createElement("span");
    status.className = entry.is_sold ? "v4-q-sold" : "v4-q-available";
    status.textContent = entry.is_sold ? "SOLD" : "AVAILABLE";
    badges.appendChild(status);
    cell.appendChild(badges);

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
    cell.appendChild(del);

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
          { widthPx: 168 }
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
    const meta = document.getElementById("v4-queue-meta");
    const label = document.getElementById("v4-queue-page-label");
    if (!grid) return;
    try {
      const data = await queueFetch(queuePage);
      queuePage = data.page || 1;
      const pages = data.pages || 1;
      if (queuePage > pages) queuePage = pages;
      meta.textContent = `${data.available_count ?? 0} متاح · ${data.sold_count ?? 0} مباع · ${data.total ?? 0}`;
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

  function setEditorActionVisibility(mode) {
    const saveBtn = document.getElementById("v4-edit-save");
    const addBtn = document.getElementById("v4-edit-add");
    if (mode === "add") {
      // LIST + : create only
      if (saveBtn) saveBtn.hidden = true;
      if (addBtn) {
        addBtn.hidden = false;
        addBtn.classList.add("primary");
      }
    } else {
      // Main plate popup: Save Changes + Add to LIST
      if (saveBtn) {
        saveBtn.hidden = false;
        saveBtn.classList.add("primary");
      }
      if (addBtn) {
        addBtn.hidden = false;
        addBtn.classList.remove("primary");
      }
    }
  }

  function openEditor(opts) {
    const mode = opts && opts.mode === "add" ? "add" : "edit";
    const st = global.H2V4State?.getState?.() || cfg.initialState || {};
    const dlg = document.getElementById("v4-plate-edit");
    if (!dlg) return;
    dlg.dataset.mode = mode;
    const title = document.getElementById("v4-edit-title");
    if (title) title.textContent = mode === "add" ? "إضافة لوحة" : "تعديل اللوحة";

    if (mode === "add") {
      document.getElementById("v4-edit-type").value = "dubai";
      document.getElementById("v4-edit-code").value = "";
      document.getElementById("v4-edit-number").value = "";
      document.getElementById("v4-edit-phone").value = "";
      dlg.dataset.entryId = "";
    } else {
      document.getElementById("v4-edit-type").value = st.plate_type || "dubai";
      document.getElementById("v4-edit-code").value = st.code || "";
      document.getElementById("v4-edit-number").value = st.number || "";
      document.getElementById("v4-edit-phone").value = st.phone_number || "";
      dlg.dataset.entryId = st.active_queue_entry_id || "";
    }
    setEditorActionVisibility(mode);
    const err = document.getElementById("v4-edit-error");
    if (err) {
      err.hidden = true;
      err.textContent = "";
    }
    dlg.hidden = false;
    dialogOpen = true;
    window.setTimeout(() => {
      const focusEl =
        mode === "add"
          ? document.getElementById("v4-edit-number")
          : document.getElementById("v4-edit-code");
      focusEl?.focus?.();
    }, 40);
  }

  function setEditorBusy(busy) {
    const saveBtn = document.getElementById("v4-edit-save");
    const addBtn = document.getElementById("v4-edit-add");
    if (saveBtn) saveBtn.disabled = !!busy;
    if (addBtn) addBtn.disabled = !!busy;
  }

  function closeEditor() {
    const dlg = document.getElementById("v4-plate-edit");
    if (dlg) dlg.hidden = true;
    dialogOpen = !document.getElementById("v4-queue-panel")?.hidden;
    saveInFlight = false;
    setEditorBusy(false);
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
        err.textContent = "رقم الهاتف مطلوب";
      }
      return false;
    }
    return true;
  }

  async function saveEditor(action) {
    if (saveInFlight) return;
    const dlg = document.getElementById("v4-plate-edit");
    const err = document.getElementById("v4-edit-error");
    const mode = dlg?.dataset.mode || "edit";
    const intent = action === "add" || mode === "add" ? "add" : "save";
    const fields = readEditorFields();
    const entry_id = dlg?.dataset.entryId ? Number(dlg.dataset.entryId) : null;

    if (!validateEditorFields(fields, err)) return;

    saveInFlight = true;
    setEditorBusy(true);
    lockAction();
    try {
      if (intent === "add") {
        // Create only — never marks sold
        await queueAction({
          action: "add",
          plate_type: fields.plate_type,
          code: fields.code,
          number: fields.number,
          phone_number: fields.phone_number,
        });
        closeEditor();
        if (!document.getElementById("v4-queue-panel")?.hidden) {
          await renderQueuePage();
        } else {
          toggleQueue(true);
        }
      } else {
        await patch({
          edit_active_queue: {
            entry_id: entry_id || undefined,
            plate_type: fields.plate_type,
            code: fields.code,
            number: fields.number,
            phone_number: fields.phone_number,
          },
          plate_type: fields.plate_type,
          code: fields.code,
          number: fields.number,
          phone_number: fields.phone_number,
        });
        closeEditor();
      }
    } catch (e) {
      // #region agent log
      try{(global.H2V4AgentLog||window.H2V4AgentLog)&&(global.H2V4AgentLog||window.H2V4AgentLog)({sessionId:'ddcc38',runId:'pre-fix',hypothesisId:'E',location:'interactive-controls.js:saveEditor',message:'number/edit save failed',data:{intent:intent,entryId:entry_id,fields:fields,error:parseErr(e),sold:plateIsSold(global.H2V4State?.getState?.()||{})},timestamp:Date.now()});}catch(_e){}
      // #endregion
      if (err) {
        err.hidden = false;
        err.textContent = parseErr(e);
      }
      // Keep dialog open on failure
    } finally {
      saveInFlight = false;
      setEditorBusy(false);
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
