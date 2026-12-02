#![cfg(target_os = "windows")]

use anyhow::{Context, Result, anyhow};
use std::cell::RefCell;
use std::ffi::c_void;
use std::path::Path;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_COLOR, COREWEBVIEW2_MOUSE_EVENT_KIND,
    COREWEBVIEW2_MOUSE_EVENT_KIND_HORIZONTAL_WHEEL, COREWEBVIEW2_MOUSE_EVENT_KIND_LEAVE,
    COREWEBVIEW2_MOUSE_EVENT_KIND_LEFT_BUTTON_DOUBLE_CLICK,
    COREWEBVIEW2_MOUSE_EVENT_KIND_LEFT_BUTTON_DOWN, COREWEBVIEW2_MOUSE_EVENT_KIND_LEFT_BUTTON_UP,
    COREWEBVIEW2_MOUSE_EVENT_KIND_MIDDLE_BUTTON_DOUBLE_CLICK,
    COREWEBVIEW2_MOUSE_EVENT_KIND_MIDDLE_BUTTON_DOWN,
    COREWEBVIEW2_MOUSE_EVENT_KIND_MIDDLE_BUTTON_UP, COREWEBVIEW2_MOUSE_EVENT_KIND_MOVE,
    COREWEBVIEW2_MOUSE_EVENT_KIND_RIGHT_BUTTON_DOUBLE_CLICK,
    COREWEBVIEW2_MOUSE_EVENT_KIND_RIGHT_BUTTON_DOWN, COREWEBVIEW2_MOUSE_EVENT_KIND_RIGHT_BUTTON_UP,
    COREWEBVIEW2_MOUSE_EVENT_KIND_WHEEL, COREWEBVIEW2_MOUSE_EVENT_KIND_X_BUTTON_DOUBLE_CLICK,
    COREWEBVIEW2_MOUSE_EVENT_KIND_X_BUTTON_DOWN, COREWEBVIEW2_MOUSE_EVENT_KIND_X_BUTTON_UP,
    COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS, COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC,
    COREWEBVIEW2_PROCESS_KIND_BROWSER, COREWEBVIEW2_PROCESS_KIND_GPU,
    COREWEBVIEW2_PROCESS_KIND_RENDERER, CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2,
    ICoreWebView2CompositionController, ICoreWebView2Controller, ICoreWebView2Controller2,
    ICoreWebView2Environment, ICoreWebView2Environment3, ICoreWebView2Environment8,
    ICoreWebView2EnvironmentOptions, ICoreWebView2WebMessageReceivedEventArgs,
};
use webview2_com::{
    AddScriptToExecuteOnDocumentCreatedCompletedHandler, CoreWebView2EnvironmentOptions,
    CreateCoreWebView2CompositionControllerCompletedHandler,
    CreateCoreWebView2EnvironmentCompletedHandler, CursorChangedEventHandler,
    ProcessInfosChangedEventHandler, WebMessageReceivedEventHandler, wait_with_pump,
};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::DirectComposition::{
    DCompositionCreateDevice, IDCompositionDevice, IDCompositionTarget, IDCompositionVisual,
};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    ReleaseCapture, SetCapture, TME_LEAVE, TRACKMOUSEEVENT, TrackMouseEvent,
};
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    GetClientRect, HCURSOR, HTCLIENT, KillTimer, SetCursor, SetTimer, WA_INACTIVE, WM_ACTIVATE,
    WM_LBUTTONDBLCLK, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDBLCLK, WM_MBUTTONDOWN,
    WM_MBUTTONUP, WM_MOUSEHWHEEL, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_MOVE, WM_NCDESTROY,
    WM_RBUTTONDBLCLK, WM_RBUTTONDOWN, WM_RBUTTONUP, WM_SETCURSOR, WM_SETFOCUS, WM_SIZE, WM_TIMER,
    WM_WINDOWPOSCHANGED, WM_XBUTTONDBLCLK, WM_XBUTTONDOWN, WM_XBUTTONUP,
};
use windows::core::{HSTRING, Interface, PCWSTR, PWSTR};

const SUBCLASS_ID: usize = 0xCC01;
const TIMER_FLUSH_MOVE: usize = 0xCC02;
const MOVE_THROTTLE: Duration = Duration::from_millis(8);
const DIRECT_THROTTLE: Duration = Duration::from_millis(4);
const DIRECT_FLICK_MIN: Duration = Duration::from_micros(1500);
const WM_MOUSELEAVE: u32 = 0x02A3;
const MK_ALL_BUTTONS: u32 = 0x0001 | 0x0002 | 0x0010 | 0x0020 | 0x0040;

