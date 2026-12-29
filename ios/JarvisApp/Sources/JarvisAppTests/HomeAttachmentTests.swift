import SwiftUI
import XCTest
@testable import Jarvis

/// What is chosen on the home screen reaches the chat.
@MainActor
final class HomeAttachmentTests: XCTestCase {
    private var token: String?

    override func setUp() {
        // With a token the home screen would ask a real server for the state.
        token = UserDefaults.standard.string(forKey: "bearerToken")
        UserDefaults.standard.removeObject(forKey: "bearerToken")
    }

    override func tearDown() { UserDefaults.standard.set(token, forKey: "bearerToken") }

    private let photo = DraftAttachment.file(data: Data(count: 10), name: "p.jpg", mimeType: "image/jpeg")
    private let huge = DraftAttachment.file(data: Data(count: AttachmentLimit.bytes + 1), name: "v.mov", mimeType: "video/quicktime")

    func test_whatIsTakenOrRefusedCounts_removingDoesNot() {
        let intake = FileIntake()
        var drafts: [DraftAttachment] = []
        intake.add(photo, to: &drafts, videoHint: false)
        XCTAssertEqual(intake.arrivals, 1)
        drafts.removeAll()
        intake.clear()
        XCTAssertEqual(intake.arrivals, 1)
        intake.add(huge, to: &drafts, videoHint: false)
        XCTAssertEqual(intake.arrivals, 2)
        // The same file chosen and refused once more: the line reads the same, the choice is new.
        intake.clear()
        intake.add(huge, to: &drafts, videoHint: false)
        XCTAssertEqual(intake.arrivals, 3)
    }

    private final class Box { var drafts: [DraftAttachment] = []; var opened: [String?] = [] }

    private func home(_ box: Box, _ intake: FileIntake) -> (HostedView, () -> Void) {
        let settings = AppSettings(), coordinator = AppCoordinator(settings: settings), active = ActiveAgentState()
        func view() -> some View {
            OrbHomeView(coordinator: coordinator,
                        drafts: Binding(get: { box.drafts }, set: { box.drafts = $0 }), intake: intake,
                        onStartChat: { box.opened.append($0) }, onStartVoiceChat: {}, onContinueChat: {})
                .environment(active).environment(settings).environment(coordinator)
        }
        let screen = HostedView(view())
        return (screen, { screen.show(view()) })
    }

    func test_unsentFilesOfTheChat_doNotThrowTheOwnerOut() {
        let box = Box(), intake = FileIntake()
        intake.add(photo, to: &box.drafts, videoHint: false)
        intake.add(photo, to: &box.drafts, videoHint: false)
        let (_, redraw) = home(box, intake)
        XCTAssertEqual(box.opened.count, 0, "back from the chat with files in it")
        box.drafts.removeLast()
        redraw()
        XCTAssertEqual(box.opened.count, 0, "removing a file opens nothing")
        XCTAssertEqual(box.drafts.count, 1)
    }

    func test_aChoice_opensTheChat() {
        let box = Box(), intake = FileIntake()
        let (_, redraw) = home(box, intake)
        intake.add(photo, to: &box.drafts, videoHint: false)
        redraw()
        XCTAssertEqual(box.opened, [nil])
    }

    func test_aRefusedFile_opensTheChatToo() {
        let box = Box(), intake = FileIntake()
        let (_, redraw) = home(box, intake)
        intake.add(huge, to: &box.drafts, videoHint: false)
        redraw()
        XCTAssertEqual(box.opened, [nil])
        XCTAssertNotNil(intake.notice)
    }
}
