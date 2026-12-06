import Foundation

// Pure, testable native capability models for Keyleaf iOS App Store Guideline 4.2/4.8
// integrations: Live Activities / Dynamic Island, ControlWidget AppIntent handoff,
// Share Extension App Group inbox validation, CoreSpotlight non-secret indexing,
// and centralized UX-lexicon-clean copy.

public enum KeyleafSharedConstants: Sendable {
    public static let appGroupIdentifier = "group.com.keyleaf.shared"
    public static let bundleIdentifier = "com.keyleaf.app"
    public static let widgetsBundleIdentifier = "com.keyleaf.app.widgets"
    public static let shareExtensionBundleIdentifier = "com.keyleaf.app.share"
    public static let hostLinkHandlerName = "keyleafHostLink"
    public static let webkitReceiveFunctionName = "__keyleafWebKitHostLinkReceive"
    public static let shareInboxDirectoryName = "ShareInbox"
    public static let shareManifestFilename = "pending-imports.json"
    public static let controlRequestDefaultsKey = "keyleaf.control.recordingRequest"
    public static let deepLinkScheme = "keyleaf"
}

/// Exhaustive catalog of user-facing strings across KeyleafIOS, KeyleafWidgets, and
/// KeyleafShareExtension — verified against `contracts/lexicon/ux-rules.json` (zero emojis,
/// zero banned internal jargon).
public enum NativeCopyCatalog: Sendable {
    public static let appTitle = "Keyleaf"
    public static let untitledLecture = "Untitled Lecture"
    public static let quickLectureTitle = "Quick Lecture"
    public static let startLectureAction = "Start Lecture"
    public static let stopLectureAction = "End Lecture"
    public static let pauseAction = "Pause"
    public static let resumeAction = "Resume"

    public static let statusRecording = "Recording"
    public static let statusPaused = "Paused"
    public static let statusFinishing = "Finishing"
    public static let statusReady = "Ready"
    public static let statusMicMuted = "Microphone muted"
    public static let savingNotesNotice = "Saving notes"

    public static let controlDisplayName = "Start Lecture"
    public static let controlDescription = "Start or stop recording a Keyleaf lecture."
    public static let liveActivityDescription = "Shows live lecture recording status and elapsed time."

    public static let shareTitle = "Save to Keyleaf"
    public static let shareImporting = "Adding file to Keyleaf..."
    public static let shareSaved = "Saved to Keyleaf. Open the app to review."
    public static let shareUnsupportedFile = "Unsupported file type. Choose an audio or note file."
    public static let shareFileTooLarge = "This file is too large to import."
    public static let shareFailed = "Could not save this file to Keyleaf."
    public static let shareDoneButton = "Done"

    public static let signInTitle = "Sign in with Apple"
    public static let signInCancelled = "Sign in was cancelled."
    public static let signInFailed = "Could not complete sign in. Please try again."

    public static let bridgePermissionDenied = "This page is not allowed to access app controls."
    public static let loadingNotebook = "Opening Keyleaf..."
    public static let startupFailed = "Could not start Keyleaf on this device."
    public static let microphoneUsageDescription =
        "Keyleaf uses the microphone to record your lectures and create live notes."

    public static let all: [String] = [
        appTitle,
        untitledLecture,
        quickLectureTitle,
        startLectureAction,
        stopLectureAction,
        pauseAction,
        resumeAction,
        statusRecording,
        statusPaused,
        statusFinishing,
        statusReady,
        statusMicMuted,
        savingNotesNotice,
        controlDisplayName,
        controlDescription,
        liveActivityDescription,
        shareTitle,
        shareImporting,
        shareSaved,
        shareUnsupportedFile,
        shareFileTooLarge,
        shareFailed,
        shareDoneButton,
        signInTitle,
        signInCancelled,
        signInFailed,
        bridgePermissionDenied,
        loadingNotebook,
        startupFailed,
        microphoneUsageDescription,
    ]
}

