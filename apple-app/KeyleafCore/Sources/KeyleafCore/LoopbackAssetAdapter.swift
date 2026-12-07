import Foundation
import Network
import Security

public enum LoopbackAssetError: Error, Sendable, Equatable, CustomStringConvertible {
    case tokenGenerationFailed(OSStatus)
    case invalidConfiguration(String)
    case listenerFailed(String)
    case notStarted

    public var description: String {
        switch self {
        case .tokenGenerationFailed(let status):
            return "Failed to generate CSPRNG loopback token (OSStatus \(status))"
        case .invalidConfiguration(let msg):
            return "Invalid loopback adapter configuration: \(msg)"
        case .listenerFailed(let msg):
            return "Loopback listener failed: \(msg)"
        case .notStarted:
            return "Loopback asset adapter is not running"
        }
    }
}

public enum LoopbackHTTPMethod: String, Sendable, Equatable {
    case get = "GET"
    case head = "HEAD"
}

public enum LoopbackValidationResult: Sendable, Equatable {
    case allowed(fileURL: URL, method: LoopbackHTTPMethod, mimeType: String)
    case rejected(statusCode: Int, reason: String)
}

public enum LoopbackSecurityHeaders: Sendable {
    public static let contentSecurityPolicy: String =
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

    public static let standardHeaders: [(String, String)] = [
        ("Content-Security-Policy", contentSecurityPolicy),
        ("X-Content-Type-Options", "nosniff"),
        ("Cache-Control", "no-store"),
        ("Referrer-Policy", "no-referrer"),
        ("Cross-Origin-Resource-Policy", "same-origin"),
    ]
}

public enum LoopbackTokenGenerator: Sendable {
    private static let hexDigits: [UInt8] = Array("0123456789abcdef".utf8)

    /// Generates a cryptographically secure 256-bit (64 lowercase hex char) per-launch token.
    public static func generate256BitHexToken() throws -> String {
        var randomBytes = [UInt8](repeating: 0, count: 32)
        let status = SecRandomCopyBytes(kSecRandomDefault, randomBytes.count, &randomBytes)
        guard status == errSecSuccess else {
            throw LoopbackAssetError.tokenGenerationFailed(status)
        }
        var hexBytes = [UInt8]()
        hexBytes.reserveCapacity(64)
        for byte in randomBytes {
            hexBytes.append(hexDigits[Int(byte >> 4)])
            hexBytes.append(hexDigits[Int(byte & 0x0F)])
        }
        return String(decoding: hexBytes, as: UTF8.self)
    }
}

/// Pure, deterministic HTTP request validator for `LoopbackAssetAdapter`.
///
/// Enforces:
/// - `GET` / `HEAD` only
/// - Exact single `Host: 127.0.0.1:<port>` header (blocks DNS rebinding & Host spoofing)
/// - Constant-time byte comparison on the per-launch 256-bit token
/// - Strict UTF-8 percent-decoding BEFORE path normalization
/// - Canonicalized `standardizedFileURL` + symlink resolution containment inside `rootURL`
public enum LoopbackRequestValidator: Sendable {
    public static let maxStaticAssetBytes: Int = 64 * 1024 * 1024 // 64 MiB ceiling for bundled static assets

    /// Constant-time UTF-8 byte comparison with zero early return on content mismatch.
    public static func constantTimeEquals(_ candidate: String, _ expected: String) -> Bool {
        let a = Array(candidate.utf8)
        let b = Array(expected.utf8)
        var diff: UInt = UInt(a.count ^ b.count)
        let count = max(a.count, b.count)
        for i in 0..<count {
            let ba: UInt8 = i < a.count ? a[i] : 0
            let bb: UInt8 = i < b.count ? b[i] : 0
            diff |= UInt(ba ^ bb)
        }
        return diff == 0
    }

