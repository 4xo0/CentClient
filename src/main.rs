#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod cache;
mod config;
#[cfg(target_os = "windows")]
mod updater;
#[cfg(target_os = "windows")]
mod webview_comp;

use clap::Parser;
use config::CentConfig;
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    window::{Fullscreen, Icon, WindowBuilder},
};
use wry::WebViewBuilder;

const JS_WEBGL2_SHIM: &str = include_str!("js/webgl2_shim.js");
const JS_PRED_FIXES: &str = include_str!("js/native_pred_fixes.js");
const JS_HUD: &str = include_str!("js/hud.js");
const ICON_RGBA: &[u8] = include_bytes!("../assets/icon.rgba");

#[derive(Debug)]
enum CentEvent {
    SetFullscreen(bool),
    #[cfg(target_os = "windows")]
    UpdateAvailable {
        version: String,
        url: String,
    },
    #[cfg(target_os = "windows")]
    UpdateStatus(String),
    #[cfg(target_os = "windows")]
    Exit,
}

#[derive(Parser, Debug)]
#[command(author, version, about = "CentClient")]
struct Args {
    #[arg(long, default_value = "https://evades.io")]
    url: String,

    #[arg(long)]
    fullscreen: bool,

    #[arg(long)]
    no_webgl2: bool,

    #[arg(long)]
    no_pred_fixes: bool,

    #[arg(long)]
    devtools: bool,
}

fn build_init_script(cfg: &CentConfig, args: &Args) -> String {
    let cfg_json = serde_json::to_string(cfg).unwrap_or_else(|_| "{}".to_string());
    let no_gl = args.no_webgl2;
    let no_pf = args.no_pred_fixes;

    let ver = env!("CARGO_PKG_VERSION");
    let bootstrap = format!(
        "(() => {{\n\
           const c = {cfg_json};\n\
           try {{\n\
             const ov = JSON.parse(localStorage.getItem('cent_config_override') || 'null');\n\
             if (ov && typeof ov === 'object') Object.assign(c, ov);\n\
           }} catch (_) {{}}\n\
           if ({no_gl}) c.webgl2_shim = false;\n\
           if ({no_pf}) c.pred_fixes = false;\n\
           window.__CENT_CONFIG = c;\n\
           window.__CENT_VERSION = '{ver}';\n\
         }})();\n"
    );

    format!("{bootstrap}\n{JS_WEBGL2_SHIM}\n{JS_PRED_FIXES}\n{JS_HUD}")
}

#[cfg(target_os = "windows")]
fn build_browser_args(cfg: &CentConfig) -> String {
    let mut args: Vec<&str> = vec![
        "--disable-extensions",
        "--disable-sync",
        "--disable-default-apps",
        "--disable-component-update",
        "--disable-domain-reliability",
        "--disable-renderer-accessibility",
        "--disable-smooth-scrolling",
        "--no-first-run",
    ];
    let mut disabled: Vec<&str> = vec![
        "msSmartScreenProtection",
        "Translate",
        "OptimizationHints",
        "AutofillServerCommunication",
    ];

    args.push(match cfg.angle_backend.as_str() {
        "d3d11on12" => "--use-angle=d3d11on12",
        "vulkan" => "--use-angle=vulkan",
        "gl" => "--use-angle=gl",
        _ => "--use-angle=d3d11",
    });

    if cfg.uncapped_fps {
        args.push("--disable-frame-rate-limit");
        args.push("--disable-gpu-vsync");
    }

    if cfg.disable_throttling {
        args.push("--disable-background-timer-throttling");
        args.push("--disable-backgrounding-occluded-windows");
        args.push("--disable-renderer-backgrounding");
        disabled.push("CalculateNativeWinOcclusion");
    }

    if cfg.raw_mouse_events {
        disabled.push("ResamplingInputEvents");
        disabled.push("InputEventPrediction");
    }

    let disabled_arg;
    if !disabled.is_empty() {
        disabled_arg = format!("--disable-features={}", disabled.join(","));
        args.push(&disabled_arg);
    }

    args.join(" ")
}

#[cfg(target_os = "windows")]
fn set_timer_1ms(enable: bool) {
    #[link(name = "winmm")]
    unsafe extern "system" {
        fn timeBeginPeriod(u_period: u32) -> u32;
        fn timeEndPeriod(u_period: u32) -> u32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetModuleHandleA(lp_module_name: *const u8) -> isize;
        fn GetProcAddress(h_module: isize, lp_proc_name: *const u8) -> *const std::ffi::c_void;
    }
    unsafe {
        if enable {
            timeBeginPeriod(1);
        } else {
            timeEndPeriod(1);
        }
        let ntdll = GetModuleHandleA(b"ntdll.dll\0".as_ptr());
        if ntdll != 0 {
            let p = GetProcAddress(ntdll, b"NtSetTimerResolution\0".as_ptr());
            if !p.is_null() {
                let f: unsafe extern "system" fn(u32, u8, *mut u32) -> i32 = std::mem::transmute(p);
                let mut cur = 0u32;
                let _ = f(5000, u8::from(enable), &mut cur);
            }
        }
    }
}

