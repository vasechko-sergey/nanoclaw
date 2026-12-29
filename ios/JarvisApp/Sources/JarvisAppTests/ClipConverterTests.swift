import AVFoundation
import CryptoKit
import XCTest
@testable import Jarvis

final class ClipConverterTests: XCTestCase {
    private var dir: URL!

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: dir) }

    func test_hdrClipHeldUpright_becomesASmallSdrFile() async throws {
        let source = dir.appendingPathComponent("a.mov"), target = dir.appendingPathComponent("a.mp4")
        try await TinyVideo.make(at: source)
        let before = try await color(of: source)
        XCTAssertEqual(before.transfer, AVVideoTransferFunction_ITU_R_2100_HLG, "the source of this test must be HDR")

        let small = try await ClipConverter.convert(source, to: target)

        let after = try await color(of: target)
        XCTAssertEqual(after.primaries, AVVideoColorPrimaries_ITU_R_709_2)
        XCTAssertEqual(after.transfer, AVVideoTransferFunction_ITU_R_709_2)
        XCTAssertEqual(after.matrix, AVVideoYCbCrMatrix_ITU_R_709_2)
        XCTAssertEqual(after.codec, kCMVideoCodecType_H264)
        let asset = AVURLAsset(url: target)
        let track = try await asset.loadTracks(withMediaType: .video)[0]
        let (size, turn, fps) = try await track.load(.naturalSize, .preferredTransform, .nominalFrameRate)
        XCTAssertEqual(size, CGSize(width: 720, height: 1280), "upright without a flag")
        XCTAssertTrue(turn.isIdentity)
        XCTAssertEqual(fps, 15, accuracy: 0.5)
        let seconds = try await asset.load(.duration).seconds
        XCTAssertEqual(seconds, 1, accuracy: 0.1)
        let data = try Data(contentsOf: target)
        XCTAssertEqual(small.bytes, data.count)
        XCTAssertEqual(small.sha256, SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined())
    }

    func test_smallClip_isNotMadeBigger() async throws {
        let source = dir.appendingPathComponent("a.mov"), target = dir.appendingPathComponent("a.mp4")
        try await TinyVideo.make(at: source, width: 640, height: 480, hdr: false, turned: false)
        _ = try await ClipConverter.convert(source, to: target)
        let size = try await AVURLAsset(url: target).loadTracks(withMediaType: .video)[0].load(.naturalSize)
        XCTAssertEqual(size, CGSize(width: 640, height: 480))
    }

    func test_bitRate_keepsAnyClipUnderTheLimitOfTheHost() {
        XCTAssertEqual(ClipConverter.bitRate(seconds: 30), 3_000_000)
        XCTAssertEqual(ClipConverter.bitRate(seconds: 90), 3_000_000)
        for seconds in [30.0, 90, 180, 600] {
            XCTAssertLessThanOrEqual(Double(ClipConverter.bitRate(seconds: seconds)) * seconds / 8, 36_000_000)
        }
    }

    func test_cancel_stopsTheWork() async throws {
        let source = dir.appendingPathComponent("a.mov"), target = dir.appendingPathComponent("a.mp4")
        try await TinyVideo.make(at: source, seconds: 3)
        let work = Task { try await ClipConverter.convert(source, to: target) }
        try await Task.sleep(for: .milliseconds(50))
        work.cancel()
        do {
            _ = try await work.value
            XCTFail("must not finish")
        } catch { XCTAssertTrue(error is CancellationError, "\(error)") }
    }

    func test_facts_timeOfFilmingDurationAndPicture() async throws {
        let source = dir.appendingPathComponent("a.mov")
        try await TinyVideo.make(at: source)
        let facts = try await ClipConverter.facts(of: source)
        XCTAssertEqual(facts.shotAt, ISO8601DateFormatter().date(from: "2026-01-02T03:04:05Z"))
        XCTAssertEqual(facts.duration, 1, accuracy: 0.05)
        let picture = try XCTUnwrap(facts.thumb.flatMap(UIImage.init(data:)))
        XCTAssertLessThan(picture.size.width, picture.size.height)
        XCTAssertLessThanOrEqual(picture.size.height, 420)
    }

    func test_facts_withoutTimeOfFilming_sayNothing() async throws {
        let source = dir.appendingPathComponent("a.mov")
        try await TinyVideo.make(at: source, shotAt: nil)
        let facts = try await ClipConverter.facts(of: source)
        XCTAssertNil(facts.shotAt)
    }

    func test_fileThatIsNoVideo_isAnError() async throws {
        let source = dir.appendingPathComponent("a.mov")
        try Data("no video".utf8).write(to: source)
        do {
            _ = try await ClipConverter.facts(of: source)
            XCTFail("must throw")
        } catch {}
    }

    private func color(of url: URL) async throws -> (primaries: String?, transfer: String?, matrix: String?, codec: FourCharCode) {
        let track = try await AVURLAsset(url: url).loadTracks(withMediaType: .video)[0]
        let format = try await track.load(.formatDescriptions)[0]
        func ext(_ key: CFString) -> String? { CMFormatDescriptionGetExtension(format, extensionKey: key) as? String }
        return (ext(kCMFormatDescriptionExtension_ColorPrimaries), ext(kCMFormatDescriptionExtension_TransferFunction),
                ext(kCMFormatDescriptionExtension_YCbCrMatrix), CMFormatDescriptionGetMediaSubType(format))
    }
}
