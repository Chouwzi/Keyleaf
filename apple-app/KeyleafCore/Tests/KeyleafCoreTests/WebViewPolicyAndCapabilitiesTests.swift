import Foundation
import XCTest
import KeyleafCore

final class WebViewPolicyAndCapabilitiesTests: XCTestCase {
    private static let validToken = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90"
    private let validToken = WebViewPolicyAndCapabilitiesTests.validToken
    private let origin = LoopbackOriginSpec(port: 49_152, launchToken: WebViewPolicyAndCapabilitiesTests.validToken)

    private func repoRootURL(filePath: String = #filePath) throws -> URL {
        var dir = URL(fileURLWithPath: filePath).deletingLastPathComponent()
        for _ in 0..<10 {
            let candidate = dir.appendingPathComponent("contracts/lexicon/ux-rules.json")
            if FileManager.default.fileExists(atPath: candidate.path) {
                return dir
            }
            dir = dir.deletingLastPathComponent()
        }
        throw XCTSkip("Could not locate repository root containing contracts/lexicon/ux-rules.json")
    }

    // MARK: - WebViewNavigationPolicy

    func testNavigationPolicyAllowsMainFrameExactLoopbackWithToken() {
        let allowedURLs = [
            URL(string: "http://127.0.0.1:49152/\(validToken)/"),
            URL(string: "http://127.0.0.1:49152/\(validToken)/index.html"),
            URL(string: "http://127.0.0.1:49152/\(validToken)/assets/app.js?v=1"),
            URL(string: "http://127.0.0.1:49152/\(validToken)/lecture/l_1#top"),
        ]
        for url in allowedURLs {
            XCTAssertEqual(
                WebViewNavigationPolicy.classify(
                    url: url,
                    isMainFrame: true,
                    allowedLoopbackOrigin: origin
                ),
                .allowInWebView,
                "Expected allowInWebView for \(String(describing: url))"
            )
        }
    }

    func testNavigationPolicyRoutesMainFrameExternalHTTPStoSafariVC() {
        let external = URL(string: "https://example.com/docs/keyleaf?ref=notes")!
        XCTAssertEqual(
            WebViewNavigationPolicy.classify(
                url: external,
                isMainFrame: true,
                allowedLoopbackOrigin: origin
            ),
            .openInSafariViewController(external)
        )
    }

