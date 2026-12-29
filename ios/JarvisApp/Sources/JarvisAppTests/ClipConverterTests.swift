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

    /// Where the coloured corners of `TinyVideo` end up: turned upright, scaled, nothing cut off.
    func test_turnedClip_keepsItsPicture() async throws {
        let source = dir.appendingPathComponent("a.mov"), target = dir.appendingPathComponent("a.mp4")
        try await TinyVideo.make(at: source)
        _ = try await ClipConverter.convert(source, to: target)
        let frame = try await AVAssetImageGenerator(asset: AVURLAsset(url: target)).image(at: .zero).image
        // Stored: red, green / blue, yellow. Shown a quarter turn to the right.
        XCTAssertEqual(corners(of: frame), ["blue", "red", "yellow", "green"], "top left, top right, bottom left, bottom right")
    }

    private func corners(of image: CGImage) -> [String] {
        var pixels = [UInt8](repeating: 0, count: image.width * image.height * 4)
        let context = CGContext(data: &pixels, width: image.width, height: image.height, bitsPerComponent: 8,
                                bytesPerRow: image.width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        let inset = min(image.width, image.height) / 12
        let left = inset, right = image.width - inset, top = inset, bottom = image.height - inset
        return [(left, top), (right, top), (left, bottom), (right, bottom)].map { x, y in
            let i = (y * image.width + x) * 4
            let rgb = [pixels[i], pixels[i + 1], pixels[i + 2]].map(Int.init)
            let high = rgb.map { $0 * 10 > rgb.max()! * 6 }
            switch (high[0], high[1], high[2]) {
            case (true, false, false): return "red"
            case (false, true, false): return "green"
            case (false, false, true): return "blue"
            case (true, true, false): return "yellow"
            default: return "\(rgb)"
            }
        }
    }

    // MARK: – What AVFoundation would end the app for

    func test_noSizeAndNoLength_areRefusedBeforeAVFoundationSeesThem() {
        let none = CGAffineTransform.identity
        for bad in [CGSize.zero, CGSize(width: 1280, height: 0), CGSize(width: 1, height: 1), CGSize(width: CGFloat.nan, height: 720),
                    CGSize(width: CGFloat.infinity, height: 720)] {
            XCTAssertNil(ClipConverter.renderSize(natural: bad, turn: none), "\(bad)")
        }
        XCTAssertNil(ClipConverter.renderSize(natural: CGSize(width: 1280, height: 720), turn: CGAffineTransform(scaleX: 0, y: 0)))
        XCTAssertEqual(ClipConverter.renderSize(natural: CGSize(width: 1920, height: 1080), turn: none), CGSize(width: 1280, height: 720))
        for bad in [0, -1, Double.nan, .infinity] { XCTAssertFalse(ClipConverter.usable(seconds: bad), "\(bad)") }
        XCTAssertTrue(ClipConverter.usable(seconds: 0.5))
    }

    func test_emptyCutOffAndSoundOnlyFiles_areErrorsAndNoMore() async throws {
        let empty = dir.appendingPathComponent("empty.mov"), cut = dir.appendingPathComponent("cut.mov")
        let sound = dir.appendingPathComponent("sound.caf"), target = dir.appendingPathComponent("t.mp4")
        try Data().write(to: empty)
        try await TinyVideo.make(at: cut)
        let whole = try Data(contentsOf: cut)
        try whole.prefix(whole.count / 2).write(to: cut)
        do {
            let format = AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 1)!
            let file = try AVAudioFile(forWriting: sound, settings: format.settings)
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4410)!
            buffer.frameLength = 4410
            try file.write(from: buffer)
        }
        for source in [empty, cut, sound] {
            do {
                _ = try await ClipConverter.convert(source, to: target)
                XCTFail("\(source.lastPathComponent) was converted")
            } catch {}
        }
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

    /// A cancel may come at any moment of the copying, the app going to the background is one.
    func test_cancelAtManyMoments_endsSoon_withoutACrash() async throws {
        let source = dir.appendingPathComponent("a.mov"), target = dir.appendingPathComponent("a.mp4")
        try await TinyVideo.make(at: source, seconds: 3)
        _ = try await ClipConverter.convert(source, to: target)   // the decoder is warm, cancels land in its work
        for i in 0..<30 {
            let work = Task { try await ClipConverter.convert(source, to: target) }
            try await Task.sleep(for: .milliseconds((i % 10) * 18))
            let asked = Date()
            work.cancel()
            let result = await work.result
            XCTAssertLessThan(Date().timeIntervalSince(asked), 1, "round \(i)")
            switch result {
            case .success(let small): XCTAssertGreaterThan(small.bytes, 0, "round \(i)")
            case .failure(let error): XCTAssertTrue(error is CancellationError, "round \(i): \(error)")
            }
        }
    }

    /// A writer that failed may never call the copying block again. The cancel ends the copying by itself.
    func test_end_comesOnCancel_thoughNobodyCallsAgain_andOnlyOnce() {
        let queue = DispatchQueue(label: "test"), end = ClipConverter.End(on: queue)
        var times = 0
        queue.sync { end.arm { times += 1 } }
        XCTAssertEqual(times, 0)
        end.cancel()
        end.cancel()
        queue.sync {}                       // what the cancels put on the queue has run
        XCTAssertEqual(times, 1)
        queue.sync { end.now() }            // the block comes after all
        XCTAssertEqual(times, 1)
    }

    func test_end_ofACancelThatCameFirst_comesAsSoonAsItIsArmed() {
        let queue = DispatchQueue(label: "test"), end = ClipConverter.End(on: queue)
        var times = 0
        end.cancel()
        queue.sync {}
        queue.sync {
            end.arm { times += 1 }
            XCTAssertTrue(end.came)
        }
        XCTAssertEqual(times, 1)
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
