import Foundation
import Testing
@testable import DiarizationCore

@Suite("asr-serve framing")
struct AsrProtocolTests {
    /// A byte source that hands out `data` in chunks of at most `chunk`
    /// bytes, so framing is exercised across arbitrary read boundaries.
    private func source(_ data: Data, chunk: Int = 7) -> (Int) -> Data {
        var offset = 0
        return { maxBytes in
            let take = min(maxBytes, chunk, data.count - offset)
            guard take > 0 else { return Data() }
            defer { offset += take }
            return data.subdata(in: offset..<(offset + take))
        }
    }

    private func frame(id: Int, samples: [Float], language: String? = nil) -> Data {
        var header = "{\"id\":\(id),\"samples\":\(samples.count)"
        if let language { header += ",\"language\":\"\(language)\"" }
        header += "}\n"
        var data = Data(header.utf8)
        for sample in samples {
            var bits = sample.bitPattern.littleEndian
            withUnsafeBytes(of: &bits) { data.append(contentsOf: $0) }
        }
        return data
    }

    @Test func readsConsecutiveRequestsAcrossChunkBoundaries() throws {
        var stream = frame(id: 1, samples: [0.5, -0.25, 1.0], language: "de")
        stream.append(frame(id: 2, samples: []))
        let reader = AsrRequestReader(read: source(stream))

        let first = try #require(try reader.next())
        #expect(first.header == AsrRequestHeader(id: 1, samples: 3, language: "de"))
        #expect(first.samples == [0.5, -0.25, 1.0])

        let second = try #require(try reader.next())
        #expect(second.header.id == 2)
        #expect(second.header.language == nil)
        #expect(second.samples.isEmpty)

        #expect(try reader.next() == nil)
    }

    @Test func cleanEndOfStreamReturnsNil() throws {
        let reader = AsrRequestReader(read: source(Data()))
        #expect(try reader.next() == nil)
    }

    @Test func rejectsMalformedHeader() {
        let reader = AsrRequestReader(read: source(Data("not json\n".utf8)))
        #expect(throws: AsrProtocolError.malformedHeader("not json")) {
            _ = try reader.next()
        }
    }

    @Test func rejectsOversizedSampleCount() {
        let header = "{\"id\":1,\"samples\":\(asrMaxRequestSamples + 1)}\n"
        let reader = AsrRequestReader(read: source(Data(header.utf8)))
        #expect(throws: AsrProtocolError.invalidSampleCount(asrMaxRequestSamples + 1)) {
            _ = try reader.next()
        }
    }

    @Test func rejectsTruncatedPayload() {
        var stream = Data("{\"id\":1,\"samples\":4}\n".utf8)
        stream.append(Data(count: 6))  // 16 bytes expected
        let reader = AsrRequestReader(read: source(stream))
        #expect(throws: AsrProtocolError.truncatedPayload(expected: 16, received: 6)) {
            _ = try reader.next()
        }
    }

    @Test func padsShortAudioWithSilenceOnly() {
        #expect(padToMinimum([0.1, 0.2], minimum: 4) == [0.1, 0.2, 0, 0])
        #expect(padToMinimum([0.1, 0.2, 0.3], minimum: 2) == [0.1, 0.2, 0.3])
    }

    @Test func encodesPrefixedResponseLines() throws {
        let line = encodeAsrLine(prefix: asrResultPrefix, AsrResult(id: 3, text: "hallo", ms: 42))
        #expect(line.hasPrefix(asrResultPrefix))
        let body = Data(line.dropFirst(asrResultPrefix.count).utf8)
        #expect(try JSONDecoder().decode(AsrResult.self, from: body) == AsrResult(id: 3, text: "hallo", ms: 42))
    }
}

@Suite("ASR model readiness")
struct AsrReadinessTests {
    private func temporaryDirectory() throws -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("asr-readiness-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    private func populate(_ root: URL, skipping skipped: String? = nil) throws {
        for relativePath in AsrReadiness.requiredModelRelativePaths where relativePath != skipped {
            let target = relativePath.hasSuffix(".mlmodelc")
                ? root.appendingPathComponent(relativePath).appendingPathComponent("coremldata.bin")
                : root.appendingPathComponent(relativePath)
            try FileManager.default.createDirectory(
                at: target.deletingLastPathComponent(), withIntermediateDirectories: true
            )
            try Data([0x01]).write(to: target)
        }
    }

    @Test func cacheDirectoryPrefersExplicitOverride() {
        let url = AsrReadiness.cacheDirectory(
            environment: ["STENOAI_ASR_MODEL_DIR": "/tmp/asr", "STENOAI_USER_DATA_DIR": "/tmp/user"],
            homeDirectory: URL(fileURLWithPath: "/Users/test")
        )
        #expect(url.path == "/tmp/asr")
    }

    @Test func cacheDirectoryHonoursUserDataDir() {
        let url = AsrReadiness.cacheDirectory(
            model: "parakeet-v3",
            environment: ["STENOAI_USER_DATA_DIR": "/tmp/user"],
            homeDirectory: URL(fileURLWithPath: "/Users/test")
        )
        #expect(url.path == "/tmp/user/models/asr/parakeet-v3")
    }

    @Test func cacheDirectoryDefaultsBelowStenoAppSupport() {
        let url = AsrReadiness.cacheDirectory(
            environment: [:], homeDirectory: URL(fileURLWithPath: "/Users/test")
        )
        #expect(url.path == "/Users/test/Library/Application Support/stenoai/models/asr/parakeet-v3")
    }

    @Test func emptyCacheReportsEveryModelMissing() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let status = AsrReadiness.status(cacheDirectory: root)
        #expect(!status.ready)
        #expect(status.missingModels == AsrReadiness.requiredModelRelativePaths)
    }

    @Test func completeCacheIsReady() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        try populate(root)
        #expect(AsrReadiness.status(cacheDirectory: root).ready)
    }

    @Test func emptyBundleDirectoryCountsAsMissing() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let bundle = try #require(AsrReadiness.requiredModelRelativePaths.first { $0.hasSuffix(".mlmodelc") })
        try populate(root, skipping: bundle)
        // An interrupted download leaves the directory without its payload.
        try FileManager.default.createDirectory(
            at: root.appendingPathComponent(bundle), withIntermediateDirectories: true
        )
        let status = AsrReadiness.status(cacheDirectory: root)
        #expect(!status.ready)
        #expect(status.missingModels == [bundle])
    }
}
