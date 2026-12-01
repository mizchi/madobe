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
    let cursor: Int
    let candidates: [String]
    let selected: Int
    let candidateOffset: Int
    let conversionID: Int
    let totalCandidates: Int
    let commit: String
}

final class InputMethod {
    private static let punctuation: [Character: Character] = [",": "、", ".": "。", "-": "ー", "[": "「", "]": "」"]
    private static let romanPunctuation = Dictionary(uniqueKeysWithValues: punctuation.map { ($1, $0) })
    private var session: Int?
    private var japanese = true
    private var text = ComposingText()
    // A candidate can cover just the first clause. Keep the composing count
    // supplied by the dictionary so the remaining reading stays editable.
    private struct Choice {
        let label: String
        let candidate: Candidate?
        let count: ComposingCount
    }
    private var candidates: [Choice] = []
    private var conversionID = 0
    private static let pageSize = 9
    private var selected = 0
    private var pageStart: Int { selected / Self.pageSize * Self.pageSize }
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
        // Conversion and commit apply to the whole reading, including text after the caret.
        _ = text.moveCursorFromCursorPosition(count: text.convertTarget.count - text.convertTargetCursorPosition)
        // A trailing n is still ambiguous until the user commits or converts.
        if text.convertTarget.hasSuffix("n") {
            text.insertAtCursorPosition([.init(piece: .compositionSeparator, inputStyle: .roman2kana)])
        }
    }

    private func convert(prefixLength: Int? = nil) {
        conversionID += 1
        let engine = converter ?? KanaKanjiConverter.withDefaultDictionary()
        converter = engine
        var target = text
        if let prefixLength {
            _ = target.moveCursorFromCursorPosition(count: prefixLength - target.convertTargetCursorPosition)
            target = target.prefixToCursorPosition()
        }
        var seen: Set<String> = []
        candidates = []
        selected = 0
        for candidate in engine.requestCandidates(target, options: options).mainResults {
            guard candidate.inputable && !candidate.text.isEmpty else { continue }
            if prefixLength != nil {
                // An explicitly selected clause must be converted in full.
                var rest = target
                rest.prefixComplete(composingCount: candidate.composingCount)
                if !rest.isEmpty { continue }
            }
            if seen.insert(candidate.text).inserted {
                let count = prefixLength.map(ComposingCount.surfaceCount) ?? candidate.composingCount
                candidates.append(Choice(label: candidate.text, candidate: candidate, count: count))
            }
        }
        if !seen.contains(target.convertTarget) {
            candidates.append(Choice(label: target.convertTarget, candidate: nil, count: .surfaceCount(target.convertTarget.count)))
        }
    }

    private var remaining: ComposingText {
        guard !candidates.isEmpty else { return text }
        var rest = text
        rest.prefixComplete(composingCount: candidates[selected].count)
        return rest
    }

    private var preview: String {
        candidates.isEmpty ? text.convertTarget : candidates[selected].label + remaining.convertTarget
    }

    private func resizeClause(by delta: Int) {
        finishReading()
        let length = text.convertTarget.count
        let current = candidates.isEmpty ? length : length - remaining.convertTarget.count
        convert(prefixLength: min(length, max(1, current + delta)))
    }

    private func accept() -> String {
        guard !candidates.isEmpty else {
            finishReading()
            let reading = text.convertTarget
            reset()
            return reading
        }
        let choice = candidates[selected]
        text.prefixComplete(composingCount: choice.count)
        if text.isEmpty {
            reset()
        } else {
            if let candidate = choice.candidate { converter?.setCompletedData(candidate) }
            candidates = []
            selected = 0
        }
        return choice.label
    }

    // Japanese IME function keys commit the reading or the actual typed Roman keys.
    // A composition separator finalizes a trailing n without becoming a typed character.
    private func commitScript(_ key: String) -> String {
        defer { reset() }
        if key == "F9" || key == "F10" {
            let roman = String(text.input.compactMap { element -> Character? in
                guard case let .character(c) = element.piece else { return nil }
                return Self.romanPunctuation[c] ?? c
            })
            return key == "F9" ? roman.applyingTransform(.fullwidthToHalfwidth, reverse: true) ?? roman : roman
        }
        finishReading()
        let kana = text.convertTarget
        if key == "F6" { return kana }
        let katakana = kana.applyingTransform(.hiraganaToKatakana, reverse: false) ?? kana
        return key == "F8" ? katakana.applyingTransform(.fullwidthToHalfwidth, reverse: false) ?? katakana : katakana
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
        case "NonConvert":
            finishReading()
            commit = text.convertTarget
            reset()
            japanese = false
        case "Escape" where !candidates.isEmpty, "Backspace" where !candidates.isEmpty:
            converter?.stopComposition()
            candidates = []
            selected = 0
        case "Escape" where !reading.isEmpty:
            reset()
        case "Backspace" where !reading.isEmpty:
            text.deleteBackwardFromCursorPosition(count: 1)
        case "ArrowLeft" where event.shift && !reading.isEmpty, "ArrowRight" where event.shift && !reading.isEmpty:
            resizeClause(by: key == "ArrowLeft" ? -1 : 1)
        case "F6", "F7", "F8", "F9", "F10":
            if reading.isEmpty { handled = false }
            else { commit = commitScript(key) }
        case "Delete" where candidates.isEmpty && !reading.isEmpty:
            text.deleteForwardFromCursorPosition(count: 1)
        case let motion where ["ArrowLeft", "ArrowRight", "Home", "End"].contains(motion) && candidates.isEmpty && !reading.isEmpty && !event.shift:
            let pos = text.convertTargetCursorPosition
            let target: Int
            switch motion {
            case "ArrowLeft": target = pos - 1
            case "ArrowRight": target = pos + 1
            case "Home": target = 0
            default: target = reading.count
            }
            _ = text.moveCursorFromCursorPosition(count: target - pos)
        case "Enter" where !reading.isEmpty:
            commit = accept()
        case " " where !candidates.isEmpty, "Convert" where !candidates.isEmpty, "ArrowDown" where !candidates.isEmpty, "ArrowUp" where !candidates.isEmpty:
            let step = key == "ArrowUp" || (key == " " && event.shift) ? -1 : 1
            selected = (selected + step + candidates.count) % candidates.count
        case "PageUp" where !candidates.isEmpty, "PageDown" where !candidates.isEmpty:
            let delta = key == "PageUp" ? -Self.pageSize : Self.pageSize
            if candidates.indices.contains(pageStart + delta) {
                selected = min(candidates.count - 1, selected + delta)
            }
        case " " where !reading.isEmpty, "Convert" where !reading.isEmpty, "ArrowDown" where !reading.isEmpty:
            finishReading()
            convert()
        case "Convert":
            japanese = true
        case "1"..."9" where key.count == 1 && !candidates.isEmpty:
            if let index = Int(key), pageStart + index <= candidates.count {
                selected = pageStart + index - 1
                commit = accept()
            }
        default:
            if key.count == 1, key.unicodeScalars.allSatisfy({ $0.value >= 32 && $0.value != 127 }) {
                if !candidates.isEmpty {
                    commit = accept()
                }
                if japanese && key != " " {
                    text.insertAtCursorPosition(String(Self.punctuation[Character(key)] ?? Character(key)), inputStyle: .roman2kana)
                } else {
                    commit += key
                }
            } else {
                handled = false
            }
        }
        let prefix = candidates.isEmpty ? String(text.convertTarget.prefix(text.convertTargetCursorPosition)) : candidates[selected].label
        let caret = prefix.unicodeScalars.count
        return Update(handled: handled, mode: japanese ? "kana" : "latin",
                      preedit: preview, cursor: caret, candidates: candidates.dropFirst(pageStart).prefix(Self.pageSize).map(\.label),
                      selected: selected - pageStart, candidateOffset: pageStart, conversionID: conversionID, totalCandidates: candidates.count, commit: commit)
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
