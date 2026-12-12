import AppIntents
import Foundation
import KeyleafCore
#if canImport(ActivityKit)
import ActivityKit
#endif
#if canImport(WidgetKit)
import WidgetKit
#endif

// Compiled into BOTH KeyleafIOS and KeyleafWidgetsExtension targets so iOS 18 ControlWidget
// and Live Activity coordination share the exact same AudioRecordingIntent definition.

public enum KeyleafControlWidgetKinds: Sendable {
    public static let recordingControl = "com.keyleaf.app.controls.recording"
}

@available(iOS 18.0, iOSApplicationExtension 18.0, *)
public struct KeyleafAudioRecordingIntent: AudioRecordingIntent {
    public static let title: LocalizedStringResource = "Start Lecture"
    public static let description = IntentDescription("Start or stop recording a Keyleaf lecture.")
    public static let openAppWhenRun: Bool = false

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        #if canImport(ActivityKit)
        let runningActivities = Activity<KeyleafRecordingAttributes>.activities
        if !runningActivities.isEmpty {
            let activeLectureId = runningActivities.first?.attributes.lectureId ?? "pending_lecture"
            for activity in runningActivities {
                let endedSnapshot = activity.content.state.snapshot.transitioning(to: .idle, pendingChunks: 0)
                let endedContent = ActivityContent(
                    state: KeyleafRecordingAttributes.ContentState(snapshot: endedSnapshot),
                    staleDate: nil
                )
                await activity.end(endedContent, dismissalPolicy: .immediate)
            }
            Self.persistControlRequest(
                ControlWidgetRecordingRequest(
                    action: .stop,
                    lectureId: activeLectureId,
                    requestedAtMs: nowMs
                )
            )
        } else {
            let pendingLectureId = "quick_\(nowMs)"
            let initialSnapshot = LiveActivitySnapshot(
                lectureId: pendingLectureId,
                title: NativeCopyCatalog.quickLectureTitle,
                captureState: .recording,
                elapsedSeconds: 0,
                isSilenced: false,
                pendingChunks: 0
            )
            // Apple mandates synchronous Activity.request(...) inside AudioRecordingIntent.perform().
            if ActivityAuthorizationInfo().areActivitiesEnabled {
                let attributes = KeyleafRecordingAttributes(lectureId: pendingLectureId)
                let content = ActivityContent(
                    state: KeyleafRecordingAttributes.ContentState(snapshot: initialSnapshot),
                    staleDate: nil
                )
                _ = try? Activity<KeyleafRecordingAttributes>.request(
                    attributes: attributes,
                    content: content,
                    pushType: nil
                )
            }
            Self.persistControlRequest(
                ControlWidgetRecordingRequest(
                    action: .start,
                    lectureId: pendingLectureId,
                    requestedAtMs: nowMs
                )
            )
        }
        #else
        Self.persistControlRequest(
            ControlWidgetRecordingRequest(
                action: .start,
                lectureId: "quick_\(nowMs)",
                requestedAtMs: nowMs
            )
        )
        #endif

        #if canImport(WidgetKit)
        ControlCenter.shared.reloadControls(ofKind: KeyleafControlWidgetKinds.recordingControl)
        #endif

        return .result()
    }

    private static func persistControlRequest(_ request: ControlWidgetRecordingRequest) {
        guard let defaults = UserDefaults(suiteName: KeyleafSharedConstants.appGroupIdentifier),
              let encoded = try? JSONEncoder().encode(request) else {
            return
        }
        defaults.set(encoded, forKey: KeyleafSharedConstants.controlRequestDefaultsKey)
    }
}
