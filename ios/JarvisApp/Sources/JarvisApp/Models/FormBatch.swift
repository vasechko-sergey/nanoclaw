import Foundation

/// A batch of workout clips on its way to Payne: what is in it, how far it got and what comes next.
/// No files, no network, no UI. It is stored as JSON in the message row that shows it
/// (`messages.form_batch_json`), so the chat and a restarted app read the same thing.
struct FormBatch: Codable, Equatable {
    struct Clip: Codable, Equatable {
        /// original: to be made small. ready: small, to be sent. sending: the system has it.
        enum State: String, Codable { case original, ready, sending, sent, failed }

        let n: Int              // from 1, in the order of filming
        let shotAt: Date
        let duration: Double
        let file: String        // the original in the folder of the batch
        var thumb: String?      // sha256 of the thumbnail in ChatImageStore
        var sha256: String?     // of the small file, nil until there is one
        var state = State.original
        var tries = 0
        /// Set while the clip is being made small. Found at a start of the app: the app died in the front during it.
        var converting: Bool?
        /// How often it did. A success does not take it back.
        var deaths: Int?
    }

    /// Why nothing more is sent until the owner says so.
    enum Problem: String, Codable { case oldServer, token, noPayne, noSpace, refused }

    static let most = 15
    static let longestText = 4000
    static let mostTries = 3

    let id: String              // `batch` of the contract
    let text: String
    var clips: [Clip]
    var opened = false          // the host knows the batch
    var opening = false
    var openTries = 0
    var problem: Problem?
    var offline = false

    // MARK: – Names

