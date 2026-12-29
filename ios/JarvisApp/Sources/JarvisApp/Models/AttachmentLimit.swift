import Foundation
import Observation
import UniformTypeIdentifiers

/// One message carries at most this much in files and photos together, the same as in the other direction
/// (`MAX_ATTACHMENT_BYTES` of the host). The message goes as one frame over the WebSocket; the host closes the
/// connection on a frame over 100 MiB, and the message would be sent again at every connect, for ever.
enum AttachmentLimit {
    static let bytes = 30 * 1024 * 1024

    struct Refused: Equatable {
        let name: String
        let bytes: Int
        let isVideo: Bool
    }

    static func fits(_ size: Int, beside taken: Int) -> Bool { size <= bytes - taken }

    /// The line above the text field. `videoHint` in the chat with Payne, where a video has another way.
    static func notice(_ refused: [Refused], videoHint: Bool) -> String? {
        guard !refused.isEmpty else { return nil }
        let mb = 1024 * 1024
        // Rounded up: a file just over the limit must not be named as one that would fit.
        let names = refused.map { "«\($0.name)» (\(($0.bytes + mb - 1) / mb) МБ)" }.joined(separator: ", ")
        var line = "Не взял: \(names). В одно сообщение помещается до \(bytes / mb) МБ."
        if videoHint && refused.contains(where: \.isVideo) { line += " Видео для разбора выбирай в «Фото и видео»." }
        return line
    }
}

/// What goes into the message being written, and what was said about what did not.
@Observable @MainActor
final class FileIntake {
    private(set) var notice: String?
    /// Grows with every file or photo taken or refused. The home screen opens the chat when it does.
    private(set) var arrivals = 0
    @ObservationIgnored private var refused: [AttachmentLimit.Refused] = []

    /// Adds the draft if the message has room for it.
    func add(_ draft: DraftAttachment, to drafts: inout [DraftAttachment], videoHint: Bool) {
        guard AttachmentLimit.fits(draft.size, beside: Self.size(of: drafts)) else {
            return refuse(draft.name, draft.size, videoHint: videoHint)
        }
        drafts.append(draft)
        arrivals += 1
    }

    /// The files of «Документ». One that has no room is not read into memory.
    func add(files urls: [URL], to drafts: inout [DraftAttachment], videoHint: Bool) {
        for url in urls {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            if let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
               !AttachmentLimit.fits(size, beside: Self.size(of: drafts)) {
                refuse(url.lastPathComponent, size, videoHint: videoHint)
                continue
            }
            guard let data = try? Data(contentsOf: url) else { continue }
            let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
            add(.file(data: data, name: url.lastPathComponent, mimeType: mime), to: &drafts, videoHint: videoHint)
        }
    }

    /// At the next choice of files, when a message is sent, at a change of agent.
    func clear() {
        refused = []
        notice = nil
    }

    private func refuse(_ name: String, _ bytes: Int, videoHint: Bool) {
        let type = UTType(filenameExtension: (name as NSString).pathExtension)
        refused.append(.init(name: name, bytes: bytes, isVideo: type?.conforms(to: .movie) == true))
        notice = AttachmentLimit.notice(refused, videoHint: videoHint)
        arrivals += 1
    }

    private static func size(of drafts: [DraftAttachment]) -> Int { drafts.reduce(0) { $0 + $1.size } }
}
