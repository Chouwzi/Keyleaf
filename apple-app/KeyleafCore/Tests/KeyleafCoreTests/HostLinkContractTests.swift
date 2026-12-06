import Foundation
import XCTest
import KeyleafCore

final class HostLinkContractTests: XCTestCase {
    private func repoRootURL(filePath: String = #filePath) throws -> URL {
        var dir = URL(fileURLWithPath: filePath).deletingLastPathComponent()
        for _ in 0..<10 {
            let candidate = dir.appendingPathComponent("contracts/golden-vectors/host-link-v2.json")
            if FileManager.default.fileExists(atPath: candidate.path) {
                return dir
            }
            dir = dir.deletingLastPathComponent()
        }
        throw XCTSkip("Could not locate repository root containing contracts/golden-vectors/host-link-v2.json")
    }

    private func assertJSONSemanticallyEqual(
        _ expected: JSONValue,
        _ actual: JSONValue,
        path: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        switch (expected, actual) {
        case (.null, .null):
            return
        case let (.bool(e), .bool(a)):
            XCTAssertEqual(e, a, "JSON bool mismatch at \(path)", file: file, line: line)
        case let (.string(e), .string(a)):
            XCTAssertEqual(e, a, "JSON string mismatch at \(path)", file: file, line: line)
        case (.integer, .integer), (.integer, .number), (.number, .integer), (.number, .number):
            guard let ef = expected.doubleValue, let af = actual.doubleValue else {
                XCTFail("Expected finite JSON numbers at \(path)", file: file, line: line)
                return
            }
            XCTAssertEqual(ef, af, accuracy: 1e-6, "JSON numeric mismatch at \(path)", file: file, line: line)
        case let (.array(e), .array(a)):
            XCTAssertEqual(e.count, a.count, "JSON array length mismatch at \(path)", file: file, line: line)
            for idx in 0..<min(e.count, a.count) {
                assertJSONSemanticallyEqual(e[idx], a[idx], path: "\(path)[\(idx)]", file: file, line: line)
            }
        case let (.object(e), .object(a)):
            XCTAssertEqual(Set(e.keys), Set(a.keys), "JSON object keys mismatch at \(path)", file: file, line: line)
            for (key, expectedVal) in e {
                guard let actualVal = a[key] else {
                    XCTFail("Missing key '\(key)' at \(path)", file: file, line: line)
                    continue
                }
                assertJSONSemanticallyEqual(expectedVal, actualVal, path: "\(path).\(key)", file: file, line: line)
            }
        default:
            XCTFail("JSON type mismatch at \(path): expected=\(expected) actual=\(actual)", file: file, line: line)
        }
    }

    func testValidGoldenVectorsDecodeAndRoundTripCleanly() throws {
        let root = try repoRootURL()
        let vectorsURL = root.appendingPathComponent("contracts/golden-vectors/host-link-v2.json")
        let rawData = try Data(contentsOf: vectorsURL)
        let rootJSON = try JSONDecoder().decode(JSONValue.self, from: rawData)

        guard let validFrames = rootJSON["validFrames"]?.arrayValue else {
            XCTFail("validFrames array missing in host-link-v2.json")
            return
        }
        XCTAssertGreaterThanOrEqual(validFrames.count, 12)

        var coveredFrames = Set<String>()
        var coveredDomains = Set<String>()
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        let decoder = JSONDecoder()

        for entry in validFrames {
            guard let id = entry["id"]?.stringValue,
                  let frameType = entry["frameType"]?.stringValue,
                  let domain = entry["domain"]?.stringValue,
                  let expectedValue = entry["frame"] else {
                XCTFail("Malformed validFrames entry: \(entry)")
                continue
            }

            let frameBytes = try encoder.encode(expectedValue)
            let parsed = try HostLinkCodec.parseFrame(frameBytes)
            let reencoded = try HostLinkCodec.encode(parsed)
            let actualValue = try decoder.decode(JSONValue.self, from: Data(reencoded.utf8))

            assertJSONSemanticallyEqual(expectedValue, actualValue, path: id)
            coveredFrames.insert(frameType)
            coveredDomains.insert(domain)
        }

        XCTAssertEqual(coveredFrames, Set(["intent_req", "intent_res", "state_patch", "telemetry"]))
        XCTAssertEqual(coveredDomains, Set(["notebook", "capture", "playback", "vault"]))
    }

