import CoreML
import FluidAudio
import Foundation

/// Model readiness for the live-transcription ASR models served by
/// `steno-diarize asr-serve`. Kept separate from `ModelReadiness` (speaker
/// diarization) on purpose: the two have independent caches, independent
/// prepare steps and independent settings, so neither can block the other.
///
/// Each model id owns one cache root. FluidAudio places the repo folder
/// (e.g. `parakeet-tdt-0.6b-v3-coreml`) inside it, so the on-disk layout is
/// `<cache root>/<repo folder>/<model files>`.
public enum AsrReadiness {
    /// Model ids accepted by `--model`. One entry today; the flag and the
    /// per-model cache root exist so a second CoreML ASR model can be added
    /// without changing the stdin/stdout protocol.
    public static let supportedModels: [String] = ["parakeet-v3"]
    public static let defaultModel = "parakeet-v3"

    private static let modelDirectoryEnvironmentKey = "STENOAI_ASR_MODEL_DIR"
    private static let userDataEnvironmentKey = "STENOAI_USER_DATA_DIR"

    public static func isSupported(_ model: String) -> Bool {
        supportedModels.contains(model)
    }

    /// Cache root for `model`. `STENOAI_ASR_MODEL_DIR` is a per-model
    /// override (it names the root directly); otherwise the root lives below
    /// the Steno user-data directory so tests isolated with
    /// `STENOAI_USER_DATA_DIR` never touch the real one.
    public static func cacheDirectory(
        model: String = defaultModel,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> URL {
        if let override = nonEmpty(environment[modelDirectoryEnvironmentKey]) {
            return URL(fileURLWithPath: override, isDirectory: true)
        }
        let userData: URL
        if let override = nonEmpty(environment[userDataEnvironmentKey]) {
            userData = URL(fileURLWithPath: override, isDirectory: true)
        } else {
            userData = homeDirectory
                .appendingPathComponent("Library/Application Support/stenoai", isDirectory: true)
        }
        return userData
            .appendingPathComponent("models/asr", isDirectory: true)
            .appendingPathComponent(model, isDirectory: true)
    }

    /// Directory FluidAudio reads the model files from.
    public static func repoDirectory(cacheDirectory: URL) -> URL {
        cacheDirectory.appendingPathComponent(Repo.parakeetV3.folderName, isDirectory: true)
    }

    /// Paths relative to the cache root that must exist for the model to load.
    public static let requiredModelRelativePaths: [String] = {
        let folder = Repo.parakeetV3.folderName
        let files = ModelNames.ASR.requiredModelsV3(precision: .int8).sorted()
            + [ModelNames.ASR.vocabularyFile]
        return files.map { "\(folder)/\($0)" }
    }()

    public static func status(cacheDirectory: URL) -> ModelReadinessStatus {
        let missing = requiredModelRelativePaths.filter { relativePath in
            !isPresent(cacheDirectory.appendingPathComponent(relativePath), relativePath: relativePath)
        }
        return ModelReadinessStatus(
            ready: missing.isEmpty,
            cacheDirectory: cacheDirectory.path,
            requiredModels: requiredModelRelativePaths,
            missingModels: missing
        )
    }

    public static func prepare(
        cacheDirectory: URL,
        progressHandler: ProgressHandler? = nil
    ) async throws -> ModelReadinessStatus {
        ModelHub.offlineMode = false
        try FileManager.default.createDirectory(at: cacheDirectory, withIntermediateDirectories: true)
        // AsrModels.download(to:) writes into `to.deletingLastPathComponent()
        // /<repo folder>`, so passing the repo directory lands the files at
        // exactly the location status() and load() check.
        //
        // It loads the model files one by one. The first load fetches the
        // repo's whole required set, which FluidAudio reports in bytes as
        // that load's 0...0.5; the rest only compile from the cache. So the
        // first download fills the bar, and everything after it reports as
        // the "compiling" phase, like ModelReadiness.prepare. Later loads
        // restart at 0, which the sidecar's forward-only reporter drops.
        _ = try await AsrModels.download(
            to: repoDirectory(cacheDirectory: cacheDirectory),
            version: .v3,
            encoderPrecision: .int8,
            progressHandler: ModelReadiness.banded(
                progressHandler, download: 0.0...1.0, compile: 1.0...1.0
            )
        )
        let result = status(cacheDirectory: cacheDirectory)
        guard result.ready else {
            throw CocoaError(
                .fileReadCorruptFile,
                userInfo: [
                    NSLocalizedDescriptionKey:
                        "Live transcription model setup completed with missing files: "
                        + result.missingModels.joined(separator: ", ")
                ]
            )
        }
        return result
    }

    /// Load the models for serving. Never downloads: callers must have
    /// checked `status(...).ready` and enabled offline-only mode first.
    public static func load(
        cacheDirectory: URL,
        encoderComputeUnits: MLComputeUnits?
    ) async throws -> AsrModels {
        try await AsrModels.load(
            from: repoDirectory(cacheDirectory: cacheDirectory),
            version: .v3,
            encoderPrecision: .int8,
            encoderComputeUnits: encoderComputeUnits
        )
    }

    /// A compiled CoreML bundle counts as present when its directory holds a
    /// non-empty `coremldata.bin`; plain files (the vocabulary) must be
    /// non-empty regular files. This catches the common interrupted-download
    /// case (an empty or half-created directory) without hard-coding each
    /// bundle's internal layout, which differs between FluidAudio releases.
    static func isPresent(_ url: URL, relativePath: String) -> Bool {
        let target = relativePath.hasSuffix(".mlmodelc")
            ? url.appendingPathComponent("coremldata.bin", isDirectory: false)
            : url
        let path = target.resolvingSymlinksInPath().path
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: path),
              attributes[.type] as? FileAttributeType == .typeRegular,
              let size = attributes[.size] as? NSNumber else {
            return false
        }
        return size.intValue > 0
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
