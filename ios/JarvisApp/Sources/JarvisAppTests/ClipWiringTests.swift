import XCTest
@testable import Jarvis

@MainActor
final class ClipWiringTests: XCTestCase {
    private var before: ((@escaping () -> Void) -> Void)?

    override func setUp() { before = AppDelegate.clipUploadsWoke }
    override func tearDown() { AppDelegate.clipUploadsWoke = before }

    func test_coordinator_makesTheSender_andTakesTheWakeUp() {
        AppDelegate.clipUploadsWoke = nil
        let coordinator = AppCoordinator(settings: AppSettings())
        XCTAssertNotNil(coordinator.formSender)
        XCTAssertNotNil(AppDelegate.clipUploadsWoke)
    }

    func test_wakeUpWithNobodyToTakeIt_isAnsweredAtOnce() {
        AppDelegate.clipUploadsWoke = nil
        var done = false
        AppDelegate().application(.shared, handleEventsForBackgroundURLSession: "x") { done = true }
        XCTAssertTrue(done, "else the system thinks the app hangs")
    }

    func test_wakeUp_isAnsweredWhenTheSessionHasNoMoreNews() {
        AppDelegate.clipUploadsWoke = { FormSession.system.woken(done: $0) }
        var done = false
        AppDelegate().application(.shared, handleEventsForBackgroundURLSession: "x") { done = true }
        XCTAssertFalse(done)
        FormSession.system.urlSessionDidFinishEvents(forBackgroundURLSession: .shared)
        XCTAssertTrue(done)
    }
}