// ============================================================================
// Live Activity & Dynamic Island Snapshot (Zero Raw Secrets, Zero Banned Jargon)
// ============================================================================

public struct LiveActivitySnapshot: Sendable, Equatable, Hashable, Codable {
    public static let maxTitleChars: Int = 80

    public let lectureId: String
    public let title: String
    public let captureState: CaptureState
    public let elapsedSeconds: Int
    public let isSilenced: Bool
    public let pendingChunks: UInt32

    public init(
        lectureId: String,
        title: String,
        captureState: CaptureState,
        elapsedSeconds: Int,
        isSilenced: Bool,
        pendingChunks: UInt32
    ) {
        self.lectureId = Self.sanitizeIdentifier(lectureId)
        self.title = Self.sanitizeDisplayTitle(title)
        self.captureState = captureState
        self.elapsedSeconds = max(0, elapsedSeconds)
        self.isSilenced = isSilenced
        self.pendingChunks = pendingChunks
    }

    public var formattedElapsed: String {
        let total = max(0, elapsedSeconds)
        let hours = total / 3_600
        let minutes = (total % 3_600) / 60
        let seconds = total % 60
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, seconds)
        }
        return String(format: "%02d:%02d", minutes, seconds)
    }

    public var statusLabel: String {
        switch captureState {
        case .recording:
            return isSilenced ? NativeCopyCatalog.statusMicMuted : NativeCopyCatalog.statusRecording
        case .paused:
            return NativeCopyCatalog.statusPaused
        case .finalizing:
            return NativeCopyCatalog.statusFinishing
        case .idle:
            return NativeCopyCatalog.statusReady
        }
    }

    public var pendingNotice: String? {
        pendingChunks > 0 ? NativeCopyCatalog.savingNotesNotice : nil
    }

    public var isActiveSession: Bool {
        captureState != .idle
    }

    public func transitioning(
        to nextState: CaptureState,
        elapsedSeconds: Int? = nil,
        isSilenced: Bool? = nil,
        pendingChunks: UInt32? = nil
    ) -> LiveActivitySnapshot {
        LiveActivitySnapshot(
            lectureId: lectureId,
            title: title,
            captureState: nextState,
            elapsedSeconds: elapsedSeconds ?? self.elapsedSeconds,
            isSilenced: isSilenced ?? self.isSilenced,
            pendingChunks: pendingChunks ?? self.pendingChunks
        )
    }

    private static func sanitizeIdentifier(_ raw: String) -> String {
        let cleaned = stripControlCharacters(raw).trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? "pending_lecture" : String(cleaned.prefix(128))
    }

    private static func sanitizeDisplayTitle(_ raw: String) -> String {
        let cleaned = stripControlCharacters(raw)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let redacted = redactPotentialSecrets(cleaned)
        guard !redacted.isEmpty else {
            return NativeCopyCatalog.untitledLecture
        }
        return String(redacted.prefix(maxTitleChars))
    }
}

// ============================================================================
// ControlWidget <-> App Group Recording Request Handoff
// ============================================================================

public enum ControlRecordingAction: String, Sendable, Equatable, Codable {
    case start
    case stop
}

public struct ControlWidgetRecordingRequest: Sendable, Equatable, Codable {
    public let action: ControlRecordingAction
    public let lectureId: String
    public let requestedAtMs: Int64

    public init(action: ControlRecordingAction, lectureId: String, requestedAtMs: Int64) {
        self.action = action
        self.lectureId = lectureId
        self.requestedAtMs = requestedAtMs
    }
}

// ============================================================================
// Share Extension App Group Inbox Validator
// ============================================================================

public enum ShareImportKind: String, Sendable, Equatable, Codable {
    case audio
    case noteDocument = "note_document"
}

public enum ShareInboxValidationError: Error, Sendable, Equatable, CustomStringConvertible {
    case emptyFilename
    case unsafeFilename(String)
    case unsupportedExtension(String)
    case emptyFile
    case fileTooLarge(bytes: UInt64, maxBytes: UInt64)
    case containerEscape

