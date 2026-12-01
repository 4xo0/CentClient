(() => {
  "use strict";

  const cfg = window.__TIGHT_CONFIG || {};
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

  // Flush keyboard & active mouse input changes immediately instead of waiting for next packet.
  let gameState = null;
  let keyFlushPending = false;
  let mouseFlushPending = false;

  function scheduleKeyFlush() {
    if (keyFlushPending || !gameState) return;
    keyFlushPending = true;
    queueMicrotask(() => {
      keyFlushPending = false;
      const s = gameState;
      if (!s || s.disconnected || s.initial || !s.self?.entity) return;
      if (!s.keys || !s.previousKeys || typeof s.keys.difference !== "function") return;
      if (s.keys.difference(s.previousKeys).length > 0) {
        try { s.processInputs(); } catch (_) {}
      }
    });
  }

  function scheduleMouseFlush() {
    if (mouseFlushPending || !gameState || !gameState.mouseDown) return;
    mouseFlushPending = true;
    requestAnimationFrame(() => {
      mouseFlushPending = false;
      const s = gameState;
      if (!s || s.disconnected || s.initial || !s.mouseDown || !s.self?.entity) return;
      try { s.processInputs(); } catch (_) {}
    });
  }

  watch("xpBar", (o) => typeof o.processInputs === "function", (o) => {
    gameState = o;
  });
  window.addEventListener("keydown", scheduleKeyFlush, false);
  window.addEventListener("keyup", scheduleKeyFlush, false);
  window.addEventListener("mousemove", scheduleMouseFlush, { passive: true });

  // Keep renderCanvas() running every rAF instead of skipping between packets.
  watch("lastRenderedPacket", (o) => typeof o.renderCanvas === "function", (o) => {
    if (o.__tcUnlock) return;
    o.__tcUnlock = true;
    const loop = () => {
      if (!o.gameState || (!o.gameState.disconnected && !o.gameState.initial)) {
        o.lastRenderedPacket = -1;
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });

  // Patch native Entity.predict: when rAF lands on the exact ms of packet arrival (i === 0),
  // native predict skips updating predictedX/Y and feeds stale coords into applySmoothing.
  watch("predictedX", (o) => typeof o.predict === "function" && typeof o.applySmoothing === "function", (inst) => {
    let proto = Object.getPrototypeOf(inst);
    while (proto && !Object.prototype.hasOwnProperty.call(proto, "predict")) {
      proto = Object.getPrototypeOf(proto);
    }
    if (!proto || proto.__tcPredPatched) return;
    proto.__tcPredPatched = true;
    const origPredict = proto.predict;
    proto.predict = function (state) {
      if (Number.isFinite(this.x) && Number.isFinite(this.y)) {
        this.predictedX = this.x;
        this.predictedY = this.y;
      }
      return origPredict.call(this, state);
    };
  });

  // Patch native smoother (`wg`):
  // - Tighten local player tauMs (80 -> 35ms) and disable 2x jitterWiden rubberbanding.
  // - Clamp frameDt <= 50ms to prevent post-hitch overshoot.
  // - Snap on teleports / ability warps / stationary entity warps.
  watch("lastVx", (o) => typeof o.apply === "function" && typeof o.reset === "function", (inst) => {
    const proto = Object.getPrototypeOf(inst);
    if (!proto || proto.__tcPatched) return;
    proto.__tcPatched = true;

    const origApply = proto.apply;
    const origReset = proto.reset;

    proto.reset = function () {
      this.__tcPrevTx = undefined;
      this.__tcPrevTy = undefined;
      return origReset.apply(this, arguments);
    };

    proto.apply = function (tx, ty, vx, vy, frameDt, minSpeed, decel) {
      if (this.jitterWiden) {
        this.jitterWiden = false;
        if (this.tauMs > 35) this.tauMs = 35;
      }

      const dt = Number.isFinite(frameDt) && frameDt > 0 ? Math.min(frameDt, 50) : 16.6667;

      if (Number.isFinite(tx) && Number.isFinite(ty)) {
        const vel = Math.hypot(vx || 0, vy || 0);
        const speed = Math.max(vel, Number.isFinite(minSpeed) ? minSpeed : 0, 1);

        if (Number.isFinite(this.__tcPrevTx) && Number.isFinite(this.__tcPrevTy)) {
          if (Math.hypot(tx - this.__tcPrevTx, ty - this.__tcPrevTy) > Math.max(speed * 3.5, 32)) {
            this.dispX = tx;
            this.dispY = ty;
            this.lastVx = vx || 0;
            this.lastVy = vy || 0;
            this.__tcPrevTx = tx;
            this.__tcPrevTy = ty;
            return { x: tx, y: ty };
          }
        }
        this.__tcPrevTx = tx;
        this.__tcPrevTy = ty;

        if (vel < 0.05 && Number.isFinite(this.dispX) && Number.isFinite(this.dispY)) {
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
