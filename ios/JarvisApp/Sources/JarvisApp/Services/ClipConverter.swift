import AVFoundation
import CryptoKit
import ImageIO
import os
import UniformTypeIdentifiers

/// Reads what a clip tells about itself and makes it small enough for the host.
/// No UIKit here: the same file is compiled on the Mac to check it against the counting service.
enum ClipConverter {
    struct Facts {
        let shotAt: Date?       // nil: the file does not say
        let duration: Double
        let thumb: Data?        // JPEG
    }

    struct Small: Equatable {
        let sha256: String
        let bytes: Int
    }

    enum Failure: Error { case noVideo, tooBig }

    static let mostBytes = 40_000_000       // the host takes no more
    private static let side: CGFloat = 720  // the short one
    private static let fps: Int32 = 15      // the service looks at 5 a second

    /// The picture as written: upright, `side` on the short side, even numbers. Nil when the file does not give
    /// a picture that can be written: AVFoundation ends the app, not the call, on a size of 0.
    static func renderSize(natural: CGSize, turn: CGAffineTransform) -> CGSize? {
        let shown = CGRect(origin: .zero, size: natural).applying(turn)
        guard shown.width.isFinite, shown.height.isFinite, shown.width >= 2, shown.height >= 2 else { return nil }
        let k = scale(shown)
        let size = CGSize(width: (shown.width * k / 2).rounded() * 2, height: (shown.height * k / 2).rounded() * 2)
        return size.width >= 2 && size.height >= 2 ? size : nil
    }

    private static func scale(_ shown: CGRect) -> CGFloat { min(1, side / min(shown.width, shown.height)) }

    /// A length that is a number above 0. `bitRate` would end the app on one that is not a number.
    static func usable(seconds: Double) -> Bool { seconds.isFinite && seconds > 0 }

    static func facts(of url: URL) async throws -> Facts {
        let asset = AVURLAsset(url: url)
        guard try await !asset.loadTracks(withMediaType: .video).isEmpty else { throw Failure.noVideo }
        let duration = try await asset.load(.duration)
        // The camera's own note. `asset.creationDate` would fall back on the moment the file was written,
        // and a clip that came through a messenger would be laid to a wrong set.
        let notes = AVMetadataItem.metadataItems(from: try await asset.load(.metadata), filteredByIdentifier: .quickTimeMetadataCreationDate)
        let shotAt = try await notes.first?.load(.dateValue)
        let pictures = AVAssetImageGenerator(asset: asset)
        pictures.appliesPreferredTrackTransform = true
        pictures.maximumSize = CGSize(width: 420, height: 420)
        let frame = try? await pictures.image(at: CMTimeMultiplyByRatio(duration, multiplier: 1, divisor: 2)).image
        return Facts(shotAt: shotAt, duration: duration.seconds, thumb: frame.flatMap(jpeg))
    }

    /// 3 Mbit/s; a long clip gets less, so that it stays under `mostBytes` with a tenth to spare.
    static func bitRate(seconds: Double) -> Int {
        min(3_000_000, Int(Double(mostBytes) * 0.9 * 8 / max(seconds, 1)))
    }

    /// H.264, SDR (BT.709), upright, 720 on the short side, 15 frames a second. No sound and no metadata: where it was filmed stays on the phone.
    /// Stops with `CancellationError` when the task is cancelled.
    static func convert(_ source: URL, to target: URL) async throws -> Small {
        try? FileManager.default.removeItem(at: target)
        let asset = AVURLAsset(url: source)
        guard let track = try await asset.loadTracks(withMediaType: .video).first else { throw Failure.noVideo }
        let (natural, turn) = try await track.load(.naturalSize, .preferredTransform)
        let duration = try await asset.load(.duration)

        guard usable(seconds: duration.seconds), let size = renderSize(natural: natural, turn: turn) else { throw Failure.noVideo }
        let shown = CGRect(origin: .zero, size: natural).applying(turn)
        let k = scale(shown)
        let layer = AVMutableVideoCompositionLayerInstruction(assetTrack: track)
        layer.setTransform(turn.concatenating(CGAffineTransform(translationX: -shown.minX, y: -shown.minY))
            .concatenating(CGAffineTransform(scaleX: k, y: k)), at: .zero)
        let whole = AVMutableVideoCompositionInstruction()
        whole.timeRange = CMTimeRange(start: .zero, duration: duration)
        whole.layerInstructions = [layer]
        let picture = AVMutableVideoComposition()
        picture.instructions = [whole]
        picture.renderSize = size
        picture.frameDuration = CMTime(value: 1, timescale: fps)
        picture.colorPrimaries = AVVideoColorPrimaries_ITU_R_709_2
        picture.colorTransferFunction = AVVideoTransferFunction_ITU_R_709_2
        picture.colorYCbCrMatrix = AVVideoYCbCrMatrix_ITU_R_709_2

        let reader = try AVAssetReader(asset: asset)
        nonisolated(unsafe) let output = AVAssetReaderVideoCompositionOutput(videoTracks: [track], videoSettings: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        ])
        output.videoComposition = picture
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { throw Failure.noVideo }
        reader.add(output)

