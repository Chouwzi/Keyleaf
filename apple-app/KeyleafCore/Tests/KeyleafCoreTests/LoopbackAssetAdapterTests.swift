import Foundation
import Network
import XCTest
import KeyleafCore

final class LoopbackAssetAdapterTests: XCTestCase {
    private func makeFixtureWorkspace() throws -> (container: URL, root: URL, outsideSecret: URL) {
        let fm = FileManager.default
        let container = fm.temporaryDirectory.appendingPathComponent("keyleaf-loopback-test-\(UUID().uuidString)", isDirectory: true)
        let root = container.appendingPathComponent("web-root", isDirectory: true)
        let assets = root.appendingPathComponent("assets", isDirectory: true)
        try fm.createDirectory(at: assets, withIntermediateDirectories: true)

        try Data("<!doctype html><html><body>Keyleaf</body></html>".utf8)
            .write(to: root.appendingPathComponent("index.html"))
        try Data("console.log('keyleaf');".utf8)
            .write(to: assets.appendingPathComponent("app.js"))

        let outsideSecret = container.appendingPathComponent("outside-secret.txt")
        try Data("TOP-SECRET-OUTSIDE-ROOT".utf8).write(to: outsideSecret)

        // Create symlink inside web-root pointing OUTSIDE root
        try fm.createSymbolicLink(
            at: root.appendingPathComponent("escape-link.txt"),
            withDestinationURL: outsideSecret
        )
        // Create dangling symlink pointing OUTSIDE root
        try fm.createSymbolicLink(
            atPath: root.appendingPathComponent("dangling-escape.txt").path,
            withDestinationPath: "../does-not-exist-outside.txt"
        )

        return (container, root, outsideSecret)
    }

