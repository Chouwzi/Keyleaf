//! Pure safe cross-platform HTTP AI client for user-configured BYOK note servers.
//!
//! Supports both:
//! - Gemini `generateContent` endpoints (`x-goog-api-key` header, `inline_data` audio)
//! - OpenAI-compatible `/v1/chat/completions` endpoints (`Authorization: Bearer`, `input_audio`)
//!
//! Security invariants:
//! - Uses `ureq` + `rustls` (`ring` provider, zero OpenSSL, zero ambient proxy hijack).
//! - Redirects are strictly disabled (`max_redirects(0)`); any `3xx` status fails closed.
//! - SSRF protection on BOTH URL validation AND live DNS resolution (`SsrfSafeResolver`):
//!   - `https://` allows ONLY public routable hosts (blocks loopback, RFC 1918 private,
//!     link-local/metadata `169.254.*`, `fe80::`, `fc00::/7` incl. `fd00:ec2::254`, CGNAT
//!     `100.64.0.0/10`, `0.0.0.0/8`, IPv4-mapped/NAT64/6to4/Teredo IPv6, `metadata.google.internal`,
//!     trailing-dot tricks, `*.local`/`*.internal`, URL `user:pass@`, backslashes, and port 0).
//!   - `http://` is permitted ONLY for explicit local proxy/dev hosts `127.0.0.1` and `localhost`
//!     (whose resolved addresses must all be loopback). All remote cleartext `http://` is blocked.
//! - API key and Cloudflare Access header values must contain visible ASCII only (`0x21..=0x7E`,
//!   zero spaces, `\r`, `\n`, NUL, or control bytes).
//! - Input audio is capped at `5 MiB` BEFORE base64 encoding; response bodies are capped at `2 MiB`.
//! - All user-facing error strings are plain, jargon-free, and contain zero secrets or stack traces.

use std::fmt;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use desktop_core::{
    EndpointConfig, EndpointHealthResult, EndpointProbe, HostErrorCode, ResolvedSecrets,
};
use serde_json::{Value, json};
use thiserror::Error;
use ureq::Agent;
use ureq::config::Config;
use ureq::http::Uri;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use ureq::unversioned::resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver};
use ureq::unversioned::transport::DefaultConnector;
use url::{Host, Url};
use zeroize::Zeroizing;

/// Maximum accepted raw audio clip size (`5 MiB`) validated BEFORE base64 encoding.
pub const MAX_AUDIO_CHUNK_BYTES: usize = 5 * 1024 * 1024;
/// Maximum accepted HTTP response body size (`2 MiB`).
pub const MAX_RESPONSE_BODY_BYTES: usize = 2 * 1024 * 1024;
/// Maximum allowed raw server address length in bytes.
pub const MAX_BASE_URL_LEN: usize = 2048;
/// Maximum allowed header secret length in ASCII bytes.
pub const MAX_HEADER_VALUE_LEN: usize = 4096;
/// Maximum allowed model identifier length.
pub const MAX_MODEL_NAME_LEN: usize = 128;
/// Maximum allowed user prompt or context size in bytes (`256 KiB`).
pub const MAX_PROMPT_TEXT_BYTES: usize = 256 * 1024;

/// Default TCP/TLS connection timeout.
pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Default socket read/receive timeout for AI calls.
pub const DEFAULT_READ_TIMEOUT: Duration = Duration::from_secs(20);
/// Default total end-to-end request timeout for AI calls.
pub const DEFAULT_TOTAL_TIMEOUT: Duration = Duration::from_secs(30);
/// Default total timeout for lightweight connection probes.
pub const DEFAULT_HEALTH_TIMEOUT: Duration = Duration::from_secs(10);

// Plain, jargon-free user-facing copy (verified against `contracts/lexicon/ux-rules.json`).
pub const MSG_AI_INVALID_SERVER_ADDRESS: &str = "Enter a valid server address.";
pub const MSG_AI_BLOCKED_SERVER_ADDRESS: &str =
    "That server address is not allowed. Use a secure public web address or a local server.";
pub const MSG_AI_INVALID_ACCESS_KEY: &str =
    "Enter a valid access key without spaces or line breaks.";
pub const MSG_AI_INVALID_PRIVATE_ACCESS: &str =
    "Private access credentials contain unsupported characters.";
pub const MSG_AI_INVALID_MODE_NAME: &str = "Enter a valid note mode name.";
pub const MSG_AI_AUDIO_TOO_LARGE: &str = "The audio recording clip is too large to send at once.";
pub const MSG_AI_AUDIO_INVALID: &str = "No valid audio was provided for note generation.";
pub const MSG_AI_UNSUPPORTED_AUDIO_FORMAT: &str = "That audio format is not supported.";
pub const MSG_AI_INVALID_QUESTION: &str = "Enter a question before asking the assistant.";
pub const MSG_AI_PROMPT_TOO_LARGE: &str = "The text sent to the assistant is too long.";
pub const MSG_AI_UNAUTHORIZED: &str =
    "Invalid access key. Check your saved credentials and try again.";
pub const MSG_AI_FORBIDDEN: &str =
    "Access denied. Check your access key or private access settings.";
pub const MSG_AI_MODE_NOT_FOUND: &str = "Selected note mode was not found on the server.";
pub const MSG_AI_RATE_LIMITED: &str = "Server is busy right now. Please try again shortly.";
pub const MSG_AI_SERVER_ERROR: &str = "Server had a temporary problem. Please try again.";
pub const MSG_AI_REDIRECT_BLOCKED: &str =
    "Server redirected the request. Enter the final server address directly.";
pub const MSG_AI_RESPONSE_TOO_LARGE: &str = "Server response was too large to process.";
pub const MSG_AI_UNEXPECTED_RESPONSE: &str = "Server returned an unexpected response.";
pub const MSG_AI_REQUEST_TIMED_OUT: &str = "Server took too long to respond. Please try again.";
pub const MSG_AI_UNREACHABLE: &str =
    "Could not reach server. Check the server address or connection.";

/// Wire protocol family inferred from the validated server base URL.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AiProviderKind {
    Gemini,
    OpenAiCompatible,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HostPolicy {
    PublicHttps,
    LoopbackIpv4Only,
    LoopbackLocalhost,
}

/// Validated, SSRF-checked base URL and detected protocol kind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedServerUrl {
    url: Url,
    provider: AiProviderKind,
    policy: HostPolicy,
}

impl ValidatedServerUrl {
    pub fn as_str(&self) -> &str {
        self.url.as_str()
    }

    pub fn provider(&self) -> AiProviderKind {
        self.provider
    }
}

/// Configurable timeouts and response byte cap for [`DesktopAiClient`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AiClientConfig {
    pub connect_timeout: Duration,
    pub read_timeout: Duration,
    pub total_timeout: Duration,
    pub health_timeout: Duration,
    pub max_response_bytes: usize,
}

