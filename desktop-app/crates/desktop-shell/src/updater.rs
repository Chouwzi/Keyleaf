//! Feature-gated direct updater policy and manifest verifier.
//!
//! Distribution compliance:
//! - Direct builds (macOS Developer ID `.dmg` and Windows NSIS/WinGet) enable the default
//!   `direct-updater` Cargo feature (`UpdaterPolicy::Enabled`).
//! - Microsoft Store MSIX builds compile with `--no-default-features` (`UpdaterPolicy::DisabledForStore`),
//!   completely omitting update manifest parsing and download verification code per Microsoft Store
//!   Policies `10.2.2`–`10.2.10`.

/// Build-time update policy resolved from Cargo feature flags.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdaterPolicy {
    /// Direct distribution (macOS `.dmg` / Windows NSIS) using signed HTTPS update manifests.
    Enabled,
    /// Store distribution (Microsoft Store MSIX) where self-updating code is compiled out.
    DisabledForStore,
}

impl UpdaterPolicy {
    pub const fn from_build() -> Self {
        #[cfg(feature = "direct-updater")]
        {
            Self::Enabled
        }
        #[cfg(not(feature = "direct-updater"))]
        {
            Self::DisabledForStore
        }
    }

    pub const fn is_enabled(self) -> bool {
        matches!(self, Self::Enabled)
    }
}

pub const fn is_direct_updater_enabled() -> bool {
    UpdaterPolicy::from_build().is_enabled()
}

#[cfg(feature = "direct-updater")]
mod direct {
    use std::cmp::Ordering;
    use std::fmt;

    use serde::{Deserialize, Serialize};
    use thiserror::Error;

    pub const ED25519_PUBLIC_KEY_LEN: usize = 32;
    pub const ED25519_SIGNATURE_LEN: usize = 64;
    pub const DEFAULT_TRUSTED_UPDATE_HOSTS: &[&str] = &["releases.keyleaf.app"];

    const SIGNING_DOMAIN_TAG: &[u8] = b"keyleaf-desktop-update-v1\n";

    #[derive(Debug, Clone, PartialEq, Eq, Error)]
    pub enum UpdateError {
        #[error("invalid update manifest JSON: {0}")]
        InvalidJson(String),
        #[error("invalid semantic version: {0}")]
        InvalidVersion(String),
        #[error("update version {candidate} is not newer than current version {current}")]
        DowngradeRejected { current: String, candidate: String },
        #[error("untrusted or insecure update URL: {0}")]
        InvalidDownloadUrl(String),
        #[error("invalid SHA-256 hex digest")]
        InvalidSha256,
        #[error("invalid Ed25519 signature encoding: {0}")]
        InvalidSignatureEncoding(String),
        #[error("invalid Ed25519 public key")]
        InvalidPublicKey,
        #[error("invalid publication timestamp")]
        InvalidPubDate,
        #[error("update signature verification failed")]
        SignatureVerificationFailed,
    }

    /// Strict SemVer 2.0.0 version comparator (`MAJOR.MINOR.PATCH[-prerelease]`).
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct SemVer {
        pub major: u64,
        pub minor: u64,
        pub patch: u64,
        pub prerelease: Vec<String>,
    }

