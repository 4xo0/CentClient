// Surgical fixes for Evades' native client-side prediction.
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

  // 1. Flush keyboard state changes immediately instead of waiting for the next packet.
  let gameState = null;
  let flushPending = false;

  function scheduleKeyFlush() {
    if (flushPending || !gameState) return;
    flushPending = true;
    queueMicrotask(() => {
      flushPending = false;
      const s = gameState;
      if (!s || s.disconnected || s.initial || !s.self?.entity) return;
      if (!s.keys || !s.previousKeys || typeof s.keys.difference !== "function") return;
      if (s.keys.difference(s.previousKeys).length > 0) {
        try { s.processInputs(); } catch (_) {}
      }
    });
  }

  watch("xpBar", (o) => typeof o.processInputs === "function", (o) => {
    gameState = o;
  });
  window.addEventListener("keydown", scheduleKeyFlush, false);
  window.addEventListener("keyup", scheduleKeyFlush, false);

  // 2. Keep renderCanvas() unlocked so native prediction/smoothing runs every rAF.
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

  // 3. Patch native smoother (`wg.prototype.apply`):
  //    - Clamp frameDt <= 50ms so hitches/alt-tab don't launch predicted pos off-screen.
  //    - Snap immediately on sudden target warps (teleporters/abilities) instead of gliding.
  //    - Snap stationary entities that warp instead of drifting.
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
      const dt = Number.isFinite(frameDt) && frameDt > 0 ? Math.min(frameDt, 50) : 16.6667;

      if (Number.isFinite(tx) && Number.isFinite(ty)) {
        const vel = Math.hypot(vx || 0, vy || 0);
        const speed = Math.max(vel, Number.isFinite(minSpeed) ? minSpeed : 0, 1);

        if (Number.isFinite(this.__tcPrevTx) && Number.isFinite(this.__tcPrevTy)) {
          const jump = Math.hypot(tx - this.__tcPrevTx, ty - this.__tcPrevTy);
          if (jump > Math.max(speed * 3.5, 32)) {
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

  // 4. Drop noisy `[pred]` console warnings during reconcile spikes.
  const origWarn = console.warn;
  console.warn = function (...args) {
    if (typeof args[0] === "string" && args[0].startsWith("[pred]")) return;
    return origWarn.apply(this, args);
  };
})();
