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
  let canvasEl = null;
  let keyFlushPending = false;
  let lastMouseFlush = 0;

  function canFlush(s) {
    return Boolean(s && !s.disconnected && !s.initial && s.self?.entity);
  }

  function scheduleInputFlush(ev) {
    if (keyFlushPending || !gameState) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    // Don't mid-tick flush on upgrade hotkeys (1-6) so commandHistory stays 1:1 with server ticks.
    if (ev && ev.key >= "1" && ev.key <= "6") return;
    keyFlushPending = true;
    queueMicrotask(() => {
      keyFlushPending = false;
      const s = gameState;
      if (!canFlush(s)) return;
      if (s.keys && s.previousKeys && typeof s.keys.difference === "function") {
        if (s.keys.difference(s.previousKeys).length > 0 || s.mouseDown || s.hadMouseDown) {
          try { s.processInputs(); } catch (_) {}
        }
      }
    });
  }

  function onMouseMove(ev) {
    const s = gameState;
    if (!canFlush(s) || !s.mouseDown || s.usingGamepad) return;
    const now = performance.now();
    const tickMs = s.serverTickRate > 0 ? 1000 / s.serverTickRate : 16.67;
    if (now - lastMouseFlush < tickMs) return;

    if (!canvasEl || !canvasEl.isConnected) canvasEl = document.getElementById("canvas");
    const cam = rendererRef?.camera;
    const scale = cam && typeof cam.getScale === "function" ? cam.getScale() : 1;
    if (canvasEl && scale > 0) {
      const rect = canvasEl.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const cx = ((ev.clientX - rect.left) * (canvasEl.width / rect.width)) - canvasEl.width * 0.5;
        const cy = ((ev.clientY - rect.top) * (canvasEl.height / rect.height)) - canvasEl.height * 0.5;
        const nx = Math.round(cx / scale);
        const ny = Math.round(cy / scale);
        if (nx === s.mouseDown.x && ny === s.mouseDown.y) return;
        s.mouseDown = { x: nx, y: ny };
      }
    }

    lastMouseFlush = now;
    try { s.processInputs(); } catch (_) {}
  }

  watch("xpBar", (o) => typeof o.processInputs === "function", (o) => {
    gameState = o;
  });
  window.addEventListener("keydown", scheduleInputFlush, false);
  window.addEventListener("keyup", scheduleInputFlush, false);
  window.addEventListener("mousedown", scheduleInputFlush, false);
  window.addEventListener("mouseup", scheduleInputFlush, false);
  window.addEventListener("mousemove", onMouseMove, { passive: true });

  function hookRenderer(r) {
    if (!r || r.__ccSortPatched || typeof r.sortEntitiesByZIndex !== "function") return;
    r.__ccSortPatched = true;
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
  }

  // Eliminate per-frame `this.renderCanvas.bind(this)` closure allocs and keep render unlocked.
  watch("lastRenderedPacket", (o) => typeof o.renderCanvas === "function", (o) => {
    if (o.__ccUnlock) return;
    o.__ccUnlock = true;
    if (o.renderer) {
      rendererRef = o.renderer;
      hookRenderer(rendererRef);
    }

    const origRender = o.renderCanvas;
    let bound;
    let lastLoading = false;
    let lastFrameMs = 0;
    const wrapped = function () {
      if (!rendererRef && this.renderer) {
        rendererRef = this.renderer;
        hookRenderer(rendererRef);
      }
      const loading = Boolean(!this.state?.selectingHero && this.gameState && !this.gameState.disconnected && this.gameState.initial);
      if (loading !== lastLoading) {
        lastLoading = loading;
        window.__CENT_SET_LOADING?.(loading);
      }
      const cap = Number(cfg.fps_cap) || 0;
      if (cap > 0) {
        const now = performance.now();
        const interval = 1000 / cap;
        if (now - lastFrameMs < interval) {
          window.requestAnimationFrame(bound);
          return;
        }
        lastFrameMs = now - lastFrameMs > interval * 2 ? now : lastFrameMs + interval;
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

  // Ahead (+1 tick) mode + deduplicate mid-tick recordInput entries so rapid start/stop
  // flushes never push 2+ commands for the same server tick into commandHistory.
  watch("commandHistory", (o) => typeof o.getExtrapolateLeadTicks === "function", (zb) => {
    if (zb.__ccAhead) return;
    zb.__ccAhead = true;

    const origLead = zb.getExtrapolateLeadTicks;
    zb.getExtrapolateLeadTicks = function (rttMs, tickMs) {
      const base = origLead.call(this, rttMs, tickMs);
      return this.isEnabled() ? Math.min(base + 1, 120) : base;
    };

    if (typeof zb.recordInput === "function") {
      const origRec = zb.recordInput;
      let lastRecPkt = -1;
      zb.recordInput = function (input, heldKeys) {
        const pkt = gameState ? gameState.packetNumber : -2;
        const prevLen = this.commandHistory.length;
        const res = origRec.call(this, input, heldKeys);
        if (pkt === lastRecPkt && prevLen > 0 && this.commandHistory.length > prevLen) {
          // Same server tick: replace previous entry instead of adding an extra simulated tick.
          const newest = this.commandHistory.pop();
          this.commandHistory[this.commandHistory.length - 1] = newest;
        }
        lastRecPkt = pkt;
        return res;
      };
    }
  });

  // Cap `HM` (native FPS HUD) pingSamples array so it doesn't grow to 1000+ entries & O(N) shift/reduce every frame.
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

  // Patch base Entity.predict: when rAF lands on the exact ms of packet arrival (i === 0),
  // native predict skips updating predictedX/Y and feeds stale coords into applySmoothing.
  // Never touch local player — prepareCanvas() already sets self.predictedX/Y via Ty().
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

  // Patch native smoother (`wg`):
  // - Smooth local player tauMs (80 -> 55ms) and disable 2x jitterWiden rubberbanding.
  // - Clamp frameDt <= 50ms to prevent post-hitch overshoot.
  // - Snap on teleports / ability warps / stationary entity warps.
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
        if (this.tauMs > 55) this.tauMs = 55;
      }

      const dt = Number.isFinite(frameDt) && frameDt > 0 ? Math.min(frameDt, 50) : 16.6667;

      if (Number.isFinite(tx) && Number.isFinite(ty)) {
        const vel = Math.hypot(vx || 0, vy || 0);
        const speed = Math.max(vel, Number.isFinite(minSpeed) ? minSpeed : 0, 1);

        if (Number.isFinite(this.__ccPrevTx) && Number.isFinite(this.__ccPrevTy)) {
          if (Math.hypot(tx - this.__ccPrevTx, ty - this.__ccPrevTy) > Math.max(speed * 3.5, 32)) {
            this.dispX = tx;
            this.dispY = ty;
            this.lastVx = vx || 0;
            this.lastVy = vy || 0;
            this.__ccPrevTx = tx;
            this.__ccPrevTy = ty;
            return { x: tx, y: ty };
          }
        }
        this.__ccPrevTx = tx;
        this.__ccPrevTy = ty;

        // Stationary warp snap is only for enemies (e.g. dripping respawn), never the local player.
        if (!this.__ccIsLocal && vel < 0.05 && Number.isFinite(this.dispX) && Number.isFinite(this.dispY)) {
          if (Math.hypot(tx - this.dispX, ty - this.dispY) > Math.max((minSpeed || 0) * 2, 16)) {
            this.dispX = tx;
            this.dispY = ty;
            this.lastVx = 0;
            this.lastVy = 0;
            return { x: tx, y: ty };
          }
        }
      }

      return origApply.call(this, tx, ty, vx, vy, dt, minSpeed, decel);
    };
  });

  const origWarn = console.warn;
  console.warn = function (...args) {
    if (typeof args[0] === "string" && args[0].startsWith("[pred]")) return;
    return origWarn.apply(this, args);
  };
})();
