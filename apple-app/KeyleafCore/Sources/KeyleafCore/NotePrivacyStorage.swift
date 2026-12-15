import Foundation

/// Stores only the local privacy choices, independently of the WebView's loopback port.
public struct NotePrivacyStorage {
    public static let handlerName = "keyleafNotePrivacy"
    private static let defaultsKey = "keyleaf.privateNotes.v1"
    private static let maxLectureIDBytes = 1_024
    private static let maxBlockIDs = 16_384
    private static let maxSnapshotBytes = HostLinkRouter.maxInboundFrameBytes
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    private struct Settings: Codable {
        let marked: [String]
        let publicIds: [String]
    }

    private struct Bootstrap: Encodable {
        let url: URL
        let snapshots: [String: String]
    }

    public func bootstrapScript(origin: LoopbackOriginSpec) -> String? {
        guard let url = origin.baseURL,
              let snapshots = snapshots(),
              let encoded = try? JSONEncoder().encode(Bootstrap(url: url, snapshots: snapshots)) else { return nil }
        return """
        (() => {
          const bootstrap = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob("\(encoded.base64EncodedString())"), c => c.charCodeAt(0))));
          const trusted = new URL(bootstrap.url);
          if (location.origin !== trusted.origin || !location.pathname.startsWith(trusted.pathname)) return;
          Object.defineProperty(window, '__KEYLEAF_NOTE_PRIVACY__', { value: {
            snapshots: new Map(Object.entries(bootstrap.snapshots)),
            save: (lectureId, settings) => window.webkit.messageHandlers.\(Self.handlerName).postMessage({ lectureId, settings })
          } });
        })();
        """
    }

    /// Returns the affected lecture ID after saving validated choices.
    public func save(_ body: Any) -> String? {
        guard let message = body as? [String: Any],
              message.count == 2,
              let lectureId = message["lectureId"] as? String, !lectureId.isEmpty,
              let value = message["settings"],
              var snapshots = snapshots() else { return nil }
        if value is NSNull {
            snapshots.removeValue(forKey: lectureId)
        } else {
            guard let raw = value as? String,
                  lectureId.utf8.count <= Self.maxLectureIDBytes,
                  raw.utf8.count <= Self.maxSnapshotBytes,
                  let settings = decodeSettings(raw),
                  settings.marked.count + settings.publicIds.count <= Self.maxBlockIDs,
                  let encoded = try? JSONEncoder().encode(settings) else { return nil }
            let otherSnapshotsBytes = snapshots.reduce(0) { size, entry in
                entry.key == lectureId ? size : size + entry.key.utf8.count + entry.value.utf8.count
            }
            let previousBytes = snapshots[lectureId]?.utf8.count ?? 0
            guard otherSnapshotsBytes + lectureId.utf8.count + encoded.count <= Self.maxSnapshotBytes
                    || (previousBytes > 0 && encoded.count <= previousBytes) else { return nil }
            snapshots[lectureId] = String(decoding: encoded, as: UTF8.self)
        }
        defaults.set(snapshots, forKey: Self.defaultsKey)
        return lectureId
    }

    public func savedLectureIDs() -> [String]? {
        snapshots()?.keys.sorted()
    }

    /// The caller supplies active blocks and their replacement history.
    public func publicBlocks(for lectureId: String, from blocks: [NoteBlock]) -> [NoteBlock] {
        guard let snapshots = snapshots() else { return [] }
        guard let raw = snapshots[lectureId] else { return blocks.filter { $0.status != .retracted } }
        guard let settings = decodeSettings(raw) else { return [] }

        var hidden = Set(settings.marked)
        let publicIDs = Set(settings.publicIds)
        let history = Dictionary(grouping: blocks.filter { $0.supersededBy != nil }, by: \.id)
        var pending = Array(hidden)
        while let id = pending.popLast() {
            for block in history[id] ?? [] {
                if let next = block.supersededBy, !publicIDs.contains(next), hidden.insert(next).inserted {
                    pending.append(next)
                }
            }
        }
        return blocks.filter { $0.status != .retracted && !hidden.contains($0.id) }
    }

    private func decodeSettings(_ raw: String) -> Settings? {
        guard let settings = try? JSONDecoder().decode(Settings.self, from: Data(raw.utf8)),
              Set(settings.marked).isDisjoint(with: settings.publicIds) else { return nil }
        return settings
    }

    private func snapshots() -> [String: String]? {
        guard let stored = defaults.object(forKey: Self.defaultsKey) else { return [:] }
        return stored as? [String: String]
    }
}
