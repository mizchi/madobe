# Madobe の TODO

## 次に着手すること

- [x] **Linux ターミナルの Dvorak 入力を直す。** ブラウザの配列・US・Dvorak を選べる。Chrome で記号、Shift と Ctrl、日本語 IME の確定を確認した。 [入力の通し試験](./browser-wayland/keyboard-layout-smoke.mjs)
- [x] **日英切り替えの範囲を広げる。** 組み込みアプリの操作、Linux の状態表示、読み上げラベルに言語設定を反映する。入力済みの文書やファイル名は保持する。 [通し試験](./browser-wayland/desktop-integration-smoke.mjs)
- [ ] **ソースビルド版の CI と Pages を確認する。** `main` で submodule のビルドと静的サイトの配信が完了したら、公開 URL から Linux ターミナルを起動し、ワークスペース切り替えと外観・言語設定の復元を確認する。 [Desktop CI](https://github.com/mizchi/madobe/actions/workflows/desktop.yml)

## その後の実装・検証

- [x] **同じ Linux VM の Wayland アプリを別々の窓で表示する。** 一方を閉じたあとも、もう一方のプロセスとキーボード入力が続くことを確認した。 [ブラウザでの通し試験](./browser-wayland/wayland-windows-smoke.mjs)
- [x] **Wayland セッションを休止してタブを閉じ、開き直して復元する。** 2 つの PID、作業ディレクトリ、一時ファイルを照合した。保存容量不足、起動設定の違い、永続ディスクの世代不一致も確認した。 [復元の通し試験](./browser-wayland/wayland-tab-restore-smoke.mjs)
- [x] **ホストと Linux のファイルを受け渡す。** 「ファイル」にドロップまたはファイル選択で取り込み、書き出す。Linux の `vi` で編集した内容も同じ画面から書き出せる。 [通し試験](./browser-wayland/desktop-integration-smoke.mjs)
- [x] **Wayland の描画倍率を切り替える。** ディスプレイ追従または固定倍率を選ぶ。描画バッファの倍率と、125% で窓外に張り出すメニューのクリックを照合した。 [メニュー試験](./browser-wayland/wayland-menu-smoke.mjs)
- [x] **Linux のプロセスを表示・終了する。** コントロールセンターで PID・CPU・RSS を読み、確認操作で終了シグナルを送る。 [通し試験](./browser-wayland/desktop-integration-smoke.mjs)
- [ ] **unkernel に `ShmFile.readv()` を提案する。** Wayland の更新範囲をひとつの Worker 要求で読み、上流デモで要求数と描画遅延を比較する。起動直後の `snapshot()` が完了しない件は、既存 issue に対応する候補とする。 [madobe のバッファ読み取り](./browser-wayland/wayland-buffers.js) · [unkernel #124](https://github.com/pithings/unkernel/issues/124)
- [ ] **最初のリリースタグを公開する。** Pages とネイティブ CI を確認し、Web・Linux x86_64・macOS arm64 の配布物と SHA256SUMS を添える。物理 JIS キーボード、macOS の IME 候補位置、VoiceOver / Orca は実機で確認する。 [ロードマップ](./ROADMAP.md) · [実機確認手順](./human_checks.md)
