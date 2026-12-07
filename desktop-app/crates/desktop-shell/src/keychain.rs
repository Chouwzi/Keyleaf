//! OS credential store bridge (`macOS Keychain` / `Windows Credential Manager`) for `desktop-core::CredentialVault`.
//!
//! Security invariants:
//! - Every credential is strictly namespaced under [`KEYCHAIN_SERVICE_NAMESPACE`] (`"com.keyleaf.desktop"`).
//! - Account keys are validated against `[A-Za-z0-9._-]` (rejecting separators, whitespace, and NUL bytes).
//! - Secret values containing NUL bytes are rejected before touching OS APIs.
//! - Corrupted or locked OS keychain entries fail closed (`SecretStoreError::Corrupted` / `Unavailable`).
//! - Zero secret values ever appear in `Debug` or `Display` output.

use std::collections::{HashMap, HashSet};
use std::fmt;

use desktop_core::{SecretStore, SecretStoreError};
use thiserror::Error;

/// Canonical OS keychain / Credential Manager service namespace for Keyleaf Desktop.
pub const KEYCHAIN_SERVICE_NAMESPACE: &str = "com.keyleaf.desktop";
const MAX_ACCOUNT_KEY_LEN: usize = 128;

/// Validated `(service, account)` locator for an OS credential entry.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CredentialTarget {
    service: String,
    account: String,
}

impl CredentialTarget {
    pub fn for_key(key: &str) -> Result<Self, KeychainError> {
        Self::with_service(KEYCHAIN_SERVICE_NAMESPACE, key)
    }

    pub fn with_service(service: &str, key: &str) -> Result<Self, KeychainError> {
        if service.is_empty()
            || service.len() > MAX_ACCOUNT_KEY_LEN
            || !service
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        {
            return Err(KeychainError::InvalidAccountKey);
        }
        if key.is_empty()
            || key.len() > MAX_ACCOUNT_KEY_LEN
            || !key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        {
            return Err(KeychainError::InvalidAccountKey);
        }
        Ok(Self {
            service: service.to_string(),
            account: key.to_string(),
        })
    }

    pub fn service(&self) -> &str {
        &self.service
    }

    pub fn account(&self) -> &str {
        &self.account
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum KeychainError {
    #[error("invalid credential target key")]
    InvalidAccountKey,
    #[error("invalid secret encoding")]
    InvalidSecretValue,
    #[error("stored OS credential payload is corrupted")]
    CorruptedEncoding,
    #[error("OS credential store access denied or locked")]
    AuthenticationDenied,
    #[error("OS credential store unavailable: {0}")]
    BackendUnavailable(String),
}

impl KeychainError {
    pub fn into_secret_store_error(self) -> SecretStoreError {
        match self {
            Self::InvalidAccountKey | Self::InvalidSecretValue | Self::CorruptedEncoding => {
                SecretStoreError::Corrupted
            }
            Self::AuthenticationDenied => SecretStoreError::Unavailable(
                "credential store is locked or access was denied".into(),
            ),
            Self::BackendUnavailable(reason) => SecretStoreError::Unavailable(reason),
        }
    }
}

/// Platform credential store seam implemented by macOS Keychain / Windows Credential Manager
/// in production binaries and [`InMemoryOsSecretStore`] in tests.
pub trait OsSecretStore: Send {
    fn read_secret(&self, target: &CredentialTarget) -> Result<Option<String>, KeychainError>;
    fn write_secret(
        &mut self,
        target: &CredentialTarget,
        secret: &str,
    ) -> Result<(), KeychainError>;
    fn delete_secret(&mut self, target: &CredentialTarget) -> Result<(), KeychainError>;
}

/// Adapter implementing `desktop_core::SecretStore` atop an [`OsSecretStore`] backend.
pub struct KeychainSecretStore<B: OsSecretStore> {
    service: String,
    backend: B,
}

impl<B: OsSecretStore> fmt::Debug for KeychainSecretStore<B> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeychainSecretStore")
            .field("service", &self.service)
            .field("backend", &"[REDACTED]")
            .finish()
    }
}

impl<B: OsSecretStore> KeychainSecretStore<B> {
    pub fn new(backend: B) -> Self {
        Self {
            service: KEYCHAIN_SERVICE_NAMESPACE.to_string(),
            backend,
        }
    }

    pub fn service(&self) -> &str {
        &self.service
    }

    pub fn backend(&self) -> &B {
        &self.backend
    }

    pub fn backend_mut(&mut self) -> &mut B {
        &mut self.backend
    }
}

impl<B: OsSecretStore> SecretStore for KeychainSecretStore<B> {
    fn get(&self, key: &str) -> Result<Option<String>, SecretStoreError> {
        let target = CredentialTarget::with_service(&self.service, key)
            .map_err(KeychainError::into_secret_store_error)?;
        self.backend
            .read_secret(&target)
            .map_err(KeychainError::into_secret_store_error)
    }

    fn set(&mut self, key: &str, value: &str) -> Result<(), SecretStoreError> {
        if value.trim().is_empty() || value.as_bytes().contains(&0) {
            return Err(KeychainError::InvalidSecretValue.into_secret_store_error());
        }
        let target = CredentialTarget::with_service(&self.service, key)
            .map_err(KeychainError::into_secret_store_error)?;
        self.backend
            .write_secret(&target, value)
            .map_err(KeychainError::into_secret_store_error)
    }

    fn delete(&mut self, key: &str) -> Result<(), SecretStoreError> {
        let target = CredentialTarget::with_service(&self.service, key)
            .map_err(KeychainError::into_secret_store_error)?;
        self.backend
            .delete_secret(&target)
            .map_err(KeychainError::into_secret_store_error)
    }
}

