import Foundation
import KanaKanjiConverterModuleWithDefaultDictionary

// One line per key, in order. Changing the session discards any unfinished
// composition while keeping the dictionary in memory.
struct Key: Decodable {
    let session: Int
    let key: String
    let shift: Bool
}

struct Update: Encodable {
    let handled: Bool
    let mode: String
    let preedit: String
    let candidates: [String]
    let selected: Int
    let commit: String
}

final class InputMethod {
    private var session: Int?
    private var japanese = true
    private var text = ComposingText()
    private var candidates: [String] = []
    private var selected = 0
    private lazy var converter = KanaKanjiConverter.withDefaultDictionary()
    private lazy var options = ConvertRequestOptions(
        N_best: 10, requireJapanesePrediction: false, requireEnglishPrediction: false,
        keyboardLanguage: .ja_JP, englishCandidateInRoman2KanaInput: false,
        fullWidthRomanCandidate: false, halfWidthKanaCandidate: false, learningType: .nothing,
        maxMemoryCount: 0, shouldResetMemory: false, memoryDirectoryURL: FileManager.default.temporaryDirectory,
        sharedContainerURL: FileManager.default.temporaryDirectory, textReplacer: .withDefaultEmojiDictionary(),
        specialCandidateProviders: KanaKanjiConverter.defaultSpecialCandidateProviders,
        metadata: .init(versionString: "Madobe")
    )

    private func reset() {
        if !candidates.isEmpty { converter.stopComposition() }
        text = ComposingText()
        candidates = []
        selected = 0
    }

    private func finishReading() {
        // A trailing n is still ambiguous until the user commits or converts.
        if text.convertTarget.hasSuffix("n") { text.insertAtCursorPosition("n", inputStyle: .roman2kana) }
    }

    func handle(_ event: Key) -> Update {
        if event.session != session {
            reset()
            session = event.session
        }
        var handled = true
        var commit = ""
        let key = event.key
        let reading = text.convertTarget
        switch key {
        case "ToggleKana", "KanaMode", "Alphanumeric":
            finishReading()
            commit = candidates.isEmpty ? text.convertTarget : candidates[selected]
            reset()
            japanese = key == "ToggleKana" ? !japanese : key == "KanaMode"
        case "Escape" where !candidates.isEmpty, "Backspace" where !candidates.isEmpty:
            converter.stopComposition()
            candidates = []
            selected = 0
        case "Escape" where !reading.isEmpty:
            reset()
        case "Backspace" where !reading.isEmpty:
            text.deleteBackwardFromCursorPosition(count: 1)
        case "Enter" where !reading.isEmpty:
            finishReading()
            commit = candidates.isEmpty ? text.convertTarget : candidates[selected]
            reset()
        case " " where !candidates.isEmpty, "ArrowDown" where !candidates.isEmpty, "ArrowUp" where !candidates.isEmpty:
            let step = key == "ArrowUp" || (key == " " && event.shift) ? -1 : 1
            selected = (selected + step + candidates.count) % candidates.count
        case " " where !reading.isEmpty:
            finishReading()
            var seen: Set<String> = []
            candidates = (converter.requestCandidates(text, options: options).mainResults.map(\.text) + [text.convertTarget])
                .filter { !$0.isEmpty && seen.insert($0).inserted }.prefix(9).map { $0 }
            selected = 0
        case "1"..."9" where key.count == 1 && !candidates.isEmpty:
            if let index = Int(key), index <= candidates.count {
                commit = candidates[index - 1]
                reset()
            }
        default:
            if key.count == 1, key.unicodeScalars.allSatisfy({ $0.value >= 32 && $0.value != 127 }) {
                if !candidates.isEmpty {
                    commit = candidates[selected]
                    reset()
                }
                if japanese && key != " " {
                    let punctuation = [",": "、", ".": "。", "-": "ー", "[": "「", "]": "」"]
                    text.insertAtCursorPosition(punctuation[key] ?? key, inputStyle: .roman2kana)
                } else {
                    commit += key
                }
            } else {
                handled = false
            }
        }
        return Update(handled: handled, mode: japanese ? "kana" : "latin",
                      preedit: candidates.isEmpty ? text.convertTarget : candidates[selected],
                      candidates: candidates, selected: selected, commit: commit)
    }
}

let method = InputMethod()
let decoder = JSONDecoder()
let encoder = JSONEncoder()
let stdout = FileHandle.standardOutput
while let line = readLine() {
    do {
        let event = try decoder.decode(Key.self, from: Data(line.utf8))
        var data = try encoder.encode(method.handle(event))
        data.append(10)
        stdout.write(data)
    } catch {
        FileHandle.standardError.write(Data("Invalid IME message: \(error)\n".utf8))
        exit(1)
    }
}
