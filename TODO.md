# Madobe の TODO

## 次に着手すること

- [ ] **Linux ターミナルの Dvorak 入力を直す。** 現状はブラウザで `code=KeyQ`、`key='` を受け取ると、ゲストの `wev` には `q` が届く。wland が転送する物理キーに対して、ゲストが使う配列を設定できるようにする。Dvorak と US 配列で文字・記号、修飾キー付きのショートカット、日本語 IME の確定を検証する。
- [ ] **日英切り替えの範囲を広げる。** ヘッダーとコントロールセンターに続き、組み込みアプリの操作ラベル、Linux タイルの状態表示、読み上げラベルを切り替えられるようにする。文書の本文やファイル名はユーザーが入力した表記を使う。
- [ ] **ソースビルド版の CI と Pages を確認する。** `main` で submodule のビルドと静的サイトの配信が完了したら、公開 URL から Linux ターミナルを起動し、ワークスペース切り替えと外観・言語設定の復元を確認する。 [Desktop CI](https://github.com/mizchi/madobe/actions/workflows/desktop.yml)

## その後の実装・検証

- [ ] **同じ Linux VM の Wayland アプリを別々の窓で表示する。** 一方の窓を閉じても、もう一方のプロセスとキーボード入力が維持されることを確認する。
- [ ] **ブラウザを閉じた後にも Linux を休止状態から復元できるようにする。** PID と PTY を照合し、容量不足やディスク世代の不一致が起きても保存済みの状態を保持する。
- [ ] **unkernel に `ShmFile.readv()` を提案する。** Wayland の更新範囲をひとつの Worker 要求で読み、上流デモで要求数と描画遅延を比較する。起動直後の `snapshot()` が完了しない件は、既存 issue に対応する候補とする。 [madobe のバッファ読み取り](./browser-wayland/wayland-buffers.js) · [unkernel #124](https://github.com/pithings/unkernel/issues/124)
- [ ] **最初のリリースタグを公開する。** Pages とネイティブ CI を確認し、Web・Linux x86_64・macOS arm64 の配布物と SHA256SUMS を添える。物理 JIS キーボード、macOS の IME 候補位置、VoiceOver / Orca は実機で確認する。 [ロードマップ](./ROADMAP.md) · [実機確認手順](./human_checks.md)