    /// `YYYY-MM-DD-HHmmss`, local time of the phone, whatever calendar the phone is set to.
    static func name(at date: Date, in zone: TimeZone = .current) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = zone
        f.dateFormat = "yyyy-MM-dd-HHmmss"
        return f.string(from: date)
    }

    /// Longer than the host takes: cut. The host counts in UTF-16.
    static func cut(_ text: String) -> String {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard t.utf16.count > longestText else { return t }
        let limit = t.utf16.index(t.startIndex, offsetBy: longestText)
        return String(t[..<t.rangeOfComposedCharacterSequence(at: limit).lowerBound])
    }

    /// Row id in `messages`.
    var rowId: String { Self.rowPrefix + id }
    private static let rowPrefix = "form-"
    static func id(ofRow row: String) -> String? {
        row.hasPrefix(rowPrefix) ? String(row.dropFirst(rowPrefix.count)) : nil
    }

    /// Names of the uploads: `<batch>/open`, `<batch>/<n>`. The system keeps them over a restart of the app.
    var openName: String { "\(id)/open" }
    func name(ofClip n: Int) -> String { "\(id)/\(n)" }

    // MARK: – What the owner reads

    struct Line: Equatable {
        let text: String
        var retry = false
    }

    private func count(_ states: Clip.State...) -> Int { clips.filter { states.contains($0.state) }.count }

    var isDone: Bool { count(.sent) == clips.count }

    var line: Line {
        let all = clips.count, sent = count(.sent)
        if sent == all { return Line(text: "Отправлено") }     // whatever stopped it, it is all there
        switch problem {
        case .oldServer: return Line(text: "Сервер пока не принимает видео.", retry: true)
        case .token: return Line(text: "Сервер не принял токен, проверь его в настройках.", retry: true)
        case .noPayne: return Line(text: "На сервере у тебя нет Пейна, видео не отправлены.", retry: true)
        case .noSpace: return Line(text: "На сервере кончилось место, видео не отправлены.", retry: true)
        case .refused: return Line(text: "Не отправлено \(all - sent).", retry: true)
        case nil: break
        }
        if count(.original) > 0 { return Line(text: "Сжимаю: \(all - count(.original)) из \(all). Не закрывай приложение") }
        if count(.ready, .sending) > 0 {
            return offline
                ? Line(text: "Нет сети. Отправлено \(sent) из \(all), продолжу, когда появится")
                : Line(text: "Отправляю: \(sent) из \(all). Экран можно погасить")
        }
        return Line(text: "Не отправлено \(all - sent).", retry: true)
    }

    /// Share of the bar that is filled; nil when there is nothing to wait for.
    var progress: Double? {
        guard problem == nil, count(.original, .ready, .sending) > 0 else { return nil }
        let done = count(.original) > 0 ? clips.count - count(.original) : count(.sent)
        return Double(done) / Double(clips.count)
    }

    // MARK: – Making small

    var nextOriginal: Clip? { problem == nil ? clips.first { $0.state == .original } : nil }

    mutating func converting(_ n: Int, _ on: Bool) { if let i = index(n) { clips[i].converting = on ? true : nil } }

    /// At a start of the app: a mark still there means the app died, in the front, while it made this clip small.
    /// The second time, the clip is given up like one that cannot be read.
    /// True when there was one.
    mutating func foundMarks() -> Bool {
        var found = false
        for i in clips.indices where clips[i].converting == true {
            found = true
            clips[i].converting = nil
            guard clips[i].state == .original else { continue }
            clips[i].deaths = (clips[i].deaths ?? 0) + 1
            if clips[i].deaths! >= 2 { clips[i].state = .failed }
        }
        return found
    }

    /// The app died on more than one clip: it is not the file. What waits is given up until «Повторить».
    mutating func giveUp() {
        for i in clips.indices where clips[i].state == .original { clips[i].state = .failed }
    }

    mutating func shrunk(_ n: Int, sha256: String) {
        guard let i = index(n) else { return }
        clips[i].sha256 = sha256
        clips[i].converting = nil     // `deaths` stays: only «Повторить» clears it
        clips[i].tries = 0
        clips[i].state = .ready
    }

    /// Two attempts: a video that cannot be read does not become readable.
    mutating func notShrunk(_ n: Int) {
        guard let i = index(n) else { return }
        clips[i].tries += 1
        if clips[i].tries >= 2 { clips[i].state = .failed }
    }

    // MARK: – Sending

    /// Nothing goes out before all clips are small. The line then never has to say two things at once, and
    /// the host does not start its half hour of waiting for the rest while the phone still works on them.
    private var maySend: Bool { problem == nil && count(.original) == 0 && count(.ready, .sending) > 0 }
    var mustOpen: Bool { maySend && !opened && !opening }
    var toSend: [Clip] { maySend ? clips.filter { $0.state == .ready } : [] }

    mutating func handedOver(_ n: Int) { if let i = index(n) { clips[i].state = .sending } }
    /// The small file is not there (a phone restored from a backup).
    mutating func lost(_ n: Int) { if let i = index(n) { clips[i].state = .failed } }

    enum Reply: Equatable { case ok(have: [Int]?), status(Int), noAnswer }   // nil: the answer names no list
    enum Step: Equatable { case nothing, send(after: TimeInterval), stop }

    /// The host answered `POST /ios/form/batch`.
    mutating func gotOpen(_ reply: Reply) -> Step {
        opening = false
        guard problem == nil else { return .nothing }
        switch reply {
        case .ok(let have):
            opened = true
            openTries = 0
            if let have {
                mark(have)
                takeBack(notIn: have)
            }
            return toSend.isEmpty ? .nothing : .send(after: 0)
        case .status(404): return halt(.oldServer)  // this route never says 404 itself, so the host has no such route
        case .status(401): return halt(.token)
        case .status(403): return halt(.noPayne)
        case .status(507): return halt(.noSpace)    // room does not come back within a minute
        case .noAnswer, .status(408), .status(422), .status(500...):
            openTries += 1
            return openTries < Self.mostTries ? .send(after: Self.pause(openTries)) : halt(.refused)
        case .status: return halt(.refused)
        }
    }

    /// The host answered `POST /ios/form/clip`.
    mutating func gotClip(_ n: Int, _ reply: Reply) -> Step {
        guard let i = index(n) else { return .nothing }
        if case .ok = reply {
            clips[i].state = .sent
            return .nothing
        }
        guard problem == nil, clips[i].state == .sending else { return .nothing }
        switch reply {
        case .status(401): return halt(.token)
        case .status(403): return halt(.noPayne)
        case .status(404):  // the host does not know the batch (yet)
            if !opening { opened = false }
            return again(i)
        case .status(507): return halt(.noSpace)
        case .noAnswer, .status(408), .status(422), .status(500...): return again(i)
        default:
            clips[i].state = .failed
            return .nothing
        }
    }

    /// The host answered `GET /ios/form/batch`, asked once after a start of the app.
    mutating func gotHave(_ reply: Reply) {
        if case .ok(let have?) = reply { mark(have) }
        if reply == .status(404) { opened = false }
    }

    private mutating func mark(_ have: [Int]) {
        for i in clips.indices where have.contains(clips[i].n) { clips[i].state = .sent }
    }

    /// The host has forgotten what it had. The sender looks whether the small file is still there.
    private mutating func takeBack(notIn have: [Int]) {
        for i in clips.indices where clips[i].state == .sent && !have.contains(clips[i].n) {
            clips[i].state = .ready
            clips[i].tries = 0
        }
    }

    private mutating func again(_ i: Int) -> Step {
        clips[i].tries += 1
        let more = clips[i].tries < Self.mostTries
        clips[i].state = more ? .ready : .failed
        return more ? .send(after: Self.pause(clips[i].tries)) : .nothing
    }

    /// Everything not sent goes back to `ready`; what the system still has must be cancelled by the caller.
    mutating func halt(_ why: Problem) -> Step {
        problem = why
        for i in clips.indices where clips[i].state == .sending { clips[i].state = .ready }
        return .stop
    }

    private static func pause(_ tries: Int) -> TimeInterval { tries < 2 ? 10 : 60 }

    // MARK: – Starting again

    /// The owner tapped «Повторить».
    mutating func retry() {
        problem = nil
        openTries = 0
        opening = false     // a cancelled opening gives no answer
        for i in clips.indices where clips[i].state != .sent {
            clips[i].tries = 0
            clips[i].deaths = nil
            clips[i].state = clips[i].sha256 == nil ? .original : .ready
        }
    }

    /// The app was started anew: what the system no longer has is to be sent once more. The host takes a clip twice without harm.
    mutating func recover(running: Set<String>) {
        opening = running.contains(openName)
        // Closing the app ends every upload under way: that says nothing against the network or the host.
        for i in clips.indices where clips[i].state != .sent { clips[i].tries = 0 }
        for i in clips.indices where [.ready, .sending].contains(clips[i].state) {
            clips[i].state = running.contains(name(ofClip: clips[i].n)) ? .sending : .ready
        }
    }

    private func index(_ n: Int) -> Int? { clips.firstIndex { $0.n == n } }
}
