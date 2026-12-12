import Foundation
import KeyleafCore
import SafariServices
import SwiftUI
import UIKit
import WebKit

@MainActor
public protocol WebCanvasBridgeDelegate: AnyObject {
    func handleInboundIntentJSON(_ rawJSON: String) async -> (replyJSON: String, statePatchJSONs: [String])
    func openExternalURLInSafari(_ url: URL)
    func webCanvasDidAttachPushSink(_ pushSink: (@MainActor (String) -> Void)?)
    func notePrivacyDidChange(lectureId: String) async
}

/// SwiftUI thin shell hosting `WKWebView` over the single inset seam:
/// - `scrollView.contentInsetAdjustmentBehavior = .never`
/// - `scrollView.bounces = false`
/// - `WKScriptMessageHandlerWithReply` (`keyleafHostLink`) enforcing `isMainFrame == true`,
///   exact loopback origin (`http://127.0.0.1:<port>`), and per-launch token in request URL
/// - Injection-safe `callAsyncJavaScript` pushes using `WebKitScriptBuilder` structured arguments
/// - External `https://` links routed to `SFSafariViewController`
@MainActor
public struct WebCanvasView: UIViewRepresentable {
    public let initialURL: URL
    public let loopbackOrigin: LoopbackOriginSpec
    public weak var bridgeDelegate: (any WebCanvasBridgeDelegate)?

    public init(
        initialURL: URL,
        loopbackOrigin: LoopbackOriginSpec,
        bridgeDelegate: (any WebCanvasBridgeDelegate)?
    ) {
        self.initialURL = initialURL
        self.loopbackOrigin = loopbackOrigin
        self.bridgeDelegate = bridgeDelegate
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(loopbackOrigin: loopbackOrigin, bridgeDelegate: bridgeDelegate)
    }

    public func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.websiteDataStore = .default()
        let relay = WeakScriptMessageRelay(target: context.coordinator)
        configuration.userContentController.addScriptMessageHandler(
            relay,
            contentWorld: .page,
            name: KeyleafSharedConstants.hostLinkHandlerName
        )
        configuration.userContentController.addScriptMessageHandler(
            relay,
            contentWorld: .page,
            name: NotePrivacyStorage.handlerName
        )
        context.coordinator.refreshDocumentScripts(configuration.userContentController)

        let webView = WKWebView(frame: .zero, configuration: configuration)
        // Single Inset Seam (Spec Section 3.5): web-canvas CSS env(safe-area-inset-*) owns insets exclusively.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        webView.scrollView.alwaysBounceVertical = false
        webView.scrollView.alwaysBounceHorizontal = false
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsLinkPreview = false
        webView.isOpaque = false
        webView.backgroundColor = .systemBackground
        webView.scrollView.backgroundColor = .systemBackground
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator

        context.coordinator.attach(webView: webView)
        webView.load(URLRequest(url: initialURL))
        return webView
    }

    public func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.update(loopbackOrigin: loopbackOrigin, bridgeDelegate: bridgeDelegate)
    }

    public static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: KeyleafSharedConstants.hostLinkHandlerName,
            contentWorld: .page
        )
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: NotePrivacyStorage.handlerName,
            contentWorld: .page
        )
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        coordinator.detach()
    }

    @MainActor
    private final class WeakScriptMessageRelay: NSObject, WKScriptMessageHandlerWithReply {
        private weak var target: Coordinator?

        init(target: Coordinator) {
            self.target = target
            super.init()
        }

        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) async -> (Any?, String?) {
            guard let target else {
                return (nil, HostErrorCode.internalError.rawValue)
            }
            return await target.userContentController(userContentController, didReceive: message)
        }
    }

    @MainActor
    public final class Coordinator: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate, WKUIDelegate {
        private let notePrivacy = NotePrivacyStorage()
        private var loopbackOrigin: LoopbackOriginSpec
        private weak var bridgeDelegate: (any WebCanvasBridgeDelegate)?
        private weak var webView: WKWebView?

        init(loopbackOrigin: LoopbackOriginSpec, bridgeDelegate: (any WebCanvasBridgeDelegate)?) {
            self.loopbackOrigin = loopbackOrigin
            self.bridgeDelegate = bridgeDelegate
            super.init()
        }

        func attach(webView: WKWebView) {
            self.webView = webView
            bridgeDelegate?.webCanvasDidAttachPushSink { [weak self] frameJSON in
                self?.pushFrameJSON(frameJSON)
            }
        }

        func update(loopbackOrigin: LoopbackOriginSpec, bridgeDelegate: (any WebCanvasBridgeDelegate)?) {
            self.bridgeDelegate = bridgeDelegate
            guard self.loopbackOrigin != loopbackOrigin else { return }
            self.loopbackOrigin = loopbackOrigin
            if let controller = webView?.configuration.userContentController {
                refreshDocumentScripts(controller)
            }
        }

        fileprivate func refreshDocumentScripts(_ controller: WKUserContentController) {
            controller.removeAllUserScripts()
            if let script = notePrivacy.bootstrapScript(origin: loopbackOrigin) {
                controller.addUserScript(
                    WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true)
                )
            }
        }

        func detach() {
            bridgeDelegate?.webCanvasDidAttachPushSink(nil)
            webView = nil
        }

        public func pushFrameJSON(_ frameJSON: String) {
            guard let webView,
                  let invocation = try? WebKitScriptBuilder.buildReceiveInvocation(frameJson: frameJSON) else {
                return
            }
            webView.callAsyncJavaScript(
                invocation.functionBody,
                arguments: invocation.arguments,
                in: nil,
                in: .page,
                completionHandler: nil
            )
        }

        // MARK: - WKScriptMessageHandlerWithReply

        public func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) async -> (Any?, String?) {
            guard message.name == KeyleafSharedConstants.hostLinkHandlerName
                    || message.name == NotePrivacyStorage.handlerName else {
                return (nil, HostErrorCode.permissionDenied.rawValue)
            }

            // Security boundary (#119): enforce main-frame + exact loopback origin + launch token.
            let frameInfo = message.frameInfo
            let origin = frameInfo.securityOrigin
            let trusted = WebViewMessageOriginPolicy.isTrustedMessage(
                isMainFrame: frameInfo.isMainFrame,
                scheme: origin.protocol,
                host: origin.host,
                port: origin.port,
                requestURL: frameInfo.request.url,
                expectedOrigin: loopbackOrigin
            )
            guard trusted else {
                return (nil, HostErrorCode.permissionDenied.rawValue)
            }
            if message.name == NotePrivacyStorage.handlerName {
                guard let bridgeDelegate else {
                    return (nil, HostErrorCode.internalError.rawValue)
                }
                guard let lectureId = notePrivacy.save(message.body) else {
                    return (nil, HostErrorCode.validationError.rawValue)
                }
                refreshDocumentScripts(userContentController)
                await bridgeDelegate.notePrivacyDidChange(lectureId: lectureId)
                return (true, nil)
            }

            guard let rawJSON = message.body as? String else {
                return (nil, HostErrorCode.validationError.rawValue)
            }

            guard let delegate = bridgeDelegate else {
                return (nil, HostErrorCode.internalError.rawValue)
            }

            let (replyJSON, statePatchJSONs) = await delegate.handleInboundIntentJSON(rawJSON)
            if !statePatchJSONs.isEmpty {
                Task { @MainActor [weak self] in
                    for patchJSON in statePatchJSONs {
                        self?.pushFrameJSON(patchJSON)
                    }
                }
            }
            return (replyJSON, nil)
        }

        // MARK: - WKNavigationDelegate

        public func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            let isMainFrame = navigationAction.sourceFrame.isMainFrame
                && (navigationAction.targetFrame?.isMainFrame ?? true)
            let decision = WebViewNavigationPolicy.classify(
                url: navigationAction.request.url,
                isMainFrame: isMainFrame,
                allowedLoopbackOrigin: loopbackOrigin
            )
            switch decision {
            case .allowInWebView:
                return .allow
            case .openInSafariViewController(let externalURL):
                bridgeDelegate?.openExternalURLInSafari(externalURL)
                return .cancel
            case .block:
                return .cancel
            }
        }

        // MARK: - WKUIDelegate

        public func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            guard navigationAction.sourceFrame.isMainFrame else {
                return nil
            }
            let decision = WebViewNavigationPolicy.classify(
                url: navigationAction.request.url,
                isMainFrame: true,
                allowedLoopbackOrigin: loopbackOrigin
            )
            switch decision {
            case .openInSafariViewController(let externalURL):
                bridgeDelegate?.openExternalURLInSafari(externalURL)
            case .allowInWebView:
                if let url = navigationAction.request.url {
                    webView.load(URLRequest(url: url))
                }
            case .block:
                break
            }
            return nil
        }

        // Enforce Keyleaf UX invariant: zero native JS alert/confirm/prompt dialogs.
        public func webView(
            _ webView: WKWebView,
            runJavaScriptAlertPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo
        ) async {}

        public func webView(
            _ webView: WKWebView,
            runJavaScriptConfirmPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo
        ) async -> Bool {
            false
        }

        public func webView(
            _ webView: WKWebView,
            runJavaScriptTextInputPanelWithPrompt prompt: String,
            defaultText: String?,
            initiatedByFrame frame: WKFrameInfo
        ) async -> String? {
            nil
        }
    }
}

/// Thin SwiftUI wrapper presenting external `https://` links inside `SFSafariViewController`.
@MainActor
public struct SafariSheetView: UIViewControllerRepresentable {
    public let url: URL

    public init(url: URL) {
        self.url = url
    }

    public func makeUIViewController(context: Context) -> SFSafariViewController {
        let config = SFSafariViewController.Configuration()
        config.entersReaderIfAvailable = false
        config.barCollapsingEnabled = true
        return SFSafariViewController(url: url, configuration: config)
    }

    public func updateUIViewController(_ uiViewController: SFSafariViewController, context: Context) {}
}
