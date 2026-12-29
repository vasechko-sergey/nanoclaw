import Foundation
import UIKit

// MARK: – Supporting types

struct FileInfo: Equatable {
    let name: String
    let size: Int64        // bytes
    let mimeType: String
    let url: String?       // download URL
    let thumbnail: UIImage?
}

struct ActionButton: Identifiable, Equatable {
    let id: String
    let label: String
    let style: Style

    enum Style: String { case primary, danger, secondary }

    static func == (lhs: ActionButton, rhs: ActionButton) -> Bool {
        lhs.id == rhs.id && lhs.label == rhs.label && lhs.style == rhs.style
    }
}

struct ActionInfo: Equatable {
    let text: String
    let buttons: [ActionButton]
    var answered: Bool = false      // true after user taps a button
    var selectedId: String? = nil   // which button was tapped
}

/// Inbound workout-plan card (Payne). Carries the full decoded plan so tapping
/// "Начать тренировку" can open WorkoutView from the held plan (no round-trip).
/// `done`/`outcome` mirror the B1 answered visual, set when the workout ends.
struct WorkoutPlanCardInfo: Equatable {
    let plan: WorkoutPlan
    var done: Bool = false
    var outcome: String? = nil   // "completed" | "aborted"

    var dayName: String { plan.dayName }
    var intensityLabel: String { plan.intensityLabel }
    var exerciseCount: Int { plan.exercises.count }
}

struct StatusInfo: Equatable {
    let text: String
    let level: Level
    var kind: String? = nil   // "system" | "cost" | "health" | "alert" — nil → icon from level

    enum Level: String { case info, warning, error }
}

enum DeliveryStatus: String, Codable {
    case sending    // WS.send() called, no callback yet
    case sent       // WS send callback returned no error
    case delivered  // server sent message_ack
    case failed     // WS send callback returned error
}

// MARK: – ChatMessage

struct ChatMessage: Identifiable {
    let id: String
    /// The stored `messages` row this bubble came from. One row can map to
    /// several bubbles (caption + one per attachment, ids `<row>-text`,
    /// `<row>-attN`), so row-level actions like retry use this, not `id`.
    /// nil = the bubble id IS the row id.
    var rowId: String? = nil
    let role: Role
    let content: Content
    let timestamp: Date
    var deliveryStatus: DeliveryStatus = .delivered
    /// Matches `AgentIdentity.rawValue` and the `messages.agent_id` storage
    /// column. `nil` is treated as legacy jarvis traffic by `ChatView` so
    /// pre-T7 rows still render under the Jarvis chip.
    var agentId: String? = nil
    /// A server-rendered voice note attached to this (text) message. Rendered as
    /// a play control above the text in ONE combined bubble. Audio bytes are
    /// base64 in `FileInfo.url`.
    var attachedAudio: FileInfo? = nil
    /// sha256 of the full-resolution image in `ChatImageStore`, when this is an
    /// image bubble backed by the store. Lets the tap handler load the sharp
    /// original instead of the small row thumbnail. nil for legacy inline-image
    /// rows (they fall back to the thumbnail in the full-screen view).
    var imageSHA: String? = nil
    /// True when an agent edited this message in place (shows a "(ред.)" tag).
    var edited: Bool = false
    /// True when this row is a voice-only reply: pending → placeholder, ready →
    /// voice note with a collapsed transcript. Drives MessageRow's branch.
    var voiceOnly: Bool = false
    /// Persisted 👍/👎 selection for this (assistant) message (F21). Sourced from
    /// `messages.feedback`, so the lit thumb is a pure function of the store and
    /// survives cell recycle / reload / relaunch instead of dying in `@State`.
    var feedback: MessageFeedback = .none

    enum Role { case user, assistant, system }

    enum Content {
        case text(String)
        case image(UIImage, filename: String)
        case file(FileInfo)
        case audio(FileInfo)   // server-rendered voice note (kind=="audio" or mime audio/*)
        case action(ActionInfo)
        case workoutPlan(WorkoutPlanCardInfo)
        case status(StatusInfo)
        case formBatch(FormBatch, thumbs: [UIImage?])   // workout clips on their way to Payne
    }

    // Convenience accessors

    var text: String {
        switch content {
        case .text(let t): return t
        case .action(let a): return a.text
        case .status(let s): return s.text
        case .audio(let f): return f.name
        case .workoutPlan(let w): return "🏋️ \(w.dayName) · \(w.intensityLabel) · \(w.exerciseCount) упр."
        case .formBatch(let b, _): return b.text
        default: return ""
        }
    }

    var formBatch: FormBatch? {
        if case .formBatch(let batch, _) = content { return batch }
        return nil
    }

    /// The audio FileInfo if this message carries a server voice note — either
    /// attached to a text bubble (the normal case) or as a standalone `.audio`
    /// message (fallback when the text row wasn't found for merging).
    var audioInfo: FileInfo? {
        if let a = attachedAudio { return a }
        if case .audio(let f) = content { return f }
        return nil
    }

    var isVisible: Bool {
        // Status messages are visible; system role is used for non-visible technical messages
        switch content {
        case .status: return true
        default: return role != .system
        }
    }

    // MARK: – Factory methods

    static func text(_ id: String, role: Role, text: String, timestamp: Date) -> ChatMessage {
        ChatMessage(id: id, role: role, content: .text(text), timestamp: timestamp)
    }

    static func image(_ id: String, role: Role, image: UIImage, filename: String, timestamp: Date) -> ChatMessage {
        ChatMessage(id: id, role: role, content: .image(image, filename: filename), timestamp: timestamp)
    }

    static func file(_ id: String, role: Role, info: FileInfo, timestamp: Date) -> ChatMessage {
        ChatMessage(id: id, role: role, content: .file(info), timestamp: timestamp)
    }

    static func action(_ id: String, text: String, buttons: [ActionButton], timestamp: Date) -> ChatMessage {
        ChatMessage(id: id, role: .assistant, content: .action(ActionInfo(text: text, buttons: buttons)), timestamp: timestamp)
    }

    static func status(_ id: String, text: String, level: StatusInfo.Level, kind: String? = nil, timestamp: Date) -> ChatMessage {
        ChatMessage(id: id, role: .system, content: .status(StatusInfo(text: text, level: level, kind: kind)), timestamp: timestamp)
    }
}
