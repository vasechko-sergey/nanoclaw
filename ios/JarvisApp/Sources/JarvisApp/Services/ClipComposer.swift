import Foundation

/// A clip that is chosen and not sent yet. Its file lies in the drafts folder of `FormFiles`.
struct ClipDraft: Identifiable, Equatable {
    var id: URL { url }
    let url: URL
    let shotAt: Date
    let duration: Double
    let thumb: Data?
}
