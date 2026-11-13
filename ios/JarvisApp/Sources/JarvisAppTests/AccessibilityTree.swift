import XCTest

/// The render tests read what the runner shows through the accessibility tree of
/// a hosted SwiftUI view. SwiftUI builds that tree only while the app has
/// accessibility on. On the iOS 27.2 simulator the test host starts with it off
/// and nothing turns it on, so `_UIHostingView.accessibilityElements` came back
/// `[]` and every render test read nothing, though the screen drew fine
/// (2026-11-13). A longer run-loop spin does not help; the switch does, at once.
///
/// The switch is a simulator-wide preference that outlives the test run, so each
/// test puts back what it found.
enum AppAccessibility {
    private typealias Getter = @convention(c) () -> Bool
    private typealias Setter = @convention(c) (Bool) -> Void

    struct Unavailable: Error, CustomStringConvertible {
        let description: String
    }

    private static func symbol(_ name: String) throws -> UnsafeMutableRawPointer {
        guard let lib = dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW) else {
            throw Unavailable(description: "libAccessibility.dylib did not load")
        }
        guard let sym = dlsym(lib, name) else {
            throw Unavailable(description: "libAccessibility has no \(name)")
        }
        return sym
    }

    static func isOn() throws -> Bool {
        unsafeBitCast(try symbol("_AXSApplicationAccessibilityEnabled"), to: Getter.self)()
    }

    static func set(_ on: Bool) throws {
        unsafeBitCast(try symbol("_AXSApplicationAccessibilitySetEnabled"), to: Setter.self)(on)
    }
}

extension XCTestCase {
    /// Turns app accessibility on for this test and back to what it was after it.
    /// Call from `setUpWithError` in any test that reads a hosted view's
    /// accessibility tree.
    func turnOnAccessibilityTree() throws {
        let was = try AppAccessibility.isOn()
        try AppAccessibility.set(true)
        addTeardownBlock { _ = try? AppAccessibility.set(was) }
    }
}
