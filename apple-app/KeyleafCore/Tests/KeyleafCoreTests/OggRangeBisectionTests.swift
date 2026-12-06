import Foundation
import XCTest
import KeyleafCore

final class OggRangeBisectionTests: XCTestCase {
    private func buildSyntheticOggOpusStream(
        pageCount: Int,
        pageDurationMs: UInt64,
        preSkip: UInt16,
        includeEOS: Bool,
        variablePayloadSizes: Bool
    ) throws -> (bytes: [UInt8], pageIndex: [(offset: UInt64, granule: UInt64)]) {
        let serial: UInt32 = 0x4B45_594C
        let head = OpusHead(
            version: 1,
            channels: 1,
            preSkip: preSkip,
            inputSampleRateHz: 16_000,
            outputGain: 0,
            mappingFamily: 0
        )
        let tags = OpusTags(vendor: "Keyleaf", comments: ["ENCODER=keyleaf-test"])

        var stream: [UInt8] = []
        stream.append(contentsOf: try encodeOggPage(
            serialNumber: serial,
            pageSequenceNumber: 0,
            granulePosition: 0,
            headerType: OggConstants.flagBOS,
            packets: [head.encode()]
        ))
        stream.append(contentsOf: try encodeOggPage(
            serialNumber: serial,
            pageSequenceNumber: 1,
            granulePosition: 0,
            headerType: 0,
            packets: [tags.encode()]
        ))

        var pageIndex: [(offset: UInt64, granule: UInt64)] = []
        pageIndex.reserveCapacity(pageCount)
        let samplesPerPage = (pageDurationMs * OggConstants.opusGranuleRateHz) / 1_000
        var granule = UInt64(preSkip)

        for i in 0..<pageCount {
            granule += samplesPerPage
            let offset = UInt64(stream.count)
            let isLast = (i + 1 == pageCount)
            let flags: UInt8 = (isLast && includeEOS) ? OggConstants.flagEOS : 0
            let pktLen: Int
            if variablePayloadSizes {
                pktLen = (i < pageCount / 2) ? 40 : 420
            } else {
                pktLen = 96
            }
            let pkt = [UInt8](repeating: 0xFC, count: pktLen)
            let page = try encodeOggPage(
                serialNumber: serial,
                pageSequenceNumber: UInt32(i + 2),
                granulePosition: Int64(granule),
                headerType: flags,
                packets: [pkt]
            )
            stream.append(contentsOf: page)
            pageIndex.append((offset: offset, granule: granule))
        }

        return (stream, pageIndex)
    }

    func testOggParserVerifiesCRC32OpusHeadAndOpusTags() throws {
        var (stream, _) = try buildSyntheticOggOpusStream(
            pageCount: 5,
            pageDurationMs: 200,
            preSkip: 312,
            includeEOS: true,
            variablePayloadSizes: false
        )
        let pages = try OggPage.readAll(Data(stream))
        XCTAssertEqual(pages.count, 7)
        XCTAssertTrue(pages[0].header.isBOS)
        XCTAssertTrue(pages[6].header.isEOS)

        let head = try OpusHead.parse(pages[0].payload)
        XCTAssertEqual(head.channels, 1)
        XCTAssertEqual(head.preSkip, 312)
        XCTAssertEqual(head.inputSampleRateHz, 16_000)

        let tags = try OpusTags.parse(pages[1].payload)
        XCTAssertEqual(tags.vendor, "Keyleaf")
        XCTAssertEqual(tags.comments, ["ENCODER=keyleaf-test"])

        // Corrupt a single payload byte and verify CRC-32 rejects the stream
        stream[stream.count - 1] ^= 0xFF
        XCTAssertThrowsError(try OggPage.readAll(Data(stream)))

        // Malicious OpusTags claiming UInt32.max comments rejected in O(1) without OOM
        var badTags = Array("OpusTags".utf8)
        badTags.append(contentsOf: [4, 0, 0, 0])
        badTags.append(contentsOf: Array("test".utf8))
        badTags.append(contentsOf: [0xFF, 0xFF, 0xFF, 0xFF])
        XCTAssertThrowsError(try OpusTags.parse(badTags))
    }

