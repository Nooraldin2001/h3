/**
 * H2 Live V4 — Django /live/api/state/ adapter (production).
 * Replaces SyncBus when window.H2V4_DJANGO is present.
 *
 * Control PATCH → API, then BroadcastChannel/localStorage pulse so an already-open
 * display paints Live Text immediately (no page refresh). Poll remains source of truth.
 */
(function (global) {
  const cfg = global.H2V4_DJANGO;
  if (!cfg || !cfg.stateUrl) return;

  const MODE = cfg.mode === "control" ? "control" : "display";
  const POLL_MS = Math.max(200, Number(cfg.pollMs) || 400);
  const PUSH_CHANNEL = "h2v4-django-state-push-v1";
  const PUSH_STORAGE_KEY = "h2v4_django_state_push_v1";
  let lastJson = "";
  let polling = false;
  let seeded = false;
  /** Bumps on every PATCH so in-flight polls cannot overwrite a fresher write. */
  let writeEpoch = 0;
  let patchInFlight = 0;
  /** Server live_text_rev — never apply an older live-text payload over a newer one. */
  let appliedLiveTextRev = -1;
  let pushBc = null;
  try {
    pushBc = new BroadcastChannel(PUSH_CHANNEL);
  } catch (e) {
    pushBc = null;
  }

  function csrfToken() {
    const m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    if (m) return decodeURIComponent(m[1]);
    const inp = document.querySelector("input[name=csrfmiddlewaretoken]");
    if (inp && inp.value) return inp.value;
    const meta = document.querySelector('meta[name="csrf-token"]');
    if (meta && meta.content) return meta.content;
    return "";
  }

  function parseApiError(text, status) {
    const raw = String(text || "").trim();
    if (!raw) return `طلب فاشل (${status || "?"})`;
    try {
      const j = JSON.parse(raw);
      if (j && j.error) return String(j.error);
    } catch (e) {
      /* plain / HTML */
    }
    if (/csrf/i.test(raw)) return "انتهت صلاحية الحماية (CSRF). حدّث الصفحة وحاول مرة أخرى.";
    if (status === 403) return "غير مصرح — سجّل الدخول أو افتح رابط التحكم (?op=).";
    if (status === 409) return raw.slice(0, 240);
    return raw.replace(/<[^>]+>/g, " ").slice(0, 240) || `طلب فاشل (${status})`;
  }

  function liveTextFromServer(server) {
    const ns = (server && server.new_style) || {};
    // Prefer top-level fields (including explicit "") so Clear Line works on first click
    const line1 =
      server && Object.prototype.hasOwnProperty.call(server, "live_text_line1")
        ? server.live_text_line1
        : ns.live_text_line1;
    const line2 =
      server && Object.prototype.hasOwnProperty.call(server, "live_text_line2")
        ? server.live_text_line2
        : ns.live_text_line2;
    return {
      live_text_line1: String(line1 ?? ""),
      live_text_line2: String(line2 ?? ""),
    };
  }

  function notifyStateApplied(server) {
    global.dispatchEvent(new CustomEvent("h2v4:django-state", { detail: server }));
  }

  function publishPush(server) {
    if (!server) return;
    const envelope = { at: Date.now(), state: server };
    try {
      pushBc?.postMessage(envelope);
    } catch (e) {
      /* ignore */
    }
    try {
      localStorage.setItem(PUSH_STORAGE_KEY, JSON.stringify(envelope));
    } catch (e) {
      /* ignore */
    }
  }

  function serverLiveTextRev(server) {
    const ns = (server && server.new_style) || {};
    const rev = server && server.live_text_rev != null ? server.live_text_rev : ns.live_text_rev;
    return Number(rev) || 0;
  }

  function applyServerState(server, { seedOnly } = {}) {
    if (!server || !global.H2V4State) return;
    const ns = server.new_style || {};
    const live = liveTextFromServer(server);
    const rev = serverLiveTextRev(server);
    const stNow = global.H2V4State.getState();
    // Keep client clock aligned with Django before applying ends_at
    if (server.server_now) {
      global.H2V4State.syncClockFromServer?.(server.server_now);
    }
    // Ignore stale live-text from an older in-flight GET (rev went backwards)
    const useLive = appliedLiveTextRev < 0 || rev >= appliedLiveTextRev;
    if (useLive) appliedLiveTextRev = Math.max(appliedLiveTextRev, rev);
    // ends_at / active / paused from server. remaining is applied for idle/pause
    // display; while running H2V4Timer recomputes from ends_at (ceil) and ignores
    // the polled integer for the DOM.
    const patch = {
      plate_type: server.plate_type,
      code: server.code || "",
      number: server.number || "",
      phone_number: server.phone_number || "",
      price: server.price || "0",
      timer_seconds: server.timer_seconds,
      timer_remaining_seconds: server.timer_remaining_seconds,
      timer_active: !!server.timer_active,
      timer_ends_at: server.timer_ends_at || null,
      timer_paused_remaining: server.timer_paused_remaining,
      sold_event_id: server.sold_event_id || 0,
      sold_style: server.sold_style || "fireworks",
      sold_name: server.sold_name || "",
      active_queue_entry_id: server.active_queue_entry_id || null,
      active_queue_entry_sold: !!server.active_queue_entry_sold,
      queue: server.queue || null,
      live_text_line1: useLive ? live.live_text_line1 : stNow.live_text_line1 || "",
      live_text_line2: useLive ? live.live_text_line2 : stNow.live_text_line2 || "",
      new_style: {
        studio_theme:
          ns.studio_theme === "light" || ns.studio_theme === "new" ? ns.studio_theme : "dark",
        number_visible: ns.number_visible !== false,
        sold_imprint_active: !!ns.sold_imprint_active,
        bg_motion_enabled: !!ns.bg_motion_enabled,
        bg_motion_playing: ns.bg_motion_playing !== false,
        bg_speed: ns.bg_speed,
        bg_density: ns.bg_density,
        character: ns.character || { entry: "bottom_center", speed: 1 },
        aging: ns.aging || {},
        events: ns.events || {},
      },
      _timerInternal: true,
    };

    if (seedOnly) {
      // Assign without firing one-shots, then seed edge counters
      const st = global.H2V4State.getState();
      Object.keys(patch).forEach((k) => {
        if (k === "new_style" || k === "_timerInternal") return;
        if (patch[k] !== undefined) st[k] = patch[k];
      });
      Object.assign(st.new_style, patch.new_style);
      if (patch.new_style.events) {
        st.new_style.events = Object.assign({}, st.new_style.events, patch.new_style.events);
      }
      if (patch.new_style.aging) {
        st.new_style.aging = Object.assign({}, st.new_style.aging, patch.new_style.aging);
      }
      global.H2V4State.seedFromState();
      seeded = true;
      global.H2V4Timer?.paintTimerOnly?.();
      // Seed must still paint Live Text / plate — otherwise display stays blank until refresh
      notifyStateApplied(server);
      return;
    }

    global.H2V4State.patch(patch);
    // Recompute/paint from ends_at after every server apply (display + control preview).
    global.H2V4Timer?.paintTimerOnly?.();

    // Aging FX follows server flags (display only)
    if (MODE === "display" && global.H2V4AgingFx && ns.aging) {
      const a = ns.aging;
      if (a.enabled) {
        global.H2V4AgingFx.enable?.();
        if (a.total_duration_seconds) global.H2V4AgingFx.setDuration?.(a.total_duration_seconds);
        if (a.running && !a.paused && !a.completed) global.H2V4AgingFx.startAging?.();
        else if (a.paused) {
          global.H2V4AgingFx.startAging?.();
          global.H2V4AgingFx.pauseAging?.();
        }
      } else {
        global.H2V4AgingFx.disable?.();
      }
    }

  }

  function authHeaders(extra) {
    const h = Object.assign({ Accept: "application/json" }, extra || {});
    if (cfg.operatorToken) h["X-H2-Operator-Token"] = cfg.operatorToken;
    return h;
  }

  function withOperator(payload) {
    const body = Object.assign({}, payload || {});
    if (cfg.operatorToken && !body.operator_token) {
      body.operator_token = cfg.operatorToken;
    }
    return body;
  }

  function useCredentials() {
    return MODE === "control" || !!cfg.canOperate || !!cfg.operatorToken;
  }

  async function fetchState() {
    let url = cfg.stateUrl;
    const qs = [];
    if (MODE === "display" && cfg.token) qs.push(`token=${encodeURIComponent(cfg.token)}`);
    if (cfg.operatorToken && MODE === "display") qs.push(`op=${encodeURIComponent(cfg.operatorToken)}`);
    if (qs.length) url += (url.includes("?") ? "&" : "?") + qs.join("&");
    const res = await fetch(url, {
      credentials: useCredentials() ? "same-origin" : "omit",
      headers: authHeaders(),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`state ${res.status}`);
    return res.json();
  }

  async function sendPatch(payload) {
    patchInFlight += 1;
    writeEpoch += 1;
    const epochAtSend = writeEpoch;
    try {
      const res = await fetch(cfg.stateUrl, {
        method: "PATCH",
        credentials: "same-origin",
        headers: authHeaders({
          "Content-Type": "application/json",
          "X-CSRFToken": csrfToken(),
        }),
        body: JSON.stringify(withOperator(payload)),
      });
      if (!res.ok) {
        const err = await res.text();
        throw new Error(parseApiError(err, res.status));
      }
      const state = await res.json();
      // Only apply if no newer PATCH started while we waited
      if (epochAtSend === writeEpoch) {
        applyServerState(state);
        lastJson = JSON.stringify(state);
        notifyStateApplied(state);
        // Instant cross-tab/display update (open broadcast paints without waiting for poll)
        publishPush(state);
      }
      return state;
    } finally {
      patchInFlight = Math.max(0, patchInFlight - 1);
    }
  }

  function acceptPushedState(server) {
    if (!server || !global.H2V4State) return;
    // Control tab already applied its own PATCH; display tabs need the push.
    if (MODE === "control" || patchInFlight > 0) return;
    writeEpoch += 1;
    lastJson = JSON.stringify(server);
    if (!seeded) applyServerState(server, { seedOnly: true });
    else applyServerState(server);
    notifyStateApplied(server);
  }

  async function pollOnce() {
    if (polling) return;
    // Skip polls while a PATCH is in flight — prevents stale GET stomping a fresh write
    // (classic "Live Text needs two Apply clicks" race).
    if (patchInFlight > 0) return;
    polling = true;
    const epochAtStart = writeEpoch;
    try {
      const state = await fetchState();
      if (epochAtStart !== writeEpoch || patchInFlight > 0) return;
      const raw = JSON.stringify(state);
      if (raw === lastJson) return;
      lastJson = raw;
      if (!seeded) applyServerState(state, { seedOnly: true });
      else applyServerState(state);
      notifyStateApplied(state);
    } catch (e) {
      console.warn("[H2V4 django-bridge]", e);
    } finally {
      polling = false;
    }
  }

  function onPushMessage(envelope) {
    const server = envelope && envelope.state;
    if (!server) return;
    acceptPushedState(server);
  }

  function boot() {
    if (pushBc) {
      pushBc.onmessage = (ev) => onPushMessage(ev?.data);
    }
    global.addEventListener("storage", (ev) => {
      if (ev.key !== PUSH_STORAGE_KEY || !ev.newValue) return;
      try {
        onPushMessage(JSON.parse(ev.newValue));
      } catch (e) {
        /* ignore */
      }
    });

    if (cfg.initialState) {
      applyServerState(cfg.initialState, { seedOnly: true });
      lastJson = JSON.stringify(cfg.initialState);
    }
    pollOnce();
    window.setInterval(pollOnce, POLL_MS);
  }

  async function sendQueue(method, payload) {
    let url = cfg.queueUrl || "/live/api/queue/";
    // Operator display: include op= on URL as well as body/header (CSRF + auth resilience)
    if (cfg.operatorToken && MODE === "display") {
      url += (url.includes("?") ? "&" : "?") + `op=${encodeURIComponent(cfg.operatorToken)}`;
    }
    const token = csrfToken();
    if (!token && (method || "POST") !== "GET") {
      // Ensure CSRF cookie exists (control/display already set it; recover if missing)
      try {
        const probe = url + (url.includes("?") ? "&" : "?") + "page=1";
        await fetch(probe, {
          credentials: "same-origin",
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
      } catch (e) {
        /* ignore */
      }
    }
    const csrf = csrfToken();
    if (!csrf && (method || "POST") !== "GET") {
      throw new Error("انتهت صلاحية الحماية (CSRF). حدّث الصفحة وحاول مرة أخرى.");
    }
    const res = await fetch(url, {
      method: method || "POST",
      credentials: "same-origin",
      headers: authHeaders({
        "Content-Type": "application/json",
        "X-CSRFToken": csrf,
      }),
      body: JSON.stringify(withOperator(payload)),
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error(parseApiError(err, res.status));
    }
    const state = await res.json();
    // select/navigate/sold return full state; CRUD returns queue envelope
    if (state.plate_type != null) {
      applyServerState(state);
      lastJson = JSON.stringify(state);
      notifyStateApplied(state);
      publishPush(state);
      return state;
    }
    if (state.state && state.state.plate_type != null) {
      applyServerState(state.state);
      lastJson = JSON.stringify(state.state);
      notifyStateApplied(state.state);
      publishPush(state.state);
      return state;
    }
    // After add/edit/delete/reorder: refresh authoritative full state (never push stale initialState)
    try {
      const fresh = await fetchState();
      applyServerState(fresh);
      lastJson = JSON.stringify(fresh);
      notifyStateApplied(fresh);
      publishPush(fresh);
      // Preserve CRUD envelope fields (entry, total, …) for callers
      return Object.assign({}, state, { state: fresh });
    } catch (e) {
      notifyStateApplied({ queue: state });
      return state;
    }
  }

  global.H2V4DjangoBridge = {
    sendPatch,
    sendQueue,
    fetchState,
    pollOnce,
    MODE,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => setTimeout(boot, 50));
  } else {
    setTimeout(boot, 50);
  }
})(window);
