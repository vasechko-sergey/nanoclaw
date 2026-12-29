import SwiftUI
import XCTest

/// A view on the screen of the test host, read through the accessibility tree.
/// Call `turnOnAccessibilityTree()` in `setUpWithError`.
@MainActor
struct HostedView {
    private let window: UIWindow

    init(_ view: some View) {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow()
        window.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        show(view)
        window.makeKeyAndVisible()
        letItDraw()
    }

    /// The same view with other values keeps its state, as in the app.
    func show(_ view: some View) {
        if let host = window.rootViewController as? UIHostingController<AnyView> {
            host.rootView = AnyView(view)
            letItDraw()
        } else {
            window.rootViewController = UIHostingController(rootView: AnyView(view))
        }
    }

    var labels: [String] { elements.compactMap(\.accessibilityLabel) }

    var elements: [NSObject] {
        var out: [NSObject] = []
        func walk(_ o: NSObject, _ depth: Int) {
            guard depth < 40 else { return }
            if o.accessibilityLabel?.isEmpty == false { out.append(o) }
            for e in (o.accessibilityElements as? [NSObject]) ?? [] { walk(e, depth + 1) }
            if let v = o as? UIView { v.subviews.forEach { walk($0, depth + 1) } }
        }
        walk(window, 0)
        return out
    }

    /// For a look by eye, in the Documents of the test host.
    func snapshot(_ name: String) {
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        try? image.pngData()?.write(to: docs.appendingPathComponent("form-\(name).png"))
    }

    private func letItDraw() { RunLoop.main.run(until: Date().addingTimeInterval(0.6)) }
}
