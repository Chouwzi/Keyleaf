import Foundation
import Security

// Fail-closed KeychainVault and SecretBackend abstraction.
// Stores ONLY secret credentials (`api_key`, `cf_access_client_secret`) via Security.framework
// (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, optional App Group access group).
// Non-secret StudioPreferences, EndpointConfig, and AppTheme live in KeyleafSQLiteStore so
// vault corruption NEVER wipes user preferences.

public enum SecretKeys: Sendable {
    public static let apiKey = "api_key"
    public static let cfAccessClientSecret = "cf_access_client_secret"
}

public enum SecretBackendError: Error, Sendable, Equatable, CustomStringConvertible {
    case corrupted
    case unavailable(String)

    public var description: String {
        switch self {
        case .corrupted:
            return "stored credential is corrupted"
        case .unavailable(let reason):
            return "credential store unavailable: \(reason)"
        }
    }
}

public enum VaultError: Error, Sendable, Equatable, CustomStringConvertible {
    case validation(String)
    case corrupted
    case unavailable(String)

    public var description: String {
        switch self {
        case .validation(let msg):
            return "validation error: \(msg)"
        case .corrupted:
            return "credential vault is corrupted"
        case .unavailable(let msg):
            return "credential store unavailable: \(msg)"
        }
    }
}

/// Platform-agnostic secret storage backend implemented by Security.framework Keychain
/// in production and `InMemorySecretBackend` in deterministic tests.
public protocol SecretBackend: Sendable {
    func get(_ key: String) throws -> String?
    func set(_ key: String, value: String) throws
    func delete(_ key: String) throws
}

/// Thread-safe in-memory `SecretBackend` for deterministic tests. Redacts all values in logs.
public final class InMemorySecretBackend: SecretBackend, @unchecked Sendable, CustomStringConvertible, CustomDebugStringConvertible {
    private let lock = NSLock()
    private var entries: [String: String] = [:]

    public init() {}

    public func get(_ key: String) throws -> String? {
        lock.withLock { entries[key] }
    }

    public func set(_ key: String, value: String) throws {
        lock.withLock { entries[key] = value }
    }

    public func delete(_ key: String) throws {
        lock.withLock { _ = entries.removeValue(forKey: key) }
    }

    public var description: String {
        let keys = lock.withLock { entries.keys.sorted() }
        return "InMemorySecretBackend(storedKeys: \(keys))"
    }

    public var debugDescription: String { description }
}

/// Apple Keychain Services backend using `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`
/// with optional Keychain Access Group support for App Group / Extension credential sharing.
public final class KeychainSecretBackend: SecretBackend, Sendable, CustomStringConvertible, CustomDebugStringConvertible {
    public static let defaultService = "com.keyleaf.apple.vault"

    public let service: String
    public let accessGroup: String?

    public init(service: String = defaultService, accessGroup: String? = nil) {
        self.service = service
        self.accessGroup = accessGroup
    }