    func testSeekNearZeroMidStreamAndPastDurationWith80msPreRoll() async throws {
        // 300 pages * 200 ms = 60,000 ms with strong VBR skew
        let (stream, pageIndex) = try buildSyntheticOggOpusStream(
            pageCount: 300,
            pageDurationMs: 200,
            preSkip: 312,
            includeEOS: true,
            variablePayloadSizes: true
        )
        let source = InMemoryOggRangeDataSource(bytes: stream)

        // 1. Seek near 0 ms (30 ms -> pre-roll clamped to 0 ms)
        source.resetCounters()
        let nearZero = try await OggRangeBisection.seek(dataSource: source, requestedPositionMs: 30)
        XCTAssertEqual(nearZero.preRollTargetMs, 0)
        XCTAssertEqual(nearZero.byteOffset, pageIndex[0].offset)
        XCTAssertEqual(nearZero.iterations, 0)
        XCTAssertLessThanOrEqual(source.requestCount, 12)
        XCTAssertFalse(nearZero.truncatedWithoutEOS)

        // 2. Mid-stream seek (25,000 ms -> pre-roll 24,920 ms -> exact prior page at 24,800 ms)
        source.resetCounters()
        let mid = try await OggRangeBisection.seek(dataSource: source, requestedPositionMs: 25_000)
        XCTAssertEqual(mid.clampedTargetMs, 25_000)
        XCTAssertEqual(mid.preRollTargetMs, 24_920)
        XCTAssertEqual(mid.effectiveSeekMs, 24_800)
        XCTAssertLessThanOrEqual(mid.iterations, OggConstants.maxBisectionIterations)
        XCTAssertLessThanOrEqual(source.requestCount, 12)
        XCTAssertTrue(pageIndex.contains(where: { $0.offset == mid.byteOffset }))

        // 3. Seek past durationMs (999,999 ms -> clamped to 60,000 ms -> pre-roll 59,920 ms)
        source.resetCounters()
        let pastEnd = try await OggRangeBisection.seek(dataSource: source, requestedPositionMs: 999_999)
        XCTAssertEqual(pastEnd.durationMs, 60_000)
        XCTAssertEqual(pastEnd.clampedTargetMs, 60_000)
        XCTAssertEqual(pastEnd.preRollTargetMs, 59_920)
        XCTAssertLessThanOrEqual(pastEnd.effectiveSeekMs, pastEnd.preRollTargetMs)
        XCTAssertLessThanOrEqual(pastEnd.iterations, OggConstants.maxBisectionIterations)
        XCTAssertLessThanOrEqual(source.requestCount, 12)
    }

    func testMultiMegabyteSkewedVBRConvergesWithin12RangeRequests() async throws {
        // 3,000 pages * 200 ms = 600,000 ms (~10 min lecture, ~750+ KiB strongly skewed VBR)
        let (stream, pageIndex) = try buildSyntheticOggOpusStream(
            pageCount: 3_000,
            pageDurationMs: 200,
            preSkip: 312,
            includeEOS: true,
            variablePayloadSizes: true
        )
        XCTAssertGreaterThan(stream.count, 500_000)
        let source = InMemoryOggRangeDataSource(bytes: stream)

        let res = try await OggRangeBisection.seek(dataSource: source, requestedPositionMs: 312_000)
        XCTAssertEqual(res.preRollTargetMs, 311_920)
        XCTAssertEqual(res.effectiveSeekMs, 311_800)
        XCTAssertLessThanOrEqual(res.iterations, OggConstants.maxBisectionIterations)
        XCTAssertLessThanOrEqual(res.rangeRequestCount, 12)
        XCTAssertLessThanOrEqual(source.requestCount, 12)
        XCTAssertTrue(pageIndex.contains(where: { $0.offset == res.byteOffset }))
    }