    public static func validate(
        rawRequestLine: String,
        headers: [String: String],
        expectedToken: String,
        expectedPort: UInt16,
        rootURL: URL,
        maxAssetBytes: Int = maxStaticAssetBytes
    ) -> LoopbackValidationResult {
        let headerPairs = headers.map { ($0.key, $0.value) }
        return validate(
            rawRequestLine: rawRequestLine,
            headerPairs: headerPairs,
            expectedToken: expectedToken,
            expectedPort: expectedPort,
            rootURL: rootURL,
            maxAssetBytes: maxAssetBytes
        )
    }

    public static func validate(
        rawRequestLine: String,
        headerPairs: [(name: String, value: String)],
        expectedToken: String,
        expectedPort: UInt16,
        rootURL: URL,
        maxAssetBytes: Int = maxStaticAssetBytes
    ) -> LoopbackValidationResult {
        guard !expectedToken.isEmpty else {
            return .rejected(statusCode: 403, reason: "Forbidden")
        }

        // 1. Parse HTTP request line: METHOD TARGET HTTP/1.x
        let parts = rawRequestLine.split(separator: " ", omittingEmptySubsequences: false)
        guard parts.count == 3 else {
            return .rejected(statusCode: 400, reason: "Bad Request")
        }
        let methodRaw = String(parts[0])
        let targetRaw = String(parts[1])
        let versionRaw = String(parts[2])

        guard versionRaw == "HTTP/1.1" || versionRaw == "HTTP/1.0" else {
            return .rejected(statusCode: 400, reason: "Bad Request")
        }

        guard let method = LoopbackHTTPMethod(rawValue: methodRaw) else {
            return .rejected(statusCode: 405, reason: "Method Not Allowed")
        }

        // 2. Enforce strictly one Host header equal to 127.0.0.1:<port>
        let hostValues = headerPairs.compactMap { pair -> String? in
            pair.name.lowercased() == "host"
                ? pair.value.trimmingCharacters(in: .whitespaces)
                : nil
        }
        let expectedHost = "127.0.0.1:\(expectedPort)"
        guard hostValues.count == 1, hostValues[0] == expectedHost else {
            return .rejected(statusCode: 403, reason: "Forbidden")
        }

        // 3. Validate raw request target shape (origin-form only, no control chars/nulls/backslashes)
        guard targetRaw.hasPrefix("/"), !targetRaw.hasPrefix("//") else {
            return .rejected(statusCode: 403, reason: "Forbidden")
        }
        if containsUnsafeRawBytes(targetRaw) {
            return .rejected(statusCode: 403, reason: "Forbidden")
        }

        // Strip query string; reject fragment in HTTP request-target
        if targetRaw.contains("#") {
            return .rejected(statusCode: 400, reason: "Bad Request")
        }
        let rawPath: String
        if let qIdx = targetRaw.firstIndex(of: "?") {
            rawPath = String(targetRaw[..<qIdx])
        } else {
            rawPath = targetRaw
        }

        // 4. Split /<token>/<relativePath> and compare token in constant time
        let afterLeadingSlash = rawPath.dropFirst()
        let tokenSegment: String
        let rawRelative: String
        if let slashIdx = afterLeadingSlash.firstIndex(of: "/") {
            tokenSegment = String(afterLeadingSlash[..<slashIdx])
            rawRelative = String(afterLeadingSlash[afterLeadingSlash.index(after: slashIdx)...])
        } else {
            tokenSegment = String(afterLeadingSlash)
            rawRelative = ""
            // Always run constant-time token comparison before deciding status
            if !constantTimeEquals(tokenSegment, expectedToken) {
                return .rejected(statusCode: 403, reason: "Forbidden")
            }
            return .rejected(statusCode: 404, reason: "Not Found")
        }

        guard constantTimeEquals(tokenSegment, expectedToken) else {
            return .rejected(statusCode: 403, reason: "Forbidden")
        }

        // 5. Percent-decode relative path BEFORE path normalization
        guard let decodedRelative = strictPercentDecode(rawRelative) else {
            return .rejected(statusCode: 403, reason: "Forbidden")
        }

        if containsUnsafeDecodedCharacters(decodedRelative) {
            return .rejected(statusCode: 403, reason: "Forbidden")
        }

        if decodedRelative.hasPrefix("/") {
            return .rejected(statusCode: 403, reason: "Forbidden")
        }

        // Reject any "." or ".." path component (including from %2e%2e)
        let components = decodedRelative.split(separator: "/", omittingEmptySubsequences: false)
        for comp in components {
            if comp == "." || comp == ".." {
                return .rejected(statusCode: 403, reason: "Forbidden")
            }
        }

        let effectiveRelative = decodedRelative.isEmpty ? "index.html" : decodedRelative

        // 6. Canonicalized root containment + symlink escape check
        let canonicalRoot = rootURL.standardizedFileURL.resolvingSymlinksInPath()
        let rootPath = canonicalRoot.path
        let rootPrefix = rootPath.hasSuffix("/") ? rootPath : rootPath + "/"

        let candidate = canonicalRoot.appendingPathComponent(effectiveRelative, isDirectory: false)
        let standardizedCandidatePath = candidate.standardizedFileURL.path
        guard standardizedCandidatePath.hasPrefix(rootPrefix) else {
            return .rejected(statusCode: 403, reason: "Forbidden")
        }

        // Reject any symlink along the candidate path that points outside canonicalRoot
        // (including dangling symlinks).
        if escapesRootViaSymlink(candidate: candidate, canonicalRoot: canonicalRoot, rootPrefix: rootPrefix) {
            return .rejected(statusCode: 403, reason: "Forbidden")
        }

        let resolvedCandidate = candidate.resolvingSymlinksInPath().standardizedFileURL
        let resolvedPath = resolvedCandidate.path
        guard resolvedPath.hasPrefix(rootPrefix) else {
            return .rejected(statusCode: 403, reason: "Forbidden")
        }

        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: resolvedPath, isDirectory: &isDirectory),
              !isDirectory.boolValue else {
            return .rejected(statusCode: 404, reason: "Not Found")
        }
        let resourceValues = try? resolvedCandidate.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        guard resourceValues?.isRegularFile == true else {
            return .rejected(statusCode: 403, reason: "Forbidden")
        }
        if let fileSize = resourceValues?.fileSize, fileSize > maxAssetBytes {
            return .rejected(statusCode: 413, reason: "Payload Too Large")
        }

