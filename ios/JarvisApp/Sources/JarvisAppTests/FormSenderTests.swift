import AVFoundation
import GRDB
import XCTest
@testable import Jarvis

@MainActor
final class FormSenderTests: XCTestCase {

    /// The system in the test: remembers what it was given, answers when told to.
    private final class Uploads: FormUploads {
        var onReply: ((String, FormBatch.Reply) -> Void)?
        var started: [(name: String, pause: TimeInterval)] = []
        var cancelled: [String] = []
        var still: Set<String> = []
        var have = FormBatch.Reply.noAnswer
        var asked = 0
        func start(_ request: URLRequest, file: URL, name: String, after pause: TimeInterval) {
            XCTAssertTrue(FileManager.default.fileExists(atPath: file.path), name)
            started.append((name, pause))
        }
        func running() async -> Set<String> { still }
        func cancel(batch id: String) { cancelled.append(id) }
        func ask(_ request: URLRequest) async -> FormBatch.Reply { asked += 1; return have }
        var names: [String] { started.map(\.name) }
    }

    private struct Broken: Error {}
    private let id = "2026-01-02-030405"
    private var root: URL!
    private var store: ConversationStoreV2!
    private var uploads: Uploads!
    private var db: DatabaseQueue!
    private var files: FormFiles!
    private var date: Date!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        ChatImageStore.shared = ChatImageStore(baseURL: root.appendingPathComponent("thumbs"))
        db = try DatabaseQueue()
        try Schema.migrate(db)
        store = ConversationStoreV2(writer: db)
        uploads = Uploads()
        files = FormFiles(root: root.appendingPathComponent("clips"))
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd-HHmmss"
        date = f.date(from: id)
    }

    override func tearDownWithError() throws {
        ChatImageStore.shared = ChatImageStore(baseURL: ChatImageStore.defaultBaseURL())
        ScreenAwake.set(false, for: "clips")
        try? FileManager.default.removeItem(at: root)
    }

    private func makeSender(token: String? = "t", settle: Duration = .zero, convert: FormSender.Convert? = nil) -> FormSender {
        FormSender(store: store, files: files, uploads: uploads, convert: convert ?? { _, small in
            try Data("small".utf8).write(to: small)
            return ClipConverter.Small(sha256: "s", bytes: 5)
        }, token: { token }, settle: settle)
    }

    private func drafts(_ n: Int) throws -> [ClipDraft] {
        try (1...n).map { i in
            let url = files.newDraft(ext: "mov")
            try Data("clip \(i)".utf8).write(to: url)
            // The later filmed comes first, as Photos may give them.
            return ClipDraft(url: url, shotAt: Date(timeIntervalSince1970: Double(100 - i)), duration: 10, thumb: Data("thumb \(i)".utf8))
        }
    }

    private var batch: FormBatch? { try? store.formBatches().first }
    private func path(_ name: String) -> Bool {
        FileManager.default.fileExists(atPath: root.appendingPathComponent("clips/\(id)/\(name)").path)
    }

    private func until(_ what: String, _ done: () -> Bool) async {
        for _ in 0..<200 where !done() { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(done(), "\(what); \(String(describing: batch))")
    }

    func test_batch_isMadeSmall_opened_sent_andCleanedUp() async throws {
        let sender = makeSender()
        sender.cameToFront()
        try sender.send(drafts(2), text: " спина ", at: date)
        XCTAssertEqual(batch?.line.text, "Сжимаю: 0 из 2. Не закрывай приложение")
        XCTAssertTrue(UIApplication.shared.isIdleTimerDisabled)
        await until("handed over") { self.uploads.started.count == 3 }

        XCTAssertEqual(uploads.names, ["\(id)/open", "\(id)/1", "\(id)/2"], "the batch first, then its clips")
        XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
        XCTAssertEqual(batch?.text, "спина")
        XCTAssertEqual(batch?.clips.map(\.shotAt.timeIntervalSince1970), [98, 99], "in the order of filming")
        XCTAssertNotNil(batch?.clips[0].thumb.flatMap { ChatImageStore.shared.bytes(sha: $0) })
        XCTAssertEqual(batch?.line.text, "Отправляю: 0 из 2. Экран можно погасить")
        XCTAssertFalse(path("1.mov"), "the original is not needed any more")
        XCTAssertTrue(path("1.small.mp4"))

        uploads.onReply?("\(id)/open", .ok(have: []))
        uploads.onReply?("\(id)/1", .ok(have: [1]))
        XCTAssertEqual(batch?.line.text, "Отправляю: 1 из 2. Экран можно погасить")
        uploads.onReply?("\(id)/2", .ok(have: [1, 2]))
        XCTAssertEqual(batch?.line.text, "Отправлено")
        XCTAssertFalse(path(""), "the folder of the batch is gone")
        XCTAssertEqual(uploads.started.count, 3)
    }

    func test_background_stopsTheWork_andTheClipStartsOver() async throws {
        var calls = 0
        let sender = makeSender { _, small in
            calls += 1
            if calls == 1 { try await Task.sleep(for: .seconds(60)) }
            try Data("small".utf8).write(to: small)
            return ClipConverter.Small(sha256: "s", bytes: 5)
        }
        sender.cameToFront()
        try sender.send(drafts(1), text: "", at: date)
        await until("started") { calls == 1 }
        sender.wentToBack()
        await until("screen may go dark") { !UIApplication.shared.isIdleTimerDisabled }
        XCTAssertEqual(calls, 1)
        XCTAssertEqual(batch?.clips[0].tries, 0, "an interruption is no failure")
        sender.cameToFront()
        await until("handed over") { self.uploads.started.count == 2 }
        XCTAssertEqual(calls, 2)
    }

    func test_clipThatCannotBeRead_doesNotHoldTheOthers() async throws {
        let sender = makeSender { original, small in
            if original.lastPathComponent == "1.mov" { throw Broken() }
            try Data("small".utf8).write(to: small)
            return ClipConverter.Small(sha256: "s", bytes: 5)
        }
        sender.cameToFront()
        try sender.send(drafts(2), text: "", at: date)
        await until("handed over") { self.uploads.started.count == 2 }
        XCTAssertEqual(uploads.names, ["\(id)/open", "\(id)/2"])
        uploads.onReply?("\(id)/open", .ok(have: []))
        uploads.onReply?("\(id)/2", .ok(have: [2]))
        XCTAssertEqual(batch?.line, FormBatch.Line(text: "Не отправлено 1.", retry: true))
        XCTAssertTrue(path("1.mov"), "kept for «Повторить»")
    }

    func test_oldHost_stopsEverything_andRetryStartsAgain() async throws {
        let sender = makeSender()
        sender.cameToFront()
        try sender.send(drafts(1), text: "", at: date)
        await until("handed over") { self.uploads.started.count == 2 }
        uploads.onReply?("\(id)/open", .status(404))
        XCTAssertEqual(uploads.cancelled, [id])
        XCTAssertEqual(batch?.line.text, "Сервер пока не принимает видео.")
        sender.retry(id)
        XCTAssertEqual(uploads.names.suffix(2), ["\(id)/open", "\(id)/1"])
        XCTAssertEqual(batch?.line.text, "Отправляю: 0 из 1. Экран можно погасить")
    }

    func test_failedUpload_goesOutAgainAfterAPause() async throws {
        let sender = makeSender()
        sender.cameToFront()
        try sender.send(drafts(1), text: "", at: date)
        await until("handed over") { self.uploads.started.count == 2 }
        uploads.onReply?("\(id)/open", .ok(have: []))
        uploads.onReply?("\(id)/1", .status(502))
        XCTAssertEqual(uploads.started.last?.name, "\(id)/1")
        XCTAssertEqual(uploads.started.last?.pause, 10)
    }

    func test_noToken_isSaid() async throws {
        let sender = makeSender(token: nil)
        sender.cameToFront()
        try sender.send(drafts(1), text: "", at: date)
        await until("said") { self.batch?.problem == .token }
        XCTAssertTrue(uploads.started.isEmpty)
    }

    func test_secondBatch_waitsForTheFirst_andHasItsOwnName() async throws {
        var order: [String] = []
        let sender = makeSender { original, small in
            order.append(original.deletingLastPathComponent().lastPathComponent)
            try Data("small".utf8).write(to: small)
            return ClipConverter.Small(sha256: "s", bytes: 5)
        }
        sender.cameToFront()
        try sender.send(drafts(2), text: "", at: date)
        try sender.send(drafts(1), text: "", at: date)      // within the same second
        await until("handed over") { self.uploads.started.count == 5 }
        XCTAssertEqual(order, [id, id, "2026-01-02-030406"])
    }

    func test_restart_sendsOnlyWhatNeitherTheSystemNorTheHostHas() async throws {
        let first = makeSender()
        first.cameToFront()
        try first.send(drafts(3), text: "", at: date)
        await until("handed over") { self.uploads.started.count == 4 }
        uploads.onReply?("\(id)/open", .ok(have: []))

        uploads = Uploads()
        uploads.still = ["\(id)/1"]
        uploads.have = .ok(have: [2])
        let second = makeSender()
        await second.resume()
        XCTAssertEqual(uploads.asked, 1)
        XCTAssertEqual(uploads.names, ["\(id)/3"])
        XCTAssertEqual(batch?.clips.map(\.state), [.sending, .sent, .sending])
    }

    func test_restart_whileMakingSmall_goesOn() async throws {
        let first = makeSender()                             // never in front: nothing is made small
        try first.send(drafts(1), text: "", at: date)
        uploads = Uploads()
        let second = makeSender()
        await second.resume()
        XCTAssertEqual(uploads.asked, 0)
        XCTAssertTrue(uploads.started.isEmpty)
        second.cameToFront()
        await until("handed over") { self.uploads.started.count == 2 }
    }

    func test_messageThatIsGone_takesItsFilesAndUploadsWithIt() async throws {
        let sender = makeSender()
        sender.cameToFront()
        try sender.send(drafts(2), text: "", at: date)
        await until("handed over") { self.uploads.started.count == 3 }
        XCTAssertTrue(try store.deleteMessage(id: "form-\(id)"))
        uploads.onReply?("\(id)/1", .ok(have: [1]))
        XCTAssertEqual(uploads.cancelled, [id])
        XCTAssertFalse(path(""))
    }

    func test_network_isInTheLine() async throws {
        let sender = makeSender()
        sender.cameToFront()
        sender.network(up: false)
        try sender.send(drafts(1), text: "", at: date)
        await until("handed over") { self.uploads.started.count == 2 }
        XCTAssertEqual(batch?.line.text, "Нет сети. Отправлено 0 из 1, продолжу, когда появится")
        sender.network(up: true)
        XCTAssertEqual(batch?.line.text, "Отправляю: 0 из 1. Экран можно погасить")
    }

    // MARK: after the review

    private func sql(_ text: String) throws { try db.write { try $0.execute(sql: text) } }
    private let small = ClipConverter.Small(sha256: "s", bytes: 5)

    func test_storeThatCannotBeRead_losesNoFiles() throws {
        try makeSender().send(drafts(1), text: "", at: date)
        try sql("ALTER TABLE messages RENAME TO elsewhere")
        _ = makeSender()
        XCTAssertTrue(path("1.mov"))
    }

    func test_rowThatDoesNotDecode_keepsItsFiles() throws {
        try makeSender().send(drafts(1), text: "", at: date)
        try sql("UPDATE messages SET form_batch_json='{}'")
        _ = makeSender()
        XCTAssertTrue(path("1.mov"))
    }

    func test_start_sweepsWhatNoBatchNeeds() throws {
        let stray = root.appendingPathComponent("clips/2020-01-01-000000")
        try FileManager.default.createDirectory(at: stray, withIntermediateDirectories: true)
        _ = makeSender()
        XCTAssertFalse(FileManager.default.fileExists(atPath: stray.path))
    }

    func test_nameOfAFinishedBatch_isNotTakenAgain() async throws {
        let sender = makeSender()
        sender.cameToFront()
        try sender.send(drafts(1), text: "", at: date)
        await until("handed over") { self.uploads.started.count == 2 }
        uploads.onReply?("\(id)/open", .ok(have: []))
        uploads.onReply?("\(id)/1", .ok(have: [1]))
        try sender.send(drafts(1), text: "", at: date)
        XCTAssertEqual(try store.formBatches().map(\.id), [id, "2026-01-02-030406"])
    }

    func test_sendThatFails_leavesTheClipsWhereTheyWere() throws {
        let sender = makeSender()
        let chosen = try drafts(2)
        func there(_ draft: ClipDraft) -> Bool { FileManager.default.fileExists(atPath: draft.url.path) }
        try sql("CREATE TRIGGER full BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'full'); END")
        XCTAssertThrowsError(try sender.send(chosen, text: "", at: date))
        XCTAssertEqual(chosen.map(there), [true, true])
        XCTAssertFalse(path(""))
        try sql("DROP TRIGGER full")
        try sender.send(chosen, text: "", at: date)         // pressing send again works
        XCTAssertTrue(path("2.mov"))

        let more = try drafts(2)
        try FileManager.default.removeItem(at: more[0].url)     // the second in the order of filming
        XCTAssertThrowsError(try sender.send(more, text: "", at: date))
        XCTAssertTrue(there(more[1]))
    }

    func test_originalStays_whileTheRowSaysSo() async throws {
        let db = db!, small = small
        let sender = makeSender { _, target in
            try Data("small".utf8).write(to: target)
            try await db.write { try $0.execute(sql: "CREATE TRIGGER full BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'full'); END") }
            return small
        }
        sender.cameToFront()
        try sender.send(drafts(1), text: "", at: date)
        await until("handed over") { self.uploads.started.count == 2 }
        XCTAssertTrue(path("1.mov"))
    }

    func test_encoderTakenAway_isNoFailedAttempt_andDoesNotSpin() async throws {
        var calls = 0
        let small = small
        let sender = makeSender { _, target in
            calls += 1
            if calls <= 2 { throw AVError(.operationInterrupted) }
            try Data("small".utf8).write(to: target)
            return small
        }
        sender.cameToFront()
        try sender.send(drafts(1), text: "", at: date)
        await until("tried") { calls == 1 }
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(calls, 1, "waits for the next return to the front")
        XCTAssertEqual(batch?.clips[0].tries, 0)
        XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
        sender.cameToFront()
        await until("tried again") { calls == 2 }
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(calls, 2)
        XCTAssertEqual(batch?.clips[0].state, .original)
        try sender.send(drafts(1), text: "", at: date)      // the owner does something: go on
        await until("handed over") { self.uploads.started.count == 4 }
    }

    /// The app went to the back and came again before the old attempt said how it ended.
    func test_interruptionReportedAfterTheAppIsBack_doesNotStopTheWork() async throws {
        var calls = 0, release = false
        let small = small
        let sender = makeSender { _, target in
            calls += 1
            if calls == 1 {
                while !release { await Task.yield() }
                throw AVError(.operationInterrupted)
            }
            try Data("small".utf8).write(to: target)
            return small
        }
        sender.cameToFront()
        try sender.send(drafts(1), text: "", at: date)
        await until("tried") { calls == 1 }
        sender.wentToBack()
        sender.cameToFront()
        release = true
        await until("tried again") { calls == 2 }
        await until("handed over") { self.uploads.started.count == 2 }
    }

    func test_noTokenAtALaterAttempt_cancelsWhatIsUnderWay() async throws {
        for gone in [nil, ""] as [String?] {
            uploads = Uploads()
            var secret: String? = "t"
            let small = small
            let sender = FormSender(store: store, files: files, uploads: uploads, convert: { _, target in
                try Data("small".utf8).write(to: target)
                return small
            }, token: { secret })
            sender.cameToFront()
            let batches = try store.formBatches().count
            try sender.send(drafts(1), text: "", at: date)
            await until("handed over") { self.uploads.started.count >= 2 }
            let name = try store.formBatches()[batches].id
            secret = gone
            uploads.onReply?("\(name)/1", .status(502))
            XCTAssertEqual(uploads.cancelled, [name])
            XCTAssertEqual(try store.formBatches()[batches].problem, .token)
            XCTAssertTrue(try store.deleteMessage(id: "form-\(name)"))
        }
    }

    func test_retry_makesSmallWhatNeverGotSmall() async throws {
        var calls = 0
        let small = small
        let sender = makeSender { _, target in
            calls += 1
            if calls <= 2 { throw Broken() }
            try Data("small".utf8).write(to: target)
            return small
        }
        sender.cameToFront()
        try sender.send(drafts(1), text: "", at: date)
        await until("given up") { self.batch?.clips[0].state == .failed }
        sender.retry(id)
        await until("handed over") { self.uploads.started.count == 2 }
    }

    func test_restart_asksOnlyAboutOpenedBatches() async throws {
        let first = makeSender()
        first.cameToFront()
        try first.send(drafts(1), text: "", at: date)
        await until("handed over") { self.uploads.started.count == 2 }
        uploads = Uploads()
        await makeSender().resume()
        XCTAssertEqual(uploads.asked, 0)
        XCTAssertEqual(uploads.names, ["\(id)/open", "\(id)/1"])
    }

    func test_follow_takesTheNewsOfTheAppAndTheNetwork() async throws {
        var calls = 0
        let small = small
        let sender = makeSender { _, target in
            calls += 1
            if calls == 1 { try await Task.sleep(for: .seconds(60)) }
            try Data("small".utf8).write(to: target)
            return small
        }
        sender.follow()
        try sender.send(drafts(1), text: "", at: date)
        NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        await until("started") { calls == 1 }
        NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        await until("stopped") { !UIApplication.shared.isIdleTimerDisabled }
        NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        await until("handed over") { self.uploads.started.count == 2 }
        sender.network(up: false)
        NotificationCenter.default.post(name: ConnectivityMonitor.changed, object: nil)     // the simulator is online
        await until("online again") { self.batch?.line.text.hasPrefix("Отправляю") == true }
    }

    func test_screen_staysOnWhileAnybodyNeedsIt() {
        ScreenAwake.set(true, for: "workout")
        ScreenAwake.set(true, for: "clips")
        ScreenAwake.set(false, for: "clips")
        XCTAssertTrue(UIApplication.shared.isIdleTimerDisabled)
        ScreenAwake.set(false, for: "workout")
        XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
    }

    // MARK: – A clip that ends the process

    private final class Calls { var names: [String] = [] }

    /// Never returns for the named clip: the app died while it was made small.
    private func dies(on name: String, _ calls: Calls) -> FormSender.Convert {
        { original, small in
            calls.names.append(original.lastPathComponent)
            if original.lastPathComponent == name { try await Task.sleep(for: .seconds(600)) }
            try Data("small".utf8).write(to: small)
            return ClipConverter.Small(sha256: "s", bytes: 5)
        }
    }

    /// The first life of the app: the batch is sent and the named clip is in work when it ends.
    private func firstLife(of clips: Int, dyingOn name: String) async throws {
        let calls = Calls(), sender = makeSender(convert: dies(on: name, calls))
        sender.cameToFront()
        try sender.send(drafts(clips), text: "", at: date)
        await until("in work") { calls.names.contains(name) }
    }

    func test_theAttemptIsStored_beforeTheConversionBegins() async throws {
        try await firstLife(of: 1, dyingOn: "1.mov")
        XCTAssertEqual(batch?.clips[0].converting, true)
    }

    func test_afterADeath_nothingBeginsAtOnce_thenTheClipIsTriedOnceMore() async throws {
        try await firstLife(of: 2, dyingOn: "1.mov")
        let calls = Calls(), sender = makeSender(settle: .milliseconds(400), convert: dies(on: "none", calls))
        XCTAssertEqual(batch?.clips[0].deaths, 1, "counted before anything else can start")
        sender.cameToFront()
        await sender.resume()
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(calls.names, [], "nor another clip: the fault may not be the file's")
        XCTAssertEqual(batch?.clips[0].deaths, 1, "asking the system does not wipe the count")
        await until("then in their order") { calls.names == ["1.mov", "2.mov"] }
        await until("small") { self.batch?.clips[1].state != .original }
        XCTAssertNil(batch?.clips[0].converting)
        XCTAssertEqual(batch?.clips[0].deaths, 1, "kept, or a fault that comes and goes takes one death for each clip")
    }

    /// One life of the app that ends while the named clip is made small.
    private func life(dyingOn name: String) async {
        let calls = Calls(), sender = makeSender(convert: dies(on: name, calls))
        sender.cameToFront()
        await until("in work \(name)") { calls.names.contains(name) }
    }

    func test_aFaultThatHitsEveryClip_endsAfterThreeDeaths() async throws {
        try await firstLife(of: 4, dyingOn: "1.mov")
        await life(dyingOn: "1.mov")
        await life(dyingOn: "2.mov")
        let calls = Calls(), sender = makeSender(convert: dies(on: "none", calls))
        sender.cameToFront()
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(calls.names, [])
        XCTAssertEqual(batch?.clips.map(\.state), [.failed, .failed, .failed, .failed])
        XCTAssertEqual(batch?.line, FormBatch.Line(text: "Не отправлено 4.", retry: true))
    }

    func test_whenTheDeadClipIsGivenUp_theHealthyOnesStillWait() async throws {
        try await firstLife(of: 2, dyingOn: "1.mov")
        await life(dyingOn: "1.mov")
        let calls = Calls(), sender = makeSender(settle: .seconds(60), convert: dies(on: "none", calls))
        sender.cameToFront()
        await sender.resume()
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(batch?.clips.map(\.state), [.failed, .original])
        XCTAssertEqual(calls.names, [])
    }

    func test_aFinishedBatchThatHadADeath_holdsNothingBack() async throws {
        let sender = makeSender()
        try sender.send(drafts(1), text: "", at: date)
        var done = try XCTUnwrap(batch)
        done.clips[0].deaths = 1
        done.clips[0].state = .sent
        _ = try store.saveFormBatch(done)
        let calls = Calls(), next = makeSender(settle: .seconds(60), convert: dies(on: "none", calls))
        try next.send(drafts(1), text: "", at: date)
        next.cameToFront()
        await until("at once") { calls.names == ["1.mov"] }
    }

    func test_deathsInTwoBatches_giveUpWhatWaitsInBoth() throws {
        let sender = makeSender()           // not in front: nothing is made small
        try sender.send(drafts(2), text: "", at: date)
        try sender.send(drafts(2), text: "", at: date)
        var both = try store.formBatches()
        both[0].clips[0].deaths = 1
        both[1].clips[0].converting = true
        for one in both { _ = try store.saveFormBatch(one) }
        _ = makeSender()
        XCTAssertEqual(try store.formBatches().flatMap(\.clips).map(\.state), [.failed, .failed, .failed, .failed])
    }

    func test_anOldDeadClip_aloneGivesNothingUp() throws {
        let sender = makeSender()
        try sender.send(drafts(2), text: "", at: date)
        try sender.send(drafts(2), text: "", at: date)
        var both = try store.formBatches()
        both[0].clips[0].deaths = 1
        both[0].clips[1].deaths = 1
        for one in both { _ = try store.saveFormBatch(one) }
        _ = makeSender()                    // no mark found: the app has not died again
        XCTAssertEqual(try store.formBatches().flatMap(\.clips).map(\.state), [.original, .original, .original, .original])
    }

    func test_noConversionWithoutTheMarkOnDisk() async throws {
        let calls = Calls(), sender = makeSender(convert: dies(on: "none", calls))
        try sender.send(drafts(1), text: "", at: date)
        try await db.write { try $0.execute(sql: "CREATE TRIGGER full BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'full'); END") }
        sender.cameToFront()
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(calls.names, [])
        XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
        try await db.write { try $0.execute(sql: "DROP TRIGGER full") }
        sender.cameToFront()
        await until("once it can be written down") { calls.names == ["1.mov"] }
    }

    func test_aBatchWhoseRowIsGone_doesNotHoldTheNext() async throws {
        // With no wait, its end would call for the next batch by itself.
        let calls = Calls(), sender = makeSender(settle: .seconds(60), convert: dies(on: "none", calls))
        try sender.send(drafts(1), text: "", at: date)
        try sender.send(drafts(2), text: "", at: date)
        let first = try XCTUnwrap(try store.formBatches().map(\.rowId).sorted().first)
        try await db.write { try $0.execute(sql: "DELETE FROM messages WHERE id = ?", arguments: [first]) }
        sender.cameToFront()
        await until("the next one") { calls.names == ["1.mov", "2.mov"] }
    }

    func test_leavingTheFront_startsTheWaitAnew() async throws {
        try await firstLife(of: 1, dyingOn: "1.mov")
        let calls = Calls(), sender = makeSender(settle: .milliseconds(500), convert: dies(on: "none", calls))
        sender.cameToFront()
        sender.wentToBack()
        try await Task.sleep(for: .milliseconds(800))
        sender.cameToFront()
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(calls.names, [], "the time away does not count")
        await until("after the wait") { calls.names == ["1.mov"] }
    }

    func test_beingTerminated_isLeavingTheFront() async throws {
        let calls = Calls(), sender = makeSender(convert: dies(on: "1.mov", calls))
        sender.follow()
        sender.cameToFront()
        try sender.send(drafts(1), text: "", at: date)
        await until("in work") { calls.names == ["1.mov"] }
        NotificationCenter.default.post(name: UIApplication.willTerminateNotification, object: nil)
        XCTAssertNil(batch?.clips[0].converting)
    }

    func test_afterASecondDeath_theClipFails_andRetryStartsTheCountAnew() async throws {
        try await firstLife(of: 2, dyingOn: "1.mov")
        let second = Calls(), again = makeSender(convert: dies(on: "1.mov", second))
        again.cameToFront()
        await until("tried once more") { second.names.contains("1.mov") }

        let third = Calls(), sender = makeSender(convert: dies(on: "none", third))
        sender.cameToFront()
        await sender.resume()
        XCTAssertEqual(batch?.clips[0].state, .failed)
        await until("the other one is sent") { self.uploads.names.contains("\(self.id)/2") }
        XCTAssertEqual(third.names, ["2.mov"], "the clip it died on twice is left alone")
        uploads.onReply?("\(id)/open", .ok(have: []))
        uploads.onReply?("\(id)/2", .ok(have: [2]))
        XCTAssertEqual(batch?.line, FormBatch.Line(text: "Не отправлено 1.", retry: true))
        sender.retry(id)
        await until("at once") { third.names == ["2.mov", "1.mov"] }
    }

    func test_retry_startsTheCountAnew() async throws {
        try await firstLife(of: 1, dyingOn: "1.mov")
        await life(dyingOn: "1.mov")
        let calls = Calls(), sender = makeSender(convert: dies(on: "1.mov", calls))
        XCTAssertEqual(batch?.clips[0].state, .failed)
        sender.cameToFront()
        sender.retry(id)
        await until("in work again") { calls.names == ["1.mov"] }
        _ = makeSender()
        XCTAssertEqual(batch?.clips[0].deaths, 1)
        XCTAssertEqual(batch?.clips[0].state, .original)
    }

    /// A swipe away or an end in the background: the app has left the front first.
    func test_leavingTheFront_takesTheMarkBack_atOnce() async throws {
        let calls = Calls(), sender = makeSender(convert: dies(on: "1.mov", calls))
        sender.cameToFront()
        try sender.send(drafts(1), text: "", at: date)
        await until("in work") { calls.names == ["1.mov"] }
        sender.wentToBack()
        XCTAssertNil(batch?.clips[0].converting, "no waiting: the process may end right here")
        let next = Calls(), restarted = makeSender(settle: .seconds(60), convert: dies(on: "none", next))
        restarted.cameToFront()
        await until("no suspect") { next.names == ["1.mov"] }
        XCTAssertNil(batch?.clips[0].deaths)
    }

    func test_anOrderlyFailure_leavesNoMark() async throws {
        let sender = makeSender { _, _ in throw Broken() }
        sender.cameToFront()
        try sender.send(drafts(1), text: "", at: date)
        await until("given up") { self.batch?.clips[0].state == .failed }
        XCTAssertNil(batch?.clips[0].converting)
        XCTAssertNil(batch?.clips[0].deaths)
    }

    func test_aRowOfTheEarlierBuild_isRead() throws {
        let old = #"{"n":1,"shotAt":0,"duration":10,"file":"1.mov","state":"original","tries":0}"#
        let clip = try JSONDecoder().decode(FormBatch.Clip.self, from: Data(old.utf8))
        XCTAssertNil(clip.converting)
        XCTAssertNil(clip.deaths)
    }
}
