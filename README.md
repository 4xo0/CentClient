# CentClient

Minimal Windows desktop client for [evades.io](https://evades.io), built with `tao` + `wry` (WebView2).

## What it actually does

- **WebGL2 Canvas2D shim (`src/js/webgl2_shim.js`):** Replaces `#canvas`'s 2D context with an instanced SDF + 16-slot multi-texture WebGL2 renderer (4-buffer VBO ring, per-glyph ASCII text atlas, ear-clipped concave polygons, native curve tessellation).
- **Prediction & input latency (`src/js/native_pred_fixes.js`, `src/cache.rs`):**
  - Exact server-stop timeline parity (`getExtrapolateLeadTicks` + `fy`/`dy`), no fast-spin cursor rewrite, no mid-tick `rttFloorMs` poisoning.
  - Zero-drop fast mouse clicks, flick-only mid-tick mouse steering flush, `pointerrawupdate` raw 1000Hz mouse input, server-tick phase-aligned 30Hz sends, cached `getBoundingClientRect()`.
  - TASC-accurate `VoidCrawlerEnemy` phase stepping and fractional-tick wall/zone clamping.
  - Non-blocking `fps_cap` pacer (`setTimeout` + `MessageChannel`), Windows `HIGH_PRIORITY_CLASS` + EcoQoS disabled, 1ms timer resolution.
- **Hot-path bundle rewrites (`src/cache.rs`):** Local RAM/disk asset cache with background ETag refresh, offscreen enemy culling, zero-alloc `getRenderPos()` / `wg.apply()` / `renderSortedEntities()` / `renderEntitiesEffects()` / `renderHUD()`, lazy sprite `toDataURL()`.
- **Native UI (`src/js/hud.js`):** **CentClient** tab injected directly into Evades' own Settings modal, optional telemetry HUD, `F11` borderless fullscreen.

## Build

```powershell
cargo build --release
.\target\release\cent-client.exe
```

Flags: `--url <URL>`, `--fullscreen`, `--no-webgl2`, `--no-pred-fixes`, `--devtools`.

## Benchmark

Real in-game map walkthrough:

| Client | Avg FPS | 1% Low | Avg Frame | p99 Frame | Max Frame | Draw Calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Browser (Canvas2D) | — | — | — | — | — | — |
| CentClient (WebGL2-SDF, uncapped) | 2518.1 | 909.1 | 0.40 ms | 1.10 ms | 6.0 ms | 20.5 |

*(not worth stating the original game's benchmark stats because they suck too much)*

## License

All rights reserved. See [LICENSE](LICENSE).

*(cough cough Vixino — don't skid this.)*
