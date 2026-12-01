#[cfg(target_os = "windows")]
mod imp {
    use crate::config::CentConfig;
    use std::collections::{HashMap, HashSet};
    use std::ffi::c_void;
    use std::path::PathBuf;
    use std::sync::{Mutex, OnceLock, RwLock, mpsc};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, ICoreWebView2, ICoreWebView2_2,
        ICoreWebView2WebResourceRequestedEventArgs,
    };
    use webview2_com::WebResourceRequestedEventHandler;
    use windows::Win32::Networking::WinHttp::{
        WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_ADDREQ_FLAG_ADD, WINHTTP_FLAG_SECURE,
        WINHTTP_QUERY_CONTENT_TYPE, WINHTTP_QUERY_ETAG, WINHTTP_QUERY_FLAG_NUMBER,
        WINHTTP_QUERY_STATUS_CODE, WinHttpAddRequestHeaders, WinHttpCloseHandle, WinHttpConnect,
        WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable, WinHttpQueryHeaders,
        WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest,
    };
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::SHCreateMemStream;
    use windows::core::{HSTRING, Interface, PCWSTR, PWSTR};
    use wry::WebViewExtWindows;

    static REFRESHED: OnceLock<Mutex<HashSet<u64>>> = OnceLock::new();
    static REFRESH_TX: OnceLock<mpsc::Sender<(String, u64)>> = OnceLock::new();
    static MEM_CACHE: OnceLock<RwLock<HashMap<u64, (Vec<u8>, String)>>> = OnceLock::new();

    fn mem_cache() -> &'static RwLock<HashMap<u64, (Vec<u8>, String)>> {
        MEM_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
    }

    pub fn preload() {
        std::thread::spawn(|| {
            let dir = cache_dir();
            let Ok(entries) = std::fs::read_dir(&dir) else {
                return;
            };
            let mut loaded = HashMap::new();
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("bin") {
                    continue;
                }
                let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                let Ok(key) = u64::from_str_radix(stem, 16) else {
                    continue;
                };
                if let Ok(mut bytes) = std::fs::read(&path)
                    && !bytes.is_empty()
                {
                    let ct = std::fs::read_to_string(dir.join(format!("{stem}.ct")))
                        .unwrap_or_else(|_| "application/octet-stream".to_string());
                    if ct.contains("javascript") && bytes.len() >= 100_000 {
                        let (patched, changed) = patch_bundle("cached.js", bytes);
                        if !patched.is_empty() {
                            if changed {
                                let _ = std::fs::write(&path, &patched);
                            }
                            bytes = patched;
                        } else {
                            continue;
                        }
                    }
                    loaded.insert(key, (bytes, ct));
                }
            }
            if let Ok(mut map) = mem_cache().write() {
                map.extend(loaded);
            }
        });
    }

    fn cache_dir() -> PathBuf {
        CentConfig::app_data_dir().join("AssetCache")
    }

    fn fnv1a64(s: &str) -> u64 {
        let mut h: u64 = 0xcbf29ce484222325;
        for b in s.bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        h
    }

    fn is_cacheable_url(url: &str) -> bool {
        if !url.starts_with("https://evades.io/") {
            return false;
        }
        let path = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
        path == "https://evades.io/"
            || path.ends_with(".js")
            || path.ends_with(".css")
            || path.ends_with(".png")
            || path.ends_with(".webp")
            || path.ends_with(".jpg")
            || path.ends_with(".jpeg")
            || path.ends_with(".svg")
            || path.ends_with(".woff2")
            || path.ends_with(".woff")
            || path.ends_with(".ttf")
            || path.ends_with(".ico")
    }

    fn guess_content_type(url: &str) -> &'static str {
        let p = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
        if p == "https://evades.io/" {
            "text/html; charset=utf-8"
        } else if p.ends_with(".js") {
            "application/javascript; charset=utf-8"
        } else if p.ends_with(".css") {
            "text/css; charset=utf-8"
        } else if p.ends_with(".png") {
            "image/png"
        } else if p.ends_with(".webp") {
            "image/webp"
        } else if p.ends_with(".jpg") || p.ends_with(".jpeg") {
            "image/jpeg"
        } else if p.ends_with(".svg") {
            "image/svg+xml"
        } else if p.ends_with(".woff2") {
            "font/woff2"
        } else if p.ends_with(".woff") {
            "font/woff"
        } else if p.ends_with(".ttf") {
            "font/ttf"
        } else if p.ends_with(".ico") {
            "image/x-icon"
        } else {
            "application/octet-stream"
        }
    }

    /// Apply safe hot-path patches when caching Evades' main JS bundle.
    fn patch_bundle(url: &str, bytes: Vec<u8>) -> (Vec<u8>, bool) {
        let path = url.split('?').next().unwrap_or(url);
        if !path.ends_with(".js") || bytes.len() < 100_000 {
            return (bytes, false);
        }
        let Ok(mut s) = String::from_utf8(bytes) else {
            return (Vec::new(), false);
        };
        let mut changed = false;

        // 1. Lazy sprite `.src` instead of eager `r.toDataURL()` per sprite slice
        const OLD_TO_DATA_URL_MIN: &str = "this.image=r,this.image.src=r.toDataURL(),this.context=i,this.src=this.image.src,";
        const NEW_TO_DATA_URL_MIN: &str = "this.image=r,Object.defineProperty(r,\"src\",{configurable:!0,get(){return this.__s||(this.__s=this.toDataURL())}}),this.context=i,Object.defineProperty(this,\"src\",{configurable:!0,get(){return this.image.src}}),";
        if s.contains(OLD_TO_DATA_URL_MIN) {
            s = s.replacen(OLD_TO_DATA_URL_MIN, NEW_TO_DATA_URL_MIN, 1);
            changed = true;
        }

        // 2. Clamp Xg fractional-tick extrapolation against zone bounds & walls so enemies don't poke into walls before bouncing.
        const OLD_XG_FRAC: &str = "const h=t-d;return h>0&&(s?s(e,h):(e.x+=e.vx*h,e.y+=e.vy*h)),e}";
        const NEW_XG_FRAC: &str = "const h=t-d;if(h>0){if(s)s(e,h);else{e.x+=e.vx*h;e.y+=e.vy*h;if(f){const t=f.x+e.radius,r=f.x+f.width-e.radius,u=f.y+e.radius,v=f.y+f.height-e.radius;if(e.x<t)e.x=t;else if(e.x>r)e.x=r;if(e.y<u)e.y=u;else if(e.y>v)e.y=v}if(i.length>0){const w=zg(e.x,e.y,e.vx,e.vy,e.radius,i);if(w.hit){e.x=w.x;e.y=w.y}}}}return e}";
        if s.contains(OLD_XG_FRAC) {
            s = s.replacen(OLD_XG_FRAC, NEW_XG_FRAC, 1);
            changed = true;
        }

        // 3. Exact server-stop parity: align `getExtrapolateLeadTicks` with `fy`/`dy`'s command timeline
        // (`leadTicks = max(0, rtt/p - 1) + elapsed/p` and `y = d - max(0, rtt/p - 1)*p`) so a stop sent
        // right now lands at `r === leadTicks` (zero backward jump on stop, zero slide on server ACK).
        const OLD_LEAD: &str = "getExtrapolateLeadTicks(e,t){const r=this.getLeadElapsedMs();return this.isEnabled()?Math.min((e+r)/t,Qb):Math.min(1,r/t)}";
        const NEW_LEAD: &str = "getExtrapolateLeadTicks(e,t){const r=this.getLeadElapsedMs();return this.isEnabled()?Math.min((Math.max(0,e-t)+r)/t,Qb):Math.min(1,r/t)}";
        if s.contains(OLD_LEAD) {
            s = s.replacen(OLD_LEAD, NEW_LEAD, 1);
            changed = true;
        }

        const OLD_FY: &str = "function fy(e,t,r,i,a,n,o){const l=a-(Math.min(r/i,n)-1)*i,s=[];let f=0,d=t??[],h=o||null;for(let t=0;t<e.length;t++){const r=e[t];if(!r.heldKeys)continue;const a=(r.time-l)/i;if(!Number.isFinite(a))continue;const n=Math.round(a),o=Math.abs(n-a)<1e-6?n:a;void 0!==r.mouseDown&&(h=r.mouseDown?{x:r.mouseDown.x,y:r.mouseDown.y}:null),o<=f?d=r.heldKeys:(s.push({ticks:o-f,heldKeys:d,mouse:h}),f=o,d=r.heldKeys)}return f<n&&s.push({ticks:n-f,heldKeys:d,mouse:h}),s}";
        const PREV_FY: &str = "function fy(e,t,r,i,a,n,o){const l=a-Math.min(r/i,n)*i,s=[];let f=0,d=t??[],h=o||null;for(let t=0;t<e.length;t++){const r=e[t];if(!r.heldKeys)continue;const a=(r.time-l)/i;if(!Number.isFinite(a))continue;const c=Math.round(a),u=Math.min(n,Math.abs(c-a)<1e-6?c:a);void 0!==r.mouseDown&&(h=r.mouseDown?{x:r.mouseDown.x,y:r.mouseDown.y}:null),u<=f?d=r.heldKeys:(s.push({ticks:u-f,heldKeys:d,mouse:h}),f=u,d=r.heldKeys)}return f<n&&s.push({ticks:n-f,heldKeys:d,mouse:h}),s}";
        const NEW_FY: &str = "function fy(e,t,r,i,a,n,o){const l=a-Math.min(Math.max(0,r-i),n*i),s=[];let f=0,d=t??[],h=o||null;for(let t=0;t<e.length;t++){const r=e[t];if(!r.heldKeys)continue;const a=(r.time-l)/i;if(!Number.isFinite(a))continue;const c=Math.round(a),u=Math.min(n,Math.abs(c-a)<1e-6?c:a);void 0!==r.mouseDown&&(h=r.mouseDown?{x:r.mouseDown.x,y:r.mouseDown.y}:null),u<=f?d=r.heldKeys:(s.push({ticks:u-f,heldKeys:d,mouse:h}),f=u,d=r.heldKeys)}return f<n&&s.push({ticks:n-f,heldKeys:d,mouse:h}),s}";
        if s.contains(OLD_FY) {
            s = s.replacen(OLD_FY, NEW_FY, 1);
            changed = true;
        } else if s.contains(PREV_FY) {
            s = s.replacen(PREV_FY, NEW_FY, 1);
            changed = true;
        }

        const OLD_DY: &str = "const g=Math.min(s,120),p=1e3/e.serverTickRate,m=Math.min(f/p,g),y=d-(m-1)*p,x=[];let _=0;const v=e=>u?Fp(e||[],u):e||[];let k=null;b&&b.mouse&&b.mouse.active?k={active:!0,x:b.mouse.x,y:b.mouse.y,heldKeys:v(b.heldKeys)}:b&&b.heldKeys&&b.heldKeys.length>0&&(k={active:!1,x:null,y:null,heldKeys:v(b.heldKeys)});for(let e=0;e<n.length;e++){const t=n[e];let r;if(Number.isFinite(t.time)&&Number.isFinite(y)){r=(t.time-y)/p;const e=Math.round(r);Math.abs(e-r)<1e-6&&(r=e)}else r=Math.floor(g)-1-(n.length-1-e);r<=_?k=t:(x.push({ticks:r-_,cmd:k}),_=r,k=t)}if(_<g){let t=k,r=_;void 0!==e.mouseDown&&null!==e.mouseDown?(k&&k.active||(r=Math.max(_,Math.min(g,m-1))),r>_&&x.push({ticks:r-_,cmd:k}),t={active:!0,x:e.mouseDown.x,y:e.mouseDown.y,heldKeys:v(e.keys&&e.keys.get?e.keys.get():[])}):null===e.mouseDown&&k&&k.active&&(t={active:!1,x:null,y:null,heldKeys:v(e.keys&&e.keys.get?e.keys.get():[])}),r<g&&x.push({ticks:g-r,cmd:t})}";
        const PREV_DY: &str = "const g=Math.min(s,120),p=1e3/e.serverTickRate,m=Math.min(f/p,g),y=d-m*p,x=[];let _=0;const v=e=>u?Fp(e||[],u):e||[];let k=null;b&&b.mouse&&b.mouse.active?k={active:!0,x:b.mouse.x,y:b.mouse.y,heldKeys:v(b.heldKeys)}:b&&b.heldKeys&&b.heldKeys.length>0&&(k={active:!1,x:null,y:null,heldKeys:v(b.heldKeys)});for(let e=0;e<n.length;e++){const t=n[e];let r;if(Number.isFinite(t.time)&&Number.isFinite(y)){r=(t.time-y)/p;const e=Math.round(r);Math.abs(e-r)<1e-6&&(r=e)}else r=Math.floor(g)-1-(n.length-1-e);r>g&&(r=g);r<=_?k=t:(x.push({ticks:r-_,cmd:k}),_=r,k=t)}if(_<g){let t=k,r=_;void 0!==e.mouseDown&&null!==e.mouseDown?(k&&k.active||(r=Math.max(_,Math.min(g,m))),r>_&&x.push({ticks:r-_,cmd:k}),t={active:!0,x:e.mouseDown.x,y:e.mouseDown.y,heldKeys:v(e.keys&&e.keys.get?e.keys.get():[])}):null===e.mouseDown&&k&&k.active&&(r=g,r>_&&x.push({ticks:r-_,cmd:k}),t={active:!1,x:null,y:null,heldKeys:v(e.keys&&e.keys.get?e.keys.get():[])}),r<g&&x.push({ticks:g-r,cmd:t})}";
        const PREV_DY2: &str = "const g=Math.min(s,120),p=1e3/e.serverTickRate,m=Math.min(Math.max(0,f/p-1),g),y=d-m*p,x=[];let _=0;const v=e=>u?Fp(e||[],u):e||[];let k=null;b&&b.mouse&&b.mouse.active?k={active:!0,x:b.mouse.x,y:b.mouse.y,heldKeys:v(b.heldKeys)}:b&&b.heldKeys&&b.heldKeys.length>0&&(k={active:!1,x:null,y:null,heldKeys:v(b.heldKeys)});for(let e=0;e<n.length;e++){const t=n[e];let r;if(Number.isFinite(t.time)&&Number.isFinite(y)){r=(t.time-y)/p;const e=Math.round(r);Math.abs(e-r)<1e-6&&(r=e)}else r=Math.floor(g)-1-(n.length-1-e);r>g&&(r=g);r<=_?k=t:(x.push({ticks:r-_,cmd:k}),_=r,k=t)}if(_<g){let t=k,r=_;void 0!==e.mouseDown&&null!==e.mouseDown?(k&&k.active||(r=Math.max(_,Math.min(g,m))),r>_&&x.push({ticks:r-_,cmd:k}),t={active:!0,x:e.mouseDown.x,y:e.mouseDown.y,heldKeys:v(e.keys&&e.keys.get?e.keys.get():[])}):null===e.mouseDown&&k&&k.active&&(r=g,r>_&&x.push({ticks:r-_,cmd:k}),t={active:!1,x:null,y:null,heldKeys:v(e.keys&&e.keys.get?e.keys.get():[])}),r<g&&x.push({ticks:g-r,cmd:t})}";
        const NEW_DY: &str = "const g=Math.min(s,120),p=1e3/e.serverTickRate,m=Math.min(Math.max(0,f/p-1),g),y=d-m*p,x=[];let _=0;const v=e=>u?Fp(e||[],u):e||[];let k=null;b&&b.mouse&&b.mouse.active?k={active:!0,x:b.mouse.x,y:b.mouse.y,heldKeys:v(b.heldKeys)}:b&&b.heldKeys&&b.heldKeys.length>0&&(k={active:!1,x:null,y:null,heldKeys:v(b.heldKeys)});for(let e=0;e<n.length;e++){const t=n[e];let r;if(Number.isFinite(t.time)&&Number.isFinite(y)){r=(t.time-y)/p;const e=Math.round(r);Math.abs(e-r)<1e-6&&(r=e)}else r=Math.floor(g)-1-(n.length-1-e);r>g&&(r=g);r<=_?k=t:(x.push({ticks:r-_,cmd:k}),_=r,k=t)}_<g&&x.push({ticks:g-_,cmd:k});";
        if s.contains(OLD_DY) {
            s = s.replacen(OLD_DY, NEW_DY, 1);
            changed = true;
        } else if s.contains(PREV_DY) {
            s = s.replacen(PREV_DY, NEW_DY, 1);
            changed = true;
        } else if s.contains(PREV_DY2) {
            s = s.replacen(PREV_DY2, NEW_DY, 1);
            changed = true;
        }

        // 4. Fix dropped fast mouse clicks (mousedown+mouseup inside one 30Hz tick) and flush mouse start/stop immediately.
        const OLD_NU_MD: &str = "if(i.size){const t=this.mouseActionDown.get(e.button)||new Set;for(const e of i)t.add(e);this.mouseActionDown.set(e.button,t)}}onMouseUp(e){";
        const NEW_NU_MD: &str = "if(i.size){const t=this.mouseActionDown.get(e.button)||new Set;for(const e of i)t.add(e);this.mouseActionDown.set(e.button,t);if(i.has(Fh.ENABLE_MOUSE_KEY)){this._ccMouseTogglePending=!0;if(this.gameState&&!this.gameState.initial&&!this.gameState.disconnected&&window.__CC_CAMERA){this.update(this.gameState,window.__CC_CAMERA),this.gameState.processInputs()}}}}onMouseUp(e){";
        if s.contains(OLD_NU_MD) {
            s = s.replacen(OLD_NU_MD, NEW_NU_MD, 1);
            changed = true;
        }

        const OLD_NU_MU: &str = "const t=this.mouseActionDown.get(e.button);if(t){this.mouseActionDown.delete(e.button);for(const e of t){this.isKeyTypeHeld(e)||this.gameState.keys.keyUp(e)}}}";
        const NEW_NU_MU: &str = "const t=this.mouseActionDown.get(e.button);if(t){this.mouseActionDown.delete(e.button);for(const e of t){this.isKeyTypeHeld(e)||this.gameState.keys.keyUp(e)}if(t.has(Fh.ENABLE_MOUSE_KEY)&&!pb.get().toggleMouseMovement&&this.gameState&&!this.gameState.initial&&!this.gameState.disconnected&&window.__CC_CAMERA){this.update(this.gameState,window.__CC_CAMERA),this.gameState.processInputs()}}}";
        if s.contains(OLD_NU_MU) {
            s = s.replacen(OLD_NU_MU, NEW_NU_MU, 1);
            changed = true;
        }

        const OLD_NU_UPD: &str = "const o=this.isKeyTypeHeld(Fh.ENABLE_MOUSE_KEY),l=o&&!this.enableMouseWasHeld;";
        const NEW_NU_UPD: &str = "const o=this.isKeyTypeHeld(Fh.ENABLE_MOUSE_KEY),l=o&&!this.enableMouseWasHeld||!!this._ccMouseTogglePending;this._ccMouseTogglePending=!1;";
        if s.contains(OLD_NU_UPD) {
            s = s.replacen(OLD_NU_UPD, NEW_NU_UPD, 1);
            changed = true;
        }

        // Flick-only mid-tick mouse steering flush: fires at most 1x/server-tick and ONLY when
        // cursor angle jumps >= 25deg (cos < 0.906) or speed-ramp changes >= 25%, keeping steady
        // WS traffic at 30Hz while giving 0ms dodge-flick reaction.
        const PREV_NU_MM: &str = "this.x=(i.pageX-t.left)/r,this.y=(i.pageY-t.top)/r;if(!this.inputBlocked&&this.gameState&&!this.gameState.initial&&!this.gameState.disconnected&&!this.gameState.usingGamepad&&window.__CC_CAMERA){const a=pb.get();if(a.enableMouseMovement&&(a.toggleMouseMovement?this.mouseMovementToggled:this.isKeyTypeHeld(Fh.ENABLE_MOUSE_KEY))&&!this.isPointerOverButton()){const n=performance.now(),o=this.gameState.serverTickRate>0?500/this.gameState.serverTickRate:16;if(n-(this._ccLastMouseFlush||0)>=o){this._ccLastMouseFlush=n;const l=this.gameState.mouseDown;this.updateMouseDirection(this.gameState,window.__CC_CAMERA);const s=this.gameState.mouseDown;if(s&&(!l||l.x!==s.x||l.y!==s.y))this.gameState.processInputs()}}}}onMouseDown(e){";
        const ORIG_NU_MM: &str = "this.x=(i.pageX-t.left)/r,this.y=(i.pageY-t.top)/r}onMouseDown(e){";
        const FLICK_NU_MM: &str = "this.x=(i.pageX-t.left)/r,this.y=(i.pageY-t.top)/r;if(!this.inputBlocked&&this.gameState&&!this.gameState.initial&&!this.gameState.disconnected&&!this.gameState.usingGamepad&&window.__CC_CAMERA){const a=pb.get();if(a.enableMouseMovement&&(a.toggleMouseMovement?this.mouseMovementToggled:this.isKeyTypeHeld(Fh.ENABLE_MOUSE_KEY))&&!this.isPointerOverButton()){const n=this.gameState.packetNumber;if(n!==this._ccFlickPkt){const l=this.gameState.mouseDown;this.updateMouseDirection(this.gameState,window.__CC_CAMERA);const s=this.gameState.mouseDown;if(s&&l){const d1=Math.hypot(l.x,l.y),d2=Math.hypot(s.x,s.y);if(d1>4&&d2>4&&(l.x*s.x+l.y*s.y)/(d1*d2)<.906||Math.abs(Math.min(1,d1/150)-Math.min(1,d2/150))>=.25){this._ccFlickPkt=n;this.gameState.processInputs()}}}}}}onMouseDown(e){";
        if s.contains(PREV_NU_MM) {
            s = s.replacen(PREV_NU_MM, FLICK_NU_MM, 1);
            changed = true;
        } else if s.contains(ORIG_NU_MM) {
            s = s.replacen(ORIG_NU_MM, FLICK_NU_MM, 1);
            changed = true;
        }

        // 5. Fix VoidCrawlerEnemy (`RN`) prediction to match TASC:
        //    - Set speed = lurchSpeed / 4 on the first prepare tick (tp===0 && tl===0).
        //    - Use rounded integer tick counts (phaseTicks = round(300 / tickTime)) to avoid float32 early-phase drift.
        //    - Don't home while frozen/petrified (t.slow <= 0).
        const OLD_VC: &str = "initStep(e,t){e.timePreparing=Number.isFinite(this.timePreparing)?this.timePreparing:0,e.timeLurching=Number.isFinite(this.timeLurching)?this.timeLurching:0,e.angle=t.pred.angle,e.lurchSpeed=t.pred.lurchSpeed,e.slow=Jg(this),e.speed=Math.hypot(e.vx,e.vy)/(e.slow>0?e.slow:1),e.angleIncrement=t.tickTime/1e3*1.5,!0===this.reduced&&(e.angleIncrement*=.5),e.stomped=Number.isFinite(this.stompedStunTime)&&this.stompedStunTime>0}stepTick(e,t,r){if(0===t.timePreparing)if(0===t.timeLurching)t.timePreparing+=r.tickTime;else if(t.timeLurching+=r.tickTime,t.timeLurching>300)t.timeLurching=0,t.speed=0;else{const e=1-Math.pow(t.timeLurching/300,5);t.speed=t.lurchSpeed*Math.max(0,e)}else t.timePreparing+=r.tickTime,t.timePreparing>300?(t.timePreparing=0,t.timeLurching+=r.tickTime,t.speed=t.lurchSpeed):t.speed=t.lurchSpeed/4;if(!t.stomped){";
        const NEW_VC: &str = "initStep(e,t){e.phaseTicks=Math.max(1,Math.round(300/t.tickTime)),e.timePreparing=Number.isFinite(this.timePreparing)?Math.round(this.timePreparing/t.tickTime):0,e.timeLurching=Number.isFinite(this.timeLurching)?Math.round(this.timeLurching/t.tickTime):0,e.angle=t.pred.angle,e.lurchSpeed=t.pred.lurchSpeed,e.slow=Jg(this),e.speed=Math.hypot(e.vx,e.vy)/(e.slow>0?e.slow:1),e.angleIncrement=t.tickTime/1e3*1.5,!0===this.reduced&&(e.angleIncrement*=.5),e.stomped=Number.isFinite(this.stompedStunTime)&&this.stompedStunTime>0}stepTick(e,t,r){if(0===t.timePreparing)if(0===t.timeLurching)t.timePreparing=1,t.speed=t.lurchSpeed/4;else if(t.timeLurching+=1,t.timeLurching>t.phaseTicks)t.timeLurching=0,t.speed=0;else{const e=1-Math.pow(t.timeLurching/t.phaseTicks,5);t.speed=t.lurchSpeed*Math.max(0,e)}else t.timePreparing+=1,t.timePreparing>t.phaseTicks?(t.timePreparing=0,t.timeLurching=1,t.speed=t.lurchSpeed):t.speed=t.lurchSpeed/4;if(!t.stomped&&t.slow>0){";
        if s.contains(OLD_VC) {
            s = s.replacen(OLD_VC, NEW_VC, 1);
            changed = true;
        }

        // 6. Hot-path GC & CPU rewrites (all run 1,000+ times/sec):
        // 6a. Reuse per-entity scratch object in `getRenderPos()` (~1M heap allocs/sec -> 0).
        const OLD_GRP: &str = "getRenderPos(){return void 0!==this.predictedX&&void 0!==this.predictedY?{x:this.predictedX,y:this.predictedY}:{x:this.x,y:this.y}}";
        const NEW_GRP: &str = "getRenderPos(){const e=this._ccRp||(this._ccRp={x:0,y:0});return void 0!==this.predictedX&&void 0!==this.predictedY?(e.x=this.predictedX,e.y=this.predictedY):(e.x=this.x,e.y=this.y),e}";
        if s.contains(OLD_GRP) {
            s = s.replacen(OLD_GRP, NEW_GRP, 1);
            changed = true;
        }

        // 6b. Viewport-cull offscreen enemies in `Ox.prototype.render` before alpha/effects/draw calls.
        const OLD_ENEMY_RENDER: &str = "render(e,t){pb.get().enemiesOnMinimap?this.showOnMap=!0:this.showOnMap=!1,(this.isHarmless||this.grassHarmless||this.hidden)&&(e.globalAlpha=.4);const{x:r,y:i}=this.getRenderPos(),a=e=>this.predictedTimeLeft(e);";
        const NEW_ENEMY_RENDER: &str = "render(e,t){this.showOnMap=!!pb.get().enemiesOnMinimap;const _p=this.getRenderPos(),r=_p.x,i=_p.y,_rad=t.toScale((void 0!==this.visualRadius?this.visualRadius:this.radius)+48),_sx=t.getX(r),_sy=t.getY(i);if(_sx+_rad<0||_sx-_rad>e.canvas.width||_sy+_rad<0||_sy-_rad>e.canvas.height)return;(this.isHarmless||this.grassHarmless||this.hidden)&&(e.globalAlpha=.4);const a=e=>this.predictedTimeLeft(e);";
        if s.contains(OLD_ENEMY_RENDER) {
            s = s.replacen(OLD_ENEMY_RENDER, NEW_ENEMY_RENDER, 1);
            changed = true;
        }

        // 6c. Avoid per-enemy template-string `rgba(0, 0, 0, 10)` allocs for smart enemy outlines.
        const OLD_OUTLINE: &str = "this.useSmartOutlines()?!wu()&&\"#000000\"!=this.color||\"#ffffff\"==this.color?e.strokeStyle=`rgba(0, 0, 0, ${r})`:e.strokeStyle=`rgba(255, 255, 255, ${r})`:";
        const NEW_OUTLINE: &str = "this.useSmartOutlines()?!wu()&&\"#000000\"!=this.color||\"#ffffff\"==this.color?e.strokeStyle=r>=1?\"#000\":`rgba(0,0,0,${r})`:e.strokeStyle=r>=1?\"#fff\":`rgba(255,255,255,${r})`:";
        if s.contains(OLD_OUTLINE) {
            s = s.replacen(OLD_OUTLINE, NEW_OUTLINE, 1);
            changed = true;
        }

        // 6d. Eliminate per-frame `Object.values()`, `.filter()`, and closure allocs in `renderSortedEntities`.
        const OLD_RSE: &str = "renderSortedEntities(e){const t=Object.values(e.entities),r=e.self&&e.self.id,i=e=>!(e.entityType!==Dh.EntityType.POLLINATE_PROJECTILE||e.sourceEntityId!==r),a=Boolean(e.predictedArea&&e.predictedAreaEntity);for(let r=0;r<t.length;r++)i(t[r])&&t[r].predict(e);for(let r=0;r<t.length;r++)if(!i(t[r])){if(a&&!this.isSelfEntity(e,t[r]))continue;t[r].predict(e)}const n=this.sortEntitiesByZIndex(t);this.renderEntities(n.filter((t=>!t.skipRender&&!(a&&!this.isSelfEntity(e,t)))))}";
        const NEW_RSE: &str = "renderSortedEntities(e){let t=this._ccEntList;if(this._ccEntPkt!==e.packetNumber||!t){t=t||(this._ccEntList=[]),t.length=0;const m=e.entities;for(const k in m)t.push(m[k]);this._ccEntPkt=e.packetNumber}const r=e.self&&e.self.id,a=Boolean(e.predictedArea&&e.predictedAreaEntity),p=Dh.EntityType.POLLINATE_PROJECTILE;for(let o=0;o<t.length;o++){const u=t[o];u.entityType===p&&u.sourceEntityId===r&&u.predict(e)}for(let o=0;o<t.length;o++){const u=t[o];if(u.entityType===p&&u.sourceEntityId===r)continue;if(a&&!this.isSelfEntity(e,u))continue;u.predict(e)}const n=this.sortEntitiesByZIndex(t),v=this._ccVisList||(this._ccVisList=[]);v.length=0;for(let o=0;o<n.length;o++){const u=n[o];u.skipRender||a&&!this.isSelfEntity(e,u)||v.push(u)}this.renderEntities(v)}";
        if s.contains(OLD_RSE) {
            s = s.replacen(OLD_RSE, NEW_RSE, 1);
            changed = true;
        }

        // 6e. Stop touching DOM `.style.visibility` 2,000x/sec in `prepareCanvas`/`hideUI`.
        const OLD_UI_VIS: &str = "hideUI(){this.chat.style.visibility=\"hidden\",this.leaderboard.style.visibility=\"hidden\"}prepareCanvas(e){this.chat.style.visibility=\"visible\",this.leaderboard.style.visibility=\"visible\",";
        const NEW_UI_VIS: &str = "hideUI(){this._ccUiVis!==!1&&(this._ccUiVis=!1,this.chat.style.visibility=\"hidden\",this.leaderboard.style.visibility=\"hidden\")}prepareCanvas(e){this._ccUiVis!==!0&&(this._ccUiVis=!0,this.chat.style.visibility=\"visible\",this.leaderboard.style.visibility=\"visible\"),";
        if s.contains(OLD_UI_VIS) {
            s = s.replacen(OLD_UI_VIS, NEW_UI_VIS, 1);
            changed = true;
        }

        // 6f. Eliminate per-frame 10-element array + iterator allocation in `renderHUD`.
        const OLD_HUD: &str = "renderHUD(e){const t=[e.directionalIndicatorHud,e.titleText,e.overlayText,e.minimap,e.map,e.xpBar,e.heroInfoCard,e.areaInfo,e.mobileControls,e.performanceStats];for(const r of t)r.render(this.context,this.camera,e);";
        const NEW_HUD: &str = "renderHUD(e){const c=this.context,m=this.camera;e.directionalIndicatorHud.render(c,m,e),e.titleText.render(c,m,e),e.overlayText.render(c,m,e),e.minimap.render(c,m,e),e.map.render(c,m,e),e.xpBar.render(c,m,e),e.heroInfoCard.render(c,m,e),e.areaInfo.render(c,m,e),e.mobileControls.render(c,m,e),e.performanceStats.render(c,m,e);";
        if s.contains(OLD_HUD) {
            s = s.replacen(OLD_HUD, NEW_HUD, 1);
            changed = true;
        }

        // 7. Prevent mid-tick keyboard/click flushes from poisoning `Zb.rttFloorMs`.
        const OLD_REC_PUSH: &str = "this.commandHistory.push({seq:e.sequence,x:i?r.x:null,y:i?r.y:null,active:i,keys:e.keys?e.keys.slice():[],heldKeys:a,time:performance.now()})";
        const NEW_REC_PUSH: &str = "this.commandHistory.push({seq:e.sequence,x:i?r.x:null,y:i?r.y:null,active:i,keys:e.keys?e.keys.slice():[],heldKeys:a,time:performance.now(),mid:!window.__CC_IN_PAYLOAD})";
        if s.contains(OLD_REC_PUSH) {
            s = s.replacen(OLD_REC_PUSH, NEW_REC_PUSH, 1);
            changed = true;
        }

        const OLD_ACK_FIND: &str = "const t=this.commandHistory.find((t=>t.seq===e));if(t){";
        const NEW_ACK_FIND: &str = "const t=this.commandHistory.find((t=>t.seq===e));if(t&&!t.mid){";
        if s.contains(OLD_ACK_FIND) {
            s = s.replacen(OLD_ACK_FIND, NEW_ACK_FIND, 1);
            changed = true;
        }

        // Phase-aligned 30Hz mouse-steer send: when steady-state mouse steering, delay send by
        // `(tickMs - ((ping + 4) % tickMs))` so the packet lands ~4ms before the server's next tick
        // instead of sitting in the server buffer. Key/chat/settings/stop changes still flush at 0ms.
        const OLD_ONPAYLOAD_PROC: &str = "nu.update(this.gameState,this.renderer.camera),a=window.performance.now(),this.gameState.processInputs(),Zb.markFrame()";
        const PREV_ONPAYLOAD_PROC: &str = "nu.update(this.gameState,this.renderer.camera),a=window.performance.now(),window.__CC_IN_PAYLOAD=!0,this.gameState.processInputs(),window.__CC_IN_PAYLOAD=!1,Zb.markFrame()";
        const NEW_ONPAYLOAD_PROC: &str = "nu.update(this.gameState,this.renderer.camera),a=window.performance.now(),clearTimeout(this._ccPhaseTimer),this._ccPhaseTimer=0,(()=>{const g=this.gameState,r=this.renderer.camera,p=g.serverTickRate>0?1e3/g.serverTickRate:33.33,pg=vg.getPing()||0,d=pg>0?(p-(pg+4)%p)%p:0,urgent=g.keys.difference(g.previousKeys).length>0||g.chatMessages.length>0||null!==g.settingsInput||null!==g.modToolsAction||null!==g.modToolsRequest||g.blockedUsernames.length>0||g.unblockedUsernames.length>0||null===g.mouseDown;if(!urgent&&d>=3&&d<p-6){this._ccPhaseTimer=setTimeout(()=>{this._ccPhaseTimer=0;if(g.disconnected||g.initial)return;nu.updateMouseDirection(g,r),window.__CC_IN_PAYLOAD=!0,g.processInputs(),window.__CC_IN_PAYLOAD=!1},Math.round(d))}else{window.__CC_IN_PAYLOAD=!0,g.processInputs(),window.__CC_IN_PAYLOAD=!1}})(),Zb.markFrame()";
        if s.contains(OLD_ONPAYLOAD_PROC) {
            s = s.replacen(OLD_ONPAYLOAD_PROC, NEW_ONPAYLOAD_PROC, 1);
            changed = true;
        } else if s.contains(PREV_ONPAYLOAD_PROC) {
            s = s.replacen(PREV_ONPAYLOAD_PROC, NEW_ONPAYLOAD_PROC, 1);
            changed = true;
        }

        // Cache `canvas.getBoundingClientRect()` in `nu.onMouseMove` (invalidate on resize) and avoid `{}` alloc.
        const OLD_MM_RECT: &str = "onMouseMove(e){const t=this.canvas.getBoundingClientRect();let r={};r.x=window.innerWidth/this.canvas.width,r.y=window.innerHeight/this.canvas.height,r=r.x<r.y?r.x:r.y;";
        const NEW_MM_RECT: &str = "onMouseMove(e){this._ccRectResize||(this._ccRectResize=!0,window.addEventListener(\"resize\",()=>{this._ccRect=null},{passive:!0}));const t=this._ccRect||(this._ccRect=this.canvas.getBoundingClientRect()),_rx=window.innerWidth/this.canvas.width,_ry=window.innerHeight/this.canvas.height,r=_rx<_ry?_rx:_ry;";
        if s.contains(OLD_MM_RECT) {
            s = s.replacen(OLD_MM_RECT, NEW_MM_RECT, 1);
            changed = true;
        }

        // Listen to `pointerrawupdate` on canvas for uncoalesced 1000Hz raw hardware mouse input.
        const OLD_ADD_MM: &str = "this.canvas.addEventListener(\"mousemove\",a),";
        const NEW_ADD_MM: &str = "this.canvas.addEventListener(\"mousemove\",a),\"onpointerrawupdate\"in window&&this.canvas.addEventListener(\"pointerrawupdate\",a,{passive:!0}),";
        if s.contains(OLD_ADD_MM) {
            s = s.replacen(OLD_ADD_MM, NEW_ADD_MM, 1);
            changed = true;
        }

        const OLD_REM_MM: &str = "this.canvas.removeEventListener(\"mousemove\",a),";
        const NEW_REM_MM: &str = "this.canvas.removeEventListener(\"mousemove\",a),\"onpointerrawupdate\"in window&&this.canvas.removeEventListener(\"pointerrawupdate\",a),";
        if s.contains(OLD_REM_MM) {
            s = s.replacen(OLD_REM_MM, NEW_REM_MM, 1);
            changed = true;
        }

        // 8. Fix `renderEntitiesEffects`: cull with predicted `getRenderPos()` instead of raw server `t.x, t.y`,
        //    and reuse pooled map/arrays when `effectBlending` is on (0 allocs/frame).
        const OLD_REE: &str = "renderEntitiesEffects(e){const t=this.context.fillStyle,r=this.context,i=r.canvas.width,a=r.canvas.height;if(pb.get().effectBlending){const t={};for(const r of e)for(const e of r.getEffectConfigs())e.internal||null===e.fillColor||(t[e.fillColor]||(t[e.fillColor]=[]),t[e.fillColor].push({entity:r,effectConfig:e}));for(const e in t){r.fillStyle=e,r.beginPath();for(const{entity:i,effectConfig:a}of t[e])i.addEffectPath(r,this.camera,a);r.closePath(),r.fill()}}else for(const t of e){const e=t.getEffectConfigs();if(e&&0!==e.length)for(const n of e){if(n.internal||null===n.fillColor)continue;const e=this.camera.toScale(n.internal?t.radius:n.radius),o=this.camera.getX(t.x),l=this.camera.getY(t.y);o+e<0||o-e>i||l+e<0||l-e>a||(r.beginPath(),t.addEffectPath(r,this.camera,n),r.fillStyle=n.fillColor,r.fill(),r.closePath())}}this.context.fillStyle=t}";
        const NEW_REE: &str = "renderEntitiesEffects(e){const t=this.context.fillStyle,r=this.context,i=r.canvas.width,a=r.canvas.height,c=this.camera;if(pb.get().effectBlending){const m=this._ccEffMap||(this._ccEffMap=new Map),k=this._ccEffKeys||(this._ccEffKeys=[]);for(let u=0;u<k.length;u++)m.get(k[u]).length=0;k.length=0;for(let u=0;u<e.length;u++){const o=e[u],l=o.getEffectConfigs();if(!l||0===l.length)continue;for(let s=0;s<l.length;s++){const f=l[s];if(f.internal||null===f.fillColor)continue;let d=m.get(f.fillColor);void 0===d&&(d=[],m.set(f.fillColor,d)),0===d.length&&k.push(f.fillColor),d.push(o,f)}}for(let u=0;u<k.length;u++){const o=k[u],l=m.get(o);r.fillStyle=o,r.beginPath();for(let s=0;s<l.length;s+=2)l[s].addEffectPath(r,c,l[s+1]);r.closePath(),r.fill()}}else for(let u=0;u<e.length;u++){const o=e[u],l=o.getEffectConfigs();if(l&&0!==l.length){const s=o.getRenderPos(),f=c.getX(s.x),d=c.getY(s.y);for(let h=0;h<l.length;h++){const n=l[h];if(n.internal||null===n.fillColor)continue;const p=c.toScale(n.radius);f+p<0||f-p>i||d+p<0||d-p>a||(r.beginPath(),o.addEffectPath(r,c,n),r.fillStyle=n.fillColor,r.fill(),r.closePath())}}}this.context.fillStyle=t}";
        if s.contains(OLD_REE) {
            s = s.replacen(OLD_REE, NEW_REE, 1);
            changed = true;
        }

        // 9. Zero-alloc `wg.prototype.apply()` (reuses per-smoother `_ccOut` object, ~300k allocs/sec -> 0).
        const OLD_WG_APPLY: &str = "apply(e,t,r,i,a,n,o=!1){if(!Number.isFinite(e)||!Number.isFinite(t))return{x:e,y:t};if(void 0===this.dispX||void 0===this.dispY)return this.dispX=e,this.dispY=t,this.lastVx=r,this.lastVy=i,{x:e,y:t};const l=a/Eb(),s=this.dispX+r*l,f=this.dispY+i*l,d=e-s,h=t-f,c=Math.hypot(d,h),b=d*this.lastVx+h*this.lastVy;this.lastVx=r,this.lastVy=i;const u=Math.hypot(r,i),g=Math.max(u,n),p=g*this.snapFactor;let m=this.hardSnapFactor;this.jitterWiden&&Bb()>8&&(m*=2);const y=g*m;if(c>y)return this.dispX=e,this.dispY=t,{x:e,y:t};if(o&&b<0){const e=u*l+g,t=c>1e-9?Math.min(1,e/c):1;return this.dispX=s+d*t,this.dispY=f+h*t,{x:this.dispX,y:this.dispY}}if(c<=p)return this.dispX=e,this.dispY=t,{x:e,y:t};const x=1-Math.exp(-a/this.tauMs),_=y-p,v=_>0?(c-p)/_:0,k=x+Math.max(0,Math.min(1,v))*(1-x);return this.dispX=s+d*k,this.dispY=f+h*k,{x:this.dispX,y:this.dispY}}";
        const NEW_WG_APPLY: &str = "apply(e,t,r,i,a,n,o=!1){const w=this._ccOut||(this._ccOut={x:0,y:0});if(!Number.isFinite(e)||!Number.isFinite(t))return w.x=e,w.y=t,w;if(void 0===this.dispX||void 0===this.dispY)return this.dispX=e,this.dispY=t,this.lastVx=r,this.lastVy=i,w.x=e,w.y=t,w;const l=a/Eb(),s=this.dispX+r*l,f=this.dispY+i*l,d=e-s,h=t-f,c=Math.hypot(d,h),b=d*this.lastVx+h*this.lastVy;this.lastVx=r,this.lastVy=i;const u=Math.hypot(r,i),g=Math.max(u,n),p=g*this.snapFactor;let m=this.hardSnapFactor;this.jitterWiden&&Bb()>8&&(m*=2);const y=g*m;if(c>y)return this.dispX=e,this.dispY=t,w.x=e,w.y=t,w;if(o&&b<0){const e=u*l+g,t=c>1e-9?Math.min(1,e/c):1;return this.dispX=s+d*t,this.dispY=f+h*t,w.x=this.dispX,w.y=this.dispY,w}if(c<=p)return this.dispX=e,this.dispY=t,w.x=e,w.y=t,w;const x=1-Math.exp(-a/this.tauMs),_=y-p,v=_>0?(c-p)/_:0,k=x+Math.max(0,Math.min(1,v))*(1-x);return this.dispX=s+d*k,this.dispY=f+h*k,w.x=this.dispX,w.y=this.dispY,w}";
        if s.contains(OLD_WG_APPLY) {
            s = s.replacen(OLD_WG_APPLY, NEW_WG_APPLY, 1);
            changed = true;
        }

        // 10. Skip `updateChat` `Object.values` + `Set` + `localeCompare` sort 30x/sec when chat/player count is unchanged.
        const OLD_UCHAT: &str = "updateChat(e,t){const r=Object.values(e||{}),i=[...new Set(r.map((e=>e.name)).filter(Boolean))].sort(((e,t)=>e.localeCompare(t))),a=this.state.chatProps.playerNames||[],n=a.length===i.length&&a.every(((e,t)=>e===i[t]));if(null===t)return void this.setState({chatProps:{...this.initialChatProps(),playerNames:i}});if(void 0===t)return void(n||this.setState({chatProps:{...this.state.chatProps,playerNames:i}}));";
        const NEW_UCHAT: &str = "updateChat(e,t){if(void 0===t){let c=0,h=0;if(e)for(const k in e){c++;const s=e[k]?.name;if(s)for(let j=0;j<s.length;j++)h=(h*31+s.charCodeAt(j))|0}if(c===this._ccChatCnt&&h===this._ccChatHash)return;this._ccChatCnt=c,this._ccChatHash=h}const r=Object.values(e||{}),i=[...new Set(r.map((e=>e.name)).filter(Boolean))].sort(((e,t)=>e.localeCompare(t))),a=this.state.chatProps.playerNames||[],n=a.length===i.length&&a.every(((e,t)=>e===i[t]));if(null===t)return void this.setState({chatProps:{...this.initialChatProps(),playerNames:i}});if(void 0===t)return void(n||this.setState({chatProps:{...this.state.chatProps,playerNames:i}}));";
        if s.contains(OLD_UCHAT) {
            s = s.replacen(OLD_UCHAT, NEW_UCHAT, 1);
            changed = true;
        }

        (s.into_bytes(), changed)
    }

    fn fetch_winhttp(url: &str, etag: Option<&str>) -> Option<(u32, String, Option<String>, Vec<u8>)> {
        let rest = url.strip_prefix("https://")?;
        let (host, path) = match rest.find('/') {
            Some(i) => (&rest[..i], &rest[i..]),
            None => (rest, "/"),
        };

        unsafe {
            let ua = HSTRING::from("CentClient");
            let session = WinHttpOpen(
                PCWSTR(ua.as_ptr()),
                WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                PCWSTR::null(),
                PCWSTR::null(),
                0,
            );
            if session.is_null() {
                return None;
            }

            let h_host = HSTRING::from(host);
            let conn = WinHttpConnect(session, PCWSTR(h_host.as_ptr()), 443, 0);
            if conn.is_null() {
                let _ = WinHttpCloseHandle(session);
                return None;
            }

            let h_verb = HSTRING::from("GET");
            let h_path = HSTRING::from(path);
            let req = WinHttpOpenRequest(
                conn,
                PCWSTR(h_verb.as_ptr()),
                PCWSTR(h_path.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                std::ptr::null(),
                WINHTTP_FLAG_SECURE,
            );
            if req.is_null() {
                let _ = WinHttpCloseHandle(conn);
                let _ = WinHttpCloseHandle(session);
                return None;
            }

            if let Some(tag) = etag {
                let hdr = HSTRING::from(format!("If-None-Match: {tag}\r\n"));
                let _ = WinHttpAddRequestHeaders(req, hdr.as_wide(), WINHTTP_ADDREQ_FLAG_ADD);
            }

            let ok = WinHttpSendRequest(req, None, None, 0, 0, 0).is_ok()
                && WinHttpReceiveResponse(req, std::ptr::null_mut()).is_ok();
            if !ok {
                let _ = WinHttpCloseHandle(req);
                let _ = WinHttpCloseHandle(conn);
                let _ = WinHttpCloseHandle(session);
                return None;
            }

            let mut status: u32 = 0;
            let mut status_len = std::mem::size_of::<u32>() as u32;
            let _ = WinHttpQueryHeaders(
                req,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                PCWSTR::null(),
                Some((&mut status as *mut u32).cast::<c_void>()),
                &mut status_len,
                std::ptr::null_mut(),
            );

            let mut ct_buf = [0u16; 256];
            let mut ct_len = (ct_buf.len() * 2) as u32;
            let content_type = if WinHttpQueryHeaders(
                req,
                WINHTTP_QUERY_CONTENT_TYPE,
                PCWSTR::null(),
                Some(ct_buf.as_mut_ptr().cast::<c_void>()),
                &mut ct_len,
                std::ptr::null_mut(),
            )
            .is_ok()
            {
                String::from_utf16_lossy(&ct_buf[..(ct_len as usize / 2)])
            } else {
                guess_content_type(url).to_string()
            };

            let mut et_buf = [0u16; 256];
            let mut et_len = (et_buf.len() * 2) as u32;
            let new_etag = if WinHttpQueryHeaders(
                req,
                WINHTTP_QUERY_ETAG,
                PCWSTR::null(),
                Some(et_buf.as_mut_ptr().cast::<c_void>()),
                &mut et_len,
                std::ptr::null_mut(),
            )
            .is_ok()
            {
                Some(String::from_utf16_lossy(&et_buf[..(et_len as usize / 2)]))
            } else {
                None
            };

            let mut body = Vec::new();
            if status == 200 {
                loop {
                    let mut avail: u32 = 0;
                    if WinHttpQueryDataAvailable(req, &mut avail).is_err() || avail == 0 {
                        break;
                    }
                    let start = body.len();
                    body.resize(start + avail as usize, 0);
                    let mut read: u32 = 0;
                    if WinHttpReadData(req, body[start..].as_mut_ptr().cast::<c_void>(), avail, &mut read).is_err()
                        || read == 0
                    {
                        body.truncate(start);
                        break;
                    }
                    body.truncate(start + read as usize);
                }
            }

            let _ = WinHttpCloseHandle(req);
            let _ = WinHttpCloseHandle(conn);
            let _ = WinHttpCloseHandle(session);
            Some((status, content_type, new_etag, body))
        }
    }

    fn queue_background_refresh(url: String, key: u64) {
        let set = REFRESHED.get_or_init(|| Mutex::new(HashSet::new()));
        if let Ok(mut guard) = set.lock()
            && !guard.insert(key)
        {
            return;
        }
        let tx = REFRESH_TX.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<(String, u64)>();
            std::thread::spawn(move || {
                // Wait 5s so startup CPU/network stay 100% dedicated to loading the game,
                // then release the preloaded RAM cache (disk cache still serves late assets).
                std::thread::sleep(std::time::Duration::from_secs(5));
                if let Ok(mut map) = mem_cache().write() {
                    map.clear();
                    map.shrink_to_fit();
                }
                let dir = cache_dir();
                let _ = std::fs::create_dir_all(&dir);
                while let Ok((u, k)) = rx.recv() {
                    let etag_path = dir.join(format!("{k:016x}.etag"));
                    let old_etag = std::fs::read_to_string(&etag_path).ok();
                    let Some((status, ct, new_etag, body)) = fetch_winhttp(&u, old_etag.as_deref()) else {
                        continue;
                    };
                    if status != 200 || body.is_empty() {
                        continue;
                    }
                    let (patched, _) = patch_bundle(&u, body);
                    if patched.is_empty() {
                        continue;
                    }
                    let tmp_path = dir.join(format!("{k:016x}.tmp"));
                    let bin_path = dir.join(format!("{k:016x}.bin"));
                    let ct_path = dir.join(format!("{k:016x}.ct"));
                    if std::fs::write(&tmp_path, &patched).is_ok() {
                        let _ = std::fs::rename(&tmp_path, &bin_path);
                        let _ = std::fs::write(&ct_path, ct);
                        if let Some(tag) = new_etag {
                            let _ = std::fs::write(&etag_path, tag);
                        }
                    }
                }
            });
            tx
        });
        let _ = tx.send((url, key));
    }

    pub fn install(webview: &wry::WebView) {
        let _ = std::fs::create_dir_all(cache_dir());
        let controller = webview.controller();
        let Ok(core): windows::core::Result<ICoreWebView2> = (unsafe { controller.CoreWebView2() }) else {
            return;
        };
        let Ok(core2) = core.cast::<ICoreWebView2_2>() else {
            return;
        };
        let Ok(env) = (unsafe { core2.Environment() }) else {
            return;
        };

        let filter = HSTRING::from("https://evades.io/*");
        let filter_ga = HSTRING::from("https://www.googletagmanager.com/*");
        unsafe {
            let _ = core.AddWebResourceRequestedFilter(
                PCWSTR(filter.as_ptr()),
                COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
            );
            let _ = core.AddWebResourceRequestedFilter(
                PCWSTR(filter_ga.as_ptr()),
                COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
            );
        }

        let handler = WebResourceRequestedEventHandler::create(Box::new(
            move |_sender, args: Option<ICoreWebView2WebResourceRequestedEventArgs>| {
                let Some(args) = args else {
                    return Ok(());
                };
                let Ok(req) = (unsafe { args.Request() }) else {
                    return Ok(());
                };

                let mut method_raw = PWSTR::null();
                if unsafe { req.Method(&mut method_raw) }.is_err() || method_raw.is_null() {
                    return Ok(());
                }
                let method = unsafe {
                    let s = method_raw.to_string().unwrap_or_default();
                    CoTaskMemFree(Some(method_raw.0.cast::<c_void>()));
                    s
                };
                if method != "GET" {
                    return Ok(());
                }

                let mut uri_raw = PWSTR::null();
                if unsafe { req.Uri(&mut uri_raw) }.is_err() || uri_raw.is_null() {
                    return Ok(());
                }
                let url = unsafe {
                    let s = uri_raw.to_string().unwrap_or_default();
                    CoTaskMemFree(Some(uri_raw.0.cast::<c_void>()));
                    s
                };

                if url.starts_with("https://www.googletagmanager.com/") {
                    let ok = HSTRING::from("No Content");
                    let hdr = HSTRING::from("Content-Type: application/javascript");
                    unsafe {
                        if let Ok(resp) = env.CreateWebResourceResponse(None, 204, PCWSTR(ok.as_ptr()), PCWSTR(hdr.as_ptr())) {
                            let _ = args.SetResponse(&resp);
                        }
                    }
                    return Ok(());
                }

                if !is_cacheable_url(&url) {
                    return Ok(());
                }

                let key = fnv1a64(&url);
                queue_background_refresh(url.clone(), key);

                // Zero-copy serve directly from preloaded RAM cache while holding read guard.
                if let Ok(map) = mem_cache().read()
                    && let Some((bytes, ct)) = map.get(&key)
                {
                    let headers = HSTRING::from(format!(
                        "Content-Type: {ct}\r\nCache-Control: public, max-age=31536000, immutable\r\nAccess-Control-Allow-Origin: *"
                    ));
                    let ok_reason = HSTRING::from("OK");
                    unsafe {
                        if let Some(stream) = SHCreateMemStream(Some(bytes))
                            && let Ok(resp) = env.CreateWebResourceResponse(
                                &stream,
                                200,
                                PCWSTR(ok_reason.as_ptr()),
                                PCWSTR(headers.as_ptr()),
                            )
                        {
                            let _ = args.SetResponse(&resp);
                        }
                    }
                    return Ok(());
                }

                // Fallback: disk cache (if preload thread is still mid-read on first ms)
                let dir = cache_dir();
                let Ok(bytes) = std::fs::read(dir.join(format!("{key:016x}.bin"))) else {
                    return Ok(());
                };
                if bytes.is_empty() {
                    return Ok(());
                }
                let ct = std::fs::read_to_string(dir.join(format!("{key:016x}.ct")))
                    .unwrap_or_else(|_| guess_content_type(&url).to_string());
                let headers = HSTRING::from(format!(
                    "Content-Type: {ct}\r\nCache-Control: public, max-age=31536000, immutable\r\nAccess-Control-Allow-Origin: *"
                ));
                let ok_reason = HSTRING::from("OK");
                unsafe {
                    if let Some(stream) = SHCreateMemStream(Some(&bytes))
                        && let Ok(resp) = env.CreateWebResourceResponse(
                            &stream,
                            200,
                            PCWSTR(ok_reason.as_ptr()),
                            PCWSTR(headers.as_ptr()),
                        )
                    {
                        let _ = args.SetResponse(&resp);
                    }
                }
                Ok(())
            },
        ));

        let mut token = std::mem::MaybeUninit::zeroed();
        unsafe {
            let _ = core.add_WebResourceRequested(&handler, token.as_mut_ptr());
        }
    }
}

pub fn preload() {
    #[cfg(target_os = "windows")]
    imp::preload();
}

pub fn install(webview: &wry::WebView) {
    #[cfg(target_os = "windows")]
    imp::install(webview);
}
