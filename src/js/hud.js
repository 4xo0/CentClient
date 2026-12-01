(() => {
  "use strict";

  const cfg = window.__TIGHT_CONFIG || {};

  function postIpc(msg) {
    try {
      window.ipc?.postMessage(JSON.stringify(msg));
    } catch (_) {}
  }

  function saveConfig() {
    try {
      localStorage.setItem("tight_config_override", JSON.stringify(cfg));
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
      if (!cfg.show_hud || window.__TIGHT_GL_STATS?.active) {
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
    #tc-hud{position:fixed;top:8px;left:8px;z-index:999998;pointer-events:none;
      font:11px/1.35 Consolas,ui-monospace,monospace;color:#d4d4d8;
      background:rgba(9,9,11,.78);border:1px solid #27272a;padding:4px 7px;white-space:pre}
    #tc-menu{display:none;position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);
      z-index:1000000;width:310px;background:#09090b;color:#e4e4e7;
      border:1px solid #27272a;padding:12px 14px;font:12px/1.4 Consolas,ui-monospace,monospace}
    #tc-menu .tc-hd{display:flex;justify-content:space-between;align-items:baseline;
      border-bottom:1px solid #27272a;padding-bottom:6px;margin-bottom:8px}
    #tc-menu .tc-hd b{font-size:12px;color:#fafafa}
    #tc-menu .tc-hd span{font-size:10px;color:#71717a}
    #tc-menu .tc-row{display:flex;justify-content:space-between;align-items:center;
      padding:4px 0;cursor:pointer}
    #tc-menu .tc-row small{color:#71717a;font-size:10px;margin-left:6px}
    #tc-menu input[type=checkbox]{accent-color:#e4e4e7;cursor:pointer}
    #tc-menu select{background:#18181b;color:#e4e4e7;border:1px solid #27272a;
      font:11px Consolas,monospace;padding:2px 6px}
    #tc-note{display:none;margin-top:8px;padding:4px 6px;border:1px solid #3f3f46;
      background:#18181b;color:#a1a1aa;font-size:10.5px}
    #tc-menu .tc-ft{display:flex;gap:6px;margin-top:10px}
    #tc-menu button{flex:1;background:#18181b;color:#e4e4e7;border:1px solid #3f3f46;
      padding:5px;font:11px Consolas,monospace;cursor:pointer}
    #tc-menu button:hover{background:#27272a}
  `;

  const TOGGLES = [
    ["tc-webgl2", "webgl2_shim", "webgl2-sdf", "reload"],
    ["tc-pred", "pred_fixes", "native pred fixes", "reload"],
    ["tc-uncap", "uncapped_fps", "uncapped fps", "restart"],
    ["tc-rawmouse", "raw_mouse_events", "no input resample", "restart"],
    ["tc-throttle", "disable_throttling", "no bg throttle", "restart"],
    ["tc-hud-chk", "show_hud", "hud", ""],
  ];

  let hudEl = null;
  let menuEl = null;

  function mount() {
    if (!document.body || hudEl) return;

    const style = document.createElement("style");
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);

    hudEl = document.createElement("div");
    hudEl.id = "tc-hud";
    hudEl.style.display = cfg.show_hud ? "block" : "none";
    document.body.appendChild(hudEl);

    menuEl = document.createElement("div");
    menuEl.id = "tc-menu";
    menuEl.innerHTML =
      `<div class="tc-hd"><b>tight-client</b><span>F9 menu · F11 fs</span></div>` +
      TOGGLES.map(
        ([id, key, label, tag]) =>
          `<label class="tc-row"><span>${label}${tag ? `<small>(${tag})</small>` : ""}</span>` +
          `<input type="checkbox" id="${id}" ${cfg[key] ? "checked" : ""}></label>`
      ).join("") +
      `<div class="tc-row"><span>angle<small>(restart)</small></span>` +
      `<select id="tc-angle"><option value="d3d11">d3d11</option><option value="d3d11on12">d3d11on12</option>` +
      `<option value="vulkan">vulkan</option><option value="gl">gl</option></select></div>` +
      `<div id="tc-note"></div>` +
      `<div class="tc-ft"><button id="tc-reload">reload</button><button id="tc-close">close</button></div>`;
    document.body.appendChild(menuEl);

    const noteEl = document.getElementById("tc-note");
    const angleEl = document.getElementById("tc-angle");
    angleEl.value = cfg.angle_backend || "d3d11";

    for (const [id, key, , tag] of TOGGLES) {
      document.getElementById(id).onchange = (e) => {
        cfg[key] = e.target.checked;
        saveConfig();
        if (key === "show_hud") {
          hudEl.style.display = cfg.show_hud ? "block" : "none";
          if (cfg.show_hud && !window.__TIGHT_GL_STATS?.active) startRafCounter();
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

    document.getElementById("tc-reload").onclick = () => location.reload();
    document.getElementById("tc-close").onclick = () => (menuEl.style.display = "none");

    if (cfg.show_hud && !window.__TIGHT_GL_STATS?.active) startRafCounter();

    setInterval(() => {
      if (!cfg.show_hud) return;
      const g = window.__TIGHT_GL_STATS;
      if (g?.active) {
        hudEl.textContent =
          `gl2 ${g.fps}fps ${g.frameMs.toFixed(1)}ms | dc:${g.drawCalls} sdf:${g.sdfInstances} tri:${g.polyTris} tex:${g.texQuads} fb:${g.fallbackDraws}`;
      } else {
        startRafCounter();
        hudEl.textContent = `2d ${rafFps}fps`;
      }
    }, 250);
  }

  window.addEventListener("keydown", (e) => {
    if (e.key === "F9") {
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
