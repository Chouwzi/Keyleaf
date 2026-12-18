//! Fail-closed `CredentialVault` and `SecretStore` trait.
//!
//! Stores ONLY secrets (`api_key`, `cf_access_client_secret`) through `SecretStore`.
//! Non-secret `EndpointConfig`, `AppTheme`, and `StudioPreferences` live in
//! `StorageSyncEngine` so vault corruption NEVER wipes user preferences.

use std::collections::HashMap;
use std::fmt;

use thiserror::Error;

use crate::host_link::{
    AppTheme, EndpointConfig, HostCapabilities, HostLinkError, SecretPatch, StudioPreferences,
    VaultProjection, VaultStatus, WriteOnlySecrets,
};

pub const SECRET_KEY_API_KEY: &str = "api_key";
pub const SECRET_KEY_CF_ACCESS_CLIENT_SECRET: &str = "cf_access_client_secret";

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum SecretStoreError {
    #[error("stored credential is corrupted")]
    Corrupted,
    #[error("credential store unavailable: {0}")]
    Unavailable(String),
}

#[derive(Debug, Error)]
pub enum VaultError {
    #[error("validation error: {0}")]
    Validation(#[from] HostLinkError),
    #[error("credential vault is corrupted")]
    Corrupted,
    #[error("credential store unavailable: {0}")]
    Unavailable(String),
}

/// Platform-agnostic secret backend implemented by OS Keychain / Credential Manager
/// in desktop shells and `InMemorySecretStore` in tests.
pub trait SecretStore: Send {
    fn get(&self, key: &str) -> Result<Option<String>, SecretStoreError>;
    fn set(&mut self, key: &str, value: &str) -> Result<(), SecretStoreError>;
    fn delete(&mut self, key: &str) -> Result<(), SecretStoreError>;
}

/// In-memory `SecretStore` for deterministic unit tests and offline previews.
/// Redacts all secret values in `Debug`.
#[derive(Default, Clone)]
pub struct InMemorySecretStore {
    entries: HashMap<String, String>,
}

impl InMemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl fmt::Debug for InMemorySecretStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut keys: Vec<&str> = self.entries.keys().map(String::as_str).collect();
        keys.sort_unstable();
        f.debug_struct("InMemorySecretStore")
            .field("stored_keys", &keys)
            .finish()
    }
}

impl SecretStore for InMemorySecretStore {
    fn get(&self, key: &str) -> Result<Option<String>, SecretStoreError> {
        Ok(self.entries.get(key).cloned())
    }

    fn set(&mut self, key: &str, value: &str) -> Result<(), SecretStoreError> {
        self.entries.insert(key.to_string(), value.to_string());
        Ok(())
    }

    fn delete(&mut self, key: &str) -> Result<(), SecretStoreError> {
        self.entries.remove(key);
        Ok(())
    }
}

/// Non-secret health snapshot emitted by `CredentialVault`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VaultHealth {
    pub has_api_key: bool,
    pub has_cf_access: bool,
    pub vault_status: VaultStatus,
}

impl VaultHealth {
    pub const fn corrupted() -> Self {
        Self {
            has_api_key: false,
            has_cf_access: false,
            vault_status: VaultStatus::Corrupted,
        }
    }
}

/// Ephemeral host-side resolved secrets for outbound authenticated requests.
/// Intentionally does NOT implement `Serialize` and redacts all values in `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub struct ResolvedSecrets {
    api_key: Option<String>,
    cf_access_client_secret: Option<String>,
}

impl ResolvedSecrets {
    pub fn api_key(&self) -> Option<&str> {
        self.api_key.as_deref()
    }

    pub fn cf_access_client_secret(&self) -> Option<&str> {
        self.cf_access_client_secret.as_deref()
    }
}

impl fmt::Debug for ResolvedSecrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResolvedSecrets")
            .field("api_key", &self.api_key.as_ref().map(|_| "[REDACTED]"))
            .field(
                "cf_access_client_secret",
                &self.cf_access_client_secret.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

/// Fail-closed credential vault managing ONLY secrets via `SecretStore`.
pub struct CredentialVault<S: SecretStore> {
    store: S,
}

impl<S: SecretStore> fmt::Debug for CredentialVault<S> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let health = self.health();
        f.debug_struct("CredentialVault")
            .field("has_api_key", &health.has_api_key)
            .field("has_cf_access", &health.has_cf_access)
            .field("vault_status", &health.vault_status)
            .finish()
    }
}

