import CoreSpotlight
import Foundation
import KeyleafCore
import UniformTypeIdentifiers

/// CoreSpotlight indexer for Keyleaf lectures using strictly non-secret `SpotlightLecturePayload`.
public struct SpotlightIndexer: Sendable {
    public init() {}

    public func indexLecture(
        _ lecture: Lecture,
        courseTitle: String,
        blocks: [NoteBlock]
    ) async throws {
        let payload = try SpotlightPayloadBuilder.build(
            lecture: lecture,
            courseTitle: courseTitle,
            blocks: blocks
        )
        try await indexPayload(payload)
    }

    public func indexPayload(_ payload: SpotlightLecturePayload) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            let attributes = CSSearchableItemAttributeSet(contentType: .text)
            attributes.title = payload.title
            attributes.displayName = payload.title
            attributes.contentDescription = payload.contentDescription
            attributes.keywords = payload.keywords
            attributes.relatedUniqueIdentifier = payload.uniqueIdentifier

            let item = CSSearchableItem(
                uniqueIdentifier: payload.uniqueIdentifier,
                domainIdentifier: payload.domainIdentifier,
                attributeSet: attributes
            )
            CSSearchableIndex.default().indexSearchableItems([item]) { error in
                if let error {
                    continuation.resume(throwing: error)
                } else {
                    continuation.resume()
                }
            }
        }
    }

    public func removeLecture(lectureId: String) async throws {
        let identifier = SpotlightPayloadBuilder.uniqueIdentifier(for: lectureId)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            CSSearchableIndex.default().deleteSearchableItems(withIdentifiers: [identifier]) { error in
                if let error {
                    continuation.resume(throwing: error)
                } else {
                    continuation.resume()
                }
            }
        }
    }

    public func removeAllLectures() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            CSSearchableIndex.default().deleteSearchableItems(
                withDomainIdentifiers: [SpotlightPayloadBuilder.domainIdentifier]
            ) { error in
                if let error {
                    continuation.resume(throwing: error)
                } else {
                    continuation.resume()
                }
            }
        }
    }

    public static func lectureId(from userActivity: NSUserActivity) -> String? {
        guard userActivity.activityType == CSSearchableItemActionType,
              let identifier = userActivity.userInfo?[CSSearchableItemActivityIdentifier] as? String else {
            return nil
        }
        return SpotlightPayloadBuilder.extractLectureId(from: identifier)
    }
}
