import KeyleafCore
import UIKit

/// Native iOS haptic feedback coordinator honoring `UIAccessibility.isReduceMotionEnabled`.
@MainActor
public final class HapticsCoordinator {
    private let lightImpact = UIImpactFeedbackGenerator(style: .light)
    private let mediumImpact = UIImpactFeedbackGenerator(style: .medium)
    private let notificationGenerator = UINotificationFeedbackGenerator()

    public init() {}

    public func captureStarted() {
        if UIAccessibility.isReduceMotionEnabled {
            lightImpact.impactOccurred(intensity: 0.6)
        } else {
            mediumImpact.impactOccurred()
        }
    }

    public func capturePaused() {
        lightImpact.impactOccurred(intensity: UIAccessibility.isReduceMotionEnabled ? 0.5 : 0.8)
    }

    public func captureStopped() {
        notificationGenerator.notificationOccurred(.success)
    }

    public func noteSaved() {
        lightImpact.impactOccurred(intensity: 0.5)
    }

    public func exportSucceeded() {
        notificationGenerator.notificationOccurred(.success)
    }

    public func actionFailed() {
        notificationGenerator.notificationOccurred(.error)
    }
}
