import SwiftUI

/// The privacy policy and terms, which ship inside the app so they open without a connection.
struct LegalPage: View {
    enum Document: String, Identifiable {
        case privacy = "PRIVACY"
        case terms = "TERMS"

        var id: String { rawValue }
        var title: String { self == .privacy ? "Privacy policy" : "Terms of service" }
    }

    let document: Document

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Space.m) {   // a lazy one jumps, because the parts differ so much in height
                ForEach(Array(Self.blocks(of: text).enumerated()), id: \.offset) { _, block in view(for: block) }
            }
            .padding(Space.gutter)
            .frame(maxWidth: 720, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .textSelection(.enabled)
        .navigationTitle(document.title)
        .navigationBarTitleDisplayMode(.inline)
        .onOpen(log: .legalOpened, document == .privacy ? .privacy : .terms)
    }

    /// The files are plain text. Here they get the quotation marks and apostrophes the rest of the app has.
    private var text: String {
        guard let file = Bundle.main.url(forResource: document.rawValue, withExtension: "md"),
              let text = try? String(contentsOf: file, encoding: .utf8) else { return "This document couldn’t be opened." }
        return text.replacing("'", with: "’").replacing(#/"([^"]*)"/#) { "“\($0.1)”" }
    }

    // MARK: - Just enough Markdown

    nonisolated enum Block: Equatable {
        case heading(String), bullet(String), paragraph(String)
    }

    /// Splits a document into headings, bullets and paragraphs. The top title is left out, because
    /// the page already shows one.
    nonisolated static func blocks(of text: String) -> [Block] {
        var blocks: [Block] = []
        var current: Block?
        func finish() {
            if let current { blocks.append(current) }
            current = nil
        }
        for line in text.components(separatedBy: .newlines).map({ $0.trimmingCharacters(in: .whitespaces) }) {
            if line.isEmpty || line.hasPrefix("# ") {
                finish()
            } else if line.hasPrefix("## ") {
                finish()
                blocks.append(.heading(String(line.dropFirst(3))))
            } else if line.hasPrefix("- ") {
                finish()
                current = .bullet(String(line.dropFirst(2)))
            } else {
                // Lines of one paragraph or bullet are wrapped in the file; join them again.
                current = switch current {
                case .bullet(let text): .bullet(text + " " + line)
                case .paragraph(let text): .paragraph(text + " " + line)
                default: .paragraph(line)
                }
            }
        }
        finish()
        return blocks
    }

    @ViewBuilder private func view(for block: Block) -> some View {
        switch block {
        case .heading(let text):
            Text(text).font(.title3.bold()).padding(.top, Space.m).accessibilityAddTraits(.isHeader)
        case .bullet(let text):
            HStack(alignment: .firstTextBaseline, spacing: Space.s) {
                Text("•").accessibilityHidden(true)
                Text(inline(text)).lineSpacing(3)
            }
        case .paragraph(let text):
            Text(inline(text)).lineSpacing(3)
        }
    }

    private func inline(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: text)) ?? AttributedString(text)
    }
}