    func testValidatorRejectsWrongTokenBadHostTraversalAndSymlinkEscapes() throws {
        let (container, root, _) = try makeFixtureWorkspace()
        defer { try? FileManager.default.removeItem(at: container) }

        let token = try LoopbackTokenGenerator.generate256BitHexToken()
        XCTAssertEqual(token.count, 64)
        XCTAssertTrue(LoopbackRequestValidator.constantTimeEquals(token, token))
        XCTAssertFalse(LoopbackRequestValidator.constantTimeEquals(token, String(repeating: "0", count: 64)))
        XCTAssertFalse(LoopbackRequestValidator.constantTimeEquals(token, "short"))

        let port: UInt16 = 49_152
        let validHost = ["Host": "127.0.0.1:\(port)"]

        // 1. Valid asset and root index mapping
        let okIndex = LoopbackRequestValidator.validate(
            rawRequestLine: "GET /\(token)/index.html HTTP/1.1",
            headers: validHost,
            expectedToken: token,
            expectedPort: port,
            rootURL: root
        )
        if case let .allowed(fileURL, method, mimeType) = okIndex {
            XCTAssertEqual(fileURL.lastPathComponent, "index.html")
            XCTAssertEqual(method, .get)
            XCTAssertEqual(mimeType, "text/html; charset=utf-8")
        } else {
            XCTFail("Expected index.html to be allowed, got \(okIndex)")
        }

        let okRootSlash = LoopbackRequestValidator.validate(
            rawRequestLine: "HEAD /\(token)/ HTTP/1.1",
            headers: validHost,
            expectedToken: token,
            expectedPort: port,
            rootURL: root
        )
        if case let .allowed(fileURL, method, _) = okRootSlash {
            XCTAssertEqual(fileURL.lastPathComponent, "index.html")
            XCTAssertEqual(method, .head)
        } else {
            XCTFail("Expected HEAD /\(token)/ to resolve to index.html, got \(okRootSlash)")
        }

        // 2. Wrong token -> 403
        let wrongToken = LoopbackRequestValidator.validate(
            rawRequestLine: "GET /deadbeef/index.html HTTP/1.1",
            headers: validHost,
            expectedToken: token,
            expectedPort: port,
            rootURL: root
        )
        XCTAssertEqual(wrongToken, .rejected(statusCode: 403, reason: "Forbidden"))

        // 3. Path traversal (`..`, `%2e%2e`, encoded slash, backslash, null byte) -> 403
        let traversalTargets = [
            "/\(token)/../outside-secret.txt",
            "/\(token)/assets/../../outside-secret.txt",
            "/\(token)/%2e%2e/outside-secret.txt",
            "/\(token)/%2E%2E%2Foutside-secret.txt",
            "/\(token)/%2fetc/passwd",
            "/\(token)//etc/passwd",
            "/\(token)/%5c..%5coutside-secret.txt",
            "/\(token)/index.html%00.js",
            "/\(token)/%ZZinvalid",
        ]
        for target in traversalTargets {
            let res = LoopbackRequestValidator.validate(
                rawRequestLine: "GET \(target) HTTP/1.1",
                headers: validHost,
                expectedToken: token,
                expectedPort: port,
                rootURL: root
            )
            XCTAssertEqual(
                res,
                .rejected(statusCode: 403, reason: "Forbidden"),
                "Expected traversal/malformed target '\(target)' to return 403"
            )
        }

        // 4. Symlink escapes (both existing target outside root and dangling symlink outside root) -> 403
        for linkName in ["escape-link.txt", "dangling-escape.txt"] {
            let res = LoopbackRequestValidator.validate(
                rawRequestLine: "GET /\(token)/\(linkName) HTTP/1.1",
                headers: validHost,
                expectedToken: token,
                expectedPort: port,
                rootURL: root
            )
            XCTAssertEqual(
                res,
                .rejected(statusCode: 403, reason: "Forbidden"),
                "Expected symlink escape '\(linkName)' to return 403"
            )
        }

        // 5. Bad Host headers (DNS rebinding, localhost, wrong port, missing, duplicate) -> 403
        let badHeaderLists: [[(name: String, value: String)]] = [
            [],
            [("Host", "evil.example.com")],
            [("Host", "localhost:\(port)")],
            [("Host", "127.0.0.1:\(port + 1)")],
            [("Host", "127.0.0.1:\(port)"), ("Host", "evil.example.com")],
        ]
        for badHeaders in badHeaderLists {
            let res = LoopbackRequestValidator.validate(
                rawRequestLine: "GET /\(token)/index.html HTTP/1.1",
                headerPairs: badHeaders,
                expectedToken: token,
                expectedPort: port,
                rootURL: root
            )
            XCTAssertEqual(res, .rejected(statusCode: 403, reason: "Forbidden"))
        }

        // 6. Disallowed method -> 405; missing asset -> 404
        let postRes = LoopbackRequestValidator.validate(
            rawRequestLine: "POST /\(token)/index.html HTTP/1.1",
            headers: validHost,
            expectedToken: token,
            expectedPort: port,
            rootURL: root
        )
        XCTAssertEqual(postRes, .rejected(statusCode: 405, reason: "Method Not Allowed"))

        let missingRes = LoopbackRequestValidator.validate(
            rawRequestLine: "GET /\(token)/missing.js HTTP/1.1",
            headers: validHost,
            expectedToken: token,
            expectedPort: port,
            rootURL: root
        )
        XCTAssertEqual(missingRes, .rejected(statusCode: 404, reason: "Not Found"))

        // 7. Oversized static asset -> 413 Payload Too Large; audio/ogg MIME types mapped
        let oversizedRes = LoopbackRequestValidator.validate(
            rawRequestLine: "GET /\(token)/index.html HTTP/1.1",
            headers: validHost,
            expectedToken: token,
            expectedPort: port,
            rootURL: root,
            maxAssetBytes: 8
        )
        XCTAssertEqual(oversizedRes, .rejected(statusCode: 413, reason: "Payload Too Large"))
        XCTAssertEqual(LoopbackRequestValidator.mimeTypeForExtension("ogg"), "audio/ogg")
        XCTAssertEqual(LoopbackRequestValidator.mimeTypeForExtension("oga"), "audio/ogg")
        XCTAssertEqual(LoopbackRequestValidator.mimeTypeForExtension("opus"), "audio/ogg")

        // 8. Custom adapter tokens must be non-empty ASCII [A-Za-z0-9_-]
        for badToken in ["", "bad/token", "bad?query", "bad#frag", "bad token", "bad%20token", "đtoken"] {
            XCTAssertThrowsError(
                try LoopbackAssetAdapter(rootURL: root, token: badToken),
                "Expected invalid custom token '\(badToken)' to throw"
            )
        }
        XCTAssertNoThrow(try LoopbackAssetAdapter(rootURL: root, token: "valid_Token-01"))
    }