    func testNavigationPolicyBlocksSubframesUnsafeSchemesTraversalAndWrongTokens() {
        // Subframes are strictly blocked even for valid loopback or https URLs
        let validLoopback = URL(string: "http://127.0.0.1:49152/\(validToken)/index.html")!
        if case .block = WebViewNavigationPolicy.classify(
            url: validLoopback,
            isMainFrame: false,
            allowedLoopbackOrigin: origin
        ) {} else {
            XCTFail("Subframe navigation to loopback must be blocked")
        }

        let externalHTTPS = URL(string: "https://example.com/embed")!
        if case .block = WebViewNavigationPolicy.classify(
            url: externalHTTPS,
            isMainFrame: false,
            allowedLoopbackOrigin: origin
        ) {} else {
            XCTFail("Subframe navigation to external https must be blocked")
        }

        let blockedMainFrameCases: [(String, URL?)] = [
            ("nil_url", nil),
            ("external_http", URL(string: "http://evil.example.com/phish")),
            ("wrong_loopback_port", URL(string: "http://127.0.0.1:49153/\(validToken)/index.html")),
            ("missing_loopback_port", URL(string: "http://127.0.0.1/\(validToken)/index.html")),
            ("localhost_instead_of_127", URL(string: "http://localhost:49152/\(validToken)/index.html")),
            ("wrong_token", URL(string: "http://127.0.0.1:49152/deadbeef/index.html")),
            ("token_prefix_spoof", URL(string: "http://127.0.0.1:49152/\(validToken)extra/index.html")),
            ("token_missing_trailing_slash", URL(string: "http://127.0.0.1:49152/\(validToken)")),
            ("traversal_dot_dot", URL(string: "http://127.0.0.1:49152/\(validToken)/../secret")),
            ("traversal_percent_encoded", URL(string: "http://127.0.0.1:49152/\(validToken)/%2e%2e/secret")),
            ("traversal_nul_byte", URL(string: "http://127.0.0.1:49152/\(validToken)/index.html%00.png")),
            ("https_loopback_ip", URL(string: "https://127.0.0.1/index.html")),
            ("https_loopback_ip_trailing_dot", URL(string: "https://127.0.0.1./index.html")),
            ("https_localhost", URL(string: "https://localhost/index.html")),
            ("https_localhost_trailing_dot", URL(string: "https://localhost./index.html")),
            ("https_subdomain_localhost", URL(string: "https://evil.localhost/index.html")),
            ("https_ipv6_loopback", URL(string: "https://[::1]/index.html")),
            ("https_link_local_metadata", URL(string: "https://169.254.169.254/latest/meta-data/")),
            ("https_ipv6_link_local", URL(string: "https://[fe80::1]/")),
            ("https_aws_ipv6_metadata", URL(string: "https://[fd00:ec2::254]/latest/meta-data/")),
            ("https_gcp_metadata", URL(string: "https://metadata.google.internal/computeMetadata/v1/")),
            ("https_with_credentials", URL(string: "https://user:pass@example.com/docs")),
            ("file_scheme", URL(string: "file:///etc/passwd")),
            ("javascript_scheme", URL(string: "javascript:alert(1)")),
            ("data_scheme", URL(string: "data:text/html,<script>alert(1)</script>")),
            ("tel_scheme", URL(string: "tel:+15551234567")),
            ("mailto_scheme", URL(string: "mailto:user@example.com")),
            ("about_blank", URL(string: "about:blank")),
        ]

        for (label, candidate) in blockedMainFrameCases {
            let decision = WebViewNavigationPolicy.classify(
                url: candidate,
                isMainFrame: true,
                allowedLoopbackOrigin: origin
            )
            if case .block = decision {
                continue
            }
            XCTFail("Expected .block for '\(label)' (\(String(describing: candidate))), got \(decision)")
        }
    }

    // MARK: - WebViewMessageOriginPolicy

    func testMessageOriginPolicyPinsMainFrameAndExactLoopbackOriginAndToken() {
        XCTAssertTrue(
            WebViewMessageOriginPolicy.isTrusted(
                isMainFrame: true,
                scheme: "http",
                host: "127.0.0.1",
                port: 49_152,
                expectedPort: 49_152
            )
        )
        // Rejects subframe even with identical loopback origin
        XCTAssertFalse(
            WebViewMessageOriginPolicy.isTrusted(
                isMainFrame: false,
                scheme: "http",
                host: "127.0.0.1",
                port: 49_152,
                expectedPort: 49_152
            )
        )
        // Rejects wrong scheme, host, port, or zero port
        XCTAssertFalse(
            WebViewMessageOriginPolicy.isTrusted(
                isMainFrame: true,
                scheme: "https",
                host: "127.0.0.1",
                port: 49_152,
                expectedPort: 49_152
            )
        )
        XCTAssertFalse(
            WebViewMessageOriginPolicy.isTrusted(
                isMainFrame: true,
                scheme: "http",
                host: "localhost",
                port: 49_152,
                expectedPort: 49_152
            )
        )
        XCTAssertFalse(
            WebViewMessageOriginPolicy.isTrusted(
                isMainFrame: true,
                scheme: "http",
                host: "evil.example.com",
                port: 49_152,
                expectedPort: 49_152
            )
        )
        XCTAssertFalse(
            WebViewMessageOriginPolicy.isTrusted(
                isMainFrame: true,
                scheme: "http",
                host: "127.0.0.1",
                port: 49_153,
                expectedPort: 49_152
            )
        )
        XCTAssertFalse(
            WebViewMessageOriginPolicy.isTrusted(
                isMainFrame: true,
                scheme: "http",
                host: "127.0.0.1",
                port: 0,
                expectedPort: 0
            )
        )

        // Defense-in-depth message check requires matching launch token in requestURL
        let validURL = URL(string: "http://127.0.0.1:49152/\(validToken)/index.html")
        let wrongTokenURL = URL(string: "http://127.0.0.1:49152/wrongtoken/index.html")
        XCTAssertTrue(
            WebViewMessageOriginPolicy.isTrustedMessage(
                isMainFrame: true,
                scheme: "http",
                host: "127.0.0.1",
                port: 49_152,
                requestURL: validURL,
                expectedOrigin: origin
            )
        )
        XCTAssertFalse(
            WebViewMessageOriginPolicy.isTrustedMessage(
                isMainFrame: true,
                scheme: "http",
                host: "127.0.0.1",
                port: 49_152,
                requestURL: wrongTokenURL,
                expectedOrigin: origin
            )
        )
        XCTAssertFalse(
            WebViewMessageOriginPolicy.isTrustedMessage(
                isMainFrame: true,
                scheme: "http",
                host: "127.0.0.1",
                port: 49_152,
                requestURL: nil,
                expectedOrigin: origin
            )
        )
    }