struct SubclassState {
    comp: ICoreWebView2CompositionController,
    controller: ICoreWebView2Controller,
    webview: ICoreWebView2,
    mouse_bypass: Arc<AtomicBool>,
    last_move_sent: Instant,
    last_direct_pt: POINT,
    last_direct_dir: (f32, f32),
    pending_move: Option<(POINT, COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS)>,
    pending_direct: Option<POINT>,
    timer_armed: bool,
    tracking_leave: bool,
}

impl SubclassState {
    fn cancel_timer(&mut self, hwnd: HWND) {
        if self.timer_armed {
            unsafe {
                let _ = KillTimer(hwnd, TIMER_FLUSH_MOVE);
            }
            self.timer_armed = false;
        }
    }

    fn send_direct_move(&mut self, pt: POINT) {
        let dx = (pt.x - self.last_direct_pt.x) as f32;
        let dy = (pt.y - self.last_direct_pt.y) as f32;
        let d2 = dx * dx + dy * dy;
        if d2 >= 4.0 {
            let inv = d2.sqrt().recip();
            self.last_direct_dir = (dx * inv, dy * inv);
        }
        self.last_direct_pt = pt;
        self.last_move_sent = Instant::now();
        let msg = HSTRING::from(format!("m:{},{}", pt.x, pt.y));
        unsafe {
            let _ = self.webview.PostWebMessageAsString(PCWSTR(msg.as_ptr()));
        }
    }

    fn is_direct_flick(&self, pt: POINT) -> bool {
        let dx = (pt.x - self.last_direct_pt.x) as f32;
        let dy = (pt.y - self.last_direct_pt.y) as f32;
        let d2 = dx * dx + dy * dy;
        if d2 >= 400.0 {
            return true;
        }
        if d2 >= 16.0 {
            let (px, py) = self.last_direct_dir;
            if px != 0.0 || py != 0.0 {
                let dot = (dx * px + dy * py) / d2.sqrt();
                if dot < 0.7 {
                    return true;
                }
            }
        }
        false
    }

    fn flush_pending_move(&mut self, hwnd: HWND) {
        if let Some(pt) = self.pending_direct.take() {
            self.cancel_timer(hwnd);
            self.send_direct_move(pt);
            return;
        }
        if let Some((pt, vk)) = self.pending_move.take() {
            self.cancel_timer(hwnd);
            self.last_move_sent = Instant::now();
            unsafe {
                let _ = self
                    .comp
                    .SendMouseInput(COREWEBVIEW2_MOUSE_EVENT_KIND_MOVE, vk, 0, pt);
            }
        }
    }

    fn send_mouse(
        &self,
        kind: COREWEBVIEW2_MOUSE_EVENT_KIND,
        vk: COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS,
        mouse_data: u32,
        pt: POINT,
    ) {
        unsafe {
            let _ = self.comp.SendMouseInput(kind, vk, mouse_data, pt);
        }
    }
}

fn lparam_point(lparam: LPARAM) -> POINT {
    POINT {
        x: (lparam.0 & 0xFFFF) as i16 as i32,
        y: ((lparam.0 >> 16) & 0xFFFF) as i16 as i32,
    }
}

fn wparam_vkeys(wparam: WPARAM) -> COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS {
    COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS((wparam.0 & 0xFFFF) as i32)
}

