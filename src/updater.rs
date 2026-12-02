#![cfg(target_os = "windows")]

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use windows::Win32::Networking::WinHttp::{
    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_ADDREQ_FLAG_ADD, WINHTTP_FLAG_SECURE,
    WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE, WinHttpAddRequestHeaders,
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable,
    WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest,
    WinHttpSetTimeouts,
};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use windows::core::{HSTRING, PCWSTR};

#[derive(Clone, Debug)]
pub struct UpdateInfo {
    pub version: String,
    pub url: String,
    pub download_url: Option<String>,
}

static LATEST: OnceLock<Mutex<Option<UpdateInfo>>> = OnceLock::new();
static INSTALLING: AtomicBool = AtomicBool::new(false);

fn parse_semver(s: &str) -> Option<(u32, u32, u32)> {
    let clean = s.trim().trim_start_matches(['v', 'V']);
    let core = clean.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let maj = parts.next()?.parse().ok()?;
    let min = parts.next().unwrap_or("0").parse().ok()?;
    let pat = parts.next().unwrap_or("0").parse().ok()?;
    Some((maj, min, pat))
}

fn is_newer(remote: &str, local: &str) -> bool {
    match (parse_semver(remote), parse_semver(local)) {
        (Some(r), Some(l)) => r > l,
        _ => false,
    }
}

