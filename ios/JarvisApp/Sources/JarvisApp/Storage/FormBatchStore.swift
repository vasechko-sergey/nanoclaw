import Foundation
import GRDB

/// Batches of clips live in the message rows that show them. `status` is 'sent' from the start, so the
/// WebSocket dispatcher (it takes 'queued' rows only) never sends such a row as a message.
extension ConversationStoreV2 {
    func insertFormBatch(_ batch: FormBatch, at date: Date = Date()) throws {
        let ms = Int(date.timeIntervalSince1970 * 1000)
        let json = try Self.json(batch)
        try writer.write { db in
            try db.execute(sql: """
                INSERT INTO messages (id, dir, seq, text, status, ts, created_at, agent_id, form_batch_json)
                VALUES (?, 'out', NULL, ?, 'sent', ?, ?, 'payne', ?)
            """, arguments: [batch.rowId, batch.text, ms, ms, json])
        }
    }

    /// False when the row is gone: then nobody waits for the batch any more.
    func saveFormBatch(_ batch: FormBatch) throws -> Bool {
        let json = try Self.json(batch)
        return try writer.write { db in
            try db.execute(sql: "UPDATE messages SET form_batch_json=? WHERE id=?", arguments: [json, batch.rowId])
            return db.changesCount > 0
        }
    }

    /// All stored batches, oldest first.
    func formBatches() throws -> [FormBatch] { try formRows().compactMap(\.batch) }

    /// The rows that hold a batch, oldest first. `batch` is nil where this build cannot read it:
    /// its name is taken and its files stay all the same.
    func formRows() throws -> [(id: String, batch: FormBatch?)] {
        let rows = try writer.read { db in
            try Row.fetchAll(db, sql: "SELECT id, form_batch_json FROM messages WHERE form_batch_json IS NOT NULL ORDER BY id")
        }
        return rows.compactMap { row in
            guard let id = FormBatch.id(ofRow: row["id"]) else { return nil }
            let batch = Self.formBatch(row["form_batch_json"])
            if batch == nil { Log.warn(.outbox, "form \(id): the row does not decode") }
            return (id, batch)
        }
    }

    static func formBatch(_ json: String) -> FormBatch? {
        try? JSONDecoder().decode(FormBatch.self, from: Data(json.utf8))
    }

    private static func json(_ batch: FormBatch) throws -> String {
        String(decoding: try JSONEncoder().encode(batch), as: UTF8.self)
    }
}

/// The files of clips that are not sent yet: `<root>/drafts/<uuid>.mov` while they are in the composer,
/// then `<root>/<batch>/<n>.mov` (original), `<n>.small.mp4`, `open.json`.
/// In Library and not in Caches: the system must not take a clip away before it is sent.
struct FormFiles {
    let root: URL

    static let standard = FormFiles(root: FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("FormClips", isDirectory: true))

    init(root: URL) {
        self.root = root
        try? FileManager.default.createDirectory(at: drafts, withIntermediateDirectories: true)
        var folder = root, values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? folder.setResourceValues(values)
    }

    private var drafts: URL { root.appendingPathComponent("drafts", isDirectory: true) }
    private func folder(_ batch: String) -> URL { root.appendingPathComponent(batch, isDirectory: true) }

    func newDraft(ext: String) -> URL { drafts.appendingPathComponent("\(UUID().uuidString).\(ext.isEmpty ? "mov" : ext)") }
    func original(_ clip: FormBatch.Clip, of batch: String) -> URL { folder(batch).appendingPathComponent(clip.file) }
    func small(_ n: Int, of batch: String) -> URL { folder(batch).appendingPathComponent("\(n).small.mp4") }
    func openBody(of batch: String) -> URL { folder(batch).appendingPathComponent("open.json") }

    /// Moves a draft into the folder of its batch.
    func take(_ draft: URL, as file: String, of batch: String) throws {
        try FileManager.default.createDirectory(at: folder(batch), withIntermediateDirectories: true)
        try FileManager.default.moveItem(at: draft, to: folder(batch).appendingPathComponent(file))
    }

    /// Back to the drafts, where the composer still looks for it.
    func putBack(_ file: String, of batch: String, to draft: URL) {
        try? FileManager.default.moveItem(at: folder(batch).appendingPathComponent(file), to: draft)
    }

    func remove(_ url: URL) { try? FileManager.default.removeItem(at: url) }
    func removeBatch(_ batch: String) { remove(folder(batch)) }

    /// At the start of the app: the composer is empty, so are the drafts; of the batches only those not known to be finished keep their files.
    func sweep(keeping batches: Set<String>) {
        for url in (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
        where !batches.contains(url.lastPathComponent) { remove(url) }
        try? FileManager.default.createDirectory(at: drafts, withIntermediateDirectories: true)
    }
}
