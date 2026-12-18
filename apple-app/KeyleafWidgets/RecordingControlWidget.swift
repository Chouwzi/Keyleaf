import AppIntents
import KeyleafCore
import SwiftUI
import WidgetKit
#if canImport(ActivityKit)
import ActivityKit
#endif

@available(iOS 18.0, iOSApplicationExtension 18.0, *)
struct RecordingControlWidget: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: KeyleafControlWidgetKinds.recordingControl) {
            ControlWidgetButton(action: KeyleafAudioRecordingIntent()) {
                Label(NativeCopyCatalog.startLectureAction, systemImage: "mic.fill")
            }
        }
        .displayName("Start Lecture")
        .description("Start or stop recording a Keyleaf lecture.")
    }
}

#if canImport(ActivityKit)
struct KeyleafRecordingLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: KeyleafRecordingAttributes.self) { context in
            let snapshot = context.state.snapshot
            HStack(spacing: 12) {
                Image(systemName: snapshot.captureState == .recording ? "mic.fill" : "pause.fill")
                    .font(.title3)
                    .foregroundStyle(snapshot.isSilenced ? Color.orange : Color.accentColor)
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 2) {
                    Text(snapshot.title)
                        .font(.headline)
                        .lineLimit(1)
                    HStack(spacing: 8) {
                        Text(snapshot.statusLabel)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        if let notice = snapshot.pendingNotice {
                            Text(notice)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                Spacer(minLength: 8)

                Text(snapshot.formattedElapsed)
                    .font(.headline.monospacedDigit())
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .widgetURL(deepLinkURL(for: context.attributes.lectureId))
        } dynamicIsland: { context in
            let snapshot = context.state.snapshot
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label(
                        snapshot.statusLabel,
                        systemImage: snapshot.captureState == .recording ? "mic.fill" : "pause.fill"
                    )
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(snapshot.isSilenced ? Color.orange : Color.accentColor)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(snapshot.formattedElapsed)
                        .font(.caption.monospacedDigit().weight(.semibold))
                }
                DynamicIslandExpandedRegion(.bottom) {
                    HStack {
                        Text(snapshot.title)
                            .font(.subheadline.weight(.medium))
                            .lineLimit(1)
                        Spacer()
                        if let notice = snapshot.pendingNotice {
                            Text(notice)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            } compactLeading: {
                Image(systemName: snapshot.captureState == .recording ? "mic.fill" : "pause.fill")
                    .foregroundStyle(snapshot.isSilenced ? Color.orange : Color.accentColor)
            } compactTrailing: {
                Text(snapshot.formattedElapsed)
                    .font(.caption2.monospacedDigit())
            } minimal: {
                Image(systemName: "mic.fill")
                    .foregroundStyle(snapshot.isSilenced ? Color.orange : Color.accentColor)
            }
            .widgetURL(deepLinkURL(for: context.attributes.lectureId))
        }
    }

    private func deepLinkURL(for lectureId: String) -> URL? {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-_")
        let encoded = lectureId.addingPercentEncoding(withAllowedCharacters: allowed) ?? lectureId
        return URL(string: "\(KeyleafSharedConstants.deepLinkScheme)://lecture/\(encoded)")
    }
}
#endif
