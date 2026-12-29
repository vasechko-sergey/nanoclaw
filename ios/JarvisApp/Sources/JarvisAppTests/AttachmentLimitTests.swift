import GRDB
import SwiftUI
import XCTest
@testable import Jarvis

/// One message carries at most 30 MB: a bigger one closes the connection and is sent again for ever.
@MainActor
final class AttachmentLimitTests: XCTestCase {
    private let mb = 1024 * 1024
    private var root: URL!

    override func setUpWithError() throws {
        try turnOnAccessibilityTree()
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        ChatImageStore.shared = ChatImageStore(baseURL: root.appendingPathComponent("images"))
    }

    override func tearDownWithError() throws {
        ChatImageStore.shared = ChatImageStore(baseURL: ChatImageStore.defaultBaseURL())
        try? FileManager.default.removeItem(at: root)
    }

    /// A file of that size which takes no room on the disk.
    private func file(_ name: String, _ bytes: Int) throws -> URL {
        let url = root.appendingPathComponent(name)
        XCTAssertTrue(FileManager.default.createFile(atPath: url.path, contents: nil))
        let handle = try FileHandle(forWritingTo: url)
        try handle.truncate(atOffset: UInt64(bytes))
        try handle.close()
        return url
    }

    private func chosen(_ files: [URL], beside drafts: [DraftAttachment] = [], videoHint: Bool = false)
        -> (names: [String], notice: String?) {
        let intake = FileIntake()
        var list = drafts
        intake.add(files: files, to: &list, videoHint: videoHint)
        return (list.dropFirst(drafts.count).map(\.name), intake.notice)
    }

    private let tail = ". В одно сообщение помещается до 30 МБ."

    func test_rule() {
        XCTAssertTrue(AttachmentLimit.fits(30 * mb, beside: 0))
        XCTAssertFalse(AttachmentLimit.fits(30 * mb + 1, beside: 0))
        XCTAssertTrue(AttachmentLimit.fits(10 * mb, beside: 20 * mb))
        XCTAssertFalse(AttachmentLimit.fits(10 * mb + 1, beside: 20 * mb))
    }

    func test_oneTooBig_isNotTaken_theSmallerOnesAre() throws {
        let got = chosen([try file("a.pdf", mb), try file("IMG_1.mov", 212 * mb), try file("b.pdf", mb)])
        XCTAssertEqual(got.names, ["a.pdf", "b.pdf"])
        XCTAssertEqual(got.notice, "Не взял: «IMG_1.mov» (212 МБ)" + tail)
    }

    func test_tooBigOnlyTogether_andExactlyTheLimit() throws {
        let got = chosen([try file("a.bin", 20 * mb), try file("b.bin", 11 * mb), try file("c.bin", 10 * mb), try file("d.bin", 1)])
        XCTAssertEqual(got.names, ["a.bin", "c.bin"])
        XCTAssertEqual(got.notice, "Не взял: «b.bin» (11 МБ), «d.bin» (1 МБ)" + tail)
    }

    func test_photosAlreadyChosen_count() throws {
        let photo = DraftAttachment.file(data: Data(count: 29 * mb), name: "p.bin", mimeType: "application/octet-stream")
        let got = chosen([try file("a.bin", mb + 1), try file("b.bin", mb)], beside: [photo])
        XCTAssertEqual(got.names, ["b.bin"])
        XCTAssertEqual(got.notice, "Не взял: «a.bin» (2 МБ)" + tail, "rounded up, never to what would fit")
    }

    func test_aPhotoAfterTheFiles_countsToo() {
        let intake = FileIntake()
        var list = [DraftAttachment.file(data: Data(count: 30 * mb), name: "a.bin", mimeType: "application/octet-stream")]
        intake.add(.file(data: Data(count: 1), name: "photo.jpg", mimeType: "image/jpeg"), to: &list, videoHint: false)
        XCTAssertEqual(list.count, 1)
        XCTAssertEqual(intake.notice, "Не взял: «photo.jpg» (1 МБ)" + tail)
    }

