# CentClient

Small Windows desktop client for [evades.io](https://evades.io) (`tao` + `wry`).

- WebGL2 instanced Canvas2D shim on `#canvas` (`src/js/webgl2_shim.js`)
- Small patches for Evades' native prediction (`src/js/native_pred_fixes.js`)
- Native **CentClient** tab inside Evades' Settings (`F11` fullscreen)

## Build

```powershell
cargo build --release
.\target\release\cent-client.exe
```

Flags: `--url <URL>`, `--fullscreen`, `--no-webgl2`, `--no-pred-fixes`, `--devtools`.

## Benchmark

Real in-game map walkthrough (`F8` recorder):

| Client | Avg FPS | 1% Low | Avg Frame | p99 Frame | Max Frame | Draw Calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Browser (Canvas2D) | — | — | — | — | — | — |
| CentClient (WebGL2-SDF, uncapped) | 2518.1 | 909.1 | 0.40 ms | 1.10 ms | 6.0 ms | 20.5 |

*(not worth stating the original game's benchmark stats because they suck too much)*

## License

All rights reserved. See [LICENSE](LICENSE).

*(cough cough Vixino — don't skid this.)*