        let mimeType = mimeTypeForExtension(resolvedCandidate.pathExtension)
        return .allowed(fileURL: resolvedCandidate, method: method, mimeType: mimeType)
    }

    public static func mimeTypeForExtension(_ ext: String) -> String {
        switch ext.lowercased() {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs": return "application/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "ico": return "image/x-icon"
        case "woff": return "font/woff"
        case "woff2": return "font/woff2"
        case "ttf": return "font/ttf"
        case "wasm": return "application/wasm"
        case "ogg", "oga", "opus": return "audio/ogg"
        case "txt": return "text/plain; charset=utf-8"
        default: return "application/octet-stream"
        }
    }

    private static func containsUnsafeRawBytes(_ raw: String) -> Bool {
        for byte in raw.utf8 {
            if byte < 0x20 || byte == 0x7F || byte == 0x5C { // control chars or '\'
                return true
            }
        }
        return false
    }

    private static func containsUnsafeDecodedCharacters(_ decoded: String) -> Bool {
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
        var i = 0
        while i < bytes.count {
            let b = bytes[i]
            if b == 0x25 { // '%'
                guard i + 2 < bytes.count,
                      let hi = hexNibble(bytes[i + 1]),
                      let lo = hexNibble(bytes[i + 2]) else {
                    return nil
                }
                out.append((hi << 4) | lo)
                i += 3
            } else {
                out.append(b)
                i += 1
            }
        }
        return String(bytes: out, encoding: .utf8)
    }

    private static func escapesRootViaSymlink(
        candidate: URL,
        canonicalRoot: URL,
        rootPrefix: String
    ) -> Bool {
        let fm = FileManager.default
        let relativePath = String(candidate.standardizedFileURL.path.dropFirst(rootPrefix.count))
        let segments = relativePath.split(separator: "/")
        var current = canonicalRoot
        for segment in segments {
            current = current.appendingPathComponent(String(segment))
            if let linkDest = try? fm.destinationOfSymbolicLink(atPath: current.path) {
                let targetURL: URL
                if linkDest.hasPrefix("/") {
                    targetURL = URL(fileURLWithPath: linkDest)
                } else {
                    targetURL = current.deletingLastPathComponent().appendingPathComponent(linkDest)
                }
                let resolvedDest = targetURL.resolvingSymlinksInPath().standardizedFileURL.path
                if !resolvedDest.hasPrefix(rootPrefix) && resolvedDest != canonicalRoot.path {
                    return true
                }
            }
        }
        return false
    }
}

