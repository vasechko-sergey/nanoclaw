import SwiftUI
import UIKit
import Combine

/// Unified input bar (Alice-style): text field with "+" inside for attachments,
/// one button on the right — mic when empty, send arrow when text exists.
/// During voice recording the mic becomes a stop button and transcript fills the field.
struct UnifiedInputBar: View {
    @Binding var text: String
    @Binding var inputViaVoice: Bool
    @Binding var drafts: [DraftAttachment]
    /// Workout clips, in the chat with Payne only.
    var clips: ClipComposer? = nil
    var intake: FileIntake? = nil
    let commands: [BotCommand]
    var isDisabled: Bool = false
    var enterToSend: Bool = true
    /// Placeholder shown when the field is empty. Carries the active agent's
    /// display name so a multi-agent chat doesn't always read "Спросить Jarvis…".
    var placeholder: String = "Спросить Jarvis..."
    @Binding var autoStartVoice: Bool
    let onSend: () -> Void
    var onPinchOut: (() -> Void)? = nil
    /// A picked command that runs straight away (`/new`, `/surf`, …). Commands
    /// marked `compose` — and every command when this is nil — go into the
    /// field instead, for the user to finish and send.
    var onCommand: ((BotCommand) -> Void)? = nil

    @State private var speech = SpeechManager()
    @State private var showCommands = false
    @FocusState private var textFocused: Bool

    // Picker triggers
    @State private var showPhotos = false
    @State private var showCamera = false
    @State private var showDoc = false

    private var isEmpty: Bool { text.trimmingCharacters(in: .whitespaces).isEmpty }
    /// Something is there to send. The right button is then the arrow, never the microphone:
    /// dictation would replace the text.
    private var typed: Bool { !isEmpty || !drafts.isEmpty }
    private var canSend: Bool {
        guard let clips else { return !isEmpty || !drafts.isEmpty }
        return clips.loading == 0 && (!isEmpty || !drafts.isEmpty || clips.ready)
    }

    private var filteredCommands: [BotCommand] {
        if showCommands { return commands }
        guard text.hasPrefix("/") else { return [] }
        let q = text.lowercased()
        return q == "/" ? commands : commands.filter { $0.command.lowercased().hasPrefix(q) }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Command suggestions
            if !filteredCommands.isEmpty {
                CommandList(commands: filteredCommands, onClose: showCommands ? { showCommands = false } : nil) { cmd in
                    showCommands = false
                    if let onCommand, !cmd.compose {
                        intake?.clear()
                        text = ""
                        onCommand(cmd)
                    } else {
                        text = cmd.compose ? cmd.command + " " : cmd.command
                        textFocused = true
                    }
                }
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            // Attachment chips
            if !drafts.isEmpty {
                AttachmentChips(drafts: $drafts)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            if let clips, !clips.isEmpty { ClipChips(composer: clips) }
            if let notice = intake?.notice { NoticeLine(notice).padding(.top, Theme.scaled(6)) }

            // Main input row
            HStack(spacing: Theme.scaled(6)) {
                // The text field with "+" inside
                HStack(spacing: 0) {
                    // "+" attachment menu
                    attachmentPlus

                    // Text field
                    TextField(placeholder, text: $text, axis: .vertical)
                        .font(.system(size: Theme.fontInput))
                        .lineLimit(1...5)
                        .focused($textFocused)
                        .foregroundStyle(Theme.textPrimary)
                        .tint(Theme.accent)
                        .padding(.trailing, Theme.messagePadH)
                        .padding(.vertical, Theme.messagePadV)
                        .onChange(of: text) {
                            if showCommands && !text.hasPrefix("/") { showCommands = false }
                            if enterToSend && text.contains("\n") {
                                text = text.replacingOccurrences(of: "\n", with: "")
                                if !isDisabled && canSend { Theme.hapticSend(); send() }
                            }
                        }
                        .onSubmit {
                            if enterToSend && !isDisabled && canSend { Theme.hapticSend(); send() }
                        }
                        .submitLabel(enterToSend ? .send : .return)
                        .accessibilityIdentifier("message-input")
                }
                .background(Theme.inputBg)
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.inputBarRadius)
                        .stroke(Theme.accent.opacity(0.15), lineWidth: Theme.lineHairline)
                )
                .clipShape(RoundedRectangle(cornerRadius: Theme.inputBarRadius))

                // Single right button: mic / stop / send
                rightButton
                    .simultaneousGesture(
                        MagnifyGesture()
                            .onEnded { value in
                                if value.magnification > 1.4 {
                                    onPinchOut?()
                                }
                            }
                    )
            }
            .padding(.horizontal, Theme.scaled(8))
            .padding(.vertical, Theme.scaled(8))
            .background(Theme.background)
            .opacity(isDisabled ? 0.4 : 1.0)
            .allowsHitTesting(!isDisabled)
        }
        .animation(.easeInOut(duration: 0.15), value: filteredCommands.isEmpty)
        .animation(.easeInOut(duration: 0.15), value: drafts.isEmpty)
        .attachmentPickers(drafts: $drafts, showPhotos: $showPhotos, showCamera: $showCamera, showDoc: $showDoc, clips: clips,
                           intake: intake)
        .onAppear {
            speech.onTranscript = { transcript in
                text = transcript
                inputViaVoice = true
            }
        }
        .onChange(of: speech.isRecording) {
            // When recording stops and there's text, focus the field so user can edit/send
            if !speech.isRecording && !isEmpty {
                textFocused = true
            }
        }
        .onChange(of: autoStartVoice) {
            if autoStartVoice {
                autoStartVoice = false
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(300))
                    if speech.isAvailable && !speech.isRecording {
                        speech.toggle()
                    } else if !speech.isAvailable {
                        // Voice unavailable (e.g. simulator) — focus text field instead
                        textFocused = true
                    }
                }
            }
        }
        // Re-sync `@FocusState` with the real first-responder state on every
        // keyboard dismissal. The chat closes the keyboard at the UIKit layer —
        // tap-to-dismiss in the message list (MessageListView.handleDismissTap)
        // and agent switch (ChatView.dismissKeyboard) both fire app-wide
        // `resignFirstResponder`, which does NOT update this private `textFocused`.
        // Left stale-`true`, the next tap on the field requests focus=true on an
        // already-true state, so SwiftUI never re-issues `becomeFirstResponder`
        // and the keyboard won't reopen until enough taps happen to reconcile it
        // ("надо нажать несколько раз"). Clearing it here makes the next tap a
        // genuine false→true transition that opens the keyboard first try.
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            if textFocused { textFocused = false }
        }
    }

    private func send() {
        intake?.clear()
        onSend()
    }

    // MARK: – "+" button inside text field

    private var attachmentPlus: some View {
        Menu {
            if cameraAvailable {
                Button { showCamera = true } label: { Label("Камера", systemImage: "camera") }
            }
            Button { showPhotos = true } label: { Label(clips == nil ? "Фото" : "Фото и видео", systemImage: "photo") }
            Button { showDoc = true } label: { Label("Документ", systemImage: "doc") }
            Button { showCommands.toggle() } label: { Label("Команды", systemImage: "slash.circle") }
        } label: {
            Image(systemName: "plus.circle.fill")
                .font(.system(size: Theme.scaled(22)))
                .foregroundStyle(Theme.accentMedium)
                .frame(width: Theme.minTapSize, height: Theme.minTapSize)
        }
        .disabled(isDisabled)
        .accessibilityLabel("Прикрепить")
    }

    // MARK: – Right button (mic / send)

    private var rightButton: some View {
        VoiceButton(
            isRecording: speech.isRecording,
            canSend: canSend,
            typed: typed,
            isAvailable: speech.isAvailable,
            onTap: {
                if speech.isRecording {
                    speech.stop()
                } else if canSend {
                    Theme.hapticSend()
                    send()
                } else if speech.isAvailable, !typed {
                    Theme.hapticSend()
                    speech.toggle()
                }
            }
        )
    }
}