unsafe extern "system" fn subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _uid: usize,
    ref_data: usize,
) -> LRESULT {
    if ref_data == 0 {
        return unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
    }
    let state = unsafe { &mut *(ref_data as *mut SubclassState) };

    match msg {
        WM_MOUSEMOVE => {
            if !state.tracking_leave {
                let mut tme = TRACKMOUSEEVENT {
                    cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
                    dwFlags: TME_LEAVE,
                    hwndTrack: hwnd,
                    dwHoverTime: 0,
                };
                unsafe {
                    let _ = TrackMouseEvent(&mut tme);
                }
                state.tracking_leave = true;
            }
            let pt = lparam_point(lparam);
            if state.mouse_bypass.load(Ordering::Relaxed) {
                state.pending_move = None;
                let elapsed = state.last_move_sent.elapsed();
                if elapsed >= DIRECT_THROTTLE
                    || (elapsed >= DIRECT_FLICK_MIN && state.is_direct_flick(pt))
                {
                    state.pending_direct = None;
                    state.cancel_timer(hwnd);
                    state.send_direct_move(pt);
                } else {
                    state.pending_direct = Some(pt);
                    if !state.timer_armed {
                        unsafe {
                            SetTimer(hwnd, TIMER_FLUSH_MOVE, 4, None);
                        }
                        state.timer_armed = true;
                    }
                }
                return LRESULT(0);
            }
            state.pending_direct = None;
            let vk = wparam_vkeys(wparam);
            if state.last_move_sent.elapsed() >= MOVE_THROTTLE {
                state.pending_move = None;
                state.cancel_timer(hwnd);
                state.last_move_sent = Instant::now();
                state.send_mouse(COREWEBVIEW2_MOUSE_EVENT_KIND_MOVE, vk, 0, pt);
            } else {
                state.pending_move = Some((pt, vk));
                if !state.timer_armed {
                    unsafe {
                        SetTimer(hwnd, TIMER_FLUSH_MOVE, 8, None);
                    }
                    state.timer_armed = true;
                }
            }
            return LRESULT(0);
        }
        WM_TIMER if wparam.0 == TIMER_FLUSH_MOVE => {
            state.flush_pending_move(hwnd);
            return LRESULT(0);
        }
        WM_MOUSELEAVE => {
            state.tracking_leave = false;
            state.mouse_bypass.store(false, Ordering::Relaxed);
            state.flush_pending_move(hwnd);
            state.send_mouse(
                COREWEBVIEW2_MOUSE_EVENT_KIND_LEAVE,
                COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS(0),
                0,
                POINT { x: 0, y: 0 },
            );
            return LRESULT(0);
        }
        WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN
        | WM_LBUTTONDBLCLK | WM_RBUTTONDBLCLK | WM_MBUTTONDBLCLK | WM_XBUTTONDBLCLK => {
            let pt = lparam_point(lparam);
            let vk = wparam_vkeys(wparam);
            state.pending_move = None;
            state.pending_direct = None;
            state.cancel_timer(hwnd);
            state.last_direct_pt = pt;
            state.last_move_sent = Instant::now();
            state.send_mouse(COREWEBVIEW2_MOUSE_EVENT_KIND_MOVE, vk, 0, pt);
            let (kind, data) = match msg {
                WM_LBUTTONDOWN => (COREWEBVIEW2_MOUSE_EVENT_KIND_LEFT_BUTTON_DOWN, 0),
                WM_RBUTTONDOWN => (COREWEBVIEW2_MOUSE_EVENT_KIND_RIGHT_BUTTON_DOWN, 0),
                WM_MBUTTONDOWN => (COREWEBVIEW2_MOUSE_EVENT_KIND_MIDDLE_BUTTON_DOWN, 0),
                WM_XBUTTONDOWN => (
                    COREWEBVIEW2_MOUSE_EVENT_KIND_X_BUTTON_DOWN,
                    ((wparam.0 >> 16) & 0xFFFF) as u32,
                ),
                WM_LBUTTONDBLCLK => (COREWEBVIEW2_MOUSE_EVENT_KIND_LEFT_BUTTON_DOUBLE_CLICK, 0),
                WM_RBUTTONDBLCLK => (COREWEBVIEW2_MOUSE_EVENT_KIND_RIGHT_BUTTON_DOUBLE_CLICK, 0),
                WM_MBUTTONDBLCLK => (COREWEBVIEW2_MOUSE_EVENT_KIND_MIDDLE_BUTTON_DOUBLE_CLICK, 0),
                WM_XBUTTONDBLCLK => (
                    COREWEBVIEW2_MOUSE_EVENT_KIND_X_BUTTON_DOUBLE_CLICK,
                    ((wparam.0 >> 16) & 0xFFFF) as u32,
                ),
                _ => unreachable!(),
            };
            unsafe {
                SetCapture(hwnd);
                let _ = state
                    .controller
                    .MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            }
            state.send_mouse(kind, vk, data, pt);
            return LRESULT(0);
        }
        WM_LBUTTONUP | WM_RBUTTONUP | WM_MBUTTONUP | WM_XBUTTONUP => {
            let pt = lparam_point(lparam);
            let vk = wparam_vkeys(wparam);
            state.pending_move = None;
            state.pending_direct = None;
            state.cancel_timer(hwnd);
            state.last_direct_pt = pt;
            state.last_move_sent = Instant::now();
            state.send_mouse(COREWEBVIEW2_MOUSE_EVENT_KIND_MOVE, vk, 0, pt);
            let (kind, data) = match msg {
                WM_LBUTTONUP => (COREWEBVIEW2_MOUSE_EVENT_KIND_LEFT_BUTTON_UP, 0),
                WM_RBUTTONUP => (COREWEBVIEW2_MOUSE_EVENT_KIND_RIGHT_BUTTON_UP, 0),
                WM_MBUTTONUP => (COREWEBVIEW2_MOUSE_EVENT_KIND_MIDDLE_BUTTON_UP, 0),
                WM_XBUTTONUP => (
                    COREWEBVIEW2_MOUSE_EVENT_KIND_X_BUTTON_UP,
                    ((wparam.0 >> 16) & 0xFFFF) as u32,
                ),
                _ => unreachable!(),
            };
            state.send_mouse(kind, vk, data, pt);
            let held = (wparam.0 as u32) & MK_ALL_BUTTONS;
            if held == 0 {
                unsafe {
                    let _ = ReleaseCapture();
                }
            }
            return LRESULT(0);
        }
        WM_MOUSEWHEEL | WM_MOUSEHWHEEL => {
            let mut pt = lparam_point(lparam);
            unsafe {
                let _ = ScreenToClient(hwnd, &mut pt);
            }
            let vk = wparam_vkeys(wparam);
            state.flush_pending_move(hwnd);
            let delta = ((wparam.0 >> 16) as i16 as i32) as u32;
            let kind = if msg == WM_MOUSEWHEEL {
                COREWEBVIEW2_MOUSE_EVENT_KIND_WHEEL
            } else {
                COREWEBVIEW2_MOUSE_EVENT_KIND_HORIZONTAL_WHEEL
            };
            state.send_mouse(kind, vk, delta, pt);
            return LRESULT(0);
        }
        WM_SETCURSOR => {
            if (lparam.0 & 0xFFFF) as u32 == HTCLIENT {
                let mut cur = HCURSOR::default();
                unsafe {
                    if state.comp.Cursor(&mut cur).is_ok() {
                        SetCursor(cur);
                        return LRESULT(1);
                    }
                }
            }
        }
        WM_SETFOCUS => unsafe {
            let _ = state
                .controller
                .MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
        },
        WM_ACTIVATE => {
            if (wparam.0 & 0xFFFF) as u32 != WA_INACTIVE {
                unsafe {
                    let _ = state
                        .controller
                        .MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
                }
            } else {
                state.mouse_bypass.store(false, Ordering::Relaxed);
            }
        }
        WM_SIZE => {
            let mut rect = RECT::default();
            unsafe {
                if GetClientRect(hwnd, &mut rect).is_ok() {
                    let _ = state.controller.SetBounds(rect);
                }
            }
        }
        WM_MOVE | WM_WINDOWPOSCHANGED => unsafe {
            let _ = state.controller.NotifyParentWindowPositionChanged();
        },
        WM_NCDESTROY => {
            if state.timer_armed {
                unsafe {
                    let _ = KillTimer(hwnd, TIMER_FLUSH_MOVE);
                }
            }
            unsafe {
                let _ = RemoveWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID);
                drop(Box::from_raw(ref_data as *mut SubclassState));
            }
            return unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
        }
        _ => {}
    }

    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}

