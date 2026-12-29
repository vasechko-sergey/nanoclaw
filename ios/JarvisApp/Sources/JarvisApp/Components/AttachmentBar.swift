import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

// MARK: – Reusable picker plumbing

/// Hosts the photo / camera / document pickers and appends results to `drafts`.
/// Driven by three external Bool triggers so callers can present each picker
/// from any affordance (menu item, satellite orb, …). Attach via `.attachmentPickers(...)`.
struct AttachmentPickers: ViewModifier {
    @Binding var drafts: [DraftAttachment]
    @Binding var showPhotos: Bool
    @Binding var showCamera: Bool
    @Binding var showDoc: Bool
    /// Set in the chat with Payne only: there the picker offers videos too.
    var clips: ClipComposer? = nil
    /// Says what was too big to take.
    var intake: FileIntake? = nil
    /// A refused video is told the way that works. Set for the home screen with Payne, which has no `clips`.
    var videoHint = false

    static let mostPhotos = 5

    @State private var photoItems: [PhotosPickerItem] = []

    func body(content: Content) -> some View {
        content
            .photosPicker(isPresented: $showPhotos, selection: $photoItems,
                          maxSelectionCount: clips == nil ? Self.mostPhotos : FormBatch.most,
                          matching: clips == nil ? .images : .any(of: [.images, .videos]),
                          preferredItemEncoding: clips == nil ? .automatic : .current)
            .onChange(of: photoItems) { loadPhotos() }
            .sheet(isPresented: $showCamera) {
                CameraPicker { capture in
                    switch capture {
                    case .image(let img):
                        intake?.clear()
                        if let d = DraftAttachment.image(img, name: "photo-\(Int(Date().timeIntervalSince1970)).jpg") {
                            take(d)
                            Theme.hapticSend()
                        }
                    }
                }
                .ignoresSafeArea()
            }
            .fileImporter(isPresented: $showDoc, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
                handleDocs(result)
            }
    }

    private func loadPhotos() {
        var items = photoItems
        photoItems = []
        if !items.isEmpty { intake?.clear() }
        if let clips { items = takeClips(items, into: clips) }
        for item in items {
            Task {
                if let data = try? await item.loadTransferable(type: Data.self),
                   let img = UIImage(data: data) {
                    let name = "photo-\(Int(Date().timeIntervalSince1970)).jpg"
                    await MainActor.run {
                        if let d = DraftAttachment.image(img, name: name) { take(d) }
                    }
                }
            }
        }
        if !items.isEmpty { Theme.hapticSend() }
    }

    /// Videos go to the composer as files, one after another; the photos among the choice are given back.
    /// `.current` above keeps a video as it was filmed, with its time of filming.
    private func takeClips(_ items: [PhotosPickerItem], into clips: ClipComposer) -> [PhotosPickerItem] {
        guard !items.isEmpty else { return [] }
        let videos = items.filter { Self.isVideo($0.supportedContentTypes) }
        let photos = items.filter { !Self.isVideo($0.supportedContentTypes) }
        let sources = videos.map { item in
            { () async throws -> URL in
                guard let clip = try await item.loadTransferable(type: PickedClip.self) else { throw ClipConverter.Failure.noVideo }
                return clip.url
            }
        }
        Task { await clips.take(sources, photosLeftOut: max(0, photos.count - Self.mostPhotos)) }
        return Array(photos.prefix(Self.mostPhotos))
    }

    /// A live photo has a movie inside and is a photo.
    static func isVideo(_ types: [UTType]) -> Bool {
        types.contains { $0.conforms(to: .movie) } && !types.contains { $0.conforms(to: .image) }
    }

    private func handleDocs(_ result: Result<[URL], Error>) {
        guard case .success(let urls) = result, !urls.isEmpty else { return }
        intake?.clear()
        (intake ?? FileIntake()).add(files: urls, to: &drafts, videoHint: videoHint || clips != nil)
        Theme.hapticSend()
    }

    private func take(_ draft: DraftAttachment) {
        (intake ?? FileIntake()).add(draft, to: &drafts, videoHint: videoHint || clips != nil)
    }
}

extension View {
    func attachmentPickers(drafts: Binding<[DraftAttachment]>,
                           showPhotos: Binding<Bool>,
                           showCamera: Binding<Bool>,
                           showDoc: Binding<Bool>,
                           clips: ClipComposer? = nil,
                           intake: FileIntake? = nil,
                           videoHint: Bool = false) -> some View {
        modifier(AttachmentPickers(drafts: drafts, showPhotos: showPhotos, showCamera: showCamera, showDoc: showDoc,
                                   clips: clips, intake: intake, videoHint: videoHint))
    }
}

var cameraAvailable: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }

// MARK: – Preview chips

/// Horizontal row of pending-attachment chips with a remove button each.
/// Rendered above the input when `drafts` is non-empty.
struct AttachmentChips: View {
    @Binding var drafts: [DraftAttachment]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Theme.scaled(8)) {
                ForEach(drafts) { att in
                    chip(att)
                }
            }
            .padding(.horizontal, Theme.scaled(12))
            .padding(.vertical, Theme.scaled(6))
        }
    }

    @ViewBuilder
    private func chip(_ att: DraftAttachment) -> some View {
        ZStack(alignment: .topTrailing) {
            Group {
                if let img = att.image {
                    Image(uiImage: img)
                        .resizable()
                        .scaledToFill()
                        .frame(width: Theme.scaled(56), height: Theme.scaled(56))
                        .clipShape(RoundedRectangle(cornerRadius: Theme.chipRadius))
                } else {
                    VStack(spacing: 2) {
                        Image(systemName: "doc.fill")
                            .font(.system(size: Theme.scaled(18)))
                            .foregroundStyle(Theme.accent)
                        Text(att.name)
                            .font(.system(size: Theme.scaled(9)))
                            .foregroundStyle(Theme.textSecondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .frame(maxWidth: Theme.scaled(50))
                    }
                    .frame(width: Theme.scaled(56), height: Theme.scaled(56))
                    .background(Theme.surface)
                    .clipShape(RoundedRectangle(cornerRadius: Theme.chipRadius))
                    .overlay(
                        RoundedRectangle(cornerRadius: Theme.chipRadius)
                            .stroke(Theme.surfaceBorder, lineWidth: 0.5)
                    )
                }
            }

            Button {
                drafts.removeAll { $0.id == att.id }
                Theme.hapticSend()
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: Theme.scaled(18)))
                    .foregroundStyle(.white, .black.opacity(0.5))
            }
            .offset(x: Theme.scaled(6), y: -Theme.scaled(6))
            .accessibilityLabel("Удалить вложение")
        }
    }

}
