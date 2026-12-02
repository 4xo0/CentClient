(() => {
  "use strict";

  const cfg = window.__CENT_CONFIG || {};
  if (cfg.pred_fixes === false) return;

  function watch(prop, accept, onCapture) {
    Object.defineProperty(Object.prototype, prop, {
      configurable: true,
      get() {
        return undefined;
      },
      set(val) {
        Object.defineProperty(this, prop, {
          value: val,
          writable: true,
          enumerable: true,
          configurable: true,
        });
        if (accept(this, val)) {
          try { delete Object.prototype[prop]; } catch (_) {}
          onCapture(this, val);
        }
      },
    });
  }

  let gameState = null;
  let rendererRef = null;
  let keyFlushPending = false;

  function canFlush(s) {
    return Boolean(s && !s.disconnected && !s.initial && s.self?.entity);
  }

  function scheduleInputFlush(ev) {
    if (keyFlushPending || !gameState) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    if (ev && ev.key >= "1" && ev.key <= "6") return;
    keyFlushPending = true;
    queueMicrotask(() => {
      keyFlushPending = false;
      const s = gameState;
      if (!canFlush(s)) return;
      if (s.keys && s.previousKeys && typeof s.keys.difference === "function") {
        if (s.keys.difference(s.previousKeys).length > 0) {
          window.__CC_CLEAR_PHASE?.();
          try { s.processInputs(); } catch (_) {}
        }
      }
    });
  }

  watch("xpBar", (o) => typeof o.processInputs === "function", (o) => {
    gameState = o;
  });
  window.addEventListener("keydown", scheduleInputFlush, false);
  window.addEventListener("keyup", scheduleInputFlush, false);

  let lastBypassState = false;
  window.__CC_SET_BYPASS = (enabled) => {
    const next = Boolean(enabled);
    if (next === lastBypassState) return;
    lastBypassState = next;
    try {
      window.ipc?.postMessage(JSON.stringify({ action: "mouse_bypass", enabled: next }));
    } catch (_) {}
  };
  window.addEventListener("blur", () => window.__CC_SET_BYPASS(false));
  if (window.chrome?.webview?.addEventListener) {
    window.chrome.webview.addEventListener("message", (ev) => {
      const d = ev.data;
      if (typeof d !== "string" || d.charCodeAt(0) !== 109 || d.charCodeAt(1) !== 58) return;
      const comma = d.indexOf(",", 2);
      if (comma <= 2) return;
      const dpr = window.devicePixelRatio || 1;
      const cx = +d.slice(2, comma) / dpr;
      const cy = +d.slice(comma + 1) / dpr;
      window.__CC_DIRECT_MOUSE?.(cx, cy);
      const p = window.__CENT_PROF;
      if (p) {
        p.dmCount++;
        p.lastMoveMs = performance.now();
      }
    });
  }

  let canvasHooked = false;
  function hookCanvasInput(c) {
    if (canvasHooked || !c) return;
    canvasHooked = true;
    const p = window.__CENT_PROF;
    c.addEventListener("pointermove", (e) => {
      e.stopPropagation();
      if (p) {
        p.pmCount++;
        p.lastMoveMs = performance.now();
      }
    }, { capture: true, passive: true });
    c.addEventListener("mousemove", () => {
      if (p) {
        p.mmCount++;
        p.mmThisFrame++;
        p.lastMoveMs = performance.now();
      }
    }, { capture: true, passive: true });
  }

  function hookRenderer(r) {
    if (!r || r.__ccSortPatched || typeof r.sortEntitiesByZIndex !== "function") return;
    r.__ccSortPatched = true;
    if (r.context && r.context.canvas) hookCanvasInput(r.context.canvas);
    const origSort = r.sortEntitiesByZIndex;
    let cachedPkt = -1;
    let cachedLen = -1;
    let cachedOut = null;
    r.sortEntitiesByZIndex = function (list) {
      const pkt = gameState ? gameState.packetNumber : -2;
      if (cachedOut && pkt === cachedPkt && list.length === cachedLen) {
        return cachedOut;
      }
      cachedPkt = pkt;
      cachedLen = list.length;
      cachedOut = origSort.call(this, list);
      return cachedOut;
    };
    const p = window.__CENT_PROF;
    if (p) {
      if (typeof r.prepareCanvas === "function") {
        const origPrep = r.prepareCanvas;
        r.prepareCanvas = function (s) {
          const t0 = performance.now();
          const res = origPrep.call(this, s);
          p.prepMs = performance.now() - t0;
          p.mouseDown = Boolean(s && s.mouseDown);
          return res;
        };
      }
      if (typeof r.renderArea === "function") {
        const origArea = r.renderArea;
        r.renderArea = function (s) {
          const t0 = performance.now();
          const res = origArea.call(this, s);
          p.areaMs = performance.now() - t0;
          return res;
        };
      }
      if (typeof r.renderSortedEntities === "function") {
        const origEnt = r.renderSortedEntities;
        r.renderSortedEntities = function (s) {
          const t0 = performance.now();
          const res = origEnt.call(this, s);
          p.entMs = performance.now() - t0;
          return res;
        };
      }
      if (typeof r.renderHUD === "function") {
        const origHud = r.renderHUD;
        r.renderHUD = function (s) {
          const t0 = performance.now();
          const res = origHud.call(this, s);
          p.hudMs = performance.now() - t0;
          return res;
        };
      }
    }
  }

  watch("lastRenderedPacket", (o) => typeof o.renderCanvas === "function", (o) => {
    if (o.__ccUnlock) return;
    o.__ccUnlock = true;
    if (o.renderer) {
      rendererRef = o.renderer;
      if (rendererRef.camera) window.__CC_CAMERA = rendererRef.camera;
      hookRenderer(rendererRef);
    }

    const origRender = o.renderCanvas;
    const origRaf = window.requestAnimationFrame.bind(window);
    let suppressRaf = false;
    window.requestAnimationFrame = function (cb) {
      if (suppressRaf && cb === bound) return 0;
      return origRaf(cb);
    };
    let bound;
    let lastLoading = false;
    let lastFrameMs = 0;
    let yieldPort = null;
    if (typeof MessageChannel === "function") {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => bound();
      yieldPort = ch.port2;
    }
    function scheduleCapped(rem) {
      if (rem >= 1.8) {
        setTimeout(bound, Math.floor(rem - 0.8));
      } else if (yieldPort) {
        yieldPort.postMessage(null);
      } else {
        setTimeout(bound, 0);
      }
    }
    const wrapped = function () {
      if (!rendererRef && this.renderer) {
        rendererRef = this.renderer;
        hookRenderer(rendererRef);
      }
      if (rendererRef && rendererRef.camera) {
        window.__CC_CAMERA = rendererRef.camera;
      }
      const loading = Boolean(!this.state?.selectingHero && this.gameState && !this.gameState.disconnected && this.gameState.initial);
      if (loading !== lastLoading) {
        lastLoading = loading;
        window.__CENT_SET_LOADING?.(loading);
      }
      const cap = Number(cfg.fps_cap) || 0;
      if (cap > 0) {
        const interval = 1000 / cap;
        const now = performance.now();
        const target = lastFrameMs + interval;
        const rem = target - now;
        if (rem > 0.35) {
          scheduleCapped(rem);
          return;
        }
        lastFrameMs = now - lastFrameMs > interval * 2 ? now : target;
        if (!this.gameState || (!this.gameState.disconnected && !this.gameState.initial)) {
          this.lastRenderedPacket = -1;
        }
        suppressRaf = true;
        try {
          origRender.call(this);
        } finally {
          suppressRaf = false;
        }
        const nextRem = (lastFrameMs + interval) - performance.now();
        scheduleCapped(nextRem > 0 ? nextRem : 0);
        return;
      }
      if (!this.gameState || (!this.gameState.disconnected && !this.gameState.initial)) {
        this.lastRenderedPacket = -1;
      }
      return origRender.call(this);
    };
    bound = wrapped.bind(o);
    wrapped.bind = () => bound;
    o.renderCanvas = wrapped;
  });

  watch("pingSamples", (o) => typeof o.render === "function" && Array.isArray(o.frameIntervals), (o) => {
    if (o.__ccHmPatched) return;
    o.__ccHmPatched = true;
    const origHmRender = o.render;
    o.render = function (ctx, cam, state) {
      if (this.pingSamples.length > 16) {
        this.pingSamples.splice(0, this.pingSamples.length - 16);
      }
      return origHmRender.call(this, ctx, cam, state);
    };
  });

  watch("predictedX", (o) => !o.isLocalPlayer && typeof o.predict === "function" && typeof o.applySmoothing === "function", (inst) => {
    let proto = Object.getPrototypeOf(inst);
    while (proto && !Object.prototype.hasOwnProperty.call(proto, "predict")) {
      proto = Object.getPrototypeOf(proto);
    }
    if (!proto || proto.__ccPredPatched) return;
    proto.__ccPredPatched = true;
    const origPredict = proto.predict;
    proto.predict = function (state) {
      if (!this.isLocalPlayer && Number.isFinite(this.x) && Number.isFinite(this.y)) {
        this.predictedX = this.x;
        this.predictedY = this.y;
      }
      return origPredict.call(this, state);
    };
  });

  watch("lastVx", (o) => typeof o.apply === "function" && typeof o.reset === "function", (inst) => {
    const proto = Object.getPrototypeOf(inst);
    if (!proto || proto.__ccPatched) return;
    proto.__ccPatched = true;

    const origApply = proto.apply;
    const origReset = proto.reset;

    proto.reset = function () {
      this.__ccPrevTx = undefined;
      this.__ccPrevTy = undefined;
      return origReset.apply(this, arguments);
    };

    proto.apply = function (tx, ty, vx, vy, frameDt, minSpeed, decel) {
      if (this.jitterWiden) {
        this.__ccIsLocal = true;
        this.jitterWiden = false;
        if (this.tauMs > 45) this.tauMs = 45;
      }

      const dt = Number.isFinite(frameDt) && frameDt > 0 ? Math.min(frameDt, 50) : 16.6667;

      if (Number.isFinite(tx) && Number.isFinite(ty)) {
        const vel = Math.hypot(vx || 0, vy || 0);
        const speed = Math.max(vel, Number.isFinite(minSpeed) ? minSpeed : 0, 1);

        if (!this.__ccIsLocal && Number.isFinite(this.__ccPrevTx) && Number.isFinite(this.__ccPrevTy)) {
          if (Math.hypot(tx - this.__ccPrevTx, ty - this.__ccPrevTy) > Math.max(speed * 3.5, 32)) {
            this.dispX = tx;
            this.dispY = ty;
            this.lastVx = vx || 0;
            this.lastVy = vy || 0;
            this.__ccPrevTx = tx;
            this.__ccPrevTy = ty;
            const out = this._ccOut || (this._ccOut = { x: 0, y: 0 });
            out.x = tx;
            out.y = ty;
            return out;
          }
        }
        this.__ccPrevTx = tx;
        this.__ccPrevTy = ty;

        if (!this.__ccIsLocal && vel < 0.05 && Number.isFinite(this.dispX) && Number.isFinite(this.dispY)) {
          if (Math.hypot(tx - this.dispX, ty - this.dispY) > Math.max((minSpeed || 0) * 2, 16)) {
            this.dispX = tx;
            this.dispY = ty;
            this.lastVx = 0;
            this.lastVy = 0;
            const out = this._ccOut || (this._ccOut = { x: 0, y: 0 });
            out.x = tx;
            out.y = ty;
            return out;
          }
        }
      }

      return origApply.call(this, tx, ty, vx, vy, dt, minSpeed, this.__ccIsLocal ? false : decel);
    };
  });

  const origWarn = console.warn;
  console.warn = function (...args) {
    if (typeof args[0] === "string" && args[0].startsWith("[pred]")) return;
    return origWarn.apply(this, args);
  };
})();
