import Foundation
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
    private var observers: [NSObjectProtocol] = []

    init(store: ConversationStoreV2, files: FormFiles, uploads: FormUploads,
         convert: @escaping Convert = ClipConverter.convert,
         token: @escaping () -> String? = { UserDefaults.standard.string(forKey: "bearerToken") }) {
        self.store = store
        self.files = files
        self.uploads = uploads
        self.convert = convert
        self.token = token
        for batch in (try? store.formBatches()) ?? [] where !batch.isDone { batches[batch.id] = batch }
        files.sweep(keeping: Set(batches.keys))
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

    /// The drafts become one message and one batch. Throws when their files cannot be taken.
    func send(_ drafts: [ClipDraft], text: String, at date: Date = Date()) throws {
        var date = date
        while batches[FormBatch.name(at: date)] != nil { date += 1 }
        let id = FormBatch.name(at: date)
        let clips = try drafts.sorted { $0.shotAt < $1.shotAt }.enumerated().map { i, draft in
            let file = "\(i + 1).\(draft.url.pathExtension)"
            try files.take(draft.url, as: file, of: id)
            return FormBatch.Clip(n: i + 1, shotAt: draft.shotAt, duration: draft.duration, file: file,
                                  thumb: draft.thumb.map(ChatImageStore.shared.write))
        }
        var batch = FormBatch(id: id, text: FormBatch.cut(text), clips: clips)
        batch.offline = offline
        try store.insertFormBatch(batch, at: date)
        batches[id] = batch
        shrink()
    }

    func retry(_ id: String) {
        change(id) { $0.retry() }
        send(id)
        shrink()
    }

    // MARK: – The app and the network

    func cameToFront() {
        inFront = true
        shrink()
    }

    /// The video encoder stops in the background. The clip in work starts over when the app is back.
    func wentToBack() {
        inFront = false
        work?.cancel()
    }

    func network(up: Bool) {
        offline = !up
        for id in ids { change(id) { $0.offline = !up } }
    }

    // MARK: – Making small

    private func shrink() {
        guard work == nil else { return }
        guard inFront, let id = ids.first(where: { batches[$0]?.nextOriginal != nil }),
              let clip = batches[id]?.nextOriginal else { return ScreenAwake.set(false, for: "clips") }
        ScreenAwake.set(true, for: "clips")
        let original = files.original(clip, of: id), small = files.small(clip.n, of: id)
        work = Task {
            do {
                let made = try await convert(original, small)
                change(id) { $0.shrunk(clip.n, sha256: made.sha256) }
                files.remove(original)
            } catch {
                if inFront && !Task.isCancelled {
                    Log.warn(.outbox, "form \(id)/\(clip.n) not made small: \(error)")
                    change(id) { $0.notShrunk(clip.n) }
                }
            }
            work = nil
            send(id)
            shrink()
        }
    }

    // MARK: – Sending

    private func send(_ id: String, after pause: TimeInterval = 0) {
        guard let batch = batches[id], batch.mustOpen || !batch.toSend.isEmpty else { return }
        guard let token = token(), !token.isEmpty else {
            change(id) { _ = $0.halt(.token) }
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
    private func change(_ id: String, _ edit: (inout FormBatch) -> Void) {
        guard var batch = batches[id] else { return }
        edit(&batch)
        guard batch != batches[id] else { return }
        batches[id] = batch
        let kept: Bool
        do { kept = try store.saveFormBatch(batch) } catch {
            Log.warn(.outbox, "form \(id) not saved: \(error)")
            kept = true
        }
        if !kept { uploads.cancel(batch: id) }
        if !kept || batch.isDone {
            batches[id] = nil
            files.removeBatch(id)
        }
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
