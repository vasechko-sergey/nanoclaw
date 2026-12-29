import Foundation
import Network

/// Текущий тип сетевого соединения для контекста агента ("wifi" / "cellular" / "offline").
/// Также вызывает `onSatisfied` каждый раз когда сеть становится доступной — используется
/// `WebSocketClient` для немедленного реконнекта на переключении wifi/cellular.
final class ConnectivityMonitor {
    static let shared = ConnectivityMonitor()

    /// Posted on the main queue each time the network comes or goes.
    static let changed = Notification.Name("ConnectivityMonitor.changed")

    private let monitor = NWPathMonitor()
    private(set) var status = ""
    private var lastStatus: NWPath.Status = .satisfied

    /// Called when network path transitions from unsatisfied → `.satisfied`. Dispatched on the main queue.
    var onSatisfied: (() -> Void)?

    private init() {
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            if path.status != .satisfied {
                self.status = "offline"
            } else if path.usesInterfaceType(.wifi) {
                self.status = "wifi"
            } else if path.usesInterfaceType(.cellular) {
                self.status = "cellular"
            } else {
                self.status = "online"
            }

            if (path.status == .satisfied) != (self.lastStatus == .satisfied) {
                DispatchQueue.main.async { NotificationCenter.default.post(name: Self.changed, object: nil) }
            }
            let transitionedToSatisfied = path.status == .satisfied && self.lastStatus != .satisfied
            self.lastStatus = path.status
            if transitionedToSatisfied {
                DispatchQueue.main.async { self.onSatisfied?() }
            }
        }
        monitor.start(queue: DispatchQueue(label: "connectivity.monitor"))
    }
}
