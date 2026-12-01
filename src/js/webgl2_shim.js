// WebGL2 instanced SDF + 16-slot multi-texture Canvas2D shim for #canvas.
(() => {
  "use strict";

  const cfg = window.__TIGHT_CONFIG || {};
  const stats = (window.__TIGHT_GL_STATS = {
    active: false,
    drawCalls: 0,
    sdfInstances: 0,
    polyTris: 0,
    texQuads: 0,
    fallbackDraws: 0,
    atlasEntries: 0,
    frameMs: 0,
    fps: 0,
  });

  if (cfg.webgl2_shim === false) return;

  const origGetContext = HTMLCanvasElement.prototype.getContext;

  // Track mutations on offscreen 2D canvases so static caches (walls, areas, sprite
  // slices) upload once, while dynamic 2D canvases (e.g. shared tint scratch `pu`,
  // `canvasLighting`) re-upload only when mutated. Non-2D canvases (e.g. `glCanvas`)
  // are flagged as always-dynamic.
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
        c.__tightIs2D = true;
        c.__tightDirty = (c.__tightDirty | 0) + 1;
      }
      return orig.apply(this, arguments);
    };
  }

  // ------------------------------------------------------- color cache

  const colorCache = new Map();
  let colorProbeCtx = null;

  function packRgba(r, g, b, a) {
    const ri = r < 0 ? 0 : r > 255 ? 255 : r | 0;
    const gi = g < 0 ? 0 : g > 255 ? 255 : g | 0;
    const bi = b < 0 ? 0 : b > 255 ? 255 : b | 0;
    const ai = a < 0 ? 0 : a > 255 ? 255 : a | 0;
    return (ri | (gi << 8) | (bi << 16) | (ai << 24)) >>> 0;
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
    const s = str.trim();
    const len = s.length;

    if (len > 0 && s.charCodeAt(0) === 35) {
      if (len === 7) {
        const r = (hexDigit(s.charCodeAt(1)) << 4) | hexDigit(s.charCodeAt(2));
        const g = (hexDigit(s.charCodeAt(3)) << 4) | hexDigit(s.charCodeAt(4));
        const b = (hexDigit(s.charCodeAt(5)) << 4) | hexDigit(s.charCodeAt(6));
        packed = packRgba(r, g, b, 255);
      } else if (len === 4) {
        const r = hexDigit(s.charCodeAt(1)) * 17;
        const g = hexDigit(s.charCodeAt(2)) * 17;
        const b = hexDigit(s.charCodeAt(3)) * 17;
        packed = packRgba(r, g, b, 255);
      } else if (len === 9) {
        const r = (hexDigit(s.charCodeAt(1)) << 4) | hexDigit(s.charCodeAt(2));
        const g = (hexDigit(s.charCodeAt(3)) << 4) | hexDigit(s.charCodeAt(4));
        const b = (hexDigit(s.charCodeAt(5)) << 4) | hexDigit(s.charCodeAt(6));
        const a = (hexDigit(s.charCodeAt(7)) << 4) | hexDigit(s.charCodeAt(8));
        packed = packRgba(r, g, b, a);
      } else if (len === 5) {
        const r = hexDigit(s.charCodeAt(1)) * 17;
        const g = hexDigit(s.charCodeAt(2)) * 17;
        const b = hexDigit(s.charCodeAt(3)) * 17;
        const a = hexDigit(s.charCodeAt(4)) * 17;
        packed = packRgba(r, g, b, a);
      }
    } else if (s.startsWith("rgba(") || s.startsWith("rgb(")) {
      const inner = s.slice(s.indexOf("(") + 1, s.lastIndexOf(")"));
      const parts = inner.split(",");
      if (parts.length >= 3) {
        const r = parseFloat(parts[0]);
        const g = parseFloat(parts[1]);
        const b = parseFloat(parts[2]);
        const a = parts.length >= 4 ? Math.round(parseFloat(parts[3]) * 255) : 255;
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

  // ------------------------------------------------------- lightweight gradients

  class TightGradient {
    constructor(kind, args, fbCtx) {
      this._kind = kind; // "radial" | "linear"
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

  // ------------------------------------------------------- shaders

  // Modes:
  //   0: fill circle (solid)
  //   1: stroke circle (solid)
  //   2: fill rect (solid)
  //   3: stroke rect (solid)
  //   4: line segment (world space)
  //   5: radial-gradient circle (aColor = inner, aColor2 = outer, aAux.y = r0/r1)
  const SDF_VS = `#version 300 es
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

  void main() {
    float mode = aAux.x;
    float scaleX = length(aMat.xy);
    float scaleY = length(aMat.zw);
    float invScale = 1.0 / max(0.5 * (scaleX + scaleY), 0.001);
    float aa = 1.15 * invScale;

    vec2 localPos;
    vec2 worldPos;

    if (mode < 1.5 || mode > 4.5) {
      // Circle (mode 0 fill, 1 stroke, 5 radial gradient)
      float r = aGeom.z;
      float lw = aGeom.w;
      float pad = (mode > 0.5 && mode < 1.5 ? lw * 0.5 : 0.0) + aa * 1.5;
      float extent = r + pad;
      vLocal = aCorner * extent;
      localPos = aGeom.xy + vLocal;
      worldPos = vec2(
        aMat.x * localPos.x + aMat.z * localPos.y + aTrans.x,
        aMat.y * localPos.x + aMat.w * localPos.y + aTrans.y
      );
      vParams = vec4(r, mode > 4.5 ? aAux.y : lw * 0.5, mode, aa);
      vAngles = aAux.zw;
    } else if (mode < 3.5) {
      // Rect (mode 2 fill, 3 stroke)
      float hw = aGeom.z;
      float hh = aGeom.w;
      float lw = aAux.y;
      float pad = (mode > 2.5 ? lw * 0.5 : 0.0) + aa;
      vLocal = aCorner * vec2(hw + pad, hh + pad);
      localPos = aGeom.xy + vLocal;
      worldPos = vec2(
        aMat.x * localPos.x + aMat.z * localPos.y + aTrans.x,
        aMat.y * localPos.x + aMat.w * localPos.y + aTrans.y
      );
      vParams = vec4(hw, mode > 2.5 ? lw * 0.5 : hh, mode, aa);
      vAngles = vec2(hh, 0.0);
    } else {
      // Line segment (mode 4, world space)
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

    vec2 clip = (worldPos / uViewport) * 2.0 - 1.0;
    gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
    vColor = aColor;
    vColor2 = aColor2;
  }`;

  const SDF_FS = `#version 300 es
  precision highp float;

  in vec2 vLocal;
  in vec4 vParams;
  in vec2 vAngles;
  in vec4 vColor;
  in vec4 vColor2;

  out vec4 outColor;

  void main() {
    float mode = vParams.z;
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
      // Radial gradient circle: vParams.x = r1, vParams.y = r0/r1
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

  // Simple solid-color polygon triangle shader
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

  // 16-slot multi-textured instanced quad shader
  const TEX_VS = `#version 300 es
  precision highp float;

  layout(location = 0) in vec2 aCorner;
  layout(location = 1) in vec4 aDst;
  layout(location = 2) in vec4 aUV;
  layout(location = 3) in vec4 aMat;
  layout(location = 4) in vec2 aTrans;
  layout(location = 5) in vec2 aAlphaSlot; // (alpha, texSlot)

  uniform vec2 uViewport;

  out vec2 vUV;
  out float vAlpha;
  flat out int vSlot;

  void main() {
    vec2 localPos = aDst.xy + aCorner * aDst.zw;
    vec2 worldPos = vec2(
      aMat.x * localPos.x + aMat.z * localPos.y + aTrans.x,
      aMat.y * localPos.x + aMat.w * localPos.y + aTrans.y
    );
    vec2 clip = (worldPos / uViewport) * 2.0 - 1.0;
    gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
    vUV = mix(aUV.xy, aUV.zw, aCorner);
    vAlpha = aAlphaSlot.x;
    vSlot = int(aAlphaSlot.y + 0.5);
  }`;

  const TEX_FS = `#version 300 es
  precision highp float;

  in vec2 vUV;
  in float vAlpha;
  flat in int vSlot;

  uniform sampler2D uTex[16];

  out vec4 outColor;

  void main() {
    vec4 texel;
    switch (vSlot) {
      case 0:  texel = texture(uTex[0], vUV); break;
      case 1:  texel = texture(uTex[1], vUV); break;
      case 2:  texel = texture(uTex[2], vUV); break;
      case 3:  texel = texture(uTex[3], vUV); break;
      case 4:  texel = texture(uTex[4], vUV); break;
      case 5:  texel = texture(uTex[5], vUV); break;
      case 6:  texel = texture(uTex[6], vUV); break;
      case 7:  texel = texture(uTex[7], vUV); break;
      case 8:  texel = texture(uTex[8], vUV); break;
      case 9:  texel = texture(uTex[9], vUV); break;
      case 10: texel = texture(uTex[10], vUV); break;
      case 11: texel = texture(uTex[11], vUV); break;
      case 12: texel = texture(uTex[12], vUV); break;
      case 13: texel = texture(uTex[13], vUV); break;
      case 14: texel = texture(uTex[14], vUV); break;
      default: texel = texture(uTex[15], vUV); break;
    }
    outColor = texel * vAlpha;
  }`;

  function compileShader(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error("Shader compile failed: " + log);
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
      throw new Error("Program link failed: " + log);
    }
    return prog;
  }

  // ------------------------------------------------------- WebGL2 Renderer

  function createWebGL2Context2D(canvas) {
    const gl = origGetContext.call(canvas, "webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      desynchronized: true,
      powerPreference: "high-performance",
    });
    if (!gl) return null;

    const sdfProg = createProgram(gl, SDF_VS, SDF_FS);
    const sdfViewportLoc = gl.getUniformLocation(sdfProg, "uViewport");

    const polyProg = createProgram(gl, POLY_VS, POLY_FS);
    const polyViewportLoc = gl.getUniformLocation(polyProg, "uViewport");

    const texProg = createProgram(gl, TEX_VS, TEX_FS);
    const texViewportLoc = gl.getUniformLocation(texProg, "uViewport");
    gl.useProgram(texProg);
    const texUnits = new Int32Array(16);
    for (let i = 0; i < 16; i++) texUnits[i] = i;
    gl.uniform1iv(gl.getUniformLocation(texProg, "uTex"), texUnits);

    // --- 1. SDF Instanced Buffer (16 floats = 64 bytes per instance) ---
    const MAX_SDF = 16384;
    const SDF_STRIDE_F32 = 16;
    const SDF_STRIDE_BYTES = SDF_STRIDE_F32 * 4;
    const sdfBufRaw = new ArrayBuffer(MAX_SDF * SDF_STRIDE_BYTES);
    const sdfF32 = new Float32Array(sdfBufRaw);
    const sdfU32 = new Uint32Array(sdfBufRaw);
    let sdfCount = 0;

    const sdfVao = gl.createVertexArray();
    gl.bindVertexArray(sdfVao);

    const sdfQuadVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, sdfQuadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const sdfInstVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, sdfInstVbo);
    gl.bufferData(gl.ARRAY_BUFFER, sdfBufRaw.byteLength, gl.STREAM_DRAW);

    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, SDF_STRIDE_BYTES, 0);
    gl.vertexAttribDivisor(1, 1);

    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, SDF_STRIDE_BYTES, 16);
    gl.vertexAttribDivisor(2, 1);

    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 2, gl.FLOAT, false, SDF_STRIDE_BYTES, 32);
    gl.vertexAttribDivisor(3, 1);

    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 4, gl.FLOAT, false, SDF_STRIDE_BYTES, 40);
    gl.vertexAttribDivisor(4, 1);

    gl.enableVertexAttribArray(5);
    gl.vertexAttribPointer(5, 4, gl.UNSIGNED_BYTE, true, SDF_STRIDE_BYTES, 56);
    gl.vertexAttribDivisor(5, 1);

    gl.enableVertexAttribArray(6);
    gl.vertexAttribPointer(6, 4, gl.UNSIGNED_BYTE, true, SDF_STRIDE_BYTES, 60);
    gl.vertexAttribDivisor(6, 1);

    // --- 2. Polygon Triangle Buffer (3 floats = 12 bytes per vertex: x, y, u32 color) ---
    const MAX_POLY_VERTS = 24576;
    const POLY_STRIDE_F32 = 3;
    const POLY_STRIDE_BYTES = POLY_STRIDE_F32 * 4;
    const polyBufRaw = new ArrayBuffer(MAX_POLY_VERTS * POLY_STRIDE_BYTES);
    const polyF32 = new Float32Array(polyBufRaw);
    const polyU32 = new Uint32Array(polyBufRaw);
    let polyVertCount = 0;

    const polyVao = gl.createVertexArray();
    gl.bindVertexArray(polyVao);

    const polyVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, polyVbo);
    gl.bufferData(gl.ARRAY_BUFFER, polyBufRaw.byteLength, gl.STREAM_DRAW);

    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, POLY_STRIDE_BYTES, 0);

    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, POLY_STRIDE_BYTES, 8);

    // --- 3. Multi-Textured Quad Instanced Buffer (16 floats = 64 bytes per instance) ---
    const MAX_TEX = 4096;
    const TEX_STRIDE_F32 = 16;
    const TEX_STRIDE_BYTES = TEX_STRIDE_F32 * 4;
    const texF32 = new Float32Array(MAX_TEX * TEX_STRIDE_F32);
    let texCount = 0;
    const activeTextures = new Array(16);
    let activeTexCount = 0;

    const texVao = gl.createVertexArray();
    gl.bindVertexArray(texVao);

    const texQuadVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, texQuadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const texInstVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, texInstVbo);
    gl.bufferData(gl.ARRAY_BUFFER, texF32.byteLength, gl.STREAM_DRAW);

    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, TEX_STRIDE_BYTES, 0);
    gl.vertexAttribDivisor(1, 1);

    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, TEX_STRIDE_BYTES, 16);
    gl.vertexAttribDivisor(2, 1);

    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, TEX_STRIDE_BYTES, 32);
    gl.vertexAttribDivisor(3, 1);

    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 2, gl.FLOAT, false, TEX_STRIDE_BYTES, 48);
    gl.vertexAttribDivisor(4, 1);

    gl.enableVertexAttribArray(5);
    gl.vertexAttribPointer(5, 2, gl.FLOAT, false, TEX_STRIDE_BYTES, 56);
    gl.vertexAttribDivisor(5, 1);

    gl.bindVertexArray(null);

    // GL state
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);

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

    // --- Texture Cache for drawImage ---
    const texCache = new WeakMap();

    function isTexQueued(tex) {
      for (let i = 0; i < activeTexCount; i++) {
        if (activeTextures[i] === tex) return true;
      }
      return false;
    }

    function getSourceTexture(src) {
      if (src instanceof HTMLImageElement && (!src.complete || src.naturalWidth === 0)) {
        return null;
      }
      const w = src.naturalWidth || src.videoWidth || src.width || 0;
      const h = src.naturalHeight || src.videoHeight || src.height || 0;
      if (w <= 0 || h <= 0) return null;

      let entry = texCache.get(src);
      const isCanvas = src instanceof HTMLCanvasElement;
      // Non-2D canvases (e.g. Evades' glLighting WebGL canvas) don't trigger our 2D dirty hook,
      // so always re-upload them when drawn.
      const isWebGLCanvas = isCanvas && !src.__tightIs2D;
      const dirtyVer = isCanvas ? src.__tightDirty | 0 : 0;

      if (!entry) {
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
        entry = { tex, w, h, ver: dirtyVer };
        texCache.set(src, entry);
      } else if (isWebGLCanvas || (isCanvas && (entry.ver !== dirtyVer || entry.w !== w || entry.h !== h))) {
        // CRITICAL: flush any pending quads that reference the OLD contents of this
        // canvas (e.g. Evades' shared tint canvas `pu`) BEFORE overwriting the GPU texture!
        if (texCount > 0 && isTexQueued(entry.tex)) {
          flushTex();
        }
        gl.bindTexture(gl.TEXTURE_2D, entry.tex);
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

    // --- Zero-Readback Shelf-Packed Text Atlas (1024x1024) ---
    const ATLAS_SIZE = 1024;
    const glyphCanvas = document.createElement("canvas");
    glyphCanvas.width = 256;
    glyphCanvas.height = 64;
    const glyphCtx = origGetContext.call(glyphCanvas, "2d");

    const atlasTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, atlasTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, ATLAS_SIZE, ATLAS_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    const atlasMap = new Map();
    let atlasX = 2;
    let atlasY = 2;
    let atlasRowH = 0;

    function resetAtlas() {
      atlasMap.clear();
      atlasX = 2;
      atlasY = 2;
      atlasRowH = 0;
      gl.bindTexture(gl.TEXTURE_2D, atlasTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, ATLAS_SIZE, ATLAS_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }

    function getTextGlyph(text, font, style, isStroke, lineWidth) {
      const key = (isStroke ? "S|" : "F|") + font + "|" + style + "|" + (isStroke ? lineWidth : 0) + "|" + text;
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
        if (texCount > 0 && isTexQueued(atlasTex)) flushTex();
        resetAtlas();
      }

      const gx = atlasX;
      const gy = atlasY;
      atlasX += tw + 2;
      if (th > atlasRowH) atlasRowH = th;

      if (glyphCanvas.width !== tw || glyphCanvas.height !== th) {
        glyphCanvas.width = tw;
        glyphCanvas.height = th;
      } else {
        glyphCtx.clearRect(0, 0, tw, th);
      }

      glyphCtx.font = font;
      glyphCtx.textAlign = "left";
      glyphCtx.textBaseline = "alphabetic";
      const drawX = pad;
      const drawY = pad + ascent;
      if (isStroke) {
        glyphCtx.strokeStyle = style;
        glyphCtx.lineWidth = lineWidth;
        glyphCtx.lineJoin = "round";
        glyphCtx.strokeText(text, drawX, drawY);
      } else {
        glyphCtx.fillStyle = style;
        glyphCtx.fillText(text, drawX, drawY);
      }

      // Direct GPU-to-GPU upload from small glyphCanvas (ZERO getImageData readback!)
      gl.bindTexture(gl.TEXTURE_2D, atlasTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, gx, gy, gl.RGBA, gl.UNSIGNED_BYTE, glyphCanvas);

      const entry = {
        u0: gx / ATLAS_SIZE,
        v0: gy / ATLAS_SIZE,
        u1: (gx + tw) / ATLAS_SIZE,
        v1: (gy + th) / ATLAS_SIZE,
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

    // --- Tight Bounding-Box 2D Scratch Fallback ---
    const fbCanvas = document.createElement("canvas");
    fbCanvas.width = 128;
    fbCanvas.height = 128;
    const fbCtx = origGetContext.call(fbCanvas, "2d");
    const fbTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, fbTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    let fbTexW = 0;
    let fbTexH = 0;

    // --- Frame Telemetry ---
    let frameDrawCalls = 0;
    let frameSdf = 0;
    let framePolyTris = 0;
    let frameTex = 0;
    let frameFb = 0;
    let frameStartMs = performance.now();
    let fpsFrames = 0;
    let fpsLastMs = frameStartMs;
    let flushPending = false;

    function scheduleEndOfFrameFlush() {
      if (flushPending) return;
      flushPending = true;
      queueMicrotask(() => {
        flushPending = false;
        flushAll();
        const now = performance.now();
        stats.frameMs = now - frameStartMs;
        stats.drawCalls = frameDrawCalls;
        stats.sdfInstances = frameSdf;
        stats.polyTris = framePolyTris;
        stats.texQuads = frameTex;
        stats.fallbackDraws = frameFb;
        fpsFrames++;
        const dt = now - fpsLastMs;
        if (dt >= 400) {
          stats.fps = Math.round((fpsFrames * 1000) / dt);
          fpsFrames = 0;
          fpsLastMs = now;
        }
      });
    }

    function flushSdf() {
      if (sdfCount === 0) return;
      syncViewport();
      gl.useProgram(sdfProg);
      gl.uniform2f(sdfViewportLoc, lastW, lastH);
      gl.bindVertexArray(sdfVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, sdfInstVbo);
      gl.bufferData(gl.ARRAY_BUFFER, sdfF32.subarray(0, sdfCount * SDF_STRIDE_F32), gl.STREAM_DRAW);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, sdfCount);
      frameDrawCalls++;
      frameSdf += sdfCount;
      sdfCount = 0;
    }

    function flushPoly() {
      if (polyVertCount === 0) return;
      syncViewport();
      gl.useProgram(polyProg);
      gl.uniform2f(polyViewportLoc, lastW, lastH);
      gl.bindVertexArray(polyVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, polyVbo);
      gl.bufferData(gl.ARRAY_BUFFER, polyF32.subarray(0, polyVertCount * POLY_STRIDE_F32), gl.STREAM_DRAW);
      gl.drawArrays(gl.TRIANGLES, 0, polyVertCount);
      frameDrawCalls++;
      framePolyTris += (polyVertCount / 3) | 0;
      polyVertCount = 0;
    }

    function flushTex() {
      if (texCount === 0 || activeTexCount === 0) return;
      syncViewport();
      gl.useProgram(texProg);
      gl.uniform2f(texViewportLoc, lastW, lastH);
      for (let i = 0; i < activeTexCount; i++) {
        gl.activeTexture(gl.TEXTURE0 + i);
        gl.bindTexture(gl.TEXTURE_2D, activeTextures[i]);
      }
      gl.bindVertexArray(texVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, texInstVbo);
      gl.bufferData(gl.ARRAY_BUFFER, texF32.subarray(0, texCount * TEX_STRIDE_F32), gl.STREAM_DRAW);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, texCount);
      frameDrawCalls++;
      frameTex += texCount;
      texCount = 0;
      activeTexCount = 0;
    }

    function flushAll() {
      if (sdfCount > 0) flushSdf();
      if (polyVertCount > 0) flushPoly();
      if (texCount > 0) flushTex();
    }

    function pushSdf(g0, g1, g2, g3, m0, m1, m2, m3, tx, ty, mode, param, a0, a1, col1, col2) {
      if (polyVertCount > 0) flushPoly();
      if (texCount > 0) flushTex();
      if (sdfCount >= MAX_SDF) flushSdf();
      const o = sdfCount * SDF_STRIDE_F32;
      sdfF32[o] = g0;
      sdfF32[o + 1] = g1;
      sdfF32[o + 2] = g2;
      sdfF32[o + 3] = g3;
      sdfF32[o + 4] = m0;
      sdfF32[o + 5] = m1;
      sdfF32[o + 6] = m2;
      sdfF32[o + 7] = m3;
      sdfF32[o + 8] = tx;
      sdfF32[o + 9] = ty;
      sdfF32[o + 10] = mode;
      sdfF32[o + 11] = param;
      sdfF32[o + 12] = a0;
      sdfF32[o + 13] = a1;
      sdfU32[o + 14] = col1;
      sdfU32[o + 15] = col2;
      sdfCount++;
      scheduleEndOfFrameFlush();
    }

    function pushTri(x0, y0, x1, y1, x2, y2, colU32) {
      if (sdfCount > 0) flushSdf();
      if (texCount > 0) flushTex();
      if (polyVertCount + 3 > MAX_POLY_VERTS) flushPoly();
      const o = polyVertCount * POLY_STRIDE_F32;
      polyF32[o] = x0; polyF32[o + 1] = y0; polyU32[o + 2] = colU32;
      polyF32[o + 3] = x1; polyF32[o + 4] = y1; polyU32[o + 5] = colU32;
      polyF32[o + 6] = x2; polyF32[o + 7] = y2; polyU32[o + 8] = colU32;
      polyVertCount += 3;
      scheduleEndOfFrameFlush();
    }

    function pushTex(tex, dx, dy, dw, dh, u0, v0, u1, v1, m0, m1, m2, m3, tx, ty, alpha) {
      if (sdfCount > 0) flushSdf();
      if (polyVertCount > 0) flushPoly();
      let slot = -1;
      for (let i = 0; i < activeTexCount; i++) {
        if (activeTextures[i] === tex) {
          slot = i;
          break;
        }
      }
      if (slot === -1) {
        if (activeTexCount >= 16 || texCount >= MAX_TEX) {
          flushTex();
        }
        slot = activeTexCount;
        activeTextures[activeTexCount++] = tex;
      } else if (texCount >= MAX_TEX) {
        flushTex();
        slot = 0;
        activeTextures[0] = tex;
        activeTexCount = 1;
      }
      const o = texCount * TEX_STRIDE_F32;
      texF32[o] = dx;
      texF32[o + 1] = dy;
      texF32[o + 2] = dw;
      texF32[o + 3] = dh;
      texF32[o + 4] = u0;
      texF32[o + 5] = v0;
      texF32[o + 6] = u1;
      texF32[o + 7] = v1;
      texF32[o + 8] = m0;
      texF32[o + 9] = m1;
      texF32[o + 10] = m2;
      texF32[o + 11] = m3;
      texF32[o + 12] = tx;
      texF32[o + 13] = ty;
      texF32[o + 14] = alpha;
      texF32[o + 15] = slot;
      texCount++;
      scheduleEndOfFrameFlush();
    }

    // --- Zero-GC Pre-Allocated State Stack ---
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
    let imageSmoothingEnabled = true;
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
        filter: "none", imageSmoothingEnabled: true,
        scissorActive: false, scissorX: 0, scissorY: 0, scissorW: 0, scissorH: 0,
      };
    }
    let stackTop = 0;

    function applyBlendMode(op) {
      flushAll();
      if (op === "lighter") {
        gl.blendFunc(gl.ONE, gl.ONE);
      } else if (op === "destination-in") {
        gl.blendFunc(gl.ZERO, gl.SRC_ALPHA);
      } else if (op === "destination-out") {
        gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
      } else if (op === "source-atop") {
        gl.blendFunc(gl.DST_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      } else {
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      }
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

    // --- Zero-Allocation Fast-Path Shape Recorder ---
    // pathKind: 0 = empty, 1 = single arc, 2 = single rect, 3 = poly/complex
    let pathKind = 0;
    let arcX = 0, arcY = 0, arcR = 0, arcStart = 0, arcSweep = 6.2831853;
    let rectX = 0, rectY = 0, rectW = 0, rectH = 0;
    const pathOps = [];
    let pathHasCurves = false;

    function upgradeToComplex() {
      if (pathKind === 3) return;
      pathOps.length = 0;
      pathHasCurves = false;
      if (pathKind === 1) {
        pathOps.push(4, arcX, arcY, arcR, arcStart, arcStart + arcSweep, 0);
        pathHasCurves = true;
      } else if (pathKind === 2) {
        pathOps.push(0, rectX, rectY);
        pathOps.push(1, rectX + rectW, rectY);
        pathOps.push(1, rectX + rectW, rectY + rectH);
        pathOps.push(1, rectX, rectY + rectH);
        pathOps.push(2);
      }
      pathKind = 3;
    }

    function needsFallback(isComplexStyle) {
      return isComplexStyle || shadowBlur > 0 || (filter !== "none" && filter !== "");
    }

    // Compute tight world-space bounding box for fallback draws (avoids 1920x1080 uploads!)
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
      } else {
        let i = 0;
        while (i < pathOps.length) {
          const op = pathOps[i++];
          if (op === 0 || op === 1) {
            expandBB(pathOps[i++], pathOps[i++]);
          } else if (op === 2) {
            // closePath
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

      if (fbCanvas.width !== bw || fbCanvas.height !== bh) {
        fbCanvas.width = bw;
        fbCanvas.height = bh;
      } else {
        fbCtx.setTransform(1, 0, 0, 1, 0, 0);
        fbCtx.clearRect(0, 0, bw, bh);
      }

      fbCtx.setTransform(m0, m1, m2, m3, tx - bx, ty - by);
      fbCtx.fillStyle = fillStyle instanceof TightGradient ? fillStyle.getNative() : fillStyle;
      fbCtx.strokeStyle = strokeStyle instanceof TightGradient ? strokeStyle.getNative() : strokeStyle;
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

      gl.bindTexture(gl.TEXTURE_2D, fbTex);
      if (fbTexW !== bw || fbTexH !== bh) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, fbCanvas);
        fbTexW = bw;
        fbTexH = bh;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, fbCanvas);
      }
      pushTex(fbTex, bx, by, bw, bh, 0, 0, 1, 1, 1, 0, 0, 1, 0, 0, 1);
      flushTex();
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
      let i = 0;
      while (i < pathOps.length) {
        const op = pathOps[i++];
        if (op === 0) {
          c.moveTo(pathOps[i++], pathOps[i++]);
        } else if (op === 1) {
          c.lineTo(pathOps[i++], pathOps[i++]);
        } else if (op === 2) {
          c.closePath();
        } else if (op === 3) {
          c.rect(pathOps[i++], pathOps[i++], pathOps[i++], pathOps[i++]);
        } else if (op === 4) {
          c.arc(pathOps[i++], pathOps[i++], pathOps[i++], pathOps[i++], pathOps[i++], Boolean(pathOps[i++]));
        } else if (op === 5) {
          c.quadraticCurveTo(pathOps[i++], pathOps[i++], pathOps[i++], pathOps[i++]);
        } else if (op === 6) {
          c.bezierCurveTo(
            pathOps[i++], pathOps[i++],
            pathOps[i++], pathOps[i++],
            pathOps[i++], pathOps[i++]
          );
        }
      }
    }

    // Fast convex/simple polygon fan triangulation into POLY_PROG (zero fallback!)
    const _polyPts = [];
    function fillSimplePolygons(colU32) {
      let i = 0;
      _polyPts.length = 0;

      function flushSubPoly() {
        const n = _polyPts.length >> 1;
        if (n >= 3) {
          const x0 = _polyPts[0], y0 = _polyPts[1];
          for (let k = 1; k < n - 1; k++) {
            pushTri(
              x0, y0,
              _polyPts[k * 2], _polyPts[k * 2 + 1],
              _polyPts[(k + 1) * 2], _polyPts[(k + 1) * 2 + 1],
              colU32
            );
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

    // --- Fake CanvasRenderingContext2D ---
    const ctx = {
      canvas,

      get fillStyle() { return fillStyle; },
      set fillStyle(v) {
        fillStyle = v;
        if (typeof v === "string") {
          fillGrad = null;
          fillIsComplex = false;
          fillU32 = parseColor(v);
        } else if (v instanceof TightGradient) {
          fillGrad = v;
          fillIsComplex = true;
        } else {
          fillGrad = null;
          fillIsComplex = true;
        }
      },

      get strokeStyle() { return strokeStyle; },
      set strokeStyle(v) {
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
      set font(v) { if (typeof v === "string") font = v; },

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

      get imageSmoothingEnabled() { return imageSmoothingEnabled; },
      set imageSmoothingEnabled(v) { imageSmoothingEnabled = Boolean(v); },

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
        s.filter = filter; s.imageSmoothingEnabled = imageSmoothingEnabled;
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
        filter = s.filter; imageSmoothingEnabled = s.imageSmoothingEnabled;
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
        // Full-canvas opaque clear (Evades prepareCanvas starts every frame here)
        if (
          !fillIsComplex &&
          !scissorActive &&
          globalAlpha >= 0.999 &&
          x === 0 && y === 0 &&
          w >= canvas.width && h >= canvas.height &&
          m0 === 1 && m3 === 1 && m1 === 0 && m2 === 0 && tx === 0 && ty === 0
        ) {
          sdfCount = 0;
          polyVertCount = 0;
          texCount = 0;
          activeTexCount = 0;
          frameDrawCalls = 0;
          frameSdf = 0;
          framePolyTris = 0;
          frameTex = 0;
          frameFb = 0;
          frameStartMs = performance.now();
          syncViewport();
          const r = (fillU32 & 255) / 255;
          const g = ((fillU32 >>> 8) & 255) / 255;
          const b = ((fillU32 >>> 16) & 255) / 255;
          gl.clearColor(r, g, b, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
          frameDrawCalls++;
          scheduleEndOfFrameFlush();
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
        pathHasCurves = false;
      },

      arc(x, y, r, startAngle, endAngle, ccw) {
        if (r < 0) return;
        let sweep = ccw ? startAngle - endAngle : endAngle - startAngle;
        if (sweep >= 6.28318 || sweep <= -6.28318) {
          sweep = 6.2831853;
        } else {
          sweep = ((sweep % 6.2831853) + 6.2831853) % 6.2831853;
        }
        const sa = ccw ? endAngle : startAngle;
        if (pathKind === 0) {
          pathKind = 1;
          arcX = x; arcY = y; arcR = r;
          arcStart = sa; arcSweep = sweep;
        } else {
          upgradeToComplex();
          pathOps.push(4, x, y, r, startAngle, endAngle, ccw ? 1 : 0);
          pathHasCurves = true;
        }
      },

      rect(x, y, w, h) {
        if (pathKind === 0) {
          pathKind = 2;
          rectX = x; rectY = y; rectW = w; rectH = h;
        } else {
          upgradeToComplex();
          pathOps.push(3, x, y, w, h);
        }
      },

      moveTo(x, y) {
        upgradeToComplex();
        pathOps.push(0, x, y);
      },

      lineTo(x, y) {
        upgradeToComplex();
        pathOps.push(1, x, y);
      },

      closePath() {
        if (pathKind === 3) pathOps.push(2);
      },

      quadraticCurveTo(cpx, cpy, x, y) {
        upgradeToComplex();
        pathOps.push(5, cpx, cpy, x, y);
        pathHasCurves = true;
      },

      bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y) {
        upgradeToComplex();
        pathOps.push(6, cp1x, cp1y, cp2x, cp2y, x, y);
        pathHasCurves = true;
      },

      fill() {
        if (pathKind === 0) return;
        // Fast path: solid circle/arc
        if (pathKind === 1 && !needsFallback(fillIsComplex)) {
          pushSdf(
            arcX, arcY, arcR, 0,
            m0, m1, m2, m3, tx, ty,
            0, 0, arcStart, arcSweep,
            applyAlpha(fillU32, globalAlpha), 0
          );
          return;
        }
        // Fast path: radial-gradient circle (barrier aura, glow, dynamic lighting)
        if (
          pathKind === 1 &&
          fillGrad &&
          fillGrad._kind === "radial" &&
          fillGrad._stops.length >= 2 &&
          shadowBlur === 0 &&
          (filter === "none" || filter === "")
        ) {
          const ga = fillGrad._args;
          const r0 = ga[2];
          const r1 = Math.max(ga[5], 0.001);
          const c0 = applyAlpha(fillGrad._stops[0].u32, globalAlpha);
          const c1 = applyAlpha(fillGrad._stops[fillGrad._stops.length - 1].u32, globalAlpha);
          pushSdf(
            arcX, arcY, arcR, 0,
            m0, m1, m2, m3, tx, ty,
            5, r0 / r1, arcStart, arcSweep,
            c0, c1
          );
          return;
        }
        // Fast path: solid rect
        if (pathKind === 2 && !needsFallback(fillIsComplex)) {
          pushSdf(
            rectX + rectW * 0.5, rectY + rectH * 0.5, Math.abs(rectW) * 0.5, Math.abs(rectH) * 0.5,
            m0, m1, m2, m3, tx, ty,
            2, 0, 0, 0,
            applyAlpha(fillU32, globalAlpha), 0
          );
          return;
        }
        // Fast path: simple polygon triangulation (zero fallback!)
        if (pathKind === 3 && !pathHasCurves && !needsFallback(fillIsComplex)) {
          fillSimplePolygons(applyAlpha(fillU32, globalAlpha));
          return;
        }
        computePathBB(shadowBlur * 2 + 6);
        renderFallbackBox((c) => {
          replayPathOn(c);
          c.fill();
        }, _bb.minX, _bb.minY, _bb.maxX, _bb.maxY);
      },

      stroke() {
        if (pathKind === 0) return;
        if (pathKind === 1 && !needsFallback(strokeIsComplex)) {
          pushSdf(
            arcX, arcY, arcR, lineWidth,
            m0, m1, m2, m3, tx, ty,
            1, 0, arcStart, arcSweep,
            applyAlpha(strokeU32, globalAlpha), 0
          );
          return;
        }
        if (pathKind === 2 && !needsFallback(strokeIsComplex)) {
          pushSdf(
            rectX + rectW * 0.5, rectY + rectH * 0.5, Math.abs(rectW) * 0.5, Math.abs(rectH) * 0.5,
            m0, m1, m2, m3, tx, ty,
            3, lineWidth, 0, 0,
            applyAlpha(strokeU32, globalAlpha), 0
          );
          return;
        }
        if (pathKind === 3 && !pathHasCurves && !needsFallback(strokeIsComplex)) {
          const col = applyAlpha(strokeU32, globalAlpha);
          const scaleAvg = 0.5 * (Math.hypot(m0, m1) + Math.hypot(m2, m3));
          const worldLw = lineWidth * scaleAvg;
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
                const wx0 = m0 * cx + m2 * cy + tx;
                const wy0 = m1 * cx + m3 * cy + ty;
                const wx1 = m0 * nx + m2 * ny + tx;
                const wy1 = m1 * nx + m3 * ny + ty;
                pushSdf(wx0, wy0, wx1, wy1, 1, 0, 0, 1, 0, 0, 4, worldLw, 0, 0, col, 0);
              }
              cx = nx; cy = ny; hasCur = true;
            } else if (op === 2) {
              if (hasCur && (cx !== sx || cy !== sy)) {
                const wx0 = m0 * cx + m2 * cy + tx;
                const wy0 = m1 * cx + m3 * cy + ty;
                const wx1 = m0 * sx + m2 * sy + tx;
                const wy1 = m1 * sx + m3 * sy + ty;
                pushSdf(wx0, wy0, wx1, wy1, 1, 0, 0, 1, 0, 0, 4, worldLw, 0, 0, col, 0);
                cx = sx; cy = sy;
              }
            } else if (op === 3) {
              const rx = pathOps[i++], ry = pathOps[i++], rw = pathOps[i++], rh = pathOps[i++];
              pushSdf(rx + rw * 0.5, ry + rh * 0.5, Math.abs(rw) * 0.5, Math.abs(rh) * 0.5, m0, m1, m2, m3, tx, ty, 3, lineWidth, 0, 0, col, 0);
            }
          }
          return;
        }
        computePathBB(lineWidth * 2 + shadowBlur * 2 + 6);
        renderFallbackBox((c) => {
          replayPathOn(c);
          c.stroke();
        }, _bb.minX, _bb.minY, _bb.maxX, _bb.maxY);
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
        if (!src) return;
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

        const u0 = sx / entry.w;
        const v0 = sy / entry.h;
        const u1 = (sx + sw) / entry.w;
        const v1 = (sy + sh) / entry.h;
        pushTex(entry.tex, dx, dy, dw, dh, u0, v0, u1, v1, m0, m1, m2, m3, tx, ty, globalAlpha);
      },

      fillText(text, x, y) {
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
        const g = getTextGlyph(str, font, fillStyle, false, 0);
        if (!g) return;
        let ox = x - g.pad;
        if (textAlign === "center") ox -= g.advW * 0.5;
        else if (textAlign === "right" || textAlign === "end") ox -= g.advW;
        let oy = y - g.pad - g.ascent;
        if (textBaseline === "middle") oy += (g.ascent - g.descent) * 0.5;
        else if (textBaseline === "top" || textBaseline === "hanging") oy += g.ascent;
        else if (textBaseline === "bottom" || textBaseline === "ideographic") oy -= g.descent;
        pushTex(atlasTex, ox, oy, g.w, g.h, g.u0, g.v0, g.u1, g.v1, m0, m1, m2, m3, tx, ty, globalAlpha);
      },

      strokeText(text, x, y) {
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
        const g = getTextGlyph(str, font, strokeStyle, true, lineWidth);
        if (!g) return;
        let ox = x - g.pad;
        if (textAlign === "center") ox -= g.advW * 0.5;
        else if (textAlign === "right" || textAlign === "end") ox -= g.advW;
        let oy = y - g.pad - g.ascent;
        if (textBaseline === "middle") oy += (g.ascent - g.descent) * 0.5;
        else if (textBaseline === "top" || textBaseline === "hanging") oy += g.ascent;
        else if (textBaseline === "bottom" || textBaseline === "ideographic") oy -= g.descent;
        pushTex(atlasTex, ox, oy, g.w, g.h, g.u0, g.v0, g.u1, g.v1, m0, m1, m2, m3, tx, ty, globalAlpha);
      },

      measureText(text) {
        glyphCtx.font = font;
        return glyphCtx.measureText(String(text));
      },

      createLinearGradient(x0, y0, x1, y1) {
        return new TightGradient("linear", [x0, y0, x1, y1], fbCtx);
      },

      createRadialGradient(x0, y0, r0, x1, y1, r1) {
        return new TightGradient("radial", [x0, y0, r0, x1, y1, r1], fbCtx);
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
      if (this.__tightCtx) return this.__tightCtx;
      try {
        const shim = createWebGL2Context2D(this);
        if (shim) {
          this.__tightCtx = shim;
          return shim;
        }
      } catch (err) {
        console.warn("[tight] webgl2 shim failed:", err);
      }
    }
    return origGetContext.call(this, type, attrs);
  };
})();