impl Default for AiClientConfig {
    fn default() -> Self {
        Self {
            connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            read_timeout: DEFAULT_READ_TIMEOUT,
            total_timeout: DEFAULT_TOTAL_TIMEOUT,
            health_timeout: DEFAULT_HEALTH_TIMEOUT,
            max_response_bytes: MAX_RESPONSE_BODY_BYTES,
        }
    }
}

/// Redacted, secret-free error returned by [`DesktopAiClient`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum AiClientError {
    #[error("{MSG_AI_INVALID_SERVER_ADDRESS}")]
    InvalidServerAddress,
    #[error("{MSG_AI_BLOCKED_SERVER_ADDRESS}")]
    BlockedServerAddress,
    #[error("{MSG_AI_INVALID_ACCESS_KEY}")]
    InvalidAccessKey,
    #[error("{MSG_AI_INVALID_PRIVATE_ACCESS}")]
    InvalidPrivateAccessHeader,
    #[error("{MSG_AI_INVALID_MODE_NAME}")]
    InvalidModelName,
    #[error("{MSG_AI_AUDIO_INVALID}")]
    EmptyAudio,
    #[error("{MSG_AI_AUDIO_TOO_LARGE}")]
    AudioTooLarge,
    #[error("{MSG_AI_UNSUPPORTED_AUDIO_FORMAT}")]
    UnsupportedAudioFormat,
    #[error("{MSG_AI_INVALID_QUESTION}")]
    EmptyPrompt,
    #[error("{MSG_AI_PROMPT_TOO_LARGE}")]
    PromptTooLarge,
    #[error("{MSG_AI_REDIRECT_BLOCKED}")]
    RedirectBlocked,
    #[error("{MSG_AI_RESPONSE_TOO_LARGE}")]
    ResponseTooLarge,
    #[error("{MSG_AI_UNAUTHORIZED}")]
    Unauthorized,
    #[error("{MSG_AI_FORBIDDEN}")]
    Forbidden,
    #[error("{MSG_AI_MODE_NOT_FOUND}")]
    ModelNotFound,
    #[error("{MSG_AI_RATE_LIMITED}")]
    RateLimited,
    #[error("{MSG_AI_SERVER_ERROR}")]
    ServerError,
    #[error("{MSG_AI_UNEXPECTED_RESPONSE}")]
    UnexpectedResponse,
    #[error("{MSG_AI_REQUEST_TIMED_OUT}")]
    TimedOut,
    #[error("{MSG_AI_UNREACHABLE}")]
    Unreachable,
}

impl AiClientError {
    pub const fn user_message(&self) -> &'static str {
        match self {
            Self::InvalidServerAddress => MSG_AI_INVALID_SERVER_ADDRESS,
            Self::BlockedServerAddress => MSG_AI_BLOCKED_SERVER_ADDRESS,
            Self::InvalidAccessKey => MSG_AI_INVALID_ACCESS_KEY,
            Self::InvalidPrivateAccessHeader => MSG_AI_INVALID_PRIVATE_ACCESS,
            Self::InvalidModelName => MSG_AI_INVALID_MODE_NAME,
            Self::EmptyAudio => MSG_AI_AUDIO_INVALID,
            Self::AudioTooLarge => MSG_AI_AUDIO_TOO_LARGE,
            Self::UnsupportedAudioFormat => MSG_AI_UNSUPPORTED_AUDIO_FORMAT,
            Self::EmptyPrompt => MSG_AI_INVALID_QUESTION,
            Self::PromptTooLarge => MSG_AI_PROMPT_TOO_LARGE,
            Self::RedirectBlocked => MSG_AI_REDIRECT_BLOCKED,
            Self::ResponseTooLarge => MSG_AI_RESPONSE_TOO_LARGE,
            Self::Unauthorized => MSG_AI_UNAUTHORIZED,
            Self::Forbidden => MSG_AI_FORBIDDEN,
            Self::ModelNotFound => MSG_AI_MODE_NOT_FOUND,
            Self::RateLimited => MSG_AI_RATE_LIMITED,
            Self::ServerError => MSG_AI_SERVER_ERROR,
            Self::UnexpectedResponse => MSG_AI_UNEXPECTED_RESPONSE,
            Self::TimedOut => MSG_AI_REQUEST_TIMED_OUT,
            Self::Unreachable => MSG_AI_UNREACHABLE,
        }
    }

    pub const fn host_error_code(&self) -> HostErrorCode {
        match self {
            Self::InvalidServerAddress
            | Self::BlockedServerAddress
            | Self::InvalidAccessKey
            | Self::InvalidPrivateAccessHeader
            | Self::InvalidModelName
            | Self::EmptyAudio
            | Self::AudioTooLarge
            | Self::UnsupportedAudioFormat
            | Self::EmptyPrompt
            | Self::PromptTooLarge => HostErrorCode::ValidationError,
            Self::Unauthorized | Self::Forbidden => HostErrorCode::PermissionDenied,
            Self::ModelNotFound => HostErrorCode::NotFound,
            Self::RedirectBlocked
            | Self::ResponseTooLarge
            | Self::RateLimited
            | Self::ServerError
            | Self::UnexpectedResponse
            | Self::TimedOut
            | Self::Unreachable => HostErrorCode::NetworkError,
        }
    }
}

/// Validates that a secret header value contains ONLY visible ASCII characters (`0x21..=0x7E`).
pub fn validate_visible_ascii_header_value(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= MAX_HEADER_VALUE_LEN
        && raw.bytes().all(|b| (0x21..=0x7E).contains(&b))
}

/// Validates a model name used in JSON bodies and Gemini URL path segments (prevents path injection).
pub fn validate_model_name(raw: &str) -> Result<&str, AiClientError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_MODEL_NAME_LEN
        || trimmed.contains("..")
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':'))
    {
        return Err(AiClientError::InvalidModelName);
    }
    Ok(trimmed)
}

/// Returns `true` ONLY for globally routable public IPv4 addresses.
pub fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    let is_this_network = o[0] == 0; // 0.0.0.0/8
    let is_cgnat = o[0] == 100 && (o[1] & 0b1100_0000) == 64; // 100.64.0.0/10
    let is_ietf_protocol = o[0] == 192 && o[1] == 0 && o[2] == 0; // 192.0.0.0/24
    let is_benchmarking = o[0] == 198 && (o[1] == 18 || o[1] == 19); // 198.18.0.0/15
    let is_reserved_future = o[0] >= 240; // 240.0.0.0/4 incl. broadcast

    !(ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_unspecified()
        || is_this_network
        || is_cgnat
        || is_ietf_protocol
        || is_benchmarking
        || is_reserved_future)
}