    impl SemVer {
        pub fn parse(raw: &str) -> Result<Self, UpdateError> {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed != raw || trimmed.contains('+') {
                return Err(UpdateError::InvalidVersion(raw.to_string()));
            }
            let (core, pre_opt) = match trimmed.split_once('-') {
                Some((c, p)) => (c, Some(p)),
                None => (trimmed, None),
            };
            let parts: Vec<&str> = core.split('.').collect();
            if parts.len() != 3 {
                return Err(UpdateError::InvalidVersion(raw.to_string()));
            }
            let major = parse_numeric_ident(parts[0], raw)?;
            let minor = parse_numeric_ident(parts[1], raw)?;
            let patch = parse_numeric_ident(parts[2], raw)?;

            let mut prerelease = Vec::new();
            if let Some(pre) = pre_opt {
                if pre.is_empty() {
                    return Err(UpdateError::InvalidVersion(raw.to_string()));
                }
                for ident in pre.split('.') {
                    if ident.is_empty()
                        || !ident
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    {
                        return Err(UpdateError::InvalidVersion(raw.to_string()));
                    }
                    if ident.bytes().all(|b| b.is_ascii_digit())
                        && ident.len() > 1
                        && ident.starts_with('0')
                    {
                        return Err(UpdateError::InvalidVersion(raw.to_string()));
                    }
                    prerelease.push(ident.to_string());
                }
            }

            Ok(Self {
                major,
                minor,
                patch,
                prerelease,
            })
        }
    }