/// Deterministic in-memory [`OsSecretStore`] with fault injection and zero secret leakage in `Debug`.
#[derive(Default, Clone)]
pub struct InMemoryOsSecretStore {
    entries: HashMap<CredentialTarget, String>,
    corrupted_targets: HashSet<CredentialTarget>,
    locked: bool,
    unavailable_reason: Option<String>,
}

impl InMemoryOsSecretStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn mark_corrupted(&mut self, key: &str) {
        if let Ok(target) = CredentialTarget::for_key(key) {
            self.corrupted_targets.insert(target);
        }
    }

    pub fn set_locked(&mut self, locked: bool) {
        self.locked = locked;
    }

    pub fn set_unavailable(&mut self, reason: Option<String>) {
        self.unavailable_reason = reason;
    }
}

impl fmt::Debug for InMemoryOsSecretStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut keys: Vec<String> = self
            .entries
            .keys()
            .map(|t| format!("{}/{}", t.service(), t.account()))
            .collect();
        keys.sort();
        f.debug_struct("InMemoryOsSecretStore")
            .field("stored_targets", &keys)
            .field("corrupted_count", &self.corrupted_targets.len())
            .field("locked", &self.locked)
            .field("unavailable", &self.unavailable_reason.is_some())
            .finish()
    }
}

impl OsSecretStore for InMemoryOsSecretStore {
    fn read_secret(&self, target: &CredentialTarget) -> Result<Option<String>, KeychainError> {
        if let Some(reason) = &self.unavailable_reason {
            return Err(KeychainError::BackendUnavailable(reason.clone()));
        }
        if self.locked {
            return Err(KeychainError::AuthenticationDenied);
        }
        if self.corrupted_targets.contains(target) {
            return Err(KeychainError::CorruptedEncoding);
        }
        Ok(self.entries.get(target).cloned())
    }

    fn write_secret(
        &mut self,
        target: &CredentialTarget,
        secret: &str,
    ) -> Result<(), KeychainError> {
        if let Some(reason) = &self.unavailable_reason {
            return Err(KeychainError::BackendUnavailable(reason.clone()));
        }
        if self.locked {
            return Err(KeychainError::AuthenticationDenied);
        }
        self.corrupted_targets.remove(target);
        self.entries.insert(target.clone(), secret.to_string());
        Ok(())
    }

    fn delete_secret(&mut self, target: &CredentialTarget) -> Result<(), KeychainError> {
        if let Some(reason) = &self.unavailable_reason {
            return Err(KeychainError::BackendUnavailable(reason.clone()));
        }
        if self.locked {
            return Err(KeychainError::AuthenticationDenied);
        }
        self.corrupted_targets.remove(target);
        self.entries.remove(target);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use desktop_core::{
        CredentialVault, SECRET_KEY_API_KEY, SecretPatch, VaultStatus, WriteOnlySecrets,
    };

    use super::*;

    #[test]
    fn namespaces_credentials_redacts_debug_and_fails_closed_on_corruption_or_lock() {
        let store = KeychainSecretStore::new(InMemoryOsSecretStore::new());
        let mut vault = CredentialVault::new(store);

        let health = vault
            .apply_patch(&WriteOnlySecrets {
                api_key: SecretPatch::Overwrite("desktop-top-secret-key-999".to_string()),
                cf_access_client_secret: SecretPatch::Preserve,
            })
            .expect("save api key");
        assert!(health.has_api_key);
        assert_eq!(health.vault_status, VaultStatus::Ok);

        // Zero raw secrets in Debug output of store, backend, and vault
        let store_dbg = format!("{:?}", vault.store());
        let backend_dbg = format!("{:?}", vault.store().backend());
        let vault_dbg = format!("{vault:?}");
        for text in [&store_dbg, &backend_dbg, &vault_dbg] {
            assert!(!text.contains("desktop-top-secret-key-999"));
        }
        assert!(backend_dbg.contains("com.keyleaf.desktop/api_key"));

        // Corrupted keychain item fails closed
        vault
            .store_mut()
            .backend_mut()
            .mark_corrupted(SECRET_KEY_API_KEY);
        assert_eq!(vault.health().vault_status, VaultStatus::Corrupted);
        assert!(!vault.health().has_api_key);

        // Locked keychain fails closed on read and propagates Unavailable on write
        let _ = vault.reset();
        vault.store_mut().backend_mut().set_locked(true);
        assert_eq!(vault.health().vault_status, VaultStatus::Corrupted);
        assert!(
            vault
                .apply_patch(&WriteOnlySecrets {
                    api_key: SecretPatch::Overwrite("cannot-write-while-locked".to_string()),
                    cf_access_client_secret: SecretPatch::Preserve,
                })
                .is_err()
        );
    }

    #[test]
    fn rejects_invalid_target_keys_and_nul_bytes_in_secrets() {
        assert!(CredentialTarget::for_key("../other").is_err());
        assert!(CredentialTarget::for_key("api key").is_err());
        assert!(CredentialTarget::for_key("api\0key").is_err());
        assert!(CredentialTarget::for_key("").is_err());

        let mut store = KeychainSecretStore::new(InMemoryOsSecretStore::new());
        assert_eq!(
            store.set("api_key", "bad\0secret"),
            Err(SecretStoreError::Corrupted)
        );
        assert_eq!(
            store.set("api_key", "   "),
            Err(SecretStoreError::Corrupted)
        );
    }
}
