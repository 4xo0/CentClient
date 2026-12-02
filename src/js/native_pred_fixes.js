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

  const FR_N = 16;
  const diag = {
    frIdx: 0,
    frCnt: 0,
    frT: new Float64Array(FR_N),
    frDt: new Float64Array(FR_N),
    frRen: new Float64Array(FR_N),
    frPrep: new Float64Array(FR_N),
    frArea: new Float64Array(FR_N),
    frEnt: new Float64Array(FR_N),
    frHud: new Float64Array(FR_N),
    frPkt: new Float64Array(FR_N),
    frPx: new Float64Array(FR_N),
    frPy: new Float64Array(FR_N),
    frSx: new Float64Array(FR_N),
    frSy: new Float64Array(FR_N),
    lastFrMs: 0,
    lastPkt: -1,
    lastPktMs: 0,
    lastPredX: NaN,
    lastPredY: NaN,
    onPktFrame: false,
    pktCount: 0,
    pktDtSum: 0,
    pktDtMax: 0,
    snaps8: 0,
    snaps20: 0,
    maxJumpPx: 0,
    spikeCount: 0,
    maxDtMs: 0,
    maxRenMs: 0,
    pkts: [],
    snaps: [],
    spikes: [],
  };

  function pushRing(arr, line, max) {
    arr.push(line);
    if (arr.length > max) arr.shift();
  }

  window.__CENT_DIAG = {
    format() {
      const avgPkt = diag.pktCount > 0 ? (diag.pktDtSum / diag.pktCount).toFixed(2) : "0";
      const lines = [
        `=== Prediction Log ===`,
        `summary: feel=${cfg.input_feel || "raw"} pkts=${diag.pktCount} pktDtAvg=${avgPkt}ms pktDtMax=${diag.pktDtMax.toFixed(1)}ms snaps(>8px)=${diag.snaps8} snaps(>20px)=${diag.snaps20} maxJump=${diag.maxJumpPx.toFixed(1)}px`,
        `pred snaps (${diag.snaps.length}):${diag.snaps.length ? "\n  " + diag.snaps.join("\n  ") : " none"}`,
        `recent packets (${diag.pkts.length}):${diag.pkts.length ? "\n  " + diag.pkts.join("\n  ") : " none"}`,
        `=== Render Log ===`,
        `summary: spikes(>4ms dt or >2.5ms ren)=${diag.spikeCount} maxDt=${diag.maxDtMs.toFixed(2)}ms maxRen=${diag.maxRenMs.toFixed(2)}ms`,
        `render spikes (${diag.spikes.length}):${diag.spikes.length ? "\n  " + diag.spikes.join("\n  ") : " none"}`,
      ];
      const fLines = [];
      const n = Math.min(diag.frCnt, FR_N);
      const start = (diag.frIdx - n + FR_N) % FR_N;
      for (let i = 0; i < n; i++) {
        const k = (start + i) % FR_N;
        fLines.push(
          `t=${diag.frT[k].toFixed(1)} pkt=${diag.frPkt[k]} dt=${diag.frDt[k].toFixed(2)}ms ren=${diag.frRen[k].toFixed(2)}ms [p=${diag.frPrep[k].toFixed(2)} a=${diag.frArea[k].toFixed(2)} e=${diag.frEnt[k].toFixed(2)} h=${diag.frHud[k].toFixed(2)}] pred=(${diag.frPx[k].toFixed(1)},${diag.frPy[k].toFixed(1)}) srv=(${diag.frSx[k].toFixed(1)},${diag.frSy[k].toFixed(1)})`
        );
      }
      lines.push(`last ${n} frames:${fLines.length ? "\n  " + fLines.join("\n  ") : " none"}`);
      return lines.join("\n");
    },
  };

  watch("xpBar", (o) => typeof o.processInputs === "function", (o) => {
    gameState = o;
  });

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
    let curPrep = 0, curArea = 0, curEnt = 0, curHud = 0, frStart = 0;
    if (typeof r.prepareCanvas === "function") {
      const origPrep = r.prepareCanvas;
      r.prepareCanvas = function (s) {
        const t0 = performance.now();
        frStart = t0;
        const pkt = s ? s.packetNumber : -1;
        diag.onPktFrame = pkt !== diag.lastPkt && pkt > 0;
        const res = origPrep.call(this, s);
        const dtPrep = performance.now() - t0;
        curPrep = dtPrep;
        if (p) {
          p.prepMs = dtPrep;
          p.mouseDown = Boolean(s && s.mouseDown);
        }
        if (s && s.self && s.self.entity && s.latestServerSelfEntity) {
          const se = s.self.entity;
          const srv = s.latestServerSelfEntity;
          const px = se.predictedX !== undefined ? se.predictedX : se.x;
          const py = se.predictedY !== undefined ? se.predictedY : se.y;
          if (diag.onPktFrame) {
            const pktDt = diag.lastPktMs > 0 ? t0 - diag.lastPktMs : 0;
            if (pktDt > 0 && pktDt < 500) {
              diag.pktCount++;
              diag.pktDtSum += pktDt;
              if (pktDt > diag.pktDtMax) diag.pktDtMax = pktDt;
            }
            const err = Number.isFinite(px) && Number.isFinite(srv.x) ? Math.hypot(px - srv.x, py - srv.y) : 0;
            const jump = Number.isFinite(diag.lastPredX) && Number.isFinite(px) ? Math.hypot(px - diag.lastPredX, py - diag.lastPredY) : 0;
            const net = window.__CC_NET ? window.__CC_NET() : null;
            const md = s.mouseDown ? `(${s.mouseDown.x},${s.mouseDown.y})` : "null";
            const live = s._ccLiveMouse ? s._ccLiveMouse.length : 0;
            pushRing(
              diag.pkts,
              `t=${t0.toFixed(1)} pkt=${pkt} dt=${pktDt.toFixed(1)}ms err=${err.toFixed(1)}px jump=${jump.toFixed(1)}px pred=(${(px || 0).toFixed(1)},${(py || 0).toFixed(1)}) srv=(${(srv.x || 0).toFixed(1)},${(srv.y || 0).toFixed(1)}) ping=${net ? Math.round(net.ping) : 0} rtt=${net ? Math.round(net.rtt || 0) : 0} jit=${net ? (net.jitter || 0).toFixed(1) : 0} lead=${net ? (net.lead || 0).toFixed(2) : 0}t elap=${net ? (net.elap || 0).toFixed(1) : 0}ms cmd=${net ? (net.cmdLen || 0) : 0} live=${live} md=${md}`,
              20
            );
            diag.lastPkt = pkt;
            diag.lastPktMs = t0;
          }
          diag.lastPredX = px;
          diag.lastPredY = py;
        }
        return res;
      };
    }
    if (typeof r.renderArea === "function") {
      const origArea = r.renderArea;
      r.renderArea = function (s) {
        const t0 = performance.now();
        const res = origArea.call(this, s);
        curArea = performance.now() - t0;
        if (p) p.areaMs = curArea;
        return res;
      };
    }
    if (typeof r.renderSortedEntities === "function") {
      const origEnt = r.renderSortedEntities;
      r.renderSortedEntities = function (s) {
        const t0 = performance.now();
        const res = origEnt.call(this, s);
        curEnt = performance.now() - t0;
        if (p) p.entMs = curEnt;
        return res;
      };
    }
    if (typeof r.renderHUD === "function") {
      const origHud = r.renderHUD;
      r.renderHUD = function (s) {
        const t0 = performance.now();
        const res = origHud.call(this, s);
        const t1 = performance.now();
        curHud = t1 - t0;
        if (p) p.hudMs = curHud;
        const frDt = diag.lastFrMs > 0 ? t1 - diag.lastFrMs : 0;
        const renMs = frStart > 0 ? t1 - frStart : curPrep + curArea + curEnt + curHud;
        diag.lastFrMs = t1;
        const idx = diag.frIdx;
        diag.frT[idx] = t1;
        diag.frDt[idx] = frDt;
        diag.frRen[idx] = renMs;
        diag.frPrep[idx] = curPrep;
        diag.frArea[idx] = curArea;
        diag.frEnt[idx] = curEnt;
        diag.frHud[idx] = curHud;
        diag.frPkt[idx] = s ? s.packetNumber : -1;
        const se = s && s.self && s.self.entity;
        const srv = s && s.latestServerSelfEntity;
        diag.frPx[idx] = se ? (se.predictedX !== undefined ? se.predictedX : se.x) : 0;
        diag.frPy[idx] = se ? (se.predictedY !== undefined ? se.predictedY : se.y) : 0;
        diag.frSx[idx] = srv ? srv.x : 0;
        diag.frSy[idx] = srv ? srv.y : 0;
        diag.frIdx = (idx + 1) % FR_N;
        diag.frCnt++;
        if (frDt > 0 && frDt < 500) {
          if (frDt > diag.maxDtMs) diag.maxDtMs = frDt;
          if (renMs > diag.maxRenMs) diag.maxRenMs = renMs;
          if (frDt > 4.0 || renMs > 2.5) {
            diag.spikeCount++;
            const g = window.__CENT_GL_STATS;
            pushRing(
              diag.spikes,
              `t=${t1.toFixed(1)} pkt=${s ? s.packetNumber : -1} dt=${frDt.toFixed(2)}ms ren=${renMs.toFixed(2)}ms [p=${curPrep.toFixed(2)} a=${curArea.toFixed(2)} e=${curEnt.toFixed(2)} h=${curHud.toFixed(2)} f=${p ? (p.flushMs || 0).toFixed(2) : 0}] dc=${g ? g.drawCalls : 0} sdf=${g ? g.sdfInstances : 0} tri=${g ? g.polyTris : 0} fb=${g ? g.fallbackDraws : 0}`,
              20
            );
          }
        }
        return res;
      };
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
      }

      const dt = Number.isFinite(frameDt) && frameDt > 0 ? Math.min(frameDt, 50) : 16.6667;

      if (this.__ccIsLocal) {
        const feel = cfg.input_feel || "crisp";
        const wasReset = this.dispX === undefined || this.dispY === undefined;
        let out;
        if (feel === "raw" || wasReset || !Number.isFinite(tx) || !Number.isFinite(ty)) {
          if (Number.isFinite(tx) && Number.isFinite(ty)) {
            this.dispX = tx;
            this.dispY = ty;
            this.lastVx = vx || 0;
            this.lastVy = vy || 0;
          }
          out = this._ccOut || (this._ccOut = { x: 0, y: 0 });
          out.x = tx;
          out.y = ty;
        } else {
          const tau = feel === "crisp" ? 16 : 45;
          const tickMs = gameState && gameState.serverTickRate > 0 ? 1000 / gameState.serverTickRate : 16.6667;
          const l = dt / tickMs;
          const vxn = vx || 0;
          const vyn = vy || 0;
          const sx = this.dispX + vxn * l;
          const sy = this.dispY + vyn * l;
          const dx = tx - sx;
          const dy = ty - sy;
          const dist = Math.hypot(dx, dy);
          const hardSnap = Math.max(Math.hypot(vxn, vyn), Number.isFinite(minSpeed) ? minSpeed : 0, 5) * 6;
          if (dist > hardSnap) {
            this.dispX = tx;
            this.dispY = ty;
          } else {
            const k = 1 - Math.exp(-dt / tau);
            this.dispX = sx + dx * k;
            this.dispY = sy + dy * k;
          }
          this.lastVx = vxn;
          this.lastVy = vyn;
          out = this._ccOut || (this._ccOut = { x: 0, y: 0 });
          out.x = this.dispX;
          out.y = this.dispY;
        }
        if (Number.isFinite(out.x) && Number.isFinite(out.y)) {
          if (!wasReset && Number.isFinite(this.__ccPrevOutX) && Number.isFinite(this.__ccPrevOutY)) {
            const jDist = Math.hypot(out.x - this.__ccPrevOutX, out.y - this.__ccPrevOutY);
            const expDist = Math.hypot(vx || 0, vy || 0) * (dt / 16.6667) + 2;
            if (jDist > Math.max(expDist * 2.5, 8)) {
              diag.snaps8++;
              if (jDist > 20) diag.snaps20++;
              if (jDist > diag.maxJumpPx) diag.maxJumpPx = jDist;
              const rawJump = Number.isFinite(this.__ccPrevTx) ? Math.hypot(tx - this.__ccPrevTx, ty - this.__ccPrevTy) : 0;
              const net = window.__CC_NET ? window.__CC_NET() : null;
              const live = gameState && gameState._ccLiveMouse ? gameState._ccLiveMouse.length : 0;
              pushRing(
                diag.snaps,
                `t=${performance.now().toFixed(1)} pkt=${gameState ? gameState.packetNumber : -1} onPkt=${diag.onPktFrame ? 1 : 0} feel=${feel} dt=${dt.toFixed(2)}ms vis=${jDist.toFixed(1)}px raw=${rawJump.toFixed(1)}px (${this.__ccPrevOutX.toFixed(1)},${this.__ccPrevOutY.toFixed(1)})->(${out.x.toFixed(1)},${out.y.toFixed(1)}) v=(${(vx || 0).toFixed(1)},${(vy || 0).toFixed(1)}) lead=${net ? (net.lead || 0).toFixed(2) : 0}t elap=${net ? (net.elap || 0).toFixed(1) : 0}ms cmd=${net ? (net.cmdLen || 0) : 0} live=${live}`,
                20
              );
            }
          }
          this.__ccPrevOutX = out.x;
          this.__ccPrevOutY = out.y;
          this.__ccPrevTx = tx;
          this.__ccPrevTy = ty;
        }
        return out;
      }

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
            const out = this._ccOut || (this._ccOut = { x: 0, y: 0 });
            out.x = tx;
            out.y = ty;
            return out;
          }
        }
        this.__ccPrevTx = tx;
        this.__ccPrevTy = ty;

        if (vel < 0.05 && Number.isFinite(this.dispX) && Number.isFinite(this.dispY)) {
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

      return origApply.call(this, tx, ty, vx, vy, dt, minSpeed, decel);
    };
  });

  const origWarn = console.warn;
  console.warn = function (...args) {
    if (typeof args[0] === "string" && args[0].startsWith("[pred]")) return;
    return origWarn.apply(this, args);
  };
})();