    impl fmt::Display for SemVer {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
            if !self.prerelease.is_empty() {
                write!(f, "-{}", self.prerelease.join("."))?;
            }
            Ok(())
        }
    }

    impl Ord for SemVer {
        fn cmp(&self, other: &Self) -> Ordering {
            (self.major, self.minor, self.patch)
                .cmp(&(other.major, other.minor, other.patch))
                .then_with(
                    || match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
                        (true, true) => Ordering::Equal,
                        (true, false) => Ordering::Greater,
                        (false, true) => Ordering::Less,
                        (false, false) => {
                            for (a, b) in self.prerelease.iter().zip(other.prerelease.iter()) {
                                let ord = compare_prerelease_ident(a, b);
                                if ord != Ordering::Equal {
                                    return ord;
                                }
                            }
                            self.prerelease.len().cmp(&other.prerelease.len())
                        }
                    },
                )
        }
    }

    impl PartialOrd for SemVer {
        fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
            Some(self.cmp(other))
        }
    }

    fn parse_numeric_ident(part: &str, full: &str) -> Result<u64, UpdateError> {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return Err(UpdateError::InvalidVersion(full.to_string()));
        }
        if part.len() > 1 && part.starts_with('0') {
            return Err(UpdateError::InvalidVersion(full.to_string()));
        }
        part.parse::<u64>()
            .map_err(|_| UpdateError::InvalidVersion(full.to_string()))
    }

    fn compare_prerelease_ident(a: &str, b: &str) -> Ordering {
        let a_num = a
            .bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| a.parse::<u64>().ok())
            .flatten();
        let b_num = b
            .bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| b.parse::<u64>().ok())
            .flatten();
        match (a_num, b_num) {
            (Some(an), Some(bn)) => an.cmp(&bn),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => a.cmp(b),
        }
    }

    /// Wire representation of a signed desktop update manifest.
    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub struct UpdateManifest {
        pub version: String,
        pub download_url: String,
        pub sha256: String,
        pub signature_base64: String,
        pub pub_date: String,
    }

    /// Structurally validated (but NOT yet cryptographically verified) update manifest.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct ParsedUpdateManifest {
        pub version: SemVer,
        pub download_url: String,
        pub sha256_hex: String,
        pub signature: [u8; ED25519_SIGNATURE_LEN],
        pub pub_date: String,
    }

    /// Cryptographically verified update descriptor.
    ///
    /// All fields are private so a `VerifiedUpdate` can ONLY be constructed by
    /// [`verify_update_manifest`] after [`Ed25519Verifier::verify`] succeeds.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct VerifiedUpdate {
        version: SemVer,
        download_url: String,
        sha256_hex: String,
        signature: [u8; ED25519_SIGNATURE_LEN],
        pub_date: String,
    }

    impl VerifiedUpdate {
        pub fn version(&self) -> &SemVer {
            &self.version
        }

        pub fn download_url(&self) -> &str {
            &self.download_url
        }

        pub fn sha256_hex(&self) -> &str {
            &self.sha256_hex
        }

        pub fn signature(&self) -> &[u8; ED25519_SIGNATURE_LEN] {
            &self.signature
        }

        pub fn pub_date(&self) -> &str {
            &self.pub_date
        }
    }

    /// Cryptographic Ed25519 verification seam injected by the packaged desktop binary.
    pub trait Ed25519Verifier: Send + Sync {
        fn verify(
            &self,
            public_key: &[u8; ED25519_PUBLIC_KEY_LEN],
            message: &[u8],
            signature: &[u8; ED25519_SIGNATURE_LEN],
        ) -> Result<(), UpdateError>;
    }

    /// Fail-closed default verifier ensuring unsigned or unverified updates can never pass.
    #[derive(Debug, Default, Clone, Copy)]
    pub struct DenyAllVerifier;

    impl Ed25519Verifier for DenyAllVerifier {
        fn verify(
            &self,
            _public_key: &[u8; ED25519_PUBLIC_KEY_LEN],
            _message: &[u8],
            _signature: &[u8; ED25519_SIGNATURE_LEN],
        ) -> Result<(), UpdateError> {
            Err(UpdateError::SignatureVerificationFailed)
        }
    }

    /// Strict RFC 4648 base64 decoder requiring exact 64-byte Ed25519 signature output
    /// and canonical zero padding bits (zero malleability).
    pub fn decode_ed25519_signature_base64(
        encoded: &str,
    ) -> Result<[u8; ED25519_SIGNATURE_LEN], UpdateError> {
        let bytes = encoded.as_bytes();
        // 64 bytes encode to exactly 88 base64 characters (86 data chars + "==").
        if bytes.len() != 88 || !bytes.ends_with(b"==") {
            return Err(UpdateError::InvalidSignatureEncoding(
                "Ed25519 base64 signature must be 88 canonical RFC 4648 characters".to_string(),
            ));
        }

        let mut decoded = [0u8; ED25519_SIGNATURE_LEN];
        let mut out_idx = 0usize;

        for (chunk_idx, chunk) in bytes.as_chunks::<4>().0.iter().enumerate() {
            let is_last = chunk_idx == 21;
            let a = decode_b64_char(chunk[0])?;
            let b = decode_b64_char(chunk[1])?;

            if is_last {
                // Only 1 byte emitted in final quantum; lower 4 bits of `b` must be zero.
                if (b & 0x0F) != 0 {
                    return Err(UpdateError::InvalidSignatureEncoding(
                        "non-canonical base64 trailing bits".to_string(),
                    ));
                }
                decoded[out_idx] = (a << 2) | (b >> 4);
                out_idx += 1;
            } else {
                let c = decode_b64_char(chunk[2])?;
                let d = decode_b64_char(chunk[3])?;
                decoded[out_idx] = (a << 2) | (b >> 4);
                decoded[out_idx + 1] = (b << 4) | (c >> 2);
                decoded[out_idx + 2] = (c << 6) | d;
                out_idx += 3;
            }
        }

        if out_idx != ED25519_SIGNATURE_LEN || decoded.iter().all(|&b| b == 0) {
            return Err(UpdateError::InvalidSignatureEncoding(
                "signature must be a non-zero 64-byte Ed25519 value".to_string(),
            ));
        }
        Ok(decoded)
    }

    fn decode_b64_char(ch: u8) -> Result<u8, UpdateError> {
        match ch {
            b'A'..=b'Z' => Ok(ch - b'A'),
            b'a'..=b'z' => Ok(ch - b'a' + 26),
            b'0'..=b'9' => Ok(ch - b'0' + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err(UpdateError::InvalidSignatureEncoding(
                "invalid base64 character".to_string(),
            )),
        }
    }

    /// Produces a domain-separated, length-prefixed canonical byte payload for Ed25519 signing/verification.
    pub fn canonical_signing_payload(
        version: &SemVer,
        download_url: &str,
        sha256_hex: &str,
        pub_date: &str,
    ) -> Vec<u8> {
        let ver_str = version.to_string();
        let mut buf = Vec::with_capacity(
            SIGNING_DOMAIN_TAG.len()
                + ver_str.len()
                + download_url.len()
                + sha256_hex.len()
                + pub_date.len()
                + 64,
        );
        buf.extend_from_slice(SIGNING_DOMAIN_TAG);
        for (name, val) in [
            ("version", ver_str.as_str()),
            ("download_url", download_url),
            ("sha256", sha256_hex),
            ("pub_date", pub_date),
        ] {
            buf.extend_from_slice(name.as_bytes());
            buf.push(b':');
            buf.extend_from_slice(val.len().to_string().as_bytes());
            buf.push(b':');
            buf.extend_from_slice(val.as_bytes());
            buf.push(b'\n');
        }
        buf
    }

    fn validate_https_download_url(url: &str, trusted_hosts: &[&str]) -> Result<(), UpdateError> {
        if url.is_empty()
            || url.bytes().any(|b| b <= 0x20 || b == 0x7F || b == b'\\')
            || url.contains('#')
        {
            return Err(UpdateError::InvalidDownloadUrl(
                "URL contains disallowed characters".to_string(),
            ));
        }
        let Some(rest) = url.strip_prefix("https://") else {
            return Err(UpdateError::InvalidDownloadUrl(
                "download URL must use https://".to_string(),
            ));
        };
        let Some((authority, path_and_query)) = rest.split_once('/') else {
            return Err(UpdateError::InvalidDownloadUrl(
                "download URL must include an artifact path".to_string(),
            ));
        };
        if authority.is_empty() || authority.contains('@') || authority.contains(':') {
            return Err(UpdateError::InvalidDownloadUrl(
                "download URL authority must be a plain HTTPS host without userinfo or custom port"
                    .to_string(),
            ));
        }
        let host = authority.to_ascii_lowercase();
        if host == "localhost"
            || host.ends_with(".local")
            || host.ends_with(".internal")
            || host.starts_with('[')
            || host.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        {
            return Err(UpdateError::InvalidDownloadUrl(
                "loopback, local, and raw IP update hosts are forbidden".to_string(),
            ));
        }
        if !trusted_hosts
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(&host))
        {
            return Err(UpdateError::InvalidDownloadUrl(format!(
                "host '{host}' is not in the trusted update allowlist"
            )));
        }

        let path_only = path_and_query.split('?').next().unwrap_or(path_and_query);
        let path_lower = path_only.to_ascii_lowercase();
        if path_only.is_empty()
            || path_only.split('/').any(|seg| seg == ".." || seg == ".")
            || path_lower.contains("%2e")
            || path_lower.contains("%2f")
            || path_lower.contains("%5c")
            || path_lower.contains("%00")
        {
            return Err(UpdateError::InvalidDownloadUrl(
                "download URL path is invalid".to_string(),
            ));
        }
        Ok(())
    }

    fn validate_sha256_hex(raw: &str) -> Result<String, UpdateError> {
        if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(UpdateError::InvalidSha256);
        }
        let normalized = raw.to_ascii_lowercase();
        if normalized.bytes().all(|b| b == b'0') {
            return Err(UpdateError::InvalidSha256);
        }
        Ok(normalized)
    }

    fn parse_digits_in_range(slice: &str, min: u32, max: u32) -> Result<u32, UpdateError> {
        if !slice.bytes().all(|b| b.is_ascii_digit()) {
            return Err(UpdateError::InvalidPubDate);
        }
        let val = slice
            .parse::<u32>()
            .map_err(|_| UpdateError::InvalidPubDate)?;
        if (min..=max).contains(&val) {
            Ok(val)
        } else {
            Err(UpdateError::InvalidPubDate)
        }
    }

    fn validate_pub_date(raw: &str) -> Result<String, UpdateError> {
        // Strict ISO-8601 UTC: YYYY-MM-DDTHH:MM:SS[.fff...]Z
        if !raw.is_ascii() || raw.len() < 20 || !raw.ends_with('Z') {
            return Err(UpdateError::InvalidPubDate);
        }
        let bytes = raw.as_bytes();
        if bytes[4] != b'-'
            || bytes[7] != b'-'
            || bytes[10] != b'T'
            || bytes[13] != b':'
            || bytes[16] != b':'
        {
            return Err(UpdateError::InvalidPubDate);
        }
        let _year = parse_digits_in_range(&raw[0..4], 2020, 2999)?;
        let _month = parse_digits_in_range(&raw[5..7], 1, 12)?;
        let _day = parse_digits_in_range(&raw[8..10], 1, 31)?;
        let _hour = parse_digits_in_range(&raw[11..13], 0, 23)?;
        let _minute = parse_digits_in_range(&raw[14..16], 0, 59)?;
        let _second = parse_digits_in_range(&raw[17..19], 0, 59)?;

        let suffix = &raw[19..raw.len() - 1];
        if !suffix.is_empty() {
            let Some(frac) = suffix.strip_prefix('.') else {
                return Err(UpdateError::InvalidPubDate);
            };
            if frac.is_empty() || frac.len() > 9 || !frac.bytes().all(|b| b.is_ascii_digit()) {
                return Err(UpdateError::InvalidPubDate);
            }
        }
        Ok(raw.to_string())
    }

    /// Parses and structurally validates an update manifest without performing signature verification.
    pub fn parse_and_validate_manifest(
        raw_json: &str,
        current_version: &SemVer,
        trusted_hosts: &[&str],
    ) -> Result<ParsedUpdateManifest, UpdateError> {
        let manifest: UpdateManifest = serde_json::from_str(raw_json)
            .map_err(|err| UpdateError::InvalidJson(err.to_string()))?;

        let candidate_version = SemVer::parse(&manifest.version)?;
        if candidate_version <= *current_version {
            return Err(UpdateError::DowngradeRejected {
                current: current_version.to_string(),
                candidate: candidate_version.to_string(),
            });
        }

        validate_https_download_url(&manifest.download_url, trusted_hosts)?;
        let sha256_hex = validate_sha256_hex(&manifest.sha256)?;
        let signature = decode_ed25519_signature_base64(&manifest.signature_base64)?;
        let pub_date = validate_pub_date(&manifest.pub_date)?;

        Ok(ParsedUpdateManifest {
            version: candidate_version,
            download_url: manifest.download_url,
            sha256_hex,
            signature,
            pub_date,
        })
    }

    /// Parses, structurally validates, and cryptographically verifies an update manifest
    /// against `pinned_public_key` using `verifier` (fail-closed).
    pub fn verify_update_manifest<V: Ed25519Verifier>(
        raw_json: &str,
        current_version: &SemVer,
        trusted_hosts: &[&str],
        pinned_public_key: &[u8; ED25519_PUBLIC_KEY_LEN],
        verifier: &V,
    ) -> Result<VerifiedUpdate, UpdateError> {
        if pinned_public_key.iter().all(|&b| b == 0) {
            return Err(UpdateError::InvalidPublicKey);
        }
        let parsed = parse_and_validate_manifest(raw_json, current_version, trusted_hosts)?;
        let payload = canonical_signing_payload(
            &parsed.version,
            &parsed.download_url,
            &parsed.sha256_hex,
            &parsed.pub_date,
        );
        verifier.verify(pinned_public_key, &payload, &parsed.signature)?;
        Ok(VerifiedUpdate {
            version: parsed.version,
            download_url: parsed.download_url,
            sha256_hex: parsed.sha256_hex,
            signature: parsed.signature,
            pub_date: parsed.pub_date,
        })
    }
}

