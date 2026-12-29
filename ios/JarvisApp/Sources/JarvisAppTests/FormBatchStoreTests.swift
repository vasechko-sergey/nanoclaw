import GRDB
import XCTest
@testable import Jarvis

final class FormBatchStoreTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    }

    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: root) }

    private func makeStore() throws -> ConversationStoreV2 {
        let dbq = try DatabaseQueue()
        try Schema.migrate(dbq)
        return ConversationStoreV2(writer: dbq)
    }

    private func batch(_ id: String, _ state: FormBatch.Clip.State = .original) -> FormBatch {
        FormBatch(id: id, text: "спина", clips: [
            FormBatch.Clip(n: 1, shotAt: Date(timeIntervalSince1970: 0), duration: 10, file: "1.mov", state: state),
        ])
    }

    func test_batch_isAMessageOfThePayneChat_andIsNeverSentAsOne() throws {
        let store = try makeStore()
        try store.insertFormBatch(batch("2026-01-02-030405"), at: Date(timeIntervalSince1970: 5))
        let row = try XCTUnwrap(store.writer.read { try ConversationStoreV2.windowedRows($0, perAgent: 10) }.first)
        XCTAssertEqual(row.id, "form-2026-01-02-030405")
        XCTAssertEqual(row.agentId, "payne")
        XCTAssertEqual(row.dir, .out)
        XCTAssertEqual(row.text, "спина")
        XCTAssertEqual(row.ts, 5000)
        XCTAssertEqual(try XCTUnwrap(row.formBatchJSON.flatMap(ConversationStoreV2.formBatch)), batch("2026-01-02-030405"))
        XCTAssertTrue(try store.queuedOutbound().isEmpty)
    }

    func test_save_changesTheRow_andSaysWhenItIsGone() throws {
        let store = try makeStore()
        try store.insertFormBatch(batch("2026-01-02-030406"))
        try store.insertFormBatch(batch("2026-01-02-030405"))
        XCTAssertTrue(try store.saveFormBatch(batch("2026-01-02-030406", .sent)))
        XCTAssertEqual(try store.formBatches().map(\.isDone), [false, true])
        XCTAssertTrue(try store.deleteMessage(id: "form-2026-01-02-030406"))
        XCTAssertFalse(try store.saveFormBatch(batch("2026-01-02-030406")))
    }

    func test_files_goFromDraftsToTheBatch_andTheSweepKeepsOnlyTheUnfinished() throws {
        let files = FormFiles(root: root)
        let draft = files.newDraft(ext: "MOV"), left = files.newDraft(ext: "")
        try Data("a".utf8).write(to: draft)
        try Data("b".utf8).write(to: left)
        try files.take(draft, as: "1.MOV", of: "2026-01-02-030405")
        try files.take(left, as: "1.mov", of: "2026-01-02-030406")
        let stray = files.newDraft(ext: "mov")
        try Data("c".utf8).write(to: stray)

        FormFiles(root: root).sweep(keeping: ["2026-01-02-030405"])

        let clip = FormBatch.Clip(n: 1, shotAt: Date(), duration: 1, file: "1.MOV")
        XCTAssertEqual(try Data(contentsOf: files.original(clip, of: "2026-01-02-030405")), Data("a".utf8))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path).sorted(), ["2026-01-02-030405", "drafts"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: stray.path))
        XCTAssertEqual(try root.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
    }
}