    func testLiveLoopbackAdapterServesValidAssetWithCSPAndBlocksAttacks() async throws {
        let (container, root, _) = try makeFixtureWorkspace()
        defer { try? FileManager.default.removeItem(at: container) }

        let adapter = try LoopbackAssetAdapter(rootURL: root)
        let baseURL = try await adapter.start()
        defer { adapter.stop() }

        XCTAssertEqual(baseURL.scheme, "http")
        XCTAssertEqual(baseURL.host, "127.0.0.1")
        let port = try XCTUnwrap(adapter.port)
        XCTAssertGreaterThan(port, 0)
        XCTAssertEqual(adapter.launchToken.count, 64)

        // 1. Live valid GET fetch
        let indexURL = baseURL.appendingPathComponent("index.html")
        let (data, response) = try await URLSession.shared.data(from: indexURL)
        let http = try XCTUnwrap(response as? HTTPURLResponse)
        XCTAssertEqual(http.statusCode, 200)
        XCTAssertEqual(String(data: data, encoding: .utf8), "<!doctype html><html><body>Keyleaf</body></html>")
        XCTAssertEqual(http.value(forHTTPHeaderField: "Content-Type"), "text/html; charset=utf-8")
        XCTAssertEqual(http.value(forHTTPHeaderField: "X-Content-Type-Options"), "nosniff")
        XCTAssertEqual(http.value(forHTTPHeaderField: "Cache-Control"), "no-store")
        let csp = try XCTUnwrap(http.value(forHTTPHeaderField: "Content-Security-Policy"))
        XCTAssertTrue(csp.contains("default-src 'self';"))
        XCTAssertTrue(csp.contains("script-src 'self';"))
        XCTAssertTrue(csp.contains("media-src 'self' blob:;"))
        XCTAssertTrue(csp.contains("connect-src 'self';"))
        XCTAssertTrue(csp.contains("base-uri 'none';"))
        XCTAssertTrue(csp.contains("form-action 'none';"))
        XCTAssertFalse(csp.contains("https:"))

        // 2. Live valid HEAD fetch returns headers with empty body
        var headReq = URLRequest(url: baseURL.appendingPathComponent("assets/app.js"))
        headReq.httpMethod = "HEAD"
        let (headData, headResp) = try await URLSession.shared.data(for: headReq)
        let headHTTP = try XCTUnwrap(headResp as? HTTPURLResponse)
        XCTAssertEqual(headHTTP.statusCode, 200)
        XCTAssertTrue(headData.isEmpty)
        XCTAssertEqual(headHTTP.value(forHTTPHeaderField: "Content-Type"), "application/javascript; charset=utf-8")

        // 3. Live wrong-token fetch -> 403
        let badTokenURL = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)/wrong-token/index.html"))
        let (_, badTokenResp) = try await URLSession.shared.data(from: badTokenURL)
        let badTokenHTTP = try XCTUnwrap(badTokenResp as? HTTPURLResponse)
        XCTAssertEqual(badTokenHTTP.statusCode, 403)

        // 4. Live raw TCP request testing percent-encoded traversal and bad Host (bypassing URLSession normalization)
        let traversalReply = try await sendRawLoopbackHTTP(
            port: port,
            request: "GET /\(adapter.launchToken)/%2e%2e/outside-secret.txt HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nConnection: close\r\n\r\n"
        )
        XCTAssertTrue(traversalReply.hasPrefix("HTTP/1.1 403 Forbidden"), "Unexpected reply: \(traversalReply)")
        XCTAssertFalse(traversalReply.contains("TOP-SECRET-OUTSIDE-ROOT"))

        let badHostReply = try await sendRawLoopbackHTTP(
            port: port,
            request: "GET /\(adapter.launchToken)/index.html HTTP/1.1\r\nHost: attacker.example.com\r\nConnection: close\r\n\r\n"
        )
        XCTAssertTrue(badHostReply.hasPrefix("HTTP/1.1 403 Forbidden"), "Unexpected reply: \(badHostReply)")
    }

    private func sendRawLoopbackHTTP(port: UInt16, request: String) async throws -> String {
        let nwPort = try XCTUnwrap(NWEndpoint.Port(rawValue: port))
        let connection = NWConnection(host: .ipv4(.loopback), port: nwPort, using: .tcp)
        let queue = DispatchQueue(label: "com.keyleaf.loopback-test-client")

        return try await withCheckedThrowingContinuation { continuation in
            let state = RawClientState(connection: connection, continuation: continuation, payload: Data(request.utf8))
            connection.stateUpdateHandler = { newState in
                state.handleState(newState)
            }
            connection.start(queue: queue)
        }
    }
}

private final class RawClientState: @unchecked Sendable {
    private let lock = NSLock()
    private let connection: NWConnection
    private let payload: Data
    private var continuation: CheckedContinuation<String, any Error>?
    private var accumulated = Data()

    init(connection: NWConnection, continuation: CheckedContinuation<String, any Error>, payload: Data) {
        self.connection = connection
        self.continuation = continuation
        self.payload = payload
    }

    func handleState(_ state: NWConnection.State) {
        switch state {
        case .ready:
            connection.send(content: payload, completion: .contentProcessed { [weak self] err in
                if let err {
                    self?.finish(.failure(err))
                    return
                }
                self?.readLoop()
            })
        case .failed(let err):
            finish(.failure(err))
        default:
            break
        }
    }

    private func readLoop() {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, isComplete, err in
            guard let self else { return }
            if let data {
                self.lock.withLock { self.accumulated.append(data) }
            }
            if let err {
                self.finish(.failure(err))
                return
            }
            if isComplete {
                let text = self.lock.withLock { String(decoding: self.accumulated, as: UTF8.self) }
                self.finish(.success(text))
                return
            }
            self.readLoop()
        }
    }

    private func finish(_ result: Result<String, any Error>) {
        let cont: CheckedContinuation<String, any Error>? = lock.withLock {
            let c = continuation
            continuation = nil
            return c
        }
        connection.cancel()
        cont?.resume(with: result)
    }
}