#[cfg(feature = "direct-updater")]
pub use direct::{
    DEFAULT_TRUSTED_UPDATE_HOSTS, DenyAllVerifier, ED25519_PUBLIC_KEY_LEN, ED25519_SIGNATURE_LEN,
    Ed25519Verifier, ParsedUpdateManifest, SemVer, UpdateError, UpdateManifest, VerifiedUpdate,
    canonical_signing_payload, decode_ed25519_signature_base64, parse_and_validate_manifest,
    verify_update_manifest,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "direct-updater")]
    #[test]
    fn direct_updater_policy_is_enabled_and_enforces_https_semver_sha256_and_signature() {
        assert_eq!(UpdaterPolicy::from_build(), UpdaterPolicy::Enabled);
        assert!(is_direct_updater_enabled());

        // 86 'A's + "==" decodes to 64 zero bytes (rejected); set first char 'B' -> byte 0 = 0x04
        let valid_sig_b64 = format!("B{}==", "A".repeat(85));
        let valid_sha = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
        let current = SemVer::parse("1.5.0").expect("current semver");
        let pub_key = [0x42u8; ED25519_PUBLIC_KEY_LEN];

        let valid_json = format!(
            r#"{{"version":"1.6.0","downloadUrl":"https://releases.keyleaf.app/v1.6.0/Keyleaf_1.6.0_universal.dmg","sha256":"{valid_sha}","signatureBase64":"{valid_sig_b64}","pubDate":"2026-12-07T00:00:00Z"}}"#
        );

        // Fail-closed DenyAllVerifier must reject even structurally valid manifests
        assert_eq!(
            verify_update_manifest(
                &valid_json,
                &current,
                DEFAULT_TRUSTED_UPDATE_HOSTS,
                &pub_key,
                &DenyAllVerifier,
            ),
            Err(UpdateError::SignatureVerificationFailed)
        );

        // Test verifier checks canonical payload & pinned key
        struct PinningVerifier {
            expected_key: [u8; ED25519_PUBLIC_KEY_LEN],
        }
        impl Ed25519Verifier for PinningVerifier {
            fn verify(
                &self,
                public_key: &[u8; ED25519_PUBLIC_KEY_LEN],
                message: &[u8],
                signature: &[u8; ED25519_SIGNATURE_LEN],
            ) -> Result<(), UpdateError> {
                if public_key == &self.expected_key
                    && message.starts_with(b"keyleaf-desktop-update-v1\n")
                    && signature[0] == 0x04
                {
                    Ok(())
                } else {
                    Err(UpdateError::SignatureVerificationFailed)
                }
            }
        }

        let verified = verify_update_manifest(
            &valid_json,
            &current,
            DEFAULT_TRUSTED_UPDATE_HOSTS,
            &pub_key,
            &PinningVerifier {
                expected_key: pub_key,
            },
        )
        .expect("verified manifest");
        assert_eq!(verified.version().to_string(), "1.6.0");
        assert_eq!(
            verified.download_url(),
            "https://releases.keyleaf.app/v1.6.0/Keyleaf_1.6.0_universal.dmg"
        );
        assert_eq!(verified.sha256_hex(), valid_sha);
        assert_eq!(verified.pub_date(), "2026-12-07T00:00:00Z");
        assert_eq!(verified.signature()[0], 0x04);

        let unverified_parsed: ParsedUpdateManifest =
            parse_and_validate_manifest(&valid_json, &current, DEFAULT_TRUSTED_UPDATE_HOSTS)
                .expect("structural parse returns distinct ParsedUpdateManifest");
        assert_eq!(unverified_parsed.version, *verified.version());

        // Reject HTTP, untrusted host, userinfo spoofing, downgrade, bad sha256, non-canonical base64
        let invalid_cases = [
            // Plain HTTP
            format!(
                r#"{{"version":"1.6.0","downloadUrl":"http://releases.keyleaf.app/a.dmg","sha256":"{valid_sha}","signatureBase64":"{valid_sig_b64}","pubDate":"2026-12-07T00:00:00Z"}}"#
            ),
            // Userinfo spoofing
            format!(
                r#"{{"version":"1.6.0","downloadUrl":"https://releases.keyleaf.app@evil.test/a.dmg","sha256":"{valid_sha}","signatureBase64":"{valid_sig_b64}","pubDate":"2026-12-07T00:00:00Z"}}"#
            ),
            // Untrusted host
            format!(
                r#"{{"version":"1.6.0","downloadUrl":"https://evil.test/a.dmg","sha256":"{valid_sha}","signatureBase64":"{valid_sig_b64}","pubDate":"2026-12-07T00:00:00Z"}}"#
            ),
            // Downgrade (1.4.9 < 1.5.0)
            format!(
                r#"{{"version":"1.4.9","downloadUrl":"https://releases.keyleaf.app/a.dmg","sha256":"{valid_sha}","signatureBase64":"{valid_sig_b64}","pubDate":"2026-12-07T00:00:00Z"}}"#
            ),
            // Same version replay (1.5.0 == 1.5.0)
            format!(
                r#"{{"version":"1.5.0","downloadUrl":"https://releases.keyleaf.app/a.dmg","sha256":"{valid_sha}","signatureBase64":"{valid_sig_b64}","pubDate":"2026-12-07T00:00:00Z"}}"#
            ),
            // Bad SHA-256 length
            format!(
                r#"{{"version":"1.6.0","downloadUrl":"https://releases.keyleaf.app/a.dmg","sha256":"deadbeef","signatureBase64":"{valid_sig_b64}","pubDate":"2026-12-07T00:00:00Z"}}"#
            ),
            // All-zero signature
            format!(
                r#"{{"version":"1.6.0","downloadUrl":"https://releases.keyleaf.app/a.dmg","sha256":"{valid_sha}","signatureBase64":"{}==","pubDate":"2026-12-07T00:00:00Z"}}"#,
                "A".repeat(86)
            ),
            // Non-canonical base64 padding bits (last data char 'B' has non-zero low nibble)
            format!(
                r#"{{"version":"1.6.0","downloadUrl":"https://releases.keyleaf.app/a.dmg","sha256":"{valid_sha}","signatureBase64":"B{}B==","pubDate":"2026-12-07T00:00:00Z"}}"#,
                "A".repeat(84)
            ),
            // Percent-encoded path traversal
            format!(
                r#"{{"version":"1.6.0","downloadUrl":"https://releases.keyleaf.app/%2e%2e/secret.dmg","sha256":"{valid_sha}","signatureBase64":"{valid_sig_b64}","pubDate":"2026-12-07T00:00:00Z"}}"#
            ),
            // Malformed non-numeric or out-of-range pubDate
            format!(
                r#"{{"version":"1.6.0","downloadUrl":"https://releases.keyleaf.app/a.dmg","sha256":"{valid_sha}","signatureBase64":"{valid_sig_b64}","pubDate":"aaaa-bb-ccTdd:ee:ffZ"}}"#
            ),
            format!(
                r#"{{"version":"1.6.0","downloadUrl":"https://releases.keyleaf.app/a.dmg","sha256":"{valid_sha}","signatureBase64":"{valid_sig_b64}","pubDate":"2026-13-40T25:99:99Z"}}"#
            ),
        ];

        for raw in invalid_cases {
            assert!(
                parse_and_validate_manifest(&raw, &current, DEFAULT_TRUSTED_UPDATE_HOSTS).is_err(),
                "expected manifest to be rejected: {raw}"
            );
        }

        // Exact 64-byte base64 decode test vector: bytes 1..=64
        let seq_b64 = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCkqKywtLi8wMTIzNDU2Nzg5Ojs8PT4/QA==";
        let decoded = decode_ed25519_signature_base64(seq_b64).expect("decode 1..=64");
        let expected: [u8; 64] = std::array::from_fn(|i| (i + 1) as u8);
        assert_eq!(decoded, expected);
    }

    #[cfg(not(feature = "direct-updater"))]
    #[test]
    fn store_build_disables_direct_updater_policy() {
        assert_eq!(UpdaterPolicy::from_build(), UpdaterPolicy::DisabledForStore);
        assert!(!is_direct_updater_enabled());
    }
}