fn boost_env_processes(env8: &ICoreWebView2Environment8) {
    unsafe {
        let Ok(list) = env8.GetProcessInfos() else {
            return;
        };
        let mut count = 0u32;
        if list.Count(&mut count).is_err() {
            return;
        }
        for i in 0..count {
            let Ok(info) = list.GetValueAtIndex(i) else {
                continue;
            };
            let mut kind = COREWEBVIEW2_PROCESS_KIND_BROWSER;
            let mut pid = 0i32;
            if info.Kind(&mut kind).is_ok()
                && info.ProcessId(&mut pid).is_ok()
                && pid > 0
                && matches!(
                    kind,
                    COREWEBVIEW2_PROCESS_KIND_BROWSER
                        | COREWEBVIEW2_PROCESS_KIND_RENDERER
                        | COREWEBVIEW2_PROCESS_KIND_GPU
                )
            {
                crate::boost_pid(pid as u32);
            }
        }
    }
}

pub struct CompWebView {
    _dcomp_device: IDCompositionDevice,
    _dcomp_target: IDCompositionTarget,
    _dcomp_visual: IDCompositionVisual,
    _env8: Option<ICoreWebView2Environment8>,
    _comp: ICoreWebView2CompositionController,
    controller: ICoreWebView2Controller,
    webview: ICoreWebView2,
}