    func testCrashTruncatedStreamWithoutEOSSafelyConverges() async throws {
        var (stream, pageIndex) = try buildSyntheticOggOpusStream(
            pageCount: 120,
            pageDurationMs: 200,
            preSkip: 312,
            includeEOS: false,
            variablePayloadSizes: false
        )
        stream.append(contentsOf: Array("OggS\0\0\u{01}\u{02}\u{03}truncated-crash-tail".utf8))

        let source = InMemoryOggRangeDataSource(bytes: stream)
        let res = try await OggRangeBisection.seek(dataSource: source, requestedPositionMs: 50_000)
        XCTAssertTrue(res.truncatedWithoutEOS)
        XCTAssertEqual(res.durationMs, 24_000)
        XCTAssertEqual(res.clampedTargetMs, 24_000)
        XCTAssertEqual(res.preRollTargetMs, 23_920)
        XCTAssertLessThanOrEqual(res.effectiveSeekMs, res.preRollTargetMs)
        XCTAssertLessThanOrEqual(res.iterations, OggConstants.maxBisectionIterations)
        XCTAssertLessThanOrEqual(source.requestCount, 12)
        XCTAssertTrue(pageIndex.contains(where: { $0.offset == res.byteOffset }))
    }

    func testFindsValidAudioPageStraddling64KiBWindowBoundary() async throws {
        let serial: UInt32 = 0x4B45_594C
        let preSkip: UInt16 = 312
        let head = OpusHead(version: 1, channels: 1, preSkip: preSkip, inputSampleRateHz: 16_000)
        let tags = OpusTags(vendor: "Keyleaf", comments: [])

        // Test both (a) header straddling 64 KiB boundary (16 bytes left < 27-byte header)
        // and (b) 4-byte "OggS" capture pattern straddling boundary (2 bytes left < 4).
        for deltaFromWindow in [16, 2] {
            var stream: [UInt8] = []
            stream.append(contentsOf: try encodeOggPage(
                serialNumber: serial,
                pageSequenceNumber: 0,
                granulePosition: 0,
                headerType: OggConstants.flagBOS,
                packets: [head.encode()]
            ))
            stream.append(contentsOf: try encodeOggPage(
                serialNumber: serial,
                pageSequenceNumber: 1,
                granulePosition: 0,
                headerType: 0,
                packets: [tags.encode()]
            ))

            let audioStart = stream.count
            let targetOffset = audioStart + 65_536 - deltaFromWindow
            stream.append(contentsOf: [UInt8](repeating: 0, count: targetOffset - stream.count))

            let pkt = [UInt8](repeating: 0xFC, count: 96)
            let g1 = Int64(preSkip) + 9_600
            let g2 = Int64(preSkip) + 19_200
            stream.append(contentsOf: try encodeOggPage(
                serialNumber: serial,
                pageSequenceNumber: 2,
                granulePosition: g1,
                headerType: 0,
                packets: [pkt]
            ))
            stream.append(contentsOf: try encodeOggPage(
                serialNumber: serial,
                pageSequenceNumber: 3,
                granulePosition: g2,
                headerType: OggConstants.flagEOS,
                packets: [pkt]
            ))

            let source = InMemoryOggRangeDataSource(bytes: stream)
            let res = try await OggRangeBisection.seek(dataSource: source, requestedPositionMs: 50)
            XCTAssertEqual(res.byteOffset, UInt64(targetOffset), "Failed for delta=\(deltaFromWindow)")
            XCTAssertEqual(res.pageGranulePosition, UInt64(g1))
            XCTAssertLessThanOrEqual(source.requestCount, 12)
        }
    }

