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
    // A candidate can cover just the first clause. Keep the composing count
    // supplied by the dictionary so the remaining reading stays editable.
    private struct Choice {
        let label: String
        let candidate: Candidate?
    }
    private var candidates: [Choice] = []
    private var selected = 0
    private var converter: KanaKanjiConverter?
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
        converter?.stopComposition()
        text = ComposingText()
        candidates = []
        selected = 0
    }

    private func finishReading() {
        // A trailing n is still ambiguous until the user commits or converts.
        if text.convertTarget.hasSuffix("n") { text.insertAtCursorPosition("n", inputStyle: .roman2kana) }
    }

    private func convert() {
        let engine = converter ?? KanaKanjiConverter.withDefaultDictionary()
        converter = engine
        var seen: Set<String> = []
        candidates = []
        selected = 0
        for candidate in engine.requestCandidates(text, options: options).mainResults {
            if candidate.inputable && !candidate.text.isEmpty && seen.insert(candidate.text).inserted {
                candidates.append(Choice(label: candidate.text, candidate: candidate))
            }
            if candidates.count == 9 { break }
        }
        if candidates.count < 9 && !seen.contains(text.convertTarget) {
            candidates.append(Choice(label: text.convertTarget, candidate: nil))
        }
    }

    private var preview: String {
        guard !candidates.isEmpty else { return text.convertTarget }
        let choice = candidates[selected]
        guard let candidate = choice.candidate else { return choice.label }
        var rest = text
        rest.prefixComplete(composingCount: candidate.composingCount)
        return choice.label + rest.convertTarget
    }

    private func accept() -> String {
        guard !candidates.isEmpty else {
            finishReading()
            let reading = text.convertTarget
            reset()
            return reading
        }
        let choice = candidates[selected]
        if let candidate = choice.candidate {
            text.prefixComplete(composingCount: candidate.composingCount)
            if !text.isEmpty {
                converter?.setCompletedData(candidate)
                candidates = []
                selected = 0
                return choice.label
            }
        }
        reset()
        return choice.label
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
            commit = preview
            reset()
            japanese = key == "ToggleKana" ? !japanese : key == "KanaMode"
        case "Escape" where !candidates.isEmpty, "Backspace" where !candidates.isEmpty:
            converter?.stopComposition()
            candidates = []
            selected = 0
        case "Escape" where !reading.isEmpty:
            reset()
        case "Backspace" where !reading.isEmpty:
            text.deleteBackwardFromCursorPosition(count: 1)
        case "Enter" where !reading.isEmpty:
            commit = accept()
        case " " where !candidates.isEmpty, "ArrowDown" where !candidates.isEmpty, "ArrowUp" where !candidates.isEmpty:
            let step = key == "ArrowUp" || (key == " " && event.shift) ? -1 : 1
            selected = (selected + step + candidates.count) % candidates.count
        case " " where !reading.isEmpty:
            finishReading()
            convert()
        case "1"..."9" where key.count == 1 && !candidates.isEmpty:
            if let index = Int(key), index <= candidates.count {
                selected = index - 1
                commit = accept()
            }
        default:
            if key.count == 1, key.unicodeScalars.allSatisfy({ $0.value >= 32 && $0.value != 127 }) {
                if !candidates.isEmpty {
                    commit = accept()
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
                      preedit: preview, candidates: candidates.map(\.label), selected: selected, commit: commit)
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