    public var description: String {
        switch self {
        case .emptyFilename:
            return "Shared filename must not be empty"
        case .unsafeFilename(let name):
            return "Shared filename contains disallowed path characters: \(name)"
        case .unsupportedExtension(let ext):
            return "Unsupported shared file extension: \(ext)"
        case .emptyFile:
            return "Shared file must not be empty"
        case .fileTooLarge(let bytes, let maxBytes):
            return "Shared file size (\(bytes) bytes) exceeds limit (\(maxBytes) bytes)"
        case .containerEscape:
            return "Resolved inbox destination escaped the App Group ShareInbox container"
        }
    }

    public var userMessage: String {
        switch self {
        case .unsupportedExtension:
            return NativeCopyCatalog.shareUnsupportedFile
        case .fileTooLarge:
            return NativeCopyCatalog.shareFileTooLarge
        case .emptyFilename, .unsafeFilename, .emptyFile, .containerEscape:
            return NativeCopyCatalog.shareFailed
        }
    }
}

public struct ShareInboxItem: Sendable, Equatable, Codable {
    public let id: String
    public let sanitizedFilename: String
    public let fileExtension: String
    public let kind: ShareImportKind
    public let byteSize: UInt64
    public let relativeInboxPath: String
    public let createdAtMs: Int64

    public init(
        id: String,
        sanitizedFilename: String,
        fileExtension: String,
        kind: ShareImportKind,
        byteSize: UInt64,
        relativeInboxPath: String,
        createdAtMs: Int64
    ) {
        self.id = id
        self.sanitizedFilename = sanitizedFilename
        self.fileExtension = fileExtension
        self.kind = kind
        self.byteSize = byteSize
        self.relativeInboxPath = relativeInboxPath
        self.createdAtMs = createdAtMs
    }
}

public struct ValidatedShareInboxTarget: Sendable, Equatable {
    public let item: ShareInboxItem
    public let destinationURL: URL

    public init(item: ShareInboxItem, destinationURL: URL) {
        self.item = item
        self.destinationURL = destinationURL
    }
}

public enum ShareInboxValidator: Sendable {
    public static let audioExtensions: Set<String> = ["ogg", "m4a", "wav"]
    public static let noteExtensions: Set<String> = ["md", "txt"]
    public static let allowedExtensions: Set<String> = audioExtensions.union(noteExtensions)
    public static let maxFileBytes: UInt64 = 256 * 1024 * 1024 // 256 MiB
    public static let maxManifestBytes: Int = 1_048_576 // 1 MiB
    public static let maxFilenameUTF8Bytes: Int = 180

    /// Resolves a candidate filename from Share Extension inputs fail-closed.
    /// Extensionless files NEVER receive a `.txt` fallback unless `isPlainTextType == true`.
    public static func resolveCandidateFilename(
        sourceLastPathComponent: String,
        suggestedName: String?,
        preferredExtension: String?,
        isPlainTextType: Bool
    ) throws -> String {
        let rawComponent = sourceLastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
        if !rawComponent.isEmpty, rawComponent.contains(".") {
            return rawComponent
        }

        let cleanPreferredExt = preferredExtension?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()

        if let suggested = suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines),
           !suggested.isEmpty {
            if suggested.contains(".") {
                return suggested
            }
            if let ext = cleanPreferredExt, !ext.isEmpty {
                return "\(suggested).\(ext)"
            }
            if isPlainTextType {
                return "\(suggested).txt"
            }
            throw ShareInboxValidationError.unsupportedExtension("")
        }