// ============================================================================
// Network.framework LoopbackAssetAdapter (127.0.0.1:<ephemeral>/<token>/)
// ============================================================================

private struct UncheckedSendableBox<Value>: @unchecked Sendable {
    let value: Value
    init(_ value: Value) { self.value = value }
}

private final class SingleStartContinuationBox: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<UInt16, any Error>?

    init(_ continuation: CheckedContinuation<UInt16, any Error>) {
        self.continuation = continuation
    }

    func resumeOnce(with result: Result<UInt16, any Error>) {
        let cont: CheckedContinuation<UInt16, any Error>? = lock.withLock {
            let current = continuation
            continuation = nil
            return current
        }
        cont?.resume(with: result)
    }
}

/// Embedded loopback static-asset HTTP server bound strictly to `127.0.0.1:<ephemeral>`
/// behind a per-launch 256-bit CSPRNG hex token (`/<token>/...`) so `WKWebView` runs in
/// a secure context (`window.isSecureContext === true`) without `file://` origin leaks.
public final class LoopbackAssetAdapter: @unchecked Sendable {
    private static let maxRequestHeaderBytes = 16_384

    public let rootURL: URL
    public let launchToken: String

    private let lock = NSLock()
    private let queue = DispatchQueue(label: "com.keyleaf.loopback-asset-adapter")
    private var listener: NWListener?
    private var boundPort: UInt16?

    public init(rootURL: URL, token: String? = nil) throws {
        var isDir: ObjCBool = false
        let canonical = rootURL.standardizedFileURL.resolvingSymlinksInPath()
        guard FileManager.default.fileExists(atPath: canonical.path, isDirectory: &isDir),
              isDir.boolValue else {
            throw LoopbackAssetError.invalidConfiguration("rootURL must be an existing directory")
        }
        self.rootURL = canonical
        if let token {
            guard Self.isValidToken(token) else {
                throw LoopbackAssetError.invalidConfiguration("launch token must be non-empty ASCII [A-Za-z0-9_-]")
            }
            self.launchToken = token
        } else {
            self.launchToken = try LoopbackTokenGenerator.generate256BitHexToken()
        }
    }

    private static func isValidToken(_ token: String) -> Bool {
        guard !token.isEmpty else { return false }
        for byte in token.utf8 {
            let isUpper = byte >= 0x41 && byte <= 0x5A
            let isLower = byte >= 0x61 && byte <= 0x7A
            let isDigit = byte >= 0x30 && byte <= 0x39
            let isSafePunct = byte == 0x2D || byte == 0x5F // '-' or '_'
            if !(isUpper || isLower || isDigit || isSafePunct) {
                return false
            }
        }
        return true
    }

    deinit {
        stop()
    }

    public var port: UInt16? {
        lock.withLock { boundPort }
    }

    public var baseURL: URL? {
        guard let activePort = port else { return nil }
        return URL(string: "http://127.0.0.1:\(activePort)/\(launchToken)/")
    }