impl CompWebView {
    pub fn new(
        hwnd_raw: isize,
        user_data_dir: &Path,
        browser_args: &str,
        init_script: &str,
        devtools: bool,
        mouse_bypass: Arc<AtomicBool>,
        ipc_handler: impl Fn(String) + 'static,
    ) -> Result<Self> {
        let hwnd = HWND(hwnd_raw as *mut c_void);

        let (dcomp_device, dcomp_target, dcomp_visual) = unsafe {
            let device: IDCompositionDevice = DCompositionCreateDevice(None)
                .context("DCompositionCreateDevice failed")?;
            let target = device
                .CreateTargetForHwnd(hwnd, true)
                .context("CreateTargetForHwnd failed")?;
            let visual = device.CreateVisual().context("CreateVisual failed")?;
            target.SetRoot(&visual).context("SetRoot failed")?;
            device.Commit().context("DComposition Commit failed")?;
            (device, target, visual)
        };

        let opts = CoreWebView2EnvironmentOptions::default();
        unsafe {
            opts.set_additional_browser_arguments(browser_args.to_string());
        }
        let opts_iface: ICoreWebView2EnvironmentOptions = opts.into();
        let user_data_h = HSTRING::from(user_data_dir.as_os_str());

        let (env_tx, env_rx) = mpsc::channel::<Result<ICoreWebView2Environment>>();
        let env_handler = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
            move |hr, env| {
                let res = hr
                    .and_then(|_| {
                        env.ok_or_else(|| windows::core::Error::from_win32())
                    })
                    .map_err(|e| anyhow!("WebView2 environment error: {e}"));
                let _ = env_tx.send(res);
                Ok(())
            },
        ));
        unsafe {
            CreateCoreWebView2EnvironmentWithOptions(
                PCWSTR::null(),
                PCWSTR(user_data_h.as_ptr()),
                &opts_iface,
                &env_handler,
            )
            .context("CreateCoreWebView2EnvironmentWithOptions failed")?;
        }
        let env = wait_with_pump(env_rx)
            .map_err(|e| anyhow!("wait env failed: {e}"))??;
        let env8 = env.cast::<ICoreWebView2Environment8>().ok();
        if let Some(ref e8) = env8 {
            boost_env_processes(e8);
            let proc_handler = ProcessInfosChangedEventHandler::create(Box::new(|sender, _| {
                if let Some(s) = sender
                    && let Ok(e8) = s.cast::<ICoreWebView2Environment8>()
                {
                    boost_env_processes(&e8);
                }
                Ok(())
            }));
            let mut proc_tok = std::mem::MaybeUninit::zeroed();
            unsafe {
                let _ = e8.add_ProcessInfosChanged(&proc_handler, proc_tok.as_mut_ptr());
            }
        }
        let env3: ICoreWebView2Environment3 = env
            .cast()
            .context("ICoreWebView2Environment3 unsupported")?;

        let (cc_tx, cc_rx) = mpsc::channel::<Result<ICoreWebView2CompositionController>>();
        let cc_handler = CreateCoreWebView2CompositionControllerCompletedHandler::create(Box::new(
            move |hr, cc| {
                let res = hr
                    .and_then(|_| cc.ok_or_else(|| windows::core::Error::from_win32()))
                    .map_err(|e| anyhow!("WebView2 composition controller error: {e}"));
                let _ = cc_tx.send(res);
                Ok(())
            },
        ));
        unsafe {
            env3.CreateCoreWebView2CompositionController(hwnd, &cc_handler)
                .context("CreateCoreWebView2CompositionController failed")?;
        }
        let comp = wait_with_pump(cc_rx)
            .map_err(|e| anyhow!("wait composition controller failed: {e}"))??;

        let controller: ICoreWebView2Controller = comp
            .cast()
            .context("cast to ICoreWebView2Controller failed")?;
        let webview = unsafe { controller.CoreWebView2() }.context("CoreWebView2 failed")?;

        unsafe {
            comp.SetRootVisualTarget(&dcomp_visual)
                .context("SetRootVisualTarget failed")?;
            dcomp_device.Commit().context("DComposition Commit 2 failed")?;

            if let Ok(c2) = controller.cast::<ICoreWebView2Controller2>() {
                let _ = c2.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR {
                    A: 255,
                    R: 0x22,
                    G: 0x22,
                    B: 0x22,
                });
            }

            if let Ok(settings) = webview.Settings() {
                let _ = settings.SetAreDevToolsEnabled(devtools);
                let _ = settings.SetAreDefaultContextMenusEnabled(devtools);
                let _ = settings.SetIsStatusBarEnabled(false);
                let _ = settings.SetIsZoomControlEnabled(false);
            }

            let mut rect = RECT::default();
            if GetClientRect(hwnd, &mut rect).is_ok() {
                let _ = controller.SetBounds(rect);
            }
            let _ = controller.SetIsVisible(true);
            let _ = controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
        }

        let cursor_handler = CursorChangedEventHandler::create(Box::new(move |sender, _| {
            if let Some(c) = sender {
                let mut cur = HCURSOR::default();
                unsafe {
                    if c.Cursor(&mut cur).is_ok() {
                        SetCursor(cur);
                    }
                }
            }
            Ok(())
        }));
        let mut cursor_tok = std::mem::MaybeUninit::zeroed();
        unsafe {
            let _ = comp.add_CursorChanged(&cursor_handler, cursor_tok.as_mut_ptr());
        }

        let ipc_cb = Rc::new(RefCell::new(ipc_handler));
        let msg_handler = WebMessageReceivedEventHandler::create(Box::new(
            move |_sender, args: Option<ICoreWebView2WebMessageReceivedEventArgs>| {
                let Some(args) = args else {
                    return Ok(());
                };
                let mut raw = PWSTR::null();
                if unsafe { args.TryGetWebMessageAsString(&mut raw) }.is_ok() && !raw.is_null() {
                    let s = unsafe {
                        let out = raw.to_string().unwrap_or_default();
                        CoTaskMemFree(Some(raw.0.cast::<c_void>()));
                        out
                    };
                    (ipc_cb.borrow())(s);
                }
                Ok(())
            },
        ));
        let mut msg_tok = std::mem::MaybeUninit::zeroed();
        unsafe {
            let _ = webview.add_WebMessageReceived(&msg_handler, msg_tok.as_mut_ptr());
        }

        let full_script = format!(
            "window.ipc={{postMessage:function(m){{try{{window.chrome.webview.postMessage(m)}}catch(_){{}}}}}};\n{init_script}"
        );
        let script_h = HSTRING::from(full_script);
        let (sc_tx, sc_rx) = mpsc::channel::<()>();
        let sc_handler = AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(Box::new(
            move |_, _| {
                let _ = sc_tx.send(());
                Ok(())
            },
        ));
        unsafe {
            webview
                .AddScriptToExecuteOnDocumentCreated(PCWSTR(script_h.as_ptr()), &sc_handler)
                .context("AddScriptToExecuteOnDocumentCreated failed")?;
        }
        let _ = wait_with_pump(sc_rx);

        let sub_state = Box::new(SubclassState {
            comp: comp.clone(),
            controller: controller.clone(),
            webview: webview.clone(),
            mouse_bypass,
            last_move_sent: Instant::now() - MOVE_THROTTLE,
            last_direct_pt: POINT { x: 0, y: 0 },
            last_direct_dir: (0.0, 0.0),
            pending_move: None,
            pending_direct: None,
            timer_armed: false,
            tracking_leave: false,
        });
        let sub_ptr = Box::into_raw(sub_state) as usize;
        unsafe {
            if !SetWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID, sub_ptr).as_bool() {
                drop(Box::from_raw(sub_ptr as *mut SubclassState));
                return Err(anyhow!("SetWindowSubclass failed"));
            }
        }

        if let Some(ref e8) = env8 {
            boost_env_processes(e8);
        }

        Ok(Self {
            _dcomp_device: dcomp_device,
            _dcomp_target: dcomp_target,
            _dcomp_visual: dcomp_visual,
            _env8: env8,
            _comp: comp,
            controller,
            webview,
        })
    }

    pub fn core(&self) -> &ICoreWebView2 {
        &self.webview
    }

    pub fn post_message(&self, msg: &str) {
        let h = HSTRING::from(msg);
        unsafe {
            let _ = self.webview.PostWebMessageAsString(PCWSTR(h.as_ptr()));
        }
    }

    pub fn navigate(&self, url: &str) -> Result<()> {
        let u = HSTRING::from(url);
        unsafe {
            self.webview
                .Navigate(PCWSTR(u.as_ptr()))
                .context("WebView2 Navigate failed")
        }
    }

    pub fn resize(&self, width: i32, height: i32) {
        unsafe {
            let _ = self.controller.SetBounds(RECT {
                left: 0,
                top: 0,
                right: width,
                bottom: height,
            });
        }
    }
}