    func testInvalidGoldenVectorsAreAllRejected() throws {
        let root = try repoRootURL()
        let vectorsURL = root.appendingPathComponent("contracts/golden-vectors/host-link-v2.json")
        let rawData = try Data(contentsOf: vectorsURL)
        let rootJSON = try JSONDecoder().decode(JSONValue.self, from: rawData)

        guard let invalidFrames = rootJSON["invalidFrames"]?.arrayValue else {
            XCTFail("invalidFrames array missing in host-link-v2.json")
            return
        }
        XCTAssertGreaterThanOrEqual(invalidFrames.count, 8)

        let encoder = JSONEncoder()
        for entry in invalidFrames {
            guard let id = entry["id"]?.stringValue,
                  let reason = entry["reason"]?.stringValue,
                  let frameVal = entry["frame"] else {
                XCTFail("Malformed invalidFrames entry: \(entry)")
                continue
            }
            let frameBytes = try encoder.encode(frameVal)
            XCTAssertThrowsError(
                try HostLinkCodec.parseFrame(frameBytes),
                "Expected invalid golden vector '\(id)' (\(reason)) to be rejected"
            )
        }
    }

    func testRejectsMissingRequiredFieldsNullOptionalsAndOutOfRangeValues() throws {
        let invalidCases: [(String, String)] = [
            ("empty_notebook_reset", #"{"frame":"state_patch","kind":"reset","generation":1,"domain":"notebook","patch":{}}"#),
            ("empty_capture_reset", #"{"frame":"state_patch","kind":"reset","generation":1,"domain":"capture","patch":{}}"#),
            ("empty_playback_reset", #"{"frame":"state_patch","kind":"reset","generation":1,"domain":"playback","patch":{}}"#),
            ("empty_vault_reset", #"{"frame":"state_patch","kind":"reset","generation":1,"domain":"vault","patch":{}}"#),
            ("capture_telemetry_missing_lecture_id", #"{"frame":"telemetry","kind":"capture","payload":{"captureState":"RECORDING","elapsedMs":100,"rmsDb":-20,"pendingChunks":0,"isSilenced":false}}"#),
            ("playback_telemetry_missing_lecture_id", #"{"frame":"telemetry","kind":"playback","payload":{"positionMs":100,"durationMs":1000,"isPlaying":true,"speed":1.0}}"#),
            ("caption_telemetry_missing_lecture_id", #"{"frame":"telemetry","kind":"caption","payload":{"text":"hi","timestampMs":100,"source":"live_audio"}}"#),
            ("save_anchor_missing_block_id", #"{"frame":"intent_req","intentId":"op_anc","domain":"notebook","op":"notebook.saveAnchor","payload":{"lectureId":"l_1"}}"#),
            ("vault_delta_missing_nested_capability_key", #"{"frame":"state_patch","kind":"delta","generation":1,"domain":"vault","patch":{"capabilities":{"cloudSync":false,"byokMode":true}}}"#),
            ("vault_delta_missing_nested_endpoint_key", #"{"frame":"state_patch","kind":"delta","generation":1,"domain":"vault","patch":{"endpoint":{"baseUrl":"https://x.test/v1"}}}"#),
            ("vault_delta_missing_nested_preference_key", #"{"frame":"state_patch","kind":"delta","generation":1,"domain":"vault","patch":{"preferences":{"summaryStyle":"auto"}}}"#),
            ("notebook_delta_missing_refinement_lecture_id", #"{"frame":"state_patch","kind":"delta","generation":1,"domain":"notebook","patch":{"refinement":{"phase":"idle","label":"","progress":0}}}"#),
            ("blank_intent_id", #"{"frame":"intent_req","intentId":"   ","domain":"vault","op":"vault.reset","payload":{}}"#),
            ("mismatched_domain_and_op", #"{"frame":"intent_req","intentId":"op_1","domain":"capture","op":"vault.reset","payload":{}}"#),
            ("extra_field_on_vault_reset", #"{"frame":"intent_req","intentId":"op_1","domain":"vault","op":"vault.reset","payload":{"extra":true}}"#),
            ("negative_mic_sensitivity", #"{"frame":"intent_req","intentId":"op_1","domain":"vault","op":"vault.updatePreferences","payload":{"micSensitivity":-1}}"#),
            ("float_mic_sensitivity", #"{"frame":"intent_req","intentId":"op_1","domain":"vault","op":"vault.updatePreferences","payload":{"micSensitivity":75.5}}"#),
            ("zero_playback_speed", #"{"frame":"intent_req","intentId":"op_1","domain":"playback","op":"playback.setSpeed","payload":{"speed":0}}"#),
            ("refinement_progress_gt_1", #"{"frame":"state_patch","kind":"delta","generation":1,"domain":"notebook","patch":{"refinement":{"lectureId":null,"phase":"deep_review","label":"Polishing","progress":1.1}}}"#),
            ("empty_write_only_secret_string", #"{"frame":"intent_req","intentId":"op_1","domain":"vault","op":"vault.updateEndpoint","payload":{"config":{},"writeOnlySecrets":{"apiKey":""}}}"#),
            ("intent_res_ok_true_with_error", #"{"frame":"intent_res","intentId":"op_1","ok":true,"error":{"code":"INTERNAL_ERROR","userMessage":"Oops"}}"#),
            ("intent_res_ok_true_with_null_error", #"{"frame":"intent_res","intentId":"op_1","ok":true,"error":null}"#),
            ("intent_res_ok_false_with_null_data", #"{"frame":"intent_res","intentId":"op_1","ok":false,"data":null,"error":{"code":"INTERNAL_ERROR","userMessage":"Oops"}}"#),
            ("state_patch_with_null_revision", #"{"frame":"state_patch","kind":"delta","generation":1,"domain":"vault","revision":null,"patch":{}}"#),
            ("negative_seek_ms", #"{"frame":"intent_req","intentId":"op_f2","domain":"playback","op":"playback.seek","payload":{"lectureId":"l_1","positionMs":-0.5}}"#),
        ]

        for (name, raw) in invalidCases {
            XCTAssertThrowsError(
                try HostLinkCodec.parseFrame(raw),
                "Expected invalid case '\(name)' to be rejected"
            )
        }

        // Custom summary prompt boundary: 600 chars allowed, 601 multibyte chars rejected
        let okPrompt = String(repeating: "a", count: 600)
        let okJSON = #"{"frame":"intent_req","intentId":"op_p1","domain":"vault","op":"vault.updatePreferences","payload":{"customSummaryPrompt":"\#(okPrompt)"}}"#
        XCTAssertNoThrow(try HostLinkCodec.parseFrame(okJSON))

        let tooLongPrompt = String(repeating: "ă", count: 601)
        let badJSON = #"{"frame":"intent_req","intentId":"op_p2","domain":"vault","op":"vault.updatePreferences","payload":{"customSummaryPrompt":"\#(tooLongPrompt)"}}"#
        XCTAssertThrowsError(try HostLinkCodec.parseFrame(badJSON))

        // Non-negative JSON float ms accepted & truncated
        let floatSeek = #"{"frame":"intent_req","intentId":"op_f1","domain":"playback","op":"playback.seek","payload":{"lectureId":"l_1","positionMs":18250.75}}"#
        let intent = try HostLinkCodec.parseIntent(floatSeek)
        if case .playbackSeek(let payload) = intent.op {
            XCTAssertEqual(payload.positionMs, 18_250)
        } else {
            XCTFail("Expected playbackSeek intent")
        }
    }

    func testWriteOnlySecretsAndIntentRequestRedactRawSecretsInLogs() throws {
        let rawReq = """
        {
            "frame": "intent_req",
            "intentId": "op_secret_dbg",
            "domain": "vault",
            "op": "vault.updateEndpoint",
            "payload": {
                "config": { "baseUrl": "https://notes.example.com/v1" },
                "writeOnlySecrets": {
                    "apiKey": "live-secret-do-not-log-42",
                    "cfAccessClientSecret": "cf-secret-do-not-log-99"
                }
            }
        }
        """
        let intent = try HostLinkCodec.parseIntent(rawReq)
        let desc = String(describing: intent)
        let debugDesc = String(reflecting: intent)
        for text in [desc, debugDesc] {
            XCTAssertFalse(text.contains("live-secret-do-not-log-42"))
            XCTAssertFalse(text.contains("cf-secret-do-not-log-99"))
            XCTAssertTrue(text.contains("[REDACTED]"))
        }
    }

    func testFractionalIndexExactCrossPlatformParity() {
        XCTAssertEqual(FractionalIndex.initialKey(), "V")
        XCTAssertEqual(FractionalIndex.keyBetween(nil, nil), "V")
        XCTAssertTrue(FractionalIndex.isValidKey("V"))
        XCTAssertTrue(FractionalIndex.isValidKey("0V"))
        XCTAssertTrue(FractionalIndex.isValidKey("zV"))
        XCTAssertFalse(FractionalIndex.isValidKey(""))
        XCTAssertFalse(FractionalIndex.isValidKey("0"))
        XCTAssertFalse(FractionalIndex.isValidKey("A0"))
        XCTAssertFalse(FractionalIndex.isValidKey("A-B"))
        XCTAssertFalse(FractionalIndex.isValidKey("đ"))

        // Exact parity vectors against TypeScript, Kotlin, and Rust
        XCTAssertEqual(FractionalIndex.keyBetween("V", nil), "W")
        XCTAssertEqual(FractionalIndex.keyBetween("z", nil), "zV")
        XCTAssertEqual(FractionalIndex.keyBetween("", nil), "V")
        XCTAssertEqual(FractionalIndex.keyBetween(nil, "V"), "F")
        XCTAssertEqual(FractionalIndex.keyBetween(nil, "1"), "0V")
        XCTAssertEqual(FractionalIndex.keyBetween(nil, "01"), "00V")
        XCTAssertEqual(FractionalIndex.keyBetween("A", "B"), "AV")
        XCTAssertEqual(FractionalIndex.keyBetween("AV", "B"), "AW")
        XCTAssertEqual(FractionalIndex.keyBetween("Az", "B"), "AzV")
        XCTAssertEqual(FractionalIndex.keyBetween("A", "C"), "B")
        XCTAssertEqual(FractionalIndex.keyBetween("A", "A0V"), "A0F")

        // Rejects invalid bounds & length overflow
        XCTAssertNil(FractionalIndex.keyBetween("V", "V"))
        XCTAssertNil(FractionalIndex.keyBetween("W", "V"))
        XCTAssertNil(FractionalIndex.keyBetween("V!", nil))
        XCTAssertNil(FractionalIndex.keyBetween(nil, "V!"))
        XCTAssertNil(FractionalIndex.keyBetween(nil, "0"))
        XCTAssertNil(FractionalIndex.keyBetween(nil, nil, maxKeyLength: 0))
        XCTAssertNil(FractionalIndex.keyBetween("z", nil, maxKeyLength: 1))

        // Repeated append, prepend, and midpoint insertions preserve strict byte ordering
        var keys = [FractionalIndex.initialKey()]
        for _ in 0..<80 {
            let next = FractionalIndex.keyBetween(keys.last, nil)!
            XCTAssertTrue(FractionalIndex.isValidKey(next))
            XCTAssertTrue(keys.last! < next)
            keys.append(next)
        }

        var head = FractionalIndex.initialKey()
        for _ in 0..<25 {
            let prev = FractionalIndex.keyBetween(nil, head)!
            XCTAssertTrue(FractionalIndex.isValidKey(prev))
            XCTAssertTrue(prev < head)
            head = prev
        }

        var left = "A"
        let right = "B"
        for _ in 0..<40 {
            let mid = FractionalIndex.keyBetween(left, right)!
            XCTAssertTrue(FractionalIndex.isValidKey(mid))
            XCTAssertTrue(left < mid && mid < right)
            left = mid
        }
    }

    func testRouterUserMessagesSatisfyCanonicalUXLexiconRules() throws {
        let root = try repoRootURL()
        let lexiconURL = root.appendingPathComponent("contracts/lexicon/ux-rules.json")
        let rawData = try Data(contentsOf: lexiconURL)
        let lexicon = try JSONDecoder().decode(JSONValue.self, from: rawData)
        guard let bannedRules = lexicon["bannedJargon"]?.arrayValue else {
            XCTFail("bannedJargon missing in ux-rules.json")
            return
        }

        for msg in HostLinkMessages.all {
            XCTAssertFalse(msg.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            XCTAssertFalse(containsBannedEmoji(msg), "userMessage contains banned emoji: \(msg)")
            for rule in bannedRules {
                guard let term = rule["term"]?.stringValue else { continue }
                let flags = rule["flags"]?.stringValue ?? ""
                let caseInsensitive = flags.contains("i")
                XCTAssertFalse(
                    containsWordPhrase(haystack: msg, phrase: term, caseInsensitive: caseInsensitive),
                    "userMessage '\(msg)' violates banned UX jargon term '\(term)'"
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

    private func containsWordPhrase(haystack: String, phrase: String, caseInsensitive: Bool) -> Bool {
        let h = caseInsensitive ? haystack.lowercased() : haystack
        let p = caseInsensitive ? phrase.lowercased() : phrase
        var searchStart = h.startIndex
        while let range = h.range(of: p, range: searchStart..<h.endIndex) {
            let leftOk: Bool
            if range.lowerBound == h.startIndex {
                leftOk = true
            } else {
                let prev = h[h.index(before: range.lowerBound)]
                leftOk = !prev.isLetter && !prev.isNumber && prev != "_"
            }
            let rightOk: Bool
            if range.upperBound == h.endIndex {
                rightOk = true
            } else {
                let next = h[range.upperBound]
                rightOk = !next.isLetter && !next.isNumber && next != "_"
            }
            if leftOk && rightOk {
                return true
            }
            searchStart = h.index(after: range.lowerBound)
        }
        return false
    }
}
