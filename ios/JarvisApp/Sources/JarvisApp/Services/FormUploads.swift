import Foundation

/// The three requests of the host (`/ios/form/…`). Pure: a test reads them without a network.
enum FormRequest {
    static func open(token: String) -> URLRequest? {
        guard let url = ServerConfig.httpURL(path: "ios/form/batch") else { return nil }
        return post(url, type: "application/json", token: token)
    }

    static func openBody(_ batch: FormBatch) throws -> Data {
        try JSONSerialization.data(withJSONObject: ["batch": batch.id, "of": batch.clips.count, "text": batch.text],
                                   options: .sortedKeys)
    }

    static func clip(_ clip: FormBatch.Clip, of batch: String, token: String) -> URLRequest? {
        guard let sha = clip.sha256, let url = ServerConfig.httpURL(path: "ios/form/clip", queryItems: [
            URLQueryItem(name: "batch", value: batch),
            URLQueryItem(name: "n", value: String(clip.n)),
            URLQueryItem(name: "shot_at", value: clip.shotAt.formatted(.iso8601)),
            URLQueryItem(name: "duration", value: String(format: "%.1f", clip.duration)),
            URLQueryItem(name: "sha256", value: sha),
        ]) else { return nil }
        return post(url, type: "video/mp4", token: token)
    }

    static func have(_ batch: String, token: String) -> URLRequest? {
        guard let url = ServerConfig.httpURL(path: "ios/form/batch", queryItems: [
            URLQueryItem(name: "batch", value: batch),
        ]) else { return nil }
        var req = URLRequest(url: url)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.timeoutInterval = 15
        return req
    }

    static func reply(status: Int, body: Data) -> FormBatch.Reply {
        struct Answer: Decodable { let have: [Int]? }
        guard status == 200 else { return .status(status) }
        return .ok(have: (try? JSONDecoder().decode(Answer.self, from: body))?.have)
    }

    private static func post(_ url: URL, type: String, token: String) -> URLRequest {
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue(type, forHTTPHeaderField: "Content-Type")
        return req
    }
}

/// What `FormSender` needs of the system. Tests put a stub here.
@MainActor
protocol FormUploads: AnyObject {
    /// (name of the upload, answer). Also called for uploads that ended while the app was not running.
    var onReply: ((String, FormBatch.Reply) -> Void)? { get set }
    func start(_ request: URLRequest, file: URL, name: String, after pause: TimeInterval)
    func running() async -> Set<String>
    func cancel(batch id: String)
    func ask(_ request: URLRequest) async -> FormBatch.Reply
}

/// Uploads that go on when the app is in the background or was ended by the system.
/// The request with its headers is kept by the system, so the token is the one of the moment of sending.
@MainActor
final class FormSession: NSObject, FormUploads, URLSessionDataDelegate {
    /// One for the whole process: the system allows one session to a name.
    static let system = FormSession()

    var onReply: ((String, FormBatch.Reply) -> Void)?
    private var whenDrained: [() -> Void] = []
    private var drained = false     // the news ended and nobody was waiting yet
    private let grace: Duration     // how long such an end is taken for the one still to come
    private var bodies: [Int: Data] = [:]
    private(set) var session: URLSession!    // read by tests

    nonisolated static var background: URLSessionConfiguration {
        let c = URLSessionConfiguration.background(withIdentifier: "dev.vasechko.jarvis.form-clips")
        c.isDiscretionary = false           // now, not when the phone is on a charger
        c.sessionSendsLaunchEvents = true
        // In turn: the batch is opened before its first clip. That holds over HTTP/1.1 only (HTTP/2 puts all
        // requests on the one connection), and that is why the proxy has no http2 for the app's host.
        c.httpMaximumConnectionsPerHost = 1
        return c
    }

    init(_ configuration: URLSessionConfiguration = FormSession.background, grace: Duration = .seconds(2)) {
        self.grace = grace
        super.init()
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: .main)
    }

    func start(_ request: URLRequest, file: URL, name: String, after pause: TimeInterval) {
        let task = session.uploadTask(with: request, fromFile: file)
        task.taskDescription = name
        if pause > 0 { task.earliestBeginDate = Date(timeIntervalSinceNow: pause) }
        task.resume()
    }

    func running() async -> Set<String> {
        Set(await session.allTasks.filter { $0.state == .running }.compactMap(\.taskDescription))
    }

    func cancel(batch id: String) {
        session.getAllTasks { tasks in
            for task in tasks where task.taskDescription?.hasPrefix(id + "/") == true { task.cancel() }
        }
    }

    func ask(_ request: URLRequest) async -> FormBatch.Reply {
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              let http = response as? HTTPURLResponse else { return .noAnswer }
        return FormRequest.reply(status: http.statusCode, body: data)
    }

    /// The system woke the app for this session; `done` is called when all its news are handled.
    func woken(done: @escaping () -> Void) {
        whenDrained.append(done)
        guard drained else { return }
        // The end already seen may be of older news than those the app is woken for. Wait a moment:
        // if news arrive, their end answers; if none do, that end was the one.
        Task {
            try? await Task.sleep(for: grace)
            if drained, !whenDrained.isEmpty { answerSystem() }
        }
    }

    private func answerSystem() {
        let waiting = whenDrained
        whenDrained = []
        drained = false
        for done in waiting { done() }
    }

    // The delegate queue is the main one, see `init`.

    nonisolated func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        MainActor.assumeIsolated { bodies[dataTask.taskIdentifier, default: Data()].append(data) }
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        MainActor.assumeIsolated {
            drained = false     // more news, its end is still to come
            let body = bodies.removeValue(forKey: task.taskIdentifier) ?? Data()
            guard let name = task.taskDescription else { return }
            if let error = error as NSError? {
                // Cancelled by `cancel(batch:)`: no news. Cancelled by the system or by closing the app: it says why.
                if error.code == NSURLErrorCancelled, error.userInfo[NSURLErrorBackgroundTaskCancelledReasonKey] == nil { return }
                Log.warn(.outbox, "form \(name): \(error.domain) \(error.code)")
                onReply?(name, .noAnswer)
            } else {
                let status = (task.response as? HTTPURLResponse)?.statusCode ?? 0
                if status != 200 { Log.warn(.outbox, "form \(name): \(status) \(String(decoding: body.prefix(200), as: UTF8.self))") }
                onReply?(name, FormRequest.reply(status: status, body: body))
            }
        }
    }

    nonisolated func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        MainActor.assumeIsolated {
            if whenDrained.isEmpty { drained = true } else { answerSystem() }
        }
    }
}
