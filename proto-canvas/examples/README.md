# Odin・MoonBit・Rust の Madobe アプリ

3 つのサンプルは同じカウンターです。窓に `Count: 0` が表示され、`Add one` を押すと値が増えます。`start` で意味ツリーを送り、`on-action` でフォーカスとクリックを受け取ります。インターフェースは [`gui-app` world](../component/wit/app.wit) です。

| 言語 | 編集するファイル | ビルドに使うもの |
| --- | --- | --- |
| Odin | [counter.odin](counter-odin/counter.odin) と [WIT 変換用の bridge.c](counter-odin/bridge.c) | Odin dev-2026-11、Zig、`wit-bindgen` |
| MoonBit | [counter.mbt](counter-moonbit/counter.mbt) | MoonBit 0.1.20261126、`wit-bindgen` 0.63.0 |
| Rust | [lib.rs](counter-rust/src/lib.rs) | Rust、`wasm32-wasip2` ターゲット |

共通で `wasm-tools` が必要です。Odin と MoonBit のバインディングはビルド時に生成します。Odin の C ブリッジは WIT の入出力を変換し、カウントは Odin のコードが持ちます。

## ビルドと起動

`proto-canvas` で、試す言語のコマンドを実行します。

```sh
sh examples/build.sh odin
sh examples/build.sh moonbit
sh examples/build.sh rust
```

インストールに使う `app.json` と `counter.wasm` が `www/examples/counter-<言語>/` にできます。

- ブラウザ版では `pnpm dev` で Madobe を起動し、コントロールセンターの「開発者」→「パッケージ」に `http://127.0.0.1:8123/examples/counter-odin/app.json` などを入れます。インストール後は「アプリ」からカウンターを開けます。
- ネイティブ版ではビルド済みの Madobe を `--package` 付きで起動します。開発ビルドなら `node native/host.ts --package www/examples/counter-odin/app.json` でも読み込めます。
