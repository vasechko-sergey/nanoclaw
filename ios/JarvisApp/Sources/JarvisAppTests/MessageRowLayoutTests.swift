import XCTest
import SwiftUI
@testable import Jarvis

/// An agent reply laid out the way the chat lays it out must show every block
/// whole. The chat cell measures a row, then lays it out at exactly that
/// height; a reply ended in «…» when a block inside got less than it needed
/// (Payne 2026-10-09: list items; Scrooge 2026-11-05: the closing paragraph
/// under a table).
///
/// The check: the bottom of the whole reply renders exactly like its last
/// block rendered on its own. A squeezed block always shows there — either the
/// last block itself is cut short, or the height it lost elsewhere comes back
/// as a gap that lifts the last block off the bottom.
@MainActor
final class MessageRowLayoutTests: XCTestCase {

    /// iPhone SE / mini, 15, 17 Pro, Pro Max. Whether a block gets squeezed
    /// depends on how the lines wrap, so one width alone proves little.
    private let widths: [CGFloat] = [375, 393, 402, 440]

    func test_scroogeReply_closingParagraphUnderATable_rendersWhole() throws {
        try assertBottomMatchesLastBlock(full: Self.scroogeTaxReply,
                                         lastBlock: Self.scroogeTaxReplyLastBlock,
                                         name: "scrooge-2026-11-05")
    }

    func test_payneReply_listItemsBeforeAParagraph_renderWhole() throws {
        try assertBottomMatchesLastBlock(full: Self.payneOptionsReply,
                                         lastBlock: Self.payneOptionsReplyLastBlock,
                                         name: "payne-2026-10-09")
    }

    // MARK: - Harness

    private func assertBottomMatchesLastBlock(full: String, lastBlock: String, name: String,
                                              file: StaticString = #filePath, line: UInt = #line) throws {
        XCTAssertTrue(full.hasSuffix(lastBlock), "fixture: the last block must end the reply", file: file, line: line)
        for width in widths {
            let whole = try render(full, width: width)
            let alone = try render(lastBlock, width: width)
            // Two lines of the closing text plus the row's bottom padding.
            let bandPx = Int((48 * whole.scale).rounded())
            let mismatch = bottomBandMismatch(whole.pixels, alone.pixels, bandPx: bandPx)
            if mismatch > 0.01 {
                add(whole.image, "\(name)-w\(Int(width))-whole")
                add(alone.image, "\(name)-w\(Int(width))-last-block-alone")
            }
            XCTAssertLessThan(mismatch, 0.01,
                              "width \(Int(width)): the reply's last lines differ from its last block alone "
                              + "(\(Int(mismatch * 100))% of the bottom band) — a block was squeezed",
                              file: file, line: line)
        }
    }

    private struct Rendered {
        let image: UIImage
        let pixels: Pixels
        let scale: CGFloat
    }