impl<S: SecretStore> CredentialVault<S> {
    pub fn new(store: S) -> Self {
        Self { store }
    }

    pub fn store(&self) -> &S {
        &self.store
    }

    pub fn store_mut(&mut self) -> &mut S {
        &mut self.store
    }

    /// Probes both secret keys fail-closed. Any store corruption or backend error
    /// reports `VaultStatus::Corrupted` with `has_api_key = false, has_cf_access = false`.
    pub fn health(&self) -> VaultHealth {
        let api_key = match self.store.get(SECRET_KEY_API_KEY) {
            Ok(v) => v,
            Err(_) => return VaultHealth::corrupted(),
        };
        let cf_secret = match self.store.get(SECRET_KEY_CF_ACCESS_CLIENT_SECRET) {
            Ok(v) => v,
            Err(_) => return VaultHealth::corrupted(),
        };
        VaultHealth {
            has_api_key: api_key.as_deref().is_some_and(|s| !s.trim().is_empty()),
            has_cf_access: cf_secret.as_deref().is_some_and(|s| !s.trim().is_empty()),
            vault_status: VaultStatus::Ok,
        }
    }

    /// Applies tri-state partial-secret updates:
    /// - `Preserve`: keeps stored secret untouched
    /// - `Clear`: deletes ONLY that key
    /// - `Overwrite`: replaces stored key (recovering a corrupted entry when write succeeds)
    ///
    /// Propagates backend `SecretStoreError` as `Err(VaultError::Corrupted | VaultError::Unavailable)`
    /// so failed writes or revocations are never silently reported as `Ok`.
    pub fn apply_patch(&mut self, patch: &WriteOnlySecrets) -> Result<VaultHealth, VaultError> {
        patch.validate()?;
        if !patch.has_any_edit() {
            return Ok(self.health());
        }

        apply_single_secret(&mut self.store, SECRET_KEY_API_KEY, &patch.api_key)
            .map_err(map_store_err)?;
        apply_single_secret(
            &mut self.store,
            SECRET_KEY_CF_ACCESS_CLIENT_SECRET,
            &patch.cf_access_client_secret,
        )
        .map_err(map_store_err)?;

        Ok(self.health())
    }

    /// Clears all vaulted secrets, recovering from corrupted entries when backend deletion succeeds.
    pub fn reset(&mut self) -> VaultHealth {
        let r1 = self.store.delete(SECRET_KEY_API_KEY);
        let r2 = self.store.delete(SECRET_KEY_CF_ACCESS_CLIENT_SECRET);
        if r1.is_err() || r2.is_err() {
            return VaultHealth::corrupted();
        }
        self.health()
    }

    /// Emits a strictly redacted `VaultProjection` using an explicit `VaultHealth` snapshot
    /// combined with non-secret configuration read from `StorageSyncEngine`.
    pub fn project_with_health(
        &self,
        health: VaultHealth,
        theme: AppTheme,
        endpoint: EndpointConfig,
        preferences: StudioPreferences,
        capabilities: HostCapabilities,
    ) -> VaultProjection {
        VaultProjection {
            theme,
            endpoint,
            has_api_key: health.has_api_key,
            has_cf_access: health.has_cf_access,
            vault_status: health.vault_status,
            preferences,
            capabilities,
        }
    }

    /// Emits a strictly redacted `VaultProjection` combining current vault health flags with
    /// non-secret configuration read from `StorageSyncEngine`.
    pub fn project(
        &self,
        theme: AppTheme,
        endpoint: EndpointConfig,
        preferences: StudioPreferences,
        capabilities: HostCapabilities,
    ) -> VaultProjection {
        self.project_with_health(self.health(), theme, endpoint, preferences, capabilities)
    }

    /// Resolves effective host-side secrets for outbound API requests, applying optional
    /// ephemeral `WriteOnlySecrets` overrides without mutating persisted entries.
    pub fn resolve_secrets(
        &self,
        overrides: Option<&WriteOnlySecrets>,
    ) -> Result<ResolvedSecrets, VaultError> {
        if let Some(patch) = overrides {
            patch.validate()?;
        }

        let api_key = resolve_single_secret(
            &self.store,
            SECRET_KEY_API_KEY,
            overrides.map(|o| &o.api_key),
        )?;
        let cf_access_client_secret = resolve_single_secret(
            &self.store,
            SECRET_KEY_CF_ACCESS_CLIENT_SECRET,
            overrides.map(|o| &o.cf_access_client_secret),
        )?;

        Ok(ResolvedSecrets {
            api_key,
            cf_access_client_secret,
        })
    }
}

