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
    private var activeActivity: Activity<KeyleafRecordingAttributes>?
    #endif

    public init() {}

    public func start(snapshot: LiveActivitySnapshot) {
        #if canImport(ActivityKit)
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }

        if let existing = activeActivity, existing.attributes.lectureId == snapshot.lectureId {
            let content = ActivityContent(
                state: KeyleafRecordingAttributes.ContentState(snapshot: snapshot),
                staleDate: nil
            )
            Task {
                await existing.update(content)
            }
            return
        }

        let attributes = KeyleafRecordingAttributes(lectureId: snapshot.lectureId)
        let content = ActivityContent(
            state: KeyleafRecordingAttributes.ContentState(snapshot: snapshot),
            staleDate: nil
        )
        if let created = try? Activity<KeyleafRecordingAttributes>.request(
            attributes: attributes,
            content: content,
            pushType: nil
        ) {
            activeActivity = created
        }
        #endif
    }

    public func update(snapshot: LiveActivitySnapshot) async {
        #if canImport(ActivityKit)
        let content = ActivityContent(
            state: KeyleafRecordingAttributes.ContentState(snapshot: snapshot),
            staleDate: nil
        )
        if let existing = activeActivity ?? Activity<KeyleafRecordingAttributes>.activities.first(where: {
            $0.attributes.lectureId == snapshot.lectureId
        }) {
            activeActivity = existing
            await existing.update(content)
        } else if snapshot.isActiveSession {
            start(snapshot: snapshot)
        }
        #endif
    }

    public func end(snapshot: LiveActivitySnapshot? = nil) async {
        #if canImport(ActivityKit)
        let activitiesToEnd: [Activity<KeyleafRecordingAttributes>]
        if let active = activeActivity {
            activitiesToEnd = [active]
        } else {
            activitiesToEnd = Activity<KeyleafRecordingAttributes>.activities
        }
        activeActivity = nil

        for activity in activitiesToEnd {
            let finalSnapshot = snapshot ?? activity.content.state.snapshot.transitioning(to: .idle, pendingChunks: 0)
            let finalContent = ActivityContent(
                state: KeyleafRecordingAttributes.ContentState(snapshot: finalSnapshot),
                staleDate: nil
            )
            await activity.end(finalContent, dismissalPolicy: .immediate)
        }
        #endif
    }
}
#endif
