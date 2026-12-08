//! Windows Credential Manager backend implementing [`crate::keychain::OsSecretStore`].
//!
//! Uses Win32 `CredWriteW`, `CredReadW`, `CredDeleteW`, and `CredFree` with
//! `CRED_TYPE_GENERIC` and `CRED_PERSIST_LOCAL_MACHINE`.
//!
//! Security & FFI invariants:
//! - Rejects empty/NUL-containing/oversized target names and empty/NUL-containing/oversized
//!   secret blobs (`> CRED_MAX_CREDENTIAL_BLOB_SIZE` = `2560` bytes) fail-closed before calling Win32.
//! - Wraps returned `PCREDENTIALW` in an RAII [`CredentialGuard`] so `CredFree` is ALWAYS executed
//!   (even on invalid UTF-8, embedded NUL, oversized payloads, or unwind).
//! - Stores all temporary secret byte buffers inside `zeroize::Zeroizing<Vec<u8>>` so they are
//!   wiped from memory immediately on drop.
//! - Redacts all sensitive state in `Debug` and error messages.

use std::fmt;
use std::ptr;

use windows::Win32::Foundation::{
    ERROR_ACCESS_DENIED, ERROR_NO_SUCH_LOGON_SESSION, ERROR_NOT_FOUND, WIN32_ERROR,
};
use windows::Win32::Security::Credentials::{
    CRED_FLAGS, CRED_MAX_CREDENTIAL_BLOB_SIZE, CRED_MAX_GENERIC_TARGET_NAME_LENGTH,
    CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW, CredDeleteW, CredFree, CredReadW,
    CredWriteW,
};
use windows_core::{PCWSTR, PWSTR};
use zeroize::Zeroizing;

use crate::keychain::{CredentialTarget, KeychainError, OsSecretStore};

/// Hard cap matching Win32 `CRED_MAX_CREDENTIAL_BLOB_SIZE` (`5 * 512 = 2560` bytes).
pub const WINDOWS_MAX_CREDENTIAL_BLOB_BYTES: usize = CRED_MAX_CREDENTIAL_BLOB_SIZE as usize;

/// Conservative cap on UTF-16 code units (including NUL terminator) for Keyleaf target names.
/// Strictly smaller than `CRED_MAX_GENERIC_TARGET_NAME_LENGTH` (`32767`).
const MAX_TARGET_NAME_UTF16_UNITS: usize = 300;

const _: () = assert!(WINDOWS_MAX_CREDENTIAL_BLOB_BYTES == 2560);
const _: () = assert!(MAX_TARGET_NAME_UTF16_UNITS <= CRED_MAX_GENERIC_TARGET_NAME_LENGTH as usize);

/// RAII wrapper ensuring Win32 `CredFree` is always invoked on non-null `PCREDENTIALW`.
struct CredentialGuard {
    ptr: *mut CREDENTIALW,
}

impl CredentialGuard {
    #[allow(unsafe_code)]
    fn as_ref(&self) -> Option<&CREDENTIALW> {
        if self.ptr.is_null() {
            None
        } else {
            // SAFETY: `self.ptr` was written by a successful `CredReadW` call and remains valid,
            // properly aligned, and uniquely owned by this guard until `CredFree` runs in `Drop`.
            Some(unsafe { &*self.ptr })
        }
    }
}

impl Drop for CredentialGuard {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            // SAFETY: `self.ptr` was allocated by Win32 `CredReadW` and has not been freed yet.
            // Nulling the pointer afterwards guarantees `CredFree` is called at most once.
            unsafe {
                CredFree(self.ptr.cast());
            }
            self.ptr = ptr::null_mut();
        }
    }
}

/// Production Windows Credential Manager [`OsSecretStore`].
#[derive(Default, Clone, Copy)]
pub struct WindowsCredentialStore;

impl WindowsCredentialStore {
    pub const fn new() -> Self {
        Self
    }
}

impl fmt::Debug for WindowsCredentialStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WindowsCredentialStore")
            .field("type", &"CRED_TYPE_GENERIC")
            .field("persist", &"CRED_PERSIST_LOCAL_MACHINE")
            .finish()
    }
}

/// Validates and encodes a [`CredentialTarget`] into a NUL-terminated UTF-16 Win32 target name.
pub fn encode_windows_target_name(target: &CredentialTarget) -> Result<Vec<u16>, KeychainError> {
    let raw = format!("{}/{}", target.service(), target.account());
    encode_windows_target_name_raw(&raw)
}

fn encode_windows_target_name_raw(raw: &str) -> Result<Vec<u16>, KeychainError> {
    if raw.is_empty() || raw.bytes().any(|b| b == 0 || b < 0x20 || b == 0x7f) {
        return Err(KeychainError::InvalidAccountKey);
    }
    let mut wide: Vec<u16> = raw.encode_utf16().collect();
    // Account for the trailing NUL code unit in the length ceiling.
    if wide.is_empty()
        || wide.contains(&0)
        || wide.len().saturating_add(1) > MAX_TARGET_NAME_UTF16_UNITS
    {
        return Err(KeychainError::InvalidAccountKey);
    }
    wide.push(0);
    Ok(wide)
}