fn map_store_err(err: SecretStoreError) -> VaultError {
    match err {
        SecretStoreError::Corrupted => VaultError::Corrupted,
        SecretStoreError::Unavailable(msg) => VaultError::Unavailable(msg),
    }
}

fn apply_single_secret<S: SecretStore>(
    store: &mut S,
    key: &str,
    patch: &SecretPatch,
) -> Result<(), SecretStoreError> {
    match patch {
        SecretPatch::Preserve => Ok(()),
        SecretPatch::Clear => store.delete(key),
        SecretPatch::Overwrite(value) => store.set(key, value),
    }
}

fn resolve_single_secret<S: SecretStore>(
    store: &S,
    key: &str,
    patch: Option<&SecretPatch>,
) -> Result<Option<String>, VaultError> {
    match patch {
        Some(SecretPatch::Clear) => Ok(None),
        Some(SecretPatch::Overwrite(value)) => Ok(Some(value.clone())),
        None | Some(SecretPatch::Preserve) => store.get(key).map_err(map_store_err),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;
    use crate::storage::StorageSyncEngine;

    #[derive(Default)]
    struct CorruptibleSecretStore {
        inner: InMemorySecretStore,
        corrupted_keys: HashSet<String>,
        fail_writes: bool,
    }

    impl SecretStore for CorruptibleSecretStore {
        fn get(&self, key: &str) -> Result<Option<String>, SecretStoreError> {
            if self.corrupted_keys.contains(key) {
                return Err(SecretStoreError::Corrupted);
            }
            self.inner.get(key)
        }

        fn set(&mut self, key: &str, value: &str) -> Result<(), SecretStoreError> {
            if self.fail_writes {
                return Err(SecretStoreError::Unavailable("keychain locked".to_string()));
            }
            self.corrupted_keys.remove(key);
            self.inner.set(key, value)
        }

        fn delete(&mut self, key: &str) -> Result<(), SecretStoreError> {
            if self.fail_writes {
                return Err(SecretStoreError::Unavailable("keychain locked".to_string()));
            }
            self.corrupted_keys.remove(key);
            self.inner.delete(key)
        }
    }

    #[test]
    fn partial_secret_merge_preserves_omitted_clears_null_and_redacts_projection_and_debug() {
        let mut vault = CredentialVault::new(InMemorySecretStore::new());
        let initial = vault
            .apply_patch(&WriteOnlySecrets {
                api_key: SecretPatch::Overwrite("api-secret-xyz-123".to_string()),
                cf_access_client_secret: SecretPatch::Overwrite("cf-secret-abc-987".to_string()),
            })
            .expect("initial save");
        assert_eq!(
            initial,
            VaultHealth {
                has_api_key: true,
                has_cf_access: true,
                vault_status: VaultStatus::Ok,
            }
        );

        // Omitted apiKey preserves stored value; null cfAccessClientSecret clears ONLY CF secret
        let partial = vault
            .apply_patch(&WriteOnlySecrets {
                api_key: SecretPatch::Preserve,
                cf_access_client_secret: SecretPatch::Clear,
            })
            .expect("partial merge");
        assert!(partial.has_api_key);
        assert!(!partial.has_cf_access);
        assert_eq!(partial.vault_status, VaultStatus::Ok);

        let resolved = vault.resolve_secrets(None).expect("resolve");
        assert_eq!(resolved.api_key(), Some("api-secret-xyz-123"));
        assert_eq!(resolved.cf_access_client_secret(), None);

        // Zero raw secrets in Debug output
        let vault_debug = format!("{vault:?}");
        let resolved_debug = format!("{resolved:?}");
        let store_debug = format!("{:?}", vault.store());
        for text in [&vault_debug, &resolved_debug, &store_debug] {
            assert!(!text.contains("api-secret-xyz-123"));
            assert!(!text.contains("cf-secret-abc-987"));
        }

        // Zero raw secrets in serialized VaultProjection
        let projection = vault.project(
            AppTheme::Dark,
            EndpointConfig {
                base_url: "https://notes.example.com/v1".to_string(),
                live_model: "fast-model".to_string(),
                consolidator_model: "deep-model".to_string(),
                cf_access_client_id: "svc-1".to_string(),
                thinking_effort_mode: "model-default".to_string(),
                custom_thinking_effort: String::new(),
            },
            StudioPreferences::default(),
            HostCapabilities::default(),
        );
        let json = serde_json::to_string(&projection).expect("serialize projection");
        assert!(!json.contains("api-secret-xyz-123"));
        assert!(!json.contains("cf-secret-abc-987"));
        assert!(!json.contains("\"apiKey\""));
        assert!(!json.contains("\"cfAccessClientSecret\""));
    }

    #[test]
    fn corrupted_vault_fails_closed_preserves_studio_preferences_and_recovers_on_overwrite_or_reset()
     {
        let mut storage = StorageSyncEngine::open_in_memory().expect("open storage");
        storage
            .update_preferences(&crate::host_link::StudioPreferencesPatch {
                mic_sensitivity: Some(88),
                custom_summary_prompt: Some("Preserve me across corruption.".to_string()),
                ..Default::default()
            })
            .expect("save prefs");
        storage.set_theme(AppTheme::Dark).expect("set theme");

        let mut store = CorruptibleSecretStore::default();
        store
            .set(SECRET_KEY_API_KEY, "old-secret")
            .expect("seed secret");
        store.corrupted_keys.insert(SECRET_KEY_API_KEY.to_string());
        let mut vault = CredentialVault::new(store);

        // Fail-closed status
        let (theme, endpoint) = storage.get_theme_and_endpoint().expect("theme/endpoint");
        let prefs = storage.get_preferences().expect("prefs");
        let corrupted_proj = vault.project(
            theme,
            endpoint.clone(),
            prefs.clone(),
            HostCapabilities::default(),
        );
        assert_eq!(corrupted_proj.vault_status, VaultStatus::Corrupted);
        assert!(!corrupted_proj.has_api_key);
        assert!(!corrupted_proj.has_cf_access);
        // Non-secret preferences & theme remain intact!
        assert_eq!(corrupted_proj.theme, AppTheme::Dark);
        assert_eq!(corrupted_proj.preferences.mic_sensitivity, 88);
        assert_eq!(
            corrupted_proj.preferences.custom_summary_prompt,
            "Preserve me across corruption."
        );

        // Overwriting corrupted key recovers vault to Ok
        let recovered = vault
            .apply_patch(&WriteOnlySecrets {
                api_key: SecretPatch::Overwrite("fresh-secret".to_string()),
                cf_access_client_secret: SecretPatch::Preserve,
            })
            .expect("overwrite recovers");
        assert_eq!(recovered.vault_status, VaultStatus::Ok);
        assert!(recovered.has_api_key);

        // Re-corrupt and verify reset() also recovers cleanly while keeping StudioPreferences
        vault
            .store_mut()
            .corrupted_keys
            .insert(SECRET_KEY_CF_ACCESS_CLIENT_SECRET.to_string());
        assert_eq!(vault.health().vault_status, VaultStatus::Corrupted);

        let after_reset = vault.reset();
        assert_eq!(after_reset.vault_status, VaultStatus::Ok);
        assert!(!after_reset.has_api_key);
        assert!(!after_reset.has_cf_access);
        assert_eq!(
            storage
                .get_preferences()
                .expect("prefs survive reset")
                .mic_sensitivity,
            88
        );

        // Write/delete failures propagate as Err(VaultError::Unavailable) rather than silent Ok
        vault
            .apply_patch(&WriteOnlySecrets {
                api_key: SecretPatch::Overwrite("seeded-key".to_string()),
                cf_access_client_secret: SecretPatch::Preserve,
            })
            .expect("seed key before write lock");
        vault.store_mut().fail_writes = true;
        let revoke_err = vault.apply_patch(&WriteOnlySecrets {
            api_key: SecretPatch::Clear,
            cf_access_client_secret: SecretPatch::Preserve,
        });
        assert!(matches!(revoke_err, Err(VaultError::Unavailable(_))));
        let rotate_err = vault.apply_patch(&WriteOnlySecrets {
            api_key: SecretPatch::Overwrite("rotated-key".to_string()),
            cf_access_client_secret: SecretPatch::Preserve,
        });
        assert!(matches!(rotate_err, Err(VaultError::Unavailable(_))));
        assert_eq!(vault.reset().vault_status, VaultStatus::Corrupted);
    }
}