    // MARK: - WebKitScriptBuilder

    func testWebKitScriptBuilderUsesStructuredArgumentsWithoutJSInterpolation() throws {
        let injectionPayload = #"{"frame":"intent_res","intentId":"op_1","ok":true,"data":{"note":"'); alert(1); //</script>`${process}`"}}"#
        let invocation = try WebKitScriptBuilder.buildReceiveInvocation(frameJson: injectionPayload)
        XCTAssertEqual(invocation.functionBody, WebKitScriptBuilder.receiveFunctionBody)
        XCTAssertFalse(invocation.functionBody.contains("alert(1)"))
        XCTAssertFalse(invocation.functionBody.contains("</script>"))
        XCTAssertEqual(invocation.arguments[WebKitScriptBuilder.frameArgumentKey], injectionPayload)

        let replyFrame = HostToWebFrame.intentRes(.ok("op_2"))
        let fromFrame = try WebKitScriptBuilder.buildReceiveInvocation(frame: replyFrame)
        XCTAssertEqual(fromFrame.functionBody, WebKitScriptBuilder.receiveFunctionBody)
        XCTAssertTrue(fromFrame.arguments[WebKitScriptBuilder.frameArgumentKey]?.contains("\"intent_res\"") ?? false)

        XCTAssertThrowsError(try WebKitScriptBuilder.buildReceiveInvocation(frameJson: ""))
        XCTAssertThrowsError(try WebKitScriptBuilder.buildReceiveInvocation(frameJson: "not-json"))
        XCTAssertThrowsError(try WebKitScriptBuilder.buildReceiveInvocation(frameJson: "[1,2,3]"))
    }

    // MARK: - LiveActivitySnapshot

    func testLiveActivitySnapshotTransitionsFormattingAndSanitization() {
        let initial = LiveActivitySnapshot(
            lectureId: "l_100",
            title: "  Linear Algebra \n sk-secret-99999999  ",
            captureState: .recording,
            elapsedSeconds: -12,
            isSilenced: false,
            pendingChunks: 0
        )
        XCTAssertEqual(initial.lectureId, "l_100")
        XCTAssertEqual(initial.title, "Linear Algebra")
        XCTAssertFalse(initial.title.contains("sk-secret"))
        XCTAssertEqual(initial.elapsedSeconds, 0)
        XCTAssertEqual(initial.formattedElapsed, "00:00")
        XCTAssertEqual(initial.statusLabel, NativeCopyCatalog.statusRecording)
        XCTAssertNil(initial.pendingNotice)
        XCTAssertTrue(initial.isActiveSession)

        let silenced = initial.transitioning(to: .recording, elapsedSeconds: 3_665, isSilenced: true, pendingChunks: 3)
        XCTAssertEqual(silenced.formattedElapsed, "1:01:05")
        XCTAssertEqual(silenced.statusLabel, NativeCopyCatalog.statusMicMuted)
        XCTAssertEqual(silenced.pendingNotice, NativeCopyCatalog.savingNotesNotice)

        let paused = silenced.transitioning(to: .paused)
        XCTAssertEqual(paused.statusLabel, NativeCopyCatalog.statusPaused)

        let finalizing = paused.transitioning(to: .finalizing)
        XCTAssertEqual(finalizing.statusLabel, NativeCopyCatalog.statusFinishing)

        let idle = finalizing.transitioning(to: .idle, pendingChunks: 0)
        XCTAssertEqual(idle.statusLabel, NativeCopyCatalog.statusReady)
        XCTAssertFalse(idle.isActiveSession)
        XCTAssertNil(idle.pendingNotice)

        let blankTitle = LiveActivitySnapshot(
            lectureId: "   ",
            title: "   ",
            captureState: .recording,
            elapsedSeconds: 65,
            isSilenced: false,
            pendingChunks: 0
        )
        XCTAssertEqual(blankTitle.title, NativeCopyCatalog.untitledLecture)
        XCTAssertEqual(blankTitle.formattedElapsed, "01:05")
    }

