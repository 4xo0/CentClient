#![cfg(target_os = "windows")]

use std::ffi::c_void;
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
}

static LATEST: OnceLock<Mutex<Option<UpdateInfo>>> = OnceLock::new();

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
        Some(UpdateInfo {
            version: tag.trim_start_matches(['v', 'V']).to_string(),
            url: url.to_string(),
        })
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
