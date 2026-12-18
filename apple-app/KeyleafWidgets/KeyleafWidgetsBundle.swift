import SwiftUI
import WidgetKit

@main
struct KeyleafWidgetsBundle: WidgetBundle {
    @WidgetBundleBuilder
    var body: some Widget {
        #if canImport(ActivityKit)
        KeyleafRecordingLiveActivityWidget()
        #endif
        if #available(iOS 18.0, iOSApplicationExtension 18.0, *) {
            RecordingControlWidget()
        }
    }
}