    private func baseQuery(for key: String) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
        if let accessGroup, !accessGroup.isEmpty {
            query[kSecAttrAccessGroup as String] = accessGroup
        }
        return query
    }

    public func get(_ key: String) throws -> String? {
        var query = baseQuery(for: key)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        switch status {
        case errSecItemNotFound:
            return nil
        case errSecSuccess:
            guard let data = result as? Data,
                  let decoded = String(data: data, encoding: .utf8) else {
                throw SecretBackendError.corrupted
            }
            return decoded
        case errSecDecode, errSecAuthFailed:
            throw SecretBackendError.corrupted
        default:
            throw SecretBackendError.unavailable("Keychain read failed (OSStatus \(status))")
        }
    }

    public func set(_ key: String, value: String) throws {
        let encoded = Data(value.utf8)
        let base = baseQuery(for: key)
        var addQuery = base
        addQuery[kSecValueData as String] = encoded
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        if addStatus == errSecSuccess {
            return
        }
        if addStatus == errSecDuplicateItem {
            let updateAttrs: [String: Any] = [
                kSecValueData as String: encoded,
                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            ]
            let updateStatus = SecItemUpdate(base as CFDictionary, updateAttrs as CFDictionary)
            if updateStatus == errSecSuccess {
                return
            }
            if updateStatus == errSecDecode || updateStatus == errSecAuthFailed {
                throw SecretBackendError.corrupted
            }
            throw SecretBackendError.unavailable("Keychain update failed (OSStatus \(updateStatus))")
        }
        if addStatus == errSecDecode || addStatus == errSecAuthFailed {
            throw SecretBackendError.corrupted
        }
        throw SecretBackendError.unavailable("Keychain write failed (OSStatus \(addStatus))")
    }

    public func delete(_ key: String) throws {
        let status = SecItemDelete(baseQuery(for: key) as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound {
            return
        }
        if status == errSecDecode || status == errSecAuthFailed {
            throw SecretBackendError.corrupted
        }
        throw SecretBackendError.unavailable("Keychain delete failed (OSStatus \(status))")
    }

    public var description: String {
        "KeychainSecretBackend(service: \(service), hasAccessGroup: \(accessGroup != nil))"
    }

    public var debugDescription: String { description }
}

/// Non-secret vault health flags.
public struct VaultHealth: Sendable, Equatable {
    public let hasApiKey: Bool
    public let hasCfAccess: Bool
    public let vaultStatus: VaultStatus

    public init(hasApiKey: Bool, hasCfAccess: Bool, vaultStatus: VaultStatus) {
        self.hasApiKey = hasApiKey
        self.hasCfAccess = hasCfAccess
        self.vaultStatus = vaultStatus
    }

    public static let corrupted = VaultHealth(
        hasApiKey: false,
        hasCfAccess: false,
        vaultStatus: .corrupted
    )
}

/// Ephemeral host-side resolved secrets for outbound authenticated requests.
/// Intentionally does NOT conform to `Encodable`/`Codable` and redacts all values in logs.
public struct ResolvedSecrets: Sendable, Equatable, CustomStringConvertible, CustomDebugStringConvertible {
    public let apiKey: String?
    public let cfAccessClientSecret: String?

    public init(apiKey: String?, cfAccessClientSecret: String?) {
        self.apiKey = apiKey
        self.cfAccessClientSecret = cfAccessClientSecret
    }

    public var description: String {
        let apiDisplay = apiKey == nil ? "nil" : "[REDACTED]"
        let cfDisplay = cfAccessClientSecret == nil ? "nil" : "[REDACTED]"
        return "ResolvedSecrets(apiKey: \(apiDisplay), cfAccessClientSecret: \(cfDisplay))"
    }

    public var debugDescription: String { description }
}

/// Fail-closed credential vault managing ONLY secret credentials via `SecretBackend`.
public final class KeychainVault: Sendable, CustomStringConvertible, CustomDebugStringConvertible {
    public let backend: any SecretBackend

    public init(backend: any SecretBackend) {
        self.backend = backend
    }

    /// Probes both secret keys fail-closed. Any backend corruption or unavailability
    /// reports `VaultStatus.corrupted` with `hasApiKey = false, hasCfAccess = false`.
    public func health() -> VaultHealth {
        do {
            let apiKey = try backend.get(SecretKeys.apiKey)
            let cfSecret = try backend.get(SecretKeys.cfAccessClientSecret)
            return VaultHealth(
                hasApiKey: apiKey.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false,
                hasCfAccess: cfSecret.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false,
                vaultStatus: .ok
            )
        } catch {
            return .corrupted
        }
    }

    /// Applies tri-state partial-secret updates (`preserve` / `clear` / `overwrite`).
    /// Propagates backend failures as `VaultError.corrupted` / `VaultError.unavailable` so
    /// failed writes or revocations are NEVER silently reported as success.
    public func applyPatch(_ patch: WriteOnlySecrets) throws -> VaultHealth {
        do {
            try patch.validate()
        } catch {
            throw VaultError.validation(String(describing: error))
        }
        guard patch.hasAnyEdit else {
            return health()
        }

        try applySingleSecret(key: SecretKeys.apiKey, patch: patch.apiKey)
        try applySingleSecret(key: SecretKeys.cfAccessClientSecret, patch: patch.cfAccessClientSecret)
        return health()
    }

