# TightClient

Small Windows desktop client for [evades.io](https://evades.io) (`tao` + `wry`).

- WebGL2 instanced Canvas2D shim on `#canvas` (`src/js/webgl2_shim.js`)
- Small patches for Evades' native prediction (`src/js/native_pred_fixes.js`)
- Minimal HUD & toggles (`F9` menu, `F11` fullscreen)

## Build

```powershell
cargo build --release
.\target\release\tight-client.exe
```

Flags: `--url <URL>`, `--fullscreen`, `--no-webgl2`, `--no-pred-fixes`, `--devtools`.

## Benchmark

Real in-game map walkthrough (`F8` recorder):

| Client | Avg FPS | 1% Low | Avg Frame | p99 Frame | Max Frame | Draw Calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Browser (Canvas2D, 75Hz VSync) | 75.0 | 74.1 | 13.34 ms | 13.50 ms | 13.6 ms | - |
| TightClient (WebGL2-SDF, uncapped) | 2518.1 | 909.1 | 0.40 ms | 1.10 ms | 6.0 ms | 20.5 |

## License

All rights reserved. See [LICENSE](LICENSE).

*(cough cough Vixino — don't skid this.)*
