import Foundation
import KeyleafCore
import UIKit
import UniformTypeIdentifiers

/// App Store Guideline 4.2 Share Extension ingesting shared audio (`.ogg`/`.m4a`/`.wav`)
/// and note files (`.md`/`.txt`) safely into the App Group `group.com.keyleaf.shared`
/// `ShareInbox` after strict `ShareInboxValidator` path, extension, and <= 256 MiB checks.
@MainActor
public final class ShareViewController: UIViewController {
    private static let maxManifestItems = 64
    private static let supportedTypes: [UTType] = [.audio, .plainText, .fileURL]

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

        provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { [weak self] sourceURL, error in
            let outcome: Result<ShareInboxItem, ShareInboxValidationError>
            if error != nil {
                outcome = .failure(.emptyFile)
            } else if let sourceURL {
                outcome = Self.copyValidatedFile(
                    from: sourceURL,
                    suggestedName: suggestedName,
                    preferredExtension: preferredExt,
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

        let candidateName: String
        let rawLastComponent = sourceURL.lastPathComponent
        if !rawLastComponent.isEmpty, rawLastComponent.contains(".") {
            candidateName = rawLastComponent
        } else if let suggested = suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !suggested.isEmpty {
            if suggested.contains(".") {
                candidateName = suggested
            } else if let ext = preferredExtension, !ext.isEmpty {
                candidateName = "\(suggested).\(ext)"
            } else {
                candidateName = "\(suggested).txt"
            }
        } else if let ext = preferredExtension, !ext.isEmpty {
            candidateName = "shared_file.\(ext)"
        } else {
            return .failure(.unsupportedExtension(""))
        }

        let target: ValidatedShareInboxTarget
        do {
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
            try appendManifest(item: target.item, inboxDir: canonicalInbox)
            return .success(target.item)
        } catch {
            return .failure(.containerEscape)
        }
    }

    nonisolated private static func appendManifest(item: ShareInboxItem, inboxDir: URL) throws {
        let manifestURL = inboxDir.appendingPathComponent(KeyleafSharedConstants.shareManifestFilename)
        var existing: [ShareInboxItem] = []
        if let raw = try? Data(contentsOf: manifestURL),
           let decoded = try? JSONDecoder().decode([ShareInboxItem].self, from: raw) {
            existing = decoded
        }
        existing.append(item)
        if existing.count > maxManifestItems {
            existing.removeFirst(existing.count - maxManifestItems)
        }
        let encoded = try JSONEncoder().encode(existing)
        try encoded.write(to: manifestURL, options: [.atomic])
    }
}