/// Returns `true` ONLY for globally routable public IPv6 addresses (also checking embedded IPv4 forms).
pub fn is_public_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_public_ipv4(mapped);
    }
    let s = ip.segments();
    // Deprecated IPv4-compatible addresses `::w.x.y.z` (and `::`, `::1`).
    if s[0..6] == [0; 6] {
        return false;
    }
    // NAT64 well-known prefix `64:ff9b::/96` — check embedded IPv4 directly.
    if s[0] == 0x0064 && s[1] == 0xff9b && s[2..6] == [0; 4] {
        let embedded = Ipv4Addr::new(
            (s[6] >> 8) as u8,
            (s[6] & 0xff) as u8,
            (s[7] >> 8) as u8,
            (s[7] & 0xff) as u8,
        );
        return is_public_ipv4(embedded);
    }
    // Local-use NAT64 `64:ff9b:1::/48`
    if s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0x0001 {
        return false;
    }
    // Unique-local `fc00::/7` (includes AWS IPv6 IMDS `fd00:ec2::254`)
    if (s[0] & 0xfe00) == 0xfc00 {
        return false;
    }
    // Link-local `fe80::/10` and deprecated site-local `fec0::/10`
    if (s[0] & 0xffc0) == 0xfe80 || (s[0] & 0xffc0) == 0xfec0 {
        return false;
    }
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return false;
    }
    // Require IANA global unicast space `2000::/3`, excluding documentation/tunneling/benchmark prefixes.
    if (s[0] & 0xe000) != 0x2000 {
        return false;
    }
    // Teredo `2001:0000::/32`, benchmarking `2001:0002::/48`, documentation `2001:0db8::/32`, 6to4 `2002::/16`.
    if (s[0] == 0x2001 && (s[1] == 0x0000 || s[1] == 0x0db8 || (s[1] == 0x0002 && s[2] == 0x0000)))
        || s[0] == 0x2002
    {
        return false;
    }
    true
}

/// Returns `true` ONLY for globally routable public IP addresses.
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => is_public_ipv6(v6),
    }
}

fn is_blocked_https_domain(domain_lower: &str) -> bool {
    if domain_lower.is_empty()
        || domain_lower.ends_with('.')
        || domain_lower.starts_with('.')
        || domain_lower.contains("..")
    {
        return true;
    }
    matches!(
        domain_lower,
        "localhost"
            | "ip6-localhost"
            | "ip6-loopback"
            | "metadata"
            | "metadata.google.internal"
            | "metadata.goog"
            | "instance-data"
    ) || domain_lower.ends_with(".localhost")
        || domain_lower.ends_with(".local")
        || domain_lower.ends_with(".internal")
        || domain_lower.ends_with(".localdomain")
}

fn detect_provider_kind(url: &Url) -> AiProviderKind {
    if let Some(Host::Domain(domain)) = url.host()
        && domain.eq_ignore_ascii_case("generativelanguage.googleapis.com")
    {
        return AiProviderKind::Gemini;
    }
    let path = url.path();
    if path.contains("/v1beta/models")
        || path.contains("/v1/models")
        || path.ends_with(":generateContent")
        || path.ends_with("/v1beta")
        || path.ends_with("/v1beta/")
    {
        AiProviderKind::Gemini
    } else {
        AiProviderKind::OpenAiCompatible
    }
}

/// Parses and validates a BYOK server base URL against strict SSRF & transport rules.
pub fn validate_server_base_url(raw: &str) -> Result<ValidatedServerUrl, AiClientError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_BASE_URL_LEN
        || trimmed.contains('\\')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(AiClientError::InvalidServerAddress);
    }

    let parsed = Url::parse(trimmed).map_err(|_| AiClientError::InvalidServerAddress)?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(AiClientError::BlockedServerAddress);
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(AiClientError::InvalidServerAddress);
    }
    if parsed.port() == Some(0) {
        return Err(AiClientError::InvalidServerAddress);
    }

    let Some(host) = parsed.host() else {
        return Err(AiClientError::InvalidServerAddress);
    };

    let policy = match parsed.scheme() {
        "https" => match host {
            Host::Ipv4(v4) => {
                if !is_public_ipv4(v4) {
                    return Err(AiClientError::BlockedServerAddress);
                }
                HostPolicy::PublicHttps
            }
            Host::Ipv6(v6) => {
                if !is_public_ipv6(v6) {
                    return Err(AiClientError::BlockedServerAddress);
                }
                HostPolicy::PublicHttps
            }
            Host::Domain(domain) => {
                let lower = domain.to_ascii_lowercase();
                if is_blocked_https_domain(&lower) {
                    return Err(AiClientError::BlockedServerAddress);
                }
                // Extra guard against numeric host literals bypassing domain checks.
                if let Ok(ip) = lower.parse::<IpAddr>()
                    && !is_public_ip(ip)
                {
                    return Err(AiClientError::BlockedServerAddress);
                }
                HostPolicy::PublicHttps
            }
        },
        "http" => {
            // Cleartext HTTP is permitted ONLY for explicit local proxy/dev endpoints:
            // `http://127.0.0.1[:port]` or `http://localhost[:port]` (rejecting trailing dots,
            // alternative loopback spellings, IPv6, and all remote/LAN addresses).
            let raw_after_scheme = trimmed
                .get(7..)
                .and_then(|rest| rest.split('/').next())
                .unwrap_or("");
            let raw_host_part = raw_after_scheme
                .split_once(':')
                .map_or(raw_after_scheme, |(h, _)| h);
            if raw_host_part.eq_ignore_ascii_case("localhost")
                && matches!(host, Host::Domain(d) if d.eq_ignore_ascii_case("localhost"))
            {
                HostPolicy::LoopbackLocalhost
            } else if raw_host_part == "127.0.0.1"
                && matches!(host, Host::Ipv4(v4) if v4 == Ipv4Addr::LOCALHOST)
            {
                HostPolicy::LoopbackIpv4Only
            } else {
                return Err(AiClientError::BlockedServerAddress);
            }
        }
        _ => return Err(AiClientError::BlockedServerAddress),
    };

    let provider = detect_provider_kind(&parsed);
    Ok(ValidatedServerUrl {
        url: parsed,
        provider,
        policy,
    })
}

fn build_target_request_url(base: &ValidatedServerUrl, model: &str) -> Result<Url, AiClientError> {
    let mut url = base.url.clone();
    let trimmed_path = url.path().trim_end_matches('/');
    let new_path = match base.provider {
        AiProviderKind::OpenAiCompatible => {
            if trimmed_path.ends_with("/chat/completions") {
                trimmed_path.to_string()
            } else if trimmed_path.ends_with("/v1") {
                format!("{trimmed_path}/chat/completions")
            } else if trimmed_path.is_empty() {
                "/v1/chat/completions".to_string()
            } else {
                format!("{trimmed_path}/v1/chat/completions")
            }
        }
        AiProviderKind::Gemini => {
            if trimmed_path.ends_with(":generateContent") {
                trimmed_path.to_string()
            } else if trimmed_path.ends_with("/models") {
                format!("{trimmed_path}/{model}:generateContent")
            } else if trimmed_path.ends_with("/v1beta") || trimmed_path.ends_with("/v1") {
                format!("{trimmed_path}/models/{model}:generateContent")
            } else if trimmed_path.is_empty() {
                format!("/v1beta/models/{model}:generateContent")
            } else {
                format!("{trimmed_path}/v1beta/models/{model}:generateContent")
            }
        }
    };
    url.set_path(&new_path);
    Ok(url)
}