    func testMultiPageOpusTagsAnd256KiBCapAndMalformedRejection() async throws {
        let serial: UInt32 = 0x4B45_594C
        let preSkip: UInt16 = 312
        let head = OpusHead(version: 1, channels: 1, preSkip: preSkip, inputSampleRateHz: 16_000)

        // 1. Valid 2-page OpusTags continuation
        let tags = OpusTags(vendor: "Keyleaf", comments: ["NOTE=" + String(repeating: "x", count: 300)])
        let tagsBytes = tags.encode()
        XCTAssertGreaterThan(tagsBytes.count, 255)
        XCTAssertLessThan(tagsBytes.count, 510)
        let part1 = Array(tagsBytes[0..<255])
        let part2 = Array(tagsBytes[255...])

        var stream: [UInt8] = []
        stream.append(contentsOf: try encodeOggPage(
            serialNumber: serial,
            pageSequenceNumber: 0,
            granulePosition: 0,
            headerType: OggConstants.flagBOS,
            packets: [head.encode()]
        ))
        stream.append(contentsOf: encodeRawOggPage(
            serialNumber: serial,
            pageSequenceNumber: 1,
            granulePosition: -1,
            headerType: 0,
            lacing: [255],
            payload: part1
        ))
        stream.append(contentsOf: encodeRawOggPage(
            serialNumber: serial,
            pageSequenceNumber: 2,
            granulePosition: 0,
            headerType: OggConstants.flagContinuation,
            lacing: [UInt8(part2.count)],
            payload: part2
        ))
        let firstAudioOffset = UInt64(stream.count)
        let pkt = [UInt8](repeating: 0xFC, count: 96)
        let g1 = Int64(preSkip) + 9_600
        stream.append(contentsOf: try encodeOggPage(
            serialNumber: serial,
            pageSequenceNumber: 3,
            granulePosition: g1,
            headerType: OggConstants.flagEOS,
            packets: [pkt]
        ))

        let okSource = InMemoryOggRangeDataSource(bytes: stream)
        let res = try await OggRangeBisection.seek(dataSource: okSource, requestedPositionMs: 50)
        XCTAssertEqual(res.byteOffset, firstAudioOffset)
        XCTAssertEqual(res.pageGranulePosition, UInt64(g1))

        // 2. Oversized multi-page OpusTags (> 256 KiB) rejected cleanly
        var oversized: [UInt8] = []
        oversized.append(contentsOf: try encodeOggPage(
            serialNumber: serial,
            pageSequenceNumber: 0,
            granulePosition: 0,
            headerType: OggConstants.flagBOS,
            packets: [head.encode()]
        ))
        let fullLacing = [UInt8](repeating: 255, count: 255)
        let fullPayload = [UInt8](repeating: 0x41, count: 255 * 255) // 65,025 bytes * 5 > 256 KiB
        oversized.append(contentsOf: encodeRawOggPage(
            serialNumber: serial,
            pageSequenceNumber: 1,
            granulePosition: -1,
            headerType: 0,
            lacing: fullLacing,
            payload: fullPayload
        ))
        for seq in UInt32(2)...UInt32(5) {
            oversized.append(contentsOf: encodeRawOggPage(
                serialNumber: serial,
                pageSequenceNumber: seq,
                granulePosition: -1,
                headerType: OggConstants.flagContinuation,
                lacing: fullLacing,
                payload: fullPayload
            ))
        }
        let oversizedSource = InMemoryOggRangeDataSource(bytes: oversized)
        do {
            _ = try await OggRangeBisection.seek(dataSource: oversizedSource, requestedPositionMs: 50)
            XCTFail("Expected oversized OpusTags (> 256 KiB) to fail")
        } catch let err as OggError {
            if case .invalidStream = err {
                // expected
            } else {
                XCTFail("Unexpected OggError: \(err)")
            }
        }

        // 3. Empty & non-Ogg streams fail cleanly
        let emptySource = InMemoryOggRangeDataSource(bytes: [])
        do {
            _ = try await OggRangeBisection.seek(dataSource: emptySource, requestedPositionMs: 1_000)
            XCTFail("Expected empty stream to fail")
        } catch is OggError {}

        let junkSource = InMemoryOggRangeDataSource(bytes: [UInt8](repeating: 0, count: 1024))
        do {
            _ = try await OggRangeBisection.seek(dataSource: junkSource, requestedPositionMs: 1_000)
            XCTFail("Expected non-Ogg stream to fail")
        } catch is OggError {}
    }