    /// Hosts the real `MessageRow` at `width`, sizes it to its measured height
    /// and lays it out at exactly that height — what the chat cell does.
    private func render(_ text: String, width: CGFloat) throws -> Rendered {
        let message = ChatMessage(id: "layout-\(UUID().uuidString)", role: .assistant,
                                  content: .text(text),
                                  timestamp: Date(timeIntervalSince1970: 1_793_800_000),
                                  agentId: "scrooge")
        let host = UIHostingController(rootView: MessageRow(message: message, isLast: true))
        host.safeAreaRegions = []
        host.view.backgroundColor = .clear
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow()
        window.frame = CGRect(x: 0, y: 0, width: width, height: 1400)
        window.backgroundColor = .clear
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        defer { window.isHidden = true }

        let measured = host.sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude))
        let height = ceil(measured.height)
        XCTAssertLessThan(height, window.bounds.height, "fixture taller than the render window")
        window.rootViewController?.addChild(host)
        window.rootViewController?.view.addSubview(host.view)
        host.view.frame = CGRect(x: 0, y: 0, width: width, height: height)
        host.didMove(toParent: window.rootViewController)
        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.15))

        let format = UIGraphicsImageRendererFormat()
        format.scale = window.screen.scale
        format.opaque = false
        let image = UIGraphicsImageRenderer(bounds: host.view.bounds, format: format).image { _ in
            _ = host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true)
        }
        let pixels = try XCTUnwrap(Pixels(image), "could not read rendered pixels")
        return Rendered(image: image, pixels: pixels, scale: format.scale)
    }

    /// Fraction of pixels in the bottom `bandPx` rows that differ between the
    /// two renders, at the best vertical alignment within ±3 px (frames round to
    /// whole pixels, so an exact match can sit one or two rows off).
    private func bottomBandMismatch(_ a: Pixels, _ b: Pixels, bandPx: Int) -> Double {
        guard a.width == b.width, a.height >= bandPx + 3, b.height >= bandPx + 3 else { return 1 }
        var best = 1.0
        for dy in -3...3 {
            var differing = 0
            var total = 0
            for row in 0..<bandPx {
                let ya = a.height - 1 - row
                let yb = b.height - 1 - row + dy
                guard yb >= 0, yb < b.height else { continue }
                for x in 0..<a.width {
                    total += 1
                    if a.differs(from: b, xa: x, ya: ya, xb: x, yb: yb) { differing += 1 }
                }
            }
            if total > 0 { best = min(best, Double(differing) / Double(total)) }
        }
        return best
    }

    private func add(_ image: UIImage, _ name: String) {
        let a = XCTAttachment(image: image)
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }

    // MARK: - Fixtures (real replies, verbatim)

    /// Scrooge → owner, 2026-11-05 (outbound seq 625). On the phone the last
    /// line read «так что просрочка тут была бы чи…».
    static let scroogeTaxReply = """
    Сергей, за октябрь ИП должен государству ₾259.85. Платить и подавать декларацию надо **до 15 ноября**. Это 10 дней, не тяни.

    | Налог ИП (Грузия) | 2026-10 |
    |---|---|
    | Оборот за месяц | £7,475 → ₾25,985 |
    | Накопительно с начала года | ₾154,084 |
    | Налог за месяц | ₾259.85 |
    | Использовано из 500k | 30.82% |
    | Задекларировать до | 2026-11-15 |

    - Курс Нацбанка Грузии на 23 октября: 3.4762.
    - Платёж один: Anna Money, «Service fees October 2026».
    - До порога 500k осталось ₾345,916. Ставка 1%, до 3% далеко.
    - НДС тебя не касается: услуги иностранному клиенту, порог 100k не затрагивается.

    \(scroogeTaxReplyLastBlock)
    """

    static let scroogeTaxReplyLastBlock = """
    Расчёт справочный, декларация в RS.ge остаётся за тобой. Ставка 1% действует, только если твоя деятельность не из запрещённого списка №415 (консалтинг, аудит и подобное). Если в документах у тебя «консалтинг», статус под угрозой.

    Bah! Двести шестьдесят лари. Это дешевле одного ужина в Чангу, так что просрочка тут была бы чистым идиотизмом.
    """

    /// Payne → owner, 2026-10-09 (outbound seq 3045). On the phone items 1 and
    /// 2 read «…Грудь и с…» and «…на границе…».
    static let payneOptionsReply = """
    Да, солдат, ты прав. Это сделал я сам и сделал осознанно, но против твоей схемы «основная группа, потом антагонист». Грудь в Верх А уже стоит на 9 подходах, а выше 8–9 за тренировку мои разборы не рекомендуют. Поэтому я сдвинул добавку на тяги и руки. Но ты просил, чтобы верх рос, а это значит, что рост должен идти в основной группе дня. Лишних тяг ты не просил.

    Варианты:
    1. **Добавка в основное.** В Верх А +1 подход в жим лёжа и в хаммер. В Верх Б +1 в подтягивания и в тягу хаммера. Антагонисты и руки остаются как в лёгкую неделю. Грудь и спина на своём дне выходят выше потолка. Это жёсткий вариант, но он честный про рост.
    2. **Добавка в основное, но потолок держим.** То же, но Смит с наклоном на этих неделях снимаем. Грудь и спина остаются на границе потолка, объём не растёт сверх.
    3. **Как в прошлом плане.** Добавка в антагониста и руки.

    \(payneOptionsReplyLastBlock)
    """

    static let payneOptionsReplyLastBlock = """
    Я бы взял второй: потолок держится, добавка в основной группе. Выбирай, и я пересчитаю время.
    """
}

/// RGBA8 copy of a rendered image, for pixel comparison.
private struct Pixels {
    let width: Int
    let height: Int
    private let bytes: [UInt8]

    init?(_ image: UIImage) {
        guard let cg = image.cgImage else { return nil }
        let w = cg.width, h = cg.height
        var buf = [UInt8](repeating: 0, count: w * h * 4)
        let ok = buf.withUnsafeMutableBytes { raw -> Bool in
            guard let ctx = CGContext(data: raw.baseAddress, width: w, height: h,
                                      bitsPerComponent: 8, bytesPerRow: w * 4,
                                      space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
            return true
        }
        guard ok else { return nil }
        width = w
        height = h
        bytes = buf
    }

    /// Rows count from the top. Differs = any channel off by more than 48 of
    /// 255 — anti-aliasing noise stays under that, a different glyph does not.
    func differs(from other: Pixels, xa: Int, ya: Int, xb: Int, yb: Int) -> Bool {
        let i = (ya * width + xa) * 4
        let j = (yb * other.width + xb) * 4
        for c in 0..<4 where abs(Int(bytes[i + c]) - Int(other.bytes[j + c])) > 48 { return true }
        return false
    }
}
