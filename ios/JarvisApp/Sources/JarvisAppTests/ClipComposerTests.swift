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
        await composer.take([long(0.2, at: 1), long(301, fps: 1, at: 2), long(0.5, at: 3), long(300, fps: 1, at: 4)])
        XCTAssertEqual(composer.clips.map(\.duration), [0.5, 300])
        XCTAssertEqual(draftFiles, 2, "what was left out leaves no file")
        XCTAssertEqual(composer.notice, "Слишком короткое или длиннее пяти минут: 2.")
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

    // MARK: – While clips are still on the way

    private final class Gate { var open = false }

    private func held(_ gate: Gate, shotAt: String?) -> () async throws -> URL {
        let make = source(shotAt: shotAt)
        return {
            while !gate.open { await Task.yield() }
            return try await make()
        }
    }

    private final class Field { var text = "спина"; var sends = 0 }

    private func bar(_ field: Field, _ composer: ClipComposer, drafts: [DraftAttachment] = []) -> some View {
        UnifiedInputBar(text: Binding(get: { field.text }, set: { field.text = $0 }), inputViaVoice: .constant(false),
                        drafts: .constant(drafts), clips: composer, commands: [], autoStartVoice: .constant(false),
                        onSend: { field.sends += 1 })
    }

    private func loading(_ composer: ClipComposer, _ gate: Gate) async -> Task<Void, Never> {
        let work = Task { await composer.take([held(gate, shotAt: "2026-01-02T08:34:07+0530")]) }
        while composer.loading == 0 { await Task.yield() }
        return work
    }

    func test_inputBar_withTextWhileLoading_offersNoMicrophone() async throws {
        let composer = ClipComposer(files: files), field = Field(), gate = Gate()
        let work = await loading(composer, gate)
        let screen = HostedView(bar(field, composer))
        screen.snapshot("fix-pale-arrow")
        let labels = screen.labels
        XCTAssertTrue(labels.contains("Отправить"), "\(labels)")
        XCTAssertFalse(labels.contains("Голосовой ввод"), "\(labels)")
        let arrow = try XCTUnwrap(screen.elements.first { $0.accessibilityLabel == "Отправить" })
        XCTAssertTrue(arrow.accessibilityTraits.contains(.notEnabled))
        _ = arrow.accessibilityActivate()
        XCTAssertEqual(field.text, "спина")
        XCTAssertEqual(field.sends, 0)
        gate.open = true
        await work.value
    }

    func test_inputBar_whileLoading_photosGetTheArrow_anEmptyFieldTheMicrophone() async {
        let composer = ClipComposer(files: files), field = Field(), gate = Gate()
        let work = await loading(composer, gate)
        let photos = HostedView(bar({ field.text = ""; return field }(), composer,
                                    drafts: [.file(data: Data([1]), name: "a.txt", mimeType: "text/plain")])).labels
        XCTAssertTrue(photos.contains("Отправить"), "\(photos)")
        XCTAssertFalse(photos.contains("Голосовой ввод"), "\(photos)")
        let empty = HostedView(bar(field, composer)).labels
        XCTAssertTrue(empty.contains("Голосовой ввод"), "\(empty)")
        gate.open = true
        await work.value
    }

    func test_stopLoading_keepsWhatHasCome_andDropsTheLate() async throws {
        let composer = ClipComposer(files: files), gate = Gate()
        let work = Task {
            await composer.take([source(shotAt: "2026-01-02T08:34:05+0530"), held(gate, shotAt: "2026-01-02T08:34:06+0530")])
        }
        while composer.clips.isEmpty { await Task.yield() }
        let screen = HostedView(bar(Field(), composer))
        screen.snapshot("fix-loading")
        let stop = try XCTUnwrap(screen.elements.first { $0.accessibilityLabel == "Не ждать" })
        XCTAssertTrue(stop.accessibilityActivate())
        XCTAssertEqual(composer.loading, 0)
        XCTAssertTrue(composer.ready)
        gate.open = true
        await work.value
        XCTAssertEqual(composer.clips.count, 1)
        XCTAssertEqual(draftFiles, 1)
    }

    // MARK: – The line about clips left out

    private let noTime = "Без времени съёмки: "

    func test_notice_addsUpOverPicksThatOverlap_inEitherOrder() async {
        for firstEndsFirst in [true, false] {
            let composer = ClipComposer(files: files), one = Gate(), two = Gate()
            let first = Task { await composer.take([held(one, shotAt: nil)]) }
            while composer.loading < 1 { await Task.yield() }
            let second = Task { await composer.take([held(two, shotAt: nil)]) }
            while composer.loading < 2 { await Task.yield() }
            (firstEndsFirst ? one : two).open = true
            await (firstEndsFirst ? first : second).value
            (firstEndsFirst ? two : one).open = true
            await (firstEndsFirst ? second : first).value
            XCTAssertEqual(composer.notice?.hasPrefix(noTime + "2."), true, "\(composer.notice ?? "nil")")
        }
    }

    func test_notice_staysOverAPickOfPhotos_andStartsAnewWithANewPickOfClips() async {
        let composer = ClipComposer(files: files)
        await composer.take([source(shotAt: nil)])
        await composer.take([])
        XCTAssertEqual(composer.notice?.hasPrefix(noTime + "1."), true, "\(composer.notice ?? "nil")")
        await composer.take([], photosLeftOut: 2)
        XCTAssertEqual(composer.notice?.hasPrefix(noTime + "1."), true)
        XCTAssertEqual(composer.notice?.hasSuffix("лишних: 2."), true)
        await composer.take([source(shotAt: nil)])
        XCTAssertEqual(composer.notice?.hasPrefix(noTime + "1."), true, "\(composer.notice ?? "nil")")
        XCTAssertEqual(composer.notice?.contains("фото"), false)
    }

    func test_notice_countsThePhotosOfOnePick_notOfAllPicksSoFar() async {
        let composer = ClipComposer(files: files)
        await composer.take([], photosLeftOut: 3)
        await composer.take([], photosLeftOut: 3)
        XCTAssertEqual(composer.notice, "За раз можно 5 фото, лишних: 3.")
    }

    func test_notice_goesWithTheLastChip() async {
        let composer = ClipComposer(files: files)
        await composer.take([source(shotAt: "2026-01-02T08:34:05+0530"), source(shotAt: "2026-01-02T08:34:06+0530"), source(shotAt: nil)])
        composer.remove(composer.clips[0])
        XCTAssertNotNil(composer.notice)
        composer.remove(composer.clips[0])
        XCTAssertNil(composer.notice)
        XCTAssertTrue(composer.isEmpty)
    }

    func test_notice_goesAfterATextSentAlone() async {
        let composer = ClipComposer(files: files)
        await composer.take([source(shotAt: nil)])
        composer.textSent()
        XCTAssertTrue(composer.isEmpty, "\(composer.notice ?? "nil")")
    }

    func test_livePhoto_isAPhoto() {
        XCTAssertTrue(AttachmentPickers.isVideo([.quickTimeMovie]))
        XCTAssertTrue(AttachmentPickers.isVideo([.mpeg4Movie, .quickTimeMovie]))
        XCTAssertFalse(AttachmentPickers.isVideo([.heic, .quickTimeMovie]))
        XCTAssertFalse(AttachmentPickers.isVideo([.jpeg]))
    }
}