    // MARK: - ShareInboxValidator

    func testShareInboxValidatorEnforcesExtensionsSizeAndPathSafety() throws {
        let container = FileManager.default.temporaryDirectory
            .appendingPathComponent("keyleaf-share-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: container, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: container) }

        let validCases: [(String, ShareImportKind, UInt64)] = [
            ("lecture_01.ogg", .audio, 1_024),
            ("Voice Memo.M4A", .audio, 2_048),
            ("recording.wav", .audio, ShareInboxValidator.maxFileBytes),
            ("notes.md", .noteDocument, 512),
            ("summary.txt", .noteDocument, 1),
        ]

        let canonicalInboxPrefix = container.standardizedFileURL.resolvingSymlinksInPath()
            .appendingPathComponent(KeyleafSharedConstants.shareInboxDirectoryName, isDirectory: true)
            .path + "/"

        for (name, expectedKind, size) in validCases {
            let target = try ShareInboxValidator.validate(
                filename: name,
                byteSize: size,
                containerURL: container,
                itemId: "item_1",
                createdAtMs: 1_700_000_000_000
            )
            XCTAssertEqual(target.item.kind, expectedKind)
            XCTAssertEqual(target.item.byteSize, size)
            XCTAssertTrue(target.destinationURL.path.hasPrefix(canonicalInboxPrefix))
            XCTAssertTrue(target.item.relativeInboxPath.hasPrefix("\(KeyleafSharedConstants.shareInboxDirectoryName)/"))
        }

        // Traversal, separators, NUL, dotfiles, disallowed extensions, empty/oversized rejected
        let invalidFilenames = [
            "",
            "   ",
            "../evil.ogg",
            "sub/dir.ogg",
            "sub\\dir.ogg",
            "bad..name.ogg",
            ".hidden.ogg",
            "nul\0byte.ogg",
            "ctrl\nname.ogg",
            "noextension",
            "malware.exe",
            "script.sh",
            "page.html",
            "payload.json",
            "db.sqlite3",
        ]
        for badName in invalidFilenames {
            XCTAssertThrowsError(
                try ShareInboxValidator.validate(filename: badName, byteSize: 128, containerURL: container),
                "Expected ShareInboxValidator to reject '\(badName)'"
            )
        }

        XCTAssertThrowsError(
            try ShareInboxValidator.validate(filename: "empty.ogg", byteSize: 0, containerURL: container)
        ) { err in
            XCTAssertEqual(err as? ShareInboxValidationError, .emptyFile)
        }

        XCTAssertThrowsError(
            try ShareInboxValidator.validate(
                filename: "huge.ogg",
                byteSize: ShareInboxValidator.maxFileBytes + 1,
                containerURL: container
            )
        ) { err in
            guard case .fileTooLarge = err as? ShareInboxValidationError else {
                XCTFail("Expected .fileTooLarge, got \(err)")
                return
            }
        }

        // Symlinked ShareInbox escaping container must be rejected with .containerEscape
        let escapedTarget = FileManager.default.temporaryDirectory
            .appendingPathComponent("keyleaf-share-escape-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: escapedTarget, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: escapedTarget) }

        let symlinkInbox = container.appendingPathComponent(KeyleafSharedConstants.shareInboxDirectoryName)
        try FileManager.default.createSymbolicLink(at: symlinkInbox, withDestinationURL: escapedTarget)
        XCTAssertThrowsError(
            try ShareInboxValidator.validate(
                filename: "lecture.ogg",
                byteSize: 256,
                containerURL: container
            )
        ) { err in
            XCTAssertEqual(err as? ShareInboxValidationError, .containerEscape)
        }
    }

    func testShareCandidateFilenameResolutionRejectsExtensionlessBinariesAndReadsValidatedManifest() throws {
        // Extensionless .fileURL binary MUST NOT be renamed to .txt
        XCTAssertThrowsError(
            try ShareInboxValidator.resolveCandidateFilename(
                sourceLastPathComponent: "binary_blob",
                suggestedName: "macho_payload",
                preferredExtension: nil,
                isPlainTextType: false
            )
        ) { err in
            XCTAssertEqual(err as? ShareInboxValidationError, .unsupportedExtension(""))
        }

        // Extensionless plainText DOES fall back to .txt
        let plainTextName = try ShareInboxValidator.resolveCandidateFilename(
            sourceLastPathComponent: "tmpfile",
            suggestedName: "Meeting Notes",
            preferredExtension: nil,
            isPlainTextType: true
        )
        XCTAssertEqual(plainTextName, "Meeting Notes.txt")

        // Preferred extension from UTType is honored
        let audioName = try ShareInboxValidator.resolveCandidateFilename(
            sourceLastPathComponent: "tmpaudio",
            suggestedName: "Lecture 1",
            preferredExtension: "m4a",
            isPlainTextType: false
        )
        XCTAssertEqual(audioName, "Lecture 1.m4a")

        // Validated manifest reader: symlink & >1 MiB manifest must fail closed
        let container = FileManager.default.temporaryDirectory
            .appendingPathComponent("keyleaf-manifest-test-\(UUID().uuidString)", isDirectory: true)
        let inboxDir = container.appendingPathComponent(KeyleafSharedConstants.shareInboxDirectoryName, isDirectory: true)
        try FileManager.default.createDirectory(at: inboxDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: container) }

        let manifestURL = inboxDir.appendingPathComponent(KeyleafSharedConstants.shareManifestFilename)
        let sampleItem = ShareInboxItem(
            id: "item_ok",
            sanitizedFilename: "notes.md",
            fileExtension: "md",
            kind: .noteDocument,
            byteSize: 42,
            relativeInboxPath: "ShareInbox/item_ok-notes.md",
            createdAtMs: 1_700_000_000_000
        )
        try JSONEncoder().encode([sampleItem]).write(to: manifestURL)
        let loaded = try ShareInboxValidator.readValidatedManifest(containerURL: container)
        XCTAssertEqual(loaded, [sampleItem])

        // Oversized (> 1 MiB) manifest rejected
        try Data(repeating: 0x20, count: ShareInboxValidator.maxManifestBytes + 1).write(to: manifestURL)
        XCTAssertThrowsError(try ShareInboxValidator.readValidatedManifest(containerURL: container)) { err in
            guard case .fileTooLarge = err as? ShareInboxValidationError else {
                XCTFail("Expected .fileTooLarge, got \(err)")
                return
            }
        }

        // Symlinked manifest rejected
        try FileManager.default.removeItem(at: manifestURL)
        let externalFile = FileManager.default.temporaryDirectory
            .appendingPathComponent("keyleaf-external-manifest-\(UUID().uuidString).json")
        try Data("[]".utf8).write(to: externalFile)
        defer { try? FileManager.default.removeItem(at: externalFile) }
        try FileManager.default.createSymbolicLink(at: manifestURL, withDestinationURL: externalFile)
        XCTAssertThrowsError(try ShareInboxValidator.readValidatedManifest(containerURL: container)) { err in
            XCTAssertEqual(err as? ShareInboxValidationError, .containerEscape)
        }

        // resolveContainedInboxFile allows clean inbox files and rejects traversal/symlinks
        let validBacking = inboxDir.appendingPathComponent("item_ok-notes.md")
        try Data("hello".utf8).write(to: validBacking)
        let resolved = try ShareInboxValidator.resolveContainedInboxFile(
            relativeInboxPath: "ShareInbox/item_ok-notes.md",
            canonicalInbox: inboxDir
        )
        XCTAssertEqual(resolved.lastPathComponent, "item_ok-notes.md")

        for badRel in [
            "OtherDir/item_ok-notes.md",
            "ShareInbox/../escape.md",
            "ShareInbox/sub/nested.md",
            "ShareInbox/bad\0.md",
        ] {
            XCTAssertThrowsError(
                try ShareInboxValidator.resolveContainedInboxFile(relativeInboxPath: badRel, canonicalInbox: inboxDir),
                "Expected .containerEscape for '\(badRel)'"
            )
        }

        let symlinkBacking = inboxDir.appendingPathComponent("item_sym-notes.md")
        try FileManager.default.createSymbolicLink(at: symlinkBacking, withDestinationURL: externalFile)
        XCTAssertThrowsError(
            try ShareInboxValidator.resolveContainedInboxFile(
                relativeInboxPath: "ShareInbox/item_sym-notes.md",
                canonicalInbox: inboxDir
            )
        ) { err in
            XCTAssertEqual(err as? ShareInboxValidationError, .containerEscape)
        }
    }

    // MARK: - SpotlightPayloadBuilder

    func testSpotlightPayloadBuilderBuildsNonSecretIdentifiersAndStripsRetractedAndSecrets() throws {
        let lecture = Lecture(
            id: "l_alg_01",
            courseId: "c_cs",
            title: "Master Theorem Bearer supersecret12345678",
            startedAt: 1_700_000_000_000,
            endedAt: 1_700_003_600_000,
            durationMs: 3_600_000,
            audioPath: "recordings/l_alg_01.ogg",
            status: .completed
        )
        let blocks = [
            NoteBlock(
                id: "b_2",
                lectureId: "l_alg_01",
                sortKey: "W",
                type: .paragraph,
                contentMd: "Retracted secret text should never be indexed",
                codeLang: nil,
                calloutKind: nil,
                audioStartMs: 1_000,
                audioEndMs: 2_000,
                status: .retracted,
                supersededBy: nil,
                revision: 2,
                updatedAt: 1_700_000_002_000
            ),
            NoteBlock(
                id: "b_1",
                lectureId: "l_alg_01",
                sortKey: "V",
                type: .paragraph,
                contentMd: "**Recurrence** analysis sk-live-secret-999999 api_key=leakvalue123 for divide and conquer.",
                codeLang: nil,
                calloutKind: nil,
                audioStartMs: 0,
                audioEndMs: 1_000,
                status: .stable,
                supersededBy: nil,
                revision: 1,
                updatedAt: 1_700_000_001_000
            ),
        ]

        let payload = try SpotlightPayloadBuilder.build(
            lecture: lecture,
            courseTitle: "Algorithms",
            blocks: blocks
        )
        XCTAssertEqual(payload.uniqueIdentifier, "keyleaf.lecture.l_alg_01")
        XCTAssertEqual(SpotlightPayloadBuilder.extractLectureId(from: payload.uniqueIdentifier), "l_alg_01")
        XCTAssertEqual(payload.domainIdentifier, SpotlightPayloadBuilder.domainIdentifier)
        XCTAssertEqual(payload.title, "Master Theorem")
        XCTAssertEqual(payload.courseTitle, "Algorithms")
        XCTAssertTrue(payload.contentDescription.contains("Recurrence"))
        XCTAssertTrue(payload.contentDescription.contains("divide and conquer"))
        XCTAssertFalse(payload.contentDescription.contains("Retracted"))
        XCTAssertFalse(payload.contentDescription.contains("sk-live-secret"))
        XCTAssertFalse(payload.contentDescription.contains("leakvalue123"))
        XCTAssertFalse(payload.title.contains("supersecret12345678"))
        XCTAssertLessThanOrEqual(payload.contentDescription.count, SpotlightPayloadBuilder.maxDescriptionChars)

        let serialized = try HostLinkCodec.encodeValue(payload)
        XCTAssertFalse(serialized.contains("sk-live-secret"))
        XCTAssertFalse(serialized.contains("supersecret12345678"))
        XCTAssertFalse(serialized.contains("leakvalue123"))

        let blankLecture = Lecture(
            id: "   ",
            courseId: "c_cs",
            title: "Bad",
            startedAt: 0,
            endedAt: nil,
            durationMs: 0,
            audioPath: "",
            status: .completed
        )
        XCTAssertThrowsError(try SpotlightPayloadBuilder.build(lecture: blankLecture, courseTitle: "CS", blocks: []))
    }

    // MARK: - Canonical UX Lexicon Audit (Zero Emojis, Zero Banned Jargon)

    func testAllNativeCopyAndInfoPlistStringsComplyWithCanonicalUXLexicon() throws {
        let root = try repoRootURL()
        let lexiconURL = root.appendingPathComponent("contracts/lexicon/ux-rules.json")
        let rawData = try Data(contentsOf: lexiconURL)
        let lexicon = try JSONDecoder().decode(JSONValue.self, from: rawData)
        guard let bannedRules = lexicon["bannedJargon"]?.arrayValue else {
            XCTFail("bannedJargon missing in ux-rules.json")
            return
        }

        var compiledRules: [(term: String, regex: NSRegularExpression)] = []
        for rule in bannedRules {
            guard let term = rule["term"]?.stringValue,
                  let source = rule["source"]?.stringValue else {
                XCTFail("Malformed bannedJargon rule: \(rule)")
                continue
            }
            let flags = rule["flags"]?.stringValue ?? ""
            var options: NSRegularExpression.Options = []
            if flags.contains("i") {
                options.insert(.caseInsensitive)
            }
            compiledRules.append((term: term, regex: try NSRegularExpression(pattern: source, options: options)))
        }
        XCTAssertGreaterThanOrEqual(compiledRules.count, 50)

        var stringsToVerify = NativeCopyCatalog.all
        let sampleSnapshots = [
            LiveActivitySnapshot(lectureId: "l_1", title: "Biology", captureState: .recording, elapsedSeconds: 10, isSilenced: false, pendingChunks: 1),
            LiveActivitySnapshot(lectureId: "l_1", title: "Biology", captureState: .recording, elapsedSeconds: 10, isSilenced: true, pendingChunks: 0),
            LiveActivitySnapshot(lectureId: "l_1", title: "Biology", captureState: .paused, elapsedSeconds: 10, isSilenced: false, pendingChunks: 0),
            LiveActivitySnapshot(lectureId: "l_1", title: "Biology", captureState: .finalizing, elapsedSeconds: 10, isSilenced: false, pendingChunks: 2),
            LiveActivitySnapshot(lectureId: "l_1", title: "Biology", captureState: .idle, elapsedSeconds: 0, isSilenced: false, pendingChunks: 0),
        ]
        for snap in sampleSnapshots {
            stringsToVerify.append(snap.statusLabel)
            if let notice = snap.pendingNotice {
                stringsToVerify.append(notice)
            }
        }

        // Also inspect Info.plist usage descriptions & display names when present
        let plistRelativePaths = [
            "apple-app/KeyleafIOS/Info.plist",
            "apple-app/KeyleafWidgets/Info.plist",
            "apple-app/KeyleafShareExtension/Info.plist",
        ]
        for rel in plistRelativePaths {
            let plistURL = root.appendingPathComponent(rel)
            guard FileManager.default.fileExists(atPath: plistURL.path),
                  let data = try? Data(contentsOf: plistURL),
                  let dict = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else {
                continue
            }
            for key in ["CFBundleDisplayName", "NSMicrophoneUsageDescription"] {
                if let value = dict[key] as? String {
                    stringsToVerify.append(value)
                }
            }
        }

        for text in stringsToVerify {
            XCTAssertFalse(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            XCTAssertFalse(containsBannedEmoji(text), "Native copy contains banned emoji: \(text)")
            let nsRange = NSRange(text.startIndex..<text.endIndex, in: text)
            for (term, regex) in compiledRules {
                XCTAssertNil(
                    regex.firstMatch(in: text, options: [], range: nsRange),
                    "Native copy '\(text)' violates banned UX jargon rule '\(term)'"
                )
            }
        }
    }

    private func containsBannedEmoji(_ text: String) -> Bool {
        for scalar in text.unicodeScalars {
            let v = scalar.value
            switch v {
            case 0x1F300...0x1FAFF, 0x2600...0x27BF, 0x2300...0x23FF, 0x2B00...0x2BFF,
                 0x1F1E6...0x1F1FF, 0x2139, 0x25B6, 0x2193, 0x2570, 0xFE0E, 0xFE0F, 0x200D:
                return true
            default:
                continue
            }
        }
        return false
    }
}
