import Foundation

// Pure, deterministic WebView navigation, script-message origin, and safe JS push policies
// shared between KeyleafCore unit tests (macos-15 `swift test`) and the KeyleafIOS shell.

public struct LoopbackOriginSpec: Sendable, Equatable, Hashable {
    public let port: UInt16
    public let launchToken: String

    public init(port: UInt16, launchToken: String) {
        self.port = port
        self.launchToken = launchToken
    }

    public var isValid: Bool {
        guard port > 0, !launchToken.isEmpty else { return false }
        for byte in launchToken.utf8 {
            let isUpper = byte >= 0x41 && byte <= 0x5A
            let isLower = byte >= 0x61 && byte <= 0x7A
            let isDigit = byte >= 0x30 && byte <= 0x39
            let isSafePunct = byte == 0x2D || byte == 0x5F
            if !(isUpper || isLower || isDigit || isSafePunct) {
                return false
            }
        }
        return true
    }

    public var baseURL: URL? {
        guard isValid else { return nil }
        return URL(string: "http://127.0.0.1:\(port)/\(launchToken)/")
    }
}

public enum WebViewNavigationDecision: Sendable, Equatable {
    case allowInWebView
    case openInSafariViewController(URL)
    case block(reason: String)
}

public enum WebViewNavigationPolicy: Sendable {
    /// Classifies a WKWebView navigation target fail-closed:
    /// - `.allowInWebView`: ONLY main-frame `http://127.0.0.1:<port>/<launchToken>/...` with clean path
    /// - `.openInSafariViewController(URL)`: ONLY main-frame non-loopback `https://` URLs without credentials
    /// - `.block`: all subframes, external `http://`, `https://` loopback, `file://`, `javascript:`,
    ///   `data:`, `tel:`, wrong port/token, embedded credentials, or path traversal segments
    public static func classify(
        url: URL?,
        isMainFrame: Bool,
        allowedLoopbackOrigin: LoopbackOriginSpec
    ) -> WebViewNavigationDecision {
        guard isMainFrame else {
            return .block(reason: "subframe navigation blocked")
        }
        guard let url else {
            return .block(reason: "missing URL")
        }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: true) else {
            return .block(reason: "malformed URL")
        }
        if components.user != nil || components.password != nil {
            return .block(reason: "embedded URL credentials blocked")
        }
        guard let scheme = components.scheme?.lowercased(), !scheme.isEmpty else {
            return .block(reason: "missing URL scheme")
        }