fn map_audio_mime_to_openai_format(
    mime_type: &str,
) -> Result<(&'static str, &'static str), AiClientError> {
    let normalized = mime_type.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "audio/wav" | "audio/wave" | "audio/x-wav" => Ok(("audio/wav", "wav")),
        "audio/ogg" | "audio/opus" => Ok(("audio/ogg", "ogg")),
        "audio/mpeg" | "audio/mp3" => Ok(("audio/mpeg", "mp3")),
        "audio/flac" => Ok(("audio/flac", "flac")),
        "audio/webm" => Ok(("audio/webm", "webm")),
        "audio/mp4" | "audio/m4a" => Ok(("audio/mp4", "mp4")),
        _ => Err(AiClientError::UnsupportedAudioFormat),
    }
}

/// Validates every resolved socket IP right at connection time to defeat DNS-rebinding SSRF.
#[derive(Debug)]
struct SsrfSafeResolver {
    inner: DefaultResolver,
    policy: HostPolicy,
}

impl SsrfSafeResolver {
    fn ip_allowed(&self, ip: IpAddr) -> bool {
        match self.policy {
            HostPolicy::PublicHttps => is_public_ip(ip),
            HostPolicy::LoopbackIpv4Only => ip == IpAddr::V4(Ipv4Addr::LOCALHOST),
            HostPolicy::LoopbackLocalhost => ip.is_loopback(),
        }
    }
}

impl Resolver for SsrfSafeResolver {
    fn resolve(
        &self,
        uri: &Uri,
        config: &Config,
        timeout: ureq::unversioned::transport::NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        let resolved = self.inner.resolve(uri, config, timeout)?;
        if resolved.is_empty() {
            return Err(ureq::Error::HostNotFound);
        }
        // Fail closed if ANY resolved record violates the policy (prevents round-robin DNS bypass).
        let mut filtered = self.empty();
        for addr in &resolved {
            if !self.ip_allowed(addr.ip()) {
                return Err(ureq::Error::Io(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "blocked non-allowed destination address",
                )));
            }
            let _ = filtered.try_push(SocketAddr::new(addr.ip(), addr.port()));
        }
        if filtered.is_empty() {
            return Err(ureq::Error::HostNotFound);
        }
        Ok(filtered)
    }
}

/// Safe synchronous HTTP client for user-configured local/BYOK note synthesis servers.
#[derive(Clone)]
pub struct DesktopAiClient {
    config: AiClientConfig,
    tls_provider: Arc<rustls::crypto::CryptoProvider>,
}

impl fmt::Debug for DesktopAiClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DesktopAiClient")
            .field("config", &self.config)
            .finish()
    }
}

impl Default for DesktopAiClient {
    fn default() -> Self {
        Self::with_config(AiClientConfig::default())
    }
}

impl DesktopAiClient {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_config(mut config: AiClientConfig) -> Self {
        config.max_response_bytes = config.max_response_bytes.clamp(1, MAX_RESPONSE_BODY_BYTES);
        // `ring` builds cleanly across Windows MSVC, Ubuntu, and macOS without external NASM/CMake.
        #[allow(deprecated)]
        let tls_provider = Arc::new(rustls::crypto::ring::default_provider());
        Self {
            config,
            tls_provider,
        }
    }

    pub fn config(&self) -> AiClientConfig {
        self.config
    }

    /// Probes the configured server address, note mode, and access key with a minimal request.
    pub fn test_connection(
        &self,
        endpoint: &EndpointConfig,
        secrets: &ResolvedSecrets,
    ) -> EndpointHealthResult {
        let started = Instant::now();
        let model_display = endpoint.live_model.trim().to_string();

        let validated = match validate_server_base_url(&endpoint.base_url) {
            Ok(v) => v,
            Err(err) => return health_err(0, model_display, err),
        };
        let model = match validate_model_name(&endpoint.live_model) {
            Ok(m) => m,
            Err(err) => return health_err(0, model_display, err),
        };
        let body = match validated.provider {
            AiProviderKind::OpenAiCompatible => json!({
                "model": model,
                "max_tokens": 16,
                "messages": [
                    { "role": "user", "content": "ping" }
                ]
            }),
            AiProviderKind::Gemini => json!({
                "contents": [
                    { "role": "user", "parts": [{ "text": "ping" }] }
                ],
                "generationConfig": { "maxOutputTokens": 16 }
            }),
        };

        let result = self.execute_json_post(
            &validated,
            model,
            endpoint,
            secrets,
            &body,
            self.config.health_timeout,
        );
        let latency_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        match result {
            Ok(parsed) => {
                if is_valid_health_response(validated.provider, &parsed) {
                    EndpointHealthResult {
                        ok: true,
                        latency_ms,
                        model: model.to_string(),
                        error: Some(None),
                    }
                } else {
                    health_err(
                        latency_ms,
                        model.to_string(),
                        AiClientError::UnexpectedResponse,
                    )
                }
            }
            Err(err) => health_err(latency_ms, model.to_string(), err),
        }
    }

    /// Sends an assistant Q&A prompt with lecture note context to Gemini or OpenAI-compatible server.
    pub fn run_assistant(
        &self,
        endpoint: &EndpointConfig,
        secrets: &ResolvedSecrets,
        user_prompt: &str,
        context_text: &str,
    ) -> Result<String, AiClientError> {
        let prompt = user_prompt.trim();
        if prompt.is_empty() {
            return Err(AiClientError::EmptyPrompt);
        }
        if prompt.len().saturating_add(context_text.len()) > MAX_PROMPT_TEXT_BYTES {
            return Err(AiClientError::PromptTooLarge);
        }

        let validated = validate_server_base_url(&endpoint.base_url)?;
        let selected_model = if !endpoint.consolidator_model.trim().is_empty() {
            &endpoint.consolidator_model
        } else {
            &endpoint.live_model
        };
        let model = validate_model_name(selected_model)?;

        let system_instruction = "You are Keyleaf's study assistant. Answer concisely and ground answers in the provided lecture notes.";
        let combined_user = if context_text.trim().is_empty() {
            prompt.to_string()
        } else {
            format!("Lecture notes context:\n{context_text}\n\nQuestion:\n{prompt}")
        };

        let body = match validated.provider {
            AiProviderKind::OpenAiCompatible => json!({
                "model": model,
                "temperature": 0.2,
                "messages": [
                    { "role": "system", "content": system_instruction },
                    { "role": "user", "content": combined_user }
                ]
            }),
            AiProviderKind::Gemini => json!({
                "system_instruction": {
                    "parts": [{ "text": system_instruction }]
                },
                "contents": [
                    { "role": "user", "parts": [{ "text": combined_user }] }
                ],
                "generationConfig": { "temperature": 0.2 }
            }),
        };

        let parsed = self.execute_json_post(
            &validated,
            model,
            endpoint,
            secrets,
            &body,
            self.config.total_timeout,
        )?;
        extract_reply_text(validated.provider, &parsed)
    }