    /// Clears all vaulted secrets, attempting every key independently before probing health.
    /// Recovers from corrupted entries when backend deletion succeeds, or fails closed if any delete fails.
    public func reset() -> VaultHealth {
        var hadDeleteError = false
        do {
            try backend.delete(SecretKeys.apiKey)
        } catch {
            hadDeleteError = true
        }
        do {
            try backend.delete(SecretKeys.cfAccessClientSecret)
        } catch {
            hadDeleteError = true
        }
        if hadDeleteError {
            return .corrupted
        }
        return health()
    }

    /// Emits a strictly redacted `VaultProjection` using an explicit `VaultHealth` snapshot.
    public func project(
        health: VaultHealth,
        theme: AppTheme,
        endpoint: EndpointConfig,
        preferences: StudioPreferences,
        capabilities: HostCapabilities
    ) -> VaultProjection {
        VaultProjection(
            theme: theme,
            endpoint: endpoint,
            hasApiKey: health.hasApiKey,
            hasCfAccess: health.hasCfAccess,
            vaultStatus: health.vaultStatus,
            preferences: preferences,
            capabilities: capabilities
        )
    }

    /// Emits a strictly redacted `VaultProjection` combining current vault health flags with
    /// non-secret configuration read from `KeyleafSQLiteStore`.
    public func project(
        theme: AppTheme,
        endpoint: EndpointConfig,
        preferences: StudioPreferences,
        capabilities: HostCapabilities
    ) -> VaultProjection {
        project(
            health: health(),
            theme: theme,
            endpoint: endpoint,
            preferences: preferences,
            capabilities: capabilities
        )
    }

    /// Resolves effective host-side secrets for outbound requests, applying optional ephemeral
    /// overrides without mutating persisted Keychain entries.
    public func resolveSecrets(overrides: WriteOnlySecrets? = nil) throws -> ResolvedSecrets {
        if let overrides {
            do {
                try overrides.validate()
            } catch {
                throw VaultError.validation(String(describing: error))
            }
        }
        let apiKey = try resolveSingleSecret(key: SecretKeys.apiKey, patch: overrides?.apiKey)
        let cfSecret = try resolveSingleSecret(
            key: SecretKeys.cfAccessClientSecret,
            patch: overrides?.cfAccessClientSecret
        )
        return ResolvedSecrets(apiKey: apiKey, cfAccessClientSecret: cfSecret)
    }

    private func mapBackendError(_ error: any Error) -> VaultError {
        if let backendErr = error as? SecretBackendError {
            switch backendErr {
            case .corrupted: return .corrupted
            case .unavailable(let msg): return .unavailable(msg)
            }
        }
        return .unavailable(error.localizedDescription)
    }

    private func applySingleSecret(key: String, patch: SecretPatch) throws {
        do {
            switch patch {
            case .preserve:
                return
            case .clear:
                try backend.delete(key)
            case .overwrite(let value):
                try backend.set(key, value: value)
            }
        } catch {
            throw mapBackendError(error)
        }
    }

    private func resolveSingleSecret(key: String, patch: SecretPatch?) throws -> String? {
        switch patch {
        case .clear:
            return nil
        case .overwrite(let value):
            return value
        case nil, .preserve:
            do {
                return try backend.get(key)
            } catch {
                throw mapBackendError(error)
            }
        }
    }

    public var description: String {
        let h = health()
        return "KeychainVault(hasApiKey: \(h.hasApiKey), hasCfAccess: \(h.hasCfAccess), vaultStatus: \(h.vaultStatus.rawValue))"
    }

    public var debugDescription: String { description }
}
