import CoreSpotlight
import SwiftUI

@main
struct KeyleafApp: App {
    @StateObject private var runtime = KeyleafAppRuntime()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView(runtime: runtime)
                .task {
                    await runtime.bootstrapIfNeeded()
                }
                .onOpenURL { url in
                    runtime.handleDeepLink(url)
                }
                .onContinueUserActivity(CSSearchableItemActionType) { userActivity in
                    runtime.handleSpotlightActivity(userActivity)
                }
                .onChange(of: scenePhase) { _, newPhase in
                    if newPhase == .active {
                        Task {
                            await runtime.drainAppGroupHandoffs()
                        }
                    }
                }
        }
    }
}
