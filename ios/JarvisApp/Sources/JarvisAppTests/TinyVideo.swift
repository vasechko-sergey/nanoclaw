import AVFoundation
@testable import Jarvis

/// Videos for tests, made on the spot: grey frames with coloured corners, no sound. Nobody's clip is in the repository.
enum TinyVideo {
    /// HLG by default, as an iPhone films. `turned` is a phone held upright: the frames lie, a flag turns them.
    static func make(at url: URL, seconds: Double = 1, fps: Int32 = 30, width: Int = 1920, height: Int = 1080,
                     hdr: Bool = true, turned: Bool = true, shotAt: String? = "2026-01-02T08:34:05+0530") async throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        var settings: [String: Any] = [
            AVVideoCodecKey: hdr ? AVVideoCodecType.hevc : .h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
        ]
        if hdr {
            settings[AVVideoColorPropertiesKey] = [
                AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_2020,
                AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_2100_HLG,
                AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_2020,
            ]
        }
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        if turned { input.transform = CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: CGFloat(height), ty: 0) }
        let format = hdr ? kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        let frames = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: format,
            kCVPixelBufferWidthKey as String: width,
            kCVPixelBufferHeightKey as String: height,
        ])
        if let shotAt {
            let item = AVMutableMetadataItem()
            item.identifier = .quickTimeMetadataCreationDate
            item.dataType = kCMMetadataBaseDataType_UTF8 as String
            item.value = shotAt as NSString
            writer.metadata = [item]
        }
        writer.add(input)
        guard writer.startWriting() else { throw writer.error! }
        writer.startSession(atSourceTime: .zero)
        for i in 0..<Int(seconds * Double(fps)) {
            while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
            var buffer: CVPixelBuffer?
            CVPixelBufferPoolCreatePixelBuffer(nil, frames.pixelBufferPool!, &buffer)
            CVPixelBufferLockBaseAddress(buffer!, [])
            for plane in 0..<2 {
                let size = CVPixelBufferGetBytesPerRowOfPlane(buffer!, plane) * CVPixelBufferGetHeightOfPlane(buffer!, plane)
                memset(CVPixelBufferGetBaseAddressOfPlane(buffer!, plane)!, plane == 0 ? 0x60 : 0x80, size)
            }
            // Stored top left red, top right green, bottom left blue, bottom right yellow (Y, Cb, Cr).
            let side = min(width, height) / 4
            paint(buffer!, (81, 90, 240), x: 0, y: 0, side: side, hdr: hdr)
            paint(buffer!, (145, 54, 34), x: width - side, y: 0, side: side, hdr: hdr)
            paint(buffer!, (41, 240, 110), x: 0, y: height - side, side: side, hdr: hdr)
            paint(buffer!, (210, 16, 146), x: width - side, y: height - side, side: side, hdr: hdr)
            CVPixelBufferUnlockBaseAddress(buffer!, [])
            guard frames.append(buffer!, withPresentationTime: CMTime(value: CMTimeValue(i), timescale: fps)) else { throw writer.error! }
        }
        input.markAsFinished()
        await writer.finishWriting()
        guard writer.status == .completed else { throw writer.error! }
    }

    /// A square of one colour in a locked buffer. 10 bit keeps the value in the high byte of two.
    private static func paint(_ buffer: CVPixelBuffer, _ color: (UInt8, UInt8, UInt8), x: Int, y: Int, side: Int, hdr: Bool) {
        let wide = hdr ? 2 : 1
        for plane in 0..<2 {
            let base = CVPixelBufferGetBaseAddressOfPlane(buffer, plane)!.assumingMemoryBound(to: UInt8.self)
            let row = CVPixelBufferGetBytesPerRowOfPlane(buffer, plane)
            let values = plane == 0 ? [color.0] : [color.1, color.2]
            let half = plane == 0 ? 1 : 2       // the colour plane has half the samples each way
            for line in (y / half)..<((y + side) / half) {
                for column in (x / half)..<((x + side) / half) {
                    for (i, value) in values.enumerated() {
                        base[line * row + (column * values.count + i) * wide + wide - 1] = value
                    }
                }
            }
        }
    }
}