    func test_sizeIsAskedBeforeTheFileIsRead() throws {
        let url = try file("locked.bin", 40 * mb)
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: url.path)
        XCTAssertEqual(chosen([url]).notice, "Не взял: «locked.bin» (40 МБ)" + tail)
    }

    func test_aRefusedVideoWithPayne_getsTheWayThatWorks() throws {
        let video = try file("IMG_1.MOV", 212 * mb), other = try file("x.zip", 40 * mb)
        let hint = " Видео для разбора выбирай в «Фото и видео»."
        XCTAssertEqual(chosen([video], videoHint: true).notice, "Не взял: «IMG_1.MOV» (212 МБ)" + tail + hint)
        XCTAssertEqual(chosen([video]).notice, "Не взял: «IMG_1.MOV» (212 МБ)" + tail)
        XCTAssertEqual(chosen([other], videoHint: true).notice, "Не взял: «x.zip» (40 МБ)" + tail)
    }

    func test_theLineGoes() throws {
        let intake = FileIntake()
        var list: [DraftAttachment] = []
        intake.add(files: [try file("big.bin", 40 * mb)], to: &list, videoHint: false)
        XCTAssertNotNil(intake.notice)
        intake.clear()      // the next choice, a change of agent
        XCTAssertNil(intake.notice)
        intake.add(files: [try file("small.bin", 1)], to: &list, videoHint: false)
        XCTAssertNil(intake.notice, "nothing of the earlier choice comes back")
    }

    func test_inputBar_showsTheLine_andSendingEndsIt() throws {
        let intake = FileIntake()
        var list: [DraftAttachment] = []
        intake.add(files: [try file("big.bin", 40 * mb)], to: &list, videoHint: false)
        var sends = 0
        let screen = HostedView(UnifiedInputBar(text: .constant("привет"), inputViaVoice: .constant(false),
                                                drafts: .constant([]), intake: intake, commands: [],
                                                autoStartVoice: .constant(false), onSend: { sends += 1 }))
        XCTAssertTrue(screen.labels.contains { $0.hasPrefix("Не взял: «big.bin»") }, "\(screen.labels)")
        let arrow = try XCTUnwrap(screen.elements.first { $0.accessibilityLabel == "Отправить" })
        XCTAssertTrue(arrow.accessibilityActivate())
        XCTAssertEqual(sends, 1)
        XCTAssertNil(intake.notice)
    }

    // MARK: – What got in all the same

    private func stored(_ store: ConversationStoreV2, _ id: String, sizes: [Int]) throws {
        // The size is what the attachment says of itself; the bytes here are a token.
        try store.insertOutboundUserMessage(id: id, text: "", attachments: sizes.map {
            V2.Attachment(id: UUID().uuidString, kind: "file", name: "v.mov", mime_type: "video/quicktime",
                          byte_size: $0, bytes_base64: "AAAA", remote_id: nil)
        }, context: nil)
    }

    private func sentIds(_ socket: MockWebSocket) -> [String] {
        socket.sent.compactMap { try? JSONDecoder().decode(V2.Envelope.self, from: $0) }
            .filter { $0.type == .message }.map(\.id)
    }

    private func transport() throws -> (ConversationStoreV2, MockWebSocket, TransportV2) {
        let dbq = try DatabaseQueue()
        try Schema.migrate(dbq)
        let store = ConversationStoreV2(writer: dbq), socket = MockWebSocket()
        return (store, socket, TransportV2(store: store, socket: socket, token: "tok", ackTimeoutSeconds: 60))
    }

    func test_anOversizedRow_isNeverSent_whatIsBehindItGoesOut_alsoAfterAReconnect() async throws {
        let (store, socket, link) = try transport()
        try stored(store, "big", sizes: [20 * mb, 10 * mb + 1])
        try await Task.sleep(for: .milliseconds(5))
        try stored(store, "full", sizes: [30 * mb])
        try await link.handleAuthOk(lastSeenOutboundSeq: 0)
        XCTAssertEqual(sentIds(socket), ["full"])
        XCTAssertEqual(try store.fetchById("big")?.status, .failed)
        XCTAssertEqual(try store.fetchById("big")?.failureReason, "files over 30 MB")

        try await link.handleAuthOk(lastSeenOutboundSeq: 0)     // the connection came again
        XCTAssertEqual(sentIds(socket), ["full", "full"])

        try store.resetFailedToQueued(id: "big")                // «Повторить»
        try await link.tickDispatcher()
        XCTAssertEqual(sentIds(socket), ["full", "full"])
        XCTAssertEqual(try store.fetchById("big")?.status, .failed)
        await link.disconnect()
    }

    /// The row an earlier build left behind: taken for sending, never acknowledged.
    func test_anOversizedRowStuckInSending_isStopped() async throws {
        let (store, socket, link) = try transport()
        try stored(store, "big", sizes: [40 * mb])
        try store.markSending(id: "big", seq: 5)
        try await link.handleAuthOk(lastSeenOutboundSeq: 4)
        XCTAssertEqual(sentIds(socket), [])
        XCTAssertEqual(try store.fetchById("big")?.status, .failed)
        await link.disconnect()
    }

    // MARK: – The timer of an acknowledgement

    func test_aTimerReplacedByANewOne_sendsNothing() async throws {
        let (store, socket, link) = try transport()
        try stored(store, "m", sizes: [mb])
        try await link.handleAuthOk(lastSeenOutboundSeq: 0)
        try await link.handleAuthOk(lastSeenOutboundSeq: 0)     // sends again, with a new timer
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(sentIds(socket), ["m", "m"])
        XCTAssertEqual(try store.fetchById("m")?.status, .sending)
        await link.disconnect()
    }

    func test_anAcknowledgedMessage_isNotSentAgain() async throws {
        let (store, socket, link) = try transport()
        try stored(store, "m", sizes: [mb])
        try await link.handleAuthOk(lastSeenOutboundSeq: 0)
        let ack = V2.Envelope(v: V2.protocolVersion, kind: .ack, type: .ack, id: UUID().uuidString, seq: nil,
                              ts: ISO8601DateFormatter().string(from: Date()), payload: .ack(V2.Ack(id: "m", seq: 1)))
        try await link.handleIncoming(try JSONEncoder().encode(ack))
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(sentIds(socket), ["m"])
        XCTAssertEqual(try store.fetchById("m")?.status, .sent)
    }

    /// The row is on the screen when the guard marks it.
    func test_aRowOnTheScreen_getsTheFailedMark() throws {
        var message = ChatMessage.file("m1", role: .user,
                                       info: FileInfo(name: "v.mov", size: 40_000_000, mimeType: "video/quicktime", url: nil, thumbnail: nil),
                                       timestamp: Date())
        message.deliveryStatus = .sending
        func list(_ message: ChatMessage, _ version: Int) -> some View {
            MessageListView(messages: [message], agentId: "payne", isBusy: false, messagesVersion: version,
                            onImageTap: { _, _ in }, onFeedback: { _, _ in }, onActionTap: { _, _, _ in },
                            onRetry: { _ in }, onMessageRead: { _ in }, onScrolledUpChange: { _ in }, scrollToBottomToken: 0)
        }
        let screen = HostedView(list(message, 0))
        XCTAssertFalse(screen.labels.contains("Повторить отправку"), "\(screen.labels)")
        message.deliveryStatus = .failed
        screen.show(list(message, 1))
        XCTAssertTrue(screen.labels.contains("Повторить отправку"), "\(screen.labels)")
    }

    /// A document alone has no text row to carry the mark.
    func test_failedFileRow_saysSo_andOffersTheRetry() throws {
        var message = ChatMessage.file("m1", role: .user,
                                       info: FileInfo(name: "v.mov", size: 40_000_000, mimeType: "video/quicktime", url: nil, thumbnail: nil),
                                       timestamp: Date())
        message.rowId = "m"
        message.deliveryStatus = .failed
        var retried: [String] = []
        let screen = HostedView(MessageRow(message: message, isLast: true, onRetry: { retried.append($0) }))
        let button = try XCTUnwrap(screen.elements.first { $0.accessibilityLabel == "Повторить отправку" }, "\(screen.labels)")
        XCTAssertTrue(button.accessibilityActivate())
        XCTAssertEqual(retried, ["m"])
        message.deliveryStatus = .sent
        XCTAssertFalse(HostedView(MessageRow(message: message, isLast: true)).labels.contains("Повторить отправку"))
    }
}