    /// Sends a bounded audio clip (`<= 5 MiB` checked BEFORE base64 encoding) for note synthesis.
    pub fn synthesize_audio_chunk(
        &self,
        endpoint: &EndpointConfig,
        secrets: &ResolvedSecrets,
        audio_bytes: &[u8],
        mime_type: &str,
        prompt: &str,
    ) -> Result<String, AiClientError> {
        if audio_bytes.is_empty() {
            return Err(AiClientError::EmptyAudio);
        }
        if audio_bytes.len() > MAX_AUDIO_CHUNK_BYTES {
            return Err(AiClientError::AudioTooLarge);
        }
        let prompt_trimmed = prompt.trim();
        if prompt_trimmed.is_empty() {
            return Err(AiClientError::EmptyPrompt);
        }
        if prompt_trimmed.len() > MAX_PROMPT_TEXT_BYTES {
            return Err(AiClientError::PromptTooLarge);
        }

        let (canonical_mime, openai_format) = map_audio_mime_to_openai_format(mime_type)?;
        let validated = validate_server_base_url(&endpoint.base_url)?;
        let model = validate_model_name(&endpoint.live_model)?;

        let encoded_audio = BASE64_STANDARD.encode(audio_bytes);
        let body = match validated.provider {
            AiProviderKind::Gemini => json!({
                "contents": [
                    {
                        "role": "user",
                        "parts": [
                            { "text": prompt_trimmed },
                            {
                                "inline_data": {
                                    "mime_type": canonical_mime,
                                    "data": encoded_audio
                                }
                            }
                        ]
                    }
                ],
                "generationConfig": { "temperature": 0.2 }
            }),
            AiProviderKind::OpenAiCompatible => json!({
                "model": model,
                "temperature": 0.2,
                "messages": [
                    {
                        "role": "user",
                        "content": [
                            { "type": "text", "text": prompt_trimmed },
                            {
                                "type": "input_audio",
                                "input_audio": {
                                    "data": encoded_audio,
                                    "format": openai_format
                                }
                            }
                        ]
                    }
                ]
            }),
        };

        let parsed = self.execute_json_post(
            &validated,
            model,
            endpoint,
            secrets,
            &body,
            self.config.total_timeout,
        )?;
        extract_reply_text(validated.provider, &parsed)
    }

    fn build_agent(&self, policy: HostPolicy, total_timeout: Duration) -> Agent {
        let tls = TlsConfig::builder()
            .provider(TlsProvider::Rustls)
            .root_certs(RootCerts::WebPki)
            .unversioned_rustls_crypto_provider(Arc::clone(&self.tls_provider))
            .build();
        let cfg = Config::builder()
            .tls_config(tls)
            .proxy(None)
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_connect(Some(self.config.connect_timeout))
            .timeout_recv_response(Some(self.config.read_timeout))
            .timeout_recv_body(Some(self.config.read_timeout))
            .timeout_global(Some(total_timeout))
            .user_agent(concat!("Keyleaf-Desktop/", env!("CARGO_PKG_VERSION")))
            .build();
        let resolver = SsrfSafeResolver {
            inner: DefaultResolver::default(),
            policy,
        };
        Agent::with_parts(cfg, DefaultConnector::default(), resolver)
    }

    fn execute_json_post(
        &self,
        validated: &ValidatedServerUrl,
        model: &str,
        endpoint: &EndpointConfig,
        secrets: &ResolvedSecrets,
        body: &Value,
        total_timeout: Duration,
    ) -> Result<Value, AiClientError> {
        let Some(api_key) = secrets.api_key() else {
            return Err(AiClientError::InvalidAccessKey);
        };
        if !validate_visible_ascii_header_value(api_key) {
            return Err(AiClientError::InvalidAccessKey);
        }

        let cf_id = endpoint.cf_access_client_id.as_str();
        let cf_secret = secrets.cf_access_client_secret();
        if !cf_id.is_empty() && !validate_visible_ascii_header_value(cf_id) {
            return Err(AiClientError::InvalidPrivateAccessHeader);
        }
        if let Some(secret) = cf_secret
            && !validate_visible_ascii_header_value(secret)
        {
            return Err(AiClientError::InvalidPrivateAccessHeader);
        }

        let target_url = build_target_request_url(validated, model)?;
        let payload_bytes =
            serde_json::to_vec(body).map_err(|_| AiClientError::UnexpectedResponse)?;

        let agent = self.build_agent(validated.policy, total_timeout);
        let mut req = agent
            .post(target_url.as_str())
            .header("Content-Type", "application/json")
            .header("Accept", "application/json");

        req = match validated.provider {
            AiProviderKind::OpenAiCompatible => {
                let bearer = Zeroizing::new(format!("Bearer {api_key}"));
                req.header("Authorization", bearer.as_str())
            }
            AiProviderKind::Gemini => req.header("x-goog-api-key", api_key),
        };

        if !cf_id.is_empty() {
            req = req.header("CF-Access-Client-Id", cf_id);
        }
        if let Some(secret) = cf_secret {
            req = req.header("CF-Access-Client-Secret", secret);
        }

        let response = req.send(&payload_bytes[..]).map_err(map_ureq_error)?;
        let status = response.status().as_u16();
        if (300..400).contains(&status) {
            return Err(AiClientError::RedirectBlocked);
        }
        if status == 401 {
            return Err(AiClientError::Unauthorized);
        }
        if status == 403 {
            return Err(AiClientError::Forbidden);
        }
        if status == 404 {
            return Err(AiClientError::ModelNotFound);
        }
        if status == 429 {
            return Err(AiClientError::RateLimited);
        }
        if status >= 500 {
            return Err(AiClientError::ServerError);
        }
        if !(200..300).contains(&status) {
            return Err(AiClientError::UnexpectedResponse);
        }

        let limit = self.config.max_response_bytes;
        let mut reader = response
            .into_body()
            .into_reader()
            .take((limit as u64).saturating_add(1));
        let mut raw = Vec::new();
        reader.read_to_end(&mut raw).map_err(|err| {
            if matches!(
                err.kind(),
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
            ) {
                AiClientError::TimedOut
            } else {
                AiClientError::Unreachable
            }
        })?;
        if raw.len() > limit {
            return Err(AiClientError::ResponseTooLarge);
        }

        serde_json::from_slice(&raw).map_err(|_| AiClientError::UnexpectedResponse)
    }
}