    /// Starts the loopback listener on `127.0.0.1` with an OS-assigned ephemeral port
    /// and returns the per-launch tokenized base URL (`http://127.0.0.1:<port>/<token>/`).
    public func start() async throws -> URL {
        if let existing = baseURL {
            return existing
        }

        let parameters = NWParameters.tcp
        parameters.acceptLocalOnly = true
        parameters.allowLocalEndpointReuse = true
        parameters.requiredLocalEndpoint = NWEndpoint.hostPort(
            host: .ipv4(.loopback),
            port: .any
        )

        let nwListener: NWListener
        do {
            nwListener = try NWListener(using: parameters)
        } catch {
            throw LoopbackAssetError.listenerFailed(error.localizedDescription)
        }

        let listenerBox = UncheckedSendableBox(nwListener)

        let assignedPort: UInt16 = try await withCheckedThrowingContinuation { continuation in
            let once = SingleStartContinuationBox(continuation)

            nwListener.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    guard let portValue = listenerBox.value.port?.rawValue, portValue > 0 else {
                        once.resumeOnce(with: .failure(LoopbackAssetError.listenerFailed("no ephemeral port assigned")))
                        return
                    }
                    self?.setActiveListener(listenerBox.value, port: portValue)
                    once.resumeOnce(with: .success(portValue))
                case .failed(let error):
                    listenerBox.value.cancel()
                    self?.clearListenerIfMatching(listenerBox.value)
                    once.resumeOnce(with: .failure(LoopbackAssetError.listenerFailed(error.localizedDescription)))
                case .cancelled:
                    self?.clearListenerIfMatching(listenerBox.value)
                    once.resumeOnce(with: .failure(LoopbackAssetError.listenerFailed("listener cancelled before ready")))
                default:
                    break
                }
            }

            nwListener.newConnectionHandler = { [weak self] connection in
                self?.handleIncomingConnection(connection)
            }

