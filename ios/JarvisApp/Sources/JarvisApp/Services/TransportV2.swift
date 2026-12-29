import Foundation

/// Minimal abstraction over URLSessionWebSocketTask so tests can substitute a mock.
protocol WebSocketLike: AnyObject {
    func connect() async throws
    func send(_ data: Data) async throws
    var onMessage: ((Data) -> Void)? { get set }
    var onClose: ((Error?) -> Void)? { get set }
    func close()
}

actor TransportV2 {
    enum State: Equatable {
        case idle
        case connecting
        case authed
        case reconnecting(delaySeconds: Double)
    }

    enum TransportError: Error {
        case notAuthed
        case sendFailed(String)
    }

    private let store: ConversationStoreV2
    private let socket: WebSocketLike
    private var token: String
    private let contextCoordinator: ContextCoordinatorV2?
    private(set) var state: State = .idle
    /// Terminal auth rejection (F1). Set when the server answers auth/reconnect
    /// with `auth_fail`; gates `connect()` and the reconnect loop so a bad or
    /// rotated token can't drive an infinite reconnect hammer. Cleared by
    /// `clearAuthRejection()` (paired with `updateToken` on a Settings edit).
    private(set) var authRejected = false
    /// Scheduled retry tasks per envelope id; cancellation on ack.
    private var ackTasks: [String: Task<Void, Never>] = [:]
    /// In-flight auto-reconnect task; nil while connected or idle.
    private var reconnectTask: Task<Void, Never>?
    /// Bumped on each connect() entry; lets a watchdog tell "the connection I
    /// was scheduled for" from a later healthy one.
    private var connectGeneration: Int = 0
    private var watchdogTask: Task<Void, Never>?

    private let ackTimeoutSeconds: Double
    /// Max resend checks for one un-acked message before it is marked .failed
    /// (F2). Without a cap, a message the server never acks resends every
    /// ackTimeoutSeconds forever behind an eternal "sending" spinner.
    private let maxAckRetries: Int
    private var ackAttempts: [String: Int] = [:]
    private let dispatcherIntervalMs: Int
    private let baseReconnectDelaySeconds: Double
    private let maxReconnectDelaySeconds: Double
    /// Seconds before a still-`.connecting` (auth never arrived) connection is
    /// reset + reconnected. Injectable for tests.
    private let connectWatchdogSeconds: Double
    /// Count of consecutive `handleSocketClose` invocations since the last
    /// successful auth. Drives exponential backoff in `handleSocketClose`.
    /// Resets to 0 in `handleAuthOk` once the server has accepted us.
    private(set) var reconnectAttempt: Int = 0

    /// Fired with the decoded `auth_ok` payload every time the server accepts
    /// the handshake. Wired by `WebSocketClientV2` to publish the optional
    /// slash-command catalogue. Closure must be `@Sendable` since it's
    /// invoked from the transport actor.
    private(set) var onAuthOkPayload: (@Sendable (V2.AuthOk) -> Void)?

    /// Async setter — the property is actor-isolated; callers from outside
    /// must hop through this. `nil` clears the callback.
    func setOnAuthOkPayload(_ cb: (@Sendable (V2.AuthOk) -> Void)?) {
        onAuthOkPayload = cb
    }

    /// Fired with the connection's authed-ness whenever it changes: true on
    /// `auth_ok`, false on intentional disconnect or when a reconnect is
    /// scheduled. `WebSocketClientV2` wires this to drive `isConnected` so the
    /// UI tracks the whole session, not just the foreground moment.
    private(set) var onStateChange: (@Sendable (Bool) -> Void)?
    func setOnStateChange(_ cb: (@Sendable (Bool) -> Void)?) { onStateChange = cb }
    /// Surfaced when the server rejects the token with `auth_fail` (F1). The
    /// WebSocketClientV2 facade lifts this to an observable so the UI can show
    /// "токен отвергнут" instead of a generic connection error.
    private(set) var onAuthRejected: (@Sendable (String) -> Void)?
    func setOnAuthRejected(_ cb: (@Sendable (String) -> Void)?) { onAuthRejected = cb }

    /// Whether the socket is currently authenticated. Read by the facade right
    /// after a foreground reconnect (best-effort; `onStateChange` is authoritative).
    func isAuthed() -> Bool { state == .authed }

    /// Restart the exponential backoff at the base delay — called on a
    /// foreground clean reconnect so a long prior backoff doesn't carry over.
    func resetReconnectBackoff() { reconnectAttempt = 0 }

    /// Fired with the raw inbound envelope for any workout-family type
    /// (`workout_plan`, `image_blob`, `coach_message`, `exercise_swap_options`,
    /// `program_update`). Decode + UI routing happens in `WebSocketClientV2`,
    /// keeping the transport actor free of protocol-specific decode logic.
    private(set) var onWorkoutEnvelope: (@Sendable (V2.Envelope) -> Void)?

    func setOnWorkoutEnvelope(_ cb: (@Sendable (V2.Envelope) -> Void)?) {
        onWorkoutEnvelope = cb
    }

    init(
        store: ConversationStoreV2,
        socket: WebSocketLike,
        token: String,
        contextCoordinator: ContextCoordinatorV2? = nil,
        ackTimeoutSeconds: Double = 5.0,
        maxAckRetries: Int = 5,
        dispatcherIntervalMs: Int = 200,
        baseReconnectDelaySeconds: Double = 1.0,
        maxReconnectDelaySeconds: Double = 60.0,
        connectWatchdogSeconds: Double = 8.0
    ) {
        self.store = store
        self.socket = socket
        self.token = token
        self.contextCoordinator = contextCoordinator
        self.ackTimeoutSeconds = ackTimeoutSeconds
        self.maxAckRetries = maxAckRetries
        self.dispatcherIntervalMs = dispatcherIntervalMs
        self.baseReconnectDelaySeconds = baseReconnectDelaySeconds
        self.maxReconnectDelaySeconds = maxReconnectDelaySeconds
        self.connectWatchdogSeconds = connectWatchdogSeconds
    }

    func connect() async throws {
        // Reentrancy guard. connect() is called from ~6 view-appear sites + the
        // reconnect loop + retry taps; without this each call stacks another
        // socket open + auth handshake on the same instance, multiplying the
        // reconnect churn. Already connecting/authed → no-op.
        if state == .connecting || state == .authed { return }
        // F1: don't auto-retry a token the server already rejected — that's the
        // infinite auth hammer. Recovery goes via updateToken + clearAuthRejection.
        if authRejected { return }
        state = .connecting
        connectGeneration += 1
        let gen = connectGeneration
        armConnectWatchdog(gen)
        // Wire socket callbacks BEFORE opening the socket so the first inbound
        // frame can't race the assignment. The closures bounce back into the
        // actor via a detached `Task` — `WebSocketLike` callbacks fire on the
        // URLSession completion queue (or a Timer block) and must not touch
        // actor-isolated state directly.
        socket.onMessage = { [weak self] data in
            Task { [weak self] in
                do { try await self?.handleIncoming(data) }
                catch { Log.warn(.ws, "handleIncoming failed: \(error)") }
            }
        }
        socket.onClose = { [weak self] error in
            Task { [weak self] in
                await self?.handleSocketClose(error)
            }
        }
        do {
            try await socket.connect()
            let lastSeenInbound = try store.cursor(.lastSeenInbound)
            let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String
            let appBuild = Bundle.main.infoDictionary?["CFBundleVersion"] as? String
            let authEnv = V2.Envelope(
                v: V2.protocolVersion,
                kind: .control,
                type: .auth,
                id: UUID().uuidString,
                seq: nil,
                ts: ISO8601DateFormatter().string(from: Date()),
                payload: .auth(V2.Auth(
                    token: token,
                    last_seen_inbound_seq: lastSeenInbound,
                    // Tell the host this client fetches images by reference, so it
                    // sends tiny `image_ready` refs instead of inline base64 blobs.
                    capabilities: ["image_ref"],
                    app_version: appVersion,
                    build: appBuild
                ))
            )
            try await sendEnvelope(authEnv)
        } catch {
            // Never strand `.connecting`: reset so a later connect() can proceed.
            if state == .connecting { state = .idle }
            throw error
        }
    }

    /// Recovery hooks for a rejected token (F1). `updateToken` swaps the token
    /// used by the next `connect()` (Settings edit); `clearAuthRejection` lifts
    /// the terminal gate so the reconnect path is live again.
    func updateToken(_ newToken: String) { token = newToken }
    func clearAuthRejection() { authRejected = false }

    private func armConnectWatchdog(_ gen: Int) {
        watchdogTask?.cancel()
        // Capture the interval before spawning the Task so the closure doesn't
        // need to read a nonisolated actor property.
        let seconds = connectWatchdogSeconds
        watchdogTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            if Task.isCancelled { return }
            await self?.connectWatchdogFired(gen)
        }
    }

    private func connectWatchdogFired(_ gen: Int) {
        guard connectGeneration == gen, state == .connecting else { return }
        Log.warn(.ws, "connect watchdog: auth never arrived, resetting + reconnecting")
        state = .idle
        scheduleReconnect()
    }

    /// Test-friendly: drive auth_ok handling directly.
    func handleAuthOk(lastSeenOutboundSeq: Int) async throws {
        try store.confirmAckedUpTo(maxSeq: lastSeenOutboundSeq)
        try store.resetSendingToQueued(maxSeq: lastSeenOutboundSeq)
        state = .authed
        onStateChange?(true)
        // Auth succeeded: cancel the connect watchdog so it doesn't fire
        // and schedule a spurious reconnect.
        watchdogTask?.cancel()
        watchdogTask = nil
        // Server accepted us — clear the backoff counter so the next clean
        // disconnect retries at the base delay rather than the prior peak.
        reconnectAttempt = 0
        try await tickDispatcher()
    }

    /// Drain queued outbound messages.
    func tickDispatcher() async throws {
        // F26: only drain/send when authed. This tick is nudged opportunistically
        // from send / retrySend / scene-phase-active (WebSocketClientV2) as well as
        // from handleAuthOk; when the socket isn't authed yet
        // (idle/connecting/reconnecting) draining would push envelopes before the
        // auth handshake completes — wasted work + a latent ordering hazard. Rows
        // stay `queued` and the next auth_ok's tick drains them.
        guard state == .authed else { return }
        let rows = try store.queuedOutbound(limit: 10)
        for row in rows {
            // Never on the wire: the host would close the connection, and the row would come back at every
            // connect. The pickers refuse such files; this stops a row that got in another way or earlier.
            guard AttachmentLimit.fits(Self.attachmentBytes(row), beside: 0) else {
                try store.markFailed(id: row.id, reason: "files over 30 MB")
                continue
            }
            let seq = try store.allocateNextSendSeq()
            try store.markSending(id: row.id, seq: seq)
            let env = makeMessageEnvelope(row: row, seq: seq)
            try await sendEnvelope(env)
            scheduleAckRetry(for: row.id)
        }
    }

    /// Test-friendly inbound entrypoint.
    func handleIncoming(_ data: Data) async throws {
        let env = try JSONDecoder().decode(V2.Envelope.self, from: data)
        // [delivery] trace: grep `[delivery]` in Xcode console (device) + VDS logs
        // (server) to see end-to-end which envelope this device received.
        Log.info(.ws, "[delivery] recv \(env.type.rawValue) id=\(env.id) seq=\(env.seq.map(String.init) ?? "nil")")
        switch env.payload {
        case .ack(let a):
            cancelAckRetry(id: a.id)
            try store.markSent(id: a.id, serverTS: parseTS(env.ts))
        case .authOk(let ok):
            try await handleAuthOk(lastSeenOutboundSeq: ok.last_seen_outbound_seq)
            onAuthOkPayload?(ok)
        case .message(let m):
            try await routeInboundMessage(envelope: env, message: m)
        case .statusBatch(let s):
            if env.type == .delivered { try store.markDelivered(ids: s.ids) }
            else if env.type == .read { try store.markRead(ids: s.ids) }
        case .pong:
            break
        case .ping(let p):
            try await sendEnvelope(V2.Envelope(
                v: V2.protocolVersion, kind: .control, type: .pong,
                id: UUID().uuidString, seq: nil,
                ts: ISO8601DateFormatter().string(from: Date()),
                payload: .pong(V2.Pong(nonce: p.nonce))
            ))
        case .contextRequest(let req):
            await handleContextRequest(req)
            // Per-id delivery ack. context_request is queued server-side but is
            // not a chat `message`, so the server never cursor-deletes it — this
            // `delivered` is the only thing that clears it from the queue (same
            // per-id model as the workout-family envelopes above).
            try await sendStatus(.delivered, ids: [env.id])
        case .update(let u):
            // Edit-in-place. Not a chat `message`, so it's exempt from the host's
            // cursor ack (ackUpTo is message-only) — this per-id `delivered` is
            // the only thing that clears it from the host queue, same model as the
            // workout-family envelopes above. Idempotent: re-applying the same
            // edit is a no-op, so a redelivered update never harms.
            // Diagnostic (build 51): bracket the device-side apply. Pairs with the
            // `[delivery] recv update` line above (recv timestamp) and the host's
            // `[ios-app-v2] edit dispatched` / `[delivery] push` (VDS) — full
            // host→device→apply trace. `hit=false` ⇒ the target id didn't match any
            // stored row (id-seam broke); `hit=true` + a slow-looking bubble ⇒ it's
            // render/perception, not latency.
            let hit = try store.updateMessageText(id: u.id, text: u.text)
            Log.info(.ws, "[delivery] applied update target=\(u.id) hit=\(hit)")
            try await sendStatus(.delivered, ids: [env.id])
        case .summaryReady(let sr):
            // Notify-only: never insert a chat row. Dedup across WS + pull by id.
            if try store.dedupSeen(id: env.id) {
                try await sendStatus(.delivered, ids: [env.id])
                try advanceInboundCursor(env.seq)
                return
            }
            LocalNotifier.shared.raiseSummaryReady(
                id: env.id,
                body: sr.text ?? "Сводка готова · \(sr.count) карточек",
                agentId: sr.agent_id ?? "jarvis"
            )
            try await sendStatus(.delivered, ids: [env.id])
            try advanceInboundCursor(env.seq)
            try store.recordDedup(id: env.id, seq: env.seq ?? 0)
        case .workoutPlan, .imageBlob, .imageReady, .coachMessage, .exerciseSwapOptions, .programUpdate:
            // Forward to the facade for typed decode + UI bus publication.
            // (image_ready triggers an off-main HTTP byte fetch in AppCoordinator;
            // the tiny ref itself is acked here, same per-id model as the rest.)
            onWorkoutEnvelope?(env)
            // Per-id delivery ack. Workout-family envelopes are EXEMPT from the
            // host's chat-cursor `ackUpTo` (the client never advances that cursor
            // for them, and Payne sends a chat text right after a plan — which
            // would otherwise move the cursor past the plan and strand it:
            // "текст был, карточки нет"). So this `delivered` is the ONLY signal
            // that removes a workout row from the host queue. Best-effort: a lost
            // ack just means the host redelivers on the next reconnect, and the
            // insert is idempotent on `id`, so the card never doubles.
            try await sendStatus(.delivered, ids: [env.id])
        case .authFail(let fail):
            // F1: the server rejected our token. Stop the reconnect hammer (a bad
            // or rotated token would otherwise loop forever) and surface it so the
            // UI can say "токен отвергнут" instead of a generic connection error.
            Log.warn(.ws, "auth_fail: \(fail.reason)")
            authRejected = true
            reconnectTask?.cancel(); reconnectTask = nil
            watchdogTask?.cancel(); watchdogTask = nil
            for (_, t) in ackTasks { t.cancel() }
            ackTasks.removeAll()
            ackAttempts.removeAll()
            state = .idle
            onStateChange?(false)
            socket.close()
            onAuthRejected?(fail.reason)
        default:
            break
        }
    }

    /// Test-only helper: force-advance the ack retry timer.
    func fastForwardAckTimer(by milliseconds: Int) async {
        try? await Task.sleep(nanoseconds: UInt64(milliseconds) * 1_000_000)
    }

    /// Test-only: drive a close synchronously without going through the
    /// socket callback indirection. Cancels any scheduled reconnect Task
    /// afterward so the test doesn't race a real `connect()`.
    func simulateSocketClose() async {
        await handleSocketClose(nil)
        reconnectTask?.cancel()
        reconnectTask = nil
    }

    /// Test-only: pretend the reconnect succeeded *without* clearing the
    /// `reconnectAttempt` counter. Used by the backoff-growth test to bypass
    /// the `case .reconnecting` early-return in `handleSocketClose` between
    /// consecutive simulated closes.
    func forceStateAuthedPreservingCounter() async {
        state = .authed
    }

    // MARK: - Facade helpers (5.2b)
    //
    // These let `WebSocketClientV2` emit one-shot control envelopes (new
    // conversation, feedback, action response) and status batches (read /
    // delivered) without re-implementing envelope construction. They are
    // best-effort: send errors are logged by the caller's `nil` swallow.
    // Unlike `tickDispatcher`, these do not persist anything to the store —
    // ack/retry semantics for control envelopes are out of scope for the v2
    // protocol (they're idempotent by `id`).

    /// Send a control envelope built from a literal payload. Used by the
    /// facade for `new_conversation`, `feedback`, `action_response` etc.
    func sendControlEnvelope(type: V2.TypeTag, payload: V2.Payload) async {
        let env = V2.Envelope(
            v: V2.protocolVersion,
            kind: .control,
            type: type,
            id: UUID().uuidString,
            seq: nil,
            ts: ISO8601DateFormatter().string(from: Date()),
            payload: payload
        )
        try? await sendEnvelope(env)
    }

    /// Send a `status:delivered` or `status:read` batch.
    func sendStatusEnvelope(type: V2.TypeTag, ids: [String]) async {
        let env = V2.Envelope(
            v: V2.protocolVersion,
            kind: .status,
            type: type,
            id: UUID().uuidString,
            seq: nil,
            ts: ISO8601DateFormatter().string(from: Date()),
            payload: .statusBatch(V2.StatusBatch(ids: ids))
        )
        try? await sendEnvelope(env)
    }

    // MARK: - Private

    private func routeInboundMessage(envelope: V2.Envelope, message: V2.Message) async throws {
        if try store.dedupSeen(id: envelope.id) {
            // Already handled. Still re-confirm to the host so a redelivery
            // clears server-side: ack + delivered + advance the inbound cursor.
            // Previously this returned WITHOUT advancing the cursor, so a message
            // recorded in dedup whose cursor never reached the host was re-drained
            // forever — the wedge that stranded the morning brief.
            try await sendAck(id: envelope.id, seq: envelope.seq ?? 0)
            try await sendStatus(.delivered, ids: [envelope.id])
            try advanceInboundCursor(envelope.seq)
            return
        }

        // Voice-only render failed: reveal the text that was held behind the
        // placeholder for that row. Carries reply_to_id + voice_failed, no audio.
        if message.voice_failed == true, let target = message.reply_to_id {
            _ = try? store.clearVoiceOnly(rowId: target)
            try await sendAck(id: envelope.id, seq: envelope.seq ?? 0)
            try await sendStatus(.delivered, ids: [envelope.id])
            try advanceInboundCursor(envelope.seq)
            try store.recordDedup(id: envelope.id, seq: envelope.seq ?? 0)
            return
        }

        // Voice-note merge: a message that carries a voice-note attachment and
        // names the text message it replies to is attached onto that bubble
        // (one combined audio+text bubble) rather than inserted as its own row.
        // The id correlation is robust when several messages are in flight while
        // a slow render completes. Falls back to a normal insert if the target
        // row isn't stored yet (text is delivered before the audio, so rare).
        if let replyTo = message.reply_to_id,
           let audio = message.attachments?.first(where: {
               $0.kind == "audio" || $0.mime_type.hasPrefix("audio/")
           }),
           try store.appendAttachment(toRowId: replyTo, attachment: audio) {
            try await sendAck(id: envelope.id, seq: envelope.seq ?? 0)
            try await sendStatus(.delivered, ids: [envelope.id])
            try advanceInboundCursor(envelope.seq)
            try store.recordDedup(id: envelope.id, seq: envelope.seq ?? 0)
            return
        }

        let agentId = message.agent_id ?? "jarvis"
        try store.insertInbound(envelope: envelope, message: message, agentId: agentId)
        try? store.prune() // global retention; cheap no-op while under cap
        // Backgrounded-but-alive: surface a local notification. No-op when the
        // app is foreground-active (already on screen) or the notifier is
        // unconfigured (e.g. tests). Dedups against notified_at.
        LocalNotifier.shared.raise(id: envelope.id, agentId: agentId, text: message.text, seq: envelope.seq ?? 0)
        try await sendAck(id: envelope.id, seq: envelope.seq ?? 0)
        try await sendStatus(.delivered, ids: [envelope.id])
        try advanceInboundCursor(envelope.seq)
        // Record dedup LAST — only once the message is persisted, notified, and
        // acked. If anything above throws (or the socket dies mid-flight) the
        // dedup row is NOT written, so the redelivery reprocesses cleanly
        // (insertInbound is INSERT OR IGNORE → no double row). Recording it
        // before insertInbound was the wedge: a message could be marked "seen"
        // yet never rendered, then suppressed forever by the dedup-return above.
        try store.recordDedup(id: envelope.id, seq: envelope.seq ?? 0)
    }

    /// Advance the lastSeenInbound cursor to `seq` (monotonic). The host clears
    /// chat `message` rows from its queue via this cursor (`ackUpTo`), so it must
    /// move forward whenever we've handled a message — including redeliveries.
    private func advanceInboundCursor(_ seq: Int?) throws {
        guard let seq else { return }
        let current = try store.cursor(.lastSeenInbound)
        if seq > current { try store.setCursor(.lastSeenInbound, seq) }
    }

    private func sendAck(id: String, seq: Int) async throws {
        let env = V2.Envelope(
            v: V2.protocolVersion, kind: .ack, type: .ack,
            id: UUID().uuidString, seq: nil,
            ts: ISO8601DateFormatter().string(from: Date()),
            payload: .ack(V2.Ack(id: id, seq: seq))
        )
        try await sendEnvelope(env)
    }

    private func sendStatus(_ type: V2.TypeTag, ids: [String]) async throws {
        if type == .delivered {
            // [delivery] trace: this device confirms receipt of `ids` to the host
            // (pairs with the server's `[delivery] ack-recv`).
            Log.info(.ws, "[delivery] sent-delivered ids=\(ids)")
        }
        let env = V2.Envelope(
            v: V2.protocolVersion, kind: .status, type: type,
            id: UUID().uuidString, seq: nil,
            ts: ISO8601DateFormatter().string(from: Date()),
            payload: .statusBatch(V2.StatusBatch(ids: ids))
        )
        try await sendEnvelope(env)
    }

    /// Rebuild wire attachments from stored refs, loading image/file bytes back
    /// out of `ChatImageStore`. Inline bytes (audio voice notes, legacy rows)
    /// pass through untouched.
    static func hydrateForWire(_ stored: [StoredAttachment]) -> [V2.Attachment] {
        stored.map { s in
            let b64 = s.bytes_base64
                ?? s.sha256.flatMap { ChatImageStore.shared.bytes(sha: $0)?.base64EncodedString() }
            return V2.Attachment(id: UUID().uuidString, kind: s.kind, name: s.name,
                                 mime_type: s.mime_type, byte_size: s.byte_size,
                                 bytes_base64: b64, remote_id: s.remote_id)
        }
    }

    private static func attachmentBytes(_ row: StoredMessage) -> Int {
        guard let json = row.attachmentsJSON,
              let stored = try? JSONDecoder().decode([StoredAttachment].self, from: Data(json.utf8)) else { return 0 }
        return stored.reduce(0) { $0 + $1.byte_size }
    }

    private func makeMessageEnvelope(row: StoredMessage, seq: Int) -> V2.Envelope {
        // Decode attachments_json / context_json if present.
        let decoder = JSONDecoder()
        let stored: [StoredAttachment]? = row.attachmentsJSON
            .flatMap { try? decoder.decode([StoredAttachment].self, from: Data($0.utf8)) }
        let attachments: [V2.Attachment]? = stored.map(Self.hydrateForWire)
        let context: V2.InlineContext? = row.contextJSON
            .flatMap { try? decoder.decode(V2.InlineContext.self, from: Data($0.utf8)) }
        return V2.Envelope(
            v: V2.protocolVersion, kind: .data, type: .message,
            id: row.id, seq: seq,
            ts: ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: TimeInterval(row.ts) / 1000)),
            payload: .message(V2.Message(thread_id: "ios:default", text: row.text,
                                          attachments: attachments, context: context,
                                          agent_id: row.agentId))
        )
    }

    private func sendEnvelope(_ env: V2.Envelope) async throws {
        let encoder = JSONEncoder()
        let data = try encoder.encode(env)
        do { try await socket.send(data) }
        catch { throw TransportError.sendFailed("\(error)") }
    }

    private func scheduleAckRetry(for id: String) {
        ackTasks[id]?.cancel()
        let nanos = UInt64(ackTimeoutSeconds * 1_000_000_000)
        let task = Task { [weak self] in
            try? await Task.sleep(nanoseconds: nanos)
            if Task.isCancelled { return }   // called off: not a timeout
            await self?.retryEnvelopeIfPending(id: id)
        }
        ackTasks[id] = task
    }

    private func cancelAckRetry(id: String) {
        ackTasks[id]?.cancel()
        ackTasks[id] = nil
        ackAttempts[id] = nil
    }

    private func retryEnvelopeIfPending(id: String) async {
        // Only retry while authed. Otherwise this self-rescheduling loop keeps
        // re-sending on a dead socket every few seconds through a disconnect.
        guard state == .authed else {
            cancelAckRetry(id: id)
            return
        }
        guard let row = try? store.fetchById(id), row.status == .sending else { return }
        guard let seq = row.seq else { return }
        ackAttempts[id, default: 0] += 1
        if ackAttempts[id]! >= maxAckRetries {
            // Give up: mark .failed so the already-built failed row + retry button
            // surface (ChatView.retrySend -> resetFailedToQueued re-queues on tap),
            // instead of an uncapped resend loop behind an eternal spinner.
            try? store.markFailed(id: id, reason: "no ack after \(maxAckRetries) retries")
            cancelAckRetry(id: id)
            return
        }
        let env = makeMessageEnvelope(row: row, seq: seq)
        try? await sendEnvelope(env)
        scheduleAckRetry(for: id)
    }

    /// Tear down the connection + all background work. Idempotent. Cancels the
    /// reconnect loop + every in-flight ack-retry task (which self-reschedule)
    /// and closes the socket. Without this there is no way to stop the reconnect
    /// churn once it starts.
    func disconnect() {
        state = .idle
        onStateChange?(false)
        reconnectTask?.cancel()
        reconnectTask = nil
        watchdogTask?.cancel()
        watchdogTask = nil
        for (_, t) in ackTasks { t.cancel() }
        ackTasks.removeAll()
        ackAttempts.removeAll()
        socket.close()
    }

    // MARK: - Reconnect

    /// Called from the socket's `onClose` callback. Coalesces overlapping closes:
    /// if a reconnect is already pending, ignore. Otherwise delegates to
    /// `scheduleReconnect()` which computes backoff + arms the reconnect Task.
    private func handleSocketClose(_ error: Error?) async {
        // An intentional disconnect parks at `.idle`; the close it triggers
        // must NOT auto-reconnect (that re-armed the loop + inflated backoff).
        if state == .idle { return }
        if case .reconnecting = state { return }
        // Stop in-flight ack-retry tasks before reconnecting — they
        // self-reschedule and would keep re-sending on the dead socket.
        for (_, t) in ackTasks { t.cancel() }
        ackTasks.removeAll()
        ackAttempts.removeAll()
        scheduleReconnect()
    }

    /// Compute the next exponential-backoff delay, bump the attempt counter,
    /// set `.reconnecting`, and schedule the reconnect Task. Called from both
    /// `handleSocketClose` and `connectWatchdogFired` so there is one
    /// implementation of the backoff math.
    private func scheduleReconnect() {
        let delay = min(
            maxReconnectDelaySeconds,
            baseReconnectDelaySeconds * pow(2.0, Double(reconnectAttempt))
        )
        reconnectAttempt += 1
        state = .reconnecting(delaySeconds: delay)
        onStateChange?(false)
        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            if Task.isCancelled { return }
            guard let self else { return }
            do { try await self.connect() }
            catch {
                // connect() reset state to .idle on throw; arm another backoff
                // retry so the reconnect loop doesn't die on one failed attempt.
                await self.scheduleReconnect()
            }
        }
    }

    // MARK: - Context requests

    /// Server asked us for device-side context fields. Fan out to the
    /// dispatcher (which fans out to the coordinator) and reply with a single
    /// `context_response` envelope. If no coordinator was injected we silently
    /// drop the request — that's the test/in-memory build configuration.
    private func handleContextRequest(_ req: V2.ContextRequest) async {
        guard let coord = contextCoordinator else { return }
        let dispatcher = InboundDispatcherV2(coordinator: coord)
        let response = await dispatcher.gather(
            requestID: req.request_id,
            fields: req.fields,
            params: req.params
        )
        let env = V2.Envelope(
            v: V2.protocolVersion, kind: .control, type: .contextResponse,
            id: UUID().uuidString, seq: nil,
            ts: ISO8601DateFormatter().string(from: Date()),
            payload: .contextResponse(response)
        )
        try? await sendEnvelope(env)
    }

    private func parseTS(_ ts: String) -> Int {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = f.date(from: ts) ?? ISO8601DateFormatter().date(from: ts) ?? Date()
        return Int(date.timeIntervalSince1970 * 1000)
    }

    // MARK: - Workout outbound builders (P3.T16)
    //
    // Typed convenience methods for the workout-specific envelope family. All
    // stamp `agent_id: "payne"` since these messages are always targeted at
    // the workout agent. They go through the same `sendEnvelope(_:)` writer
    // as everything else — no store side-effect, no ack tracking (workout
    // envelopes are at-least-once via their own queues, not the dispatcher).

    /// Send a workout_start_request envelope to Payne.
    func sendWorkoutStartRequest(date: String) async throws {
        let env = workoutEnvelope(
            .workoutStartRequest,
            payload: .workoutStartRequest(
                V2.WorkoutStartRequest(date: date, agent_id: "payne")
            )
        )
        try await sendEnvelope(env)
    }

    /// Build the `V2.SetLog` wire payload from a queued `SetLogEvent`, mapping
    /// every deviation into the `deviations` array (nil when on-plan). Swift
    /// `SetDeviationKind` raw values match `V2.SetLog.Deviation.Kind` raw values
    /// (both snake_case), so kind lookup is a rawValue round-trip; the `?? .failure`
    /// is an unreachable guard (a mismatch is a compile-visible bug, not runtime).
    static func buildSetLogPayload(event: SetLogEvent, agentId: String?) -> V2.SetLog {
        var payload = V2.SetLog(
            workout_id: event.workoutId,
            exercise_slug: event.exerciseSlug,
            set_idx: event.setIdx,
            reps: event.reps,
            weight: event.weight,
            reps_in_reserve: event.repsInReserve,
            ts: workoutISOFormatter.string(from: event.ts),
            agent_id: agentId
        )
        if !event.deviations.isEmpty {
            payload.deviations = event.deviations.map { d in
                V2.SetLog.Deviation(
                    kind: V2.SetLog.Deviation.Kind(rawValue: d.kind.rawValue) ?? .failure,
                    magnitude: d.magnitude,
                    target: V2.SetLog.DeviationTarget(
                        reps_min: d.target.repsMin,
                        reps_max: d.target.repsMax,
                        weight: d.target.weight,
                        rir: d.target.rir
                    )
                )
            }
        }
        return payload
    }

    /// Send a set_log envelope built from a queued `SetLogEvent`.
    func sendSetLog(_ event: SetLogEvent) async throws {
        let env = workoutEnvelope(
            .setLog,
            kind: .data,
            payload: .setLog(Self.buildSetLogPayload(event: event, agentId: "payne"))
        )
        try await sendEnvelope(env)
    }

    func sendExerciseDone(workoutId: String, slug: String, comment: String?) async throws {
        let env = workoutEnvelope(
            .exerciseDone,
            payload: .exerciseDone(
                V2.ExerciseDone(workout_id: workoutId, exercise_slug: slug, comment: comment, agent_id: "payne")
            )
        )
        try await sendEnvelope(env)
    }

    /// Serialize the `WorkoutSession` model into a `JSONValue` and ship it.
    /// Shares `buildWorkoutCompletePayload` with the durable outbox so the two
    /// delivery paths can never drift on the wire.
    func sendWorkoutComplete(_ session: WorkoutSession) async throws {
        let env = workoutEnvelope(
            .workoutComplete,
            kind: .data,
            payload: .workoutComplete(try Self.buildWorkoutCompletePayload(session))
        )
        try await sendEnvelope(env)
    }

    func sendWorkoutAbort(workoutId: String, reason: String?) async throws {
        let env = workoutEnvelope(
            .workoutAbort,
            payload: .workoutAbort(
                V2.WorkoutAbort(workout_id: workoutId, reason: reason, agent_id: "payne")
            )
        )
        try await sendEnvelope(env)
    }

    func sendImageRequest(slug: String) async throws {
        let env = workoutEnvelope(
            .imageRequest,
            payload: .imageRequest(
                V2.ImageRequest(slug: slug, agent_id: "payne")
            )
        )
        try await sendEnvelope(env)
    }

    func sendExerciseSwapRequest(workoutId: String, slug: String, proposed: String?) async throws {
        let env = workoutEnvelope(
            .exerciseSwapRequest,
            payload: .exerciseSwapRequest(
                V2.ExerciseSwapRequest(
                    workout_id: workoutId,
                    exercise_slug: slug,
                    proposed: proposed,
                    agent_id: "payne"
                )
            )
        )
        try await sendEnvelope(env)
    }

    func sendExerciseSwapConfirm(workoutId: String, original: String, new: String, persist: Bool) async throws {
        let env = workoutEnvelope(
            .exerciseSwapConfirm,
            payload: .exerciseSwapConfirm(
                V2.ExerciseSwapConfirm(
                    workout_id: workoutId,
                    original_slug: original,
                    new_slug: new,
                    persist: persist,
                    agent_id: "payne"
                )
            )
        )
        try await sendEnvelope(env)
    }

    func sendIntroRequest() async throws {
        let env = workoutEnvelope(
            .introRequest,
            payload: .introRequest(
                V2.IntroRequest(agent_id: "payne")
            )
        )
        try await sendEnvelope(env)
    }

    /// Drain the persistent `SetLogQueue` of any pending events and re-send
    /// each as a `set_log` envelope. Called on successful auth/reconnect by
    /// `WebSocketClientV2`. Stops on the first send failure so the next
    /// connect cycle can retry; runs a housekeeping prune on success.
    func drainSetLogQueue(_ queue: SetLogQueue) async {
        do {
            let pending = try queue.pending()
            for row in pending {
                do {
                    try await sendSetLog(row.event)
                    try queue.markDelivered(localId: row.localId)
                } catch {
                    Log.warn(.ws, "set_log drain failed at row \(row.localId): \(error)")
                    return
                }
            }
            try? queue.pruneDelivered(olderThan: Date().addingTimeInterval(-86_400))
        } catch {
            Log.warn(.ws, "set_log drain enumerate failed: \(error)")
        }
    }

    // MARK: - Control-event outbox (F4)
    //
    // Durable delivery for the three workout lifecycle envelopes
    // (`workout_complete` / `workout_abort` / `exercise_swap_confirm`). They used
    // to be fire-and-forget `send*` calls from ChatView — silently dropped when
    // the socket was down. Now the ChatView call sites enqueue into the
    // persistent `ControlEventQueue` and the transport drains it on auth (same
    // trigger + best-effort semantics as `drainSetLogQueue`). The `send*` methods
    // above are kept as the canonical wire builders; the drain reconstructs the
    // identical envelope from the persisted payload so the host sees no
    // difference — only *when* it arrives changed.

    /// Serialize a `WorkoutSession` into the `full_session_json` payload exactly
    /// as `sendWorkoutComplete` does, so the enqueued form is byte-identical to
    /// the direct send. Shared by both paths to prevent drift.
    static func buildWorkoutCompletePayload(_ session: WorkoutSession) throws -> V2.WorkoutComplete {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let data = try encoder.encode(session)
        let any = try JSONSerialization.jsonObject(with: data)
        let json = try V2.JSONValue.from(any)
        return V2.WorkoutComplete(
            workout_id: session.workoutId,
            full_session_json: json,
            agent_id: "payne"
        )
    }

    /// Rebuild the wire envelope for a persisted control event. Returns nil for
    /// an undecodable payload or an unknown kind — the drain treats that as a
    /// poison row and drops it rather than wedging the queue forever. `kind` +
    /// envelope `kind`/`type` match the direct `send*` methods exactly
    /// (complete = data, abort/swap = control).
    static func buildControlEnvelope(kind: String, payloadJson: String) -> V2.Envelope? {
        let data = Data(payloadJson.utf8)
        let decoder = JSONDecoder()
        let envKind: V2.Kind
        let type: V2.TypeTag
        let payload: V2.Payload
        switch ControlEventKind(rawValue: kind) {
        case .workoutComplete:
            guard let p = try? decoder.decode(V2.WorkoutComplete.self, from: data) else { return nil }
            envKind = .data; type = .workoutComplete; payload = .workoutComplete(p)
        case .workoutAbort:
            guard let p = try? decoder.decode(V2.WorkoutAbort.self, from: data) else { return nil }
            envKind = .control; type = .workoutAbort; payload = .workoutAbort(p)
        case .exerciseSwapConfirm:
            guard let p = try? decoder.decode(V2.ExerciseSwapConfirm.self, from: data) else { return nil }
            envKind = .control; type = .exerciseSwapConfirm; payload = .exerciseSwapConfirm(p)
        case nil:
            return nil
        }
        return V2.Envelope(
            v: V2.protocolVersion, kind: envKind, type: type,
            id: UUID().uuidString, seq: nil,
            ts: ISO8601DateFormatter().string(from: Date()),
            payload: payload
        )
    }

    /// Drain the persistent control-event outbox: re-send each pending workout
    /// lifecycle envelope, marking it delivered after the send lands. Called on
    /// successful auth/reconnect by `WebSocketClientV2`. Stops on the first send
    /// failure (socket down) so the next connect cycle retries the rest; a
    /// genuinely unbuildable row is dropped so it can't wedge the queue.
    func drainControlEventQueue(_ queue: ControlEventQueue) async {
        do {
            let pending = try queue.pending()
            for row in pending {
                guard let env = Self.buildControlEnvelope(kind: row.kind, payloadJson: row.payloadJson) else {
                    Log.warn(.ws, "control_event drain: dropping unbuildable row \(row.localId) kind=\(row.kind)")
                    try? queue.markDelivered(localId: row.localId)
                    continue
                }
                do {
                    try await sendEnvelope(env)
                    try queue.markDelivered(localId: row.localId)
                } catch {
                    Log.warn(.ws, "control_event drain failed at row \(row.localId): \(error)")
                    return
                }
            }
            try? queue.pruneDelivered(olderThan: Date().addingTimeInterval(-86_400))
        } catch {
            Log.warn(.ws, "control_event drain enumerate failed: \(error)")
        }
    }

    private func workoutEnvelope(_ type: V2.TypeTag, kind: V2.Kind = .control, payload: V2.Payload) -> V2.Envelope {
        V2.Envelope(
            v: V2.protocolVersion,
            kind: kind,
            type: type,
            id: UUID().uuidString,
            seq: nil,
            ts: ISO8601DateFormatter().string(from: Date()),
            payload: payload
        )
    }

    private static let workoutISOFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
}
