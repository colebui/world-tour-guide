import SwiftUI
import Testing
@testable import WorldGuide

/// Our own colors are easy to read, measured the way the web's accessibility rules (WCAG) do it: words
/// need 4.5 to 1 against what's behind them. Apple's colors aren't checked.
@MainActor
struct ColorTests {
    @Test(arguments: ColorScheme.allCases)
    func violetWords(in mode: ColorScheme) {
        for background in [Color(.systemBackground), .page, .surface] {
            #expect(contrast(of: .brand, on: [background], in: mode) >= 4.5)
        }
    }

    @Test(arguments: ColorScheme.allCases)
    func violetWordsOnATile(in mode: ColorScheme) {
        #expect(contrast(of: .brand, on: [Color(.systemBackground), .brandTint], in: mode) >= 4.5)
    }

    @Test(arguments: ColorScheme.allCases)
    func whiteWordsOnAFill(in mode: ColorScheme) {
        let fills = Interest.allCases.map(\.fill) + [.brandFill, .grayFill, .redFill]
        for fill in fills { #expect(contrast(of: .white, on: [fill], in: mode) >= 4.5, "\(fill)") }
    }

    /// "Hot" and its flame, on a badge and on the card of a place's page.
    @Test(arguments: ColorScheme.allCases)
    func heatWords(in mode: ColorScheme) {
        for level in HeatLevel.allCases {
            for layers: [Color] in [[.surface, level.badge], [Color(.secondarySystemBackground)]] {
                #expect(contrast(of: level.tint, on: layers, in: mode) >= 4.5, "\(level)")
            }
        }
    }

    /// From 1, the same color, to 21, black on white. `layers` lie on top of each other, the last on top.
    private func contrast(of words: Color, on layers: [Color], in mode: ColorScheme) -> Double {
        var environment = EnvironmentValues()
        environment.colorScheme = mode
        func light(_ layers: [Color]) -> Double {
            var mixed: [Double] = [0, 0, 0]
            for layer in layers {
                let color = layer.resolve(in: environment)
                for (index, part) in [color.red, color.green, color.blue].enumerated() {
                    mixed[index] = Double(part * color.opacity) + mixed[index] * Double(1 - color.opacity)
                }
            }
            let linear = mixed.map { $0 <= 0.04045 ? $0 / 12.92 : pow(($0 + 0.055) / 1.055, 2.4) }
            return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
        }
        let pair = [light(layers + [words]), light(layers)]
        return (pair.max()! + 0.05) / (pair.min()! + 0.05)
    }
}