/// Validates a secret value prior to `CredWriteW`, copying it into a [`Zeroizing`] byte buffer.
fn prepare_secret_blob(secret: &str) -> Result<Zeroizing<Vec<u8>>, KeychainError> {
    let bytes = secret.as_bytes();
    if secret.trim().is_empty()
        || bytes.contains(&0)
        || bytes.len() > WINDOWS_MAX_CREDENTIAL_BLOB_BYTES
    {
        return Err(KeychainError::InvalidSecretValue);
    }
    Ok(Zeroizing::new(bytes.to_vec()))
}

fn map_win32_error(err: &windows_core::Error, operation: &str) -> KeychainError {
    if let Some(code) = WIN32_ERROR::from_error(err)
        && (code == ERROR_ACCESS_DENIED || code == ERROR_NO_SUCH_LOGON_SESSION)
    {
        return KeychainError::AuthenticationDenied;
    }
    KeychainError::BackendUnavailable(format!("Windows Credential Manager {operation} failed"))
}

fn is_not_found_error(err: &windows_core::Error) -> bool {
    WIN32_ERROR::from_error(err) == Some(ERROR_NOT_FOUND)
}

impl OsSecretStore for WindowsCredentialStore {
    #[allow(unsafe_code)]
    fn read_secret(&self, target: &CredentialTarget) -> Result<Option<String>, KeychainError> {
        let target_w = encode_windows_target_name(target)?;
        let mut raw_ptr: *mut CREDENTIALW = ptr::null_mut();

        // SAFETY: `target_w` is NUL-terminated UTF-16 valid for the duration of the call;
        // `raw_ptr` is a valid aligned out-pointer written exclusively by `CredReadW` on success.
        let read_res = unsafe {
            CredReadW(
                PCWSTR(target_w.as_ptr()),
                CRED_TYPE_GENERIC,
                None,
                &mut raw_ptr,
            )
        };
        if let Err(err) = read_res {
            if is_not_found_error(&err) {
                return Ok(None);
            }
            return Err(map_win32_error(&err, "read"));
        }

        // Guard owns `raw_ptr` immediately so `CredFree` runs on EVERY subsequent return path.
        let guard = CredentialGuard { ptr: raw_ptr };
        let Some(cred) = guard.as_ref() else {
            return Err(KeychainError::CorruptedEncoding);
        };

        let blob_len = cred.CredentialBlobSize as usize;
        if blob_len == 0
            || blob_len > WINDOWS_MAX_CREDENTIAL_BLOB_BYTES
            || cred.CredentialBlob.is_null()
        {
            return Err(KeychainError::CorruptedEncoding);
        }

        // SAFETY: `cred.CredentialBlob` is non-null and `CredReadW` guarantees at least
        // `CredentialBlobSize` readable bytes live for the lifetime of `guard`.
        let blob_slice = unsafe { std::slice::from_raw_parts(cred.CredentialBlob, blob_len) };
        let temp_buf = Zeroizing::new(blob_slice.to_vec());

        if temp_buf.contains(&0) {
            return Err(KeychainError::CorruptedEncoding);
        }
        let decoded =
            std::str::from_utf8(&temp_buf).map_err(|_| KeychainError::CorruptedEncoding)?;
        if decoded.trim().is_empty() {
            return Err(KeychainError::CorruptedEncoding);
        }
        Ok(Some(decoded.to_owned()))
    }

    #[allow(unsafe_code)]
    fn write_secret(
        &mut self,
        target: &CredentialTarget,
        secret: &str,
    ) -> Result<(), KeychainError> {
        let mut target_w = encode_windows_target_name(target)?;
        let mut blob = prepare_secret_blob(secret)?;
        let blob_size = u32::try_from(blob.len()).map_err(|_| KeychainError::InvalidSecretValue)?;

        let credential = CREDENTIALW {
            Flags: CRED_FLAGS(0),
            Type: CRED_TYPE_GENERIC,
            TargetName: PWSTR(target_w.as_mut_ptr()),
            Comment: PWSTR::null(),
            LastWritten: Default::default(),
            CredentialBlobSize: blob_size,
            CredentialBlob: blob.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            AttributeCount: 0,
            Attributes: ptr::null_mut(),
            TargetAlias: PWSTR::null(),
            UserName: PWSTR::null(),
        };

        // SAFETY: `credential` points to `target_w` (NUL-terminated UTF-16) and `blob`
        // (`blob_size` valid bytes), both pinned alive for the full synchronous `CredWriteW` call.
        // `blob` is `Zeroizing<Vec<u8>>` and is wiped immediately when this function returns.
        unsafe { CredWriteW(&credential, 0) }.map_err(|err| map_win32_error(&err, "write"))
    }