#[cfg(target_os = "windows")]
unsafe fn boost_process_handle(proc: isize) {
    #[repr(C)]
    struct ProcessPowerThrottlingState {
        version: u32,
        control_mask: u32,
        state_mask: u32,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetPriorityClass(h_process: isize, dw_priority_class: u32) -> i32;
        fn SetProcessInformation(
            h_process: isize,
            process_information_class: u32,
            process_information: *const ProcessPowerThrottlingState,
            process_information_size: u32,
        ) -> i32;
    }
    const HIGH_PRIORITY_CLASS: u32 = 0x0000_0080;
    const PROCESS_POWER_THROTTLING: u32 = 4;
    const POWER_THROTTLING_CURRENT_VERSION: u32 = 1;
    const MASK: u32 = 0x1 | 0x4;
    unsafe {
        let _ = SetPriorityClass(proc, HIGH_PRIORITY_CLASS);
        let state = ProcessPowerThrottlingState {
            version: POWER_THROTTLING_CURRENT_VERSION,
            control_mask: MASK,
            state_mask: 0,
        };
        let _ = SetProcessInformation(
            proc,
            PROCESS_POWER_THROTTLING,
            &state,
            std::mem::size_of::<ProcessPowerThrottlingState>() as u32,
        );
    }
}

#[cfg(target_os = "windows")]
fn boost_process_priority() {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> isize;
    }
    unsafe {
        boost_process_handle(GetCurrentProcess());
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn boost_pid(pid: u32) {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenProcess(dw_desired_access: u32, b_inherit_handle: i32, dw_process_id: u32) -> isize;
        fn CloseHandle(h_object: isize) -> i32;
    }
    const PROCESS_SET_INFORMATION: u32 = 0x0200;
    if pid == 0 {
        return;
    }
    unsafe {
        let h = OpenProcess(PROCESS_SET_INFORMATION, 0, pid);
        if h != 0 {
            boost_process_handle(h);
            let _ = CloseHandle(h);
        }
    }
}

