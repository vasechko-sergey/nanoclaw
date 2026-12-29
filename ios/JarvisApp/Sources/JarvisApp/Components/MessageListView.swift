import SwiftUI
import UIKit

/// UIKit-backed chat list, **inverted** (transform-flipped) so the newest message
/// sits at content-offset 0 — the visual bottom. Inversion makes "scroll to
/// bottom" a content-offset reset that needs NO knowledge of content size, so the
/// list lands on the newest message instantly even with self-sizing cells whose
/// heights settle after layout — eliminating the top→bottom scroll/slide a
/// non-inverted jump-to-bottom hit on tall-content (big-table) agents. Cells host
/// the existing SwiftUI `MessageRow` / `DateSeparator` / `ThinkingRow` via
/// `UIHostingConfiguration`; each cell is un-flipped so its content is upright.
struct MessageListView: UIViewRepresentable {
    let messages: [ChatMessage]
    let agentId: String
    let isBusy: Bool
    /// O(1) change token from `WebSocketClientV2.messagesVersion`. `update()`
    /// fast-path early-returns when this (plus agent/busy/resume) is unchanged,
    /// so the per-body-pass snapshot rebuild only runs when data actually moved.
    var messagesVersion: Int = 0
    var onImageTap: (UIImage, String?) -> Void
    var onFeedback: (String, MessageFeedback) -> Void
    var onActionTap: (String, String, String) -> Void
    var onWorkoutStart: ((WorkoutPlan, String) -> Void)? = nil
    var onWorkoutCancel: ((String) -> Void)? = nil
    var onRetry: (String) -> Void
    var onMessageRead: (String) -> Void
    var audioPlayer: AudioPlaybackService?
    /// Called (main thread) when the at-bottom state flips. The parent wraps the
    /// state write in an animation so the FAB animates in/out.
    var onScrolledUpChange: (Bool) -> Void
    /// Incremented by the FAB tap to request an animated jump to the bottom.
    var scrollToBottomToken: Int
    /// T3.6 — messageId of the persisted active-workout record, if any. The
    /// matching `WorkoutPlanRow` flips its CTA to "Продолжить тренировку" and
    /// routes the tap through `onWorkoutStart` to resume instead of preview.
    var resumeMessageId: String? = nil

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UICollectionView {
        var config = UICollectionLayoutListConfiguration(appearance: .plain)
        config.showsSeparators = false
        config.backgroundColor = .clear
        let layout = UICollectionViewCompositionalLayout.list(using: config)
        let cv = UICollectionView(frame: .zero, collectionViewLayout: layout)
        cv.backgroundColor = .clear
        cv.keyboardDismissMode = .none
        cv.alwaysBounceVertical = true
        cv.contentInsetAdjustmentBehavior = .always
        // Inverted: flip vertically so item 0 (newest) renders at the bottom and
        // the bottom is the MINIMUM content offset.
        cv.transform = CGAffineTransform(scaleX: 1, y: -1)
        // A flipped vertical indicator would sit on the wrong side; hide it (the
        // FAB provides jump-to-bottom).
        cv.showsVerticalScrollIndicator = false
        cv.delegate = context.coordinator
        // Tap-to-dismiss: tapping the chat area (not the keyboard) resigns the
        // input bar's first responder. cancelsTouchesInView=false + simultaneous
        // recognition (delegate) so cell taps — action buttons, images, the
        // workout card — still fire. The UIKit list otherwise swallows the taps
        // that a SwiftUI .onTapGesture used to catch before the rewrite.
        let tap = UITapGestureRecognizer(target: context.coordinator,
                                         action: #selector(Coordinator.handleDismissTap))
        tap.cancelsTouchesInView = false
        tap.delegate = context.coordinator
        cv.addGestureRecognizer(tap)
        context.coordinator.configureDataSource(cv)
        context.coordinator.observeKeyboard()
        return cv
    }

    func updateUIView(_ cv: UICollectionView, context: Context) {
        context.coordinator.update(parent: self, collectionView: cv)
    }

    static func dismantleUIView(_ cv: UICollectionView, coordinator: Coordinator) {
        coordinator.teardown()
    }

    final class Coordinator: NSObject, UICollectionViewDelegate, UIGestureRecognizerDelegate {
        private var parent: MessageListView
        private var dataSource: UICollectionViewDiffableDataSource<Int, ChatListItem>!
        private weak var collectionView: UICollectionView?
        private var messagesById: [String: ChatMessage] = [:]
        private var lastAgentId: String?
        private var lastToken: Int = 0
        private var wasAtBottom = true
        private var lastPushedScrolledUp: Bool?
        /// Last-applied value of `parent.resumeMessageId`. Changes here don't
        /// affect the diffable identity of any row (item ids are the same), so
        /// `apply(snap)` alone won't reconfigure the visible cell — `reconfigureItems`
        /// is the only way to make the workout card's CTA re-render when the
        /// active workout starts or finishes/aborts.
        private var lastResumeMessageId: String?
        /// Fast-path guard state for `update()` — last-applied version/busy.
        /// `lastVersion = -1` forces the first pass to run (version starts at 0).
        private var lastVersion: Int = -1
        private var lastIsBusy = false

        init(_ parent: MessageListView) { self.parent = parent }

        func configureDataSource(_ cv: UICollectionView) {
            collectionView = cv
            // One registration PER item kind. A single shared registration made a
            // reused cell host different SwiftUI types (DateSeparator → ThinkingRow
            // → MessageRow), so UIHostingConfiguration's content-view TYPE changed
            // on reuse — forcing UIKit to replace the whole content view instead of
            // updating in place (the "existing content view does not support the new
            // configuration … which is expensive" console warning). Splitting by kind
            // means each cell only ever hosts one content-view type → in-place update.
            //
            // The collection view is y-flipped (inverted list); each cell's
            // contentView is counter-flipped in `InvertedListCell.layoutSubviews`
            // (UIKit layer, not a SwiftUI scaleEffect) so hosted content renders
            // upright without baking a −1 transform into the context-menu preview
            // snapshot. See `InvertedListCell`.
            let dateReg = UICollectionView.CellRegistration<InvertedListCell, Date> { cell, _, day in
                Self.prepareCell(cell)
                cell.contentConfiguration = UIHostingConfiguration {
                    DateSeparator(date: day)
                }
                .margins(.all, 0)
            }
            let thinkingReg = UICollectionView.CellRegistration<InvertedListCell, Int> { cell, _, _ in
                Self.prepareCell(cell)
                cell.contentConfiguration = UIHostingConfiguration {
                    ThinkingRow(detail: nil)
                }
                .margins(.all, 0)
            }
            let messageReg = UICollectionView.CellRegistration<InvertedListCell, String> { [weak self] cell, _, id in
                Self.prepareCell(cell)
                guard let self, let msg = self.messagesById[id] else {
                    cell.contentConfiguration = nil
                    return
                }
                let isLast = (self.parent.messages.last?.id == id)
                cell.contentConfiguration = UIHostingConfiguration {
                    MessageRow(
                        message: msg,
                        isLast: isLast,
                        onImageTap: self.parent.onImageTap,
                        onFeedback: self.parent.onFeedback,
                        onActionTap: self.parent.onActionTap,
                        onWorkoutStart: self.parent.onWorkoutStart,
                        onWorkoutCancel: self.parent.onWorkoutCancel,
                        onRetry: self.parent.onRetry,
                        audioPlayer: self.parent.audioPlayer,
                        resumeMessageId: self.parent.resumeMessageId
                    )
                }
                .margins(.all, 0)
            }
            dataSource = UICollectionViewDiffableDataSource<Int, ChatListItem>(collectionView: cv) { cv, indexPath, item in
                switch item {
                case .date(let day):
                    return cv.dequeueConfiguredReusableCell(using: dateReg, for: indexPath, item: day)
                case .thinking:
                    return cv.dequeueConfiguredReusableCell(using: thinkingReg, for: indexPath, item: 0)
                case .message(let id):
                    return cv.dequeueConfiguredReusableCell(using: messageReg, for: indexPath, item: id)
                }
            }
        }

        /// Transparent cell background (the chat surface paints its own). The
        /// inverted-list counter-flip is NOT set here: a `contentView.transform`
        /// assigned at registration time is reset to identity when
        /// `UIHostingConfiguration` installs its hosting view on first layout — so
        /// content rendered upside-down until a scroll recycled the cell. The flip
        /// now lives in `InvertedListCell.layoutSubviews`, which re-asserts it after
        /// every layout (and still keeps it off the SwiftUI layer so the
        /// context-menu preview stays upright — F40). See `InvertedListCell`.
        private static func prepareCell(_ cell: UICollectionViewListCell) {
            var bg = UIBackgroundConfiguration.listCell()
            bg.backgroundColor = .clear
            cell.backgroundConfiguration = bg
        }

        func update(parent: MessageListView, collectionView cv: UICollectionView) {
            self.parent = parent

            let agentChanged = (lastAgentId != parent.agentId)
            let tokenChanged = (parent.scrollToBottomToken != lastToken)
            let resumeChanged = (lastResumeMessageId != parent.resumeMessageId)
            let versionChanged = (lastVersion != parent.messagesVersion)
            let busyChanged = (lastIsBusy != parent.isBusy)

            // SwiftUI re-runs `updateUIView` on EVERY ChatView body pass (this
            // struct holds closures → not Equatable → can't be diffed away), but the
            // data only moves when version/agent/busy/resume changes. Skip the O(n)
            // dictionary + snapshot rebuild + diff when nothing material changed. An
            // explicit FAB scroll (token) shares no version bump → honor it here.
            if !versionChanged && !agentChanged && !resumeChanged && !busyChanged {
                if tokenChanged {
                    lastToken = parent.scrollToBottomToken
                    wasAtBottom = nearBottom(cv)
                    pinToNewest(cv, animated: true)
                }
                return
            }
            lastVersion = parent.messagesVersion
            lastIsBusy = parent.isBusy

            // F21: a persisted-feedback flip keeps the row's diffable id, so the
            // `apply` identity diff below is a no-op for it and the on-screen cell
            // keeps its stale thumb (same problem the resume path handles). Diff
            // feedback against the previous map BEFORE replacing it, then
            // reconfigure the changed ids so `MessageRow` re-renders in place.
            // A batch of clips changes its line and bar the same way, and a row
            // that was not sent gets its mark.
            let newById = Dictionary(parent.messages.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
            var changedInPlace: [ChatListItem] = []
            for (id, newMsg) in newById {
                if let old = messagesById[id], old.feedback != newMsg.feedback || old.formBatch != newMsg.formBatch
                    || old.deliveryStatus != newMsg.deliveryStatus {
                    changedInPlace.append(.message(id))
                }
            }
            self.messagesById = newById
            // Inverted list → newest first (index 0 = visual bottom). Reversing the
            // oldest-first builder output keeps date separators correctly placed
            // (a separator ends up just above the first message of its day on screen).
            let items = Array(buildChatItems(parent.messages, isBusy: parent.isBusy).reversed())
            if agentChanged { lastAgentId = parent.agentId }
            if tokenChanged { lastToken = parent.scrollToBottomToken }
            wasAtBottom = nearBottom(cv)
            let stick = wasAtBottom

            // Detect resumeMessageId change (workout started, finished, or
            // aborted). Snapshot identity for the card row doesn't change
            // (its ChatListItem.message(id) hashes the same), so `apply`
            // alone leaves the already-dequeued cell holding stale
            // `isResuming`. Explicitly `reconfigureItems` on both the OLD
            // and NEW ids so `MessageRow` re-runs and `WorkoutPlanRow` picks
            // up the new `isResuming` flag.
            let oldResumeId = lastResumeMessageId
            if resumeChanged { lastResumeMessageId = parent.resumeMessageId }

            var snap = NSDiffableDataSourceSnapshot<Int, ChatListItem>()
            snap.appendSections([0])
            snap.appendItems(items, toSection: 0)

            // Reconfigure rows whose content changed in place but kept their
            // diffable id (so `apply`'s identity diff skips them): the resume flag
            // (workout start/finish/abort), F21 feedback toggles, batches of clips. `apply` alone
            // would leave those visible cells stale.
            let itemSet = Set(items)
            var reconfigure = Set(changedInPlace)
            if resumeChanged {
                for id in [oldResumeId, parent.resumeMessageId].compactMap({ $0 }) {
                    reconfigure.insert(.message(id))
                }
            }
            reconfigure = reconfigure.filter { itemSet.contains($0) }
            if !reconfigure.isEmpty {
                snap.reconfigureItems(Array(reconfigure))
            }

            if agentChanged {
                // Switch: apply non-animated, then pin to newest (the MINIMUM
                // offset). Offset-min needs no content size, so it is correct
                // immediately — even before self-sizing settles — with no visible
                // scroll or slide.
                dataSource.apply(snap, animatingDifferences: false)
                pinToNewest(cv, animated: false)
            } else {
                dataSource.apply(snap, animatingDifferences: true) { [weak self] in
                    guard let self, let cv = self.collectionView else { return }
                    if tokenChanged || stick { self.pinToNewest(cv, animated: true) }
                }
            }
        }

        /// Pin to the newest message = the MINIMUM content offset (top of the
        /// inverted scroll range = the visual bottom). Independent of content size.
        func pinToNewest(_ cv: UICollectionView, animated: Bool) {
            let minY = -cv.adjustedContentInset.top
            cv.setContentOffset(CGPoint(x: cv.contentOffset.x, y: minY), animated: animated)
        }

        /// "At bottom" in the inverted list = near the minimum offset (newest).
        private func nearBottom(_ cv: UICollectionView) -> Bool {
            (cv.contentOffset.y + cv.adjustedContentInset.top) <= 160
        }

        // MARK: UICollectionViewDelegate

        func scrollViewDidScroll(_ scrollView: UIScrollView) {
            guard let cv = collectionView else { return }
            let up = !nearBottom(cv)
            guard up != lastPushedScrolledUp else { return }
            lastPushedScrolledUp = up
            DispatchQueue.main.async { [weak self] in self?.parent.onScrolledUpChange(up) }
        }

        func collectionView(_ collectionView: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt indexPath: IndexPath) {
            guard let item = dataSource.itemIdentifier(for: indexPath),
                  case .message(let id) = item,
                  let msg = messagesById[id], msg.role == .assistant else { return }
            parent.onMessageRead(msg.rowId ?? id)
        }

        // MARK: Keyboard — re-pin to newest if we were at the bottom

        func observeKeyboard() {
            let nc = NotificationCenter.default
            nc.addObserver(self, selector: #selector(keyboardChange),
                           name: UIResponder.keyboardWillShowNotification, object: nil)
            nc.addObserver(self, selector: #selector(keyboardChange),
                           name: UIResponder.keyboardWillHideNotification, object: nil)
        }

        @objc private func keyboardChange() {
            guard wasAtBottom, let cv = collectionView else { return }
            DispatchQueue.main.async { [weak self] in self?.pinToNewest(cv, animated: false) }
        }

        func teardown() { NotificationCenter.default.removeObserver(self) }

        // MARK: Tap-to-dismiss keyboard

        /// Resign first responder app-wide. The input bar's TextField lives in a
        /// separate SwiftUI hierarchy (not under the collection view), so an
        /// app-wide resign is what reaches it — same as ChatView.dismissKeyboard.
        @objc func handleDismissTap() {
            UIApplication.shared.sendAction(
                #selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        }

        /// Fire alongside cell/scroll gestures so the tap-to-dismiss never blocks
        /// a button, image, or the workout card from also handling the touch.
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            true
        }
    }
}
