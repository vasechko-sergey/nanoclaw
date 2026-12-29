import GRDB
import SwiftUI
import XCTest
@testable import Jarvis

/// The message of a batch in the real chat list: what it shows, and that it changes in place.
@MainActor
final class FormBatchRowTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        try turnOnAccessibilityTree()
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        ChatImageStore.shared = ChatImageStore(baseURL: root)
    }

    override func tearDownWithError() throws {
        ChatImageStore.shared = ChatImageStore(baseURL: ChatImageStore.defaultBaseURL())
        try? FileManager.default.removeItem(at: root)
    }

    private func batch(_ n: Int, _ state: FormBatch.Clip.State, text: String = "") -> FormBatch {
        let sha = ChatImageStore.shared.write(UIGraphicsImageRenderer(size: CGSize(width: 90, height: 160)).pngData { c in
            UIColor.systemTeal.setFill()
            c.fill(CGRect(x: 0, y: 0, width: 90, height: 160))
        })
        return FormBatch(id: "2026-01-02-030405", text: text, clips: (1...n).map {
            FormBatch.Clip(n: $0, shotAt: Date(timeIntervalSince1970: Double($0)), duration: 10, file: "\($0).mov", thumb: sha, state: state)
        })
    }

    private func message(_ batch: FormBatch) throws -> ChatMessage {
        let dbq = try DatabaseQueue()
        try Schema.migrate(dbq)
        let store = ConversationStoreV2(writer: dbq)
        try store.insertFormBatch(batch)
        let rows = try dbq.read { try ConversationStoreV2.windowedRows($0, perAgent: 10) }
        let messages = rows.flatMap(WebSocketClientV2.toChatMessage)
        XCTAssertEqual(messages.count, 1)
        return messages[0]
    }

    func test_row_becomesOneMessageWithAtMostSixThumbnails() throws {
        let shown = try message(batch(10, .original, text: "спина"))
        XCTAssertEqual(shown.id, "form-2026-01-02-030405")
        XCTAssertEqual(shown.agentId, "payne")
        XCTAssertEqual(shown.role, .user)
        guard case .formBatch(let b, let thumbs) = shown.content else { return XCTFail("expected .formBatch") }
        XCTAssertEqual(b.clips.count, 10)
        XCTAssertEqual(thumbs.compactMap { $0 }.count, 6)
    }

    func test_list_showsTheState_andChangesItInPlace() throws {
        let screen = try HostedView(list(message(batch(10, .sending, text: "спина"))))
        screen.snapshot("1-sending")
        var said = screen.labels
        XCTAssertTrue(said.contains("10 видео"), "\(said)")
        XCTAssertTrue(said.contains("спина"), "\(said)")
        XCTAssertTrue(said.contains("Отправляю: 0 из 10. Экран можно погасить"), "\(said)")

        screen.show(try list(message(batch(10, .sent, text: "спина")), version: 1))
        screen.snapshot("2-sent")
        said = screen.labels
        XCTAssertTrue(said.contains("Отправлено"), "\(said)")
        XCTAssertFalse(said.contains { $0.contains("Отправляю") }, "\(said)")
    }

    func test_retry_isAButtonThatNamesTheRow() throws {
        var tapped: [String] = []
        let screen = try HostedView(list(message(batch(2, .failed)), onRetry: { tapped.append($0) }))
        screen.snapshot("3-failed")
        let button = try XCTUnwrap(screen.elements.first { $0.accessibilityLabel == "Не отправлено 2. Повторить" })
        XCTAssertTrue(button.accessibilityActivate())
        XCTAssertEqual(tapped, ["form-2026-01-02-030405"])
    }

    private func list(_ message: ChatMessage, version: Int = 0, onRetry: @escaping (String) -> Void = { _ in }) -> some View {
        MessageListView(messages: [message], agentId: "payne", isBusy: false, messagesVersion: version,
                        onImageTap: { _, _ in }, onFeedback: { _, _ in }, onActionTap: { _, _, _ in },
                        onRetry: onRetry, onMessageRead: { _ in }, onScrolledUpChange: { _ in }, scrollToBottomToken: 0)
            .background(Theme.background)
    }
}