        nonisolated(unsafe) let writer = try AVAssetWriter(outputURL: target, fileType: .mp4)
        let settings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: Int(size.width),
            AVVideoHeightKey: Int(size.height),
            AVVideoColorPropertiesKey: [
                AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
                AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
                AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
            ],
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: bitRate(seconds: duration.seconds),
                AVVideoExpectedSourceFrameRateKey: fps,
                AVVideoMaxKeyFrameIntervalDurationKey: 2,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
            ],
        ]
        guard writer.canApply(outputSettings: settings, forMediaType: .video) else { throw Failure.noVideo }
        nonisolated(unsafe) let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        input.expectsMediaDataInRealTime = false
        guard writer.canAdd(input) else { throw Failure.noVideo }
        writer.add(input)

        guard reader.startReading() else { throw reader.error ?? Failure.noVideo }
        guard writer.startWriting(), writer.status == .writing else { throw writer.error ?? Failure.noVideo }
        writer.startSession(atSourceTime: .zero)
        let queue = DispatchQueue(label: "form-clip")
        let end = End(on: queue)
        await withTaskCancellationHandler {
            await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                queue.sync {
                    end.arm {
                        // A writer that failed takes no more calls.
                        if writer.status == .writing { input.markAsFinished() }
                        done.resume()
                    }
                    // Keep this line: after `markAsFinished` the call below ends the process, and the writer
                    // may still say `.writing`, so the status does not tell.
                    guard !end.came else { return }     // cancelled before it began
                    guard writer.status == .writing else { return end.now() }
                    input.requestMediaDataWhenReady(on: queue) {
                        while !end.came && input.isReadyForMoreMediaData {
                            guard !end.cancelled, let frame = output.copyNextSampleBuffer(), input.append(frame) else {
                                end.now()
                                return
                            }
                        }
                    }
                }
            }
        } onCancel: {
            // Not `reader.cancelReading()` here: it must not run beside `copyNextSampleBuffer`.
            end.cancel()
        }
        if Task.isCancelled || reader.status != .completed {
            reader.cancelReading()
            writer.cancelWriting()
            try Task.checkCancellation()
            throw reader.error ?? writer.error ?? Failure.noVideo
        }
        guard writer.status == .writing else { throw writer.error ?? Failure.noVideo }
        await writer.finishWriting()
        guard writer.status == .completed else { throw writer.error ?? Failure.noVideo }

        let small = try digest(target)
        guard small.bytes <= mostBytes else { throw Failure.tooBig }
        return small
    }

    /// The one end of the copying. The block that copies and a cancel both lead here, on `queue`; the first one counts.
    /// A cancel does not wait for the block: a writer that failed (the encoder taken away in the background)
    /// may never call it again.
    final class End: @unchecked Sendable {
        private let queue: DispatchQueue
        private let stop = OSAllocatedUnfairLock(initialState: false)
        private var act: (() -> Void)?          // on `queue` only
        private(set) var came = false           // on `queue` only

        init(on queue: DispatchQueue) { self.queue = queue }

        var cancelled: Bool { stop.withLock { $0 } }

        /// On `queue`. What the end does.
        func arm(_ act: @escaping () -> Void) {
            self.act = act
            if cancelled { now() }
        }

        /// On `queue`.
        func now() {
            guard !came, let act else { return }
            came = true
            self.act = nil
            act()
        }

        /// From anywhere. The block sees it before its next frame; if there is no next call, the queued end comes.
        func cancel() {
            stop.withLock { $0 = true }
            queue.async { self.now() }
        }
    }

    /// Read in pieces, never the whole clip at once.
    private static func digest(_ url: URL) throws -> Small {
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        var hash = SHA256(), bytes = 0
        while let part = try file.read(upToCount: 1 << 20), !part.isEmpty {
            hash.update(data: part)
            bytes += part.count
        }
        return Small(sha256: hash.finalize().map { String(format: "%02x", $0) }.joined(), bytes: bytes)
    }

    private static func jpeg(_ image: CGImage) -> Data? {
        let data = NSMutableData()
        guard let out = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(out, image, [kCGImageDestinationLossyCompressionQuality: 0.7] as CFDictionary)
        return CGImageDestinationFinalize(out) ? data as Data : nil
    }
}
