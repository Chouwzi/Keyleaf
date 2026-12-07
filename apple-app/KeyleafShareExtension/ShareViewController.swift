import Foundation
import KeyleafCore
import UIKit
import UniformTypeIdentifiers

/// App Store Guideline 4.2 Share Extension ingesting shared audio (`.ogg`/`.m4a`/`.wav`)
/// and note files (`.md`/`.txt`) safely into the App Group `group.com.keyleaf.shared`
/// `ShareInbox` after strict `ShareInboxValidator` path, extension, and <= 256 MiB checks.
@MainActor
public final class ShareViewController: UIViewController {
    nonisolated private static let maxManifestItems = 64
    nonisolated private static let supportedTypes: [UTType] = [.audio, .plainText, .fileURL]

    private let titleLabel = UILabel()
    private let statusLabel = UILabel()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let doneButton = UIButton(type: .system)
    private var didBeginImport = false

    public override func viewDidLoad() {
        super.viewDidLoad()
        configureLayout()
    }

    public override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !didBeginImport else { return }
        didBeginImport = true
        beginImport()
    }

    private func configureLayout() {
        view.backgroundColor = .systemBackground

        titleLabel.text = NativeCopyCatalog.shareTitle
        titleLabel.font = .preferredFont(forTextStyle: .headline)
        titleLabel.adjustsFontForContentSizeCategory = true
        titleLabel.textAlignment = .center

        statusLabel.text = NativeCopyCatalog.shareImporting
        statusLabel.font = .preferredFont(forTextStyle: .body)
        statusLabel.adjustsFontForContentSizeCategory = true
        statusLabel.textColor = .secondaryLabel
        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 0

        spinner.startAnimating()

        doneButton.setTitle(NativeCopyCatalog.shareDoneButton, for: .normal)
        doneButton.titleLabel?.font = .preferredFont(forTextStyle: .headline)
        doneButton.titleLabel?.adjustsFontForContentSizeCategory = true
        doneButton.isHidden = true
        doneButton.addAction(
            UIAction { [weak self] _ in
                self?.extensionContext?.completeRequest(returningItems: nil)
            },
            for: .touchUpInside
        )

        let stack = UIStackView(arrangedSubviews: [titleLabel, spinner, statusLabel, doneButton])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 14
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)

        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -24),
            stack.centerYAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerYAnchor),
        ])
    }

    private func beginImport() {
        guard let containerURL = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: KeyleafSharedConstants.appGroupIdentifier
        ) else {
            finishUI(message: NativeCopyCatalog.shareFailed)
            return
        }

        guard let inputItems = extensionContext?.inputItems as? [NSExtensionItem] else {
            finishUI(message: NativeCopyCatalog.shareUnsupportedFile)
            return
        }

        for item in inputItems {
            guard let attachments = item.attachments else { continue }
            for provider in attachments {
                if let matchedType = Self.matchingType(for: provider) {
                    ingest(provider: provider, type: matchedType, containerURL: containerURL)
                    return
                }
            }
        }

        finishUI(message: NativeCopyCatalog.shareUnsupportedFile)
    }

    private func ingest(provider: NSItemProvider, type: UTType, containerURL: URL) {
        let suggestedName = provider.suggestedName
        let preferredExt = type.preferredFilenameExtension
        let isPlainTextType = type.conforms(to: .plainText)

        provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { [weak self] sourceURL, error in
            let outcome: Result<ShareInboxItem, ShareInboxValidationError>
            if error != nil {
                outcome = .failure(.emptyFile)
            } else if let sourceURL {
                outcome = Self.copyValidatedFile(
                    from: sourceURL,
                    suggestedName: suggestedName,
                    preferredExtension: preferredExt,
                    isPlainTextType: isPlainTextType,
                    containerURL: containerURL
                )
            } else {
                outcome = .failure(.emptyFile)
            }

            Task { @MainActor [weak self] in
                guard let self else { return }
                switch outcome {
                case .success:
                    self.finishUI(message: NativeCopyCatalog.shareSaved)
                case .failure(let validationError):
                    self.finishUI(message: validationError.userMessage)
                }
            }
        }
    }

    private func finishUI(message: String) {
        spinner.stopAnimating()
        spinner.isHidden = true
        statusLabel.text = message
        doneButton.isHidden = false
    }

    private static func matchingType(for provider: NSItemProvider) -> UTType? {
        for candidate in supportedTypes {
            if provider.hasItemConformingToTypeIdentifier(candidate.identifier) {
                return candidate
            }
        }
        return nil
    }

    nonisolated private static func copyValidatedFile(
        from sourceURL: URL,
        suggestedName: String?,
        preferredExtension: String?,
        isPlainTextType: Bool,
        containerURL: URL
    ) -> Result<ShareInboxItem, ShareInboxValidationError> {
        let fm = FileManager.default
        let resourceValues = try? sourceURL.resourceValues(
            forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]
        )
        guard resourceValues?.isSymbolicLink != true,
              resourceValues?.isRegularFile == true,
              let fileSizeInt = resourceValues?.fileSize,
              fileSizeInt > 0 else {
            return .failure(.emptyFile)
        }

        let target: ValidatedShareInboxTarget
        do {
            let candidateName = try ShareInboxValidator.resolveCandidateFilename(
                sourceLastPathComponent: sourceURL.lastPathComponent,
                suggestedName: suggestedName,
                preferredExtension: preferredExtension,
                isPlainTextType: isPlainTextType
            )
            target = try ShareInboxValidator.validate(
                filename: candidateName,
                byteSize: UInt64(fileSizeInt),
                containerURL: containerURL
            )
        } catch let err as ShareInboxValidationError {
            return .failure(err)
        } catch {
            return .failure(.containerEscape)
        }

        let canonicalContainer = containerURL.standardizedFileURL.resolvingSymlinksInPath()
        let expectedInboxPath = canonicalContainer
            .appendingPathComponent(KeyleafSharedConstants.shareInboxDirectoryName, isDirectory: true)
            .standardizedFileURL.path
        let inboxDir = target.destinationURL.deletingLastPathComponent()
        do {
            try fm.createDirectory(at: inboxDir, withIntermediateDirectories: true)
            let canonicalInbox = inboxDir.standardizedFileURL.resolvingSymlinksInPath()
            guard canonicalInbox.path == expectedInboxPath else {
                return .failure(.containerEscape)
            }
            let canonicalDest = canonicalInbox
                .appendingPathComponent(target.destinationURL.lastPathComponent, isDirectory: false)
                .standardizedFileURL
            let prefix = canonicalInbox.path.hasSuffix("/") ? canonicalInbox.path : canonicalInbox.path + "/"
            guard canonicalDest.path.hasPrefix(prefix),
                  canonicalDest.deletingLastPathComponent().standardizedFileURL.path == canonicalInbox.path else {
                return .failure(.containerEscape)
            }
            if fm.fileExists(atPath: canonicalDest.path) {
                let destVals = try? canonicalDest.resourceValues(forKeys: [.isSymbolicLinkKey])
                if destVals?.isSymbolicLink == true {
                    return .failure(.containerEscape)
                }
                try fm.removeItem(at: canonicalDest)
            }
            try fm.copyItem(at: sourceURL, to: canonicalDest)

            // Post-copy TOCTOU validation: re-stat destination before recording manifest.
            let postVals = try? canonicalDest.resourceValues(
                forKeys: [.isSymbolicLinkKey, .isRegularFileKey, .fileSizeKey]
            )
            guard postVals?.isSymbolicLink != true,
                  postVals?.isRegularFile == true,
                  let actualSizeInt = postVals?.fileSize,
                  actualSizeInt > 0 else {
                try? fm.removeItem(at: canonicalDest)
                return .failure(.containerEscape)
            }
            let actualSize = UInt64(actualSizeInt)
            guard actualSize <= ShareInboxValidator.maxFileBytes else {
                try? fm.removeItem(at: canonicalDest)
                return .failure(.fileTooLarge(bytes: actualSize, maxBytes: ShareInboxValidator.maxFileBytes))
            }

            let finalizedItem = ShareInboxItem(
                id: target.item.id,
                sanitizedFilename: target.item.sanitizedFilename,
                fileExtension: target.item.fileExtension,
                kind: target.item.kind,
                byteSize: actualSize,
                relativeInboxPath: target.item.relativeInboxPath,
                createdAtMs: target.item.createdAtMs
            )

            do {
                try appendManifest(item: finalizedItem, inboxDir: canonicalInbox)
            } catch let manifestErr as ShareInboxValidationError {
                try? fm.removeItem(at: canonicalDest)
                return .failure(manifestErr)
            } catch {
                try? fm.removeItem(at: canonicalDest)
                return .failure(.containerEscape)
            }
            return .success(finalizedItem)
        } catch {
            try? fm.removeItem(at: target.destinationURL)
            return .failure(.containerEscape)
        }
    }

    nonisolated private static func appendManifest(item: ShareInboxItem, inboxDir: URL) throws {
        let fm = FileManager.default
        let canonicalInbox = inboxDir.standardizedFileURL.resolvingSymlinksInPath()
        let inboxPrefix = canonicalInbox.path.hasSuffix("/") ? canonicalInbox.path : canonicalInbox.path + "/"
        let manifestURL = canonicalInbox
            .appendingPathComponent(KeyleafSharedConstants.shareManifestFilename, isDirectory: false)
            .standardizedFileURL

        if fm.fileExists(atPath: manifestURL.path) {
            let vals = try? manifestURL.resourceValues(forKeys: [.isSymbolicLinkKey, .isRegularFileKey, .fileSizeKey])
            guard vals?.isSymbolicLink != true, vals?.isRegularFile == true else {
                throw ShareInboxValidationError.containerEscape
            }
            let resolvedManifest = manifestURL.resolvingSymlinksInPath().standardizedFileURL
            guard resolvedManifest.path.hasPrefix(inboxPrefix),
                  resolvedManifest.deletingLastPathComponent().standardizedFileURL.path == canonicalInbox.path else {
                throw ShareInboxValidationError.containerEscape
            }
            if let fileSize = vals?.fileSize, fileSize > ShareInboxValidator.maxManifestBytes {
                throw ShareInboxValidationError.fileTooLarge(
                    bytes: UInt64(max(0, fileSize)),
                    maxBytes: UInt64(ShareInboxValidator.maxManifestBytes)
                )
            }
        }

        var existing: [ShareInboxItem] = []
        if let raw = try? Data(contentsOf: manifestURL),
           raw.count <= ShareInboxValidator.maxManifestBytes,
           let decoded = try? JSONDecoder().decode([ShareInboxItem].self, from: raw) {
            existing = decoded
        }
        existing.append(item)
        var evictedItems: [ShareInboxItem] = []
        if existing.count > maxManifestItems {
            let overflowCount = existing.count - maxManifestItems
            evictedItems = Array(existing.prefix(overflowCount))
            existing.removeFirst(overflowCount)
        }
        let encoded = try JSONEncoder().encode(existing)
        guard encoded.count <= ShareInboxValidator.maxManifestBytes else {
            throw ShareInboxValidationError.fileTooLarge(
                bytes: UInt64(encoded.count),
                maxBytes: UInt64(ShareInboxValidator.maxManifestBytes)
            )
        }
        try encoded.write(to: manifestURL, options: [.atomic])

        // Reclaim disk space for evicted manifest entries (preventing orphaned <= 256 MiB files).
        for evicted in evictedItems {
            if let backingURL = try? ShareInboxValidator.resolveContainedInboxFile(
                relativeInboxPath: evicted.relativeInboxPath,
                canonicalInbox: canonicalInbox
            ) {
                let vals = try? backingURL.resourceValues(forKeys: [.isSymbolicLinkKey, .isRegularFileKey])
                if vals?.isSymbolicLink != true, vals?.isRegularFile == true {
                    try? fm.removeItem(at: backingURL)
                }
            }
        }
    }
}
