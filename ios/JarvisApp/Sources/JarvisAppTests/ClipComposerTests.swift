import SwiftUI
import UniformTypeIdentifiers
import XCTest
@testable import Jarvis

@MainActor
final class ClipComposerTests: XCTestCase {
    private var root: URL!
    private var files: FormFiles!

    override func setUpWithError() throws {
        try turnOnAccessibilityTree()
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        files = FormFiles(root: root)
    }

    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: root) }

    private func source(shotAt: String?) -> () async throws -> URL {
        let url = files.newDraft(ext: "mov")
        return {
            try await TinyVideo.make(at: url, seconds: 1, width: 320, height: 240, hdr: false, shotAt: shotAt)
            return url
        }
    }

    private var draftFiles: Int { (try? FileManager.default.contentsOfDirectory(atPath: root.appendingPathComponent("drafts").path).count) ?? -1 }

    func test_take_keepsClips_andTellsAboutThoseLeftOut() async {
        let composer = ClipComposer(files: files)
        struct NotThere: Error {}
        await composer.take([
            source(shotAt: "2026-01-02T08:34:05+0530"),
            source(shotAt: nil),
            { throw NotThere() },
            source(shotAt: "2026-01-02T08:34:05+0530"),     // the same clip once more
        ])
        XCTAssertEqual(composer.clips.count, 1)
        XCTAssertTrue(composer.ready)
        XCTAssertEqual(draftFiles, 1, "what was left out leaves no file")
        XCTAssertEqual(composer.notice, """
            Без времени съёмки: 1. По нему ролик находит свой подход, нужен оригинал из камеры.
            Не удалось взять из Фото: 1. Если видео в iCloud, нужна сеть.
            """)
    }

    func test_take_notMoreThanTheHostTakes() async {
        let composer = ClipComposer(files: files)
        await composer.take((0..<17).map { source(shotAt: String(format: "2026-01-02T08:34:%02d+0530", $0)) }, photosLeftOut: 2)
        XCTAssertEqual(composer.clips.count, 15)
        XCTAssertEqual(composer.notice, "За раз можно 15 видео, лишних: 2.\nЗа раз можно 5 фото, лишних: 2.")
    }

    func test_take_refusesWhatTheHostWouldRefuseForEver() async {
        let composer = ClipComposer(files: files)
        func long(_ seconds: Double, fps: Int32 = 30, at second: Int) -> () async throws -> URL {
            let url = files.newDraft(ext: "mov")
            return {
                try await TinyVideo.make(at: url, seconds: seconds, fps: fps, width: 64, height: 64, hdr: false,
                                         shotAt: "2026-01-02T08:35:0\(second)+0530")
                return url
            }
        }
        await composer.take([long(0.2, at: 1), long(3601, fps: 1, at: 2), long(0.5, at: 3), long(3600, fps: 1, at: 4)])
        XCTAssertEqual(composer.clips.map(\.duration), [0.5, 3600])
        XCTAssertEqual(draftFiles, 2, "what was left out leaves no file")
        XCTAssertEqual(composer.notice, "Слишком короткое или длиннее часа: 2.")
    }

    func test_clear_dropsClipsThatAreStillOnTheWay() async {
        let composer = ClipComposer(files: files)
        await composer.take([source(shotAt: "2026-01-02T08:34:05+0530")])
        let slow = source(shotAt: "2026-01-02T08:34:06+0530")
        let work = Task { await composer.take([{ try? await Task.sleep(for: .milliseconds(200)); return try await slow() }]) }
        while composer.loading == 0 { await Task.yield() }
        XCTAssertFalse(composer.ready, "nothing is sent before all have come")
        composer.clear()
        await work.value
        XCTAssertTrue(composer.isEmpty)
        XCTAssertEqual(draftFiles, 0)
    }

    func test_remove_takesTheFileToo() async {
        let composer = ClipComposer(files: files)
        await composer.take([source(shotAt: "2026-01-02T08:34:05+0530")])
        composer.remove(composer.clips[0])
        XCTAssertTrue(composer.isEmpty)
        XCTAssertEqual(draftFiles, 0)
    }

    func test_inputBar_showsTheClips_andSendsWithoutText() async {
        func bar(_ clips: ClipComposer?) -> some View {
            UnifiedInputBar(text: .constant(""), inputViaVoice: .constant(false), drafts: .constant([]), clips: clips,
                            commands: [], autoStartVoice: .constant(false), onSend: {})
        }
        let composer = ClipComposer(files: files)
        let empty = HostedView(bar(composer)).labels
        XCTAssertTrue(empty.contains("Голосовой ввод"), "\(empty)")
        await composer.take([source(shotAt: "2026-01-02T08:34:05+0530"), source(shotAt: nil)])
        let screen = HostedView(bar(composer))
        screen.snapshot("4-composer")
        let filled = screen.labels
        XCTAssertTrue(filled.contains("Удалить видео"), "\(filled)")
        XCTAssertTrue(filled.contains("Отправить"), "\(filled)")
        XCTAssertTrue(filled.contains { $0.hasPrefix("Без времени съёмки: 1.") }, "\(filled)")
        let elsewhere = HostedView(bar(nil)).labels
        XCTAssertFalse(elsewhere.contains("Удалить видео"), "\(elsewhere)")
    }

    func test_livePhoto_isAPhoto() {
        XCTAssertTrue(AttachmentPickers.isVideo([.quickTimeMovie]))
        XCTAssertTrue(AttachmentPickers.isVideo([.mpeg4Movie, .quickTimeMovie]))
        XCTAssertFalse(AttachmentPickers.isVideo([.heic, .quickTimeMovie]))
        XCTAssertFalse(AttachmentPickers.isVideo([.jpeg]))
    }
}
