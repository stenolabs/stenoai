import Foundation

// Wire protocol for `steno-diarize asr-serve`, a long-running decoder that
// the Python live-transcription pipeline (src/_parakeet_fluid.py) keeps open
// for the whole recording.
//
// Request (stdin): one JSON header line, then exactly `samples` little-endian
// float32 samples of 16 kHz mono audio:
//   {"id":7,"samples":24000,"language":"de"}\n<96000 bytes>
// `language` is optional (null/absent = auto).
//
// Response (stdout), one line per request, prefixed so the reader can skip
// any noise CoreML prints to stdout:
//   ASR_RESULT:{"id":7,"text":"...","ms":123}
//   ASR_ERROR:{"id":7,"error":"..."}
// plus a single ASR_READY:{...} line once the models are loaded.

public let asrReadyPrefix = "ASR_READY:"
public let asrResultPrefix = "ASR_RESULT:"
public let asrErrorPrefix = "ASR_ERROR:"

/// Upper bound on one request's audio. The live pipeline caps an utterance
/// at 30 s; 120 s leaves headroom while still rejecting a corrupt header that
/// would otherwise make us try to allocate gigabytes.
public let asrMaxRequestSamples = 16_000 * 120

public struct AsrRequestHeader: Codable, Equatable, Sendable {
    public let id: Int
    public let samples: Int
    public let language: String?

    public init(id: Int, samples: Int, language: String? = nil) {
        self.id = id
        self.samples = samples
        self.language = language
    }
}

public struct AsrResult: Codable, Equatable, Sendable {
    public let id: Int
    public let text: String
    public let ms: Int

    public init(id: Int, text: String, ms: Int) {
        self.id = id
        self.text = text
        self.ms = ms
    }
}

public struct AsrError: Codable, Equatable, Sendable {
    public let id: Int?
    public let error: String

    public init(id: Int?, error: String) {
        self.id = id
        self.error = error
    }
}

public enum AsrProtocolError: Error, Equatable {
    case malformedHeader(String)
    case invalidSampleCount(Int)
    case truncatedPayload(expected: Int, received: Int)
}

/// Reads framed requests from a byte source. The source is injected so the
/// framing is testable without a real stdin: it returns up to `maxBytes`
/// bytes, or empty `Data` at end of stream.
public final class AsrRequestReader {
    private let read: (Int) -> Data
    private var buffer = Data()
    private var atEnd = false

    public init(read: @escaping (Int) -> Data) {
        self.read = read
    }

    /// Returns the next request, or nil on a clean end of stream (EOF before
    /// any header byte). Throws on a malformed header or a payload cut short.
    public func next() throws -> (header: AsrRequestHeader, samples: [Float])? {
        guard let line = try readLine() else { return nil }
        let header: AsrRequestHeader
        do {
            header = try JSONDecoder().decode(AsrRequestHeader.self, from: Data(line.utf8))
        } catch {
            throw AsrProtocolError.malformedHeader(line)
        }
        guard header.samples >= 0, header.samples <= asrMaxRequestSamples else {
            throw AsrProtocolError.invalidSampleCount(header.samples)
        }
        let byteCount = header.samples * MemoryLayout<Float32>.size
        let payload = readExactly(byteCount)
        guard payload.count == byteCount else {
            throw AsrProtocolError.truncatedPayload(expected: byteCount, received: payload.count)
        }
        return (header, AsrRequestReader.decodeFloat32LE(payload))
    }

    public static func decodeFloat32LE(_ data: Data) -> [Float] {
        let count = data.count / MemoryLayout<Float32>.size
        var samples = [Float](repeating: 0, count: count)
        data.withUnsafeBytes { raw in
            for index in 0..<count {
                let bits = raw.loadUnaligned(
                    fromByteOffset: index * MemoryLayout<UInt32>.size, as: UInt32.self
                )
                samples[index] = Float(bitPattern: UInt32(littleEndian: bits))
            }
        }
        return samples
    }

    private func readLine() throws -> String? {
        while true {
            if let newline = buffer.firstIndex(of: 0x0A) {
                let lineData = buffer[buffer.startIndex..<newline]
                buffer.removeSubrange(buffer.startIndex...newline)
                let line = String(decoding: lineData, as: UTF8.self)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if line.isEmpty { continue }
                return line
            }
            if atEnd {
                let rest = String(decoding: buffer, as: UTF8.self)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                buffer.removeAll()
                if rest.isEmpty { return nil }
                throw AsrProtocolError.malformedHeader(rest)
            }
            fill()
        }
    }

    private func readExactly(_ count: Int) -> Data {
        while buffer.count < count, !atEnd {
            fill()
        }
        let take = min(count, buffer.count)
        let out = Data(buffer.prefix(take))
        buffer.removeFirst(take)
        return out
    }

    private func fill() {
        let chunk = read(64 * 1024)
        if chunk.isEmpty {
            atEnd = true
        } else {
            buffer.append(chunk)
        }
    }
}

/// Pads audio shorter than the decoder's minimum with trailing silence.
/// Parakeet rejects very short input outright; the live pipeline can hand
/// over a sub-second partial, and silence padding decodes it to the same
/// text (or empty) instead of an error.
public func padToMinimum(_ samples: [Float], minimum: Int) -> [Float] {
    guard samples.count < minimum else { return samples }
    return samples + [Float](repeating: 0, count: minimum - samples.count)
}

/// Serialises a response line with its prefix.
public func encodeAsrLine<T: Encodable>(prefix: String, _ value: T) -> String {
    guard let data = try? JSONEncoder().encode(value),
          let json = String(data: data, encoding: .utf8) else {
        return asrErrorPrefix + "{\"id\":null,\"error\":\"encode failed\"}"
    }
    return prefix + json
}