        switch scheme {
        case "http":
            return classifyLoopbackHTTP(components: components, allowed: allowedLoopbackOrigin)
        case "https":
            return classifyExternalHTTPS(url: url, components: components)
        default:
            return .block(reason: "disallowed URL scheme '\(scheme)'")
        }
    }

    private static func classifyLoopbackHTTP(
        components: URLComponents,
        allowed: LoopbackOriginSpec
    ) -> WebViewNavigationDecision {
        guard allowed.isValid else {
            return .block(reason: "invalid loopback origin configuration")
        }
        guard let host = components.host?.lowercased(), host == "127.0.0.1" else {
            return .block(reason: "cleartext http blocked for non-loopback host")
        }
        guard let port = components.port, port == Int(allowed.port) else {
            return .block(reason: "loopback port mismatch")
        }

        let rawPath = components.percentEncodedPath
        guard rawPath.hasPrefix("/"), !rawPath.hasPrefix("//") else {
            return .block(reason: "invalid loopback path prefix")
        }
        if containsUnsafeRawBytes(rawPath) {
            return .block(reason: "unsafe characters in loopback path")
        }
        if let query = components.percentEncodedQuery, containsUnsafeRawBytes(query) {
            return .block(reason: "unsafe characters in loopback query")
        }
        if let fragment = components.percentEncodedFragment, containsUnsafeRawBytes(fragment) {
            return .block(reason: "unsafe characters in loopback fragment")
        }

        let afterLeadingSlash = rawPath.dropFirst()
        guard let slashIdx = afterLeadingSlash.firstIndex(of: "/") else {
            let tokenCandidate = String(afterLeadingSlash)
            _ = LoopbackRequestValidator.constantTimeEquals(tokenCandidate, allowed.launchToken)
            return .block(reason: "loopback path missing trailing slash after launch token")
        }

        let tokenSegment = String(afterLeadingSlash[..<slashIdx])
        let rawRelative = String(afterLeadingSlash[afterLeadingSlash.index(after: slashIdx)...])
        guard LoopbackRequestValidator.constantTimeEquals(tokenSegment, allowed.launchToken) else {
            return .block(reason: "loopback launch token mismatch")
        }

        guard let decodedRelative = strictPercentDecode(rawRelative) else {
            return .block(reason: "invalid percent-encoding in loopback path")
        }
        if containsUnsafeDecodedBytes(decodedRelative) || decodedRelative.hasPrefix("/") {
            return .block(reason: "unsafe decoded loopback path")
        }
        for segment in decodedRelative.split(separator: "/", omittingEmptySubsequences: false) {
            if segment == "." || segment == ".." {
                return .block(reason: "path traversal segment in loopback URL")
            }
        }

        return .allowInWebView
    }

    private static func classifyExternalHTTPS(
        url: URL,
        components: URLComponents
    ) -> WebViewNavigationDecision {
        guard let host = components.host?.lowercased(), !host.isEmpty else {
            return .block(reason: "https URL missing host")
        }
        if host.utf8.contains(where: { $0 <= 0x20 || $0 == 0x7F }) {
            return .block(reason: "https URL contains invalid host characters")
        }
        if isLoopbackOrUnspecifiedHost(host) {
            return .block(reason: "https navigation to loopback host blocked")
        }
        if let port = components.port, (port < 1 || port > 65_535) {
            return .block(reason: "https URL port out of range")
        }
        return .openInSafariViewController(url)
    }

    private static func isLoopbackOrUnspecifiedHost(_ host: String) -> Bool {
        var normalized = host.lowercased()
        while normalized.hasSuffix(".") {
            normalized.removeLast()
        }
        if normalized.hasPrefix("[") && normalized.hasSuffix("]") {
            normalized = String(normalized.dropFirst().dropLast())
        }
        guard !normalized.isEmpty else {
            return true
        }
        if normalized == "localhost"
            || normalized.hasSuffix(".localhost")
            || normalized == "127.0.0.1"
            || normalized.hasPrefix("127.")
            || normalized == "::1"
            || normalized == "0:0:0:0:0:0:0:1"
            || normalized == "0.0.0.0"
            || normalized == "::"
            || normalized == "0:0:0:0:0:0:0:0"
            || normalized.hasPrefix("::ffff:127.")
            || normalized.hasPrefix("::ffff:0.0.0.0")
            || normalized.hasPrefix("169.254.")
            || normalized.hasPrefix("::ffff:169.254.")
            || normalized == "fd00:ec2::254"
            || normalized == "metadata.google.internal"
            || normalized == "metadata.goog"
            || normalized == "metadata" {
            return true
        }
        // IPv6 link-local range fe80::/10 (fe80..febf)
        if normalized.contains(":"),
           normalized.hasPrefix("fe8")
            || normalized.hasPrefix("fe9")
            || normalized.hasPrefix("fea")
            || normalized.hasPrefix("feb") {
            return true
        }
        return false
    }

    private static func containsUnsafeRawBytes(_ raw: String) -> Bool {
        for byte in raw.utf8 {
            if byte < 0x20 || byte == 0x7F || byte == 0x5C {
                return true
            }
        }
        return false
    }

    private static func containsUnsafeDecodedBytes(_ decoded: String) -> Bool {
        for byte in decoded.utf8 {
            if byte == 0x00 || byte < 0x20 || byte == 0x7F || byte == 0x5C {
                return true
            }
        }
        return false
    }

    private static func hexNibble(_ byte: UInt8) -> UInt8? {
        switch byte {
        case 0x30...0x39: return byte - 0x30
        case 0x41...0x46: return byte - 0x41 + 10
        case 0x61...0x66: return byte - 0x61 + 10
        default: return nil
        }
    }

    private static func strictPercentDecode(_ input: String) -> String? {
        let bytes = Array(input.utf8)
        var out = [UInt8]()
        out.reserveCapacity(bytes.count)
        var idx = 0
        while idx < bytes.count {
            let b = bytes[idx]
            if b == 0x25 {
                guard idx + 2 < bytes.count,
                      let hi = hexNibble(bytes[idx + 1]),
                      let lo = hexNibble(bytes[idx + 2]) else {
                    return nil
                }
                out.append((hi << 4) | lo)
                idx += 3
            } else {
                out.append(b)
                idx += 1
            }
        }
        return String(bytes: out, encoding: .utf8)
    }
}

