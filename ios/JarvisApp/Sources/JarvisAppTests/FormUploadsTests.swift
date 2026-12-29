import XCTest
@testable import Jarvis

@MainActor
final class FormUploadsTests: XCTestCase {
    private let clip = FormBatch.Clip(n: 3, shotAt: Date(timeIntervalSince1970: 1_767_323_045), duration: 31.72,
                                      file: "3.mov", sha256: "abc", state: .ready)

    override func tearDown() { HostStub.answer = nil }

    func test_open_isThePostOfTheContract() throws {
        let request = try XCTUnwrap(FormRequest.open(token: "t"))
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.path, "/ios/form/batch")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer t")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
        let batch = FormBatch(id: "2026-01-02-030405", text: "спина", clips: [clip])
        XCTAssertEqual(String(decoding: try FormRequest.openBody(batch), as: UTF8.self),
                       #"{"batch":"2026-01-02-030405","of":1,"text":"спина"}"#)
    }

    func test_clip_isThePostOfTheContract() throws {
        let request = try XCTUnwrap(FormRequest.clip(clip, of: "2026-01-02-030405", token: "t"))
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.path, "/ios/form/clip")
        XCTAssertEqual(request.url?.query, "batch=2026-01-02-030405&n=3&shot_at=2026-01-02T03:04:05Z&duration=31.7&sha256=abc")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "video/mp4")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer t")
    }

    func test_have_isTheGetOfTheContract() throws {
        let request = try XCTUnwrap(FormRequest.have("2026-01-02-030405", token: "t"))
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertEqual(request.url?.path, "/ios/form/batch")
        XCTAssertEqual(request.url?.query, "batch=2026-01-02-030405")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer t")
    }

    func test_reply() {
        XCTAssertEqual(FormRequest.reply(status: 200, body: Data(#"{"ok":true,"of":10,"have":[1,2]}"#.utf8)), .ok(have: [1, 2]))
        // No list is not an empty list.
        XCTAssertEqual(FormRequest.reply(status: 200, body: Data()), .ok(have: nil))
        XCTAssertEqual(FormRequest.reply(status: 200, body: Data("<html>".utf8)), .ok(have: nil))
        XCTAssertEqual(FormRequest.reply(status: 200, body: Data(#"{"ok":true,"have":[]}"#.utf8)), .ok(have: []))
        XCTAssertEqual(FormRequest.reply(status: 422, body: Data(#"{"error":"checksum"}"#.utf8)), .status(422))
    }

    func test_session_sendsTheFile_andNamesTheAnswer() async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data("clip".utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        HostStub.answer = { _ in (200, Data(#"{"ok":true,"of":1,"have":[3]}"#.utf8)) }
        let session = FormSession(HostStub.configuration)
        let answered = expectation(description: "answer")
        session.onReply = { name, reply in
            XCTAssertEqual(name, "2026-01-02-030405/3")
            XCTAssertEqual(reply, .ok(have: [3]))
            answered.fulfill()
        }
        session.start(try XCTUnwrap(FormRequest.clip(clip, of: "2026-01-02-030405", token: "t")),
                      file: file, name: "2026-01-02-030405/3", after: 0)
        await fulfillment(of: [answered], timeout: 5)
        let running = await session.running()
        XCTAssertEqual(running, [])
    }

    func test_session_cancelledByUs_isNoNews() async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data("clip".utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let session = FormSession(HostStub.configuration)     // no answer set: the host is silent
        let silence = expectation(description: "no answer")
        silence.isInverted = true
        session.onReply = { _, _ in silence.fulfill() }
        session.start(try XCTUnwrap(FormRequest.open(token: "t")), file: file, name: "2026-01-02-030405/open", after: 0)
        let running = await session.running()
        XCTAssertEqual(running, ["2026-01-02-030405/open"])
        session.cancel(batch: "2026-01-02-030405")
        await fulfillment(of: [silence], timeout: 0.5)
        let left = await session.running()
        XCTAssertEqual(left, [])
    }

    func test_backgroundSession_sendsNow_andWakesTheApp() {
        let c = FormSession.background
        XCTAssertFalse(c.isDiscretionary)
        XCTAssertTrue(c.sessionSendsLaunchEvents)
        XCTAssertNotNil(c.identifier)
        XCTAssertEqual(c.httpMaximumConnectionsPerHost, 1)
    }

    /// A task that is never started, to hand to the delegate methods.
    private func task(of session: FormSession, name: String) -> URLSessionUploadTask {
        let task = session.session.uploadTask(with: URLRequest(url: URL(string: "https://example.invalid")!), from: Data())
        task.taskDescription = name
        return task
    }

    func test_session_answersTheSystemOnce_inEitherOrder() async throws {
        let session = FormSession(HostStub.configuration, grace: .milliseconds(50))
        let newsEnd = { session.urlSessionDidFinishEvents(forBackgroundURLSession: .shared) }
        var early = 0, late = 0, next = 0
        newsEnd()                                   // the news end before the app hands over
        session.woken { early += 1 }
        // Not at once: the news seen to end may be older than what the system woke the app for.
        XCTAssertEqual(early, 0)
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(early, 1)
        session.woken { late += 1 }
        session.woken { late += 1 }
        XCTAssertEqual(late, 0)
        newsEnd()
        newsEnd()
        XCTAssertEqual([early, late], [1, 2])
        // Something new arrives: the end seen before says nothing about it.
        session.urlSession(session.session, task: task(of: session, name: "b/1"), didCompleteWithError: nil)
        session.woken { next += 1 }
        XCTAssertEqual(next, 0)
        newsEnd()
        XCTAssertEqual(next, 1)
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual([early, late, next], [1, 2, 1], "nobody twice")
    }

    func test_session_newsAfterAnOldEnd_areAwaited() async throws {
        let session = FormSession(HostStub.configuration, grace: .milliseconds(50))
        let newsEnd = { session.urlSessionDidFinishEvents(forBackgroundURLSession: .shared) }
        var done = 0
        newsEnd()                                   // of an ordinary start, nobody waited
        session.woken { done += 1 }                 // hours later
        session.urlSession(session.session, task: task(of: session, name: "b/1"), didCompleteWithError: nil)
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(done, 0, "their end is still to come")
        newsEnd()
        XCTAssertEqual(done, 1)
    }

    /// The grace of a wake-up that was answered meanwhile must not eat the end that came after it.
    func test_session_theGraceOfAnAnsweredWakeUp_leavesTheNextEndAlone() async throws {
        let session = FormSession(HostStub.configuration, grace: .milliseconds(50))
        let newsEnd = { session.urlSessionDidFinishEvents(forBackgroundURLSession: .shared) }
        var first = 0, second = 0
        newsEnd()                                   // an old end
        session.woken { first += 1 }                // its grace starts
        newsEnd()                                   // answers it
        XCTAssertEqual(first, 1)
        newsEnd()                                   // the news of the next wake-up, before its handler
        try await Task.sleep(for: .milliseconds(200))
        session.woken { second += 1 }
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(second, 1)
    }

    func test_session_saysWhatEndedBadly_butNotWhatWeCancelled() {
        let session = FormSession(HostStub.configuration)
        var replies: [FormBatch.Reply] = []
        session.onReply = { _, reply in replies.append(reply) }
        let task = task(of: session, name: "b/1")
        func end(_ code: Int, _ info: [String: Any] = [:]) {
            session.urlSession(session.session, task: task, didCompleteWithError:
                NSError(domain: NSURLErrorDomain, code: code, userInfo: info))
        }
        end(NSURLErrorCancelled)
        XCTAssertEqual(replies, [])
        end(NSURLErrorCancelled, [NSURLErrorBackgroundTaskCancelledReasonKey: 0])     // the system, not we
        end(NSURLErrorTimedOut)
        XCTAssertEqual(replies, [.noAnswer, .noAnswer])
    }

    func test_session_keepsThePause_andCountsOnlyWhatRuns() async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data("clip".utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let session = FormSession(HostStub.configuration)     // the host is silent
        session.start(try XCTUnwrap(FormRequest.open(token: "t")), file: file, name: "b/open", after: 60)
        let started = await session.session.allTasks
        XCTAssertEqual(try XCTUnwrap(started.first?.earliestBeginDate).timeIntervalSinceNow, 60, accuracy: 5)
        _ = task(of: session, name: "b/1")          // made, not running
        let running = await session.running()
        XCTAssertEqual(running, ["b/open"])
        session.session.invalidateAndCancel()
    }
}

/// Answers in place of the host, inside the process.
final class HostStub: URLProtocol {
    nonisolated(unsafe) static var answer: ((URLRequest) -> (Int, Data))?

    static var configuration: URLSessionConfiguration {
        let c = URLSessionConfiguration.ephemeral
        c.protocolClasses = [HostStub.self]
        return c
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        guard let (status, body) = Self.answer?(request) else { return }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!,
                            cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }
}
