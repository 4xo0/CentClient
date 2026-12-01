use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct TightConfig {
    pub angle_backend: String,
    pub uncapped_fps: bool,
    pub raw_mouse_events: bool,
    pub disable_throttling: bool,
    pub webgl2_shim: bool,
    pub pred_fixes: bool,
    pub show_hud: bool,
    pub fullscreen: bool,
}

impl Default for TightConfig {
    fn default() -> Self {
        Self {
            angle_backend: "d3d11".to_string(),
            uncapped_fps: true,
            raw_mouse_events: true,
            disable_throttling: true,
            webgl2_shim: true,
            pred_fixes: true,
            show_hud: true,
            fullscreen: false,
        }
    }
}

impl TightConfig {
    pub fn app_data_dir() -> PathBuf {
        std::env::var("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("."))
            .join("TightClient")
    }

    pub fn config_path() -> PathBuf {
        Self::app_data_dir().join("config.json")
    }

    pub fn load() -> Self {
        std::fs::read_to_string(Self::config_path())
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn save(&self) -> anyhow::Result<()> {
        std::fs::create_dir_all(Self::app_data_dir())?;
        std::fs::write(Self::config_path(), serde_json::to_string_pretty(self)?)?;
        Ok(())
    }
}