impl EndpointProbe for DesktopAiClient {
    fn probe(&self, config: &EndpointConfig, secrets: &ResolvedSecrets) -> EndpointHealthResult {
        self.test_connection(config, secrets)
    }
}

fn health_err(latency_ms: u64, model: String, err: AiClientError) -> EndpointHealthResult {
    EndpointHealthResult {
        ok: false,
        latency_ms,
        model,
        error: Some(Some(err.user_message().to_string())),
    }
}

fn map_ureq_error(err: ureq::Error) -> AiClientError {
    match err {
        ureq::Error::Timeout(_) => AiClientError::TimedOut,
        ureq::Error::TooManyRedirects | ureq::Error::RedirectFailed => {
            AiClientError::RedirectBlocked
        }
        ureq::Error::BodyExceedsLimit(_) => AiClientError::ResponseTooLarge,
        ureq::Error::Io(io_err) if io_err.kind() == std::io::ErrorKind::PermissionDenied => {
            AiClientError::BlockedServerAddress
        }
        ureq::Error::Io(io_err)
            if matches!(
                io_err.kind(),
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
            ) =>
        {
            AiClientError::TimedOut
        }
        _ => AiClientError::Unreachable,
    }
}

fn is_valid_health_response(provider: AiProviderKind, parsed: &Value) -> bool {
    let Some(obj) = parsed.as_object() else {
        return false;
    };
    if obj.get("error").is_some_and(|v| !v.is_null()) {
        return false;
    }
    let key = match provider {
        AiProviderKind::OpenAiCompatible => "choices",
        AiProviderKind::Gemini => "candidates",
    };
    obj.get(key)
        .and_then(Value::as_array)
        .is_some_and(|arr| !arr.is_empty() && arr[0].is_object())
}

