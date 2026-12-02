(() => {
  "use strict";

  const cfg = window.__CENT_CONFIG || {};

  function postIpc(msg) {
    try {
      window.ipc?.postMessage(JSON.stringify(msg));
    } catch (_) {}
  }

  function saveConfig() {
    try {
      localStorage.setItem("cent_config_override", JSON.stringify(cfg));
    } catch (_) {}
    postIpc({ action: "save_config", config: cfg });
  }

  const errLog = [];
  function pushErr(tag, msg) {
    const line = `[${new Date().toISOString().slice(11, 23)}] ${tag}: ${String(msg).slice(0, 220)}`;
    errLog.push(line);
    if (errLog.length > 20) errLog.shift();
  }
  window.addEventListener("error", (e) => pushErr("err", e.message || e.error));
  window.addEventListener("unhandledrejection", (e) => pushErr("rej", e.reason));
  const origConsoleErr = console.error;
  console.error = function (...args) {
    pushErr("console.error", args.map((a) => (a && a.message) || String(a)).join(" "));
    return origConsoleErr.apply(this, args);
  };

  function summarizeHist(buf, count) {
    if (!buf || count <= 0) return "n/a";
    const arr = Array.from(buf.subarray(0, count)).sort((a, b) => a - b);
    let sum = 0;
    for (let i = 0; i < arr.length; i++) sum += arr[i];
    const p = (q) => arr[Math.min(arr.length - 1, Math.floor(arr.length * q))];
    return `avg=${(sum / arr.length).toFixed(2)}ms p50=${p(0.5).toFixed(2)}ms p95=${p(0.95).toFixed(2)}ms p99=${p(0.99).toFixed(2)}ms max=${arr[arr.length - 1].toFixed(2)}ms`;
  }

  function formatBucket(label, b, isAvg) {
    if (!b || !b.n) return `${label}: n=0`;
    const inv = isAvg ? 1 : 1 / b.n;
    const dt = b.dt * inv;
    const fps = dt > 0 ? Math.round(1000 / dt) : 0;
    return `${label} (n=${b.n}): ~${fps}fps dt=${dt.toFixed(2)}ms render=${(b.render * inv).toFixed(2)}ms gap=${(b.gap * inv).toFixed(2)}ms [prep=${(b.prep * inv).toFixed(2)} area=${(b.area * inv).toFixed(2)} ent=${(b.ent * inv).toFixed(2)} hud=${(b.hud * inv).toFixed(2)} flush=${(b.flush * inv).toFixed(2)}]`;
  }

  function formatLogs() {
    const g = window.__CENT_GL_STATS || {};
    const p = window.__CENT_PROF;
    const lines = [
      `=== CentClient Diagnostics (${new Date().toISOString()}) ===`,
      `config: angle=${cfg.angle_backend} uncapped=${cfg.uncapped_fps} fps_cap=${cfg.fps_cap} webgl2=${cfg.webgl2_shim} pred_fixes=${cfg.pred_fixes} feel=${cfg.input_feel || "raw"} raw_mouse=${cfg.raw_mouse_events} no_throttle=${cfg.disable_throttling} fullscreen=${cfg.fullscreen}`,
      `renderer: active=${Boolean(g.active)} fps=${g.active ? g.fps : rafFps} canvas=${g.canvasW || 0}x${g.canvasH || 0} win=${window.innerWidth}x${window.innerHeight} screen=${screen.width}x${screen.height} dpr=${window.devicePixelRatio}`,
      `gpu: ${g.glRenderer || "n/a"} | vendor=${g.glVendor || "n/a"} | ${g.glVersion || "n/a"}`,
      `hw: cores=${navigator.hardwareConcurrency || "?"} mem=${navigator.deviceMemory || "?"}GB ua=${navigator.userAgent}`,
      `batch: dc=${g.drawCalls || 0} sdf=${g.sdfInstances || 0} tri=${g.polyTris || 0} tex=${g.texQuads || 0} fb=${g.fallbackDraws || 0} atlas=${g.atlasEntries || 0}`,
      `renderMs (last ${g.histCount || 0}): ${summarizeHist(g.renderHist, g.histCount || 0)}`,
      `frameDt  (last ${g.histCount || 0}): ${summarizeHist(g.rafHist, g.histCount || 0)}`,
    ];
    if (p) {
      lines.push(
        `input: mm=${p.mmHz}Hz (peak ${p.peakMmHz}Hz) pm=${p.pmHz}Hz (peak ${p.peakPmHz}Hz) dm=${p.dmHz || 0}Hz (peak ${p.peakDmHz || 0}Hz)`,
        formatBucket("prof no-mm idle  ", p.noMmIdle, false),
        formatBucket("prof no-mm active", p.noMmActive, false),
        formatBucket("prof on-mm frame ", p.onMm, false),
        p.worstWin
          ? `${formatBucket("prof worst-mouse ", p.worstWin, true)} mm=${p.worstWin.mmHz}Hz pm=${p.worstWin.pmHz}Hz dm=${p.worstWin.dmHz || 0}Hz`
          : "prof worst-mouse : n=0"
      );
    }
    if (window.__CENT_DIAG && typeof window.__CENT_DIAG.format === "function") {
      lines.push(window.__CENT_DIAG.format());
    }
    lines.push(`errors (${errLog.length}):${errLog.length ? "\n  " + errLog.join("\n  ") : " none"}`);
    return lines.join("\n");
  }

  function exportLogs(onDone) {
    const text = formatLogs();
    postIpc({ action: "save_log", text });
    const done = onDone || (() => {});
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => {
        try {
          const ta = document.createElement("textarea");
          ta.value = text;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          ta.remove();
        } catch (_) {}
        done();
      });
    } else {
      done();
    }
  }

  let rafFps = 0;
  let rafFrames = 0;
  let rafLast = 0;
  let rafRunning = false;

  function startRafCounter() {
    if (rafRunning) return;
    rafRunning = true;
    rafLast = performance.now();
    const tick = (now) => {
      if (!cfg.show_hud || window.__CENT_GL_STATS?.active) {
        rafRunning = false;
        return;
      }
      rafFrames++;
      const dt = now - rafLast;
      if (dt >= 400) {
        rafFps = Math.round((rafFrames * 1000) / dt);
        rafFrames = 0;
        rafLast = now;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  const CSS = `
    #cc-hud{position:fixed;top:8px;left:8px;z-index:999998;pointer-events:none;contain:layout style paint;
      font:11px/1.35 Consolas,ui-monospace,monospace;color:#d4d4d8;
      background:rgba(9,9,11,.78);border:1px solid #27272a;padding:4px 7px;white-space:pre}
    #leaderboard,#chat,.input-indicator,#prediction-hud{contain:layout style paint}
    #prediction-hud{transition:none!important}
    .quests,.relics{backdrop-filter:none!important;-webkit-backdrop-filter:none!important;background-color:rgba(0,0,0,.88)!important}
    .chat-message .server-important{animation:none!important;filter:none!important}
    #canvas{touch-action:none;user-select:none}
    #cc-loader{position:fixed;inset:0;z-index:999990;background:#222222;display:none;
      flex-direction:column;gap:12px;align-items:center;justify-content:center;pointer-events:none}
    #cc-loader.on{display:flex}
    #cc-loader i{width:28px;height:28px;border:2px solid rgba(255,255,255,.14);
      border-top-color:rgba(255,255,255,.78);border-radius:50%;animation:cc-spin .7s linear infinite}
    #cc-loader span{font:12px Consolas,ui-monospace,monospace;color:rgba(255,255,255,.55);letter-spacing:.4px}
    @keyframes cc-spin{to{transform:rotate(360deg)}}
    #cc-settings-panel .cc-chk{float:right;margin-top:4px;cursor:pointer}
    #cc-settings-panel .cc-note{grid-column:1/-1;font-size:13px;color:#d6e5ff;padding:4px 2px;
      display:none;justify-content:space-between;align-items:center}
  `;

  const TOGGLES = [
    ["webgl2_shim", "WebGL2 Renderer", "reload"],
    ["pred_fixes", "Native Pred Fixes", "reload"],
    ["uncapped_fps", "Uncapped FPS", "restart"],
    ["raw_mouse_events", "No Input Resample", "restart"],
    ["disable_throttling", "No BG Throttle", "restart"],
    ["show_hud", "Telemetry HUD", ""],
  ];

  let hudEl = null;
  let loaderEl = null;
  let pendingLoading = false;
  let availableUpdate = null;
  let updateState = null;
  let refreshUpdateUI = null;

  function applyHudCorner(el, corner) {
    if (!el) return;
    const c = corner || "tl";
    el.style.top = c[0] === "t" ? "8px" : "auto";
    el.style.bottom = c[0] === "b" ? "8px" : "auto";
    el.style.left = c[1] === "l" ? "8px" : "auto";
    el.style.right = c[1] === "r" ? "8px" : "auto";
  }

  function computeLow1Fps(buf, count) {
    if (!buf || count < 10) return 0;
    const k = Math.max(1, Math.ceil(count * 0.01));
    let top1 = 0, top2 = 0, top3 = 0;
    for (let i = 0; i < count; i++) {
      const v = buf[i];
      if (!(v > 0 && v < 200)) continue;
      if (v >= top1) { top3 = top2; top2 = top1; top1 = v; }
      else if (v >= top2) { top3 = top2; top2 = v; }
      else if (v >= top3) { top3 = v; }
    }
    const avg = k === 1 ? top1 : k === 2 ? (top1 + top2) * 0.5 : (top1 + top2 + top3) / 3;
    return avg > 0 ? Math.round(1000 / avg) : 0;
  }

  function onUpdateMsg(raw) {
    if (typeof raw !== "string") return;
    if (raw.startsWith("u:")) {
      const sep = raw.indexOf("|", 2);
      if (sep <= 2) return;
      availableUpdate = { version: raw.slice(2, sep), url: raw.slice(sep + 1) };
      if (refreshUpdateUI) refreshUpdateUI();
    } else if (raw.startsWith("up:")) {
      updateState = raw.slice(3);
      if (refreshUpdateUI) refreshUpdateUI();
    }
  }
  window.__CC_ON_UPDATE = onUpdateMsg;
  if (window.chrome?.webview?.addEventListener) {
    window.chrome.webview.addEventListener("message", (ev) => onUpdateMsg(ev.data));
  }

  window.__CENT_SET_LOADING = (active) => {
    pendingLoading = Boolean(active);
    if (loaderEl) loaderEl.classList.toggle("on", pendingLoading);
  };

  function buildSettingsPanel() {
    const panel = document.createElement("div");
    panel.id = "cc-settings-panel";
    panel.className = "settings-container";
    panel.style.display = "none";

    const note = document.createElement("div");
    note.className = "cc-note";
    const noteText = document.createElement("span");
    const reloadBtn = document.createElement("input");
    reloadBtn.type = "button";
    reloadBtn.className = "settings-button";
    reloadBtn.value = "Reload";
    reloadBtn.onclick = () => location.reload();
    note.append(noteText, reloadBtn);

    function showNote(tag) {
      if (!tag) return;
      noteText.textContent = tag === "reload" ? "Reload page to apply." : "Restart CentClient to apply.";
      reloadBtn.style.display = tag === "reload" ? "" : "none";
      note.style.display = "flex";
    }

    for (const [key, label, tag] of TOGGLES) {
      const row = document.createElement("label");
      row.className = "settings-label";
      row.textContent = label;
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.className = "settings-setting cc-chk";
      chk.checked = Boolean(cfg[key]);
      chk.onchange = () => {
        cfg[key] = chk.checked;
        saveConfig();
        if (key === "show_hud" && hudEl) {
          hudEl.style.display = cfg.show_hud ? "block" : "none";
          if (cfg.show_hud && !window.__CENT_GL_STATS?.active) startRafCounter();
        }
        showNote(tag);
      };
      row.appendChild(chk);
      panel.appendChild(row);
    }

    const capRow = document.createElement("label");
    capRow.className = "settings-label";
    capRow.textContent = "FPS Cap";
    const capSel = document.createElement("select");
    capSel.className = "settings-select";
    for (const [val, txt] of [["0", "Uncapped"], ["1000", "1000"], ["500", "500"], ["360", "360"], ["240", "240"], ["144", "144"]]) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = txt;
      capSel.appendChild(opt);
    }
    capSel.value = String(cfg.fps_cap ?? 0);
    capSel.onchange = () => {
      cfg.fps_cap = Number(capSel.value) || 0;
      saveConfig();
    };
    capRow.appendChild(capSel);
    panel.appendChild(capRow);

    const angRow = document.createElement("label");
    angRow.className = "settings-label";
    angRow.textContent = "ANGLE";
    const angSel = document.createElement("select");
    angSel.className = "settings-select";
    for (const v of ["d3d11", "d3d11on12", "vulkan"]) {
      const opt = document.createElement("option");
      opt.value = v;
      opt.textContent = v;
      angSel.appendChild(opt);
    }
    angSel.value = cfg.angle_backend || "d3d11";
    angSel.onchange = () => {
      cfg.angle_backend = angSel.value;
      saveConfig();
      showNote("restart");
    };
    angRow.appendChild(angSel);
    panel.appendChild(angRow);

    const feelRow = document.createElement("label");
    feelRow.className = "settings-label";
    feelRow.textContent = "Input Feel";
    const feelSel = document.createElement("select");
    feelSel.className = "settings-select";
    for (const [val, txt] of [["crisp", "Crisp (16ms)"], ["raw", "Raw (0ms)"], ["smooth", "Smooth (45ms)"]]) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = txt;
      feelSel.appendChild(opt);
    }
    feelSel.value = cfg.input_feel || "crisp";
    feelSel.onchange = () => {
      cfg.input_feel = feelSel.value;
      saveConfig();
    };
    feelRow.appendChild(feelSel);
    panel.appendChild(feelRow);

    const posRow = document.createElement("label");
    posRow.className = "settings-label";
    posRow.textContent = "HUD Position";
    const posSel = document.createElement("select");
    posSel.className = "settings-select";
    for (const [val, txt] of [["tl", "Top-Left"], ["tr", "Top-Right"], ["bl", "Bottom-Left"], ["br", "Bottom-Right"]]) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = txt;
      posSel.appendChild(opt);
    }
    posSel.value = cfg.hud_corner || "tl";
    posSel.onchange = () => {
      cfg.hud_corner = posSel.value;
      saveConfig();
      applyHudCorner(hudEl, cfg.hud_corner);
    };
    posRow.appendChild(posSel);
    panel.appendChild(posRow);

    const logRow = document.createElement("label");
    logRow.className = "settings-label";
    logRow.textContent = "Diagnostics";
    const logBtn = document.createElement("input");
    logBtn.type = "button";
    logBtn.className = "settings-button";
    logBtn.style.float = "right";
    logBtn.value = "Copy Logs";
    logBtn.onclick = () => {
      exportLogs(() => {
        logBtn.value = "Copied!";
        setTimeout(() => { logBtn.value = "Copy Logs"; }, 1500);
      });
    };
    logRow.appendChild(logBtn);
    panel.appendChild(logRow);

    const verRow = document.createElement("label");
    verRow.className = "settings-label";
    const verLabel = document.createElement("span");
    const curVer = window.__CENT_VERSION || "0.1.0";
    verLabel.textContent = `Version v${curVer}`;
    const updBtn = document.createElement("input");
    updBtn.type = "button";
    updBtn.className = "settings-button";
    updBtn.style.float = "right";
    updBtn.style.display = "none";
    updBtn.onclick = () => {
      if (!availableUpdate) return;
      postIpc({ action: "install_update" });
    };
    verRow.append(verLabel, updBtn);
    panel.appendChild(verRow);

    panel.appendChild(note);
    panel._ccSyncUpdate = (tabBtn) => {
      if (availableUpdate) {
        verLabel.textContent = `v${curVer} -> v${availableUpdate.version}`;
        updBtn.style.display = "";
        if (updateState === "downloading") {
          updBtn.value = "Downloading...";
          updBtn.disabled = true;
        } else if (updateState === "relaunching") {
          updBtn.value = "Relaunching...";
          updBtn.disabled = true;
        } else if (updateState && updateState.startsWith("error:")) {
          updBtn.value = "Retry Update";
          updBtn.disabled = false;
          noteText.textContent = `Update failed (${updateState.slice(6)}).`;
          reloadBtn.style.display = "none";
          note.style.display = "flex";
        } else {
          updBtn.value = `Update v${availableUpdate.version}`;
          updBtn.disabled = false;
        }
        if (tabBtn) tabBtn.textContent = "CentClient •";
      } else {
        verLabel.textContent = `Version v${curVer}`;
        updBtn.style.display = "none";
        if (tabBtn) tabBtn.textContent = "CentClient";
      }
    };
    return panel;
  }

  function injectNativeSettingsTab() {
    const cats = document.querySelector(".settings-categories");
    if (!cats || cats.querySelector("[data-cc-tab]")) return;
    const nativeContainer = cats.nextElementSibling;
    if (!nativeContainer || !nativeContainer.classList.contains("settings-container")) return;

    const tabBtn = document.createElement("button");
    tabBtn.type = "button";
    tabBtn.className = "settings-category";
    tabBtn.dataset.ccTab = "1";
    tabBtn.textContent = "CentClient";

    const panel = buildSettingsPanel();
    nativeContainer.insertAdjacentElement("afterend", panel);
    refreshUpdateUI = () => panel._ccSyncUpdate?.(tabBtn);
    refreshUpdateUI();
    postIpc({ action: "check_update" });

    tabBtn.onclick = () => {
      for (const b of cats.querySelectorAll(".settings-category")) b.classList.remove("active");
      tabBtn.classList.add("active");
      nativeContainer.style.display = "none";
      panel.style.display = "grid";
    };

    cats.addEventListener("click", (e) => {
      const btn = e.target.closest(".settings-category");
      if (!btn || btn === tabBtn) return;
      tabBtn.classList.remove("active");
      panel.style.display = "none";
      nativeContainer.style.display = "";
    });

    cats.appendChild(tabBtn);
  }

  function mount() {
    if (!document.body || hudEl) return;

    const style = document.createElement("style");
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);

    loaderEl = document.createElement("div");
    loaderEl.id = "cc-loader";
    loaderEl.innerHTML = "<i></i><span>Cent Client loading</span>";
    if (pendingLoading) loaderEl.classList.add("on");
    document.body.appendChild(loaderEl);

    hudEl = document.createElement("div");
    hudEl.id = "cc-hud";
    hudEl.style.display = cfg.show_hud ? "block" : "none";
    applyHudCorner(hudEl, cfg.hud_corner);
    document.body.appendChild(hudEl);

    if (cfg.show_hud && !window.__CENT_GL_STATS?.active) startRafCounter();

    let lastHudText = "";
    setInterval(() => {
      if (!cfg.show_hud) return;
      const g = window.__CENT_GL_STATS;
      let next;
      if (g?.active) {
        const low1 = computeLow1Fps(g.rafHist, g.histCount);
        const lowPart = low1 > 0 ? ` (1% ${low1})` : "";
        let netPart = "";
        try {
          const net = window.__CC_NET?.();
          if (net && net.ping > 0) {
            netPart = ` | ${Math.round(net.ping)}ms ±${Math.round(net.jitter)}ms`;
          }
        } catch (_) {}
        next = `gl2 ${g.fps}fps${lowPart} ${g.frameMs.toFixed(1)}ms${netPart} | dc:${g.drawCalls} sdf:${g.sdfInstances} tri:${g.polyTris} tex:${g.texQuads} fb:${g.fallbackDraws}`;
      } else {
        startRafCounter();
        next = `2d ${rafFps}fps`;
      }
      if (next !== lastHudText) {
        lastHudText = next;
        hudEl.textContent = next;
      }
    }, 500);

    const appRoot = document.getElementById("app") || document.body;
    const obs = new MutationObserver((mutations) => {
      if (document.getElementById("cc-settings-panel")) return;
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (!m.addedNodes.length) continue;
        const tgt = m.target;
        if (tgt && (tgt.id === "chat" || tgt.id === "leaderboard" || tgt.classList?.contains("input-indicator") || tgt.closest?.("#chat,#leaderboard,.input-indicator"))) continue;
        for (let j = 0; j < m.addedNodes.length; j++) {
          const n = m.addedNodes[j];
          if (n.nodeType === 1 && (n.classList?.contains("settings-categories") || n.querySelector?.(".settings-categories"))) {
            injectNativeSettingsTab();
            return;
          }
        }
      }
    });
    obs.observe(appRoot, { childList: true, subtree: true });
    injectNativeSettingsTab();
  }

  window.addEventListener("keydown", (e) => {
    if (e.key === "F11") {
      e.preventDefault();
      e.stopPropagation();
      cfg.fullscreen = !cfg.fullscreen;
      saveConfig();
      postIpc({ action: "set_fullscreen", value: cfg.fullscreen });
    } else if (e.key === "F8") {
      e.preventDefault();
      e.stopPropagation();
      exportLogs(() => {
        if (hudEl && cfg.show_hud) {
          hudEl.textContent = "Diagnostics copied & saved!";
        }
      });
    }
  }, true);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount);
  } else {
    mount();
  }
})();
