import CoreTransferable
import Foundation
import Observation

/// A clip that is chosen and not sent yet. Its file lies in the drafts folder of `FormFiles`.
struct ClipDraft: Identifiable, Equatable {
    var id: URL { url }
    let url: URL
    let shotAt: Date
    let duration: Double
    let thumb: Data?
}

/// The clips under the text field of the chat with Payne.
@Observable @MainActor
final class ClipComposer {
    private(set) var clips: [ClipDraft] = []
    /// Chosen and still on the way from Photos; a clip that lies in iCloud can take a minute.
    private(set) var loading = 0
    private(set) var notice: String?
    @ObservationIgnored private let files: FormFiles
    @ObservationIgnored private var round = 0

    init(files: FormFiles = .standard) { self.files = files }

    /// The host takes no clip longer than an hour, and one under half a second is no set.
    private static let lengths = 0.5...3600.0

    var isEmpty: Bool { clips.isEmpty && loading == 0 && notice == nil }
    var ready: Bool { !clips.isEmpty && loading == 0 }

    /// Takes the clips one after another. Each source puts a copy into the drafts folder and gives its place.
    func take(_ sources: [() async throws -> URL], photosLeftOut: Int = 0) async {
        let mine = round
        var noTime = 0, unread = 0, badLength = 0, noRoom = 0
        notice = nil
        loading += sources.count
        for source in sources {
            var facts: ClipConverter.Facts?
            let url = try? await source()
            if let url { facts = try? await ClipConverter.facts(of: url) }
            guard mine == round else {
                if let url { files.remove(url) }
                return
            }
            loading -= 1
            if let url, let facts, let shotAt = facts.shotAt, Self.lengths.contains(facts.duration),
               clips.count < FormBatch.most, !has(shotAt, facts.duration) {
                clips.append(ClipDraft(url: url, shotAt: shotAt, duration: facts.duration, thumb: facts.thumb))
                continue
            }
            if let url { files.remove(url) }
            if let facts {
                if facts.shotAt == nil { noTime += 1 }
                else if !Self.lengths.contains(facts.duration) { badLength += 1 }
                else if clips.count >= FormBatch.most { noRoom += 1 }
            } else {
                unread += 1
            }
        }
        notice = Self.notice(noTime: noTime, unread: unread, badLength: badLength, noRoom: noRoom, photosLeftOut: photosLeftOut)
    }

    private func has(_ shotAt: Date, _ duration: Double) -> Bool {
        clips.contains { $0.shotAt == shotAt && $0.duration == duration }
    }

    func remove(_ clip: ClipDraft) {
        clips.removeAll { $0.id == clip.id }
        files.remove(clip.url)
    }

    /// The chat was left: clips still on the way are dropped too.
    func clear() {
        clips.forEach { files.remove($0.url) }
        sent()
    }

    /// The files belong to a batch now.
    func sent() {
        round += 1
        clips = []
        loading = 0
        notice = nil
    }

    func say(_ text: String) { notice = text }

    static func notice(noTime: Int, unread: Int, badLength: Int, noRoom: Int, photosLeftOut: Int) -> String? {
        var said: [String] = []
        if noTime > 0 { said.append("Без времени съёмки: \(noTime). По нему ролик находит свой подход, нужен оригинал из камеры.") }
        if unread > 0 { said.append("Не удалось взять из Фото: \(unread). Если видео в iCloud, нужна сеть.") }
        if badLength > 0 { said.append("Слишком короткое или длиннее часа: \(badLength).") }
        if noRoom > 0 { said.append("За раз можно \(FormBatch.most) видео, лишних: \(noRoom).") }
        if photosLeftOut > 0 { said.append("За раз можно \(AttachmentPickers.mostPhotos) фото, лишних: \(photosLeftOut).") }
        return said.isEmpty ? nil : said.joined(separator: "\n")
    }
}

/// A video from Photos, copied as a file. It never gets into memory.
struct PickedClip: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { received in
            let url = FormFiles.standard.newDraft(ext: received.file.pathExtension)
            try FileManager.default.copyItem(at: received.file, to: url)
            return PickedClip(url: url)
        }
    }
}
