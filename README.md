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

## License

All rights reserved. See [LICENSE](LICENSE).

*(cough cough Vixino — don't skid this.)*
