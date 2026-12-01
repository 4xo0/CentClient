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
    #cc-hud{position:fixed;top:8px;left:8px;z-index:999998;pointer-events:none;
      font:11px/1.35 Consolas,ui-monospace,monospace;color:#d4d4d8;
      background:rgba(9,9,11,.78);border:1px solid #27272a;padding:4px 7px;white-space:pre}
    #cc-menu{display:none;position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);
      z-index:1000000;width:310px;background:#09090b;color:#e4e4e7;
      border:1px solid #27272a;padding:12px 14px;font:12px/1.4 Consolas,ui-monospace,monospace}
    #cc-menu .cc-hd{display:flex;justify-content:space-between;align-items:baseline;
      border-bottom:1px solid #27272a;padding-bottom:6px;margin-bottom:8px}
    #cc-menu .cc-hd b{font-size:12px;color:#fafafa}
    #cc-menu .cc-hd span{font-size:10px;color:#71717a}
    #cc-menu .cc-row{display:flex;justify-content:space-between;align-items:center;
      padding:4px 0;cursor:pointer}
    #cc-menu .cc-row small{color:#71717a;font-size:10px;margin-left:6px}
    #cc-menu input[type=checkbox]{accent-color:#e4e4e7;cursor:pointer}
    #cc-menu select{background:#18181b;color:#e4e4e7;border:1px solid #27272a;
      font:11px Consolas,monospace;padding:2px 6px}
    #cc-note{display:none;margin-top:8px;padding:4px 6px;border:1px solid #3f3f46;
      background:#18181b;color:#a1a1aa;font-size:10.5px}
    #cc-menu .cc-ft{display:flex;gap:6px;margin-top:10px}
    #cc-menu button{flex:1;background:#18181b;color:#e4e4e7;border:1px solid #3f3f46;
      padding:5px;font:11px Consolas,monospace;cursor:pointer}
    #cc-menu button:hover{background:#27272a}
    #cc-loader{position:fixed;inset:0;z-index:999990;background:#333333;display:flex;
      flex-direction:column;gap:12px;align-items:center;justify-content:center;pointer-events:none;
      opacity:0;visibility:hidden;transition:opacity .12s ease,visibility .12s ease}
    #cc-loader.on{opacity:1;visibility:visible}
    #cc-loader i{width:28px;height:28px;border:2px solid rgba(255,255,255,.14);
      border-top-color:rgba(255,255,255,.78);border-radius:50%;animation:cc-spin .7s linear infinite}
    #cc-loader span{font:12px Consolas,ui-monospace,monospace;color:rgba(255,255,255,.55);letter-spacing:.4px}
    @keyframes cc-spin{to{transform:rotate(360deg)}}
  `;

  const TOGGLES = [
    ["cc-webgl2", "webgl2_shim", "webgl2-sdf", "reload"],
    ["cc-pred", "pred_fixes", "native pred fixes", "reload"],
    ["cc-uncap", "uncapped_fps", "uncapped fps", "restart"],
    ["cc-rawmouse", "raw_mouse_events", "no input resample", "restart"],
    ["cc-throttle", "disable_throttling", "no bg throttle", "restart"],
    ["cc-hud-chk", "show_hud", "hud", ""],
  ];

  let hudEl = null;
  let menuEl = null;
  let loaderEl = null;
  let pendingLoading = false;

  window.__CENT_SET_LOADING = (active) => {
    pendingLoading = Boolean(active);
    if (loaderEl) loaderEl.classList.toggle("on", pendingLoading);
  };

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
    document.body.appendChild(hudEl);

    menuEl = document.createElement("div");
    menuEl.id = "cc-menu";
    menuEl.innerHTML =
      `<div class="cc-hd"><b>cent-client</b><span>F8 bench · F9 menu · F11 fs</span></div>` +
      TOGGLES.map(
        ([id, key, label, tag]) =>
          `<label class="cc-row"><span>${label}${tag ? `<small>(${tag})</small>` : ""}</span>` +
          `<input type="checkbox" id="${id}" ${cfg[key] ? "checked" : ""}></label>`
      ).join("") +
      `<div class="cc-row"><span>fps cap</span>` +
      `<select id="cc-fpscap"><option value="0">uncapped</option><option value="1000">1000</option>` +
      `<option value="500">500</option><option value="360">360</option><option value="240">240</option>` +
      `<option value="144">144</option></select></div>` +
      `<div class="cc-row"><span>angle<small>(restart)</small></span>` +
      `<select id="cc-angle"><option value="d3d11">d3d11</option><option value="d3d11on12">d3d11on12</option>` +
      `<option value="vulkan">vulkan</option><option value="gl">gl</option></select></div>` +
      `<div id="cc-note"></div>` +
      `<div class="cc-ft"><button id="cc-reload">reload</button><button id="cc-close">close</button></div>`;
    document.body.appendChild(menuEl);

    const noteEl = document.getElementById("cc-note");
    const angleEl = document.getElementById("cc-angle");
    const capEl = document.getElementById("cc-fpscap");
    angleEl.value = cfg.angle_backend || "d3d11";
    capEl.value = String(cfg.fps_cap ?? 1000);
    capEl.onchange = () => {
      cfg.fps_cap = Number(capEl.value) || 0;
      saveConfig();
    };

    for (const [id, key, , tag] of TOGGLES) {
      document.getElementById(id).onchange = (e) => {
        cfg[key] = e.target.checked;
        saveConfig();
        if (key === "show_hud") {
          hudEl.style.display = cfg.show_hud ? "block" : "none";
          if (cfg.show_hud && !window.__CENT_GL_STATS?.active) startRafCounter();
        }
        if (tag) {
          noteEl.textContent = tag === "reload" ? "reload page to apply" : "restart client to apply";
          noteEl.style.display = "block";
        }
      };
    }

    angleEl.onchange = () => {
      cfg.angle_backend = angleEl.value;
      saveConfig();
      noteEl.textContent = "restart client to apply";
      noteEl.style.display = "block";
    };

    document.getElementById("cc-reload").onclick = () => location.reload();
    document.getElementById("cc-close").onclick = () => (menuEl.style.display = "none");

    if (cfg.show_hud && !window.__CENT_GL_STATS?.active) startRafCounter();

    setInterval(() => {
      if (!cfg.show_hud) return;
      const g = window.__CENT_GL_STATS;
      if (g?.active) {
        hudEl.textContent =
          `gl2 ${g.fps}fps ${g.frameMs.toFixed(1)}ms | dc:${g.drawCalls} sdf:${g.sdfInstances} tri:${g.polyTris} tex:${g.texQuads} fb:${g.fallbackDraws}`;
      } else {
        startRafCounter();
        hudEl.textContent = `2d ${rafFps}fps`;
      }
    }, 250);
  }

  let benchRec = false;
  let benchLast = 0;
  let benchStart = 0;
  let benchDts = [];
  let benchDc = 0;
  let benchDcN = 0;
  let benchEl = null;

  function ensureBenchEl() {
    if (benchEl) return benchEl;
    benchEl = document.createElement("div");
    benchEl.style.cssText =
      "position:fixed;bottom:10px;left:10px;z-index:1000001;background:#09090b;" +
      "color:#e4e4e7;border:1px solid #27272a;padding:6px 9px;" +
      "font:11px/1.4 Consolas,ui-monospace,monospace;white-space:pre;display:none;";
    document.body.appendChild(benchEl);
    return benchEl;
  }

  function benchLoop(now) {
    if (!benchRec) return;
    if (benchLast > 0) {
      const dt = now - benchLast;
      if (dt > 0 && dt < 2000) benchDts.push(dt);
      const g = window.__CENT_GL_STATS;
      if (g?.active) { benchDc += g.drawCalls; benchDcN++; }
    }
    benchLast = now;
    if ((benchDts.length & 15) === 0 && benchEl) {
      const sec = ((now - benchStart) / 1000).toFixed(1);
      const cur = benchDts.length ? Math.round(1000 / benchDts[benchDts.length - 1]) : 0;
      benchEl.textContent = `BENCH REC ${sec}s | ${benchDts.length} frames | ~${cur} fps  (F8 stop)`;
    }
    requestAnimationFrame(benchLoop);
  }

  function toggleBench() {
    const el = ensureBenchEl();
    el.style.display = "block";
    if (!benchRec) {
      benchDts = []; benchDc = 0; benchDcN = 0; benchLast = 0;
      benchStart = performance.now();
      benchRec = true;
      el.textContent = "BENCH REC 0.0s (F8 stop)";
      requestAnimationFrame(benchLoop);
      return;
    }
    benchRec = false;
    if (benchDts.length < 10) { el.textContent = "BENCH: too few frames"; return; }
    const s = benchDts.slice().sort((a, b) => a - b);
    const pct = (p) => s[Math.min(s.length - 1, Math.floor(s.length * p))];
    const total = benchDts.reduce((a, b) => a + b, 0);
    const avgMs = total / benchDts.length;
    const medMs = pct(0.5);
    const p95Ms = pct(0.95);
    const p99Ms = pct(0.99);
    const maxMs = s[s.length - 1];
    const avgFps = 1000 / avgMs;
    const low1Fps = 1000 / p99Ms;
    const stutters = benchDts.filter((d) => d > medMs * 2).length;
    const env = window.__CENT_GL_STATS?.active ? "CentClient (WebGL2-SDF)" : "CentClient (Canvas2D)";
    const avgDc = benchDcN > 0 ? (benchDc / benchDcN).toFixed(1) : "-";
    const md = `| ${env} | ${avgFps.toFixed(1)} | ${low1Fps.toFixed(1)} | ${avgMs.toFixed(2)} ms | ${p99Ms.toFixed(2)} ms | ${maxMs.toFixed(1)} ms | ${stutters} | ${avgDc} |`;
    el.textContent =
      `${env} (${(total / 1000).toFixed(1)}s, ${benchDts.length} frames)\n` +
      `avg: ${avgFps.toFixed(1)} fps (${avgMs.toFixed(2)}ms) | 1% low: ${low1Fps.toFixed(1)} fps (${p99Ms.toFixed(2)}ms)\n` +
      `p95: ${p95Ms.toFixed(2)}ms | max: ${maxMs.toFixed(1)}ms | stutters(>2x): ${stutters} | dc: ${avgDc}\n` +
      `[copied markdown row — F8 to record again]`;
    console.log("[evades-bench]\n" + md);
    try { navigator.clipboard.writeText(md); } catch (_) {}
  }

  window.addEventListener("keydown", (e) => {
    if (e.key === "F8") {
      e.preventDefault();
      e.stopPropagation();
      toggleBench();
    } else if (e.key === "F9") {
      e.preventDefault();
      e.stopPropagation();
      if (menuEl) menuEl.style.display = menuEl.style.display === "none" ? "block" : "none";
    } else if (e.key === "F11") {
      e.preventDefault();
      e.stopPropagation();
      cfg.fullscreen = !cfg.fullscreen;
      saveConfig();
      postIpc({ action: "set_fullscreen", value: cfg.fullscreen });
    }
  }, true);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount);
  } else {
    mount();
  }
})();