fn main() -> anyhow::Result<()> {
    cache::preload();
    let args = Args::parse();
    let mut cfg = CentConfig::load();
    if args.fullscreen {
        cfg.fullscreen = true;
    }

    #[cfg(target_os = "windows")]
    {
        updater::cleanup_old_exe();
        boost_process_priority();
        set_timer_1ms(true);
    }

    let event_loop = EventLoopBuilder::<CentEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let window = WindowBuilder::new()
        .with_title(format!("CentClient {}", env!("CARGO_PKG_VERSION")))
        .with_window_icon(Icon::from_rgba(ICON_RGBA.to_vec(), 32, 32).ok())
        .with_inner_size(LogicalSize::new(1280.0, 720.0))
        .with_visible(false)
        .with_fullscreen(cfg.fullscreen.then_some(Fullscreen::Borderless(None)))
        .build(&event_loop)?;

    let user_data = CentConfig::app_data_dir().join("UserData");
    std::fs::create_dir_all(&user_data)?;

    let init_script = build_init_script(&cfg, &args);
    let devtools = cfg!(debug_assertions) || args.devtools;
    let mouse_bypass = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

    fn handle_ipc(
        body: &str,
        proxy: &tao::event_loop::EventLoopProxy<CentEvent>,
        mouse_bypass: &std::sync::atomic::AtomicBool,
    ) {
        let Ok(val) = serde_json::from_str::<serde_json::Value>(body) else {
            return;
        };
        match val.get("action").and_then(|v| v.as_str()) {
            Some("mouse_bypass") => {
                let on = val.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                mouse_bypass.store(on, std::sync::atomic::Ordering::Relaxed);
            }
            Some("save_config") => {
                if let Some(cfg_val) = val.get("config")
                    && let Ok(new_cfg) = serde_json::from_value::<CentConfig>(cfg_val.clone())
                {
                    let _ = new_cfg.save();
                }
            }
            Some("set_fullscreen") => {
                let fs = val.get("value").and_then(|v| v.as_bool()).unwrap_or(false);
                let _ = proxy.send_event(CentEvent::SetFullscreen(fs));
            }
            Some("save_log") => {
                if let Some(text) = val.get("text").and_then(|v| v.as_str()) {
                    let dir = CentConfig::app_data_dir();
                    let _ = std::fs::create_dir_all(&dir);
                    let _ = std::fs::write(dir.join("centclient.log"), text);
                }
            }
            Some("check_update") => {
                #[cfg(target_os = "windows")]
                if let Some(info) = updater::latest() {
                    let _ = proxy.send_event(CentEvent::UpdateAvailable {
                        version: info.version,
                        url: info.url,
                    });
                }
            }
            Some("install_update") => {
                #[cfg(target_os = "windows")]
                {
                    let p_st = proxy.clone();
                    let p_ex = proxy.clone();
                    updater::install_update_async(
                        move |s| {
                            let _ = p_st.send_event(CentEvent::UpdateStatus(s));
                        },
                        move || {
                            let _ = p_ex.send_event(CentEvent::Exit);
                        },
                    );
                }
            }
            Some("open_url") => {
                #[cfg(target_os = "windows")]
                if let Some(url) = val.get("url").and_then(|v| v.as_str()) {
                    updater::open_release_url(url);
                }
            }
            _ => {}
        }
    }

    enum ActiveWebView {
        #[cfg(target_os = "windows")]
        Comp(webview_comp::CompWebView),
        #[allow(dead_code)]
        Wry(wry::WebView),
    }

    let mut _web_context: Option<wry::WebContext> = None;
    let active_webview: ActiveWebView = {
        #[cfg(target_os = "windows")]
        let comp_res = {
            use tao::platform::windows::WindowExtWindows;
            let browser_args = build_browser_args(&cfg);
            let proxy_c = proxy.clone();
            let mb_c = mouse_bypass.clone();
            webview_comp::CompWebView::new(
                window.hwnd(),
                &user_data,
                &browser_args,
                &init_script,
                devtools,
                mouse_bypass.clone(),
                move |body| handle_ipc(&body, &proxy_c, &mb_c),
            )
        };
        #[cfg(target_os = "windows")]
        if let Ok(cw) = comp_res {
            cache::install_core(cw.core());
            cw.navigate(&args.url)?;
            ActiveWebView::Comp(cw)
        } else {
            let ctx = _web_context.insert(wry::WebContext::new(Some(user_data)));
            let proxy_w = proxy.clone();
            let mb_w = mouse_bypass.clone();
            use wry::WebViewBuilderExtWindows;
            let webview = WebViewBuilder::with_web_context(ctx)
                .with_background_color((0x22, 0x22, 0x22, 255))
                .with_devtools(devtools)
                .with_initialization_script(&init_script)
                .with_ipc_handler(move |req: wry::http::Request<String>| {
                    handle_ipc(req.body(), &proxy_w, &mb_w);
                })
                .with_additional_browser_args(&build_browser_args(&cfg))
                .build(&window)?;
            cache::install(&webview);
            webview.load_url(&args.url)?;
            ActiveWebView::Wry(webview)
        }
        #[cfg(not(target_os = "windows"))]
        {
            let ctx = _web_context.insert(wry::WebContext::new(Some(user_data)));
            let proxy_w = proxy.clone();
            let mb_w = mouse_bypass.clone();
            let webview = WebViewBuilder::with_web_context(ctx)
                .with_background_color((0x22, 0x22, 0x22, 255))
                .with_devtools(devtools)
                .with_initialization_script(&init_script)
                .with_ipc_handler(move |req: wry::http::Request<String>| {
                    handle_ipc(req.body(), &proxy_w, &mb_w);
                })
                .build(&window)?;
            cache::install(&webview);
            webview.load_url(&args.url)?;
            ActiveWebView::Wry(webview)
        }
    };

    window.set_visible(true);

    #[cfg(target_os = "windows")]
    {
        let proxy_u = proxy.clone();
        updater::check_async(move |info| {
            let _ = proxy_u.send_event(CentEvent::UpdateAvailable {
                version: info.version,
                url: info.url,
            });
        });
    }

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        let _keep_alive = (&active_webview, &_web_context);

        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                #[cfg(target_os = "windows")]
                set_timer_1ms(false);
                *control_flow = ControlFlow::Exit;
            }
            Event::WindowEvent {
                event: WindowEvent::Resized(size),
                ..
            } => {
                #[cfg(target_os = "windows")]
                if let ActiveWebView::Comp(cw) = &active_webview {
                    cw.resize(size.width as i32, size.height as i32);
                }
            }
            Event::UserEvent(CentEvent::SetFullscreen(fs)) => {
                window.set_fullscreen(fs.then_some(Fullscreen::Borderless(None)));
            }
            #[cfg(target_os = "windows")]
            Event::UserEvent(CentEvent::UpdateAvailable { version, url }) => {
                let msg = format!("u:{version}|{url}");
                match &active_webview {
                    ActiveWebView::Comp(cw) => cw.post_message(&msg),
                    ActiveWebView::Wry(wv) => {
                        if let Ok(json) = serde_json::to_string(&msg) {
                            let _ = wv.evaluate_script(&format!(
                                "window.__CC_ON_UPDATE?.({json});"
                            ));
                        }
                    }
                }
            }
            #[cfg(target_os = "windows")]
            Event::UserEvent(CentEvent::UpdateStatus(msg)) => match &active_webview {
                ActiveWebView::Comp(cw) => cw.post_message(&msg),
                ActiveWebView::Wry(wv) => {
                    if let Ok(json) = serde_json::to_string(&msg) {
                        let _ = wv.evaluate_script(&format!(
                            "window.__CC_ON_UPDATE?.({json});"
                        ));
                    }
                }
            },
            #[cfg(target_os = "windows")]
            Event::UserEvent(CentEvent::Exit) => {
                set_timer_1ms(false);
                *control_flow = ControlFlow::Exit;
            }
            _ => {}
        }
    });
}
