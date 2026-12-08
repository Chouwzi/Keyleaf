//! Desktop app-data path resolution and Windows live runtime bootstrap.
//!
//! Pure safe Rust (zero `unsafe` code). Validates that the data directory, audio directory,
//! and database file path are absolute, free of `..` traversal components, and are NOT symlinks
//! or NTFS reparse points/junctions. On Unix targets, creates data directories with mode `0700`.

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use desktop_core::StorageError;
use thiserror::Error;

use crate::local_audio_io::{AudioIoError, is_symlink_or_reparse_point};

/// Canonical SQLite notebook database filename inside `DesktopDataPaths::data_dir`.
pub const DATABASE_FILENAME: &str = "keyleaf.db";
/// Canonical local audio subdirectory name inside `DesktopDataPaths::data_dir`.
pub const AUDIO_SUBDIR_NAME: &str = "audio";
/// Application directory name under `%LOCALAPPDATA%` (Windows) and `Application Support` (macOS).
pub const APP_DIR_NAME: &str = "Keyleaf";
/// Lowercase application directory name under `$XDG_DATA_HOME` / `~/.local/share` (Linux/Unix).
pub const APP_DIR_NAME_LINUX: &str = "keyleaf";

pub const MSG_DATA_DIR_UNAVAILABLE: &str =
    "Could not open the local Keyleaf data folder on this device.";

#[derive(Debug, Error)]
pub enum AppStorageError {
    #[error("could not resolve default platform application data directory")]
    BaseDirUnavailable,
    #[error("application data directory path must be absolute without parent traversal")]
    InvalidDataPath,
    #[error("refused to use symlink or reparse point for application data storage")]
    SymlinkRejected,
    #[error("application data path exists but is not a directory")]
    NotADirectory,
    #[error("I/O error: {0}")]
    Io(#[from] io::Error),
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("audio server error: {0}")]
    AudioIo(#[from] AudioIoError),
}

impl AppStorageError {
    pub const fn user_message(&self) -> &'static str {
        MSG_DATA_DIR_UNAVAILABLE
    }
}

/// Resolved local paths for Keyleaf Desktop persistence (`keyleaf.db` + `audio/`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopDataPaths {
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    pub audio_dir: PathBuf,
}

impl DesktopDataPaths {
    /// Builds [`DesktopDataPaths`] rooted directly at `data_dir` after checking that `data_dir`
    /// is absolute and contains no `..` (`Component::ParentDir`) components.
    pub fn from_data_dir(data_dir: impl Into<PathBuf>) -> Result<Self, AppStorageError> {
        let dir = data_dir.into();
        if !is_clean_absolute_path(&dir) {
            return Err(AppStorageError::InvalidDataPath);
        }
        let db_path = dir.join(DATABASE_FILENAME);
        let audio_dir = dir.join(AUDIO_SUBDIR_NAME);
        Ok(Self {
            data_dir: dir,
            db_path,
            audio_dir,
        })
    }