    func testLinearSnapFindsPageWhenProbeLandsInsideOggSMagic() async throws {
        let serial: UInt32 = 0x4B45_594C
        let preSkip: UInt16 = 312
        let head = OpusHead(version: 1, channels: 1, preSkip: preSkip, inputSampleRateHz: 16_000)
        let tags = OpusTags(vendor: "Keyleaf", comments: [])

        // Verify all 3 off-by-3 offsets where bisection probe lands inside the 4-byte "OggS" magic
        // (`targetOffset + 1`, `+ 2`, `+ 3`), causing hiByte = probe and entering linearSnapPriorPage.
        for magicInteriorDelta in [1, 2, 3] {
            var stream: [UInt8] = []
            stream.append(contentsOf: try encodeOggPage(
                serialNumber: serial,
                pageSequenceNumber: 0,
                granulePosition: 0,
                headerType: OggConstants.flagBOS,
                packets: [head.encode()]
            ))
            stream.append(contentsOf: try encodeOggPage(
                serialNumber: serial,
                pageSequenceNumber: 1,
                granulePosition: 0,
                headerType: 0,
                packets: [tags.encode()]
            ))

            let firstOffset = stream.count
            let pkt = [UInt8](repeating: 0xFC, count: 96)
            let gFirst = Int64(preSkip) + 9_600      // 200 ms
            let gTarget = Int64(preSkip) + 48_000    // 1,000 ms
            let gLast = Int64(preSkip) + 96_000      // 2,000 ms

            stream.append(contentsOf: try encodeOggPage(
                serialNumber: serial,
                pageSequenceNumber: 2,
                granulePosition: gFirst,
                headerType: 0,
                packets: [pkt]
            ))

            // Place lastAudio 100,000 bytes after firstAudio (> 64 KiB) so iter 1 interpolates:
            // preRollTarget = 1,080 - 80 = 1,000 ms => delta = 38,400 / 86,400
            let byteSpan = 100_000
            let interpOffset = firstOffset + (byteSpan * 38_400) / 86_400
            let targetOffset = interpOffset - magicInteriorDelta
            XCTAssertGreaterThan(targetOffset, stream.count)

            stream.append(contentsOf: [UInt8](repeating: 0, count: targetOffset - stream.count))
            stream.append(contentsOf: try encodeOggPage(
                serialNumber: serial,
                pageSequenceNumber: 3,
                granulePosition: gTarget,
                headerType: 0,
                packets: [pkt]
            ))

            let lastOffset = firstOffset + byteSpan
            XCTAssertGreaterThan(lastOffset, stream.count)
            stream.append(contentsOf: [UInt8](repeating: 0, count: lastOffset - stream.count))
            stream.append(contentsOf: try encodeOggPage(
                serialNumber: serial,
                pageSequenceNumber: 4,
                granulePosition: gLast,
                headerType: OggConstants.flagEOS,
                packets: [pkt]
            ))

            let source = InMemoryOggRangeDataSource(bytes: stream)
            let res = try await OggRangeBisection.seek(dataSource: source, requestedPositionMs: 1_080)
            XCTAssertEqual(
                res.byteOffset,
                UInt64(targetOffset),
                "Expected linearSnapPriorPage to find page when probe landed at targetOffset+\(magicInteriorDelta)"
            )
            XCTAssertEqual(res.effectiveSeekMs, 1_000)
            XCTAssertLessThanOrEqual(source.requestCount, 12)
        }
    }

