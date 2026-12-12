import Foundation
import KeyleafCore
#if canImport(ActivityKit)
import ActivityKit
#endif

// Shared between KeyleafIOS and KeyleafWidgetsExtension targets (100% extension-safe).
// Carries strictly non-secret LiveActivitySnapshot state for Lock Screen & Dynamic Island.

#if canImport(ActivityKit)
public struct KeyleafRecordingAttributes: ActivityAttributes, Sendable {
    public struct ContentState: Codable, Hashable, Sendable {
        public let snapshot: LiveActivitySnapshot

        public init(snapshot: LiveActivitySnapshot) {
            self.snapshot = snapshot
        }
    }

    public let lectureId: String
    public let startedAt: Date

    public init(lectureId: String, startedAt: Date = Date()) {
        self.lectureId = lectureId
        self.startedAt = startedAt
    }
}
#endif

#if !APP_EXTENSION
@MainActor
public final class LiveActivityCoordinator {
    #if canImport(ActivityKit)
    private var activeActivityId: String?
    private var activeLectureId: String?
    #endif

    public init() {}

    public func start(snapshot: LiveActivitySnapshot) {
        #if canImport(ActivityKit)
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }

        let state = KeyleafRecordingAttributes.ContentState(snapshot: snapshot)
        if let existingId = activeActivityId,
           activeLectureId == snapshot.lectureId,
           Activity<KeyleafRecordingAttributes>.activities.contains(where: { $0.id == existingId }) {
            let lectureId = snapshot.lectureId
            Task {
                _ = await Self.updateActivity(
                    activityId: existingId,
                    lectureId: lectureId,
                    state: state
                )
            }
            return
        }

        let previousActivityId = activeActivityId
        let attributes = KeyleafRecordingAttributes(lectureId: snapshot.lectureId)
        let content = ActivityContent(state: state, staleDate: nil)
        if let created = try? Activity<KeyleafRecordingAttributes>.request(
            attributes: attributes,
            content: content,
            pushType: nil
        ) {
            let newActivityId = created.id
            activeActivityId = newActivityId
            activeLectureId = snapshot.lectureId
            if let previousActivityId, previousActivityId != newActivityId {
                Task {
                    await Self.endActivities(
                        activityId: previousActivityId,
                        fallbackToAll: false,
                        finalSnapshot: nil
                    )
                }
            }
        }
        #endif
    }

    public func update(snapshot: LiveActivitySnapshot) async {
        #if canImport(ActivityKit)
        let state = KeyleafRecordingAttributes.ContentState(snapshot: snapshot)
        if let matchedId = await Self.updateActivity(
            activityId: activeActivityId,
            lectureId: snapshot.lectureId,
            state: state
        ) {
            activeActivityId = matchedId
            activeLectureId = snapshot.lectureId
        } else if snapshot.isActiveSession {
            start(snapshot: snapshot)
        }
        #endif
    }

    public func end(snapshot: LiveActivitySnapshot? = nil) async {
        #if canImport(ActivityKit)
        let targetId = activeActivityId
        activeActivityId = nil
        activeLectureId = nil
        await Self.endActivities(
            activityId: targetId,
            fallbackToAll: true,
            finalSnapshot: snapshot
        )
        #endif
    }

    #if canImport(ActivityKit)
    nonisolated private static func updateActivity(
        activityId: String?,
        lectureId: String,
        state: KeyleafRecordingAttributes.ContentState
    ) async -> String? {
        let activities = Activity<KeyleafRecordingAttributes>.activities
        let target: Activity<KeyleafRecordingAttributes>?
        if let activityId, let exact = activities.first(where: { $0.id == activityId }) {
            target = exact
        } else {
            target = activities.first(where: { $0.attributes.lectureId == lectureId })
        }
        guard let target else { return nil }
        let matchedId = target.id
        let content = ActivityContent(state: state, staleDate: nil)
        await target.update(content)
        return matchedId
    }

    nonisolated private static func endActivities(
        activityId: String?,
        fallbackToAll: Bool,
        finalSnapshot: LiveActivitySnapshot?
    ) async {
        let allActivities = Activity<KeyleafRecordingAttributes>.activities
        let targets: [Activity<KeyleafRecordingAttributes>]
        if let activityId {
            let matching = allActivities.filter { $0.id == activityId }
            targets = (matching.isEmpty && fallbackToAll) ? allActivities : matching
        } else {
            targets = fallbackToAll ? allActivities : []
        }

        for activity in targets {
            let resolvedSnapshot = finalSnapshot
                ?? activity.content.state.snapshot.transitioning(to: .idle, pendingChunks: 0)
            let finalContent = ActivityContent(
                state: KeyleafRecordingAttributes.ContentState(snapshot: resolvedSnapshot),
                staleDate: nil
            )
            await activity.end(finalContent, dismissalPolicy: .immediate)
        }
    }
    #endif
}
#endif