            self.lock.withLock {
                self.listener = nwListener
            }
            nwListener.start(queue: self.queue)
        }

        guard let url = URL(string: "http://127.0.0.1:\(assignedPort)/\(launchToken)/") else {
            throw LoopbackAssetError.listenerFailed("failed to construct loopback URL")
        }
        return url
    }

    public func stop() {
        let active: NWListener? = lock.withLock {
            let current = listener
            listener = nil
            boundPort = nil
            return current
        }
        active?.cancel()
    }

    private func setActiveListener(_ active: NWListener, port: UInt16) {
        lock.withLock {
            self.listener = active
            self.boundPort = port
        }
    }

    private func clearListenerIfMatching(_ candidate: NWListener) {
        lock.withLock {
            if self.listener === candidate {
                self.listener = nil
                self.boundPort = nil
            }
        }
    }

    private static func isLoopbackEndpoint(_ endpoint: NWEndpoint) -> Bool {
        guard case let .hostPort(host, _) = endpoint else {
            return false
        }
        switch host {
        case .ipv4(let v4):
            return v4.isLoopback
        case .ipv6(let v6):
            return v6.isLoopback || (v6.asIPv4?.isLoopback ?? false)
        default:
            return false
        }
    }

    private func handleIncomingConnection(_ connection: NWConnection) {
        guard Self.isLoopbackEndpoint(connection.endpoint) else {
            connection.cancel()
            return
        }
        guard let activePort = port else {
            connection.cancel()
            return
        }
        let connBox = UncheckedSendableBox(connection)
        connection.start(queue: queue)
        receiveRequestBytes(
            connBox: connBox,
            accumulated: Data(),
            expectedPort: activePort
        )
    }

    private func receiveRequestBytes(
        connBox: UncheckedSendableBox<NWConnection>,
        accumulated: Data,
        expectedPort: UInt16
    ) {
        connBox.value.receive(minimumIncompleteLength: 1, maximumLength: 4096) { [weak self] data, _, isComplete, error in
            guard let self else {
                connBox.value.cancel()
                return
            }
            if error != nil {
                connBox.value.cancel()
                return
            }
            var buffer = accumulated
            if let chunk = data {
                buffer.append(chunk)
            }

            let terminator = Data([0x0D, 0x0A, 0x0D, 0x0A]) // \r\n\r\n
            if let headerEnd = buffer.range(of: terminator) {
                if headerEnd.lowerBound > Self.maxRequestHeaderBytes {
                    let response = Self.formatErrorResponse(statusCode: 431, reason: "Request Header Fields Too Large")
                    self.sendAndClose(connBox: connBox, responseData: response)
                    return
                }
                let headerBytes = buffer[..<headerEnd.lowerBound]
                let response = self.buildHTTPResponse(headerBytes: Data(headerBytes), expectedPort: expectedPort)
                self.sendAndClose(connBox: connBox, responseData: response)
                return
            }

            if buffer.count > Self.maxRequestHeaderBytes {
                let response = Self.formatErrorResponse(statusCode: 431, reason: "Request Header Fields Too Large")
                self.sendAndClose(connBox: connBox, responseData: response)
                return
            }

            if isComplete {
                let response = Self.formatErrorResponse(statusCode: 400, reason: "Bad Request")
                self.sendAndClose(connBox: connBox, responseData: response)
                return
            }

            self.receiveRequestBytes(connBox: connBox, accumulated: buffer, expectedPort: expectedPort)
        }
    }

    private func buildHTTPResponse(headerBytes: Data, expectedPort: UInt16) -> Data {
        guard let rawHeaderText = String(data: headerBytes, encoding: .utf8),
              !rawHeaderText.contains("\0") else {
            return Self.formatErrorResponse(statusCode: 400, reason: "Bad Request")
        }
        let lines = rawHeaderText.components(separatedBy: "\r\n")
        for line in lines where line.contains("\r") || line.contains("\n") {
            return Self.formatErrorResponse(statusCode: 400, reason: "Bad Request")
        }
        guard let requestLine = lines.first, !requestLine.isEmpty else {
            return Self.formatErrorResponse(statusCode: 400, reason: "Bad Request")
        }

        var headerPairs: [(name: String, value: String)] = []
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else {
                return Self.formatErrorResponse(statusCode: 400, reason: "Bad Request")
            }
            let name = String(line[..<colon]).trimmingCharacters(in: .whitespaces)
            let value = String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
            guard !name.isEmpty else {
                return Self.formatErrorResponse(statusCode: 400, reason: "Bad Request")
            }
            headerPairs.append((name: name, value: value))
        }

        let decision = LoopbackRequestValidator.validate(
            rawRequestLine: requestLine,
            headerPairs: headerPairs,
            expectedToken: launchToken,
            expectedPort: expectedPort,
            rootURL: rootURL
        )

        switch decision {
        case .rejected(let statusCode, let reason):
            return Self.formatErrorResponse(statusCode: statusCode, reason: reason)
        case .allowed(let fileURL, let method, let mimeType):
            guard let bodyData = try? Data(contentsOf: fileURL) else {
                return Self.formatErrorResponse(statusCode: 404, reason: "Not Found")
            }
            return Self.formatOKResponse(
                body: bodyData,
                mimeType: mimeType,
                includeBody: method == .get
            )
        }
    }

    private static func formatOKResponse(body: Data, mimeType: String, includeBody: Bool) -> Data {
        var headerLines = [
            "HTTP/1.1 200 OK",
            "Content-Type: \(mimeType)",
            "Content-Length: \(body.count)",
            "Connection: close",
        ]
        for (name, value) in LoopbackSecurityHeaders.standardHeaders {
            headerLines.append("\(name): \(value)")
        }
        var data = Data((headerLines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
        if includeBody {
            data.append(body)
        }
        return data
    }

    private static func formatErrorResponse(statusCode: Int, reason: String) -> Data {
        let body = Data("\(statusCode) \(reason)\n".utf8)
        var headerLines = [
            "HTTP/1.1 \(statusCode) \(reason)",
            "Content-Type: text/plain; charset=utf-8",
            "Content-Length: \(body.count)",
            "Connection: close",
        ]
        for (name, value) in LoopbackSecurityHeaders.standardHeaders {
            headerLines.append("\(name): \(value)")
        }
        var data = Data((headerLines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
        data.append(body)
        return data
    }

    private func sendAndClose(connBox: UncheckedSendableBox<NWConnection>, responseData: Data) {
        connBox.value.send(
            content: responseData,
            contentContext: .finalMessage,
            isComplete: true,
            completion: .contentProcessed { _ in
                connBox.value.cancel()
            }
        )
    }
}