    func testURLSessionDataSourceRejectsCleartextRemoteHTTPAndCapsUnranged200OK() async throws {
        // 1. Offline URL validation: https:// and loopback http:// allowed; remote http:// and file:// rejected
        for allowed in [
            "https://r2.example.com/lectures/l_1.ogg",
            "http://127.0.0.1:48123/audio/l_1.ogg",
            "http://localhost:48123/audio/l_1.ogg",
            "http://[::1]:48123/audio/l_1.ogg",
        ] {
            let url = try XCTUnwrap(URL(string: allowed))
            XCTAssertNoThrow(try URLSessionOggRangeDataSource.validateURL(url), "Expected \(allowed) to be allowed")
        }

        for rejected in [
            "http://cdn.example.com/lectures/l_1.ogg",
            "http://192.168.1.50:8080/l_1.ogg",
            "file:///tmp/lecture.ogg",
            "ftp://files.example.com/l_1.ogg",
        ] {
            let url = try XCTUnwrap(URL(string: rejected))
            let ds = URLSessionOggRangeDataSource(
                url: url,
                headers: ["Authorization": "Bearer do-not-send-over-http"]
            )
            do {
                _ = try await ds.contentLength()
                XCTFail("Expected contentLength() to reject \(rejected)")
            } catch let err as OggError {
                guard case .dataSourceError = err else {
                    XCTFail("Unexpected OggError for \(rejected): \(err)")
                    return
                }
            }
            do {
                _ = try await ds.fetchRange(start: 0, endInclusive: 15)
                XCTFail("Expected fetchRange() to reject \(rejected)")
            } catch let err as OggError {
                guard case .dataSourceError = err else {
                    XCTFail("Unexpected OggError for \(rejected): \(err)")
                    return
                }
            }
        }

        // 2. Live loopback 200 OK fallback size-cap enforcement (LoopbackAssetAdapter serves 200 OK)
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("keyleaf-ogg-cap-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        try Data(repeating: 0x42, count: 256).write(to: tmpDir.appendingPathComponent("sample.ogg"))

        let adapter = try LoopbackAssetAdapter(rootURL: tmpDir)
        let baseURL = try await adapter.start()
        defer { adapter.stop() }
        let fileURL = baseURL.appendingPathComponent("sample.ogg")

        let cappedSource = URLSessionOggRangeDataSource(url: fileURL, maxUnrangedFallbackBytes: 64)
        do {
            _ = try await cappedSource.fetchRange(start: 0, endInclusive: 15)
            XCTFail("Expected 200 OK response exceeding maxUnrangedFallbackBytes to throw")
        } catch let err as OggError {
            guard case .dataSourceError = err else {
                XCTFail("Expected dataSourceError on oversized 200 OK, got \(err)")
                return
            }
        }

        let allowedSource = URLSessionOggRangeDataSource(url: fileURL, maxUnrangedFallbackBytes: 1_024)
        let slice = try await allowedSource.fetchRange(start: 10, endInclusive: 25)
        XCTAssertEqual(slice.count, 16)

        // 3. Deterministic URLProtocol tests: chunked unknown-length 200 OK abort,
        // https -> cleartext remote http redirect downgrade rejection, and 206 byte cap.
        defer { MockOggStubStore.shared.removeAll() }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockOggURLProtocol.self]
        let mockSession = URLSession(configuration: config)

        // 3a. Chunked / unknown-Content-Length 200 OK body exceeding cap aborts while streaming
        let chunkedURL = try XCTUnwrap(URL(string: "https://r2.example.com/chunked-200.ogg"))
        MockOggStubStore.shared.set(
            url: chunkedURL.absoluteString,
            stub: MockOggStub(
                responseURL: chunkedURL,
                statusCode: 200,
                headers: nil,
                body: Data(repeating: 0xAA, count: 256)
            )
        )
        let chunkedDS = URLSessionOggRangeDataSource(
            url: chunkedURL,
            session: mockSession,
            maxUnrangedFallbackBytes: 64
        )
        do {
            _ = try await chunkedDS.contentLength()
            XCTFail("Expected chunked oversized 200 OK contentLength() to fail")
        } catch let err as OggError {
            guard case .dataSourceError = err else {
                XCTFail("Expected dataSourceError, got \(err)")
                return
            }
        }
        do {
            _ = try await chunkedDS.fetchRange(start: 0, endInclusive: 15)
            XCTFail("Expected chunked oversized 200 OK fetchRange() to fail")
        } catch let err as OggError {
            guard case .dataSourceError = err else {
                XCTFail("Expected dataSourceError, got \(err)")
                return
            }
        }

        // 3b. Redirect downgrade from https:// to cleartext remote http:// is rejected
        let downgradeStartURL = try XCTUnwrap(URL(string: "https://r2.example.com/downgrade.ogg"))
        let downgradeFinalURL = try XCTUnwrap(URL(string: "http://evil.example.com/downgrade.ogg"))
        MockOggStubStore.shared.set(
            url: downgradeStartURL.absoluteString,
            stub: MockOggStub(
                responseURL: downgradeFinalURL,
                statusCode: 206,
                headers: ["Content-Range": "bytes 0-15/1024"],
                body: Data(repeating: 0x55, count: 16)
            )
        )
        let downgradeDS = URLSessionOggRangeDataSource(url: downgradeStartURL, session: mockSession)
        do {
            _ = try await downgradeDS.fetchRange(start: 0, endInclusive: 15)
            XCTFail("Expected https -> cleartext remote http downgrade to fail")
        } catch let err as OggError {
            guard case .dataSourceError = err else {
                XCTFail("Expected dataSourceError on downgrade redirect, got \(err)")
                return
            }
        }

        // 3c. Oversized 206 Partial Content response is bounded strictly to requested range length
        let capped206URL = try XCTUnwrap(URL(string: "https://r2.example.com/capped-206.ogg"))
        MockOggStubStore.shared.set(
            url: capped206URL.absoluteString,
            stub: MockOggStub(
                responseURL: capped206URL,
                statusCode: 206,
                headers: ["Content-Range": "bytes 0-15/4096"],
                body: Data(repeating: 0x77, count: 128)
            )
        )
        let capped206DS = URLSessionOggRangeDataSource(url: capped206URL, session: mockSession)
        let bounded206 = try await capped206DS.fetchRange(start: 0, endInclusive: 15)
        XCTAssertEqual(bounded206.count, 16)
    }
}

private struct MockOggStub: Sendable {
    let responseURL: URL
    let statusCode: Int
    let headers: [String: String]?
    let body: Data
}

private final class MockOggStubStore: @unchecked Sendable {
    static let shared = MockOggStubStore()

    private let lock = NSLock()
    private var stubs: [String: MockOggStub] = [:]

    func set(url: String, stub: MockOggStub) {
        lock.withLock { stubs[url] = stub }
    }

    func get(url: String) -> MockOggStub? {
        lock.withLock { stubs[url] }
    }

    func removeAll() {
        lock.withLock { stubs.removeAll() }
    }
}

private final class MockOggURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        guard let urlStr = request.url?.absoluteString,
              let stub = MockOggStubStore.shared.get(url: urlStr),
              let response = HTTPURLResponse(
                  url: stub.responseURL,
                  statusCode: stub.statusCode,
                  httpVersion: "HTTP/1.1",
                  headerFields: stub.headers
              ) else {
            client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable))
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if !stub.body.isEmpty && request.httpMethod?.uppercased() != "HEAD" {
            client?.urlProtocol(self, didLoad: stub.body)
        }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