        if let ext = cleanPreferredExt, !ext.isEmpty {
            return "shared_file.\(ext)"
        }
        if isPlainTextType {
            return "shared_file.txt"
        }
        throw ShareInboxValidationError.unsupportedExtension("")
    }

    /// Reads `ShareInbox/pending-imports.json` fail-closed, verifying canonical containment,
    /// non-symlink status for both `ShareInbox` and manifest file, and `<= 1 MiB` byte cap.
    public static func readValidatedManifest(containerURL: URL) throws -> [ShareInboxItem] {
        let fm = FileManager.default
        let canonicalContainer = containerURL.standardizedFileURL.resolvingSymlinksInPath()
        let containerPrefix = canonicalContainer.path.hasSuffix("/")
            ? canonicalContainer.path
            : canonicalContainer.path + "/"
        let rawInboxDir = canonicalContainer
            .appendingPathComponent(KeyleafSharedConstants.shareInboxDirectoryName, isDirectory: true)
            .standardizedFileURL
        guard fm.fileExists(atPath: rawInboxDir.path) else {
            return []
        }
        let inboxVals = try? rawInboxDir.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey])
        guard inboxVals?.isSymbolicLink != true, inboxVals?.isDirectory == true else {
            throw ShareInboxValidationError.containerEscape
        }
        let canonicalInbox = rawInboxDir.resolvingSymlinksInPath().standardizedFileURL
        guard canonicalInbox.path.hasPrefix(containerPrefix),
              canonicalInbox.deletingLastPathComponent().standardizedFileURL.path == canonicalContainer.path else {
            throw ShareInboxValidationError.containerEscape
        }
        let inboxPrefix = canonicalInbox.path.hasSuffix("/") ? canonicalInbox.path : canonicalInbox.path + "/"

        let manifestURL = canonicalInbox
            .appendingPathComponent(KeyleafSharedConstants.shareManifestFilename, isDirectory: false)
            .standardizedFileURL
        guard fm.fileExists(atPath: manifestURL.path) else {
            return []
        }
        let manifestVals = try? manifestURL.resourceValues(
            forKeys: [.isSymbolicLinkKey, .isRegularFileKey, .fileSizeKey]
        )
        guard manifestVals?.isSymbolicLink != true,
              manifestVals?.isRegularFile == true else {
            throw ShareInboxValidationError.containerEscape
        }
        let canonicalManifest = manifestURL.resolvingSymlinksInPath().standardizedFileURL
        guard canonicalManifest.path.hasPrefix(inboxPrefix),
              canonicalManifest.deletingLastPathComponent().standardizedFileURL.path == canonicalInbox.path else {
            throw ShareInboxValidationError.containerEscape
        }
        if let fileSize = manifestVals?.fileSize, fileSize > maxManifestBytes {
            throw ShareInboxValidationError.fileTooLarge(
                bytes: UInt64(max(0, fileSize)),
                maxBytes: UInt64(maxManifestBytes)
            )
        }

        let data = try Data(contentsOf: canonicalManifest)
        guard data.count <= maxManifestBytes else {
            throw ShareInboxValidationError.fileTooLarge(
                bytes: UInt64(data.count),
                maxBytes: UInt64(maxManifestBytes)
            )
        }
        return try JSONDecoder().decode([ShareInboxItem].self, from: data)
    }

    /// Resolves a stored `ShareInboxItem`'s relative path strictly inside `canonicalInbox`,
    /// rejecting traversal, mismatched prefixes, or symlinks pointing outside `ShareInbox`.
    public static func resolveContainedInboxFile(
        relativeInboxPath: String,
        canonicalInbox: URL
    ) throws -> URL {
        let expectedPrefix = "\(KeyleafSharedConstants.shareInboxDirectoryName)/"
        guard relativeInboxPath.hasPrefix(expectedPrefix) else {
            throw ShareInboxValidationError.containerEscape
        }
        let filename = String(relativeInboxPath.dropFirst(expectedPrefix.count))
        guard !filename.isEmpty,
              !filename.contains("/"),
              !filename.contains("\\"),
              !filename.contains(".."),
              !filename.contains("\0") else {
            throw ShareInboxValidationError.containerEscape
        }
        let resolvedInbox = canonicalInbox.standardizedFileURL.resolvingSymlinksInPath()
        let inboxPrefix = resolvedInbox.path.hasSuffix("/") ? resolvedInbox.path : resolvedInbox.path + "/"
        let candidate = resolvedInbox.appendingPathComponent(filename, isDirectory: false).standardizedFileURL
        let vals = try? candidate.resourceValues(forKeys: [.isSymbolicLinkKey])
        if vals?.isSymbolicLink == true {
            throw ShareInboxValidationError.containerEscape
        }
        let resolvedCandidate = candidate.resolvingSymlinksInPath().standardizedFileURL
        guard resolvedCandidate.path.hasPrefix(inboxPrefix),
              resolvedCandidate.deletingLastPathComponent().standardizedFileURL.path == resolvedInbox.path else {
            throw ShareInboxValidationError.containerEscape
        }
        return resolvedCandidate
    }

    /// Resolves `<appGroupContainer>/ShareInbox` for `group.com.keyleaf.shared`.
    public static func appGroupInboxDirectoryURL(
        appGroupIdentifier: String = KeyleafSharedConstants.appGroupIdentifier
    ) -> URL? {
        FileManager.default
            .containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier)?
            .appendingPathComponent(KeyleafSharedConstants.shareInboxDirectoryName, isDirectory: true)
    }

    /// Validates and sanitizes an incoming filename from Share Extension, rejecting path
    /// separators (`/` / `\`), traversal (`..`), hidden dotfiles, NUL bytes, control chars,
    /// and disallowed file extensions.
    public static func sanitizeFilename(_ rawFilename: String) throws -> (sanitized: String, ext: String, kind: ShareImportKind) {
        let trimmed = rawFilename.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw ShareInboxValidationError.emptyFilename
        }
        guard trimmed.utf8.count <= maxFilenameUTF8Bytes else {
            throw ShareInboxValidationError.unsafeFilename("filename exceeds \(maxFilenameUTF8Bytes) bytes")
        }

        for byte in trimmed.utf8 {
            if byte == 0x00 || byte < 0x20 || byte == 0x7F || byte == 0x2F || byte == 0x5C {
                throw ShareInboxValidationError.unsafeFilename(trimmed)
            }
        }
        if trimmed == "." || trimmed == ".." || trimmed.hasPrefix(".") || trimmed.contains("..") {
            throw ShareInboxValidationError.unsafeFilename(trimmed)
        }

        guard let dotIdx = trimmed.lastIndex(of: "."), dotIdx != trimmed.startIndex else {
            throw ShareInboxValidationError.unsupportedExtension("")
        }
        let stem = String(trimmed[..<dotIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
        let ext = String(trimmed[trimmed.index(after: dotIdx)...]).lowercased()
        guard !stem.isEmpty, allowedExtensions.contains(ext) else {
            throw ShareInboxValidationError.unsupportedExtension(ext)
        }

        let safeStem = stem.map { ch -> Character in
            if ch.isLetter || ch.isNumber || ch == "-" || ch == "_" || ch == " " {
                return ch
            }
            return "_"
        }
        let normalizedStem = String(safeStem)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: " ", with: "_")
        let finalStem = normalizedStem.isEmpty ? "shared_file" : normalizedStem
        let sanitized = "\(finalStem).\(ext)"
        let kind: ShareImportKind = audioExtensions.contains(ext) ? .audio : .noteDocument
        return (sanitized: sanitized, ext: ext, kind: kind)
    }

    /// Validates filename, extension, byte size (`1 ... 256 MiB`), and canonical destination containment
    /// inside `<containerURL>/ShareInbox/`.
    public static func validate(
        filename: String,
        byteSize: UInt64,
        containerURL: URL,
        itemId: String = UUID().uuidString.lowercased(),
        createdAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000.0)
    ) throws -> ValidatedShareInboxTarget {
        let (sanitized, ext, kind) = try sanitizeFilename(filename)
        guard byteSize > 0 else {
            throw ShareInboxValidationError.emptyFile
        }
        guard byteSize <= maxFileBytes else {
            throw ShareInboxValidationError.fileTooLarge(bytes: byteSize, maxBytes: maxFileBytes)
        }

        let safeId = itemId.filter { ch in
            ch.isASCII && (ch.isLetter || ch.isNumber || ch == "-" || ch == "_")
        }
        let effectiveId = safeId.isEmpty ? "share_item" : String(safeId.prefix(48))
        let storedFilename = "\(effectiveId)-\(sanitized)"

        let canonicalContainer = containerURL.standardizedFileURL.resolvingSymlinksInPath()
        let containerPrefix = canonicalContainer.path.hasSuffix("/")
            ? canonicalContainer.path
            : canonicalContainer.path + "/"
        let rawInboxDir = canonicalContainer
            .appendingPathComponent(KeyleafSharedConstants.shareInboxDirectoryName, isDirectory: true)
            .standardizedFileURL
        let inboxDir = rawInboxDir.resolvingSymlinksInPath().standardizedFileURL
        guard inboxDir.path.hasPrefix(containerPrefix),
              inboxDir.deletingLastPathComponent().standardizedFileURL.path == canonicalContainer.path else {
            throw ShareInboxValidationError.containerEscape
        }
        let inboxPrefix = inboxDir.path.hasSuffix("/") ? inboxDir.path : inboxDir.path + "/"

        let rawDestination = inboxDir.appendingPathComponent(storedFilename, isDirectory: false).standardizedFileURL
        let destination = rawDestination.resolvingSymlinksInPath().standardizedFileURL
        guard destination.path.hasPrefix(inboxPrefix),
              destination.deletingLastPathComponent().standardizedFileURL.path == inboxDir.path else {
            throw ShareInboxValidationError.containerEscape
        }

        let relativeInboxPath = "\(KeyleafSharedConstants.shareInboxDirectoryName)/\(storedFilename)"
        let item = ShareInboxItem(
            id: effectiveId,
            sanitizedFilename: sanitized,
            fileExtension: ext,
            kind: kind,
            byteSize: byteSize,
            relativeInboxPath: relativeInboxPath,
            createdAtMs: createdAtMs
        )
        return ValidatedShareInboxTarget(item: item, destinationURL: destination)
    }
}