    /// Resolves the platform-standard per-user local data directory WITHOUT creating it:
    /// - Windows: `%LOCALAPPDATA%\Keyleaf`
    /// - macOS: `$HOME/Library/Application Support/Keyleaf`
    /// - Linux / other Unix: `$XDG_DATA_HOME/keyleaf` (when absolute) or `$HOME/.local/share/keyleaf`
    pub fn resolve_default() -> Result<Self, AppStorageError> {
        #[cfg(target_os = "windows")]
        {
            let base = std::env::var_os("LOCALAPPDATA")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .ok_or(AppStorageError::BaseDirUnavailable)?;
            if !is_clean_absolute_path(&base) {
                return Err(AppStorageError::InvalidDataPath);
            }
            Self::from_data_dir(base.join(APP_DIR_NAME))
        }

        #[cfg(target_os = "macos")]
        {
            let home = std::env::var_os("HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .ok_or(AppStorageError::BaseDirUnavailable)?;
            if !is_clean_absolute_path(&home) {
                return Err(AppStorageError::InvalidDataPath);
            }
            Self::from_data_dir(
                home.join("Library")
                    .join("Application Support")
                    .join(APP_DIR_NAME),
            )
        }

        #[cfg(all(unix, not(target_os = "macos")))]
        {
            if let Some(xdg) = std::env::var_os("XDG_DATA_HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                && is_clean_absolute_path(&xdg)
            {
                return Self::from_data_dir(xdg.join(APP_DIR_NAME_LINUX));
            }
            let home = std::env::var_os("HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .ok_or(AppStorageError::BaseDirUnavailable)?;
            if !is_clean_absolute_path(&home) {
                return Err(AppStorageError::InvalidDataPath);
            }
            Self::from_data_dir(home.join(".local").join("share").join(APP_DIR_NAME_LINUX))
        }
    }

    /// Creates `data_dir` and `audio_dir` if missing, rejects symlinks/reparse points on
    /// `data_dir`, `audio_dir`, and existing `db_path`, checks canonical containment, and sets
    /// `0700` permissions on Unix.
    pub fn ensure_initialized(&self) -> Result<(), AppStorageError> {
        if !is_clean_absolute_path(&self.data_dir)
            || !is_clean_absolute_path(&self.audio_dir)
            || !is_clean_absolute_path(&self.db_path)
            || self.audio_dir.parent() != Some(self.data_dir.as_path())
            || self.db_path.parent() != Some(self.data_dir.as_path())
        {
            return Err(AppStorageError::InvalidDataPath);
        }

        ensure_real_directory(&self.data_dir)?;
        ensure_real_directory(&self.audio_dir)?;

        let canon_data = fs::canonicalize(&self.data_dir)?;
        let canon_audio = fs::canonicalize(&self.audio_dir)?;
        if canon_audio.parent() != Some(canon_data.as_path())
            || !canon_audio.starts_with(&canon_data)
        {
            return Err(AppStorageError::SymlinkRejected);
        }

        if let Ok(db_meta) = fs::symlink_metadata(&self.db_path) {
            if is_symlink_or_reparse_point(&db_meta) {
                return Err(AppStorageError::SymlinkRejected);
            }
            if !db_meta.file_type().is_file() {
                return Err(AppStorageError::InvalidDataPath);
            }
            let canon_db = fs::canonicalize(&self.db_path)?;
            if canon_db.parent() != Some(canon_data.as_path()) || !canon_db.starts_with(&canon_data)
            {
                return Err(AppStorageError::SymlinkRejected);
            }
        }

        Ok(())
    }

    /// Convenience helper resolving default paths and initializing directories immediately.
    pub fn resolve_and_ensure_default() -> Result<Self, AppStorageError> {
        let paths = Self::resolve_default()?;
        paths.ensure_initialized()?;
        Ok(paths)
    }
}

fn is_clean_absolute_path(path: &Path) -> bool {
    if !path.is_absolute() || path.as_os_str().is_empty() {
        return false;
    }
    if path
        .to_string_lossy()
        .bytes()
        .any(|b| b == 0 || b == b'\r' || b == b'\n')
    {
        return false;
    }
    !path.components().any(|c| matches!(c, Component::ParentDir))
}

fn ensure_real_directory(dir: &Path) -> Result<(), AppStorageError> {
    if let Ok(existing) = fs::symlink_metadata(dir) {
        if is_symlink_or_reparse_point(&existing) {
            return Err(AppStorageError::SymlinkRejected);
        }
        if !existing.file_type().is_dir() {
            return Err(AppStorageError::NotADirectory);
        }
    } else {
        fs::create_dir_all(dir)?;
    }

    let post_meta = fs::symlink_metadata(dir)?;
    if is_symlink_or_reparse_point(&post_meta) {
        return Err(AppStorageError::SymlinkRejected);
    }
    if !post_meta.file_type().is_dir() {
        return Err(AppStorageError::NotADirectory);
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }

    Ok(())
}

/// Assembled production Windows desktop runtime bundle ready for Tauri `main.rs`.
#[cfg(target_os = "windows")]
pub struct WindowsLiveRuntime<E: crate::commands::MainWindowEmitter> {
    runtime: crate::commands::DesktopAppRuntime<
        crate::keychain::KeychainSecretStore<crate::keychain_windows::WindowsCredentialStore>,
        crate::windows_wasapi::WindowsWasapiPort<crate::windows_wasapi_live::LiveWasapiBackend>,
        E,
    >,
    audio_server: crate::local_audio_io::LoopbackAudioServer,
    ai_client: crate::ai_client::DesktopAiClient,
    paths: DesktopDataPaths,
}

#[cfg(target_os = "windows")]
impl<E: crate::commands::MainWindowEmitter> WindowsLiveRuntime<E> {
    pub fn runtime(
        &self,
    ) -> &crate::commands::DesktopAppRuntime<
        crate::keychain::KeychainSecretStore<crate::keychain_windows::WindowsCredentialStore>,
        crate::windows_wasapi::WindowsWasapiPort<crate::windows_wasapi_live::LiveWasapiBackend>,
        E,
    > {
        &self.runtime
    }

    pub fn runtime_mut(
        &mut self,
    ) -> &mut crate::commands::DesktopAppRuntime<
        crate::keychain::KeychainSecretStore<crate::keychain_windows::WindowsCredentialStore>,
        crate::windows_wasapi::WindowsWasapiPort<crate::windows_wasapi_live::LiveWasapiBackend>,
        E,
    > {
        &mut self.runtime
    }

    pub fn audio_server(&self) -> &crate::local_audio_io::LoopbackAudioServer {
        &self.audio_server
    }

    pub fn ai_client(&self) -> &crate::ai_client::DesktopAiClient {
        &self.ai_client
    }

    pub fn paths(&self) -> &DesktopDataPaths {
        &self.paths
    }
}

/// Bootstraps the live Windows desktop runtime wiring SQLite storage, Windows Credential Manager,
/// live WASAPI capture, the authenticated loopback audio Range server, and `DesktopAiClient`.
///
/// Cloud sync stays strictly disabled (`cloud_sync: false`).
#[cfg(target_os = "windows")]
pub fn build_windows_live_runtime<E: crate::commands::MainWindowEmitter>(
    paths: DesktopDataPaths,
    emitter: E,
) -> Result<WindowsLiveRuntime<E>, AppStorageError> {
    paths.ensure_initialized()?;

    let storage = desktop_core::StorageSyncEngine::open(&paths.db_path)?;
    let vault = desktop_core::CredentialVault::new(crate::keychain::KeychainSecretStore::new(
        crate::keychain_windows::WindowsCredentialStore::new(),
    ));
    let wasapi_port = crate::windows_wasapi::WindowsWasapiPort::new(
        crate::windows_wasapi_live::LiveWasapiBackend::new(),
    );
    let ai_client = crate::ai_client::DesktopAiClient::new();
    let capabilities = desktop_core::HostCapabilities {
        cloud_sync: false,
        byok_mode: true,
        assistant_available: true,
    };

    let router = desktop_core::HostLinkRouter::new(storage, vault, wasapi_port)
        .with_capabilities(capabilities);
    let runtime =
        crate::commands::DesktopAppRuntime::new(router, emitter).with_ai_client(ai_client.clone());
    let audio_server = crate::local_audio_io::LoopbackAudioServer::start(&paths.audio_dir)?;

    Ok(WindowsLiveRuntime {
        runtime,
        audio_server,
        ai_client,
        paths,
    })
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static DIR_SEQ: AtomicU64 = AtomicU64::new(0);

    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new(name: &str) -> Self {
            let seq = DIR_SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "keyleaf_storage_{name}_{}_{seq}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp root");
            Self(path)
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn resolves_default_paths_and_initializes_isolated_data_dir() {
        let default_paths = DesktopDataPaths::resolve_default().expect("resolve default paths");
        assert!(default_paths.data_dir.is_absolute());
        assert_eq!(
            default_paths.db_path.file_name().and_then(|s| s.to_str()),
            Some(DATABASE_FILENAME)
        );
        assert_eq!(
            default_paths.audio_dir.file_name().and_then(|s| s.to_str()),
            Some(AUDIO_SUBDIR_NAME)
        );
        #[cfg(target_os = "windows")]
        assert_eq!(
            default_paths.data_dir.file_name().and_then(|s| s.to_str()),
            Some(APP_DIR_NAME)
        );

        let root = TempRoot::new("init");
        let custom = DesktopDataPaths::from_data_dir(root.0.join("Keyleaf")).expect("valid path");
        custom.ensure_initialized().expect("initialize");
        assert!(custom.data_dir.is_dir());
        assert!(custom.audio_dir.is_dir());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&custom.data_dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700);
            let audio_mode = fs::metadata(&custom.audio_dir)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(audio_mode, 0o700);
        }
    }

    #[test]
    fn rejects_relative_traversal_file_collision_and_symlink_data_dirs() {
        assert!(matches!(
            DesktopDataPaths::from_data_dir("relative/Keyleaf"),
            Err(AppStorageError::InvalidDataPath)
        ));
        let root = TempRoot::new("bad");
        assert!(matches!(
            DesktopDataPaths::from_data_dir(root.0.join("a").join("..").join("b")),
            Err(AppStorageError::InvalidDataPath)
        ));

        // Manually constructed paths with audio_dir outside data_dir must fail BEFORE creating dirs
        let escaped_audio = root.0.join("escaped_audio");
        let forged_paths = DesktopDataPaths {
            data_dir: root.0.join("data_ok"),
            db_path: root.0.join("data_ok").join(DATABASE_FILENAME),
            audio_dir: escaped_audio.clone(),
        };
        assert!(matches!(
            forged_paths.ensure_initialized(),
            Err(AppStorageError::InvalidDataPath)
        ));
        assert!(!escaped_audio.exists());

        // Regular file where directory is expected fails closed
        let file_collision = root.0.join("not_a_dir");
        fs::write(&file_collision, b"file").expect("write file");
        let bad_paths = DesktopDataPaths::from_data_dir(&file_collision).expect("abs path");
        assert!(matches!(
            bad_paths.ensure_initialized(),
            Err(AppStorageError::NotADirectory)
        ));

        // Symlinked data_dir rejected when OS allows creating directory symlinks
        let real_target = root.0.join("real_target");
        fs::create_dir_all(&real_target).expect("create real target");
        let sym_dir = root.0.join("sym_data");
        #[cfg(unix)]
        let sym_res = std::os::unix::fs::symlink(&real_target, &sym_dir);
        #[cfg(windows)]
        let sym_res = std::os::windows::fs::symlink_dir(&real_target, &sym_dir);
        if sym_res.is_ok() {
            let sym_paths = DesktopDataPaths::from_data_dir(&sym_dir).expect("abs path");
            assert!(matches!(
                sym_paths.ensure_initialized(),
                Err(AppStorageError::SymlinkRejected)
            ));
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn build_windows_live_runtime_wires_all_components_with_cloud_off() {
        let root = TempRoot::new("win_live");
        let paths = DesktopDataPaths::from_data_dir(root.0.join("Keyleaf")).expect("paths");
        let mut live =
            build_windows_live_runtime(paths, crate::commands::RecordingMainWindowEmitter::new())
                .expect("bootstrap live runtime");

        assert!(live.paths().db_path.is_file());
        assert!(live.paths().audio_dir.is_dir());
        assert!(live.audio_server().port() > 0);

        let vault_proj = live.runtime().router().build_vault_projection();
        assert!(!vault_proj.capabilities.cloud_sync);
        assert!(vault_proj.capabilities.byok_mode);
        assert!(vault_proj.capabilities.assistant_available);

        let reply = live.runtime_mut().handle_host_intent(
            crate::commands::MAIN_WINDOW_LABEL,
            r#"{"frame":"intent_req","intentId":"op_boot_1","domain":"notebook","op":"notebook.ready","payload":{}}"#,
        );
        assert!(reply.contains("\"ok\":true"));
        assert_eq!(live.runtime().emitter().frames().len(), 4);
    }
}
