import AVFoundation
import UIKit

/// Brings batches of clips to the host: makes the clips small one by one while the app is in front,
/// then hands all of them to the system, which sends them without the app.
/// What comes next is decided by `FormBatch`; here are only the files, the calls and the order.
@MainActor
final class FormSender {
    typealias Convert = (_ original: URL, _ small: URL) async throws -> ClipConverter.Small

    private let store: ConversationStoreV2
    private let files: FormFiles
    private let uploads: FormUploads
    private let convert: Convert
    private let token: () -> String?
    private var batches: [String: FormBatch] = [:]  // the unfinished ones
    private var work: Task<Void, Never>?
    private var inFront = false
    private var offline = false
    private var interrupted = false     // the encoder was taken away: wait, do not try again at once
    private var observers: [NSObjectProtocol] = []
    private var working: (id: String, n: Int)?  // the clip the mark in its row stands for
    private let settle: Duration
    private var settling: Task<Void, Never>?
    private var settled = false         // the app has stood in the front long enough to risk a suspect clip

    init(store: ConversationStoreV2, files: FormFiles, uploads: FormUploads,
         convert: @escaping Convert = ClipConverter.convert,
         token: @escaping () -> String? = { UserDefaults.standard.string(forKey: "bearerToken") },
         settle: Duration = .seconds(20)) {
        self.store = store
        self.files = files
        self.uploads = uploads
        self.convert = convert
        self.token = token
        self.settle = settle
        do {
            let rows = try store.formRows()
            for batch in rows.compactMap(\.batch) where !batch.isDone { batches[batch.id] = batch }
            files.sweep(keeping: Set(rows.filter { $0.batch?.isDone != true }.map(\.id)))
        } catch {
            // Not read is not empty: a sweep would take clips that are not sent.
            Log.warn(.outbox, "form batches not read: \(error)")
        }
        // Here and not in `resume`: the news that the app is in front may come first and start the work.
        var died = false
        for id in ids { change(id) { if $0.foundMarks() { died = true } } }
        // Counted over all batches, else each waiting one would start a chain of deaths of its own.
        if died && batches.values.flatMap(\.clips).filter({ $0.deaths != nil }).count > 1 {
            for id in ids { change(id) { $0.giveUp() } }
        }
        uploads.onReply = { [weak self] in self?.got($0, $1) }
    }

