# CentClient

A fast, lightweight Windows desktop client for [evades.io](https://evades.io).

## Why use it

- **Way higher FPS:** Replaces the game's slow Canvas2D renderer with a custom GPU-accelerated WebGL2 renderer.
- **Smoother movement & lower input delay:** Fixes Evades' stop rubberbanding, dropped fast mouse clicks, and mouse-spin glitches, and uses raw mouse input for snappier dodging.
- **More accurate enemy movement:** Fixes Void Crawler timing and wall-bounce clamping so enemies stay where they actually are.
- **Faster loading:** Caches game assets locally on disk and cuts out unnecessary startup work.
- **Built-in settings:** Open Evades' normal **Settings** menu and click the **CentClient** tab to change FPS cap, HUD, and renderer options. Press **F11** for fullscreen.

## Benchmark

Real in-game map walkthrough:

| Client | Avg FPS | 1% Low | Avg Frame | p99 Frame | Max Frame | Draw Calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Browser (Canvas2D) | — | — | — | — | — | — |
| CentClient (uncapped) | 2518.1 | 909.1 | 0.40 ms | 1.10 ms | 6.0 ms | 20.5 |

*(not worth stating the original game's benchmark stats because they suck too much)*

## Build from source

Requires [Rust](https://rustup.rs/) on Windows:

```powershell
cargo build --release
.\target\release\cent-client.exe
```

Launch flags (optional): `--fullscreen`, `--no-webgl2`, `--no-pred-fixes`, `--devtools`, `--url <URL>`.

## License

All rights reserved. See [LICENSE](LICENSE).

*(cough cough Vixino — don't skid this.)*