// ============================================================================
// CoreSpotlight Non-Secret Lecture Payload Builder
// ============================================================================

public enum SpotlightPayloadError: Error, Sendable, Equatable, CustomStringConvertible {
    case invalidLectureId

    public var description: String {
        switch self {
        case .invalidLectureId:
            return "Spotlight lecture identifier must be non-empty and free of control characters"
        }
    }
}

public struct SpotlightLecturePayload: Sendable, Equatable, Codable {
    public let uniqueIdentifier: String
    public let domainIdentifier: String
    public let lectureId: String
    public let title: String
    public let courseTitle: String
    public let contentDescription: String
    public let keywords: [String]

    public init(
        uniqueIdentifier: String,
        domainIdentifier: String,
        lectureId: String,
        title: String,
        courseTitle: String,
        contentDescription: String,
        keywords: [String]
    ) {
        self.uniqueIdentifier = uniqueIdentifier
        self.domainIdentifier = domainIdentifier
        self.lectureId = lectureId
        self.title = title
        self.courseTitle = courseTitle
        self.contentDescription = contentDescription
        self.keywords = keywords
    }
}

public enum SpotlightPayloadBuilder: Sendable {
    public static let domainIdentifier = "com.keyleaf.app.lectures"
    public static let identifierPrefix = "keyleaf.lecture."
    public static let maxDescriptionChars = 300
    public static let maxKeywords = 16

