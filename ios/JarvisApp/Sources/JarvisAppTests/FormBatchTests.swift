import XCTest
@testable import Jarvis

/// The state of a batch of clips: what the owner reads, what goes out next, what a restart changes.
final class FormBatchTests: XCTestCase {

    private func batch(_ states: FormBatch.Clip.State...) -> FormBatch {
        FormBatch(id: "2026-01-02-030405", text: "", clips: states.enumerated().map { i, state in
            FormBatch.Clip(n: i + 1, shotAt: Date(timeIntervalSince1970: Double(i)), duration: 10, file: "\(i + 1).mov",
                           sha256: state == .original ? nil : "s\(i + 1)", state: state)
        })
    }

    // MARK: names

    func test_name_isLocalTimeInTheShapeTheHostTakes() {
        let zone = TimeZone(identifier: "Asia/Colombo")!
        let name = FormBatch.name(at: Date(timeIntervalSince1970: 1_767_225_599), in: zone) // 2025-12-31 23:59:59 UTC
        XCTAssertEqual(name, "2026-01-01-052959")
        XCTAssertNotNil(name.range(of: #"^\d{4}-\d{2}-\d{2}-\d{6}$"#, options: .regularExpression))
    }

    func test_rowId_leadsBackToTheBatch() {
        XCTAssertEqual(FormBatch.id(ofRow: batch(.original).rowId), "2026-01-02-030405")
        XCTAssertNil(FormBatch.id(ofRow: UUID().uuidString))
    }

    func test_text_isCutToWhatTheHostTakes() {
        XCTAssertEqual(FormBatch.cut("  спина \n"), "спина")
        XCTAssertEqual(FormBatch.cut(String(repeating: "я", count: 5000)).utf16.count, 4000)
    }

    // MARK: the line

    func test_line_saysWhatIsGoingOn() {
        XCTAssertEqual(batch(.ready, .original, .original).line.text, "Сжимаю: 1 из 3. Не закрывай приложение")
        XCTAssertEqual(batch(.sent, .sending, .ready).line.text, "Отправляю: 1 из 3. Экран можно погасить")
        XCTAssertEqual(batch(.sent, .sent).line, FormBatch.Line(text: "Отправлено"))
        XCTAssertEqual(batch(.sent, .failed, .failed).line, FormBatch.Line(text: "Не отправлено 2.", retry: true))
    }

    func test_line_withoutNetwork_doesNotPromiseSending() {
        var b = batch(.sent, .sending)
        b.offline = true
        XCTAssertEqual(b.line.text, "Нет сети. Отправлено 1 из 2, продолжу, когда появится")
        var small = batch(.original)
        small.offline = true
        XCTAssertEqual(small.line.text, "Сжимаю: 0 из 1. Не закрывай приложение")
    }

    func test_progress_isThereOnlyWhileSomethingIsOnTheWay() {
        XCTAssertEqual(batch(.ready, .original).progress, 0.5)
        XCTAssertEqual(batch(.sent, .sending, .ready, .ready).progress, 0.25)
        XCTAssertNil(batch(.sent, .sent).progress)
        XCTAssertNil(batch(.sent, .failed).progress)
    }

    // MARK: sending

    func test_nothingGoesOutBeforeAllAreSmall() {
        var b = batch(.ready, .original)
        XCTAssertFalse(b.mustOpen)
        XCTAssertTrue(b.toSend.isEmpty)
        b.shrunk(2, sha256: "s2")
        XCTAssertTrue(b.mustOpen)
        XCTAssertEqual(b.toSend.map(\.n), [1, 2])
    }

    func test_aClipThatCannotBeMadeSmall_isGivenUpAfterTwoAttempts_andDoesNotHoldTheOthers() {
        var b = batch(.ready, .original)
        b.notShrunk(2)
        XCTAssertEqual(b.nextOriginal?.n, 2)
        b.notShrunk(2)
        XCTAssertNil(b.nextOriginal)
        XCTAssertEqual(b.toSend.map(\.n), [1])
    }

    func test_openAnswer_marksWhatTheHostHasAlready() {
        var b = batch(.sending, .sending)
        b.opening = true
        XCTAssertEqual(b.gotOpen(.ok(have: [2])), .nothing)
        XCTAssertTrue(b.opened)
        XCTAssertEqual(b.clips.map(\.state), [.sending, .sent])
    }

    func test_oldHost_saysSo_andStops() {
        var b = batch(.sending, .sending)
        b.opening = true
        XCTAssertEqual(b.gotOpen(.status(404)), .stop)
        XCTAssertEqual(b.line, FormBatch.Line(text: "Сервер пока не принимает видео.", retry: true))
        XCTAssertNil(b.progress)
        XCTAssertTrue(b.toSend.isEmpty)
        // The clips that were on the way get their 404 too. It changes nothing.
        XCTAssertEqual(b.gotClip(1, .status(404)), .nothing)
        XCTAssertEqual(b.problem, .oldServer)
    }

    func test_401_and403_stopAndSayWhy() {
        var b = batch(.sending, .ready)
        b.opened = true
        XCTAssertEqual(b.gotClip(1, .status(401)), .stop)
        XCTAssertEqual(b.line.text, "Сервер не принял токен, проверь его в настройках.")
        XCTAssertEqual(b.clips.map(\.state), [.ready, .ready])
        var c = batch(.sending)
        c.opening = true
        XCTAssertEqual(c.gotOpen(.status(403)), .stop)
        XCTAssertEqual(c.problem, .noPayne)
    }

    func test_networkErrors_5xx_and422_areTriedAgain_thenShown() {
        for reply in [FormBatch.Reply.noAnswer, .status(500), .status(422)] {
            var b = batch(.sending)
            b.opened = true
            XCTAssertEqual(b.gotClip(1, reply), .send(after: 10))
            b.handedOver(1)
            XCTAssertEqual(b.gotClip(1, reply), .send(after: 60))
            b.handedOver(1)
            XCTAssertEqual(b.gotClip(1, reply), .nothing)
            XCTAssertEqual(b.line, FormBatch.Line(text: "Не отправлено 1.", retry: true))
        }
    }

    func test_507_stopsAtTheFirstAnswer() {
        var b = batch(.sending, .sending)
        b.opened = true
        XCTAssertEqual(b.gotClip(1, .status(507)), .stop)
        XCTAssertEqual(b.line, FormBatch.Line(text: "На сервере кончилось место, видео не отправлены.", retry: true))
        var c = batch(.sending)
        c.opening = true
        XCTAssertEqual(c.gotOpen(.status(507)), .stop)
        XCTAssertEqual(c.problem, .noSpace)
    }

    func test_408_isLikeNoAnswer() {
        var b = batch(.sending)
        b.opened = true
        XCTAssertEqual(b.gotClip(1, .status(408)), .send(after: 10))
        var c = batch(.sending)
        c.opening = true
        XCTAssertEqual(c.gotOpen(.status(408)), .send(after: 10))
    }

    func test_413_and400_areShownAtOnce() {
        for code in [400, 413] {
            var b = batch(.sending, .sent)
            b.opened = true
            XCTAssertEqual(b.gotClip(1, .status(code)), .nothing)
            XCTAssertEqual(b.line.text, "Не отправлено 1.")
        }
    }

    func test_hostThatForgotTheBatch_getsItOpenedAgain() {
        var b = batch(.sending)
        b.opened = true
        XCTAssertEqual(b.gotClip(1, .status(404)), .send(after: 10))
        XCTAssertTrue(b.mustOpen)
        // A clip that came before its batch is only sent again: the opening is on the way.
        var early = batch(.sending)
        early.opening = true
        XCTAssertEqual(early.gotClip(1, .status(404)), .send(after: 10))
        XCTAssertFalse(early.mustOpen)
    }

    func test_aLateAnswerDoesNotUndoASentClip() {
        var b = batch(.sent)
        XCTAssertEqual(b.gotClip(1, .noAnswer), .nothing)
        XCTAssertTrue(b.isDone)
    }

    func test_openThatFailsThreeTimes_isShown() {
        var b = batch(.sending)
        for pause in [10.0, 60] {
            b.opening = true
            XCTAssertEqual(b.gotOpen(.noAnswer), .send(after: pause))
        }
        XCTAssertEqual(b.gotOpen(.noAnswer), .stop)
        XCTAssertEqual(b.line, FormBatch.Line(text: "Не отправлено 1.", retry: true))
    }

    // MARK: starting again

    func test_retry_takesUpOnlyWhatIsMissing() {
        var b = batch(.sent, .failed, .failed)
        b.clips[2].sha256 = nil         // this one was never made small
        b.opened = true
        b.retry()
        XCTAssertEqual(b.clips.map(\.state), [.sent, .ready, .original])
        XCTAssertEqual(b.nextOriginal?.n, 3)
    }

    func test_restart_believesTheSystemAboutWhatIsStillGoing() {
        var b = batch(.sending, .sending, .ready, .original)
        b.recover(running: ["2026-01-02-030405/1", "2026-01-02-030405/3", "2026-01-02-030406/2"])
        XCTAssertEqual(b.clips.map(\.state), [.sending, .ready, .sending, .original])
        XCTAssertFalse(b.opening)
    }

    func test_restart_asksTheHost() {
        var b = batch(.ready, .ready)
        b.opened = true
        b.gotHave(.ok(have: [1]))
        XCTAssertEqual(b.toSend.map(\.n), [2])
        b.gotHave(.status(404))
        XCTAssertTrue(b.mustOpen)
        b.gotHave(.noAnswer)
        XCTAssertEqual(b.toSend.map(\.n), [2])
    }

    // MARK: after the review

    /// The opening waits for its pause, a clip is refused: the cancel gives no answer for the opening.
    func test_retry_opensAgain_thoughTheOpeningWasNeverAnswered() {
        var b = batch(.sending)
        b.opening = true
        XCTAssertEqual(b.gotOpen(.status(502)), .send(after: 10))
        b.opening = true
        XCTAssertEqual(b.gotClip(1, .status(401)), .stop)
        b.retry()
        XCTAssertTrue(b.mustOpen)
    }

    func test_retry_takesUpAClipThatRecoverFoundUnderAStop() {
        var b = batch(.ready, .original)
        b.clips[1].sha256 = nil
        b.problem = .token
        b.recover(running: [b.name(ofClip: 1)])
        b.clips[1].state = .sending
        b.retry()
        XCTAssertEqual(b.clips.map(\.state), [.ready, .original])
    }

    func test_allSent_winsOverAProblem() {
        var b = batch(.sent, .sent)
        b.problem = .token
        XCTAssertEqual(b.line, FormBatch.Line(text: "Отправлено"))
    }

    func test_openAnswerWithAList_takesBackWhatTheHostDoesNotHave() {
        var b = batch(.sent, .sent, .sending)
        b.opening = true
        XCTAssertEqual(b.gotOpen(.ok(have: [2])), .send(after: 0))
        XCTAssertEqual(b.clips.map(\.state), [.ready, .sent, .sending])
    }

    func test_answerWithoutAList_changesNothing_andAClipCountsAsSent() {
        var b = batch(.sent, .sending)
        b.opening = true
        XCTAssertEqual(b.gotOpen(.ok(have: nil)), .nothing)
        XCTAssertTrue(b.opened)
        XCTAssertEqual(b.clips.map(\.state), [.sent, .sending])
        b.gotHave(.ok(have: nil))
        XCTAssertEqual(b.clips.map(\.state), [.sent, .sending])
        XCTAssertEqual(b.gotClip(2, .ok(have: nil)), .nothing)
        XCTAssertTrue(b.isDone)
    }

    func test_restart_forgetsTheTriesOfWhatIsNotSent() {
        var b = batch(.sending, .ready, .original, .sent)
        for i in b.clips.indices { b.clips[i].tries = 2 }
        b.recover(running: [])
        XCTAssertEqual(b.clips.map(\.tries), [0, 0, 0, 2])
    }

    func test_cut_neverCutsACharacter() {
        let start = String(repeating: "a", count: 3999)
        for last in ["👨‍👩‍👧", "🇬🇪", "e\u{301}", "👍🏽"] {
            XCTAssertEqual(FormBatch.cut(start + last + "tail"), start, last)
        }
        XCTAssertEqual(FormBatch.cut(start + "bc"), start + "b")
    }

    func test_cut_ofAHugeText_isQuick() {
        let text = String(repeating: "я", count: 80_000)
        let asked = Date()
        XCTAssertEqual(FormBatch.cut(text).utf16.count, 4000)
        XCTAssertLessThan(Date().timeIntervalSince(asked), 0.5)
    }

    // MARK: lines that nothing else notices

    func test_403_forAClip_stops() {
        var b = batch(.sending)
        b.opened = true
        XCTAssertEqual(b.gotClip(1, .status(403)), .stop)
        XCTAssertEqual(b.problem, .noPayne)
    }

    func test_openAnswer_endsTheOpening_clearsItsTries_andSends() {
        var b = batch(.ready)
        b.opening = true
        XCTAssertEqual(b.gotOpen(.noAnswer), .send(after: 10))
        XCTAssertFalse(b.opening)
        b.opening = true
        XCTAssertEqual(b.gotOpen(.ok(have: [])), .send(after: 0))
        XCTAssertFalse(b.opening)
        XCTAssertEqual(b.openTries, 0)
    }

    func test_afterAStop_anAnswerChangesNothing() {
        var b = batch(.sending)
        b.problem = .token
        let before = b
        XCTAssertEqual(b.gotClip(1, .noAnswer), .nothing)
        XCTAssertEqual(b, before)
        XCTAssertEqual(b.gotOpen(.ok(have: [1])), .nothing)
        XCTAssertFalse(b.opened)
    }

    func test_retry_clearsTheProblemAndAllTries() {
        var b = batch(.sending)
        b.problem = .refused
        b.openTries = 3
        b.clips[0].tries = 2
        b.retry()
        XCTAssertNil(b.problem)
        XCTAssertEqual(b.openTries, 0)
        XCTAssertEqual(b.clips[0].tries, 0)
    }

    func test_shrunk_clearsTheTries_andALostClipFails() {
        var b = batch(.original)
        b.notShrunk(1)
        b.shrunk(1, sha256: "s")
        XCTAssertEqual(b.clips[0].tries, 0)
        b.lost(1)
        XCTAssertEqual(b.clips[0].state, .failed)
    }

    func test_restart_keepsARunningOpening_andAStopHoldsTheWork() {
        var b = batch(.original)
        b.recover(running: [b.openName])
        XCTAssertTrue(b.opening)
        b.problem = .token
        XCTAssertNil(b.nextOriginal)
    }

    func test_json_roundTrip() throws {
        var b = batch(.sent, .failed)
        b.problem = .token
        XCTAssertEqual(try JSONDecoder().decode(FormBatch.self, from: JSONEncoder().encode(b)), b)
    }
}
