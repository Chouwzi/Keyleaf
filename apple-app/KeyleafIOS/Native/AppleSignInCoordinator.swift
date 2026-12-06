import AuthenticationServices
import CryptoKit
import Foundation
import KeyleafCore
import Security
import UIKit

/// Redacted Sign in with Apple credential envelope (App Store Guideline 4.8).
/// Raw identity tokens and authorization codes are strictly omitted from log descriptions.
public struct AppleSignInCredential: Sendable, Equatable, CustomStringConvertible, CustomDebugStringConvertible {
    public let userIdentifier: String
    public let identityToken: String
    public let authorizationCode: String
    public let rawNonce: String
    public let email: String?
    public let fullName: String?

    public init(
        userIdentifier: String,
        identityToken: String,
        authorizationCode: String,
        rawNonce: String,
        email: String?,
        fullName: String?
    ) {
        self.userIdentifier = userIdentifier
        self.identityToken = identityToken
        self.authorizationCode = authorizationCode
        self.rawNonce = rawNonce
        self.email = email
        self.fullName = fullName
    }

    public var description: String {
        "AppleSignInCredential(userIdentifier: [REDACTED], hasEmail: \(email != nil))"
    }

    public var debugDescription: String { description }
}

public enum AppleSignInError: Error, Sendable, Equatable {
    case cancelled
    case missingCredentialPayload
    case nonceGenerationFailed
    case authorizationFailed

    public var userMessage: String {
        switch self {
        case .cancelled:
            return NativeCopyCatalog.signInCancelled
        case .missingCredentialPayload, .nonceGenerationFailed, .authorizationFailed:
            return NativeCopyCatalog.signInFailed
        }
    }
}

/// Native Sign in with Apple coordinator (App Store Guideline 4.8) with CSPRNG SHA-256 nonce.
@MainActor
public final class AppleSignInCoordinator: NSObject, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    private var activeController: ASAuthorizationController?
    private var activeAnchor: ASPresentationAnchor?
    private var pendingNonce: String?
    private var continuation: CheckedContinuation<AppleSignInCredential, any Error>?

    public override init() {
        super.init()
    }

    public func signIn(presentationAnchor: ASPresentationAnchor) async throws -> AppleSignInCredential {
        let rawNonce = try Self.generateRandomNonce()
        let hashedNonce = Self.sha256Hex(rawNonce)

        let provider = ASAuthorizationAppleIDProvider()
        let request = provider.createRequest()
        request.requestedScopes = [.fullName, .email]
        request.nonce = hashedNonce

        return try await withCheckedThrowingContinuation { cont in
            self.continuation?.resume(throwing: AppleSignInError.cancelled)
            self.continuation = cont
            self.pendingNonce = rawNonce
            self.activeAnchor = presentationAnchor

            let controller = ASAuthorizationController(authorizationRequests: [request])
            controller.delegate = self
            controller.presentationContextProvider = self
            self.activeController = controller
            controller.performRequests()
        }
    }

    public func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        if let activeAnchor {
            return activeAnchor
        }
        let connectedScenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        if let keyWindow = connectedScenes.flatMap(\.windows).first(where: \.isKeyWindow) {
            return keyWindow
        }
        return connectedScenes.first.map { UIWindow(windowScene: $0) } ?? ASPresentationAnchor()
    }

    nonisolated public func authorizationController(
        controller: ASAuthorizationController,
        didCompleteWithAuthorization authorization: ASAuthorization
    ) {
        guard let appleCredential = authorization.credential as? ASAuthorizationAppleIDCredential,
              let tokenData = appleCredential.identityToken,
              let identityToken = String(data: tokenData, encoding: .utf8),
              let codeData = appleCredential.authorizationCode,
              let authorizationCode = String(data: codeData, encoding: .utf8),
              !identityToken.isEmpty,
              !authorizationCode.isEmpty else {
            Task { @MainActor [weak self] in
                self?.finish(with: .failure(AppleSignInError.missingCredentialPayload))
            }
            return
        }

        let userIdentifier = appleCredential.user
        let email = appleCredential.email
        let formattedName = appleCredential.fullName.flatMap { components -> String? in
            let formatter = PersonNameComponentsFormatter()
            let formatted = formatter.string(from: components).trimmingCharacters(in: .whitespacesAndNewlines)
            return formatted.isEmpty ? nil : formatted
        }

        Task { @MainActor [weak self] in
            guard let self else { return }
            let credential = AppleSignInCredential(
                userIdentifier: userIdentifier,
                identityToken: identityToken,
                authorizationCode: authorizationCode,
                rawNonce: self.pendingNonce ?? "",
                email: email,
                fullName: formattedName
            )
            self.finish(with: .success(credential))
        }
    }

    nonisolated public func authorizationController(
        controller: ASAuthorizationController,
        didCompleteWithError error: any Error
    ) {
        let mapped: AppleSignInError
        if let authError = error as? ASAuthorizationError, authError.code == .canceled {
            mapped = .cancelled
        } else {
            mapped = .authorizationFailed
        }
        Task { @MainActor [weak self] in
            self?.finish(with: .failure(mapped))
        }
    }

    private func finish(with result: Result<AppleSignInCredential, AppleSignInError>) {
        let cont = continuation
        cleanup()
        switch result {
        case .success(let credential):
            cont?.resume(returning: credential)
        case .failure(let error):
            cont?.resume(throwing: error)
        }
    }

    private func cleanup() {
        continuation = nil
        pendingNonce = nil
        activeController = nil
        activeAnchor = nil
    }

    private static func generateRandomNonce() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        guard status == errSecSuccess else {
            throw AppleSignInError.nonceGenerationFailed
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    private static func sha256Hex(_ input: String) -> String {
        let digest = SHA256.hash(data: Data(input.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }
}
