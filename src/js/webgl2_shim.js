(() => {
  "use strict";

  const cfg = window.__CENT_CONFIG || {};
  const stats = (window.__CENT_GL_STATS = {
    active: false,
    drawCalls: 0,
    sdfInstances: 0,
    polyTris: 0,
    texQuads: 0,
    fallbackDraws: 0,
    atlasEntries: 0,
    frameMs: 0,
    fps: 0,
    canvasW: 0,
    canvasH: 0,
    glVendor: "",
    glRenderer: "",
    glVersion: "",
    renderHist: new Float32Array(240),
    rafHist: new Float32Array(240),
    histIdx: 0,
    histCount: 0,
  });

  const makeBucket = () => ({ n: 0, dt: 0, render: 0, gap: 0, prep: 0, area: 0, ent: 0, hud: 0, flush: 0 });
  const prof = (window.__CENT_PROF = {
    lastMoveMs: 0,
    mmThisFrame: 0,
    mouseDown: false,
    mmCount: 0,
    pmCount: 0,
    dmCount: 0,
    rateLastMs: performance.now(),
    mmHz: 0,
    pmHz: 0,
    dmHz: 0,
    peakMmHz: 0,
    peakPmHz: 0,
    peakDmHz: 0,
    prepMs: 0,
    areaMs: 0,
    entMs: 0,
    hudMs: 0,
    flushMs: 0,
    noMmIdle: makeBucket(),
    noMmActive: makeBucket(),
    onMm: makeBucket(),
    win: makeBucket(),
    winMm: 0,
    winPm: 0,
    worstWin: null,
  });

  if (cfg.webgl2_shim === false) return;

  const origGetContext = HTMLCanvasElement.prototype.getContext;

  const dirtyProto = CanvasRenderingContext2D.prototype;
  const mutMethods = [
    "fillRect",
    "strokeRect",
    "clearRect",
    "fill",
    "stroke",
    "drawImage",
    "fillText",
    "strokeText",
    "putImageData",
  ];
  for (let i = 0; i < mutMethods.length; i++) {
    const name = mutMethods[i];
    const orig = dirtyProto[name];
    if (typeof orig !== "function") continue;
    dirtyProto[name] = function () {
      const c = this.canvas;
      if (c) {
        c.__centIs2D = true;
        c.__centDirty = (c.__centDirty | 0) + 1;
      }
      return orig.apply(this, arguments);
    };
  }

  const colorCache = new Map();
  let colorProbeCtx = null;

  function packRgba(r, g, b, a) {
    const ri = r < 0 ? 0 : r > 255 ? 255 : r | 0;
    const gi = g < 0 ? 0 : g > 255 ? 255 : g | 0;
    const bi = b < 0 ? 0 : b > 255 ? 255 : b | 0;
    const ai = a < 0 ? 0 : a > 255 ? 255 : a | 0;
    return (ri | (gi << 8) | (bi << 16) | (ai << 24)) >>> 0;
  }

  function packUV(u, v) {
    const ui = u <= 0 ? 0 : u >= 1 ? 65535 : Math.round(u * 65535);
    const vi = v <= 0 ? 0 : v >= 1 ? 65535 : Math.round(v * 65535);
    return (ui | (vi << 16)) >>> 0;
  }

  function hexDigit(c) {
    if (c >= 48 && c <= 57) return c - 48;
    if (c >= 97 && c <= 102) return c - 87;
    if (c >= 65 && c <= 70) return c - 55;
    return 0;
  }

  function parseColor(str) {
    if (typeof str !== "string") return 0xffffffff;
    const cached = colorCache.get(str);
    if (cached !== undefined) return cached;

    let packed = 0xffffffff;
    const s = str.charCodeAt(0) === 35 ? str : str.trim();
    const len = s.length;

    if (len > 0 && s.charCodeAt(0) === 35) {
      if (len === 7) {
        const r = (hexDigit(s.charCodeAt(1)) << 4) | hexDigit(s.charCodeAt(2));
        const g = (hexDigit(s.charCodeAt(3)) << 4) | hexDigit(s.charCodeAt(4));
        const b = (hexDigit(s.charCodeAt(5)) << 4) | hexDigit(s.charCodeAt(6));
        packed = packRgba(r, g, b, 255);
      } else if (len === 4) {
        packed = packRgba(
          hexDigit(s.charCodeAt(1)) * 17,
          hexDigit(s.charCodeAt(2)) * 17,
          hexDigit(s.charCodeAt(3)) * 17,
          255
        );
      } else if (len === 9) {
        const r = (hexDigit(s.charCodeAt(1)) << 4) | hexDigit(s.charCodeAt(2));
        const g = (hexDigit(s.charCodeAt(3)) << 4) | hexDigit(s.charCodeAt(4));
        const b = (hexDigit(s.charCodeAt(5)) << 4) | hexDigit(s.charCodeAt(6));
        const a = (hexDigit(s.charCodeAt(7)) << 4) | hexDigit(s.charCodeAt(8));
        packed = packRgba(r, g, b, a);
      } else if (len === 5) {
        packed = packRgba(
          hexDigit(s.charCodeAt(1)) * 17,
          hexDigit(s.charCodeAt(2)) * 17,
          hexDigit(s.charCodeAt(3)) * 17,
          hexDigit(s.charCodeAt(4)) * 17
        );
      }
    } else if (s.startsWith("rgba(") || s.startsWith("rgb(")) {
      let idx = s.indexOf("(") + 1;
      const c1 = s.indexOf(",", idx);
      const c2 = s.indexOf(",", c1 + 1);
      const c3 = s.indexOf(",", c2 + 1);
      if (c1 > 0 && c2 > 0) {
        const r = parseFloat(s.substring(idx, c1));
        const g = parseFloat(s.substring(c1 + 1, c2));
        const b = parseFloat(s.substring(c2 + 1, c3 > 0 ? c3 : s.length - 1));
        const a = c3 > 0 ? Math.round(parseFloat(s.substring(c3 + 1, s.length - 1)) * 255) : 255;
        packed = packRgba(r, g, b, a);
      }
    } else {
      if (!colorProbeCtx) {
        const c = document.createElement("canvas");
        c.width = 1;
        c.height = 1;
        colorProbeCtx = origGetContext.call(c, "2d", { willReadFrequently: true });
      }
      if (colorProbeCtx) {
        colorProbeCtx.clearRect(0, 0, 1, 1);
        colorProbeCtx.fillStyle = s;
        colorProbeCtx.fillRect(0, 0, 1, 1);
        const d = colorProbeCtx.getImageData(0, 0, 1, 1).data;
        packed = packRgba(d[0], d[1], d[2], d[3]);
      }
    }

    if (colorCache.size < 4096) colorCache.set(str, packed);
    return packed;
  }

  function applyAlpha(packed, alpha) {
    if (alpha >= 0.999) return packed;
    const baseA = (packed >>> 24) & 255;
    const newA = Math.max(0, Math.min(255, Math.round(baseA * alpha)));
    return ((packed & 0x00ffffff) | (newA << 24)) >>> 0;
  }

  class CentGradient {
    constructor(kind, args, fbCtx) {
      this._kind = kind;
      this._args = args;
      this._stops = [];
      this._fbCtx = fbCtx;
      this._native = null;
    }
    addColorStop(offset, color) {
      this._stops.push({ t: offset, color, u32: parseColor(color) });
      if (this._native) this._native.addColorStop(offset, color);
    }
    getNative() {
      if (!this._native) {
        const a = this._args;
        this._native =
          this._kind === "radial"
            ? this._fbCtx.createRadialGradient(a[0], a[1], a[2], a[3], a[4], a[5])
            : this._fbCtx.createLinearGradient(a[0], a[1], a[2], a[3]);
        for (let i = 0; i < this._stops.length; i++) {
          this._native.addColorStop(this._stops[i].t, this._stops[i].color);
        }
      }
      return this._native;
    }
  }

  // Unified uber-shader:
  //   0 fill circle, 1 stroke circle, 2 fill rect, 3 stroke rect,
  //   4 line segment, 5 radial-grad circle, 6 textured quad, 7 tinted glyph quad,
  //   8 linear-grad rect (aAux.y = dirX, aAux.z = dirY, aAux.w = 1/len)
  const UBER_VS = `#version 300 es
  precision highp float;

  layout(location = 0) in vec2 aCorner;
  layout(location = 1) in vec4 aGeom;
  layout(location = 2) in vec4 aMat;
  layout(location = 3) in vec2 aTrans;
  layout(location = 4) in vec4 aAux;
  layout(location = 5) in vec4 aColor;
  layout(location = 6) in vec4 aColor2;

  uniform vec2 uViewport;

  out vec2 vLocal;
  out vec4 vParams;
  out vec2 vAngles;
  out vec4 vColor;
  out vec4 vColor2;
  flat out int vSlot;

  void main() {
    float mode = aAux.x;
    vec2 worldPos;
    vSlot = 0;

    if (mode > 5.5 && mode < 7.5) {
      vec2 t = aCorner * 0.5 + 0.5;
      vec2 localPos = aGeom.xy + t * aGeom.zw;
      worldPos = vec2(
        aMat.x * localPos.x + aMat.z * localPos.y + aTrans.x,
        aMat.y * localPos.x + aMat.w * localPos.y + aTrans.y
      );
      vec2 uv0 = vec2(aColor.x * 255.0 + aColor.y * 65280.0, aColor.z * 255.0 + aColor.w * 65280.0) / 65535.0;
      vec2 uv1 = vec2(aColor2.x * 255.0 + aColor2.y * 65280.0, aColor2.z * 255.0 + aColor2.w * 65280.0) / 65535.0;
      vLocal = mix(uv0, uv1, t);
      vParams = vec4(aAux.y, 0.0, mode, 0.0);
      vAngles = vec2(0.0);
      vSlot = int(aAux.z + 0.5);
      if (mode > 6.5) {
        uint c = floatBitsToUint(aAux.y);
        vColor = vec4(float(c & 255u), float((c >> 8u) & 255u), float((c >> 16u) & 255u), float((c >> 24u) & 255u)) / 255.0;
      } else {
        vColor = aColor;
      }
      vColor2 = aColor2;
      vec2 clip = (worldPos / uViewport) * 2.0 - 1.0;
      gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
      return;
    } else if (mode > 7.5) {
      // Linear-gradient filled rect: aAux.yz = gradient unit dir, aAux.w = grad t offset
      float hw = aGeom.z;
      float hh = aGeom.w;
      vec2 localOff = aCorner * vec2(hw, hh);
      vec2 localPos = aGeom.xy + localOff;
      worldPos = vec2(
        aMat.x * localPos.x + aMat.z * localPos.y + aTrans.x,
        aMat.y * localPos.x + aMat.w * localPos.y + aTrans.y
      );
      float gradT = clamp(dot(localOff, aAux.yz) + aAux.w, 0.0, 1.0);
      vLocal = vec2(gradT, 0.0);
      vParams = vec4(0.0, 0.0, mode, 0.0);
      vAngles = vec2(0.0);
    } else {
      float scaleX = length(aMat.xy);
      float scaleY = length(aMat.zw);
      float invScale = 1.0 / max(0.5 * (scaleX + scaleY), 0.001);
      float aa = 1.15 * invScale;

      if (mode < 1.5 || mode > 4.5) {
        float r = aGeom.z;
        float lw = aGeom.w;
        float pad = (mode > 0.5 && mode < 1.5 ? lw * 0.5 : 0.0) + aa * 1.5;
        vLocal = aCorner * (r + pad);
        vec2 localPos = aGeom.xy + vLocal;
        worldPos = vec2(
          aMat.x * localPos.x + aMat.z * localPos.y + aTrans.x,
          aMat.y * localPos.x + aMat.w * localPos.y + aTrans.y
        );
        vParams = vec4(r, mode > 4.5 ? aAux.y : lw * 0.5, mode, aa);
        vAngles = aAux.zw;
      } else if (mode < 3.5) {
        float hw = aGeom.z;
        float hh = aGeom.w;
        float lw = aAux.y;
        float pad = (mode > 2.5 ? lw * 0.5 : 0.0) + aa;
        vLocal = aCorner * vec2(hw + pad, hh + pad);
        vec2 localPos = aGeom.xy + vLocal;
        worldPos = vec2(
          aMat.x * localPos.x + aMat.z * localPos.y + aTrans.x,
          aMat.y * localPos.x + aMat.w * localPos.y + aTrans.y
        );
        vParams = vec4(hw, mode > 2.5 ? lw * 0.5 : hh, mode, aa);
        vAngles = vec2(hh, 0.0);
      } else {
        vec2 p0 = aGeom.xy;
        vec2 p1 = aGeom.zw;
        vec2 d = p1 - p0;
        float len = length(d);
        vec2 dir = len > 1e-4 ? d / len : vec2(1.0, 0.0);
        vec2 perp = vec2(-dir.y, dir.x);
        float halfW = aAux.y * 0.5;
        float pad = halfW + 1.15;
        vec2 mid = 0.5 * (p0 + p1);
        float halfLen = 0.5 * len;
        vLocal = vec2(aCorner.x * (halfLen + pad), aCorner.y * pad);
        worldPos = mid + dir * vLocal.x + perp * vLocal.y;
        vParams = vec4(halfLen, halfW, mode, 1.15);
        vAngles = vec2(0.0);
      }
    }

    vec2 clip = (worldPos / uViewport) * 2.0 - 1.0;
    gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
    vColor = aColor;
    vColor2 = aColor2;
  }`;

  const UBER_FS = `#version 300 es
  precision highp float;

  in vec2 vLocal;
  in vec4 vParams;
  in vec2 vAngles;
  in vec4 vColor;
  in vec4 vColor2;
  flat in int vSlot;

  uniform sampler2D uTex[16];

  out vec4 outColor;

  void main() {
    float mode = vParams.z;
    if (mode > 7.5) {
      vec4 col = mix(vColor, vColor2, vLocal.x);
      outColor = vec4(col.rgb * col.a, col.a);
      return;
    }
    if (mode > 5.5) {
      vec4 texel;
      switch (vSlot) {
        case 0:  texel = texture(uTex[0], vLocal); break;
        case 1:  texel = texture(uTex[1], vLocal); break;
        case 2:  texel = texture(uTex[2], vLocal); break;
        case 3:  texel = texture(uTex[3], vLocal); break;
        case 4:  texel = texture(uTex[4], vLocal); break;
        case 5:  texel = texture(uTex[5], vLocal); break;
        case 6:  texel = texture(uTex[6], vLocal); break;
        case 7:  texel = texture(uTex[7], vLocal); break;
        case 8:  texel = texture(uTex[8], vLocal); break;
        case 9:  texel = texture(uTex[9], vLocal); break;
        case 10: texel = texture(uTex[10], vLocal); break;
        case 11: texel = texture(uTex[11], vLocal); break;
        case 12: texel = texture(uTex[12], vLocal); break;
        case 13: texel = texture(uTex[13], vLocal); break;
        case 14: texel = texture(uTex[14], vLocal); break;
        default: texel = texture(uTex[15], vLocal); break;
      }
      if (mode > 6.5) {
        float a = vColor.a * texel.a;
        outColor = vec4(vColor.rgb * a, a);
      } else {
        outColor = texel * vParams.x;
      }
      return;
    }

    float aa = vParams.w;
    float cov = 0.0;
    vec4 col = vColor;

    if (mode < 1.5) {
      float dist = length(vLocal) - vParams.x;
      if (mode < 0.5) {
        cov = 1.0 - smoothstep(-aa, aa, dist);
      } else {
        float ring = abs(dist) - vParams.y;
        cov = 1.0 - smoothstep(-aa, aa, ring);
      }
      float sweep = vAngles.y;
      if (sweep < 6.282) {
        float ang = atan(vLocal.y, vLocal.x);
        float rel = mod(ang - vAngles.x + 6.2831853, 6.2831853);
        if (rel > sweep) discard;
      }
    } else if (mode > 4.5) {
      float r1 = max(vParams.x, 0.001);
      float len = length(vLocal);
      cov = 1.0 - smoothstep(-aa, aa, len - r1);
      float t = clamp((len / r1 - vParams.y) / max(1.0 - vParams.y, 0.001), 0.0, 1.0);
      col = mix(vColor, vColor2, t);
    } else if (mode < 3.5) {
      float hw = vParams.x;
      float hh = vAngles.x;
      vec2 d = abs(vLocal) - vec2(hw, hh);
      float boxDist = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
      if (mode < 2.5) {
        cov = 1.0 - smoothstep(-aa, aa, boxDist);
      } else {
        float edge = abs(boxDist) - vParams.y;
        cov = 1.0 - smoothstep(-aa, aa, edge);
      }
    } else {
      vec2 q = vec2(max(abs(vLocal.x) - vParams.x, 0.0), vLocal.y);
      float d = length(q) - vParams.y;
      cov = 1.0 - smoothstep(-aa, aa, d);
    }

    if (cov <= 0.002) discard;
    float a = col.a * cov;
    outColor = vec4(col.rgb * a, a);
  }`;

  const POLY_VS = `#version 300 es
  precision highp float;
  layout(location = 0) in vec2 aPos;
  layout(location = 1) in vec4 aColor;
  uniform vec2 uViewport;
  out vec4 vColor;
  void main() {
    vec2 clip = (aPos / uViewport) * 2.0 - 1.0;
    gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
    vColor = aColor;
  }`;

  const POLY_FS = `#version 300 es
  precision highp float;
  in vec4 vColor;
  out vec4 outColor;
  void main() {
    outColor = vec4(vColor.rgb * vColor.a, vColor.a);
  }`;

  function compileShader(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error(log);
    }
    return sh;
  }

  function createProgram(gl, vsSrc, fsSrc) {
    const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      throw new Error(log);
    }
    return prog;
  }

  function createWebGL2Context2D(canvas) {
    const gl = origGetContext.call(canvas, "webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      desynchronized: false,
      powerPreference: "high-performance",
    });
    if (!gl) return null;

    const dbgInfo = gl.getExtension("WEBGL_debug_renderer_info");
    stats.glVendor = dbgInfo ? String(gl.getParameter(dbgInfo.UNMASKED_VENDOR_WEBGL) || "") : String(gl.getParameter(gl.VENDOR) || "");
    stats.glRenderer = dbgInfo ? String(gl.getParameter(dbgInfo.UNMASKED_RENDERER_WEBGL) || "") : String(gl.getParameter(gl.RENDERER) || "");
    stats.glVersion = String(gl.getParameter(gl.VERSION) || "");

    const uberProg = createProgram(gl, UBER_VS, UBER_FS);
    const uberViewportLoc = gl.getUniformLocation(uberProg, "uViewport");
    gl.useProgram(uberProg);
    const texUnits = new Int32Array(16);
    for (let i = 0; i < 16; i++) texUnits[i] = i;
    gl.uniform1iv(gl.getUniformLocation(uberProg, "uTex"), texUnits);

    const polyProg = createProgram(gl, POLY_VS, POLY_FS);
    const polyViewportLoc = gl.getUniformLocation(polyProg, "uViewport");

    let curProg = uberProg;
    let curVao = null;
    let uberVpW = 0, uberVpH = 0;
    let polyVpW = 0, polyVpH = 0;

    function bindProgramVao(prog, vao) {
      if (curProg !== prog) {
        gl.useProgram(prog);
        curProg = prog;
      }
      if (curVao !== vao) {
        gl.bindVertexArray(vao);
        curVao = vao;
      }
    }

    const boundTex = new Array(16).fill(null);
    let boundUnit = 0;
    function bindTexUnit(unit, tex) {
      if (boundTex[unit] === tex) return;
      if (boundUnit !== unit) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        boundUnit = unit;
      }
      gl.bindTexture(gl.TEXTURE_2D, tex);
      boundTex[unit] = tex;
    }

    function bindTexUpload(tex) {
      if (boundUnit !== 0) {
        gl.activeTexture(gl.TEXTURE0);
        boundUnit = 0;
      }
      if (boundTex[0] !== tex) {
        gl.bindTexture(gl.TEXTURE_2D, tex);
        boundTex[0] = tex;
      }
    }

    canvas.addEventListener("webglcontextlost", (e) => e.preventDefault(), false);

    const MAX_INST = 16384;
    const INST_STRIDE_F32 = 16;
    const INST_STRIDE_BYTES = INST_STRIDE_F32 * 4;
    const instBufRaw = new ArrayBuffer(MAX_INST * INST_STRIDE_BYTES);
    const instF32 = new Float32Array(instBufRaw);
    const instU32 = new Uint32Array(instBufRaw);
    let instCount = 0;
    const activeTextures = new Array(16);
    let activeTexCount = 0;

    const RING_LEN = 4;
    const quadVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    const uberVaos = new Array(RING_LEN);
    const instVbos = new Array(RING_LEN);
    let uberRing = 0;

    for (let r = 0; r < RING_LEN; r++) {
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

      const vbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, instBufRaw.byteLength, gl.DYNAMIC_DRAW);

      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, INST_STRIDE_BYTES, 0);
      gl.vertexAttribDivisor(1, 1);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 4, gl.FLOAT, false, INST_STRIDE_BYTES, 16);
      gl.vertexAttribDivisor(2, 1);
      gl.enableVertexAttribArray(3);
      gl.vertexAttribPointer(3, 2, gl.FLOAT, false, INST_STRIDE_BYTES, 32);
      gl.vertexAttribDivisor(3, 1);
      gl.enableVertexAttribArray(4);
      gl.vertexAttribPointer(4, 4, gl.FLOAT, false, INST_STRIDE_BYTES, 40);
      gl.vertexAttribDivisor(4, 1);
      gl.enableVertexAttribArray(5);
      gl.vertexAttribPointer(5, 4, gl.UNSIGNED_BYTE, true, INST_STRIDE_BYTES, 56);
      gl.vertexAttribDivisor(5, 1);
      gl.enableVertexAttribArray(6);
      gl.vertexAttribPointer(6, 4, gl.UNSIGNED_BYTE, true, INST_STRIDE_BYTES, 60);
      gl.vertexAttribDivisor(6, 1);

      uberVaos[r] = vao;
      instVbos[r] = vbo;
    }

    const MAX_POLY_VERTS = 24576;
    const POLY_STRIDE_F32 = 3;
    const POLY_STRIDE_BYTES = POLY_STRIDE_F32 * 4;
    const polyBufRaw = new ArrayBuffer(MAX_POLY_VERTS * POLY_STRIDE_BYTES);
    const polyF32 = new Float32Array(polyBufRaw);
    const polyU32 = new Uint32Array(polyBufRaw);
    let polyVertCount = 0;

    const polyVaos = new Array(RING_LEN);
    const polyVbos = new Array(RING_LEN);
    let polyRing = 0;

    for (let r = 0; r < RING_LEN; r++) {
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const vbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, polyBufRaw.byteLength, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, POLY_STRIDE_BYTES, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, POLY_STRIDE_BYTES, 8);
      polyVaos[r] = vao;
      polyVbos[r] = vbo;
    }

    gl.bindVertexArray(null);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.clearColor(0.13333334, 0.13333334, 0.13333334, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    let lastW = 0;
    let lastH = 0;

    function syncViewport() {
      const w = canvas.width | 0;
      const h = canvas.height | 0;
      if (w !== lastW || h !== lastH) {
        lastW = w;
        lastH = h;
        gl.viewport(0, 0, w, h);
      }
    }

    const texCache = new WeakMap();
    const texFinalizer =
      typeof FinalizationRegistry !== "undefined"
        ? new FinalizationRegistry((tex) => {
            try { gl.deleteTexture(tex); } catch (_) {}
          })
        : null;

    function isTexQueued(tex) {
      for (let i = 0; i < activeTexCount; i++) {
        if (activeTextures[i] === tex) return true;
      }
      return false;
    }

    function getSourceTexture(src) {
      let entry = texCache.get(src);
      if (entry && !entry.isCanvas) return entry;

      if (!entry) {
        if (src instanceof HTMLImageElement && (!src.complete || src.naturalWidth === 0)) {
          return null;
        }
        const w = src.naturalWidth || src.videoWidth || src.width || 0;
        const h = src.naturalHeight || src.videoHeight || src.height || 0;
        if (w <= 0 || h <= 0) return null;
        const isCanvas = src instanceof HTMLCanvasElement;
        const isWebGL = isCanvas && !src.__centIs2D;
        const dirtyVer = isCanvas ? src.__centDirty | 0 : 0;
        const tex = gl.createTexture();
        bindTexUpload(tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
        entry = { tex, w, h, ver: dirtyVer, isCanvas, isWebGL };
        texCache.set(src, entry);
        if (texFinalizer) texFinalizer.register(src, tex);
        return entry;
      }

      const w = src.width | 0;
      const h = src.height | 0;
      if (w <= 0 || h <= 0) return null;
      const dirtyVer = src.__centDirty | 0;
      if (entry.isWebGL || entry.ver !== dirtyVer || entry.w !== w || entry.h !== h) {
        if (instCount > 0 && isTexQueued(entry.tex)) flushUber();
        bindTexUpload(entry.tex);
        if (entry.w !== w || entry.h !== h) {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
          entry.w = w;
          entry.h = h;
        } else {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, src);
        }
        entry.ver = dirtyVer;
      }
      return entry;
    }

    const ATLAS_SIZE = 1024;
    const glyphCanvas = document.createElement("canvas");
    glyphCanvas.width = 512;
    glyphCanvas.height = 64;
    const glyphCtx = origGetContext.call(glyphCanvas, "2d");

    const atlasTex = gl.createTexture();
    bindTexUpload(atlasTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, ATLAS_SIZE, ATLAS_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    const atlasMap = new Map();
    const fontTables = new Map();
    const measureCache = new Map();
    let lastFontKey = "";
    let lastFontTable = null;
    let atlasX = 2;
    let atlasY = 2;
    let atlasRowH = 0;

    function resetAtlas() {
      atlasMap.clear();
      fontTables.clear();
      lastFontKey = "";
      lastFontTable = null;
      atlasX = 2;
      atlasY = 2;
      atlasRowH = 0;
      bindTexUpload(atlasTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, ATLAS_SIZE, ATLAS_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }

    function getFontTable(fontStr, isStroke, lw) {
      const fk = (isStroke ? "S|" : "F|") + fontStr + "|" + (isStroke ? lw : 0);
      if (fk === lastFontKey && lastFontTable) return lastFontTable;
      let t = fontTables.get(fk);
      if (!t) {
        t = new Array(128);
        fontTables.set(fk, t);
      }
      lastFontKey = fk;
      lastFontTable = t;
      return t;
    }

    function getTextGlyph(text, font, isStroke, lineWidth) {
      const key = (isStroke ? "S|" : "F|") + font + "|" + (isStroke ? lineWidth : 0) + "|" + text;
      const hit = atlasMap.get(key);
      if (hit) return hit;

      glyphCtx.font = font;
      glyphCtx.textAlign = "left";
      glyphCtx.textBaseline = "alphabetic";
      const metrics = glyphCtx.measureText(text);
      const pad = isStroke ? Math.ceil(lineWidth) + 3 : 3;
      const ascent = Math.ceil(metrics.actualBoundingBoxAscent || 14);
      const descent = Math.ceil(metrics.actualBoundingBoxDescent || 5);
      const tw = Math.ceil(metrics.width) + pad * 2;
      const th = ascent + descent + pad * 2;
      if (tw <= 0 || th <= 0 || tw > ATLAS_SIZE - 4 || th > ATLAS_SIZE - 4) return null;

      if (atlasX + tw + 2 > ATLAS_SIZE) {
        atlasX = 2;
        atlasY += atlasRowH + 2;
        atlasRowH = 0;
      }
      if (atlasY + th + 2 > ATLAS_SIZE) {
        if (instCount > 0 && isTexQueued(atlasTex)) flushUber();
        resetAtlas();
      }

      const gx = atlasX;
      const gy = atlasY;
      atlasX += tw + 2;
      if (th > atlasRowH) atlasRowH = th;

      if (glyphCanvas.width < tw) glyphCanvas.width = Math.min(ATLAS_SIZE, tw * 2);
      if (glyphCanvas.height < th) glyphCanvas.height = Math.min(ATLAS_SIZE, th * 2);
      glyphCtx.clearRect(0, 0, tw, th);

      glyphCtx.font = font;
      glyphCtx.textAlign = "left";
      glyphCtx.textBaseline = "alphabetic";
      if (isStroke) {
        glyphCtx.strokeStyle = "#ffffff";
        glyphCtx.lineWidth = lineWidth;
        glyphCtx.lineJoin = "round";
        glyphCtx.strokeText(text, pad, pad + ascent);
      } else {
        glyphCtx.fillStyle = "#ffffff";
        glyphCtx.fillText(text, pad, pad + ascent);
      }

      bindTexUpload(atlasTex);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, glyphCanvas.width);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, gx, gy, tw, th, gl.RGBA, gl.UNSIGNED_BYTE, glyphCanvas);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);

      const entry = {
        uv0: packUV(gx / ATLAS_SIZE, gy / ATLAS_SIZE),
        uv1: packUV((gx + tw) / ATLAS_SIZE, (gy + th) / ATLAS_SIZE),
        w: tw,
        h: th,
        pad,
        ascent,
        descent,
        advW: metrics.width,
      };
      atlasMap.set(key, entry);
      stats.atlasEntries = atlasMap.size;
      return entry;
    }

    const fbCanvas = document.createElement("canvas");
    fbCanvas.width = 256;
    fbCanvas.height = 256;
    const fbCtx = origGetContext.call(fbCanvas, "2d");
    const fbTex = gl.createTexture();
    bindTexUpload(fbTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    let fbTexW = 256;
    let fbTexH = 256;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, fbTexW, fbTexH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    let frameDrawCalls = 0;
    let frameSdf = 0;
    let framePolyTris = 0;
    let frameTex = 0;
    let frameFb = 0;
    let frameStartMs = performance.now();
    let prevEndMs = frameStartMs;
    let fpsFrames = 0;
    let fpsLastMs = frameStartMs;
    let flushPending = false;

    function onEndOfFrameFlush() {
      flushPending = false;
      const flushT0 = performance.now();
      flushAll();
      gl.flush();
      const now = performance.now();
      const flushMs = now - flushT0;
      const renderMs = now - frameStartMs;
      const rafDt = now - prevEndMs;
      prevEndMs = now;
      prof.flushMs = flushMs;
      stats.frameMs = renderMs;
      stats.drawCalls = frameDrawCalls;
      stats.sdfInstances = frameSdf;
      stats.polyTris = framePolyTris;
      stats.texQuads = frameTex;
      stats.fallbackDraws = frameFb;
      stats.canvasW = lastW;
      stats.canvasH = lastH;
      const hi = stats.histIdx;
      stats.renderHist[hi] = renderMs;
      stats.rafHist[hi] = rafDt;
      stats.histIdx = (hi + 1) % 240;
      if (stats.histCount < 240) stats.histCount++;
      const hadMm = prof.mmThisFrame > 0;
      prof.mmThisFrame = 0;
      if (rafDt > 0 && rafDt < 100) {
        const gap = rafDt > renderMs ? rafDt - renderMs : 0;
        const b = hadMm ? prof.onMm : (prof.mouseDown ? prof.noMmActive : prof.noMmIdle);
        b.n++;
        b.dt += rafDt;
        b.render += renderMs;
        b.gap += gap;
        b.prep += prof.prepMs;
        b.area += prof.areaMs;
        b.ent += prof.entMs;
        b.hud += prof.hudMs;
        b.flush += flushMs;
        const w = prof.win;
        w.n++;
        w.dt += rafDt;
        w.render += renderMs;
        w.gap += gap;
        w.prep += prof.prepMs;
        w.area += prof.areaMs;
        w.ent += prof.entMs;
        w.hud += prof.hudMs;
        w.flush += flushMs;
      }
      fpsFrames++;
      const dt = now - fpsLastMs;
      if (dt >= 400) {
        const curFps = Math.round((fpsFrames * 1000) / dt);
        stats.fps = curFps;
        const wMmHz = Math.round((prof.mmCount * 1000) / dt);
        const wPmHz = Math.round((prof.pmCount * 1000) / dt);
        const wDmHz = Math.round((prof.dmCount * 1000) / dt);
        prof.mmHz = wMmHz;
        prof.pmHz = wPmHz;
        prof.dmHz = wDmHz;
        if (wMmHz > prof.peakMmHz) prof.peakMmHz = wMmHz;
        if (wPmHz > prof.peakPmHz) prof.peakPmHz = wPmHz;
        if (wDmHz > prof.peakDmHz) prof.peakDmHz = wDmHz;
        const w = prof.win;
        if (w.n >= 40 && (wMmHz >= 60 || wDmHz >= 60) && (!prof.worstWin || curFps < prof.worstWin.fps)) {
          const inv = 1 / w.n;
          prof.worstWin = {
            fps: curFps,
            n: w.n,
            mmHz: wMmHz,
            pmHz: wPmHz,
            dmHz: wDmHz,
            dt: w.dt * inv,
            render: w.render * inv,
            gap: w.gap * inv,
            prep: w.prep * inv,
            area: w.area * inv,
            ent: w.ent * inv,
            hud: w.hud * inv,
            flush: w.flush * inv,
          };
        }
        w.n = w.dt = w.render = w.gap = w.prep = w.area = w.ent = w.hud = w.flush = 0;
        prof.mmCount = 0;
        prof.pmCount = 0;
        prof.dmCount = 0;
        prof.rateLastMs = now;
        fpsFrames = 0;
        fpsLastMs = now;
      }
    }

    function scheduleEndOfFrameFlush() {
      if (flushPending) return;
      flushPending = true;
      queueMicrotask(onEndOfFrameFlush);
    }

    function flushUber() {
      if (instCount === 0) return;
      syncViewport();
      const r = uberRing;
      uberRing = (uberRing + 1) & 3;
      bindProgramVao(uberProg, uberVaos[r]);
      if (uberVpW !== lastW || uberVpH !== lastH) {
        gl.uniform2f(uberViewportLoc, lastW, lastH);
        uberVpW = lastW;
        uberVpH = lastH;
      }
      for (let i = 0; i < activeTexCount; i++) {
        bindTexUnit(i, activeTextures[i]);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, instVbos[r]);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, instF32, 0, instCount * INST_STRIDE_F32);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, instCount);
      frameDrawCalls++;
      instCount = 0;
      activeTexCount = 0;
    }

    function flushPoly() {
      if (polyVertCount === 0) return;
      syncViewport();
      const r = polyRing;
      polyRing = (polyRing + 1) & 3;
      bindProgramVao(polyProg, polyVaos[r]);
      if (polyVpW !== lastW || polyVpH !== lastH) {
        gl.uniform2f(polyViewportLoc, lastW, lastH);
        polyVpW = lastW;
        polyVpH = lastH;
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, polyVbos[r]);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, polyF32, 0, polyVertCount * POLY_STRIDE_F32);
      gl.drawArrays(gl.TRIANGLES, 0, polyVertCount);
      frameDrawCalls++;
      framePolyTris += (polyVertCount / 3) | 0;
      polyVertCount = 0;
    }

    function flushAll() {
      if (instCount > 0) flushUber();
      if (polyVertCount > 0) flushPoly();
    }

    function pushSdf(g0, g1, g2, g3, m0, m1, m2, m3, tx, ty, mode, param, a0, a1, col1, col2) {
      if (m1 === 0 && m2 === 0 && lastW > 0) {
        if (mode < 1.5 || mode === 5) {
          const sx = m0 * g0 + tx;
          const sy = m3 * g1 + ty;
          const s = m0 > m3 ? (m0 < 0 ? -m0 : m0) : (m3 < 0 ? -m3 : m3);
          const sr = g2 * s + (mode === 1 ? g3 * s : 0) + 2;
          if (sx + sr < 0 || sx - sr > lastW || sy + sr < 0 || sy - sr > lastH) return;
        } else if (mode < 3.5 || mode === 8) {
          const sx = m0 * g0 + tx;
          const sy = m3 * g1 + ty;
          const shw = g2 * (m0 < 0 ? -m0 : m0) + (mode === 3 ? param : 0) + 2;
          const shh = g3 * (m3 < 0 ? -m3 : m3) + (mode === 3 ? param : 0) + 2;
          if (sx + shw < 0 || sx - shw > lastW || sy + shh < 0 || sy - shh > lastH) return;
        }
      }

      if (polyVertCount > 0) flushPoly();
      if (instCount >= MAX_INST) flushUber();
      const o = instCount * INST_STRIDE_F32;
      instF32[o] = g0;
      instF32[o + 1] = g1;
      instF32[o + 2] = g2;
      instF32[o + 3] = g3;
      instF32[o + 4] = m0;
      instF32[o + 5] = m1;
      instF32[o + 6] = m2;
      instF32[o + 7] = m3;
      instF32[o + 8] = tx;
      instF32[o + 9] = ty;
      instF32[o + 10] = mode;
      instF32[o + 11] = param;
      instF32[o + 12] = a0;
      instF32[o + 13] = a1;
      instU32[o + 14] = col1;
      instU32[o + 15] = col2;
      instCount++;
      frameSdf++;
      scheduleEndOfFrameFlush();
    }

    function pushTexPacked(tex, dx, dy, dw, dh, uv0Packed, uv1Packed, m0, m1, m2, m3, tx, ty, alpha) {
      if (m1 === 0 && m2 === 0 && lastW > 0) {
        const x0 = m0 * dx + tx;
        const x1 = m0 * (dx + dw) + tx;
        const y0 = m3 * dy + ty;
        const y1 = m3 * (dy + dh) + ty;
        if ((x0 < 0 && x1 < 0) || (x0 > lastW && x1 > lastW) || (y0 < 0 && y1 < 0) || (y0 > lastH && y1 > lastH)) {
          return;
        }
      }

      if (polyVertCount > 0) flushPoly();
      let slot = -1;
      for (let i = 0; i < activeTexCount; i++) {
        if (activeTextures[i] === tex) {
          slot = i;
          break;
        }
      }
      if (slot === -1) {
        if (activeTexCount >= 16 || instCount >= MAX_INST) flushUber();
        slot = activeTexCount;
        activeTextures[activeTexCount++] = tex;
      } else if (instCount >= MAX_INST) {
        flushUber();
        slot = 0;
        activeTextures[0] = tex;
        activeTexCount = 1;
      }

      const o = instCount * INST_STRIDE_F32;
      instF32[o] = dx;
      instF32[o + 1] = dy;
      instF32[o + 2] = dw;
      instF32[o + 3] = dh;
      instF32[o + 4] = m0;
      instF32[o + 5] = m1;
      instF32[o + 6] = m2;
      instF32[o + 7] = m3;
      instF32[o + 8] = tx;
      instF32[o + 9] = ty;
      instF32[o + 10] = 6;
      instF32[o + 11] = alpha;
      instF32[o + 12] = slot;
      instF32[o + 13] = 0;
      instU32[o + 14] = uv0Packed;
      instU32[o + 15] = uv1Packed;
      instCount++;
      frameTex++;
      scheduleEndOfFrameFlush();
    }

    function pushGlyphPacked(tex, dx, dy, dw, dh, uv0Packed, uv1Packed, m0, m1, m2, m3, tx, ty, colU32) {
      if (m1 === 0 && m2 === 0 && lastW > 0) {
        const x0 = m0 * dx + tx;
        const x1 = m0 * (dx + dw) + tx;
        const y0 = m3 * dy + ty;
        const y1 = m3 * (dy + dh) + ty;
        if ((x0 < 0 && x1 < 0) || (x0 > lastW && x1 > lastW) || (y0 < 0 && y1 < 0) || (y0 > lastH && y1 > lastH)) {
          return;
        }
      }

      if (polyVertCount > 0) flushPoly();
      let slot = -1;
      for (let i = 0; i < activeTexCount; i++) {
        if (activeTextures[i] === tex) {
          slot = i;
          break;
        }
      }
      if (slot === -1) {
        if (activeTexCount >= 16 || instCount >= MAX_INST) flushUber();
        slot = activeTexCount;
        activeTextures[activeTexCount++] = tex;
      } else if (instCount >= MAX_INST) {
        flushUber();
        slot = 0;
        activeTextures[0] = tex;
        activeTexCount = 1;
      }

      const o = instCount * INST_STRIDE_F32;
      instF32[o] = dx;
      instF32[o + 1] = dy;
      instF32[o + 2] = dw;
      instF32[o + 3] = dh;
      instF32[o + 4] = m0;
      instF32[o + 5] = m1;
      instF32[o + 6] = m2;
      instF32[o + 7] = m3;
      instF32[o + 8] = tx;
      instF32[o + 9] = ty;
      instF32[o + 10] = 7;
      instU32[o + 11] = colU32;
      instF32[o + 12] = slot;
      instF32[o + 13] = 0;
      instU32[o + 14] = uv0Packed;
      instU32[o + 15] = uv1Packed;
      instCount++;
      frameTex++;
      scheduleEndOfFrameFlush();
    }

    function pushTri(x0, y0, x1, y1, x2, y2, colU32) {
      if (instCount > 0) flushUber();
      if (polyVertCount + 3 > MAX_POLY_VERTS) flushPoly();
      const o = polyVertCount * POLY_STRIDE_F32;
      polyF32[o] = x0; polyF32[o + 1] = y0; polyU32[o + 2] = colU32;
      polyF32[o + 3] = x1; polyF32[o + 4] = y1; polyU32[o + 5] = colU32;
      polyF32[o + 6] = x2; polyF32[o + 7] = y2; polyU32[o + 8] = colU32;
      polyVertCount += 3;
      scheduleEndOfFrameFlush();
    }

    function pushTriCol(x0, y0, c0, x1, y1, c1, x2, y2, c2) {
      if (instCount > 0) flushUber();
      if (polyVertCount + 3 > MAX_POLY_VERTS) flushPoly();
      const o = polyVertCount * POLY_STRIDE_F32;
      polyF32[o] = x0; polyF32[o + 1] = y0; polyU32[o + 2] = c0;
      polyF32[o + 3] = x1; polyF32[o + 4] = y1; polyU32[o + 5] = c1;
      polyF32[o + 6] = x2; polyF32[o + 7] = y2; polyU32[o + 8] = c2;
      polyVertCount += 3;
      scheduleEndOfFrameFlush();
    }

    function sampleGradStops(stops, t) {
      const n = stops.length;
      if (n === 0) return 0xffffffff;
      if (t <= stops[0].o || n === 1) return applyAlpha(stops[0].u32, globalAlpha);
      if (t >= stops[n - 1].o) return applyAlpha(stops[n - 1].u32, globalAlpha);
      for (let i = 0; i < n - 1; i++) {
        const s0 = stops[i], s1 = stops[i + 1];
        if (t <= s1.o) {
          const span = s1.o - s0.o;
          const k = span > 1e-6 ? (t - s0.o) / span : 0;
          const u0 = s0.u32, u1 = s1.u32;
          const r = (u0 & 255) + ((u1 & 255) - (u0 & 255)) * k;
          const g = ((u0 >>> 8) & 255) + (((u1 >>> 8) & 255) - ((u0 >>> 8) & 255)) * k;
          const b = ((u0 >>> 16) & 255) + (((u1 >>> 16) & 255) - ((u0 >>> 16) & 255)) * k;
          const a = (((u0 >>> 24) & 255) + (((u1 >>> 24) & 255) - ((u0 >>> 24) & 255)) * k) * globalAlpha;
          return packRgba(r, g, b, a);
        }
      }
      return applyAlpha(stops[n - 1].u32, globalAlpha);
    }

    function sampleLinearGrad(grad, lx, ly) {
      const ga = grad._args;
      const gx = ga[2] - ga[0], gy = ga[3] - ga[1];
      const len2 = gx * gx + gy * gy;
      const t = len2 > 1e-6 ? ((lx - ga[0]) * gx + (ly - ga[1]) * gy) / len2 : 0;
      return sampleGradStops(grad._stops, t);
    }

    let m0 = 1, m1 = 0, m2 = 0, m3 = 1, tx = 0, ty = 0;
    let fillStyle = "#000000";
    let fillU32 = 0xff000000;
    let fillGrad = null;
    let fillIsComplex = false;
    let strokeStyle = "#000000";
    let strokeU32 = 0xff000000;
    let strokeIsComplex = false;
    let lineWidth = 1;
    let globalAlpha = 1;
    let globalCompositeOperation = "source-over";
    let font = "10px sans-serif";
    let textAlign = "start";
    let textBaseline = "alphabetic";
    let lineCap = "butt";
    let lineJoin = "miter";
    let miterLimit = 10;
    let shadowBlur = 0;
    let shadowColor = "rgba(0, 0, 0, 0)";
    let shadowOffsetX = 0;
    let shadowOffsetY = 0;
    let filter = "none";
    let scissorActive = false;
    let scissorX = 0, scissorY = 0, scissorW = 0, scissorH = 0;

    const STACK_CAP = 64;
    const statePool = new Array(STACK_CAP);
    for (let i = 0; i < STACK_CAP; i++) {
      statePool[i] = {
        m0: 1, m1: 0, m2: 0, m3: 1, tx: 0, ty: 0,
        fillStyle: "#000000", fillU32: 0xff000000, fillGrad: null, fillIsComplex: false,
        strokeStyle: "#000000", strokeU32: 0xff000000, strokeIsComplex: false,
        lineWidth: 1, globalAlpha: 1, globalCompositeOperation: "source-over",
        font: "10px sans-serif", textAlign: "start", textBaseline: "alphabetic",
        lineCap: "butt", lineJoin: "miter", miterLimit: 10,
        shadowBlur: 0, shadowColor: "rgba(0,0,0,0)", shadowOffsetX: 0, shadowOffsetY: 0,
        filter: "none",
        scissorActive: false, scissorX: 0, scissorY: 0, scissorW: 0, scissorH: 0,
      };
    }
    let stackTop = 0;

    function applyBlendMode(op) {
      flushAll();
      if (op === "lighter") gl.blendFunc(gl.ONE, gl.ONE);
      else if (op === "destination-in") gl.blendFunc(gl.ZERO, gl.SRC_ALPHA);
      else if (op === "destination-out") gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
      else if (op === "source-atop") gl.blendFunc(gl.DST_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      else gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }

    function applyScissor(active, x, y, w, h) {
      flushAll();
      if (active) {
        syncViewport();
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(Math.max(0, x | 0), Math.max(0, (lastH - (y + h)) | 0), Math.max(0, w | 0), Math.max(0, h | 0));
      } else {
        gl.disable(gl.SCISSOR_TEST);
      }
    }

    let pathKind = 0;
    let arcX = 0, arcY = 0, arcR = 0, arcStart = 0, arcSweep = 6.2831853;
    let rectX = 0, rectY = 0, rectW = 0, rectH = 0;
    let pathCurX = 0, pathCurY = 0;
    let hasPendingMove = false, pendingMoveX = 0, pendingMoveY = 0;
    const circleBatch = [];
    const pathOps = [];
    let pathHasCurves = false;

    function tessellateArc(x, y, r, startAngle, endAngle, ccw) {
      const dir = ccw ? -1 : 1;
      let delta = ccw ? startAngle - endAngle : endAngle - startAngle;
      if (delta >= 6.28318 || delta <= -6.28318) delta = 6.2831853;
      else delta = ((delta % 6.2831853) + 6.2831853) % 6.2831853;
      const segs = Math.max(4, Math.min(32, Math.ceil((delta * Math.max(r, 8)) / 6)));
      for (let s = 0; s <= segs; s++) {
        const a = startAngle + dir * (delta * (s / segs));
        const px = x + Math.cos(a) * r;
        const py = y + Math.sin(a) * r;
        pathOps.push(s === 0 && pathOps.length === 0 ? 0 : 1, px, py);
        pathCurX = px;
        pathCurY = py;
      }
    }

    function upgradeToComplex() {
      if (pathKind === 3) return;
      pathOps.length = 0;
      pathHasCurves = false;
      if (pathKind === 1) {
        tessellateArc(arcX, arcY, arcR, arcStart, arcStart + arcSweep, false);
      } else if (pathKind === 4) {
        for (let k = 0; k < circleBatch.length; k += 3) {
          const cx = circleBatch[k], cy = circleBatch[k + 1], cr = circleBatch[k + 2];
          pathOps.push(0, cx + cr, cy);
          tessellateArc(cx, cy, cr, 0, 6.2831853, false);
          pathOps.push(2);
        }
        circleBatch.length = 0;
      } else if (pathKind === 2) {
        pathOps.push(0, rectX, rectY);
        pathOps.push(1, rectX + rectW, rectY);
        pathOps.push(1, rectX + rectW, rectY + rectH);
        pathOps.push(1, rectX, rectY + rectH);
        pathOps.push(2);
      }
      if (hasPendingMove) {
        hasPendingMove = false;
        pathCurX = pendingMoveX;
        pathCurY = pendingMoveY;
        pathOps.push(0, pendingMoveX, pendingMoveY);
      }
      pathKind = 3;
    }

    function needsFallback(isComplexStyle) {
      return isComplexStyle || shadowBlur > 0 || (filter !== "none" && filter !== "");
    }

    const _bb = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    function resetBB() {
      _bb.minX = 1e9; _bb.minY = 1e9; _bb.maxX = -1e9; _bb.maxY = -1e9;
    }
    function expandBB(lx, ly) {
      const wx = m0 * lx + m2 * ly + tx;
      const wy = m1 * lx + m3 * ly + ty;
      if (wx < _bb.minX) _bb.minX = wx;
      if (wy < _bb.minY) _bb.minY = wy;
      if (wx > _bb.maxX) _bb.maxX = wx;
      if (wy > _bb.maxY) _bb.maxY = wy;
    }
    function computePathBB(pad) {
      resetBB();
      if (pathKind === 1) {
        expandBB(arcX - arcR, arcY - arcR);
        expandBB(arcX + arcR, arcY - arcR);
        expandBB(arcX + arcR, arcY + arcR);
        expandBB(arcX - arcR, arcY + arcR);
      } else if (pathKind === 2) {
        expandBB(rectX, rectY);
        expandBB(rectX + rectW, rectY);
        expandBB(rectX + rectW, rectY + rectH);
        expandBB(rectX, rectY + rectH);
      } else if (pathKind === 4) {
        for (let k = 0; k < circleBatch.length; k += 3) {
          const cx = circleBatch[k], cy = circleBatch[k + 1], cr = circleBatch[k + 2];
          expandBB(cx - cr, cy - cr);
          expandBB(cx + cr, cy - cr);
          expandBB(cx + cr, cy + cr);
          expandBB(cx - cr, cy + cr);
        }
      } else {
        let i = 0;
        while (i < pathOps.length) {
          const op = pathOps[i++];
          if (op === 0 || op === 1) {
            expandBB(pathOps[i++], pathOps[i++]);
          } else if (op === 3) {
            const x = pathOps[i++], y = pathOps[i++], w = pathOps[i++], h = pathOps[i++];
            expandBB(x, y); expandBB(x + w, y); expandBB(x + w, y + h); expandBB(x, y + h);
          } else if (op === 4) {
            const x = pathOps[i++], y = pathOps[i++], r = pathOps[i++];
            i += 3;
            expandBB(x - r, y - r); expandBB(x + r, y - r); expandBB(x + r, y + r); expandBB(x - r, y + r);
          } else if (op === 5) {
            expandBB(pathOps[i++], pathOps[i++]);
            expandBB(pathOps[i++], pathOps[i++]);
          } else if (op === 6) {
            expandBB(pathOps[i++], pathOps[i++]);
            expandBB(pathOps[i++], pathOps[i++]);
            expandBB(pathOps[i++], pathOps[i++]);
          }
        }
      }
      _bb.minX -= pad; _bb.minY -= pad; _bb.maxX += pad; _bb.maxY += pad;
    }

    function renderFallbackBox(drawFn, minX, minY, maxX, maxY) {
      flushAll();
      syncViewport();
      const bx = Math.max(0, Math.floor(minX));
      const by = Math.max(0, Math.floor(minY));
      const bx2 = Math.min(lastW, Math.ceil(maxX));
      const by2 = Math.min(lastH, Math.ceil(maxY));
      const bw = bx2 - bx;
      const bh = by2 - by;
      if (bw <= 0 || bh <= 0) return;

      if (fbCanvas.width < bw) fbCanvas.width = Math.max(bw, fbCanvas.width * 2);
      if (fbCanvas.height < bh) fbCanvas.height = Math.max(bh, fbCanvas.height * 2);
      fbCtx.setTransform(1, 0, 0, 1, 0, 0);
      fbCtx.clearRect(0, 0, bw, bh);

      fbCtx.setTransform(m0, m1, m2, m3, tx - bx, ty - by);
      fbCtx.fillStyle = fillStyle instanceof CentGradient ? fillStyle.getNative() : fillStyle;
      fbCtx.strokeStyle = strokeStyle instanceof CentGradient ? strokeStyle.getNative() : strokeStyle;
      fbCtx.lineWidth = lineWidth;
      fbCtx.globalAlpha = globalAlpha;
      fbCtx.font = font;
      fbCtx.textAlign = textAlign;
      fbCtx.textBaseline = textBaseline;
      fbCtx.lineCap = lineCap;
      fbCtx.lineJoin = lineJoin;
      fbCtx.miterLimit = miterLimit;
      fbCtx.shadowBlur = shadowBlur;
      fbCtx.shadowColor = shadowColor;
      fbCtx.shadowOffsetX = shadowOffsetX;
      fbCtx.shadowOffsetY = shadowOffsetY;
      fbCtx.filter = filter;

      drawFn(fbCtx);

      bindTexUpload(fbTex);
      if (fbTexW < bw || fbTexH < bh) {
        fbTexW = Math.max(fbTexW, fbCanvas.width);
        fbTexH = Math.max(fbTexH, fbCanvas.height);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, fbTexW, fbTexH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, fbCanvas.width);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, bw, bh, gl.RGBA, gl.UNSIGNED_BYTE, fbCanvas);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);

      pushTexPacked(fbTex, bx, by, bw, bh, 0, packUV(bw / fbTexW, bh / fbTexH), 1, 0, 0, 1, 0, 0, 1);
      flushUber();
      frameFb++;
    }

    function replayPathOn(c) {
      c.beginPath();
      if (pathKind === 1) {
        c.arc(arcX, arcY, arcR, arcStart, arcStart + arcSweep, false);
        return;
      }
      if (pathKind === 2) {
        c.rect(rectX, rectY, rectW, rectH);
        return;
      }
      if (pathKind === 4) {
        for (let k = 0; k < circleBatch.length; k += 3) {
          const cx = circleBatch[k], cy = circleBatch[k + 1], cr = circleBatch[k + 2];
          c.moveTo(cx + cr, cy);
          c.arc(cx, cy, cr, 0, 6.2831853, false);
        }
        return;
      }
      let i = 0;
      while (i < pathOps.length) {
        const op = pathOps[i++];
        if (op === 0) c.moveTo(pathOps[i++], pathOps[i++]);
        else if (op === 1) c.lineTo(pathOps[i++], pathOps[i++]);
        else if (op === 2) c.closePath();
        else if (op === 3) c.rect(pathOps[i++], pathOps[i++], pathOps[i++], pathOps[i++]);
        else if (op === 4) c.arc(pathOps[i++], pathOps[i++], pathOps[i++], pathOps[i++], pathOps[i++], Boolean(pathOps[i++]));
        else if (op === 5) c.quadraticCurveTo(pathOps[i++], pathOps[i++], pathOps[i++], pathOps[i++]);
        else if (op === 6) c.bezierCurveTo(pathOps[i++], pathOps[i++], pathOps[i++], pathOps[i++], pathOps[i++], pathOps[i++]);
      }
    }

    const _polyPts = [];
    const _earIdx = [];

    function pointInTri(px, py, ax, ay, bx, by, cx, cy) {
      const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
      const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
      const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
      return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
    }

    function fillSimplePolygons(colU32) {
      let i = 0;
      _polyPts.length = 0;

      function flushSubPoly() {
        let n = _polyPts.length >> 1;
        // Strip closing duplicate vertex if identical to first
        if (n > 2 && _polyPts[0] === _polyPts[(n - 1) * 2] && _polyPts[1] === _polyPts[(n - 1) * 2 + 1]) n--;
        if (n === 3 || n === 4) {
          const x0 = _polyPts[0], y0 = _polyPts[1];
          for (let k = 1; k < n - 1; k++) {
            pushTri(x0, y0, _polyPts[k * 2], _polyPts[k * 2 + 1], _polyPts[(k + 1) * 2], _polyPts[(k + 1) * 2 + 1], colU32);
          }
        } else if (n > 4) {
          let sign = 0;
          let convex = true;
          for (let k = 0; k < n; k++) {
            const ia = k * 2, ib = ((k + 1) % n) * 2, ic = ((k + 2) % n) * 2;
            const cr = (_polyPts[ib] - _polyPts[ia]) * (_polyPts[ic + 1] - _polyPts[ib + 1]) - (_polyPts[ib + 1] - _polyPts[ia + 1]) * (_polyPts[ic] - _polyPts[ib]);
            if (cr !== 0) {
              if (sign === 0) sign = cr > 0 ? 1 : -1;
              else if ((cr > 0 ? 1 : -1) !== sign) { convex = false; break; }
            }
          }
          if (convex) {
            const x0 = _polyPts[0], y0 = _polyPts[1];
            for (let k = 1; k < n - 1; k++) {
              pushTri(x0, y0, _polyPts[k * 2], _polyPts[k * 2 + 1], _polyPts[(k + 1) * 2], _polyPts[(k + 1) * 2 + 1], colU32);
            }
            _polyPts.length = 0;
            return;
          }
          let area2 = 0;
          for (let k = 0; k < n; k++) {
            const j = (k + 1) % n;
            area2 += _polyPts[k * 2] * _polyPts[j * 2 + 1] - _polyPts[j * 2] * _polyPts[k * 2 + 1];
          }
          const orient = area2 >= 0 ? 1 : -1;
          _earIdx.length = n;
          for (let k = 0; k < n; k++) _earIdx[k] = k;
          let guard = n * n;
          while (_earIdx.length > 3 && guard-- > 0) {
            const m = _earIdx.length;
            let clipped = false;
            for (let k = 0; k < m; k++) {
              const ia = _earIdx[(k + m - 1) % m] * 2;
              const ib = _earIdx[k] * 2;
              const ic = _earIdx[(k + 1) % m] * 2;
              const ax = _polyPts[ia], ay = _polyPts[ia + 1];
              const bx = _polyPts[ib], by = _polyPts[ib + 1];
              const cx = _polyPts[ic], cy = _polyPts[ic + 1];
              if (((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) * orient <= 0) continue;
              let contains = false;
              for (let p = 0; p < m; p++) {
                const ip = _earIdx[p] * 2;
                if (ip === ia || ip === ib || ip === ic) continue;
                if (pointInTri(_polyPts[ip], _polyPts[ip + 1], ax, ay, bx, by, cx, cy)) {
                  contains = true;
                  break;
                }
              }
              if (!contains) {
                pushTri(ax, ay, bx, by, cx, cy, colU32);
                _earIdx.splice(k, 1);
                clipped = true;
                break;
              }
            }
            if (!clipped) break;
          }
          if (_earIdx.length === 3) {
            const a = _earIdx[0] * 2, b = _earIdx[1] * 2, c = _earIdx[2] * 2;
            pushTri(_polyPts[a], _polyPts[a + 1], _polyPts[b], _polyPts[b + 1], _polyPts[c], _polyPts[c + 1], colU32);
          }
        }
        _polyPts.length = 0;
      }

      while (i < pathOps.length) {
        const op = pathOps[i++];
        if (op === 0) {
          flushSubPoly();
          const lx = pathOps[i++], ly = pathOps[i++];
          _polyPts.push(m0 * lx + m2 * ly + tx, m1 * lx + m3 * ly + ty);
        } else if (op === 1) {
          const lx = pathOps[i++], ly = pathOps[i++];
          _polyPts.push(m0 * lx + m2 * ly + tx, m1 * lx + m3 * ly + ty);
        } else if (op === 2) {
          flushSubPoly();
        } else if (op === 3) {
          flushSubPoly();
          const rx = pathOps[i++], ry = pathOps[i++], rw = pathOps[i++], rh = pathOps[i++];
          pushSdf(rx + rw * 0.5, ry + rh * 0.5, Math.abs(rw) * 0.5, Math.abs(rh) * 0.5, m0, m1, m2, m3, tx, ty, 2, 0, 0, 0, colU32, 0);
        }
      }
      flushSubPoly();
    }

    const _gradCols = [];
    function fillGradPolygons(grad) {
      let i = 0;
      _polyPts.length = 0;
      _gradCols.length = 0;

      function flushSub() {
        let n = _polyPts.length >> 1;
        if (n > 2 && _polyPts[0] === _polyPts[(n - 1) * 2] && _polyPts[1] === _polyPts[(n - 1) * 2 + 1]) n--;
        if (n >= 3) {
          const x0 = _polyPts[0], y0 = _polyPts[1], c0 = _gradCols[0];
          for (let k = 1; k < n - 1; k++) {
            pushTriCol(x0, y0, c0, _polyPts[k * 2], _polyPts[k * 2 + 1], _gradCols[k], _polyPts[(k + 1) * 2], _polyPts[(k + 1) * 2 + 1], _gradCols[k + 1]);
          }
        }
        _polyPts.length = 0;
        _gradCols.length = 0;
      }

      while (i < pathOps.length) {
        const op = pathOps[i++];
        if (op === 0) {
          flushSub();
          const lx = pathOps[i++], ly = pathOps[i++];
          _polyPts.push(m0 * lx + m2 * ly + tx, m1 * lx + m3 * ly + ty);
          _gradCols.push(sampleLinearGrad(grad, lx, ly));
        } else if (op === 1) {
          const lx = pathOps[i++], ly = pathOps[i++];
          _polyPts.push(m0 * lx + m2 * ly + tx, m1 * lx + m3 * ly + ty);
          _gradCols.push(sampleLinearGrad(grad, lx, ly));
        } else if (op === 2) {
          flushSub();
        } else if (op === 3) {
          flushSub();
          const rx = pathOps[i++], ry = pathOps[i++], rw = pathOps[i++], rh = pathOps[i++];
          pushLinearGradRect(rx, ry, rw, rh, grad);
        }
      }
      flushSub();
    }

    function pushGradSeg(ax, ay, bx, by, hw, c0, c1) {
      const dx = bx - ax, dy = by - ay;
      const len = Math.hypot(dx, dy);
      if (len < 1e-4) return;
      const nx = (-dy / len) * hw, ny = (dx / len) * hw;
      pushTriCol(ax + nx, ay + ny, c0, bx + nx, by + ny, c1, bx - nx, by - ny, c1);
      pushTriCol(ax + nx, ay + ny, c0, bx - nx, by - ny, c1, ax - nx, ay - ny, c0);
    }

    function strokeGradLines(grad, worldLw) {
      const hw = worldLw * 0.5;
      const multi = grad._stops.length > 2;
      let cx = 0, cy = 0, sx = 0, sy = 0, hasCur = false;
      let i = 0;
      function emitSeg(x0, y0, x1, y1) {
        const wx0 = m0 * x0 + m2 * y0 + tx, wy0 = m1 * x0 + m3 * y0 + ty;
        const wx1 = m0 * x1 + m2 * y1 + tx, wy1 = m1 * x1 + m3 * y1 + ty;
        const c0 = sampleLinearGrad(grad, x0, y0);
        const c1 = sampleLinearGrad(grad, x1, y1);
        if (multi) {
          const mx = (x0 + x1) * 0.5, my = (y0 + y1) * 0.5;
          const wmx = (wx0 + wx1) * 0.5, wmy = (wy0 + wy1) * 0.5;
          const cm = sampleLinearGrad(grad, mx, my);
          pushGradSeg(wx0, wy0, wmx, wmy, hw, c0, cm);
          pushGradSeg(wmx, wmy, wx1, wy1, hw, cm, c1);
        } else {
          pushGradSeg(wx0, wy0, wx1, wy1, hw, c0, c1);
        }
      }
      while (i < pathOps.length) {
        const op = pathOps[i++];
        if (op === 0) {
          cx = pathOps[i++]; cy = pathOps[i++];
          sx = cx; sy = cy; hasCur = true;
        } else if (op === 1) {
          const nx = pathOps[i++], ny = pathOps[i++];
          if (hasCur) emitSeg(cx, cy, nx, ny);
          cx = nx; cy = ny; hasCur = true;
        } else if (op === 2) {
          if (hasCur && (cx !== sx || cy !== sy)) {
            emitSeg(cx, cy, sx, sy);
            cx = sx; cy = sy;
          }
        } else if (op === 3) {
          const rx = pathOps[i++], ry = pathOps[i++], rw = pathOps[i++], rh = pathOps[i++];
          emitSeg(rx, ry, rx + rw, ry);
          emitSeg(rx + rw, ry, rx + rw, ry + rh);
          emitSeg(rx + rw, ry + rh, rx, ry + rh);
          emitSeg(rx, ry + rh, rx, ry);
        }
      }
    }

    function isAscii(str) {
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (c < 32 || c > 126) return false;
      }
      return true;
    }

    function pushLinearGradRect(x, y, w, h, grad) {
      const ga = grad._args;
      const gx = ga[2] - ga[0];
      const gy = ga[3] - ga[1];
      const len2 = gx * gx + gy * gy;
      if (len2 < 1e-6) return false;
      const cx = x + w * 0.5;
      const cy = y + h * 0.5;
      const invLen2 = 1 / len2;
      const dx = gx * invLen2;
      const dy = gy * invLen2;
      const t0 = (cx - ga[0]) * dx + (cy - ga[1]) * dy;
      const c0 = applyAlpha(grad._stops[0].u32, globalAlpha);
      const c1 = applyAlpha(grad._stops[grad._stops.length - 1].u32, globalAlpha);
      pushSdf(cx, cy, Math.abs(w) * 0.5, Math.abs(h) * 0.5, m0, m1, m2, m3, tx, ty, 8, dx, dy, t0, c0, c1);
      return true;
    }

    const _charGlyphs = [];
    function drawTextBatched(str, x, y, colU32, isStroke, lw) {
      const tint = applyAlpha(colU32, globalAlpha);
      if (isAscii(str)) {
        const table = getFontTable(font, isStroke, lw);
        let totalW = 0;
        let maxAscent = 0;
        let maxDescent = 0;
        const len = str.length;
        _charGlyphs.length = len;
        for (let i = 0; i < len; i++) {
          const code = str.charCodeAt(i);
          let g = table[code];
          if (g === undefined) {
            g = getTextGlyph(str[i], font, isStroke, lw);
            table[code] = g;
          }
          _charGlyphs[i] = g;
          if (g) {
            totalW += g.advW;
            if (g.ascent > maxAscent) maxAscent = g.ascent;
            if (g.descent > maxDescent) maxDescent = g.descent;
          }
        }
        let curX = x;
        if (textAlign === "center") curX -= totalW * 0.5;
        else if (textAlign === "right" || textAlign === "end") curX -= totalW;

        let baseY = y;
        if (textBaseline === "middle") baseY += (maxAscent - maxDescent) * 0.5;
        else if (textBaseline === "top" || textBaseline === "hanging") baseY += maxAscent;
        else if (textBaseline === "bottom" || textBaseline === "ideographic") baseY -= maxDescent;

        for (let i = 0; i < len; i++) {
          const g = _charGlyphs[i];
          if (!g) continue;
          if (str.charCodeAt(i) !== 32) {
            pushGlyphPacked(atlasTex, curX - g.pad, baseY - g.pad - g.ascent, g.w, g.h, g.uv0, g.uv1, m0, m1, m2, m3, tx, ty, tint);
          }
          curX += g.advW;
        }
        return;
      }

      const g = getTextGlyph(str, font, isStroke, lw);
      if (!g) return;
      let ox = x - g.pad;
      if (textAlign === "center") ox -= g.advW * 0.5;
      else if (textAlign === "right" || textAlign === "end") ox -= g.advW;
      let oy = y - g.pad - g.ascent;
      if (textBaseline === "middle") oy += (g.ascent - g.descent) * 0.5;
      else if (textBaseline === "top" || textBaseline === "hanging") oy += g.ascent;
      else if (textBaseline === "bottom" || textBaseline === "ideographic") oy -= g.descent;
      pushGlyphPacked(atlasTex, ox, oy, g.w, g.h, g.uv0, g.uv1, m0, m1, m2, m3, tx, ty, tint);
    }

    const ctx = {
      canvas,
      imageSmoothingEnabled: true,

      get fillStyle() { return fillStyle; },
      set fillStyle(v) {
        if (v === fillStyle) return;
        fillStyle = v;
        if (typeof v === "string") {
          fillGrad = null;
          fillIsComplex = false;
          fillU32 = parseColor(v);
        } else if (v instanceof CentGradient) {
          fillGrad = v;
          fillIsComplex = true;
        } else {
          fillGrad = null;
          fillIsComplex = true;
        }
      },

      get strokeStyle() { return strokeStyle; },
      set strokeStyle(v) {
        if (v === strokeStyle) return;
        strokeStyle = v;
        if (typeof v === "string") {
          strokeIsComplex = false;
          strokeU32 = parseColor(v);
        } else {
          strokeIsComplex = true;
        }
      },

      get lineWidth() { return lineWidth; },
      set lineWidth(v) { if (v > 0 && Number.isFinite(v)) lineWidth = v; },

      get globalAlpha() { return globalAlpha; },
      set globalAlpha(v) { if (Number.isFinite(v) && v >= 0 && v <= 1) globalAlpha = v; },

      get globalCompositeOperation() { return globalCompositeOperation; },
      set globalCompositeOperation(v) {
        if (v !== globalCompositeOperation) {
          globalCompositeOperation = v;
          applyBlendMode(v);
        }
      },

      get font() { return font; },
      set font(v) { if (v !== font && typeof v === "string") font = v; },
      get textAlign() { return textAlign; },
      set textAlign(v) { textAlign = v; },
      get textBaseline() { return textBaseline; },
      set textBaseline(v) { textBaseline = v; },
      get lineCap() { return lineCap; },
      set lineCap(v) { lineCap = v; },
      get lineJoin() { return lineJoin; },
      set lineJoin(v) { lineJoin = v; },
      get miterLimit() { return miterLimit; },
      set miterLimit(v) { miterLimit = v; },
      get shadowBlur() { return shadowBlur; },
      set shadowBlur(v) { shadowBlur = Number(v) || 0; },
      get shadowColor() { return shadowColor; },
      set shadowColor(v) { shadowColor = v; },
      get shadowOffsetX() { return shadowOffsetX; },
      set shadowOffsetX(v) { shadowOffsetX = Number(v) || 0; },
      get shadowOffsetY() { return shadowOffsetY; },
      set shadowOffsetY(v) { shadowOffsetY = Number(v) || 0; },
      get filter() { return filter; },
      set filter(v) { filter = v || "none"; },

      save() {
        if (stackTop >= STACK_CAP) return;
        const s = statePool[stackTop++];
        s.m0 = m0; s.m1 = m1; s.m2 = m2; s.m3 = m3; s.tx = tx; s.ty = ty;
        s.fillStyle = fillStyle; s.fillU32 = fillU32; s.fillGrad = fillGrad; s.fillIsComplex = fillIsComplex;
        s.strokeStyle = strokeStyle; s.strokeU32 = strokeU32; s.strokeIsComplex = strokeIsComplex;
        s.lineWidth = lineWidth; s.globalAlpha = globalAlpha; s.globalCompositeOperation = globalCompositeOperation;
        s.font = font; s.textAlign = textAlign; s.textBaseline = textBaseline;
        s.lineCap = lineCap; s.lineJoin = lineJoin; s.miterLimit = miterLimit;
        s.shadowBlur = shadowBlur; s.shadowColor = shadowColor;
        s.shadowOffsetX = shadowOffsetX; s.shadowOffsetY = shadowOffsetY;
        s.filter = filter;
        s.scissorActive = scissorActive; s.scissorX = scissorX; s.scissorY = scissorY;
        s.scissorW = scissorW; s.scissorH = scissorH;
      },

      restore() {
        if (stackTop <= 0) return;
        const s = statePool[--stackTop];
        const opChanged = s.globalCompositeOperation !== globalCompositeOperation;
        const scChanged =
          s.scissorActive !== scissorActive ||
          s.scissorX !== scissorX || s.scissorY !== scissorY ||
          s.scissorW !== scissorW || s.scissorH !== scissorH;
        m0 = s.m0; m1 = s.m1; m2 = s.m2; m3 = s.m3; tx = s.tx; ty = s.ty;
        fillStyle = s.fillStyle; fillU32 = s.fillU32; fillGrad = s.fillGrad; fillIsComplex = s.fillIsComplex;
        strokeStyle = s.strokeStyle; strokeU32 = s.strokeU32; strokeIsComplex = s.strokeIsComplex;
        lineWidth = s.lineWidth; globalAlpha = s.globalAlpha;
        globalCompositeOperation = s.globalCompositeOperation;
        font = s.font; textAlign = s.textAlign; textBaseline = s.textBaseline;
        lineCap = s.lineCap; lineJoin = s.lineJoin; miterLimit = s.miterLimit;
        shadowBlur = s.shadowBlur; shadowColor = s.shadowColor;
        shadowOffsetX = s.shadowOffsetX; shadowOffsetY = s.shadowOffsetY;
        filter = s.filter;
        scissorActive = s.scissorActive; scissorX = s.scissorX; scissorY = s.scissorY;
        scissorW = s.scissorW; scissorH = s.scissorH;
        if (opChanged) applyBlendMode(globalCompositeOperation);
        if (scChanged) applyScissor(scissorActive, scissorX, scissorY, scissorW, scissorH);
      },

      translate(x, y) {
        tx += m0 * x + m2 * y;
        ty += m1 * x + m3 * y;
      },

      scale(sx, sy) {
        m0 *= sx; m1 *= sx;
        m2 *= sy; m3 *= sy;
      },

      rotate(rad) {
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const nm0 = m0 * c + m2 * s;
        const nm1 = m1 * c + m3 * s;
        const nm2 = m0 * -s + m2 * c;
        const nm3 = m1 * -s + m3 * c;
        m0 = nm0; m1 = nm1; m2 = nm2; m3 = nm3;
      },

      transform(a, b, c, d, e, f) {
        const nm0 = m0 * a + m2 * b;
        const nm1 = m1 * a + m3 * b;
        const nm2 = m0 * c + m2 * d;
        const nm3 = m1 * c + m3 * d;
        const ntx = m0 * e + m2 * f + tx;
        const nty = m1 * e + m3 * f + ty;
        m0 = nm0; m1 = nm1; m2 = nm2; m3 = nm3; tx = ntx; ty = nty;
      },

      setTransform(a, b, c, d, e, f) {
        if (typeof a === "object" && a !== null) {
          m0 = a.a; m1 = a.b; m2 = a.c; m3 = a.d; tx = a.e; ty = a.f;
        } else {
          m0 = a; m1 = b; m2 = c; m3 = d; tx = e; ty = f;
        }
      },

      resetTransform() {
        m0 = 1; m1 = 0; m2 = 0; m3 = 1; tx = 0; ty = 0;
      },

      clearRect(x, y, w, h) {
        if (x === 0 && y === 0 && w >= canvas.width && h >= canvas.height && m0 === 1 && m3 === 1 && m1 === 0 && m2 === 0 && tx === 0 && ty === 0) {
          flushAll();
          syncViewport();
          gl.clearColor(0, 0, 0, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
          return;
        }
        pushSdf(x + w * 0.5, y + h * 0.5, Math.abs(w) * 0.5, Math.abs(h) * 0.5, m0, m1, m2, m3, tx, ty, 2, 0, 0, 0, 0xff000000, 0);
      },

      fillRect(x, y, w, h) {
        if (w === 0 || h === 0) return;
        if (
          !fillIsComplex &&
          !scissorActive &&
          globalAlpha >= 0.999 &&
          x === 0 && y === 0 &&
          w >= canvas.width && h >= canvas.height &&
          m0 === 1 && m3 === 1 && m1 === 0 && m2 === 0 && tx === 0 && ty === 0
        ) {
          instCount = 0;
          polyVertCount = 0;
          activeTexCount = 0;
          frameDrawCalls = 0;
          frameSdf = 0;
          framePolyTris = 0;
          frameTex = 0;
          frameFb = 0;
          frameStartMs = performance.now();
          syncViewport();
          gl.clearColor((fillU32 & 255) / 255, ((fillU32 >>> 8) & 255) / 255, ((fillU32 >>> 16) & 255) / 255, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
          frameDrawCalls++;
          scheduleEndOfFrameFlush();
          return;
        }
        if (
          fillGrad &&
          fillGrad._kind === "linear" &&
          fillGrad._stops.length === 2 &&
          shadowBlur === 0 &&
          (filter === "none" || filter === "") &&
          pushLinearGradRect(x, y, w, h, fillGrad)
        ) {
          return;
        }
        if (needsFallback(fillIsComplex)) {
          resetBB();
          expandBB(x, y); expandBB(x + w, y); expandBB(x + w, y + h); expandBB(x, y + h);
          const pad = shadowBlur * 2 + 4;
          renderFallbackBox((c) => c.fillRect(x, y, w, h), _bb.minX - pad, _bb.minY - pad, _bb.maxX + pad, _bb.maxY + pad);
          return;
        }
        pushSdf(
          x + w * 0.5, y + h * 0.5, Math.abs(w) * 0.5, Math.abs(h) * 0.5,
          m0, m1, m2, m3, tx, ty,
          2, 0, 0, 0,
          applyAlpha(fillU32, globalAlpha), 0
        );
      },

      strokeRect(x, y, w, h) {
        if (w === 0 && h === 0) return;
        if (needsFallback(strokeIsComplex)) {
          resetBB();
          expandBB(x, y); expandBB(x + w, y); expandBB(x + w, y + h); expandBB(x, y + h);
          const pad = lineWidth + shadowBlur * 2 + 4;
          renderFallbackBox((c) => c.strokeRect(x, y, w, h), _bb.minX - pad, _bb.minY - pad, _bb.maxX + pad, _bb.maxY + pad);
          return;
        }
        pushSdf(
          x + w * 0.5, y + h * 0.5, Math.abs(w) * 0.5, Math.abs(h) * 0.5,
          m0, m1, m2, m3, tx, ty,
          3, lineWidth, 0, 0,
          applyAlpha(strokeU32, globalAlpha), 0
        );
      },

      beginPath() {
        pathKind = 0;
        pathOps.length = 0;
        circleBatch.length = 0;
        hasPendingMove = false;
        pathHasCurves = false;
      },

      arc(x, y, r, startAngle, endAngle, ccw) {
        if (r < 0) return;
        let sweep = ccw ? startAngle - endAngle : endAngle - startAngle;
        if (sweep >= 6.28318 || sweep <= -6.28318) sweep = 6.2831853;
        else sweep = ((sweep % 6.2831853) + 6.2831853) % 6.2831853;
        const sa = ccw ? endAngle : startAngle;
        const isFull = sweep >= 6.28318;
        if (pathKind === 0) {
          hasPendingMove = false;
          pathKind = 1;
          arcX = x; arcY = y; arcR = r;
          arcStart = sa; arcSweep = sweep;
          return;
        }
        if (isFull && pathKind === 3 && pathOps.length === 3 && pathOps[0] === 0 && Math.abs(pathOps[1] - x) < 1e-3 && Math.abs(pathOps[2] - y) < 1e-3) {
          pathOps.length = 0;
          pathKind = 1;
          arcX = x; arcY = y; arcR = r;
          arcStart = sa; arcSweep = sweep;
          return;
        }
        if (isFull && pathKind === 1 && arcSweep >= 6.28318 && (!hasPendingMove || (Math.abs(pendingMoveX - x) < 1e-3 && Math.abs(pendingMoveY - y) < 1e-3))) {
          hasPendingMove = false;
          pathKind = 4;
          circleBatch.length = 0;
          circleBatch.push(arcX, arcY, arcR, x, y, r);
          return;
        }
        if (isFull && pathKind === 4 && (!hasPendingMove || (Math.abs(pendingMoveX - x) < 1e-3 && Math.abs(pendingMoveY - y) < 1e-3))) {
          hasPendingMove = false;
          circleBatch.push(x, y, r);
          return;
        }
        upgradeToComplex();
        tessellateArc(x, y, r, startAngle, endAngle, Boolean(ccw));
      },

      rect(x, y, w, h) {
        if (pathKind === 0 && !hasPendingMove) {
          pathKind = 2;
          rectX = x; rectY = y; rectW = w; rectH = h;
        } else {
          upgradeToComplex();
          pathOps.push(3, x, y, w, h);
        }
      },

      moveTo(x, y) {
        if ((pathKind === 1 && arcSweep >= 6.28318) || pathKind === 4) {
          hasPendingMove = true;
          pendingMoveX = x;
          pendingMoveY = y;
          pathCurX = x;
          pathCurY = y;
          return;
        }
        upgradeToComplex();
        pathCurX = x; pathCurY = y;
        pathOps.push(0, x, y);
      },

      lineTo(x, y) {
        upgradeToComplex();
        pathCurX = x; pathCurY = y;
        pathOps.push(1, x, y);
      },

      closePath() {
        if (pathKind === 3) pathOps.push(2);
      },

      quadraticCurveTo(cpx, cpy, x, y) {
        upgradeToComplex();
        const x0 = pathCurX, y0 = pathCurY;
        const steps = Math.abs(x - x0) + Math.abs(y - y0) < 6 ? 2 : 5;
        for (let s = 1; s <= steps; s++) {
          const t = s / steps, mt = 1 - t;
          pathOps.push(1, mt * mt * x0 + 2 * mt * t * cpx + t * t * x, mt * mt * y0 + 2 * mt * t * cpy + t * t * y);
        }
        pathCurX = x; pathCurY = y;
      },

      bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y) {
        upgradeToComplex();
        const x0 = pathCurX, y0 = pathCurY;
        const steps = 8;
        for (let s = 1; s <= steps; s++) {
          const t = s / steps, mt = 1 - t;
          const mt2 = mt * mt, t2 = t * t;
          pathOps.push(
            1,
            mt2 * mt * x0 + 3 * mt2 * t * cp1x + 3 * mt * t2 * cp2x + t2 * t * x,
            mt2 * mt * y0 + 3 * mt2 * t * cp1y + 3 * mt * t2 * cp2y + t2 * t * y
          );
        }
        pathCurX = x; pathCurY = y;
      },

      fill() {
        if (pathKind === 0 || globalAlpha <= 0) return;
        if (pathKind === 1 && !needsFallback(fillIsComplex)) {
          pushSdf(arcX, arcY, arcR, 0, m0, m1, m2, m3, tx, ty, 0, 0, arcStart, arcSweep, applyAlpha(fillU32, globalAlpha), 0);
          return;
        }
        if (pathKind === 4 && !needsFallback(fillIsComplex)) {
          const col = applyAlpha(fillU32, globalAlpha);
          for (let k = 0; k < circleBatch.length; k += 3) {
            pushSdf(circleBatch[k], circleBatch[k + 1], circleBatch[k + 2], 0, m0, m1, m2, m3, tx, ty, 0, 0, 0, 6.2831853, col, 0);
          }
          return;
        }
        if (
          pathKind === 1 &&
          fillGrad &&
          fillGrad._kind === "radial" &&
          fillGrad._stops.length >= 2 &&
          shadowBlur === 0 &&
          (filter === "none" || filter === "")
        ) {
          const ga = fillGrad._args;
          const r1 = Math.max(ga[5], 0.001);
          const c0 = applyAlpha(fillGrad._stops[0].u32, globalAlpha);
          const c1 = applyAlpha(fillGrad._stops[fillGrad._stops.length - 1].u32, globalAlpha);
          pushSdf(arcX, arcY, arcR, 0, m0, m1, m2, m3, tx, ty, 5, ga[2] / r1, arcStart, arcSweep, c0, c1);
          return;
        }
        if (pathKind === 2 && !needsFallback(fillIsComplex)) {
          pushSdf(
            rectX + rectW * 0.5, rectY + rectH * 0.5, Math.abs(rectW) * 0.5, Math.abs(rectH) * 0.5,
            m0, m1, m2, m3, tx, ty, 2, 0, 0, 0, applyAlpha(fillU32, globalAlpha), 0
          );
          return;
        }
        if (
          pathKind === 2 &&
          fillGrad &&
          fillGrad._kind === "linear" &&
          fillGrad._stops.length === 2 &&
          shadowBlur === 0 &&
          (filter === "none" || filter === "") &&
          pushLinearGradRect(rectX, rectY, rectW, rectH, fillGrad)
        ) {
          return;
        }
        if (pathKind === 3 && !pathHasCurves && !needsFallback(fillIsComplex)) {
          fillSimplePolygons(applyAlpha(fillU32, globalAlpha));
          return;
        }
        if (
          pathKind === 3 &&
          !pathHasCurves &&
          fillGrad &&
          fillGrad._kind === "linear" &&
          fillGrad._stops.length >= 2 &&
          (filter === "none" || filter === "")
        ) {
          fillGradPolygons(fillGrad);
          return;
        }
        computePathBB(shadowBlur * 2 + 6);
        renderFallbackBox((c) => { replayPathOn(c); c.fill(); }, _bb.minX, _bb.minY, _bb.maxX, _bb.maxY);
      },

      stroke() {
        if (pathKind === 0 || globalAlpha <= 0) return;
        if (pathKind === 1 && !needsFallback(strokeIsComplex)) {
          pushSdf(arcX, arcY, arcR, lineWidth, m0, m1, m2, m3, tx, ty, 1, 0, arcStart, arcSweep, applyAlpha(strokeU32, globalAlpha), 0);
          return;
        }
        if (pathKind === 4 && !needsFallback(strokeIsComplex)) {
          const col = applyAlpha(strokeU32, globalAlpha);
          for (let k = 0; k < circleBatch.length; k += 3) {
            pushSdf(circleBatch[k], circleBatch[k + 1], circleBatch[k + 2], lineWidth, m0, m1, m2, m3, tx, ty, 1, 0, 0, 6.2831853, col, 0);
          }
          return;
        }
        if (pathKind === 2 && !needsFallback(strokeIsComplex)) {
          pushSdf(
            rectX + rectW * 0.5, rectY + rectH * 0.5, Math.abs(rectW) * 0.5, Math.abs(rectH) * 0.5,
            m0, m1, m2, m3, tx, ty, 3, lineWidth, 0, 0, applyAlpha(strokeU32, globalAlpha), 0
          );
          return;
        }
        if (pathKind === 3 && !pathHasCurves && (filter === "none" || filter === "")) {
          const scaleAvg =
            m1 === 0 && m2 === 0
              ? 0.5 * (Math.abs(m0) + Math.abs(m3))
              : 0.5 * (Math.hypot(m0, m1) + Math.hypot(m2, m3));
          const worldLw = lineWidth * scaleAvg;
          if (!strokeIsComplex) {
            const emitPass = (lw, col) => {
              let cx = 0, cy = 0, sx = 0, sy = 0, hasCur = false;
              let i = 0;
              while (i < pathOps.length) {
                const op = pathOps[i++];
                if (op === 0) {
                  cx = pathOps[i++]; cy = pathOps[i++];
                  sx = cx; sy = cy; hasCur = true;
                } else if (op === 1) {
                  const nx = pathOps[i++]; const ny = pathOps[i++];
                  if (hasCur) {
                    pushSdf(m0 * cx + m2 * cy + tx, m1 * cx + m3 * cy + ty, m0 * nx + m2 * ny + tx, m1 * nx + m3 * ny + ty, 1, 0, 0, 1, 0, 0, 4, lw, 0, 0, col, 0);
                  }
                  cx = nx; cy = ny; hasCur = true;
                } else if (op === 2) {
                  if (hasCur && (cx !== sx || cy !== sy)) {
                    pushSdf(m0 * cx + m2 * cy + tx, m1 * cx + m3 * cy + ty, m0 * sx + m2 * sy + tx, m1 * sx + m3 * sy + ty, 1, 0, 0, 1, 0, 0, 4, lw, 0, 0, col, 0);
                    cx = sx; cy = sy;
                  }
                } else if (op === 3) {
                  const rx = pathOps[i++], ry = pathOps[i++], rw = pathOps[i++], rh = pathOps[i++];
                  pushSdf(rx + rw * 0.5, ry + rh * 0.5, Math.abs(rw) * 0.5, Math.abs(rh) * 0.5, m0, m1, m2, m3, tx, ty, 3, lw / (scaleAvg || 1), 0, 0, col, 0);
                }
              }
            };
            if (shadowBlur > 0) {
              emitPass(worldLw + shadowBlur * 1.4, applyAlpha(parseColor(shadowColor), globalAlpha * 0.35));
            }
            emitPass(worldLw, applyAlpha(strokeU32, globalAlpha));
            return;
          }
          if (strokeStyle instanceof CentGradient && strokeStyle._kind === "linear" && strokeStyle._stops.length >= 2) {
            strokeGradLines(strokeStyle, worldLw);
            return;
          }
        }
        computePathBB(lineWidth * 2 + shadowBlur * 2 + 6);
        renderFallbackBox((c) => { replayPathOn(c); c.stroke(); }, _bb.minX, _bb.minY, _bb.maxX, _bb.maxY);
      },

      clip() {
        if (pathKind === 2) {
          resetBB();
          expandBB(rectX, rectY);
          expandBB(rectX + rectW, rectY + rectH);
          scissorActive = true;
          scissorX = _bb.minX;
          scissorY = _bb.minY;
          scissorW = _bb.maxX - _bb.minX;
          scissorH = _bb.maxY - _bb.minY;
          applyScissor(true, scissorX, scissorY, scissorW, scissorH);
        }
      },

      drawImage(src, a, b, c, d, e, f, g, h) {
        if (!src || globalAlpha <= 0) return;
        const entry = getSourceTexture(src);
        if (!entry) return;

        let sx = 0, sy = 0, sw = entry.w, sh = entry.h;
        let dx = a, dy = b, dw = entry.w, dh = entry.h;
        const argc = arguments.length;
        if (argc === 5) {
          dw = c; dh = d;
        } else if (argc >= 9) {
          sx = a; sy = b; sw = c; sh = d;
          dx = e; dy = f; dw = g; dh = h;
        }
        if (dw === 0 || dh === 0 || sw === 0 || sh === 0) return;

        pushTexPacked(
          entry.tex, dx, dy, dw, dh,
          packUV(sx / entry.w, sy / entry.h),
          packUV((sx + sw) / entry.w, (sy + sh) / entry.h),
          m0, m1, m2, m3, tx, ty, globalAlpha
        );
      },

      fillText(text, x, y) {
        if (globalAlpha <= 0) return;
        const str = String(text);
        if (!str) return;
        if (needsFallback(fillIsComplex)) {
          glyphCtx.font = font;
          const tw = glyphCtx.measureText(str).width + 20;
          resetBB();
          expandBB(x - tw, y - 40); expandBB(x + tw, y + 40);
          renderFallbackBox((c) => c.fillText(str, x, y), _bb.minX, _bb.minY, _bb.maxX, _bb.maxY);
          return;
        }
        drawTextBatched(str, x, y, fillU32, false, 0);
      },

      strokeText(text, x, y) {
        if (globalAlpha <= 0) return;
        const str = String(text);
        if (!str) return;
        if (needsFallback(strokeIsComplex)) {
          glyphCtx.font = font;
          const tw = glyphCtx.measureText(str).width + 20;
          resetBB();
          expandBB(x - tw, y - 40); expandBB(x + tw, y + 40);
          renderFallbackBox((c) => c.strokeText(str, x, y), _bb.minX, _bb.minY, _bb.maxX, _bb.maxY);
          return;
        }
        drawTextBatched(str, x, y, strokeU32, true, lineWidth);
      },

      measureText(text) {
        const s = String(text);
        const k = font + "|" + s;
        let m = measureCache.get(k);
        if (m !== undefined) return m;
        glyphCtx.font = font;
        m = glyphCtx.measureText(s);
        if (measureCache.size >= 512) measureCache.clear();
        measureCache.set(k, m);
        return m;
      },

      createLinearGradient(x0, y0, x1, y1) {
        return new CentGradient("linear", [x0, y0, x1, y1], fbCtx);
      },

      createRadialGradient(x0, y0, r0, x1, y1, r1) {
        return new CentGradient("radial", [x0, y0, r0, x1, y1, r1], fbCtx);
      },

      createPattern(img, rep) {
        return fbCtx.createPattern(img, rep);
      },

      setLineDash(seg) {
        fbCtx.setLineDash(seg);
      },

      getLineDash() {
        return fbCtx.getLineDash();
      },
    };

    stats.active = true;
    return ctx;
  }

  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (type === "2d" && this.id === "canvas") {
      if (this.__centCtx) return this.__centCtx;
      try {
        const shim = createWebGL2Context2D(this);
        if (shim) {
          this.__centCtx = shim;
          return shim;
        }
      } catch (err) {
        console.warn("[cent] webgl2 shim failed:", err);
      }
    }
    return origGetContext.call(this, type, attrs);
  };
})();