// MARK: – Orb Voice Button

/// A single button that morphs between two visual states:
/// 1. Orb (idle / recording) — mini OrbView, mood changes with state
/// 2. Send — accent circle with arrow up, when text is present
///
/// The orb IS the mic button. Tap to start/stop recording. When text appears it becomes send.
private struct VoiceButton: View {
    let isRecording: Bool
    let canSend: Bool
    /// With `canSend` false: the arrow is pale and waits for the clips.
    let typed: Bool
    let isAvailable: Bool
    let onTap: () -> Void

    private let orbSize: CGFloat = Theme.scaled(36)
    private var buttonSize: CGFloat { Theme.minTapSize }

    private var orbMood: OrbMood {
        isRecording ? .listening : .calm
    }

    private var arrow: Bool { canSend || typed }

    var body: some View {
        Button(action: onTap) {
            ZStack {
                if arrow && !isRecording {
                    // Send mode — accent circle + arrow
                    Circle()
                        .fill(Theme.accent.opacity(canSend ? 1 : 0.35))
                        .frame(width: orbSize, height: orbSize)

                    Image(systemName: "arrow.up")
                        .font(.system(size: Theme.scaled(18), weight: .semibold))
                        .foregroundStyle(.white.opacity(canSend ? 1 : 0.5))
                } else {
                    // Orb mode — mini orb as the button
                    MiniOrbView(size: orbSize, mood: orbMood)
                }
            }
            .frame(width: buttonSize, height: buttonSize)
            .contentShape(Circle())
        }
        .disabled(!isRecording && !canSend && (typed || !isAvailable))
        .accessibilityLabel(
            isRecording ? "Остановить запись" :
            arrow ? "Отправить" : "Голосовой ввод"
        )
        .accessibilityIdentifier("send-btn")
        .animation(.easeInOut(duration: 0.25), value: canSend)
        .animation(.easeInOut(duration: 0.25), value: arrow)
        .animation(.easeInOut(duration: 0.25), value: isRecording)
    }
}