public enum WebViewMessageOriginPolicy: Sendable {
    /// Verifies that an inbound `WKScriptMessage` came strictly from the top-level main frame
    /// loaded over the exact local loopback origin `http://127.0.0.1:<expectedPort>`.
    public static func isTrusted(
        isMainFrame: Bool,
        scheme: String?,
        host: String?,
        port: Int,
        expectedPort: UInt16
    ) -> Bool {
        guard isMainFrame, expectedPort > 0 else {
            return false
        }
        guard let scheme = scheme?.lowercased(), scheme == "http" else {
            return false
        }
        guard let host = host?.lowercased(), host == "127.0.0.1" else {
            return false
        }
        return port == Int(expectedPort)
    }

    /// Defense-in-depth verification pinning BOTH `WKSecurityOrigin` (`http://127.0.0.1:<port>`)
    /// AND the frame's request URL path token (`/<launchToken>/...`).
    public static func isTrustedMessage(
        isMainFrame: Bool,
        scheme: String?,
        host: String?,
        port: Int,
        requestURL: URL?,
        expectedOrigin: LoopbackOriginSpec
    ) -> Bool {
        guard isTrusted(
            isMainFrame: isMainFrame,
            scheme: scheme,
            host: host,
            port: port,
            expectedPort: expectedOrigin.port
        ) else {
            return false
        }
        return WebViewNavigationPolicy.classify(
            url: requestURL,
            isMainFrame: isMainFrame,
            allowedLoopbackOrigin: expectedOrigin
        ) == .allowInWebView
    }
}

public enum WebKitScriptError: Error, Sendable, Equatable, CustomStringConvertible {
    case emptyFrame
    case frameTooLarge(Int)
    case invalidJSON

    public var description: String {
        switch self {
        case .emptyFrame:
            return "Host-to-web frame JSON must not be empty"
        case .frameTooLarge(let bytes):
            return "Host-to-web frame JSON exceeds limit (\(bytes) bytes)"
        case .invalidJSON:
            return "Host-to-web frame must be a valid JSON object"
        }
    }
}

public struct AsyncJavaScriptInvocation: Sendable, Equatable {
    public let functionBody: String
    public let arguments: [String: String]

    public init(functionBody: String, arguments: [String: String]) {
        self.functionBody = functionBody
        self.arguments = arguments
    }
}

/// Builds injection-safe `WKWebView.callAsyncJavaScript` invocations delivering HostLink frames
/// through structured `arguments:` parameters with zero JS string interpolation.
public enum WebKitScriptBuilder: Sendable {
    public static let maxOutboundFrameBytes: Int = 4 * 1024 * 1024 // 4 MiB ceiling
    public static let frameArgumentKey: String = "frameJson"

    public static let receiveFunctionBody: String =
        "if (typeof window.\(KeyleafSharedConstants.webkitReceiveFunctionName) === 'function') { window.\(KeyleafSharedConstants.webkitReceiveFunctionName)(\(frameArgumentKey)); }"

    public static func buildReceiveInvocation(frameJson: String) throws -> AsyncJavaScriptInvocation {
        let byteCount = frameJson.utf8.count
        guard byteCount > 0 else {
            throw WebKitScriptError.emptyFrame
        }
        guard byteCount <= maxOutboundFrameBytes else {
            throw WebKitScriptError.frameTooLarge(byteCount)
        }
        guard let data = frameJson.data(using: .utf8),
              let parsed = try? JSONSerialization.jsonObject(with: data, options: []),
              parsed is [String: Any] else {
            throw WebKitScriptError.invalidJSON
        }
        return AsyncJavaScriptInvocation(
            functionBody: receiveFunctionBody,
            arguments: [frameArgumentKey: frameJson]
        )
    }

    public static func buildReceiveInvocation(frame: HostToWebFrame) throws -> AsyncJavaScriptInvocation {
        let encoded = try HostLinkCodec.encode(frame)
        return try buildReceiveInvocation(frameJson: encoded)
    }
}