fn fetch_latest_release() -> Option<UpdateInfo> {
    unsafe {
        let ua = HSTRING::from(format!("CentClient/{}", env!("CARGO_PKG_VERSION")));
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
        let _ = WinHttpSetTimeouts(session, 4000, 4000, 4000, 5000);

        let host = HSTRING::from("api.github.com");
        let conn = WinHttpConnect(session, PCWSTR(host.as_ptr()), 443, 0);
        if conn.is_null() {
            let _ = WinHttpCloseHandle(session);
            return None;
        }

        let verb = HSTRING::from("GET");
        let path = HSTRING::from("/repos/4xo0/CentClient/releases/latest");
        let req = WinHttpOpenRequest(
            conn,
            PCWSTR(verb.as_ptr()),
            PCWSTR(path.as_ptr()),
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

        let accept = HSTRING::from("Accept: application/vnd.github+json\r\n");
        let _ = WinHttpAddRequestHeaders(
            req,
            std::slice::from_raw_parts(accept.as_ptr(), accept.len()),
            WINHTTP_ADDREQ_FLAG_ADD,
        );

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

        let mut body = Vec::new();
        if status == 200 {
            loop {
                let mut avail: u32 = 0;
                if WinHttpQueryDataAvailable(req, &mut avail).is_err() || avail == 0 {
                    break;
                }
                if body.len() + avail as usize > 262_144 {
                    break;
                }
                let start = body.len();
                body.resize(start + avail as usize, 0);
                let mut read: u32 = 0;
                if WinHttpReadData(
                    req,
                    body[start..].as_mut_ptr().cast::<c_void>(),
                    avail,
                    &mut read,
                )
                .is_err()
                {
                    break;
                }
                body.truncate(start + read as usize);
                if read == 0 {
                    break;
                }
            }
        }

        let _ = WinHttpCloseHandle(req);
        let _ = WinHttpCloseHandle(conn);
        let _ = WinHttpCloseHandle(session);

        if status != 200 || body.is_empty() {
            return None;
        }

        let val: serde_json::Value = serde_json::from_slice(&body).ok()?;
        let tag = val.get("tag_name")?.as_str()?.trim();
        let url = val.get("html_url")?.as_str()?.trim();
        if !url.starts_with("https://github.com/4xo0/CentClient/") {
            return None;
        }
        if !is_newer(tag, env!("CARGO_PKG_VERSION")) {
            return None;
        }
        let download_url = val
            .get("assets")
            .and_then(|a| a.as_array())
            .and_then(|arr| {
                arr.iter().find_map(|item| {
                    let name = item.get("name")?.as_str()?;
                    let dl = item.get("browser_download_url")?.as_str()?.trim();
                    if name.to_ascii_lowercase().ends_with(".exe")
                        && dl.starts_with("https://github.com/4xo0/CentClient/")
                    {
                        Some(dl.to_string())
                    } else {
                        None
                    }
                })
            });

        Some(UpdateInfo {
            version: tag.trim_start_matches(['v', 'V']).to_string(),
            url: url.to_string(),
            download_url,
        })
    }
}

fn download_https_bytes(url: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    let rest = url
        .strip_prefix("https://")
        .ok_or_else(|| "invalid url".to_string())?;
    let (host, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    unsafe {
        let ua = HSTRING::from(format!("CentClient/{}", env!("CARGO_PKG_VERSION")));
        let session = WinHttpOpen(
            PCWSTR(ua.as_ptr()),
            WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        );
        if session.is_null() {
            return Err("WinHttpOpen failed".into());
        }
        let _ = WinHttpSetTimeouts(session, 8000, 8000, 15000, 30000);

        let host_h = HSTRING::from(host);
        let conn = WinHttpConnect(session, PCWSTR(host_h.as_ptr()), 443, 0);
        if conn.is_null() {
            let _ = WinHttpCloseHandle(session);
            return Err("WinHttpConnect failed".into());
        }

        let verb = HSTRING::from("GET");
        let path_h = HSTRING::from(path);
        let req = WinHttpOpenRequest(
            conn,
            PCWSTR(verb.as_ptr()),
            PCWSTR(path_h.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            std::ptr::null(),
            WINHTTP_FLAG_SECURE,
        );
        if req.is_null() {
            let _ = WinHttpCloseHandle(conn);
            let _ = WinHttpCloseHandle(session);
            return Err("WinHttpOpenRequest failed".into());
        }

        let ok = WinHttpSendRequest(req, None, None, 0, 0, 0).is_ok()
            && WinHttpReceiveResponse(req, std::ptr::null_mut()).is_ok();
        if !ok {
            let _ = WinHttpCloseHandle(req);
            let _ = WinHttpCloseHandle(conn);
            let _ = WinHttpCloseHandle(session);
            return Err("request failed".into());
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

        let mut body = Vec::new();
        if status == 200 {
            loop {
                let mut avail: u32 = 0;
                if WinHttpQueryDataAvailable(req, &mut avail).is_err() || avail == 0 {
                    break;
                }
                if body.len() + avail as usize > max_bytes {
                    let _ = WinHttpCloseHandle(req);
                    let _ = WinHttpCloseHandle(conn);
                    let _ = WinHttpCloseHandle(session);
                    return Err("file too large".into());
                }
                let start = body.len();
                body.resize(start + avail as usize, 0);
                let mut read: u32 = 0;
                if WinHttpReadData(
                    req,
                    body[start..].as_mut_ptr().cast::<c_void>(),
                    avail,
                    &mut read,
                )
                .is_err()
                {
                    break;
                }
                body.truncate(start + read as usize);
                if read == 0 {
                    break;
                }
            }
        }

        let _ = WinHttpCloseHandle(req);
        let _ = WinHttpCloseHandle(conn);
        let _ = WinHttpCloseHandle(session);

        if status != 200 {
            return Err(format!("HTTP {status}"));
        }
        Ok(body)
    }
}

pub fn cleanup_old_exe() {
    if let Ok(cur) = std::env::current_exe() {
        let old = cur.with_extension("exe.old");
        let _ = std::fs::remove_file(old);
        let partial = cur.with_extension("exe.new");
        let _ = std::fs::remove_file(partial);
    }
}

pub fn check_async(on_found: impl FnOnce(UpdateInfo) + Send + 'static) {
    let _ = LATEST.get_or_init(|| Mutex::new(None));
    std::thread::spawn(move || {
        if let Some(info) = fetch_latest_release() {
            if let Some(lock) = LATEST.get()
                && let Ok(mut guard) = lock.lock()
            {
                *guard = Some(info.clone());
            }
            on_found(info);
        }
    });
}

pub fn latest() -> Option<UpdateInfo> {
    LATEST.get()?.lock().ok()?.clone()
}

pub fn install_update_async(
    on_status: impl Fn(String) + Send + 'static,
    on_relaunch: impl FnOnce() + Send + 'static,
) {
    let Some(info) = latest() else {
        return;
    };
    let Some(dl_url) = info.download_url else {
        open_release_url(&info.url);
        return;
    };
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        on_status("up:downloading".to_string());
        let res = (|| -> Result<(), String> {
            let bytes = download_https_bytes(&dl_url, 50_000_000)?;
            if bytes.len() < 200_000 || !bytes.starts_with(b"MZ") {
                return Err("invalid binary".into());
            }
            let cur = std::env::current_exe().map_err(|e| e.to_string())?;
            let new_path = cur.with_extension("exe.new");
            let old_path = cur.with_extension("exe.old");
            std::fs::write(&new_path, &bytes).map_err(|e| e.to_string())?;
            let _ = std::fs::remove_file(&old_path);
            std::fs::rename(&cur, &old_path).map_err(|e| {
                let _ = std::fs::remove_file(&new_path);
                e.to_string()
            })?;
            if let Err(e) = std::fs::rename(&new_path, &cur) {
                let _ = std::fs::rename(&old_path, &cur);
                let _ = std::fs::remove_file(&new_path);
                return Err(e.to_string());
            }
            std::process::Command::new(&cur)
                .spawn()
                .map_err(|e| e.to_string())?;
            Ok(())
        })();
        match res {
            Ok(()) => {
                on_status("up:relaunching".to_string());
                on_relaunch();
            }
            Err(err) => {
                INSTALLING.store(false, Ordering::SeqCst);
                on_status(format!("up:error:{err}"));
            }
        }
    });
}

pub fn open_release_url(url: &str) {
    if !url.starts_with("https://github.com/4xo0/CentClient/") {
        return;
    }
    let op = HSTRING::from("open");
    let target = HSTRING::from(url);
    unsafe {
        let _ = ShellExecuteW(
            None,
            PCWSTR(op.as_ptr()),
            PCWSTR(target.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        );
    }
}
