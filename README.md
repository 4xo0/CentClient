# CentClient

A desktop client for [evades.io](https://evades.io) that fixes all the questionable stuff the original devs shipped that eats your FPS for no reason.

Hits **4,000+ FPS** uncapped, because a 2D circle game should not have lag spikes on any PC.

## Download

Grab `cent-client.exe` from [Releases](https://github.com/4xo0/CentClient/releases/latest) and run it. When a new version drops, there's a one-click update button right inside **Settings → CentClient**.

## Why this exists

Evades is literally circles moving on a grid, yet somehow a normal browser struggles to run it whenever an enemy aura appears or you dare to move your mouse. CentClient cleans up the mess:

- **Actually uses your GPU:** Evades draws the whole game on your CPU like it's 2009. CentClient moves it to WebGL2 so enemy auras stop turning your game into a PowerPoint presentation.
- **Un-fucks the UI lag:** Stops the game from frantically rebuilding the leaderboard, minimap, hero card, and blur effects hundreds to thousands of times a second while you're just trying to dodge balls.
- **Moving your mouse no longer halves your FPS:** High-polling gaming mice normally choke the browser to death. Here you can whip your cursor around all day and keep your frames.
- **Fixes the scuffed prediction:** Less random warping, less rubberbanding, fewer dropped clicks, and enemies actually go where they're supposed to instead of clipping through walls because of sketchy math.
- **Snappier inputs & client extras:** Lower input delay, instant cached loading, a **Settings → CentClient** tab (FPS cap, HUD with 1% lows & ping, one-click updater), and **F11** fullscreen.

## Build it yourself

If you have [Rust](https://rustup.rs/) installed on Windows:

```powershell
cargo build --release
.\target\release\cent-client.exe
```

## License

All rights reserved. See [LICENSE](LICENSE).

*(cough cough Vixino, don't skid this.)*
