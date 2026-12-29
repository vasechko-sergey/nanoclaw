import SwiftUI

/// A line above the text field about something that was left out.
struct NoticeLine: View {
    let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .font(.system(size: Theme.scaled(12)))
            .fixedSize(horizontal: false, vertical: true)
            .foregroundStyle(Theme.textSecondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, Theme.scaled(12))
            .padding(.bottom, Theme.scaled(6))
    }
}

/// The chosen clips above the text field.
struct ClipChips: View {
    let composer: ClipComposer

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !composer.clips.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: Theme.scaled(8)) {
                        ForEach(composer.clips) { chip($0) }
                    }
                    .padding(.horizontal, Theme.scaled(12))
                    .padding(.vertical, Theme.scaled(6))
                }
            }
            if composer.loading > 0 { waiting }
            if let notice = composer.notice { NoticeLine(notice) }
        }
    }

    /// Its own line, so that the × is in sight however many chips there are.
    private var waiting: some View {
        HStack(spacing: Theme.scaled(8)) {
            ProgressView()
                .dynamicTypeSize(.large)    // else the spinner grows with the system's text size and pushes the line out
            Text("Беру из Фото, осталось \(composer.loading)")
                .font(.system(size: Theme.scaled(12)))
                .foregroundStyle(Theme.textSecondary)
            Button {
                composer.stopLoading()
                Theme.hapticSend()
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: Theme.scaled(18)))
                    .foregroundStyle(.white, .black.opacity(0.5))
                    .frame(width: Theme.minTapSize, height: Theme.minTapSize)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Не ждать")
        }
        .padding(.horizontal, Theme.scaled(12))
    }

    private func chip(_ clip: ClipDraft) -> some View {
        ZStack(alignment: .topTrailing) {
            Theme.surface
                .overlay {
                    if let image = clip.thumb.flatMap(UIImage.init(data:)) { Image(uiImage: image).resizable().scaledToFill() }
                }
                .overlay(alignment: .bottomLeading) {
                    Text(Duration.seconds(clip.duration).formatted(.time(pattern: .minuteSecond)))
                        .font(.system(size: Theme.scaled(10)).monospacedDigit())
                        .foregroundStyle(.white)
                        .shadow(radius: 2)
                        .padding(4)
                }
                .frame(width: Theme.scaled(56), height: Theme.scaled(56))
                .clipShape(RoundedRectangle(cornerRadius: Theme.chipRadius))
            Button {
                composer.remove(clip)
                Theme.hapticSend()
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: Theme.scaled(18)))
                    .foregroundStyle(.white, .black.opacity(0.5))
            }
            .offset(x: Theme.scaled(6), y: -Theme.scaled(6))
            .accessibilityLabel("Удалить видео")
        }
    }
}