    public static func uniqueIdentifier(for lectureId: String) -> String {
        "\(identifierPrefix)\(lectureId)"
    }

    public static func extractLectureId(from uniqueIdentifier: String) -> String? {
        guard uniqueIdentifier.hasPrefix(identifierPrefix) else { return nil }
        let suffix = String(uniqueIdentifier.dropFirst(identifierPrefix.count))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return suffix.isEmpty ? nil : suffix
    }

    /// Builds a strictly non-secret Spotlight payload from lecture metadata and active note blocks.
    /// Excludes retracted blocks and strips/redacts any credential-like substrings.
    public static func build(
        lecture: Lecture,
        courseTitle: String,
        blocks: [NoteBlock]
    ) throws -> SpotlightLecturePayload {
        let trimmedId = lecture.id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedId.isEmpty,
              !trimmedId.utf8.contains(where: { $0 <= 0x20 || $0 == 0x7F }) else {
            throw SpotlightPayloadError.invalidLectureId
        }

        let cleanTitle = redactPotentialSecrets(stripControlCharacters(lecture.title))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveTitle = cleanTitle.isEmpty ? NativeCopyCatalog.untitledLecture : String(cleanTitle.prefix(120))

        let cleanCourse = redactPotentialSecrets(stripControlCharacters(courseTitle))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveCourse = String(cleanCourse.prefix(80))

        let excerpts: [String] = blocks
            .filter { $0.lectureId == lecture.id && $0.status != .retracted }
            .sorted { ($0.sortKey, $0.id) < ($1.sortKey, $1.id) }
            .compactMap { block -> String? in
                let stripped = stripFormattingMarkers(stripControlCharacters(block.contentMd))
                let redacted = redactPotentialSecrets(stripped)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                return redacted.isEmpty ? nil : redacted
            }

        let joined = excerpts.joined(separator: " ")
        let descriptionText = String(joined.prefix(maxDescriptionChars))

        var keywordSet = Set<String>()
        var keywords: [String] = []
        for candidate in [effectiveCourse, effectiveTitle] {
            let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty && keywordSet.insert(trimmed.lowercased()).inserted {
                keywords.append(trimmed)
            }
        }
        for word in (effectiveTitle + " " + effectiveCourse + " " + descriptionText)
            .split(whereSeparator: { !$0.isLetter && !$0.isNumber }) {
            let token = String(word)
            if token.count >= 3,
               keywords.count < maxKeywords,
               keywordSet.insert(token.lowercased()).inserted {
                keywords.append(token)
            }
        }

        return SpotlightLecturePayload(
            uniqueIdentifier: uniqueIdentifier(for: trimmedId),
            domainIdentifier: domainIdentifier,
            lectureId: trimmedId,
            title: effectiveTitle,
            courseTitle: effectiveCourse,
            contentDescription: descriptionText,
            keywords: keywords
        )
    }
}

