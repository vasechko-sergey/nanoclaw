import SwiftUI

/// The message of a batch of clips: at most six thumbnails, a bar while something is on the way, one line of state.
struct FormBatchRow: View {
    let batch: FormBatch
    let thumbs: [UIImage?]      // of the first six clips
    let isLast: Bool
    var onRetry: (() -> Void)?

    static let mostTiles = 6
    private static let cardColor = Color(red: 0.086, green: 0.188, blue: 0.227)  // #16303a
    private static let lineColor = Color(red: 0.725, green: 0.769, blue: 0.784)  // #b9c4c8

    var body: some View {
        VStack(spacing: 0) {
            card
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.horizontal, Theme.rowPadH)
                .padding(.vertical, Theme.rowPadV)
            if !isLast {
                Rectangle().fill(Theme.hairlineColor).frame(height: 0.5).padding(.horizontal, Theme.rowPadH)
            }
        }
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("\(batch.clips.count) видео").font(.system(size: 14))
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 4), count: 3), spacing: 4) {
                ForEach(Array(thumbs.enumerated()), id: \.offset) { i, thumb in tile(i, thumb) }
            }
            if !batch.text.isEmpty { Text(batch.text).font(.system(size: 14)) }
            if let progress = batch.progress { bar(progress) }
            state
        }
        .foregroundStyle(.white)
        .padding(11)
        .frame(width: 262)
        .background(Self.cardColor)
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private func tile(_ i: Int, _ thumb: UIImage?) -> some View {
        let more = batch.clips.count - Self.mostTiles
        return Color.black.opacity(0.3)
            .aspectRatio(1, contentMode: .fit)
            .overlay {
                if let thumb {
                    Image(uiImage: thumb).resizable().scaledToFill()
                } else {
                    Image(systemName: "video.fill").foregroundStyle(Self.lineColor)
                }
            }
            .overlay {
                if i == Self.mostTiles - 1 && more > 0 {
                    ZStack {
                        Color.black.opacity(0.6)
                        Text("+\(more)").font(.system(size: 18))
                    }
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 7))
            .accessibilityHidden(true)
    }

    private func bar(_ share: Double) -> some View {
        GeometryReader { box in
            ZStack(alignment: .leading) {
                Capsule().fill(.white.opacity(0.14))
                Capsule().fill(Theme.accent).frame(width: box.size.width * share)
            }
        }
        .frame(height: 4)
        .padding(.top, 2)
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private var state: some View {
        let line = batch.line
        if line.retry {
            Button { onRetry?() } label: {
                (Text(line.text + " ") + Text("Повторить").foregroundStyle(Theme.accent))
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .modifier(StateFont())
        } else {
            Text(line.text).modifier(StateFont())
        }
    }

    private struct StateFont: ViewModifier {
        func body(content: Content) -> some View {
            content.font(.system(size: 12.5)).foregroundStyle(FormBatchRow.lineColor)
        }
    }
}