fn extract_reply_text(provider: AiProviderKind, parsed: &Value) -> Result<String, AiClientError> {
    let text = match provider {
        AiProviderKind::OpenAiCompatible => {
            let content = parsed
                .get("choices")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(|choice| choice.get("message"))
                .and_then(|msg| msg.get("content"));
            match content {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Array(parts)) => parts
                    .iter()
                    .filter_map(|p| p.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join(""),
                _ => return Err(AiClientError::UnexpectedResponse),
            }
        }
        AiProviderKind::Gemini => {
            let parts = parsed
                .get("candidates")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(|cand| cand.get("content"))
                .and_then(|content| content.get("parts"))
                .and_then(Value::as_array)
                .ok_or(AiClientError::UnexpectedResponse)?;
            parts
                .iter()
                .filter_map(|p| p.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("")
        }
    };

    if text.trim().is_empty() {
        return Err(AiClientError::UnexpectedResponse);
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::mpsc;
    use std::thread;

    use desktop_core::{
        CredentialVault, InMemorySecretStore, SecretPatch, SecretStore, WriteOnlySecrets,
    };

    use super::*;

    fn make_secrets(api_key: Option<&str>, cf_secret: Option<&str>) -> ResolvedSecrets {
        let vault = CredentialVault::new(InMemorySecretStore::new());
        let patch = WriteOnlySecrets {
            api_key: match api_key {
                Some(k) => SecretPatch::Overwrite(k.to_string()),
                None => SecretPatch::Clear,
            },
            cf_access_client_secret: match cf_secret {
                Some(c) => SecretPatch::Overwrite(c.to_string()),
                None => SecretPatch::Clear,
            },
        };
        vault.resolve_secrets(Some(&patch)).expect("resolve")
    }

    fn read_http_request(stream: &mut TcpStream) -> String {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
        let mut data = Vec::new();
        let mut buf = [0u8; 4096];
        let mut content_len: Option<usize> = None;
        let mut header_end: Option<usize> = None;
        loop {
            match stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    data.extend_from_slice(&buf[..n]);
                    if header_end.is_none()
                        && let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n")
                    {
                        let end = pos + 4;
                        header_end = Some(end);
                        let headers = String::from_utf8_lossy(&data[..end]);
                        for line in headers.lines() {
                            if let Some((k, v)) = line.split_once(':')
                                && k.trim().eq_ignore_ascii_case("content-length")
                            {
                                content_len = v.trim().parse::<usize>().ok();
                            }
                        }
                    }
                    if let Some(end) = header_end {
                        let expected = end + content_len.unwrap_or(0);
                        if data.len() >= expected {
                            break;
                        }
                    }
                }
                Err(_) => break,
            }
        }
        String::from_utf8_lossy(&data).to_string()
    }

    fn spawn_one_shot_server(
        response_bytes: Vec<u8>,
    ) -> (u16, mpsc::Receiver<String>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();
        let handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let req = read_http_request(&mut stream);
                let _ = tx.send(req);
                let _ = stream.write_all(&response_bytes);
                let _ = stream.flush();
            }
        });
        (port, rx, handle)
    }

    #[test]
    fn url_validator_blocks_ssrf_metadata_private_trailing_dot_userinfo_and_remote_http() {
        for allowed in [
            "https://api.openai.com/v1",
            "https://generativelanguage.googleapis.com/v1beta",
            "https://notes.example.com",
            "https://1.1.1.1/v1",
            "https://[2606:4700:4700::1111]/v1",
            "http://127.0.0.1:8080/v1",
            "http://127.0.0.1/v1beta",
            "http://localhost:11434/v1",
        ] {
            assert!(
                validate_server_base_url(allowed).is_ok(),
                "expected allowed URL: {allowed}"
            );
        }

        for blocked in [
            // Remote cleartext HTTP
            "http://api.openai.com/v1",
            "http://1.1.1.1/v1",
            "http://192.168.1.10:8080/v1",
            "http://127.0.0.2:8080/v1",
            "http://0.0.0.0:8080/v1",
            "http://localhost.:8080/v1",
            "http://[::1]:8080/v1",
            // HTTPS private, loopback, link-local, CGNAT, cloud metadata
            "https://127.0.0.1/v1",
            "https://localhost/v1",
            "https://sub.localhost/v1",
            "https://10.0.0.1/v1",
            "https://172.16.0.5/v1",
            "https://192.168.0.1/v1",
            "https://100.64.0.1/v1",
            "https://0.0.0.0/v1",
            "https://169.254.169.254/latest/meta-data",
            "https://[fe80::1]/v1",
            "https://[fd00:ec2::254]/v1",
            "https://[::1]/v1",
            "https://[::ffff:127.0.0.1]/v1",
            "https://[::ffff:169.254.169.254]/v1",
            "https://[64:ff9b::169.254.169.254]/v1",
            "https://metadata.google.internal/computeMetadata/v1",
            "https://metadata.google.internal./computeMetadata/v1",
            "https://api.openai.com./v1",
            "https://printer.local/v1",
            "https://service.internal/v1",
            // Credentials, alternate schemes, backslashes, query/fragment, port 0
            "https://user:pass@api.openai.com/v1",
            "https://token@api.openai.com/v1",
            "file:///etc/passwd",
            "ftp://example.com/v1",
            "gopher://127.0.0.1:70/",
            "https://api.openai.com\\@127.0.0.1/v1",
            "https://api.openai.com/v1?key=secret",
            "https://api.openai.com/v1#frag",
            "https://api.openai.com:0/v1",
            // Octal/decimal IPv4 tricks normalized by `url` crate
            "https://2130706433/v1",
            "https://0x7f000001/v1",
            "https://0177.0.0.1/v1",
        ] {
            assert!(
                validate_server_base_url(blocked).is_err(),
                "expected blocked URL: {blocked}"
            );
        }
    }

    #[test]
    fn rejects_crlf_whitespace_in_headers_bad_models_and_oversized_audio_before_network() {
        let client = DesktopAiClient::new();
        let endpoint = EndpointConfig {
            base_url: "http://127.0.0.1:9/v1".to_string(),
            live_model: "gemini-2.5-flash".to_string(),
            consolidator_model: String::new(),
            cf_access_client_id: String::new(),
            thinking_effort_mode: "model-default".to_string(),
            custom_thinking_effort: String::new(),
        };

        for bad_key in [
            "sk-bad\r\nX-Injected: 1",
            "sk-bad\nline",
            "sk-with space",
            "sk-with\ttab",
            "sk-nonascii-é",
            "sk-nul\0byte",
        ] {
            let mut store = InMemorySecretStore::new();
            store.set("api_key", bad_key).unwrap();
            let vault = CredentialVault::new(store);
            let secrets = vault.resolve_secrets(None).unwrap();
            assert_eq!(
                client.run_assistant(&endpoint, &secrets, "hi", ""),
                Err(AiClientError::InvalidAccessKey)
            );
        }

        // Bad CF Access Client ID with CRLF
        let bad_cf_ep = EndpointConfig {
            cf_access_client_id: "svc\r\nevil: 1".to_string(),
            ..endpoint.clone()
        };
        let ok_secrets = make_secrets(Some("sk-valid-key-123"), None);
        assert_eq!(
            client.run_assistant(&bad_cf_ep, &ok_secrets, "hi", ""),
            Err(AiClientError::InvalidPrivateAccessHeader)
        );

        // Path traversal in model name
        let bad_model_ep = EndpointConfig {
            live_model: "../admin".to_string(),
            ..endpoint.clone()
        };
        assert_eq!(
            client.run_assistant(&bad_model_ep, &ok_secrets, "hi", ""),
            Err(AiClientError::InvalidModelName)
        );

        // Audio > 5 MiB rejected BEFORE base64 or network call
        let oversized = vec![0u8; MAX_AUDIO_CHUNK_BYTES + 1];
        assert_eq!(
            client.synthesize_audio_chunk(&endpoint, &ok_secrets, &oversized, "audio/wav", "notes"),
            Err(AiClientError::AudioTooLarge)
        );
        assert_eq!(
            client.synthesize_audio_chunk(&endpoint, &ok_secrets, &[], "audio/wav", "notes"),
            Err(AiClientError::EmptyAudio)
        );
        assert_eq!(
            client.synthesize_audio_chunk(&endpoint, &ok_secrets, b"1234", "text/plain", "notes"),
            Err(AiClientError::UnsupportedAudioFormat)
        );
    }

    #[test]
    fn mock_localhost_openai_and_gemini_requests_succeed_and_send_expected_headers() {
        let openai_body =
            r#"{"choices":[{"message":{"content":"Binary search runs in O(log n)."}}]}"#;
        let openai_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            openai_body.len(),
            openai_body
        );
        let (port, rx, handle) = spawn_one_shot_server(openai_resp.into_bytes());

        let client = DesktopAiClient::new();
        let ep = EndpointConfig {
            base_url: format!("http://127.0.0.1:{port}"),
            live_model: "fast-mode".to_string(),
            consolidator_model: "deep-mode".to_string(),
            cf_access_client_id: "cf-client-id-1".to_string(),
            ..Default::default()
        };
        let secrets = make_secrets(Some("sk-test-secret-xyz"), Some("cf-secret-xyz"));
        let answer = client
            .run_assistant(
                &ep,
                &secrets,
                "Complexity?",
                "Binary search halves the range.",
            )
            .expect("assistant reply");
        assert_eq!(answer, "Binary search runs in O(log n).");
        let captured = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("captured req");
        assert!(captured.starts_with("POST /v1/chat/completions HTTP/1.1\r\n"));
        assert!(
            captured
                .to_ascii_lowercase()
                .contains("authorization: bearer sk-test-secret-xyz")
        );
        assert!(
            captured
                .to_ascii_lowercase()
                .contains("cf-access-client-id: cf-client-id-1")
        );
        assert!(
            captured
                .to_ascii_lowercase()
                .contains("cf-access-client-secret: cf-secret-xyz")
        );
        assert!(captured.contains("\"model\":\"deep-mode\""));
        handle.join().unwrap();

        // Gemini inline_data audio synthesis
        let gemini_body =
            r#"{"candidates":[{"content":{"parts":[{"text":"Lecture note bullet."}]}}]}"#;
        let gemini_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            gemini_body.len(),
            gemini_body
        );
        let (g_port, g_rx, g_handle) = spawn_one_shot_server(gemini_resp.into_bytes());
        let g_ep = EndpointConfig {
            base_url: format!("http://127.0.0.1:{g_port}/v1beta"),
            live_model: "gemini-2.5-flash".to_string(),
            consolidator_model: String::new(),
            cf_access_client_id: String::new(),
            ..Default::default()
        };
        let g_secrets = make_secrets(Some("AIzaTestKey123"), None);
        let synth = client
            .synthesize_audio_chunk(&g_ep, &g_secrets, b"RIFFWAVE", "audio/wav", "Summarize")
            .expect("gemini audio synth");
        assert_eq!(synth, "Lecture note bullet.");
        let g_req = g_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("gemini req");
        assert!(
            g_req.starts_with("POST /v1beta/models/gemini-2.5-flash:generateContent HTTP/1.1\r\n")
        );
        assert!(
            g_req
                .to_ascii_lowercase()
                .contains("x-goog-api-key: aizatestkey123")
        );
        assert!(
            !g_req.contains("?key="),
            "API key must never be placed in URL query"
        );
        assert!(g_req.contains("\"inline_data\""));
        assert!(g_req.contains("\"mime_type\":\"audio/wav\""));
        g_handle.join().unwrap();

        // test_connection returns ok=true
        let ping_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            openai_body.len(),
            openai_body
        );
        let (p_port, _p_rx, p_handle) = spawn_one_shot_server(ping_resp.into_bytes());
        let p_ep = EndpointConfig {
            base_url: format!("http://127.0.0.1:{p_port}/v1"),
            live_model: "fast-mode".to_string(),
            consolidator_model: String::new(),
            cf_access_client_id: String::new(),
            ..Default::default()
        };
        let health = client.probe(&p_ep, &secrets);
        assert!(health.ok);
        assert_eq!(health.model, "fast-mode");
        assert_eq!(health.error, Some(None));
        p_handle.join().unwrap();

        // OpenAI-compatible input_audio synthesis format
        let oa_audio_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            openai_body.len(),
            openai_body
        );
        let (oa_port, oa_rx, oa_handle) = spawn_one_shot_server(oa_audio_resp.into_bytes());
        let oa_ep = EndpointConfig {
            base_url: format!("http://127.0.0.1:{oa_port}/v1"),
            live_model: "fast-mode".to_string(),
            consolidator_model: String::new(),
            cf_access_client_id: String::new(),
            ..Default::default()
        };
        let oa_synth = client
            .synthesize_audio_chunk(&oa_ep, &secrets, b"OggS", "audio/ogg", "Transcribe")
            .expect("openai audio synth");
        assert_eq!(oa_synth, "Binary search runs in O(log n).");
        let oa_req = oa_rx.recv_timeout(Duration::from_secs(2)).expect("oa req");
        assert!(oa_req.contains("\"type\":\"input_audio\""));
        assert!(oa_req.contains("\"format\":\"ogg\""));
        oa_handle.join().unwrap();
    }

    #[test]
    fn mock_localhost_blocks_redirects_oversized_responses_and_redacts_401() {
        let secrets = make_secrets(Some("super-secret-token-never-echo"), None);

        // 302 Redirect must NOT be followed
        let redir_resp = b"HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec();
        let (r_port, _r_rx, r_handle) = spawn_one_shot_server(redir_resp);
        let client = DesktopAiClient::with_config(AiClientConfig {
            max_response_bytes: 64,
            ..AiClientConfig::default()
        });
        let r_ep = EndpointConfig {
            base_url: format!("http://127.0.0.1:{r_port}/v1"),
            live_model: "fast-mode".to_string(),
            consolidator_model: String::new(),
            cf_access_client_id: String::new(),
            ..Default::default()
        };
        let err = client
            .run_assistant(&r_ep, &secrets, "hello", "")
            .expect_err("redirect blocked");
        assert_eq!(err, AiClientError::RedirectBlocked);
        assert!(!err.user_message().contains("169.254"));
        r_handle.join().unwrap();

        // Response exceeding max_response_bytes cap fails closed
        let huge_body = format!(
            r#"{{"choices":[{{"message":{{"content":"{}"}}}}]}}"#,
            "a".repeat(256)
        );
        let huge_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            huge_body.len(),
            huge_body
        );
        let (h_port, _h_rx, h_handle) = spawn_one_shot_server(huge_resp.into_bytes());
        let h_ep = EndpointConfig {
            base_url: format!("http://127.0.0.1:{h_port}/v1"),
            ..r_ep.clone()
        };
        assert_eq!(
            client.run_assistant(&h_ep, &secrets, "hello", ""),
            Err(AiClientError::ResponseTooLarge)
        );
        h_handle.join().unwrap();

        // 401 never echoes server body or raw API key
        let unauth_body = r#"{"error":"invalid key super-secret-token-never-echo"}"#;
        let unauth_resp = format!(
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            unauth_body.len(),
            unauth_body
        );
        let (u_port, _u_rx, u_handle) = spawn_one_shot_server(unauth_resp.into_bytes());
        let u_ep = EndpointConfig {
            base_url: format!("http://127.0.0.1:{u_port}/v1"),
            ..r_ep
        };
        let health = client.test_connection(&u_ep, &secrets);
        assert!(!health.ok);
        let msg = health.error.flatten().expect("error msg");
        assert_eq!(msg, MSG_AI_UNAUTHORIZED);
        assert!(!msg.contains("super-secret-token-never-echo"));
        u_handle.join().unwrap();

        // Healthy Gemini 2.5 Flash thinking/MAX_TOKENS response without `parts` text succeeds probe
        let g_max_body =
            r#"{"candidates":[{"content":{"role":"model"},"finishReason":"MAX_TOKENS"}]}"#;
        let g_max_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            g_max_body.len(),
            g_max_body
        );
        let (gm_port, _gm_rx, gm_handle) = spawn_one_shot_server(g_max_resp.into_bytes());
        let gm_ep = EndpointConfig {
            base_url: format!("http://127.0.0.1:{gm_port}/v1beta"),
            live_model: "gemini-2.5-flash".to_string(),
            consolidator_model: String::new(),
            cf_access_client_id: String::new(),
            ..Default::default()
        };
        let gm_health = DesktopAiClient::new().test_connection(&gm_ep, &secrets);
        assert!(gm_health.ok, "expected Gemini MAX_TOKENS probe to pass");
        assert_eq!(gm_health.error, Some(None));
        gm_handle.join().unwrap();

        // Empty-content 1-token OpenAI reasoning response succeeds probe
        let oa_empty_body = r#"{"choices":[{"message":{"role":"assistant","content":""},"finish_reason":"length"}]}"#;
        let oa_empty_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            oa_empty_body.len(),
            oa_empty_body
        );
        let (oe_port, _oe_rx, oe_handle) = spawn_one_shot_server(oa_empty_resp.into_bytes());
        let oe_ep = EndpointConfig {
            base_url: format!("http://127.0.0.1:{oe_port}/v1"),
            live_model: "reasoning-mode".to_string(),
            consolidator_model: String::new(),
            cf_access_client_id: String::new(),
            ..Default::default()
        };
        assert!(DesktopAiClient::new().test_connection(&oe_ep, &secrets).ok);
        oe_handle.join().unwrap();

        // Non-AI JSON `{}` and empty `{"candidates":[]}` still fail probe with UnexpectedResponse
        for bogus in ["{}", r#"{"candidates":[]}"#, r#"{"error":"bad"}"#] {
            let bogus_resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                bogus.len(),
                bogus
            );
            let (b_port, _b_rx, b_handle) = spawn_one_shot_server(bogus_resp.into_bytes());
            let b_ep = EndpointConfig {
                base_url: format!("http://127.0.0.1:{b_port}/v1beta"),
                live_model: "gemini-2.5-flash".to_string(),
                consolidator_model: String::new(),
                cf_access_client_id: String::new(),
                ..Default::default()
            };
            let b_health = DesktopAiClient::new().test_connection(&b_ep, &secrets);
            assert!(!b_health.ok, "expected bogus body {bogus} to fail probe");
            assert_eq!(
                b_health.error.flatten().as_deref(),
                Some(MSG_AI_UNEXPECTED_RESPONSE)
            );
            b_handle.join().unwrap();
        }
    }
}