// ============================================================================
// Internal Sanitization & Secret-Redaction Helpers
// ============================================================================

private func stripControlCharacters(_ input: String) -> String {
    var out = String.UnicodeScalarView()
    out.reserveCapacity(input.unicodeScalars.count)
    for scalar in input.unicodeScalars {
        if scalar == "\n" || scalar == "\r" || scalar == "\t" {
            out.append(" ")
        } else if scalar.value >= 0x20 && scalar.value != 0x7F {
            out.append(scalar)
        }
    }
    return String(out)
}

private func stripFormattingMarkers(_ input: String) -> String {
    var result = input
    for marker in ["```", "**", "__", "##", "# ", "> ", "`"] {
        result = result.replacingOccurrences(of: marker, with: " ")
    }
    return result.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
}

private let secretRedactionRegexes: [NSRegularExpression] = {
    let patterns = [
        #"(?i)\b(?:bearer)\s+[A-Za-z0-9._\-]{8,}"#,
        #"\bsk-[A-Za-z0-9_\-]{8,}\b"#,
        #"\bAIza[0-9A-Za-z_\-]{20,}\b"#,
        #"(?i)\b(?:api[_-]?key|cf[_-]?access[_-]?client[_-]?secret)\s*[:=]\s*\S+"#,
    ]
    return patterns.compactMap { try? NSRegularExpression(pattern: $0, options: []) }
}()

private func redactPotentialSecrets(_ input: String) -> String {
    var output = input
    for regex in secretRedactionRegexes {
        let range = NSRange(output.startIndex..<output.endIndex, in: output)
        output = regex.stringByReplacingMatches(in: output, options: [], range: range, withTemplate: "")
    }
    return output.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
}
