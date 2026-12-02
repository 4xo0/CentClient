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

    const BUNDLE_PATCHES: &[(&str, &str)] = &[
        (
            "this.image=r,this.image.src=r.toDataURL(),this.context=i,this.src=this.image.src,",
            "this.image=r,Object.defineProperty(r,\"src\",{configurable:!0,get(){return this.__s||(this.__s=this.toDataURL())}}),this.context=i,Object.defineProperty(this,\"src\",{configurable:!0,get(){return this.image.src}}),",
        ),
        (
            "const h=t-d;if(h>0){if(s)s(e,h);else{e.x+=e.vx*h;e.y+=e.vy*h;if(f){const t=f.x+e.radius,r=f.x+f.width-e.radius,u=f.y+e.radius,v=f.y+f.height-e.radius;if(e.x<t)e.x=t;else if(e.x>r)e.x=r;if(e.y<u)e.y=u;else if(e.y>v)e.y=v}if(i.length>0){const w=zg(e.x,e.y,e.vx,e.vy,e.radius,i);if(w.hit){e.x=w.x;e.y=w.y}}}}return e}",
            "const h=t-d;if(h>0){s?s(e,h):(e.x+=e.vx*h,e.y+=e.vy*h);if(f){const t=f.x+e.radius,r=f.x+f.width-e.radius,u=f.y+e.radius,v=f.y+f.height-e.radius;if(e.x<t)e.x=t;else if(e.x>r)e.x=r;if(e.y<u)e.y=u;else if(e.y>v)e.y=v}if(i.length>0){const w=zg(e.x,e.y,e.vx,e.vy,e.radius,i);if(w.hit){e.x=w.x;e.y=w.y}}}return e}",
        ),
        (
            "const h=t-d;return h>0&&(s?s(e,h):(e.x+=e.vx*h,e.y+=e.vy*h)),e}",
            "const h=t-d;if(h>0){s?s(e,h):(e.x+=e.vx*h,e.y+=e.vy*h);if(f){const t=f.x+e.radius,r=f.x+f.width-e.radius,u=f.y+e.radius,v=f.y+f.height-e.radius;if(e.x<t)e.x=t;else if(e.x>r)e.x=r;if(e.y<u)e.y=u;else if(e.y>v)e.y=v}if(i.length>0){const w=zg(e.x,e.y,e.vx,e.vy,e.radius,i);if(w.hit){e.x=w.x;e.y=w.y}}}return e}",
        ),
        (
            "getExtrapolateLeadTicks(e,t){const r=Math.min(this.getLeadElapsedMs(),t);return this.isEnabled()?Math.min((Math.max(0,e-t)+r)/t,20):Math.min(1,r/t)}",
            "getExtrapolateLeadTicks(e,t){const r=Math.min(this.getLeadElapsedMs(),6*t);return this.isEnabled()?Math.min((Math.max(0,e-t)+r)/t,20):Math.min(1,r/t)}",
        ),
        (
            "getExtrapolateLeadTicks(e,t){const r=Math.min(this.getLeadElapsedMs(),2*t);return this.isEnabled()?Math.min((Math.max(0,e-t)+r)/t,20):Math.min(1,r/t)}",
            "getExtrapolateLeadTicks(e,t){const r=Math.min(this.getLeadElapsedMs(),6*t);return this.isEnabled()?Math.min((Math.max(0,e-t)+r)/t,20):Math.min(1,r/t)}",
        ),
        (
            "getExtrapolateLeadTicks(e,t){const r=this.getLeadElapsedMs();return this.isEnabled()?Math.min((e+r)/t,Qb):Math.min(1,r/t)}",
            "getExtrapolateLeadTicks(e,t){const r=Math.min(this.getLeadElapsedMs(),6*t);return this.isEnabled()?Math.min((Math.max(0,e-t)+r)/t,20):Math.min(1,r/t)}",
        ),
        (
            "getExtrapolateLeadTicks(e,t){const r=this.getLeadElapsedMs();return this.isEnabled()?Math.min((Math.max(0,e-t)+r)/t,Qb):Math.min(1,r/t)}",
            "getExtrapolateLeadTicks(e,t){const r=Math.min(this.getLeadElapsedMs(),6*t);return this.isEnabled()?Math.min((Math.max(0,e-t)+r)/t,20):Math.min(1,r/t)}",
        ),
        (
            "function fy(e,t,r,i,a,n,o){const l=a-Math.min(Math.max(0,r-i),n*i),s=[];",
            "function fy(e,t,r,i,a,n,o){const l=yb-n*i,s=[];",
        ),
        (
            "function fy(e,t,r,i,a,n,o){const l=a-(Math.min(r/i,n)-1)*i,s=[];let f=0,d=t??[],h=o||null;for(let t=0;t<e.length;t++){const r=e[t];if(!r.heldKeys)continue;const a=(r.time-l)/i;if(!Number.isFinite(a))continue;const n=Math.round(a),o=Math.abs(n-a)<1e-6?n:a;void 0!==r.mouseDown&&(h=r.mouseDown?{x:r.mouseDown.x,y:r.mouseDown.y}:null),o<=f?d=r.heldKeys:(s.push({ticks:o-f,heldKeys:d,mouse:h}),f=o,d=r.heldKeys)}return f<n&&s.push({ticks:n-f,heldKeys:d,mouse:h}),s}",
            "function fy(e,t,r,i,a,n,o){const l=yb-n*i,s=[];let f=0,d=t??[],h=o||null;for(let t=0;t<e.length;t++){const r=e[t];if(!r.heldKeys)continue;const a=(r.time-l)/i;if(!Number.isFinite(a))continue;const c=Math.round(a),u=Math.min(n,Math.abs(c-a)<1e-6?c:a);void 0!==r.mouseDown&&(h=r.mouseDown?{x:r.mouseDown.x,y:r.mouseDown.y}:null),u<=f?d=r.heldKeys:(s.push({ticks:u-f,heldKeys:d,mouse:h}),f=u,d=r.heldKeys)}return f<n&&s.push({ticks:n-f,heldKeys:d,mouse:h}),s}",
        ),
        (
            "const g=Math.min(s,120),p=1e3/e.serverTickRate,m=Math.min(Math.max(0,f/p-1),g),y=d-m*p,x=[];",
            "const g=Math.min(s,120),p=1e3/e.serverTickRate,y=yb-g*p,x=[];",
        ),
        (
            "const _lm=e._ccLiveMouse;if(_lm&&_lm.length)for(;_lm.length&&_lm[0].time<y;)_lm.shift();",
            "const _lm=e._ccLiveMouse,_cut=n.length&&Number.isFinite(n[n.length-1].time)?n[n.length-1].time:y;if(_lm&&_lm.length)for(;_lm.length&&_lm[0].time<=_cut;)_lm.shift();",
        ),
        (
            "const g=Math.min(s,120),p=1e3/e.serverTickRate,m=Math.min(Math.max(0,f/p-1),g),y=d-m*p,x=[];let _=0;const v=e=>u?Fp(e||[],u):e||[];let k=null;b&&b.mouse&&b.mouse.active?k={active:!0,x:b.mouse.x,y:b.mouse.y,heldKeys:v(b.heldKeys)}:b&&b.heldKeys&&b.heldKeys.length>0&&(k={active:!1,x:null,y:null,heldKeys:v(b.heldKeys)});for(let e=0;e<n.length;e++){const t=n[e];let r;if(Number.isFinite(t.time)&&Number.isFinite(y)){r=(t.time-y)/p;const e=Math.round(r);Math.abs(e-r)<1e-6&&(r=e)}else r=Math.floor(g)-1-(n.length-1-e);r>g&&(r=g);r<=_?k=t:(x.push({ticks:r-_,cmd:k}),_=r,k=t)}_<g&&x.push({ticks:g-_,cmd:k});",
            "const g=Math.min(s,120),p=1e3/e.serverTickRate,y=yb-g*p,x=[];let _=0;const v=e=>u?Fp(e||[],u):e||[];let k=null;b&&b.mouse&&b.mouse.active?k={active:!0,x:b.mouse.x,y:b.mouse.y,heldKeys:v(b.heldKeys)}:b&&b.heldKeys&&b.heldKeys.length>0&&(k={active:!1,x:null,y:null,heldKeys:v(b.heldKeys)});const _lm=e._ccLiveMouse,_cut=n.length&&Number.isFinite(n[n.length-1].time)?n[n.length-1].time:y;if(_lm&&_lm.length)for(;_lm.length&&_lm[0].time<=_cut;)_lm.shift();const _n1=n.length,_n2=_lm?_lm.length:0,_emp=[];for(let _i1=0,_i2=0;_i1<_n1||_i2<_n2;){let t;if(_i1<_n1&&(_i2>=_n2||!Number.isFinite(n[_i1].time)||n[_i1].time<=_lm[_i2].time))t=n[_i1++];else{t=_lm[_i2++];t.heldKeys=k&&k.heldKeys?k.heldKeys:_emp}let r;if(Number.isFinite(t.time)&&Number.isFinite(y)){r=(t.time-y)/p;const q=Math.round(r);Math.abs(q-r)<1e-6&&(r=q)}else r=Math.floor(g)-1-(_n1-1-(_i1-1));r>g&&(r=g),r<=_?k=t:(x.push({ticks:r-_,cmd:k}),_=r,k=t)}_<g&&x.push({ticks:g-_,cmd:k});",
        ),
        (
            "const g=Math.min(s,120),p=1e3/e.serverTickRate,m=Math.min(f/p,g),y=d-(m-1)*p,x=[];let _=0;const v=e=>u?Fp(e||[],u):e||[];let k=null;b&&b.mouse&&b.mouse.active?k={active:!0,x:b.mouse.x,y:b.mouse.y,heldKeys:v(b.heldKeys)}:b&&b.heldKeys&&b.heldKeys.length>0&&(k={active:!1,x:null,y:null,heldKeys:v(b.heldKeys)});for(let e=0;e<n.length;e++){const t=n[e];let r;if(Number.isFinite(t.time)&&Number.isFinite(y)){r=(t.time-y)/p;const e=Math.round(r);Math.abs(e-r)<1e-6&&(r=e)}else r=Math.floor(g)-1-(n.length-1-e);r<=_?k=t:(x.push({ticks:r-_,cmd:k}),_=r,k=t)}if(_<g){let t=k,r=_;void 0!==e.mouseDown&&null!==e.mouseDown?(k&&k.active||(r=Math.max(_,Math.min(g,m-1))),r>_&&x.push({ticks:r-_,cmd:k}),t={active:!0,x:e.mouseDown.x,y:e.mouseDown.y,heldKeys:v(e.keys&&e.keys.get?e.keys.get():[])}):null===e.mouseDown&&k&&k.active&&(t={active:!1,x:null,y:null,heldKeys:v(e.keys&&e.keys.get?e.keys.get():[])}),r<g&&x.push({ticks:g-r,cmd:t})}",
            "const g=Math.min(s,120),p=1e3/e.serverTickRate,y=yb-g*p,x=[];let _=0;const v=e=>u?Fp(e||[],u):e||[];let k=null;b&&b.mouse&&b.mouse.active?k={active:!0,x:b.mouse.x,y:b.mouse.y,heldKeys:v(b.heldKeys)}:b&&b.heldKeys&&b.heldKeys.length>0&&(k={active:!1,x:null,y:null,heldKeys:v(b.heldKeys)});const _lm=e._ccLiveMouse,_cut=n.length&&Number.isFinite(n[n.length-1].time)?n[n.length-1].time:y;if(_lm&&_lm.length)for(;_lm.length&&_lm[0].time<=_cut;)_lm.shift();const _n1=n.length,_n2=_lm?_lm.length:0,_emp=[];for(let _i1=0,_i2=0;_i1<_n1||_i2<_n2;){let t;if(_i1<_n1&&(_i2>=_n2||!Number.isFinite(n[_i1].time)||n[_i1].time<=_lm[_i2].time))t=n[_i1++];else{t=_lm[_i2++];t.heldKeys=k&&k.heldKeys?k.heldKeys:_emp}let r;if(Number.isFinite(t.time)&&Number.isFinite(y)){r=(t.time-y)/p;const q=Math.round(r);Math.abs(q-r)<1e-6&&(r=q)}else r=Math.floor(g)-1-(_n1-1-(_i1-1));r>g&&(r=g),r<=_?k=t:(x.push({ticks:r-_,cmd:k}),_=r,k=t)}_<g&&x.push({ticks:g-_,cmd:k});",
        ),
        (
            "this.gameState.usingGamepad=!1;let a=!1;for(const t of r){const{action:r,bindingIndex:i}=t;if(r.id!==Ic.ToggleAreaInfo||this.gameState.isDev)if(\"control\"!==r.type){if(\"game\"===r.type){const t=au(r,i,e);t.forEach((e=>this.gameState.keys.keyDown(e)));const n=this.keyboardActionDown.get(e.keyCode)||new Set;t.forEach((e=>n.add(e))),this.keyboardActionDown.set(e.keyCode,n),a=!0}}else a=this.handleControlAction(r.id,e)||a}a&&e.preventDefault()}onKeyUp(e){if(this.inputBlocked)return;if(this.gameState.initial)return;const t=this.keyboardActionDown.get(e.keyCode);if(t){for(const r of t){Array.from(this.keyboardActionDown.entries()).some((([t,i])=>t!==e.keyCode&&i.has(r)))||this.gameState.keys.keyUp(r)}this.keyboardActionDown.delete(e.keyCode),this.gameState.usingGamepad=!1}}",
            "this.gameState.usingGamepad=!1;let a=!1,_gf=!1;for(const t of r){const{action:r,bindingIndex:i}=t;if(r.id!==Ic.ToggleAreaInfo||this.gameState.isDev)if(\"control\"!==r.type){if(\"game\"===r.type){const t=au(r,i,e);t.forEach((e=>this.gameState.keys.keyDown(e)));const n=this.keyboardActionDown.get(e.keyCode)||new Set;t.forEach((e=>n.add(e))),this.keyboardActionDown.set(e.keyCode,n),a=!0,_gf=!0}}else a=this.handleControlAction(r.id,e)||a}if(_gf&&!this.gameState.disconnected&&this.gameState.self&&this.gameState.self.entity&&this.gameState.keys.difference(this.gameState.previousKeys).length>0){window.__CC_CLEAR_PHASE?.(),this.gameState.processInputs()}a&&e.preventDefault()}onKeyUp(e){if(this.inputBlocked)return;if(this.gameState.initial)return;const t=this.keyboardActionDown.get(e.keyCode);if(t){for(const r of t){Array.from(this.keyboardActionDown.entries()).some((([t,i])=>t!==e.keyCode&&i.has(r)))||this.gameState.keys.keyUp(r)}this.keyboardActionDown.delete(e.keyCode),this.gameState.usingGamepad=!1;if(!this.gameState.disconnected&&this.gameState.self&&this.gameState.self.entity&&this.gameState.keys.difference(this.gameState.previousKeys).length>0){window.__CC_CLEAR_PHASE?.(),this.gameState.processInputs()}}}",
        ),
        (
            "if(i.size){const t=this.mouseActionDown.get(e.button)||new Set;for(const e of i)t.add(e);this.mouseActionDown.set(e.button,t);if(i.has(Fh.ENABLE_MOUSE_KEY)){this._ccMouseTogglePending=!0;if(this.gameState&&!this.gameState.initial&&!this.gameState.disconnected&&window.__CC_CAMERA){window.__CC_CLEAR_PHASE?.(),this.update(this.gameState,window.__CC_CAMERA),this.gameState.processInputs()}}}}onMouseUp(e){",
            "if(i.size){const t=this.mouseActionDown.get(e.button)||new Set;for(const e of i)t.add(e);this.mouseActionDown.set(e.button,t);if(i.has(Fh.ENABLE_MOUSE_KEY))this._ccMouseTogglePending=!0;if(this.gameState&&!this.gameState.initial&&!this.gameState.disconnected){window.__CC_CLEAR_PHASE?.(),i.has(Fh.ENABLE_MOUSE_KEY)&&window.__CC_CAMERA&&this.update(this.gameState,window.__CC_CAMERA),this.gameState.processInputs()}}}onMouseUp(e){",
        ),
        (
            "if(i.size){const t=this.mouseActionDown.get(e.button)||new Set;for(const e of i)t.add(e);this.mouseActionDown.set(e.button,t);if(i.has(Fh.ENABLE_MOUSE_KEY)){this._ccMouseTogglePending=!0;if(this.gameState&&!this.gameState.initial&&!this.gameState.disconnected&&window.__CC_CAMERA){this.update(this.gameState,window.__CC_CAMERA),this.gameState.processInputs()}}}}onMouseUp(e){",
            "if(i.size){const t=this.mouseActionDown.get(e.button)||new Set;for(const e of i)t.add(e);this.mouseActionDown.set(e.button,t);if(i.has(Fh.ENABLE_MOUSE_KEY))this._ccMouseTogglePending=!0;if(this.gameState&&!this.gameState.initial&&!this.gameState.disconnected){window.__CC_CLEAR_PHASE?.(),i.has(Fh.ENABLE_MOUSE_KEY)&&window.__CC_CAMERA&&this.update(this.gameState,window.__CC_CAMERA),this.gameState.processInputs()}}}onMouseUp(e){",
        ),
        (
            "if(i.size){const t=this.mouseActionDown.get(e.button)||new Set;for(const e of i)t.add(e);this.mouseActionDown.set(e.button,t)}}onMouseUp(e){",
            "if(i.size){const t=this.mouseActionDown.get(e.button)||new Set;for(const e of i)t.add(e);this.mouseActionDown.set(e.button,t);if(i.has(Fh.ENABLE_MOUSE_KEY))this._ccMouseTogglePending=!0;if(this.gameState&&!this.gameState.initial&&!this.gameState.disconnected){window.__CC_CLEAR_PHASE?.(),i.has(Fh.ENABLE_MOUSE_KEY)&&window.__CC_CAMERA&&this.update(this.gameState,window.__CC_CAMERA),this.gameState.processInputs()}}}onMouseUp(e){",
        ),
        (
            "const t=this.mouseActionDown.get(e.button);if(t){this.mouseActionDown.delete(e.button);for(const e of t){this.isKeyTypeHeld(e)||this.gameState.keys.keyUp(e)}if(t.has(Fh.ENABLE_MOUSE_KEY)&&!pb.get().toggleMouseMovement&&this.gameState&&!this.gameState.initial&&!this.gameState.disconnected&&window.__CC_CAMERA){window.__CC_CLEAR_PHASE?.(),this.update(this.gameState,window.__CC_CAMERA),this.gameState.processInputs()}}}",
            "const t=this.mouseActionDown.get(e.button);if(t){this.mouseActionDown.delete(e.button);for(const e of t){this.isKeyTypeHeld(e)||this.gameState.keys.keyUp(e)}if(this.gameState&&!this.gameState.initial&&!this.gameState.disconnected){window.__CC_CLEAR_PHASE?.(),t.has(Fh.ENABLE_MOUSE_KEY)&&!pb.get().toggleMouseMovement&&window.__CC_CAMERA&&this.update(this.gameState,window.__CC_CAMERA),this.gameState.processInputs()}}}",
        ),
        (
            "const t=this.mouseActionDown.get(e.button);if(t){this.mouseActionDown.delete(e.button);for(const e of t){this.isKeyTypeHeld(e)||this.gameState.keys.keyUp(e)}if(t.has(Fh.ENABLE_MOUSE_KEY)&&!pb.get().toggleMouseMovement&&this.gameState&&!this.gameState.initial&&!this.gameState.disconnected&&window.__CC_CAMERA){this.update(this.gameState,window.__CC_CAMERA),this.gameState.processInputs()}}}",
            "const t=this.mouseActionDown.get(e.button);if(t){this.mouseActionDown.delete(e.button);for(const e of t){this.isKeyTypeHeld(e)||this.gameState.keys.keyUp(e)}if(this.gameState&&!this.gameState.initial&&!this.gameState.disconnected){window.__CC_CLEAR_PHASE?.(),t.has(Fh.ENABLE_MOUSE_KEY)&&!pb.get().toggleMouseMovement&&window.__CC_CAMERA&&this.update(this.gameState,window.__CC_CAMERA),this.gameState.processInputs()}}}",
        ),
        (
            "const t=this.mouseActionDown.get(e.button);if(t){this.mouseActionDown.delete(e.button);for(const e of t){this.isKeyTypeHeld(e)||this.gameState.keys.keyUp(e)}}}",
            "const t=this.mouseActionDown.get(e.button);if(t){this.mouseActionDown.delete(e.button);for(const e of t){this.isKeyTypeHeld(e)||this.gameState.keys.keyUp(e)}if(this.gameState&&!this.gameState.initial&&!this.gameState.disconnected){window.__CC_CLEAR_PHASE?.(),t.has(Fh.ENABLE_MOUSE_KEY)&&!pb.get().toggleMouseMovement&&window.__CC_CAMERA&&this.update(this.gameState,window.__CC_CAMERA),this.gameState.processInputs()}}}",
        ),
        (
            "const o=this.isKeyTypeHeld(Fh.ENABLE_MOUSE_KEY),l=o&&!this.enableMouseWasHeld;",
            "const o=this.isKeyTypeHeld(Fh.ENABLE_MOUSE_KEY),l=o&&!this.enableMouseWasHeld||!!this._ccMouseTogglePending;this._ccMouseTogglePending=!1;",
        ),
        (
            "this.x=(i.pageX-t.left)/r,this.y=(i.pageY-t.top)/r;const _g=this.gameState;if(_g&&!this.inputBlocked&&!_g.initial&&!_g.disconnected&&!_g.usingGamepad&&_g.mouseDown&&performance.now()-(this._ccFlickMs||0)>=12&&window.__CC_CAMERA){const _sc=window.__CC_CAMERA.getScale?window.__CC_CAMERA.getScale():1;if(_sc>0){const _nx=Math.round((this.x-this.canvas.width*.5)/_sc),_ny=Math.round((this.y-this.canvas.height*.5)/_sc),_l=_g.mouseDown,_d1=Math.hypot(_l.x,_l.y),_d2=Math.hypot(_nx,_ny);if(_d1>4&&_d2>4&&(_l.x*_nx+_l.y*_ny)/(_d1*_d2)<.966||Math.abs(Math.min(1,_d1/150)-Math.min(1,_d2/150))>=.18){this._ccFlickMs=performance.now(),_g.mouseDown={x:_nx,y:_ny},window.__CC_CLEAR_PHASE?.(),_g.processInputs()}}}}onMouseDown(e){",
            "this.x=(i.pageX-t.left)/r,this.y=(i.pageY-t.top)/r}onMouseDown(e){",
        ),
        (
            "this.x=(i.pageX-t.left)/r,this.y=(i.pageY-t.top)/r;const _g=this.gameState;if(_g&&!this.inputBlocked&&!_g.initial&&!_g.disconnected&&!_g.usingGamepad&&_g.mouseDown&&_g.packetNumber!==this._ccFlickPkt&&window.__CC_CAMERA){const _sc=window.__CC_CAMERA.getScale?window.__CC_CAMERA.getScale():1;if(_sc>0){const _nx=Math.round((this.x-this.canvas.width*.5)/_sc),_ny=Math.round((this.y-this.canvas.height*.5)/_sc),_l=_g.mouseDown,_d1=Math.hypot(_l.x,_l.y),_d2=Math.hypot(_nx,_ny);if(_d1>4&&_d2>4&&(_l.x*_nx+_l.y*_ny)/(_d1*_d2)<.906||Math.abs(Math.min(1,_d1/150)-Math.min(1,_d2/150))>=.25){this._ccFlickPkt=_g.packetNumber,_g.mouseDown={x:_nx,y:_ny},window.__CC_CLEAR_PHASE?.(),_g.processInputs()}}}}onMouseDown(e){",
            "this.x=(i.pageX-t.left)/r,this.y=(i.pageY-t.top)/r}onMouseDown(e){",
        ),
        (
            "this.x=(i.pageX-t.left)/r,this.y=(i.pageY-t.top)/r;if(!this.inputBlocked&&this.gameState&&!this.gameState.initial&&!this.gameState.disconnected&&!this.gameState.usingGamepad&&window.__CC_CAMERA){const a=pb.get();if(a.enableMouseMovement&&(a.toggleMouseMovement?this.mouseMovementToggled:this.isKeyTypeHeld(Fh.ENABLE_MOUSE_KEY))&&!this.isPointerOverButton()){const n=this.gameState.packetNumber;if(n!==this._ccFlickPkt){const l=this.gameState.mouseDown;this.updateMouseDirection(this.gameState,window.__CC_CAMERA);const s=this.gameState.mouseDown;if(s&&l){const d1=Math.hypot(l.x,l.y),d2=Math.hypot(s.x,s.y);if(d1>4&&d2>4&&(l.x*s.x+l.y*s.y)/(d1*d2)<.906||Math.abs(Math.min(1,d1/150)-Math.min(1,d2/150))>=.25){this._ccFlickPkt=n;this.gameState.processInputs()}}}}}}onMouseDown(e){",
            "this.x=(i.pageX-t.left)/r,this.y=(i.pageY-t.top)/r}onMouseDown(e){",
        ),
        (
            "const r=Math.min(Math.max(0,e-t),300);this.rttExcessMs+=.08*(r-this.rttExcessMs)",
            "const r=Math.min(Math.max(0,e-t),35);this.rttExcessMs=this.rttWindow.length<6?0:this.rttExcessMs+(r<this.rttExcessMs?.15:.05)*(r-this.rttExcessMs)",
        ),
        (
            "initStep(e,t){e.timePreparing=Number.isFinite(this.timePreparing)?this.timePreparing:0,e.timeLurching=Number.isFinite(this.timeLurching)?this.timeLurching:0,e.angle=t.pred.angle,e.lurchSpeed=t.pred.lurchSpeed,e.slow=Jg(this),e.speed=Math.hypot(e.vx,e.vy)/(e.slow>0?e.slow:1),e.angleIncrement=t.tickTime/1e3*1.5,!0===this.reduced&&(e.angleIncrement*=.5),e.stomped=Number.isFinite(this.stompedStunTime)&&this.stompedStunTime>0}stepTick(e,t,r){if(0===t.timePreparing)if(0===t.timeLurching)t.timePreparing+=r.tickTime;else if(t.timeLurching+=r.tickTime,t.timeLurching>300)t.timeLurching=0,t.speed=0;else{const e=1-Math.pow(t.timeLurching/300,5);t.speed=t.lurchSpeed*Math.max(0,e)}else t.timePreparing+=r.tickTime,t.timePreparing>300?(t.timePreparing=0,t.timeLurching+=r.tickTime,t.speed=t.lurchSpeed):t.speed=t.lurchSpeed/4;if(!t.stomped){",
            "initStep(e,t){e.phaseTicks=Math.max(1,Math.round(300/t.tickTime)),e.timePreparing=Number.isFinite(this.timePreparing)?Math.round(this.timePreparing/t.tickTime):0,e.timeLurching=Number.isFinite(this.timeLurching)?Math.round(this.timeLurching/t.tickTime):0,e.angle=t.pred.angle,e.lurchSpeed=t.pred.lurchSpeed,e.slow=Jg(this),e.speed=Math.hypot(e.vx,e.vy)/(e.slow>0?e.slow:1),e.angleIncrement=t.tickTime/1e3*1.5,!0===this.reduced&&(e.angleIncrement*=.5),e.stomped=Number.isFinite(this.stompedStunTime)&&this.stompedStunTime>0}stepTick(e,t,r){if(0===t.timePreparing)if(0===t.timeLurching)t.timePreparing=1,t.speed=t.lurchSpeed/4;else if(t.timeLurching+=1,t.timeLurching>t.phaseTicks)t.timeLurching=0,t.speed=0;else{const e=1-Math.pow(t.timeLurching/t.phaseTicks,5);t.speed=t.lurchSpeed*Math.max(0,e)}else t.timePreparing+=1,t.timePreparing>t.phaseTicks?(t.timePreparing=0,t.timeLurching=1,t.speed=t.lurchSpeed):t.speed=t.lurchSpeed/4;if(!t.stomped&&t.slow>0){",
        ),
        (
            "getRenderPos(){return void 0!==this.predictedX&&void 0!==this.predictedY?{x:this.predictedX,y:this.predictedY}:{x:this.x,y:this.y}}",
            "getRenderPos(){const e=this._ccRp||(this._ccRp={x:0,y:0});return void 0!==this.predictedX&&void 0!==this.predictedY?(e.x=this.predictedX,e.y=this.predictedY):(e.x=this.x,e.y=this.y),e}",
        ),
        (
            "render(e,t){pb.get().enemiesOnMinimap?this.showOnMap=!0:this.showOnMap=!1,(this.isHarmless||this.grassHarmless||this.hidden)&&(e.globalAlpha=.4);const{x:r,y:i}=this.getRenderPos(),a=e=>this.predictedTimeLeft(e);",
            "render(e,t){this.showOnMap=!!pb.get().enemiesOnMinimap;const _p=this.getRenderPos(),r=_p.x,i=_p.y,_rad=t.toScale((void 0!==this.visualRadius?this.visualRadius:this.radius)+48),_sx=t.getX(r),_sy=t.getY(i);if(_sx+_rad<0||_sx-_rad>e.canvas.width||_sy+_rad<0||_sy-_rad>e.canvas.height)return;(this.isHarmless||this.grassHarmless||this.hidden)&&(e.globalAlpha=.4);const a=e=>this.predictedTimeLeft(e);",
        ),
        (
            "this.useSmartOutlines()?!wu()&&\"#000000\"!=this.color||\"#ffffff\"==this.color?e.strokeStyle=`rgba(0, 0, 0, ${r})`:e.strokeStyle=`rgba(255, 255, 255, ${r})`:",
            "this.useSmartOutlines()?!wu()&&\"#000000\"!=this.color||\"#ffffff\"==this.color?e.strokeStyle=r>=1?\"#000\":`rgba(0,0,0,${r})`:e.strokeStyle=r>=1?\"#fff\":`rgba(255,255,255,${r})`:",
        ),
        (
            "renderSortedEntities(e){const t=Object.values(e.entities),r=e.self&&e.self.id,i=e=>!(e.entityType!==Dh.EntityType.POLLINATE_PROJECTILE||e.sourceEntityId!==r),a=Boolean(e.predictedArea&&e.predictedAreaEntity);for(let r=0;r<t.length;r++)i(t[r])&&t[r].predict(e);for(let r=0;r<t.length;r++)if(!i(t[r])){if(a&&!this.isSelfEntity(e,t[r]))continue;t[r].predict(e)}const n=this.sortEntitiesByZIndex(t);this.renderEntities(n.filter((t=>!t.skipRender&&!(a&&!this.isSelfEntity(e,t)))))}",
            "renderSortedEntities(e){let t=this._ccEntList;if(this._ccEntPkt!==e.packetNumber||!t){t=t||(this._ccEntList=[]),t.length=0;const m=e.entities;for(const k in m)t.push(m[k]);this._ccEntPkt=e.packetNumber}const r=e.self&&e.self.id,a=Boolean(e.predictedArea&&e.predictedAreaEntity),p=Dh.EntityType.POLLINATE_PROJECTILE;for(let o=0;o<t.length;o++){const u=t[o];u.entityType===p&&u.sourceEntityId===r&&u.predict(e)}for(let o=0;o<t.length;o++){const u=t[o];if(u.entityType===p&&u.sourceEntityId===r)continue;if(a&&!this.isSelfEntity(e,u))continue;u.predict(e)}const n=this.sortEntitiesByZIndex(t),v=this._ccVisList||(this._ccVisList=[]);v.length=0;for(let o=0;o<n.length;o++){const u=n[o];u.skipRender||a&&!this.isSelfEntity(e,u)||v.push(u)}this.renderEntities(v)}",
        ),
        (
            "hideUI(){this.chat.style.visibility=\"hidden\",this.leaderboard.style.visibility=\"hidden\"}prepareCanvas(e){this.chat.style.visibility=\"visible\",this.leaderboard.style.visibility=\"visible\",",
            "hideUI(){this._ccUiVis!==!1&&(this._ccUiVis=!1,this.chat.style.visibility=\"hidden\",this.leaderboard.style.visibility=\"hidden\")}prepareCanvas(e){this._ccUiVis!==!0&&(this._ccUiVis=!0,this.chat.style.visibility=\"visible\",this.leaderboard.style.visibility=\"visible\"),",
        ),
        (
            "renderHUD(e){const t=[e.directionalIndicatorHud,e.titleText,e.overlayText,e.minimap,e.map,e.xpBar,e.heroInfoCard,e.areaInfo,e.mobileControls,e.performanceStats];for(const r of t)r.render(this.context,this.camera,e);",
            "renderHUD(e){const c=this.context,m=this.camera;e.directionalIndicatorHud.render(c,m,e),e.titleText.render(c,m,e),e.overlayText.render(c,m,e),e.minimap.render(c,m,e),e.map.render(c,m,e),e.xpBar.render(c,m,e),e.heroInfoCard.render(c,m,e),e.areaInfo.render(c,m,e),e.mobileControls.render(c,m,e),e.performanceStats.render(c,m,e);",
        ),
        (
            "this.commandHistory.push({seq:e.sequence,x:i?r.x:null,y:i?r.y:null,active:i,keys:e.keys?e.keys.slice():[],heldKeys:a,time:performance.now()})",
            "this.commandHistory.push({seq:e.sequence,x:i?r.x:null,y:i?r.y:null,active:i,keys:e.keys?e.keys.slice():[],heldKeys:a,time:performance.now(),mid:!window.__CC_IN_PAYLOAD})",
        ),
        (
            "const t=this.commandHistory.find((t=>t.seq===e));if(t){",
            "const t=this.commandHistory.find((t=>t.seq===e));if(t&&!t.mid){",
        ),
        (
            "window.__CC_NET=()=>({ping:vg.getPing()||0,jitter:Zb.rttExcessMs||0})",
            "window.__CC_NET=()=>({ping:vg.getPing()||0,jitter:Zb.rttExcessMs||0,rtt:Zb.getSmoothedRttMs()||0,lead:kg().leadTicks||0,cmdLen:Zb.commandHistory.length,ack:Zb.ackedSequence||0,elap:Zb.getLeadElapsedMs()||0})",
        ),
        (
            "pg=vg.getPing()||0,jt=Zb.rttExcessMs||0,mg=Math.min(10,Math.max(2,2+jt*.75)),d=pg>0&&jt<=12?(p-(pg+mg)%p)%p:0",
            "pg=Zb.rttFloorMs||vg.getPing()||0,jt=Zb.rttExcessMs||0,mg=Math.min(10,Math.max(2,2+jt*.75)),d=p>=22&&pg>0&&jt<=10?(p-(pg+mg)%p)%p:0",
        ),
        (
            "nu.update(this.gameState,this.renderer.camera),a=window.performance.now(),clearTimeout(this._ccPhaseTimer),this._ccPhaseTimer=0,window.__CC_NET||(window.__CC_NET=()=>({ping:vg.getPing()||0,jitter:Zb.rttExcessMs||0})),window.__CC_CLEAR_PHASE=()=>{clearTimeout(this._ccPhaseTimer),this._ccPhaseTimer=0},(()=>{const g=this.gameState,r=this.renderer.camera,p=g.serverTickRate>0?1e3/g.serverTickRate:33.33,pg=vg.getPing()||0,d=pg>0?(p-(pg+4)%p)%p:0,urgent=g.keys.difference(g.previousKeys).length>0||g.chatMessages.length>0||null!==g.settingsInput||null!==g.modToolsAction||null!==g.modToolsRequest||g.blockedUsernames.length>0||g.unblockedUsernames.length>0||null===g.mouseDown;if(!urgent&&d>=3&&d<p-6){this._ccPhaseTimer=setTimeout(()=>{this._ccPhaseTimer=0;if(g.disconnected||g.initial)return;nu.updateMouseDirection(g,r),window.__CC_IN_PAYLOAD=!0,g.processInputs(),window.__CC_IN_PAYLOAD=!1},Math.round(d))}else{window.__CC_IN_PAYLOAD=!0,g.processInputs(),window.__CC_IN_PAYLOAD=!1}})(),Zb.markFrame()",
            "nu.update(this.gameState,this.renderer.camera),a=window.performance.now(),clearTimeout(this._ccPhaseTimer),this._ccPhaseTimer=0,window.__CC_NET||(window.__CC_NET=()=>({ping:vg.getPing()||0,jitter:Zb.rttExcessMs||0,rtt:Zb.getSmoothedRttMs()||0,lead:kg().leadTicks||0,cmdLen:Zb.commandHistory.length,ack:Zb.ackedSequence||0,elap:Zb.getLeadElapsedMs()||0})),window.__CC_CLEAR_PHASE=()=>{clearTimeout(this._ccPhaseTimer),this._ccPhaseTimer=0},(()=>{const g=this.gameState,r=this.renderer.camera,p=g.serverTickRate>0?1e3/g.serverTickRate:33.33,pg=Zb.rttFloorMs||vg.getPing()||0,jt=Zb.rttExcessMs||0,mg=Math.min(10,Math.max(2,2+jt*.75)),d=p>=22&&pg>0&&jt<=10?(p-(pg+mg)%p)%p:0,urgent=g.keys.difference(g.previousKeys).length>0||g.chatMessages.length>0||null!==g.settingsInput||null!==g.modToolsAction||null!==g.modToolsRequest||g.blockedUsernames.length>0||g.unblockedUsernames.length>0||null===g.mouseDown;if(!urgent&&d>=2&&d<p-mg-2){this._ccPhaseTimer=setTimeout(()=>{this._ccPhaseTimer=0;if(g.disconnected||g.initial)return;nu.updateMouseDirection(g,r),window.__CC_IN_PAYLOAD=!0,g.processInputs(),window.__CC_IN_PAYLOAD=!1},Math.round(d))}else{window.__CC_IN_PAYLOAD=!0,g.processInputs(),window.__CC_IN_PAYLOAD=!1}})(),Zb.markFrame()",
        ),
        (
            "nu.update(this.gameState,this.renderer.camera),a=window.performance.now(),clearTimeout(this._ccPhaseTimer),this._ccPhaseTimer=0,window.__CC_CLEAR_PHASE=()=>{clearTimeout(this._ccPhaseTimer),this._ccPhaseTimer=0},(()=>{const g=this.gameState,r=this.renderer.camera,p=g.serverTickRate>0?1e3/g.serverTickRate:33.33,pg=vg.getPing()||0,d=pg>0?(p-(pg+4)%p)%p:0,urgent=g.keys.difference(g.previousKeys).length>0||g.chatMessages.length>0||null!==g.settingsInput||null!==g.modToolsAction||null!==g.modToolsRequest||g.blockedUsernames.length>0||g.unblockedUsernames.length>0||null===g.mouseDown;if(!urgent&&d>=3&&d<p-6){this._ccPhaseTimer=setTimeout(()=>{this._ccPhaseTimer=0;if(g.disconnected||g.initial)return;nu.updateMouseDirection(g,r),window.__CC_IN_PAYLOAD=!0,g.processInputs(),window.__CC_IN_PAYLOAD=!1},Math.round(d))}else{window.__CC_IN_PAYLOAD=!0,g.processInputs(),window.__CC_IN_PAYLOAD=!1}})(),Zb.markFrame()",
            "nu.update(this.gameState,this.renderer.camera),a=window.performance.now(),clearTimeout(this._ccPhaseTimer),this._ccPhaseTimer=0,window.__CC_NET||(window.__CC_NET=()=>({ping:vg.getPing()||0,jitter:Zb.rttExcessMs||0,rtt:Zb.getSmoothedRttMs()||0,lead:kg().leadTicks||0,cmdLen:Zb.commandHistory.length,ack:Zb.ackedSequence||0,elap:Zb.getLeadElapsedMs()||0})),window.__CC_CLEAR_PHASE=()=>{clearTimeout(this._ccPhaseTimer),this._ccPhaseTimer=0},(()=>{const g=this.gameState,r=this.renderer.camera,p=g.serverTickRate>0?1e3/g.serverTickRate:33.33,pg=Zb.rttFloorMs||vg.getPing()||0,jt=Zb.rttExcessMs||0,mg=Math.min(10,Math.max(2,2+jt*.75)),d=p>=22&&pg>0&&jt<=10?(p-(pg+mg)%p)%p:0,urgent=g.keys.difference(g.previousKeys).length>0||g.chatMessages.length>0||null!==g.settingsInput||null!==g.modToolsAction||null!==g.modToolsRequest||g.blockedUsernames.length>0||g.unblockedUsernames.length>0||null===g.mouseDown;if(!urgent&&d>=2&&d<p-mg-2){this._ccPhaseTimer=setTimeout(()=>{this._ccPhaseTimer=0;if(g.disconnected||g.initial)return;nu.updateMouseDirection(g,r),window.__CC_IN_PAYLOAD=!0,g.processInputs(),window.__CC_IN_PAYLOAD=!1},Math.round(d))}else{window.__CC_IN_PAYLOAD=!0,g.processInputs(),window.__CC_IN_PAYLOAD=!1}})(),Zb.markFrame()",
        ),
        (
            "nu.update(this.gameState,this.renderer.camera),a=window.performance.now(),this.gameState.processInputs(),Zb.markFrame()",
            "nu.update(this.gameState,this.renderer.camera),a=window.performance.now(),clearTimeout(this._ccPhaseTimer),this._ccPhaseTimer=0,window.__CC_NET||(window.__CC_NET=()=>({ping:vg.getPing()||0,jitter:Zb.rttExcessMs||0,rtt:Zb.getSmoothedRttMs()||0,lead:kg().leadTicks||0,cmdLen:Zb.commandHistory.length,ack:Zb.ackedSequence||0,elap:Zb.getLeadElapsedMs()||0})),window.__CC_CLEAR_PHASE=()=>{clearTimeout(this._ccPhaseTimer),this._ccPhaseTimer=0},(()=>{const g=this.gameState,r=this.renderer.camera,p=g.serverTickRate>0?1e3/g.serverTickRate:33.33,pg=Zb.rttFloorMs||vg.getPing()||0,jt=Zb.rttExcessMs||0,mg=Math.min(10,Math.max(2,2+jt*.75)),d=p>=22&&pg>0&&jt<=10?(p-(pg+mg)%p)%p:0,urgent=g.keys.difference(g.previousKeys).length>0||g.chatMessages.length>0||null!==g.settingsInput||null!==g.modToolsAction||null!==g.modToolsRequest||g.blockedUsernames.length>0||g.unblockedUsernames.length>0||null===g.mouseDown;if(!urgent&&d>=2&&d<p-mg-2){this._ccPhaseTimer=setTimeout(()=>{this._ccPhaseTimer=0;if(g.disconnected||g.initial)return;nu.updateMouseDirection(g,r),window.__CC_IN_PAYLOAD=!0,g.processInputs(),window.__CC_IN_PAYLOAD=!1},Math.round(d))}else{window.__CC_IN_PAYLOAD=!0,g.processInputs(),window.__CC_IN_PAYLOAD=!1}})(),Zb.markFrame()",
        ),
        (
            "render(e,t){this.canvas.width===this.mainCanvas.width+2&&this.canvas.height===this.mainCanvas.height+2||(this.canvas.width=this.mainCanvas.width+2,this.canvas.height=this.mainCanvas.height+2),this.context.clearRect(0,0,this.canvas.width,this.canvas.height);for(const e of this.zones.list())this.drawZone(this.context,e,t);const r=t.x-Math.floor(t.x),i=t.y-Math.floor(t.y);e.drawImage(this.canvas,r,i)}",
            "render(e,t){const zl=this.zones.list();e.save(),e.translate(t.x-Math.floor(t.x),t.y-Math.floor(t.y));for(let k=0;k<zl.length;k++)this.drawZone(e,zl[k],t);e.restore()}",
        ),
        (
            "render(e,t){const w=this.mainCanvas.width+2,h=this.mainCanvas.height+2,fx=Math.floor(t.x),fy=Math.floor(t.y),sc=t.getScale?t.getScale():t.scale,dk=wu(),zl=this.zones.list(),zn=zl.length;let dirty=this.canvas.width!==w||this.canvas.height!==h;if(dirty)this.canvas.width=w,this.canvas.height=h;if(dirty||this._ccFx!==fx||this._ccFy!==fy||this._ccSc!==sc||this._ccTm!==this.tileMode||this._ccDk!==dk||this._ccZn!==zn||this._ccZ0!==zl[0]){this._ccFx=fx,this._ccFy=fy,this._ccSc=sc,this._ccTm=this.tileMode,this._ccDk=dk,this._ccZn=zn,this._ccZ0=zl[0],this.context.clearRect(0,0,w,h);for(let k=0;k<zn;k++)this.drawZone(this.context,zl[k],t)}e.drawImage(this.canvas,t.x-fx,t.y-fy)}",
            "render(e,t){const zl=this.zones.list();e.save(),e.translate(t.x-Math.floor(t.x),t.y-Math.floor(t.y));for(let k=0;k<zl.length;k++)this.drawZone(e,zl[k],t);e.restore()}",
        ),
        (
            "e.preventDefault(),this.canvas.focus(),this.canvas.blur();",
            "e.preventDefault();const _ae=document.activeElement;if(_ae&&(\"INPUT\"===_ae.tagName||\"TEXTAREA\"===_ae.tagName))_ae.blur();",
        ),
        (
            "enablePointerEvents(){const e=document.getElementById(\"leaderboard\"),t=document.getElementById(\"chat\");e.style.pointerEvents=\"auto\",t.style.pointerEvents=\"auto\",this.allowButtonPropagation=!0}disablePointerEvents(){const e=document.getElementById(\"leaderboard\"),t=document.getElementById(\"chat\");e.style.pointerEvents=\"none\",t.style.pointerEvents=\"none\",this.allowButtonPropagation=!1}",
            "enablePointerEvents(){if(this.allowButtonPropagation)return;const e=document.getElementById(\"leaderboard\"),t=document.getElementById(\"chat\");e.style.pointerEvents=\"auto\",t.style.pointerEvents=\"auto\",this.allowButtonPropagation=!0}disablePointerEvents(){if(!this.allowButtonPropagation)return;const e=document.getElementById(\"leaderboard\"),t=document.getElementById(\"chat\");e.style.pointerEvents=\"none\",t.style.pointerEvents=\"none\",this.allowButtonPropagation=!1}",
        ),
        (
            "onMouseMove(e){this._ccRectResize||(this._ccRectResize=!0,window.addEventListener(\"resize\",()=>{this._ccRect=null},{passive:!0}));const t=this._ccRect||(this._ccRect=this.canvas.getBoundingClientRect()),_rx=window.innerWidth/this.canvas.width,_ry=window.innerHeight/this.canvas.height,r=_rx<_ry?_rx:_ry;",
            "onMouseMove(e){e.stopPropagation();this._ccRectResize||(this._ccRectResize=!0,window.addEventListener(\"resize\",()=>{this._ccRect=null},{passive:!0}));let t=this._ccRect;if(!t||this._ccCw!==this.canvas.width||this._ccCh!==this.canvas.height){t=this._ccRect=this.canvas.getBoundingClientRect(),this._ccCw=this.canvas.width,this._ccCh=this.canvas.height;const _rx=window.innerWidth/this._ccCw,_ry=window.innerHeight/this._ccCh;this._ccScale=_rx<_ry?_rx:_ry}const r=this._ccScale;",
        ),
        (
            "onMouseMove(e){const t=this.canvas.getBoundingClientRect();let r={};r.x=window.innerWidth/this.canvas.width,r.y=window.innerHeight/this.canvas.height,r=r.x<r.y?r.x:r.y;",
            "onMouseMove(e){e.stopPropagation();this._ccRectResize||(this._ccRectResize=!0,window.addEventListener(\"resize\",()=>{this._ccRect=null},{passive:!0}));let t=this._ccRect;if(!t||this._ccCw!==this.canvas.width||this._ccCh!==this.canvas.height){t=this._ccRect=this.canvas.getBoundingClientRect(),this._ccCw=this.canvas.width,this._ccCh=this.canvas.height;const _rx=window.innerWidth/this._ccCw,_ry=window.innerHeight/this._ccCh;this._ccScale=_rx<_ry?_rx:_ry}const r=this._ccScale;",
        ),
        (
            "setInputBlocked(e){this.inputBlocked!==e&&(this.inputBlocked=e,e&&this.clearHeldInputs())}",
            "setInputBlocked(e){this.inputBlocked!==e&&(this.inputBlocked=e,e&&(window.__CC_SET_BYPASS?.(!1),this.clearHeldInputs()))}",
        ),
        (
            "(this._ccCur2!==a&&(this._ccCur2=a,this.canvas.style.cursor=!a?\"default\":\"pointer\")),(this._ccDmBound||(this._ccDmBound=!0,window.__CC_DIRECT_MOUSE=(_cx,_cy)=>{this._ccRectResize||(this._ccRectResize=!0,window.addEventListener(\"resize\",()=>{this._ccRect=null},{passive:!0}));let _t=this._ccRect;if(!_t||this._ccCw!==this.canvas.width||this._ccCh!==this.canvas.height){_t=this._ccRect=this.canvas.getBoundingClientRect(),this._ccCw=this.canvas.width,this._ccCh=this.canvas.height;const _rx=window.innerWidth/this._ccCw,_ry=window.innerHeight/this._ccCh;this._ccScale=_rx<_ry?_rx:_ry}const _r=this._ccScale;this.x=(_cx-_t.left)/_r,this.y=(_cy-_t.top)/_r;const _g=this.gameState;if(_g&&!this.inputBlocked&&!_g.initial&&!_g.disconnected&&!_g.usingGamepad&&_g.mouseDown&&performance.now()-(this._ccFlickMs||0)>=12&&window.__CC_CAMERA){const _sc=window.__CC_CAMERA.getScale?window.__CC_CAMERA.getScale():1;if(_sc>0){const _nx=Math.round((this.x-this.canvas.width*.5)/_sc),_ny=Math.round((this.y-this.canvas.height*.5)/_sc),_l=_g.mouseDown,_d1=Math.hypot(_l.x,_l.y),_d2=Math.hypot(_nx,_ny);if(_d1>4&&_d2>4&&(_l.x*_nx+_l.y*_ny)/(_d1*_d2)<.966||Math.abs(Math.min(1,_d1/150)-Math.min(1,_d2/150))>=.18){this._ccFlickMs=performance.now(),_g.mouseDown={x:_nx,y:_ny},window.__CC_CLEAR_PHASE?.(),_g.processInputs()}}}})),window.__CC_SET_BYPASS?.(!!(e&&!e.initial&&!e.disconnected&&!this.inputBlocked&&e.mouseDown&&!i)),",
            "(this._ccCur2!==a&&(this._ccCur2=a,this.canvas.style.cursor=!a?\"default\":\"pointer\")),(this._ccDmBound||(this._ccDmBound=!0,window.__CC_DIRECT_MOUSE=(_cx,_cy)=>{this._ccRectResize||(this._ccRectResize=!0,window.addEventListener(\"resize\",()=>{this._ccRect=null},{passive:!0}));let _t=this._ccRect;if(!_t||this._ccCw!==this.canvas.width||this._ccCh!==this.canvas.height){_t=this._ccRect=this.canvas.getBoundingClientRect(),this._ccCw=this.canvas.width,this._ccCh=this.canvas.height;const _rx=window.innerWidth/this._ccCw,_ry=window.innerHeight/this._ccCh;this._ccScale=_rx<_ry?_rx:_ry}const _r=this._ccScale;this.x=(_cx-_t.left)/_r,this.y=(_cy-_t.top)/_r})),window.__CC_SET_BYPASS?.(!!(e&&!e.initial&&!e.disconnected&&!this.inputBlocked&&e.mouseDown&&!i)),",
        ),
        (
            "(this._ccCur2!==a&&(this._ccCur2=a,this.canvas.style.cursor=!a?\"default\":\"pointer\")),(this._ccDmBound||(this._ccDmBound=!0,window.__CC_DIRECT_MOUSE=(_cx,_cy)=>{this._ccRectResize||(this._ccRectResize=!0,window.addEventListener(\"resize\",()=>{this._ccRect=null},{passive:!0}));let _t=this._ccRect;if(!_t||this._ccCw!==this.canvas.width||this._ccCh!==this.canvas.height){_t=this._ccRect=this.canvas.getBoundingClientRect(),this._ccCw=this.canvas.width,this._ccCh=this.canvas.height;const _rx=window.innerWidth/this._ccCw,_ry=window.innerHeight/this._ccCh;this._ccScale=_rx<_ry?_rx:_ry}const _r=this._ccScale;this.x=(_cx-_t.left)/_r,this.y=(_cy-_t.top)/_r;const _g=this.gameState;if(_g&&!this.inputBlocked&&!_g.initial&&!_g.disconnected&&!_g.usingGamepad&&_g.mouseDown&&_g.packetNumber!==this._ccFlickPkt&&window.__CC_CAMERA){const _sc=window.__CC_CAMERA.getScale?window.__CC_CAMERA.getScale():1;if(_sc>0){const _nx=Math.round((this.x-this.canvas.width*.5)/_sc),_ny=Math.round((this.y-this.canvas.height*.5)/_sc),_l=_g.mouseDown,_d1=Math.hypot(_l.x,_l.y),_d2=Math.hypot(_nx,_ny);if(_d1>4&&_d2>4&&(_l.x*_nx+_l.y*_ny)/(_d1*_d2)<.906||Math.abs(Math.min(1,_d1/150)-Math.min(1,_d2/150))>=.25){this._ccFlickPkt=_g.packetNumber,_g.mouseDown={x:_nx,y:_ny},window.__CC_CLEAR_PHASE?.(),_g.processInputs()}}}})),window.__CC_SET_BYPASS?.(!!(e&&!e.initial&&!e.disconnected&&!this.inputBlocked&&e.mouseDown&&!i)),",
            "(this._ccCur2!==a&&(this._ccCur2=a,this.canvas.style.cursor=!a?\"default\":\"pointer\")),(this._ccDmBound||(this._ccDmBound=!0,window.__CC_DIRECT_MOUSE=(_cx,_cy)=>{this._ccRectResize||(this._ccRectResize=!0,window.addEventListener(\"resize\",()=>{this._ccRect=null},{passive:!0}));let _t=this._ccRect;if(!_t||this._ccCw!==this.canvas.width||this._ccCh!==this.canvas.height){_t=this._ccRect=this.canvas.getBoundingClientRect(),this._ccCw=this.canvas.width,this._ccCh=this.canvas.height;const _rx=window.innerWidth/this._ccCw,_ry=window.innerHeight/this._ccCh;this._ccScale=_rx<_ry?_rx:_ry}const _r=this._ccScale;this.x=(_cx-_t.left)/_r,this.y=(_cy-_t.top)/_r})),window.__CC_SET_BYPASS?.(!!(e&&!e.initial&&!e.disconnected&&!this.inputBlocked&&e.mouseDown&&!i)),",
        ),
        (
            "(this._ccCur!==a&&(this._ccCur=a,this.canvas.style.cursor=!a?\"default\":\"pointer\")),",
            "(this._ccCur2!==a&&(this._ccCur2=a,this.canvas.style.cursor=!a?\"default\":\"pointer\")),(this._ccDmBound||(this._ccDmBound=!0,window.__CC_DIRECT_MOUSE=(_cx,_cy)=>{this._ccRectResize||(this._ccRectResize=!0,window.addEventListener(\"resize\",()=>{this._ccRect=null},{passive:!0}));let _t=this._ccRect;if(!_t||this._ccCw!==this.canvas.width||this._ccCh!==this.canvas.height){_t=this._ccRect=this.canvas.getBoundingClientRect(),this._ccCw=this.canvas.width,this._ccCh=this.canvas.height;const _rx=window.innerWidth/this._ccCw,_ry=window.innerHeight/this._ccCh;this._ccScale=_rx<_ry?_rx:_ry}const _r=this._ccScale;this.x=(_cx-_t.left)/_r,this.y=(_cy-_t.top)/_r})),window.__CC_SET_BYPASS?.(!!(e&&!e.initial&&!e.disconnected&&!this.inputBlocked&&e.mouseDown&&!i)),",
        ),
        (
            "this.canvas.style.cursor=a?\"pointer\":\"default\",",
            "(this._ccCur2!==a&&(this._ccCur2=a,this.canvas.style.cursor=!a?\"default\":\"pointer\")),(this._ccDmBound||(this._ccDmBound=!0,window.__CC_DIRECT_MOUSE=(_cx,_cy)=>{this._ccRectResize||(this._ccRectResize=!0,window.addEventListener(\"resize\",()=>{this._ccRect=null},{passive:!0}));let _t=this._ccRect;if(!_t||this._ccCw!==this.canvas.width||this._ccCh!==this.canvas.height){_t=this._ccRect=this.canvas.getBoundingClientRect(),this._ccCw=this.canvas.width,this._ccCh=this.canvas.height;const _rx=window.innerWidth/this._ccCw,_ry=window.innerHeight/this._ccCh;this._ccScale=_rx<_ry?_rx:_ry}const _r=this._ccScale;this.x=(_cx-_t.left)/_r,this.y=(_cy-_t.top)/_r})),window.__CC_SET_BYPASS?.(!!(e&&!e.initial&&!e.disconnected&&!this.inputBlocked&&e.mouseDown&&!i)),",
        ),
        (
            "if(!_last||!_last.active||_now-_last.time>=1.5&&Math.abs(_last.x-_x)+Math.abs(_last.y-_y)>=2){_lt.push({time:_now,active:!0,x:_x,y:_y}),_lt.length>24&&_lt.shift()}else{_last.x=_x,_last.y=_y}}}}else if(e.mouseDown){e.mouseDown=null;const _lt=e._ccLiveMouse||(e._ccLiveMouse=[]);_lt.push({time:performance.now(),active:!1,x:null,y:null}),_lt.length>24&&_lt.shift()}",
            "if(!_last||!_last.active||_now-_last.time>=5&&Math.abs(_last.x-_x)+Math.abs(_last.y-_y)>=2){_lt.push({time:_now,active:!0,x:_x,y:_y}),_lt.length>6&&_lt.shift()}else{_last.x=_x,_last.y=_y}}}}else if(e.mouseDown){e.mouseDown=null;const _lt=e._ccLiveMouse||(e._ccLiveMouse=[]);_lt.push({time:performance.now(),active:!1,x:null,y:null}),_lt.length>6&&_lt.shift()}",
        ),
        (
            "updateMouseDirection(e,t){if(this.inputBlocked||!e||!t||e.usingGamepad||this.touch.wasDown)return;if(!this.canvas&&(this.canvas=document.getElementById(\"canvas\"),!this.canvas))return;const r=pb.get();if(!r.enableMouseMovement)return;const _on=r.toggleMouseMovement?this.mouseMovementToggled:this.isKeyTypeHeld(Fh.ENABLE_MOUSE_KEY);if(_on&&!this.isPointerOverButton()){const s=t.getScale?t.getScale():1;if(s>0){const _x=Math.round((this.x-this.canvas.width*.5)/s),_y=Math.round((this.y-this.canvas.height*.5)/s);if(!e.mouseDown||e.mouseDown.x!==_x||e.mouseDown.y!==_y)e.mouseDown={x:_x,y:_y}}}else e.mouseDown=null}",
            "updateMouseDirection(e,t){if(this.inputBlocked||!e||!t||e.usingGamepad||this.touch.wasDown)return;if(!this.canvas&&(this.canvas=document.getElementById(\"canvas\"),!this.canvas))return;const r=pb.get();if(!r.enableMouseMovement)return;const _on=r.toggleMouseMovement?this.mouseMovementToggled:this.isKeyTypeHeld(Fh.ENABLE_MOUSE_KEY);if(_on&&!this.isPointerOverButton()){const s=t.getScale?t.getScale():1;if(s>0){const _x=Math.round((this.x-this.canvas.width*.5)/s),_y=Math.round((this.y-this.canvas.height*.5)/s);if(!e.mouseDown||e.mouseDown.x!==_x||e.mouseDown.y!==_y){e.mouseDown={x:_x,y:_y};const _lt=e._ccLiveMouse||(e._ccLiveMouse=[]),_now=performance.now(),_last=_lt.length?_lt[_lt.length-1]:null;if(!_last||!_last.active||_now-_last.time>=5&&Math.abs(_last.x-_x)+Math.abs(_last.y-_y)>=2){_lt.push({time:_now,active:!0,x:_x,y:_y}),_lt.length>6&&_lt.shift()}else{_last.x=_x,_last.y=_y}}}}else if(e.mouseDown){e.mouseDown=null;const _lt=e._ccLiveMouse||(e._ccLiveMouse=[]);_lt.push({time:performance.now(),active:!1,x:null,y:null}),_lt.length>6&&_lt.shift()}else e.mouseDown=null}",
        ),
        (
            "updateMouseDirection(e,t){if(this.inputBlocked||!e||!t||e.usingGamepad||this.touch.wasDown)return;if(!this.canvas&&(this.canvas=document.getElementById(\"canvas\"),!this.canvas))return;const r=pb.get();if(!r.enableMouseMovement)return;if((r.toggleMouseMovement?this.mouseMovementToggled:this.isKeyTypeHeld(Fh.ENABLE_MOUSE_KEY))&&!this.isPointerOverButton()){const r=t.getScale?t.getScale():1;r>0&&(e.mouseDown={x:Math.round((this.x-this.canvas.width/2)/r),y:Math.round((this.y-this.canvas.height/2)/r)})}else e.mouseDown=null}",
            "updateMouseDirection(e,t){if(this.inputBlocked||!e||!t||e.usingGamepad||this.touch.wasDown)return;if(!this.canvas&&(this.canvas=document.getElementById(\"canvas\"),!this.canvas))return;const r=pb.get();if(!r.enableMouseMovement)return;const _on=r.toggleMouseMovement?this.mouseMovementToggled:this.isKeyTypeHeld(Fh.ENABLE_MOUSE_KEY);if(_on&&!this.isPointerOverButton()){const s=t.getScale?t.getScale():1;if(s>0){const _x=Math.round((this.x-this.canvas.width*.5)/s),_y=Math.round((this.y-this.canvas.height*.5)/s);if(!e.mouseDown||e.mouseDown.x!==_x||e.mouseDown.y!==_y){e.mouseDown={x:_x,y:_y};const _lt=e._ccLiveMouse||(e._ccLiveMouse=[]),_now=performance.now(),_last=_lt.length?_lt[_lt.length-1]:null;if(!_last||!_last.active||_now-_last.time>=5&&Math.abs(_last.x-_x)+Math.abs(_last.y-_y)>=2){_lt.push({time:_now,active:!0,x:_x,y:_y}),_lt.length>6&&_lt.shift()}else{_last.x=_x,_last.y=_y}}}}else if(e.mouseDown){e.mouseDown=null;const _lt=e._ccLiveMouse||(e._ccLiveMouse=[]);_lt.push({time:performance.now(),active:!1,x:null,y:null}),_lt.length>6&&_lt.shift()}else e.mouseDown=null}",
        ),
        (
            "this.canvas.addEventListener(\"onpointerrawupdate\"in window?\"pointerrawupdate\":\"mousemove\",a,{passive:!0}),",
            "this.canvas.addEventListener(\"mousemove\",a,{passive:!0}),",
        ),
        (
            "this.canvas.addEventListener(\"mousemove\",a),",
            "this.canvas.addEventListener(\"mousemove\",a,{passive:!0}),",
        ),
        (
            "this.canvas.removeEventListener(\"onpointerrawupdate\"in window?\"pointerrawupdate\":\"mousemove\",a),",
            "this.canvas.removeEventListener(\"mousemove\",a),",
        ),
        (
            "renderEntitiesEffects(e){const t=this.context.fillStyle,r=this.context,i=r.canvas.width,a=r.canvas.height;if(pb.get().effectBlending){const t={};for(const r of e)for(const e of r.getEffectConfigs())e.internal||null===e.fillColor||(t[e.fillColor]||(t[e.fillColor]=[]),t[e.fillColor].push({entity:r,effectConfig:e}));for(const e in t){r.fillStyle=e,r.beginPath();for(const{entity:i,effectConfig:a}of t[e])i.addEffectPath(r,this.camera,a);r.closePath(),r.fill()}}else for(const t of e){const e=t.getEffectConfigs();if(e&&0!==e.length)for(const n of e){if(n.internal||null===n.fillColor)continue;const e=this.camera.toScale(n.internal?t.radius:n.radius),o=this.camera.getX(t.x),l=this.camera.getY(t.y);o+e<0||o-e>i||l+e<0||l-e>a||(r.beginPath(),t.addEffectPath(r,this.camera,n),r.fillStyle=n.fillColor,r.fill(),r.closePath())}}this.context.fillStyle=t}",
            "renderEntitiesEffects(e){const t=this.context.fillStyle,r=this.context,i=r.canvas.width,a=r.canvas.height,c=this.camera;if(pb.get().effectBlending){const m=this._ccEffMap||(this._ccEffMap=new Map),k=this._ccEffKeys||(this._ccEffKeys=[]);for(let u=0;u<k.length;u++)m.get(k[u]).length=0;k.length=0;for(let u=0;u<e.length;u++){const o=e[u],l=o.getEffectConfigs();if(!l||0===l.length)continue;for(let s=0;s<l.length;s++){const f=l[s];if(f.internal||null===f.fillColor)continue;let d=m.get(f.fillColor);void 0===d&&(d=[],m.set(f.fillColor,d)),0===d.length&&k.push(f.fillColor),d.push(o,f)}}for(let u=0;u<k.length;u++){const o=k[u],l=m.get(o);r.fillStyle=o,r.beginPath();for(let s=0;s<l.length;s+=2)l[s].addEffectPath(r,c,l[s+1]);r.closePath(),r.fill()}}else for(let u=0;u<e.length;u++){const o=e[u],l=o.getEffectConfigs();if(l&&0!==l.length){const s=o.getRenderPos(),f=c.getX(s.x),d=c.getY(s.y);for(let h=0;h<l.length;h++){const n=l[h];if(n.internal||null===n.fillColor)continue;const p=c.toScale(n.radius);f+p<0||f-p>i||d+p<0||d-p>a||(r.beginPath(),o.addEffectPath(r,c,n),r.fillStyle=n.fillColor,r.fill(),r.closePath())}}}this.context.fillStyle=t}",
        ),
        (
            "apply(e,t,r,i,a,n,o=!1){if(!Number.isFinite(e)||!Number.isFinite(t))return{x:e,y:t};if(void 0===this.dispX||void 0===this.dispY)return this.dispX=e,this.dispY=t,this.lastVx=r,this.lastVy=i,{x:e,y:t};const l=a/Eb(),s=this.dispX+r*l,f=this.dispY+i*l,d=e-s,h=t-f,c=Math.hypot(d,h),b=d*this.lastVx+h*this.lastVy;this.lastVx=r,this.lastVy=i;const u=Math.hypot(r,i),g=Math.max(u,n),p=g*this.snapFactor;let m=this.hardSnapFactor;this.jitterWiden&&Bb()>8&&(m*=2);const y=g*m;if(c>y)return this.dispX=e,this.dispY=t,{x:e,y:t};if(o&&b<0){const e=u*l+g,t=c>1e-9?Math.min(1,e/c):1;return this.dispX=s+d*t,this.dispY=f+h*t,{x:this.dispX,y:this.dispY}}if(c<=p)return this.dispX=e,this.dispY=t,{x:e,y:t};const x=1-Math.exp(-a/this.tauMs),_=y-p,v=_>0?(c-p)/_:0,k=x+Math.max(0,Math.min(1,v))*(1-x);return this.dispX=s+d*k,this.dispY=f+h*k,{x:this.dispX,y:this.dispY}}",
            "apply(e,t,r,i,a,n,o=!1){const w=this._ccOut||(this._ccOut={x:0,y:0});if(!Number.isFinite(e)||!Number.isFinite(t))return w.x=e,w.y=t,w;if(void 0===this.dispX||void 0===this.dispY)return this.dispX=e,this.dispY=t,this.lastVx=r,this.lastVy=i,w.x=e,w.y=t,w;const l=a/Eb(),s=this.dispX+r*l,f=this.dispY+i*l,d=e-s,h=t-f,c=Math.hypot(d,h),b=d*this.lastVx+h*this.lastVy;this.lastVx=r,this.lastVy=i;const u=Math.hypot(r,i),g=Math.max(u,n),p=g*this.snapFactor;let m=this.hardSnapFactor;this.jitterWiden&&Bb()>8&&(m*=2);const y=g*m;if(c>y)return this.dispX=e,this.dispY=t,w.x=e,w.y=t,w;if(o&&b<0){const e=u*l+g,t=c>1e-9?Math.min(1,e/c):1;return this.dispX=s+d*t,this.dispY=f+h*t,w.x=this.dispX,w.y=this.dispY,w}if(c<=p)return this.dispX=e,this.dispY=t,w.x=e,w.y=t,w;const x=1-Math.exp(-a/this.tauMs),_=y-p,v=_>0?(c-p)/_:0,k=x+Math.max(0,Math.min(1,v))*(1-x);return this.dispX=s+d*k,this.dispY=f+h*k,w.x=this.dispX,w.y=this.dispY,w}",
        ),
        (
            "updateChat(e,t){const r=Object.values(e||{}),i=[...new Set(r.map((e=>e.name)).filter(Boolean))].sort(((e,t)=>e.localeCompare(t))),a=this.state.chatProps.playerNames||[],n=a.length===i.length&&a.every(((e,t)=>e===i[t]));if(null===t)return void this.setState({chatProps:{...this.initialChatProps(),playerNames:i}});if(void 0===t)return void(n||this.setState({chatProps:{...this.state.chatProps,playerNames:i}}));",
            "updateChat(e,t){if(void 0===t){let c=0,h=0;if(e)for(const k in e){c++;const s=e[k]?.name;if(s)for(let j=0;j<s.length;j++)h=(h*31+s.charCodeAt(j))|0}if(c===this._ccChatCnt&&h===this._ccChatHash)return;this._ccChatCnt=c,this._ccChatHash=h}const r=Object.values(e||{}),i=[...new Set(r.map((e=>e.name)).filter(Boolean))].sort(((e,t)=>e.localeCompare(t))),a=this.state.chatProps.playerNames||[],n=a.length===i.length&&a.every(((e,t)=>e===i[t]));if(null===t)return void this.setState({chatProps:{...this.initialChatProps(),playerNames:i}});if(void 0===t)return void(n||this.setState({chatProps:{...this.state.chatProps,playerNames:i}}));",
        ),
        (
            "updateLeaderboard(e,t){if(null===e)return void this.setState({leaderboardProps:this.initialLeaderboardProps()});if(void 0===e)return;const r=Object.values(e);this.setState({leaderboardProps:{players:r,self:t,gameState:this.gameState}})}",
            "updateLeaderboard(e,t){if(null===e)return this._ccLbLast=0,void this.setState({leaderboardProps:this.initialLeaderboardProps()});if(void 0===e)return;const n=performance.now();if(n-(this._ccLbLast||0)<350)return;this._ccLbLast=n;const r=Object.values(e);this.setState({leaderboardProps:{players:r,self:t,gameState:this.gameState}})}",
        ),
        (
            "void 0!==i&&(t.id===this.selfId&&void 0===this.self.entity&&(this.self.id=t.id,this.self.entity=new Tx,this.self.entity.unionState(i),this.latestServerSelfEntity.unionState(i),this.entities[t.id]=this.self.entity),t.id===this.self.id?(this.latestServerSelfEntity.applyState(t),t.name&&(this.name=t.name)):void 0!==t.x&&void 0!==t.y&&3===Object.keys(t).length?i.applyPackedPosition(t.x,t.y):i.applyState(t))}",
            "if(void 0!==i){t.id===this.selfId&&void 0===this.self.entity&&(this.self.id=t.id,this.self.entity=new Tx,this.self.entity.unionState(i),this.latestServerSelfEntity.unionState(i),this.entities[t.id]=this.self.entity);if(t.id===this.self.id){this.latestServerSelfEntity.applyState(t),t.name&&(this.name=t.name)}else if(void 0!==t.x&&void 0!==t.y){let c=0;for(const k in t)if(++c>3)break;3===c?i.applyPackedPosition(t.x,t.y):i.applyState(t)}else i.applyState(t)}}",
        ),
        (
            "class HM extends my{constructor(){super(),this.frameIntervals=[],this.lastFrameTime=null,this.pingSamples=[]}render(e,t,r){if(!r.drawUI)return;if(!pb.get().displayPerformanceStats)return;const i=performance.now();if(null!==this.lastFrameTime){const e=i-this.lastFrameTime;e<1e3?(this.frameIntervals.push(e),this.frameIntervals.length>60&&this.frameIntervals.shift()):this.frameIntervals.length=0}this.lastFrameTime=i;const a=vg.getPing();for(\"number\"!=typeof a||isNaN(a)||this.pingSamples.push({time:i,value:a});this.pingSamples.length>0&&this.pingSamples[0].time<i-1e3;)this.pingSamples.shift();let n=0;if(this.frameIntervals.length>0){const e=this.frameIntervals.reduce(((e,t)=>e+t),0)/this.frameIntervals.length;n=Math.round(1e3/e)}let o=null;if(this.pingSamples.length>0){const e=this.pingSamples.reduce(((e,t)=>e+t.value),0);o=Math.round(e/this.pingSamples.length)}const l=null!==o&&0!==o?`${o} ms`:\"--\";let s=\"--\";null!==r.serverTickRate&&void 0!==r.serverTickRate&&(s=`${Number(r.serverTickRate).toFixed(2)} TPS`);const f=`${n} FPS  ${l}  ${s}`,d=t.viewportSize;e.save(),e.font=`bold ${cu.font(t.toGuiScale(24))}`,e.textAlign=\"right\",e.textBaseline=\"bottom\",e.lineWidth=t.toGuiScale(4),e.strokeStyle=\"black\",e.fillStyle=\"#ffffff\";const h=d.width-t.toGuiScale(10),c=d.height-t.toGuiScale(35);e.strokeText(f,h,c),e.fillText(f,h,c),e.restore()}}",
            "class HM extends my{constructor(){super(),this.frameIntervals=[],this.lastFrameTime=null,this.pingSamples=[],this._ccDt=new Float64Array(60),this._ccDi=0,this._ccDn=0,this._ccSum=0,this._ccLastTxt=0,this._ccTxt=\"\",this._ccFontGs=-1,this._ccFont=\"\"}render(e,t,r){if(!r.drawUI||!pb.get().displayPerformanceStats)return;const i=performance.now();if(null!==this.lastFrameTime){const o=i-this.lastFrameTime;if(o>0&&o<1e3){this._ccDn<60?(this._ccDt[this._ccDi]=o,this._ccSum+=o,this._ccDn++):(this._ccSum+=o-this._ccDt[this._ccDi],this._ccDt[this._ccDi]=o),this._ccDi=(this._ccDi+1)%60}else this._ccDn=0,this._ccDi=0,this._ccSum=0}this.lastFrameTime=i;if(i-this._ccLastTxt>=120||!this._ccTxt){this._ccLastTxt=i;const n=this._ccDn>0&&this._ccSum>0?Math.round(1e3*this._ccDn/this._ccSum):0,a=vg.getPing(),l=\"number\"==typeof a&&!isNaN(a)&&a>0?`${Math.round(a)} ms`:\"--\",s=null!=r.serverTickRate?`${Number(r.serverTickRate).toFixed(2)} TPS`:\"--\";this._ccTxt=`${n} FPS  ${l}  ${s}`}const gs=t.getGuiScale();gs!==this._ccFontGs&&(this._ccFontGs=gs,this._ccFont=`bold ${cu.font(t.toGuiScale(24))}`);const d=t.viewportSize,h=d.width-t.toGuiScale(10),c=d.height-t.toGuiScale(35);e.save(),e.font=this._ccFont,e.textAlign=\"right\",e.textBaseline=\"bottom\",e.lineWidth=t.toGuiScale(4),e.strokeStyle=\"black\",e.fillStyle=\"#ffffff\",e.strokeText(this._ccTxt,h,c),e.fillText(this._ccTxt,h,c),e.restore()}}",
        ),
        (
            "this.top=this.bottom+e.canvas.clientHeight-this.minimapHeight,",
            "this.top=this.bottom+t.viewportSize.height-this.minimapHeight,",
        ),
        (
            "renderAreaCentered(e,t){const r={};",
            "renderAreaCentered(e,t){const r=this._ccRo||(this._ccRo={centerX:0,centerY:0,width:0,height:0,left:0,top:0});",
        ),
        (
            "const i=this.self.entity.getRenderPos(),a={};",
            "const i=this.self.entity.getRenderPos(),a=this._ccRo||(this._ccRo={centerX:0,centerY:0,width:0,height:0,left:0,top:0});",
        ),
        (
            "renderBackground(e,t){if(null===this.areaCanvas)return;const r={x:t.left+t.width/2,y:t.top+t.height/2};",
            "renderBackground(e,t){if(null===this.areaCanvas)return;const r=this._ccBp||(this._ccBp={x:0,y:0});r.x=t.left+t.width/2,r.y=t.top+t.height/2;",
        ),
        (
            "e.strokeStyle=\"black\";const i=this.hexToRgb(this.backgroundColor);let a;e.fillStyle=`rgba(${i.r}, ${i.g}, ${i.b}, 0.4)`,",
            "e.strokeStyle=\"black\";if(this._ccBgKey!==this.backgroundColor){this._ccBgKey=this.backgroundColor;const i=this.hexToRgb(this.backgroundColor);this._ccBgRgba=`rgba(${i.r},${i.g},${i.b},.4)`}let a;e.fillStyle=this._ccBgRgba,",
        ),
        (
            "let a=[];const n=this.getTutorialText();if(n.length>0)a=a.concat(n);else{const e=this.getAreaText(r);e.length>0?a=a.concat(e):pb.get().displayGameplayHints&&(a=a.concat(this.getActionText(r)))}for(const e of this.animations.keys())a.some((t=>this.getAnimationKey(t)===e))||this.animations.delete(e);for(const r of a)this.renderText(e,t,r,i)",
            "let a=this.getTutorialText();if(0===a.length){a=this.getAreaText(r),0===a.length&&pb.get().displayGameplayHints&&(a=this.getActionText(r))}if(0===a.length){this.animations.size>0&&this.animations.clear();return}if(this.animations.size>0)for(const k of this.animations.keys())a.some((t=>this.getAnimationKey(t)===k))||this.animations.delete(k);for(let k=0;k<a.length;k++)this.renderText(e,t,a[k],i)",
        ),
        (
            "renderDynamicLighting(e){this.dynamicLighting.lighting=this.getActiveArea(e).lighting,this.dynamicLighting.circleLightSources=[],this.dynamicLighting.coneLightSources=[],this.dynamicLighting.rectangleLightSources=[];const t=Boolean(e.predictedArea&&e.predictedAreaEntity);for(const r of Object.values(e.entities)){if(t&&!this.isSelfEntity(e,r))continue;const{x:i,y:a}=r.getRenderPos();null!==r.lightRadius&&this.dynamicLighting.addCircleLightSource(r.lightRadius,i,a),null!==r.lightRectangle&&this.dynamicLighting.addRectangleLightSource(r.lightRectangle),r.burning&&this.dynamicLighting.addCircleLightSource(4*r.radius,i,a);for(const e of r.getEffectConfigs())e.hasLight&&(e.cone&&this.dynamicLighting.addConeLightSource(i,a,r.radius,e.inputAngle,e.cone.innerAngle*Math.PI/180,e.cone.distance),e.circle&&this.dynamicLighting.addCircleLightSource(e.circle.radius,i,a))}this.dynamicLighting.render(this.contextLighting,this.camera),this.context.globalCompositeOperation=\"destination-in\",this.context.drawImage(this.canvasLighting,0,0),this.context.globalCompositeOperation=\"source-over\"}",
            "renderDynamicLighting(e){const dl=this.dynamicLighting;dl.lighting=this.getActiveArea(e).lighting,dl.circleLightSources.length=0,dl.coneLightSources.length=0,dl.rectangleLightSources.length=0;const t=Boolean(e.predictedArea&&e.predictedAreaEntity),em=e.entities;for(const k in em){const r=em[k];if(t&&!this.isSelfEntity(e,r))continue;const p=r.getRenderPos(),i=p.x,a=p.y;null!==r.lightRadius&&dl.addCircleLightSource(r.lightRadius,i,a),null!==r.lightRectangle&&dl.addRectangleLightSource(r.lightRectangle),r.burning&&dl.addCircleLightSource(4*r.radius,i,a);const ec=r.getEffectConfigs();for(let j=0;j<ec.length;j++){const c=ec[j];c.hasLight&&(c.cone&&dl.addConeLightSource(i,a,r.radius,c.inputAngle,c.cone.innerAngle*Math.PI/180,c.cone.distance),c.circle&&dl.addCircleLightSource(c.circle.radius,i,a))}}dl.render(this.contextLighting,this.camera),this.context.globalCompositeOperation=\"destination-in\",this.context.drawImage(this.canvasLighting,0,0),this.context.globalCompositeOperation=\"source-over\"}",
        ),
        (
            "renderGlLighting(e){this.glLighting.resetSources();const t=Boolean(e.predictedArea&&e.predictedAreaEntity);for(const r of Object.values(e.entities)){if(t&&!this.isSelfEntity(e,r))continue;const{x:i,y:a}=r.getRenderPos();null!=r.lightRadius&&this.glLighting.addCircleLight(r.lightRadius,i,a,1,r.lightColor),null!=r.lightRectangle&&this.glLighting.addRectangleLight(r.lightRectangle),r.burning&&this.glLighting.addCircleLight(4*r.radius,i,a,3);for(const e of r.getEffectConfigs())e.hasLight&&(e.cone&&this.glLighting.addConeLight(i,a,r.radius,e.inputAngle,e.cone.innerAngle*Math.PI/180,e.cone.distance,3),e.circle&&this.glLighting.addCircleLight(e.circle.radius,i,a,e.circle.intensity,e.circle.lightColor))}const r=Math.max(0,Math.min(1,this.getActiveArea(e).lighting));this.glLighting.renderAndComposite(this.camera,r)}",
            "renderGlLighting(e){const gl=this.glLighting;gl.resetSources();const t=Boolean(e.predictedArea&&e.predictedAreaEntity),em=e.entities;for(const k in em){const r=em[k];if(t&&!this.isSelfEntity(e,r))continue;const p=r.getRenderPos(),i=p.x,a=p.y;null!=r.lightRadius&&gl.addCircleLight(r.lightRadius,i,a,1,r.lightColor),null!=r.lightRectangle&&gl.addRectangleLight(r.lightRectangle),r.burning&&gl.addCircleLight(4*r.radius,i,a,3);const ec=r.getEffectConfigs();for(let j=0;j<ec.length;j++){const c=ec[j];c.hasLight&&(c.cone&&gl.addConeLight(i,a,r.radius,c.inputAngle,c.cone.innerAngle*Math.PI/180,c.cone.distance,3),c.circle&&gl.addCircleLight(c.circle.radius,i,a,c.circle.intensity,c.circle.lightColor))}}const r=Math.max(0,Math.min(1,this.getActiveArea(e).lighting));gl.renderAndComposite(this.camera,r)}",
        ),
        (
            "const x=Math.round(10*this.speed)/10,_=Math.round(1e3*this.energyRegen)/1e3,v=x<r(jh).upgrades.speed.max,k=this.maxEnergy.toFixed(3)<r(jh).upgrades.max_energy.max,w=_<r(jh).upgrades.energy_regen.max,",
            "const _u=this._ccUpg||(this._ccUpg=r(jh).upgrades),x=Math.round(10*this.speed)/10,_=Math.round(1e3*this.energyRegen)/1e3,v=x<_u.speed.max,k=Math.round(1e3*this.maxEnergy)/1e3<_u.max_energy.max,w=_<_u.energy_regen.max,",
        ),
        (
            "const W=Math.round(10*z)/10,U=Math.round(1e3*B)/1e3,G=gb.get(),Y=i.usingGamepad,H=bb(cb(G,Ic.Focus,{preferGamepad:Y}),\" or \"),X=this.getPrimaryBindingLabel(G,Ic.UpgradeSpeed,Y),V=this.getPrimaryBindingLabel(G,Ic.UpgradeMaxEnergy,Y),q=this.getPrimaryBindingLabel(G,Ic.UpgradeEnergyRegen,Y),$=cb(G,Ic.AbilityOne,{preferGamepad:Y}).slice(0,2),K=cb(G,Ic.AbilityTwo,{preferGamepad:Y}).slice(0,2),J=cb(G,Ic.AbilityThree,{preferGamepad:Y}).slice(0,2),Q=this.getPrimaryBindingLabel(G,Ic.UpgradeAbilityOne,Y),Z=this.getPrimaryBindingLabel(G,Ic.UpgradeAbilityTwo,Y),ee=this.getPrimaryBindingLabel(G,Ic.UpgradeAbilityThree,Y);",
            "const W=Math.round(10*z)/10,U=Math.round(1e3*B)/1e3,G=gb.get(),Y=i.usingGamepad;let _kb=this._ccKb;if(!_kb||_kb.G!==G||_kb.Y!==Y){const _a1=cb(G,Ic.AbilityOne,{preferGamepad:Y}).slice(0,2),_a2=cb(G,Ic.AbilityTwo,{preferGamepad:Y}).slice(0,2),_a3=cb(G,Ic.AbilityThree,{preferGamepad:Y}).slice(0,2);_kb=this._ccKb={G,Y,H:bb(cb(G,Ic.Focus,{preferGamepad:Y}),\" or \"),X:this.getPrimaryBindingLabel(G,Ic.UpgradeSpeed,Y),V:this.getPrimaryBindingLabel(G,Ic.UpgradeMaxEnergy,Y),q:this.getPrimaryBindingLabel(G,Ic.UpgradeEnergyRegen,Y),$:_a1.length?_a1:[\"Unbound\"],K:_a2.length?_a2:[\"Unbound\"],J:_a3.length?_a3:[\"Unbound\"],Q:this.getPrimaryBindingLabel(G,Ic.UpgradeAbilityOne,Y),Z:this.getPrimaryBindingLabel(G,Ic.UpgradeAbilityTwo,Y),ee:this.getPrimaryBindingLabel(G,Ic.UpgradeAbilityThree,Y)}}const{H,X,V,q,$,K,J,Q,Z,ee}=_kb;",
        ),
        (
            "energyInfo(){return`${Math.floor(this.energy)} / ${this.maxEnergy}`}",
            "energyInfo(){const a=Math.floor(this.energy),b=this.maxEnergy;return a===this._ccE1&&b===this._ccE2?this._ccES:(this._ccE1=a,this._ccE2=b,this._ccES=`${a} / ${b}`)}",
        ),
        (
            "else if(0===this.upgradePoints){const r=`[${n.join(\"] or [\")}]`,o=d+t.toGuiScale(4);this.fitText(e,r,o,t.toGuiScale(10)),e.fillText(r,i+d/2,a+d+t.toGuiScale(12))}",
            "else if(0===this.upgradePoints){const r=n._ccJ||(n._ccJ=`[${n.join(\"] or [\")}]`),o=d+t.toGuiScale(4);this.fitText(e,r,o,t.toGuiScale(10)),e.fillText(r,i+d/2,a+d+t.toGuiScale(12))}",
        ),
        (
            "initStep(e,t){e.dx=t.pred.baseDirX,e.dy=t.pred.baseDirY,e.baseSpeed=t.pred.baseSpeed,e.triggerDistSq=this.playerDetectionRadius*this.playerDetectionRadius+e.radius,e.slow=Jg(this),e.prevActive=!0===this.activated}stepTick(e,t,r){const i=r.playerPathFn?r.playerPathFn(e):null;let a=!1;if(i){const e=t.x-i.x,r=t.y-i.y;a=e*e+r*r<t.triggerDistSq}const n=t.prevActive;t.prevActive=a;const o=t.baseSpeed*(n?5:1)*t.slow;t.vx=t.dx*o,t.vy=t.dy*o,t.x+=t.vx,t.y+=t.vy}",
            "initStep(e,t){e.dx=t.pred.baseDirX,e.dy=t.pred.baseDirY,e.baseSpeed=t.pred.baseSpeed,e.triggerDistSq=this.playerDetectionRadius*this.playerDetectionRadius,e.slow=Jg(this),e.prevActive=!0===this.activated}stepTick(e,t,r){const o=t.baseSpeed*(t.prevActive?5:1)*t.slow;t.vx=t.dx*o,t.vy=t.dy*o,t.x+=t.vx,t.y+=t.vy;const i=r.playerPathFn?r.playerPathFn(e):null;let a=!1;if(i){const dx=t.x-i.x,dy=t.y-i.y;a=dx*dx+dy*dy<t.triggerDistSq}t.prevActive=a}",
        ),
        (
            "initStep(e,t){const r=Vg(this);e.dx=r.lungeDirX||0,e.dy=r.lungeDirY||0,e.lt=Number.isFinite(this.lungeTimer)?this.lungeTimer:0,e.td=Number.isFinite(this.timeDuringLunge)?this.timeDuringLunge:0,e.cd=Number.isFinite(this.lungeCooldownTimer)?this.lungeCooldownTimer:0,e.lungeSpeed=Number.isFinite(this.lungeSpeed)?this.lungeSpeed:0,e.slow=Jg(this),e.stomped=Number.isFinite(this.stompedStunTime)&&this.stompedStunTime>0,r.colorChange=Number.isFinite(this.colorChange)?this.colorChange:0}stepTick(e,t,r){const i=Vg(this);let a=0;if(!t.stomped&&(t.td>0&&(t.td>=2e3?(t.td=0,t.cd=1):(t.td+=r.tickTime,a=t.lungeSpeed*(1-t.td/2e3))),0===t.td))if(t.cd>0)t.cd>500?t.cd=0:(t.cd+=r.tickTime,i.colorChange=55-Math.floor(55*t.cd/500));else{const n=t.lt/1500,o=r.playerPathFn?r.playerPathFn(e):null,l=o?t.x-o.x:0,s=o?t.y-o.y:0;if(o&&l*l+s*s<=62500){if(t.lt+=r.tickTime,i.colorChange=Math.floor(55*n),t.lt>=1500){t.lt=0,t.td=1;const e=Math.atan2(o.y-t.y,o.x-t.x);t.dx=Math.cos(e),t.dy=Math.sin(e),a=t.lungeSpeed}}else t.lt>0&&(t.lt-=r.tickTime,i.colorChange=Math.floor(55*n)),t.lt<0&&(t.lt=0)}const n=a*t.slow*r.tickTime/1e3;t.vx=t.dx*n,t.vy=t.dy*n,t.x+=t.vx,t.y+=t.vy}",
            "initStep(e,t){const r=Vg(this),tk=t.tickTime;e.dx=r.lungeDirX||0,e.dy=r.lungeDirY||0,e.warmT=Math.max(1,Math.round(1500/tk)),e.lungeT=Math.max(1,Math.round(2e3/tk)),e.cdT=Math.max(1,Math.round(500/tk)),e.lt=Number.isFinite(this.lungeTimer)?Math.round(this.lungeTimer/tk):0,e.td=Number.isFinite(this.timeDuringLunge)?Math.round(this.timeDuringLunge/tk):0,e.cd=Number.isFinite(this.lungeCooldownTimer)?Math.round(this.lungeCooldownTimer/tk):0,e.phase=this.timeDuringLunge>0?1:this.lungeCooldownTimer>0?2:0,e.lungeSpeed=Number.isFinite(this.lungeSpeed)?this.lungeSpeed:0,e.slow=Jg(this),e.stomped=Number.isFinite(this.stompedStunTime)&&this.stompedStunTime>0,r.colorChange=Number.isFinite(this.colorChange)?this.colorChange:0}stepTick(e,t,r){const i=Vg(this);let a=0;if(!t.stomped&&t.slow>0){if(1===t.phase){t.td+=1,a=t.lungeSpeed*Math.max(0,1-t.td/t.lungeT),t.td>=t.lungeT&&(t.phase=2,t.td=0,t.cd=0)}else if(2===t.phase){t.cd+=1,i.colorChange=Math.max(0,55-Math.floor(55*t.cd/t.cdT)),t.cd>=t.cdT&&(t.phase=0,t.cd=0)}else{const n=t.lt/t.warmT,o=r.playerPathFn?r.playerPathFn(e):null,l=o?t.x-o.x:0,s=o?t.y-o.y:0;if(o&&l*l+s*s<=62500){if(t.lt+=1,i.colorChange=Math.min(55,Math.floor(55*n)),t.lt>=t.warmT){t.lt=0,t.phase=1,t.td=0;const ang=Math.atan2(o.y-t.y,o.x-t.x);t.dx=Math.cos(ang),t.dy=Math.sin(ang),a=t.lungeSpeed}}else t.lt>0&&(t.lt=Math.max(0,t.lt-1),i.colorChange=Math.floor(55*n))}}const n=a*t.slow*r.tickTime/1e3;t.vx=t.dx*n,t.vy=t.dy*n,t.x+=t.vx,t.y+=t.vy}",
        ),
        (
            "initStep(e,t){e.timePreparing=Number.isFinite(this.timePreparing)?this.timePreparing:0,e.timeLurching=Number.isFinite(this.timeLurching)?this.timeLurching:0,e.angle=t.pred.angle,e.lurchSpeed=t.pred.lurchSpeed,e.slow=Jg(this),e.speed=Math.hypot(e.vx,e.vy)/(e.slow>0?e.slow:1)}stepTick(e,t,r){if(0===t.timePreparing)if(0===t.timeLurching)t.timePreparing+=r.tickTime;else if(t.timeLurching+=r.tickTime,t.timeLurching>650)t.timeLurching=0,t.speed=0;else{const e=1-Math.pow(t.timeLurching/650,5);t.speed=t.lurchSpeed*Math.max(0,e)}else t.timePreparing+=r.tickTime,t.timePreparing>150?(t.timePreparing=0,t.timeLurching+=r.tickTime,t.speed=t.lurchSpeed):t.speed=t.lurchSpeed/4;",
            "initStep(e,t){const tk=t.tickTime;e.prepT=Math.max(1,Math.round(150/tk)),e.lurchT=Math.max(1,Math.round(650/tk)),e.timePreparing=Number.isFinite(this.timePreparing)?Math.round(this.timePreparing/tk):0,e.timeLurching=Number.isFinite(this.timeLurching)?Math.round(this.timeLurching/tk):0,e.angle=t.pred.angle,e.lurchSpeed=t.pred.lurchSpeed,e.slow=Jg(this),e.speed=Math.hypot(e.vx,e.vy)/(e.slow>0?e.slow:1)}stepTick(e,t,r){if(0===t.timePreparing)if(0===t.timeLurching)t.timePreparing=1,t.speed=t.lurchSpeed/4;else if(t.timeLurching+=1,t.timeLurching>t.lurchT)t.timeLurching=0,t.speed=0;else{const e=1-Math.pow(t.timeLurching/t.lurchT,5);t.speed=t.lurchSpeed*Math.max(0,e)}else t.timePreparing+=1,t.timePreparing>t.prepT?(t.timePreparing=0,t.timeLurching=1,t.speed=t.lurchSpeed):t.speed=t.lurchSpeed/4;",
        ),
        (
            "initStep(e,t){const r=Vg(this);e.dx=r.dashDirX,e.dy=r.dashDirY,e.tp=Number.isFinite(this.timePreparing)?this.timePreparing:0,e.td=Number.isFinite(this.timeDashing)?this.timeDashing:0,e.tsl=Number.isFinite(this.timeSinceLastDash)?this.timeSinceLastDash:0,e.peak=Number.isFinite(this.dashSpeed)?this.dashSpeed:0,e.prepareSpeed=e.peak/5,e.slow=Jg(this)}stepTick(e,t,r){let i;t.tp>0?(t.tp+=r.tickTime,t.tp>750?(t.tp=0,t.td+=r.tickTime,i=t.peak):i=t.prepareSpeed*(1-t.tp/750)):t.td>0?(t.td+=r.tickTime,t.td>3e3?(t.td=0,i=0):i=t.peak*(1-t.td/3e3)):t.tsl<750?(t.tsl+=r.tickTime,i=0):(t.tsl=0,t.tp+=r.tickTime,i=t.prepareSpeed);const a=i*t.slow*r.tickTime/1e3;t.vx=t.dx*a,t.vy=t.dy*a,t.x+=t.vx,t.y+=t.vy}",
            "initStep(e,t){const r=Vg(this),tk=t.tickTime;e.dx=r.dashDirX,e.dy=r.dashDirY,e.prepT=Math.max(1,Math.round(750/tk)),e.dashT=Math.max(1,Math.round(3e3/tk)),e.btwnT=Math.max(1,Math.round(750/tk)),e.tp=Number.isFinite(this.timePreparing)?Math.round(this.timePreparing/tk):0,e.td=Number.isFinite(this.timeDashing)?Math.round(this.timeDashing/tk):0,e.tsl=Number.isFinite(this.timeSinceLastDash)?Math.round(this.timeSinceLastDash/tk):0,e.peak=Number.isFinite(this.dashSpeed)?this.dashSpeed:0,e.prepareSpeed=e.peak/5,e.slow=Jg(this)}stepTick(e,t,r){let i;t.tp>0?(t.tp+=1,t.tp>t.prepT?(t.tp=0,t.td=1,i=t.peak):i=t.prepareSpeed*Math.max(0,1-t.tp/t.prepT)):t.td>0?(t.td+=1,t.td>t.dashT?(t.td=0,i=0):i=t.peak*Math.max(0,1-t.td/t.dashT)):t.tsl<t.btwnT?(t.tsl+=1,i=0):(t.tsl=0,t.tp=1,i=t.prepareSpeed);const a=i*t.slow*r.tickTime/1e3;t.vx=t.dx*a,t.vy=t.dy*a,t.x+=t.vx,t.y+=t.vy}",
        ),
        (
            "return i.mult=i.mult*(1-e)+e,i.wtl-=r.tickTime,void(i.wtl<0&&(i.paused=!1,t.vx=i.resumeVx,t.vy=i.resumeVy))",
            "return i.mult=i.mult*(1-e)+e,i.wtl-=r.tickTime,void(i.wtl<1e-3&&(i.paused=!1,t.vx=i.resumeVx,t.vy=i.resumeVy))",
        ),
        (
            "if(i.tickBounced=!1,i.paused)return i.wtl-=r.tickTime,void(i.wtl<0&&(i.paused=!1,t.vx=i.resumeVx,t.vy=i.resumeVy));t.x+=t.vx,t.y+=t.vy}onZoneBounce(e){this.reverse(e)}onWallBounce(e){this.reverse(e)}reverse(e){const t=Vg(this);t.paused||t.tickBounced||(t.tickBounced=!0,e.vx=-e.vx,e.vy=-e.vy,t.resumeVx=e.vx,t.resumeVy=e.vy,t.paused=!0,t.wtl=1e3,e.vx=0,e.vy=0)}",
            "if(i.tickBounced=!1,i.paused)return i.wtl-=r.tickTime,void(i.wtl<1e-3&&(i.paused=!1,t.vx=i.resumeVx,t.vy=i.resumeVy));t.x+=t.vx,t.y+=t.vy}onZoneBounce(e){this.reverse(e)}onWallBounce(e){this.reverse(e)}reverse(e){const t=Vg(this);t.paused||t.tickBounced||(t.tickBounced=!0,e.vx=-e.vx,e.vy=-e.vy,t.resumeVx=e.vx,t.resumeVy=e.vy,t.paused=!0,t.wtl=1e3,e.vx=0,e.vy=0)}",
        ),
        (
            "if(i.tickBounced=!1,i.paused)return i.wtl-=r.tickTime,void(i.wtl<0&&(i.paused=!1,t.vx=i.resumeVx,t.vy=i.resumeVy));t.x+=t.vx,t.y+=t.vy}onZoneBounce(e){this.reverse(e)}onWallBounce(e){this.reverse(e)}reverse(e){const t=Vg(this);t.paused||t.tickBounced||(t.tickBounced=!0,e.vx=-e.vx,e.vy=-e.vy,t.resumeVx=e.vx,t.resumeVy=e.vy,t.paused=!0,t.wtl=500,e.vx=0,e.vy=0)}",
            "if(i.tickBounced=!1,i.paused)return i.wtl-=r.tickTime,void(i.wtl<1e-3&&(i.paused=!1,t.vx=i.resumeVx,t.vy=i.resumeVy));t.x+=t.vx,t.y+=t.vy}onZoneBounce(e){this.reverse(e)}onWallBounce(e){this.reverse(e)}reverse(e){const t=Vg(this);t.paused||t.tickBounced||(t.tickBounced=!0,e.vx=-e.vx,e.vy=-e.vy,t.resumeVx=e.vx,t.resumeVy=e.vy,t.paused=!0,t.wtl=500,e.vx=0,e.vy=0)}",
        ),
        (
            "if(t.switchTime>0){t.switchTime-=r.tickTime,a=t.baseSpeed*i*t.slow;const e=2.142857142857143*t.max*i;t.switchTime<500?t.baseSpeed>0&&(t.baseSpeed=Math.max(0,t.baseSpeed-e)):t.baseSpeed<t.max&&(t.baseSpeed=Math.min(t.max,t.baseSpeed+e))}else t.switchTime=1e3,t.h=hS(t.h+dS),a=t.baseSpeed*i*t.slow;",
            "if(t.switchTime>1e-3){t.switchTime-=r.tickTime,a=t.baseSpeed*i*t.slow;const e=2.142857142857143*t.max*i;t.switchTime<500?t.baseSpeed>0&&(t.baseSpeed=Math.max(0,t.baseSpeed-e)):t.baseSpeed<t.max&&(t.baseSpeed=Math.min(t.max,t.baseSpeed+e))}else t.switchTime=1e3,t.h=hS(t.h+dS),a=t.baseSpeed*i*t.slow;",
        ),
        (
            "if(t.switchTime>0){t.switchTime-=r.tickTime,a=t.baseSpeed*i*t.slow;const e=4.285714285714286*t.max*i;t.switchTime<250?t.baseSpeed>0&&(t.baseSpeed=Math.max(0,t.baseSpeed-e)):t.baseSpeed<t.max&&(t.baseSpeed=Math.min(t.max,t.baseSpeed+e))}else t.switchTime=500,t.add?(t.h=vM(t.h+_M*t.turnDir),t.add=!1):(t.h=vM(t.h-_M*t.turnDir),t.add=!0),a=t.baseSpeed*i*t.slow;",
            "if(t.switchTime>1e-3){t.switchTime-=r.tickTime,a=t.baseSpeed*i*t.slow;const e=4.285714285714286*t.max*i;t.switchTime<250?t.baseSpeed>0&&(t.baseSpeed=Math.max(0,t.baseSpeed-e)):t.baseSpeed<t.max&&(t.baseSpeed=Math.min(t.max,t.baseSpeed+e))}else t.switchTime=500,t.add?(t.h=vM(t.h+_M*t.turnDir),t.add=!1):(t.h=vM(t.h-_M*t.turnDir),t.add=!0),a=t.baseSpeed*i*t.slow;",
        ),
        (
            "if(t.switchTime>0){t.switchTime-=r.tickTime,a=t.baseSpeed*i*t.slow;const e=2.142857142857143*t.max*i;t.switchTime<500?t.baseSpeed>0&&(t.baseSpeed=Math.max(0,t.baseSpeed-e)):t.baseSpeed<t.max&&(t.baseSpeed=Math.min(t.max,t.baseSpeed+e))}else{t.switchTime=1e3;const e=t.coin<.5?1:-1;t.h=NM(t.h+e*TM*t.turnDir),a=t.baseSpeed*i*t.slow}",
            "if(t.switchTime>1e-3){t.switchTime-=r.tickTime,a=t.baseSpeed*i*t.slow;const e=2.142857142857143*t.max*i;t.switchTime<500?t.baseSpeed>0&&(t.baseSpeed=Math.max(0,t.baseSpeed-e)):t.baseSpeed<t.max&&(t.baseSpeed=Math.min(t.max,t.baseSpeed+e))}else{t.switchTime=1e3;const e=t.coin<.5?1:-1;t.h=NM(t.h+e*TM*t.turnDir),a=t.baseSpeed*i*t.slow}",
        ),
        (
            "t.switchTime>0?t.switchTime-=r.tickTime:(t.switchTime=t.baseSpeed>0?3200/(t.baseSpeed*r.tickTime/1e3):3200,t.turnDir=-t.turnDir);",
            "t.switchTime>1e-3?t.switchTime-=r.tickTime:(t.switchTime=t.baseSpeed>0?3200/(t.baseSpeed*r.tickTime/1e3):3200,t.turnDir=-t.turnDir);",
        ),
    ];

    fn patch_bundle(url: &str, bytes: Vec<u8>) -> (Vec<u8>, bool) {
        let path = url.split('?').next().unwrap_or(url);
        if !path.ends_with(".js") || bytes.len() < 100_000 {
            return (bytes, false);
        }
        let Ok(mut s) = String::from_utf8(bytes) else {
            return (Vec::new(), false);
        };
        let mut changed = false;
        for dup in [
            "\"onpointerrawupdate\"in window&&this.canvas.addEventListener(\"pointerrawupdate\",a,{passive:!0}),",
            "\"onpointerrawupdate\"in window&&this.canvas.removeEventListener(\"pointerrawupdate\",a),",
        ] {
            if s.contains(dup) {
                s = s.replace(dup, "");
                changed = true;
            }
        }
        for &(from, to) in BUNDLE_PATCHES {
            if s.contains(from) {
                s = s.replacen(from, to, 1);
                changed = true;
            }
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
        let controller = webview.controller();
        let Ok(core): windows::core::Result<ICoreWebView2> = (unsafe { controller.CoreWebView2() }) else {
            return;
        };
        install_core(&core);
    }

    pub fn install_core(core: &ICoreWebView2) {
        let _ = std::fs::create_dir_all(cache_dir());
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

#[cfg(target_os = "windows")]
pub fn install_core(core: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2) {
    imp::install_core(core);
}