    #[allow(unsafe_code)]
    fn delete_secret(&mut self, target: &CredentialTarget) -> Result<(), KeychainError> {
        let target_w = encode_windows_target_name(target)?;

        // SAFETY: `target_w` is NUL-terminated UTF-16 valid for the synchronous `CredDeleteW` call.
        match unsafe { CredDeleteW(PCWSTR(target_w.as_ptr()), CRED_TYPE_GENERIC, None) } {
            Ok(()) => Ok(()),
            Err(err) if is_not_found_error(&err) => Ok(()),
            Err(err) => Err(map_win32_error(&err, "delete")),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    struct CleanupGuard {
        store: WindowsCredentialStore,
        target: CredentialTarget,
    }

    impl Drop for CleanupGuard {
        fn drop(&mut self) {
            let _ = self.store.delete_secret(&self.target);
        }
    }

    #[test]
    fn validates_target_names_and_blob_limits_fail_closed() {
        assert_eq!(
            encode_windows_target_name_raw(""),
            Err(KeychainError::InvalidAccountKey)
        );
        assert_eq!(
            encode_windows_target_name_raw("com.keyleaf.desktop/bad\0key"),
            Err(KeychainError::InvalidAccountKey)
        );
        assert_eq!(
            encode_windows_target_name_raw(&"a".repeat(MAX_TARGET_NAME_UTF16_UNITS)),
            Err(KeychainError::InvalidAccountKey)
        );

        let mut store = WindowsCredentialStore::new();
        let target = CredentialTarget::with_service("com.keyleaf.desktop.test", "bounds_check")
            .expect("valid target");

        assert_eq!(
            store.write_secret(&target, ""),
            Err(KeychainError::InvalidSecretValue)
        );
        assert_eq!(
            store.write_secret(&target, "   "),
            Err(KeychainError::InvalidSecretValue)
        );
        assert_eq!(
            store.write_secret(&target, "abc\0def"),
            Err(KeychainError::InvalidSecretValue)
        );
        let too_big = "x".repeat(WINDOWS_MAX_CREDENTIAL_BLOB_BYTES + 1);
        assert_eq!(
            store.write_secret(&target, &too_big),
            Err(KeychainError::InvalidSecretValue)
        );

        // Exact 2560-byte payload passes validation helper
        let exact = "x".repeat(WINDOWS_MAX_CREDENTIAL_BLOB_BYTES);
        assert_eq!(
            prepare_secret_blob(&exact).expect("2560B allowed").len(),
            2560
        );
    }

    #[test]
    fn windows_credential_store_roundtrip_and_cleanup_on_drop() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let key = format!("smoke_{}_{}", std::process::id(), nanos);
        let target =
            CredentialTarget::with_service("com.keyleaf.desktop.test", &key).expect("target");
        let mut guard = CleanupGuard {
            store: WindowsCredentialStore::new(),
            target: target.clone(),
        };

        // Ensure nonexistent entry reads as Ok(None) and delete is idempotent
        assert_eq!(guard.store.read_secret(&target), Ok(None));
        assert_eq!(guard.store.delete_secret(&target), Ok(()));

        // Write, verify redacted Debug, read back, overwrite, delete
        let secret_v1 = "keyleaf-win-cred-smoke-v1-secret";
        if let Err(KeychainError::AuthenticationDenied | KeychainError::BackendUnavailable(_)) =
            guard.store.write_secret(&target, secret_v1)
        {
            // Headless CI logon sessions without Credential Manager profile fail closed cleanly.
            return;
        }
        let dbg = format!("{:?}", guard.store);
        assert!(!dbg.contains(secret_v1));
        assert_eq!(
            guard.store.read_secret(&target).expect("read v1"),
            Some(secret_v1.to_string())
        );

        let secret_v2 = "keyleaf-win-cred-smoke-v2-rotated";
        guard
            .store
            .write_secret(&target, secret_v2)
            .expect("overwrite v2");
        assert_eq!(
            guard.store.read_secret(&target).expect("read v2"),
            Some(secret_v2.to_string())
        );

        guard.store.delete_secret(&target).expect("delete");
        assert_eq!(guard.store.read_secret(&target), Ok(None));

        // Corrupted non-UTF-8 blob must return CorruptedEncoding and still call CredFree via guard
        let mut target_w = encode_windows_target_name(&target).expect("encode target");
        let mut bad_utf8: [u8; 4] = [0xFF, 0xFE, 0x80, 0x81];
        let raw_cred = CREDENTIALW {
            Flags: CRED_FLAGS(0),
            Type: CRED_TYPE_GENERIC,
            TargetName: PWSTR(target_w.as_mut_ptr()),
            Comment: PWSTR::null(),
            LastWritten: Default::default(),
            CredentialBlobSize: bad_utf8.len() as u32,
            CredentialBlob: bad_utf8.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            AttributeCount: 0,
            Attributes: ptr::null_mut(),
            TargetAlias: PWSTR::null(),
            UserName: PWSTR::null(),
        };
        #[allow(unsafe_code)]
        // SAFETY: Test-only write of invalid UTF-8 bytes to our isolated test target cleaned up by `guard`.
        let wrote_bad = unsafe { CredWriteW(&raw_cred, 0) };
        if wrote_bad.is_ok() {
            assert_eq!(
                guard.store.read_secret(&target),
                Err(KeychainError::CorruptedEncoding)
            );
        }
    }
}