    /// Follows the app and the network. Apart from `init`, so that tests move the time themselves.
    func follow() {
        let center = NotificationCenter.default
        func on(_ name: Notification.Name, _ run: @escaping @MainActor (FormSender) -> Void) {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { if let self { run(self) } }
            })
        }
        on(UIApplication.didBecomeActiveNotification) { $0.cameToFront() }
        on(UIApplication.didEnterBackgroundNotification) { $0.wentToBack() }
        on(UIApplication.willTerminateNotification) { $0.wentToBack() }  // a swipe away is no death
        on(ConnectivityMonitor.changed) { $0.network(up: ConnectivityMonitor.shared.status != "offline") }
        network(up: ConnectivityMonitor.shared.status != "offline")
    }

    /// Once after the start of the app: finds out what the system still sends and what the host has.
    func resume() async {
        guard !batches.isEmpty else { return }
        let running = await uploads.running()
        for id in ids { change(id) { $0.recover(running: running) } }
        for id in ids {
            guard let batch = batches[id], batch.opened, !batch.toSend.isEmpty,
                  let token = token(), let request = FormRequest.have(id, token: token) else { continue }
            let reply = await uploads.ask(request)
            change(id) { $0.gotHave(reply) }
        }
        for id in ids { send(id) }
        shrink()
    }

    // MARK: – From the chat

    /// The drafts become one message and one batch. Throws when that cannot be done; the drafts then stay as they were.
    func send(_ drafts: [ClipDraft], text: String, at date: Date = Date()) throws {
        // A name is used once: the host would take the clips of a second batch for ones it has.
        let taken = Set(try store.formRows().map(\.id))
        var date = date
        while batches[FormBatch.name(at: date)] != nil || taken.contains(FormBatch.name(at: date)) { date += 1 }
        let id = FormBatch.name(at: date)
        var moved: [(file: String, draft: URL)] = []
        do {
            let clips = try drafts.sorted { $0.shotAt < $1.shotAt }.enumerated().map { i, draft in
                let file = "\(i + 1).\(draft.url.pathExtension)"
                try files.take(draft.url, as: file, of: id)
                moved.append((file, draft.url))
                return FormBatch.Clip(n: i + 1, shotAt: draft.shotAt, duration: draft.duration, file: file,
                                      thumb: draft.thumb.map(ChatImageStore.shared.write))
            }
            var batch = FormBatch(id: id, text: FormBatch.cut(text), clips: clips)
            batch.offline = offline
            try store.insertFormBatch(batch, at: date)
            batches[id] = batch
        } catch {
            for clip in moved { files.putBack(clip.file, of: id, to: clip.draft) }
            files.removeBatch(id)
            throw error
        }
        interrupted = false
        shrink()
    }

    func retry(_ id: String) {
        change(id) { $0.retry() }
        interrupted = false
        send(id)
        shrink()
    }

    // MARK: – The app and the network

    func cameToFront() {
        inFront = true
        interrupted = false
        if !settled && settling == nil {
            settling = Task { [weak self, settle] in
                try? await Task.sleep(for: settle)
                guard !Task.isCancelled, let self else { return }
                settled = true
                shrink()
            }
        }
        shrink()
    }

    /// The video encoder stops in the background. The clip in work starts over when the app is back.
    func wentToBack() {
        inFront = false
        settling?.cancel()
        settling = nil
        // At once: the process may be ended before the cancelled work says anything.
        unmark()
        work?.cancel()
    }

    func network(up: Bool) {
        offline = !up
        for id in ids { change(id) { $0.offline = !up } }
    }

    // MARK: – Making small

    private func shrink() {
        guard work == nil else { return }
        // After a death nothing at all is made small until the app has stood a while: it must be usable first.
        let held = !settled && settle > .zero && batches.values.contains { $0.clips.contains { $0.deaths != nil } }
        guard inFront, !interrupted, !held, let id = ids.first(where: { batches[$0]?.nextOriginal != nil }),
              let clip = batches[id]?.nextOriginal else { return ScreenAwake.set(false, for: "clips") }
        // On disk before the work, or no work: if the app dies in it, the next start knows on which clip.
        guard change(id, { $0.converting(clip.n, true) }) else {
            change(id) { $0.converting(clip.n, false) }     // else it stays in memory and the clip never begins
            if batches[id] == nil { return shrink() }       // the row is gone: on to the next batch
            return ScreenAwake.set(false, for: "clips")
        }
        ScreenAwake.set(true, for: "clips")
        let original = files.original(clip, of: id), small = files.small(clip.n, of: id)
        working = (id, clip.n)
        work = Task {
            do {
                let made = try await convert(original, small)
                // While the row does not say it is small, the original is what a restart starts from.
                if change(id, { $0.shrunk(clip.n, sha256: made.sha256) }) { files.remove(original) }
            } catch {
                // A cancelled attempt may report late, after the return to the front; it must not stop the new one.
                if !Task.isCancelled, (error as? AVError)?.code == .operationInterrupted {
                    // It may come just before the news that the app left the front. No failed attempt.
                    interrupted = true
                } else if inFront && !Task.isCancelled {
                    Log.warn(.outbox, "form \(id)/\(clip.n) not made small: \(error)")
                    change(id) { $0.notShrunk(clip.n) }
                }
            }
            unmark()        // done, failed, cancelled or interrupted: the app lived through it
            working = nil
            work = nil
            send(id)
            shrink()
        }
    }

    private func unmark() {
        if let working { change(working.id) { $0.converting(working.n, false) } }
    }

    // MARK: – Sending

    private func send(_ id: String, after pause: TimeInterval = 0) {
        guard let batch = batches[id], batch.mustOpen || !batch.toSend.isEmpty else { return }
        guard let token = token(), !token.isEmpty else {
            change(id) { _ = $0.halt(.token) }
            uploads.cancel(batch: id)
            return
        }
        if batch.mustOpen, let request = FormRequest.open(token: token), let body = try? FormRequest.openBody(batch),
           (try? body.write(to: files.openBody(of: id))) != nil {
            uploads.start(request, file: files.openBody(of: id), name: batch.openName, after: pause)
            change(id) { $0.opening = true }
        }
        for clip in batch.toSend {
            let file = files.small(clip.n, of: id)
            if FileManager.default.fileExists(atPath: file.path), let request = FormRequest.clip(clip, of: id, token: token) {
                uploads.start(request, file: file, name: batch.name(ofClip: clip.n), after: pause)
                change(id) { $0.handedOver(clip.n) }
            } else {
                change(id) { $0.lost(clip.n) }
            }
        }
    }

    private func got(_ name: String, _ reply: FormBatch.Reply) {
        let parts = name.split(separator: "/").map(String.init)
        guard parts.count == 2 else { return }
        let id = parts[0]
        var step = FormBatch.Step.nothing
        change(id) { step = parts[1] == "open" ? $0.gotOpen(reply) : $0.gotClip(Int(parts[1]) ?? 0, reply) }
        switch step {
        case .nothing: break
        case .send(let pause): send(id, after: pause)
        case .stop: uploads.cancel(batch: id)
        }
    }

    // MARK: – State

    private var ids: [String] { batches.keys.sorted() }

    /// The only place that changes a batch: memory, the row in the chat and, when nobody needs them any more, the files.
    /// True when the row now says so.
    @discardableResult
    private func change(_ id: String, _ edit: (inout FormBatch) -> Void) -> Bool {
        guard var batch = batches[id] else { return false }
        edit(&batch)
        guard batch != batches[id] else { return false }
        batches[id] = batch
        let kept: Bool
        var saved = false
        do {
            kept = try store.saveFormBatch(batch)
            saved = kept
        } catch {
            Log.warn(.outbox, "form \(id) not saved: \(error)")
            kept = true
        }
        if !kept { uploads.cancel(batch: id) }
        if !kept || batch.isDone {
            batches[id] = nil
            files.removeBatch(id)
        }
        return saved
    }
}

/// The screen stays on while anybody needs it: the timers of a workout, clips being made small.
@MainActor
enum ScreenAwake {
    private static var reasons: Set<String> = []

    static func set(_ on: Bool, for reason: String) {
        if on { reasons.insert(reason) } else { reasons.remove(reason) }
        UIApplication.shared.isIdleTimerDisabled = !reasons.isEmpty
    }
}
