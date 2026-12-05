# Madobe（窓辺）

Madobe は、人と AI エージェントが一緒に使うタイル型デスクトップ。ブラウザ、Linux、Apple Silicon の Mac で動き、人がエージェントの変更を確認して取り込める。ブラウザ版では Linux コンテナ内の Wayland 端末もタイルとして開ける。

[公開デモ](https://mizchi.github.io/madobe/) · [Odin/WebGPU で試す](https://mizchi.github.io/madobe/?backend=odin-gpu&font=fonts/ipaexg.ttf) · [Odin で Linux を起動する](https://mizchi.github.io/madobe/?runtime=odin&backend=odin-gpu&font=fonts/ipaexg.ttf) · [開発ロードマップ](./ROADMAP.md)

Linux ターミナルの AArch64 実行器も切り替えられる。`?cpu=odin` は専用カーネルでゲストのユーザー命令を Odin がすべて実行する。`?cpu=hybrid` は未対応命令を kwemu に渡す。どちらも Odin のホストとゲスト起動サービスを使う。[Odin CPU で端末を開く](https://mizchi.github.io/madobe/?cpu=odin) · [対応範囲と測定条件](./browser-wayland/README.md#kwemu-を外して-wayland-を動かす)

ネイティブ版の日本語入力は、起動時に OS 標準の IME（`--ime system`）と azooKey の辞書を使うアプリ内 IME（`--ime azookey`）から選べる。[ビルドと操作方法](./proto-canvas/README.md#ネイティブの日本語入力)

初めて試すなら、Node.js 24 以降と pnpm を用意し、リポジトリ直下から次のコマンドでブラウザ版を起動する。

```sh
cd proto-canvas
pnpm install --frozen-lockfile
pnpm dev
```

[ブラウザ版を開く](http://127.0.0.1:8123/) · [Linux ターミナルを含むデスクトップの起動](./browser-wayland/README.md#試し方) · [Odin ネイティブ版の起動](./proto-canvas/README.md#ネイティブのホスト-ブラウザを使わない)

### 配信とリリース

GitHub Actions は PR と `main` で単体テスト・型チェックを実行し、静的サイトから Odin/WebGPU と Linux ターミナルを起動して入力・リサイズ・終了を確かめる。`main` の成功時には同じ成果物を GitHub Pages に配信する。Linux ターミナルには JSPI 対応の Chromium が必要で、Pages への初回アクセス時には共有メモリを有効にするため、一度自動で再読み込みする。

ブラウザ版ではヘッダーから個人と Agent のワークスペースを切り替え、アプリ、ウィンドウ、アクティビティ、設定を開ける。右のコントロールセンターはセクションごとに折りたためる。`設定` でテーマ、アクセントカラー、日本語・英語を選べる。表示言語はヘッダーとコントロールセンターに適用する。


検証したコミットに `vX.Y.Z` 形式のタグを付けて push すると、CI がリリースを作成し、静的サイト `madobe-web.tar.gz`、Apple Silicon 向け `madobe-macos-arm64.zip`、Linux x86_64 向け `madobe-linux-x86_64.tar.gz`、各ファイルの SHA-256 を記載した `SHA256SUMS` を添付する。`vX.Y.Z-alpha.N` のようにハイフンを含むタグはプレリリースになる。展開したサイトは localhost または HTTPS の静的サーバーで動く。[ワークフロー](./.github/workflows/desktop.yml) · [リリース一覧](https://github.com/mizchi/madobe/releases)

### Mac で日本語入力を試す

macOS 15 以降の Apple Silicon Mac では、Native desktop の Actions 実行から `madobe-macos-arm64` をダウンロードする。Actions の外側の ZIP を展開すると配布用の `madobe-macos-arm64.zip` がある。これを展開したディレクトリで起動する。Node、描画プロセス、変換辞書、フォントはアプリに同梱している。配布物には ad hoc 署名を使っており、Developer ID 署名と Apple の公証は未対応。[検証済みビルド](https://github.com/mizchi/madobe/actions/runs/46714656921) · [ネイティブ CI](https://github.com/mizchi/madobe/actions/workflows/native.yml)

```sh
open -n Madobe.app --args --ime azookey
```

Notes に `nihongo` と打ち、Space で「日本語」を選んで Enter で確定する。OS の IME を使う場合はアプリを通常起動するか、`--ime system` を指定する。[候補・文節・文字種の操作](./proto-canvas/README.md#ネイティブの日本語入力)

### Linux で日本語入力を試す

Ubuntu 24.04 x86_64 向けの配布物には Node、SDL3、Swift の変換エンジンと辞書を同梱している。Wayland または X11 と Vulkan ドライバーのある環境で、Native desktop の Actions 成果物 `madobe-linux-x86_64` に入ったアーカイブを展開して起動する。`--ime system` は、Wayland では Fcitx 5 / Mozc、X11 では IBus / Mozc で確認した。ターミナルはシステムの Python 3 とシェルを使用する。[ネイティブ CI](https://github.com/mizchi/madobe/actions/workflows/native.yml)

```sh
tar -xzf madobe-linux-x86_64.tar.gz
./madobe/madobe --ime azookey
```

- **目的**: Linux デスクトップの構成要素を理解したうえで、Canvas / wasm / Odin で UI 体験のプロトタイプを作る
- **現在地**　ブラウザ版と macOS / Linux のネイティブ版が動く。Odin の窓で、人が agent の保存内容を確認して自分のワークスペースに取り込める。[実装状況とロードマップ](#7-実装状況とロードマップ) · [起動方法](./proto-canvas/README.md#ネイティブのホスト-ブラウザを使わない)
- **プロトコル**: a11y ツリーを正とするパイプラインとワイヤ形式は [`PROTOCOL.md`](./PROTOCOL.md)。こちらが最新で、WIT はこれが固まってから追従させる
- **GUI プラットフォームとしての構成**: アプリの manifest・能力と許可・システムのサービス・セッション・アプリの例 (libghostty-vt のターミナル、カレンダー)・ライト / ダークのテーマと veriss のコントラスト検査は [`PLATFORM.md`](./PLATFORM.md)
- **安全なレイアウト**: mizchi/veriss で、生成された view をタイルの幅の範囲全体で検証する設計は [`VERISS.md`](./VERISS.md)
- **翻訳** (未実装の設計メモ): [`TRANSLATION.md`](./TRANSLATION.md)
- **検証の計画と結果**: [`VALIDATION.md`](./VALIDATION.md)
- **決めたこと**: [`DECISIONS.md`](./DECISIONS.md) (例: Odin の描画 backend は wgpu を主に使う)
- **方針**: GUI 層は抽象化し、ブラウザ Canvas と macOS 単体アプリで先に検証。Linux 実機コンポジタは最後

---

## 1. Linux デスクトップの構成 (下から順に)

```
┌───────────────────────────────────────────────────────────┐
│ アプリ (Firefox, Terminal...)  / ツールキット (GTK, Qt)      │
├───────────────────────────────────────────────────────────┤
│ デスクトップ周辺: D-Bus, xdg-desktop-portal, PipeWire,      │
│                 AT-SPI2 (アクセシビリティツリー)              │
├───────────────────────────────────────────────────────────┤
│ ディスプレイサーバ                                            │
│   X11:     Xorg + WM(i3等) + compositor(picom) が別プロセス   │
│   Wayland: compositor 1 つ (Hyprland, sway, GNOME の Mutter) │
├───────────────────────────────────────────────────────────┤
│ ユーザ空間の下回り: Mesa(GL/Vulkan), GBM/EGL, libinput,       │
│                    libseat/logind                         │
├───────────────────────────────────────────────────────────┤
│ カーネル: DRM/KMS (画面出力), evdev (入力), GPU ドライバ       │
└───────────────────────────────────────────────────────────┘
```

| 部品 | 役割 |
|---|---|
| **DRM/KMS** | カーネルの画面出力 API。解像度設定 (mode setting) と「このバッファをこの画面に出す」(page flip) を行う。コンポジタの最終出力先 |
| **evdev** | カーネルの入力デバイス API (`/dev/input/event*`) |
| **libinput** | evdev の生イベントを、ポインタ加速・タッチパッドのジェスチャなどに正規化するライブラリ |
| **libseat / logind** | 「seat」(画面+キーボード+マウスの一組) の管理。一般ユーザーのプロセスに DRM / 入力デバイスを開く権限を渡す。VT 切り替えも担う |
| **Mesa / GBM / EGL** | GPU の OpenGL/Vulkan 実装と、GPU バッファの確保・共有 (dmabuf) |
| **PipeWire** | 音声と映像ストリーム (画面共有) の配送 |
| **xdg-desktop-portal** | サンドボックスアプリが「スクショ」「画面共有」「ファイル選択」などをユーザーの承認付きで頼む D-Bus API |
| **AT-SPI2** | スクリーンリーダー向けの UI ツリー (D-Bus)。macOS の AX API に相当 |

### X11 (旧来)

- **X server (Xorg)** が画面と入力を所有し、アプリ (クライアント) はソケット越しに「描いて」と頼む。
- **ウィンドウマネージャ (WM)** は「他のウィンドウの位置を決める特権的なクライアント」にすぎない。i3, dwm, xmonad はこれ。合成 (透過・影) はさらに別プロセスの compositor。
- **セキュリティモデルがほぼない**: どのクライアントも他ウィンドウの画面を読め、キー入力を盗聴でき、XTEST 拡張で入力を注入できる (`xdotool`)。
  → AI に自動操作させるのは簡単だが、権限制御はできない。

### Wayland (現行)

- Wayland は**プロトコル**(XML で定義された、Unix ソケット上のオブジェクト指向メッセージ)。「Wayland サーバ」という単体のプログラムはない。
- **コンポジタ** = ディスプレイサーバ + WM + compositor が 1 プロセスにまとまったもの。Hyprland も sway も GNOME (Mutter) も KDE (KWin) も、それぞれが「Wayland の実装」。
- 描画の流れ: アプリは自分でバッファ (共有メモリまたは GPU の dmabuf) に描き、`wl_surface` に attach → commit する。コンポジタはそれらを合成して KMS に出す。コンポジタはアプリのバッファの中身を解釈しない。
- **隔離が前提**: アプリは他のウィンドウを見られず、入力を注入できず、自分の位置すら決められない。必要な機能は拡張プロトコルで個別に許可する:
  - `xdg-shell`: 通常のウィンドウ / `wlr-layer-shell`: バーや壁紙
  - `ext-foreign-toplevel-list`: ウィンドウ一覧の取得
  - `ext-image-copy-capture` / `wlr-screencopy`: 画面キャプチャ
  - `virtual-keyboard` / `wlr-virtual-pointer` / **libei**: 入力の注入
  - portal の RemoteDesktop / ScreenCast: ユーザーの承認付きで上記を行う
- **XWayland**: Wayland 上で X11 アプリを動かす互換レイヤ。
- コンポジタを作るためのライブラリ: **wlroots** (C, sway/river/labwc が使用)、**Smithay** (Rust, niri/COSMIC が使用)。

### Hyprland / sway / niri とは

いずれも **タイル型の Wayland コンポジタ**。Wayland では「タイル型 WM」はコンポジタそのものになる。

| | 特徴 | 外部から操作する IPC |
|---|---|---|
| **Hyprland** | C++ 製。アニメーションが豊富な動的タイル型。wlroots から独立し、低レイヤを自前ライブラリの aquamarine に置き換えた | `hyprctl` (Unix ソケット) + イベント用ソケット |
| **sway** | i3 互換。wlroots の参照実装的な存在 | `swaymsg` (i3 互換の JSON IPC) |
| **niri** | Rust/Smithay 製。横スクロール型のタイル | `niri msg` (JSON) |

**ポイント**: こうした IPC で「ウィンドウ一覧」「フォーカス移動」「ワークスペース移動」は AI から JSON で操作できる。だが**ウィンドウの中身 (ボタンなど) には触れない**。中身はピクセル + AT-SPI でしか見えない。

### macOS との対応

- **WindowServer** が唯一のコンポジタで、置き換えられない。
- **AeroSpace / yabai / Amethyst** は、Accessibility API (`AXUIElement`) で他アプリのウィンドウを外から動かす「後付け」のタイル管理。AeroSpace は i3 風で、仮想ワークスペースは「ウィンドウを画面外に隠す」ことで実現している。CLI があるので AI からも叩きやすい。
- 現状の computer use は「スクショ + 合成入力 (CGEvent)」。権限は「画面収録」と「アクセシビリティ」の全部許可か拒否かの二択で、細かく分けられない。

### QEMU などの仮想化

- **QEMU**: CPU/デバイスのエミュレータで、仮想マシンモニタでもある。**KVM** (Linux) や **HVF** (macOS) と組み合わせるとハードウェア仮想化で高速に動く。
- **virtio-gpu** (+ virgl / venus) でゲストに仮想 GPU を見せる。表示は SPICE / VNC / GTK / Cocoa ウィンドウ。
- Apple Silicon の mac では **UTM** (QEMU の GUI フロントエンド) で aarch64 Linux を動かすのが手軽。
- 自作コンポジタの開発での使い道: **DRM/KMS を直接触るコンポジタを、実機を壊さずに試す**ため。
- 実際の開発の順序は次のとおり:
  1. **ネスト実行**: コンポジタを既存のデスクトップ上の 1 ウィンドウとして動かす (wlroots の wayland/x11 backend、Smithay の winit backend)
  2. **headless**: 画面なしで動かす。CI や AI の自動テストに向く
  3. VM (QEMU) で DRM/KMS
  4. 実機

---

## 2. 問題の整理: なぜ今の GUI は AI 操作と噛み合わないか

1. **ピクセルが唯一の真実**: アプリは描いた後、意味情報を捨てる。a11y ツリーは後付けで、内容も不完全。
2. **操作の主体が区別されない**: 人間と AI が同じマウス/キーボードを奪い合う。アプリは誰が押したかを知らない。
3. **権限が粗い**: 「画面全体を読む」「全入力を注入する」の二択。「このウィンドウのこのボタンだけ」とは言えない。
4. **プレビューと取り消しの仕組みがない**: 操作は即時に副作用を起こす。人間が事前に確認する段階がない。

X11 は (1)〜(4) すべてが緩く、Wayland は (3) を閉じたが代替の意味 API がない。どちらも AI を前提にしていない。

---

## 3. 提案アーキテクチャ

```
          人間 (マウス/キーボード)          AI エージェント (MCP 等)
                    │                                │
                    ▼                                ▼
┌──────────────────────────────────────────────────────────────┐
│ Shell (自作)                                                 │
│  ・Input Router: 入力に actor (human / agent) を付ける          │
│  ・Policy Engine: capability 判定、承認待ち、監査ログ、undo     │
│  ・Layout Engine: タイルツリー (i3/AeroSpace 風)、ワークスペース │
│  ・UI Tree Store: 全アプリの宣言的 UI ツリー (= AI の観測対象)  │
│  ・Renderer: UI ツリー → ピクセル                               │
│  ・Preview: AI の提案操作をゴースト表示/シャドウ実行            │
├──────────────────────────────────────────────────────────────┤
│ Component Host (wasmtime / ブラウザでは jco)                   │
│   app.wasm  app.wasm  generated-ui (json-render 風)  ...      │
├──────────────────────────────────────────────────────────────┤
│ PAL (Platform Abstraction Layer)                             │
│   web-canvas │ macOS (SDL3/Metal) │ linux-nested │ linux-drm  │
└──────────────────────────────────────────────────────────────┘
```

### 設計原則

- **UI は宣言的なツリーで渡す**: アプリはピクセルではなく UI ツリー (の差分) を shell に送る。shell は同じツリーを**人間向けに描画し、AI にも公開する**。AI 用と人間用で表現が分かれない。ピクセル描画は `canvas` ノードという逃げ道として残す。
- **actor を第一級にする**: すべての入力・アクションに「人間か AI か」を付ける。アプリも shell も、それを見て判断できる。
- **capability = WIT の import**: コンポーネントは import したものしか呼べない。アプリの権限はこれで決まる。AI への権限は「(アプリ, ノード, アクション種別) × 期間/回数」の単位で付与する。
- **propose → preview → approve → commit**: AI の操作はまず提案として出させる。人間はゴーストのオーバーレイか、AI 専用ワークスペースでのシャドウ実行で結果を確認してから確定する。危険度の低いものはポリシーで自動承認する。
- **AI 専用ワークスペース**: AI は人間のフォーカスを奪わず、自分のワークスペースで作業する。人間はそれをサムネイルや PiP で眺める。AeroSpace / Hyprland のワークスペース概念を AI と人間で共有するイメージ。
- **生成 UI も同じ土俵に載せる**: json-render のように、AI は「カタログ (許可されたコンポーネントのスキーマ)」の範囲内で JSON の UI を出す。それを同じ UI ツリー形式に流し込めば、生成 UI にも人間のアプリと同じ権限・操作 API・監査が効く。

### 既存 Linux アプリの扱い

Firefox などを動かすには Wayland プロトコルのサーバ実装 (= 本物のコンポジタ) が必要で、これは大仕事になる。そこで既存アプリは「レガシー枠」とし、ピクセル + AT-SPI で扱う。新しいアプリは wasm コンポーネントとして作る。二層構えにするのが現実的。

---

## 4. PAL (GUI 層の抽象)

最小インタフェース:

```
create_window(w, h) / present(rgba_buffer | gpu_frame) / poll_events() -> []Event
clipboard_get/set / now() / request_frame()
```

- 最初は**ソフトウェアレンダラ**(RGBA バッファに CPU で描く) にする。全バックエンドが「バッファを blit するだけ」で済み、移植が楽。GPU 対応は後で足す。
- バックエンド:
  - `web-canvas`: wasm から `ImageData` を `putImageData`。後で WebGPU
  - `macos`: Odin の `vendor:sdl3` が最短。本格的にやるなら Cocoa + Metal (`vendor:darwin`)
  - `linux-nested`: SDL3 か Wayland クライアントとして
  - `linux-drm`: 将来、自分がコンポジタになる段階

---

## 5. wasm / WASI / WIT

- **core wasm** は数値しかやり取りできない。**Component Model** が文字列・リスト・record・variant・resource といった型付きのインタフェースを足す。
- **WIT** はそのインタフェース定義言語。`world` は「import するもの + export するもの」の組で、コンポーネントの契約になる。import していない機能は呼べないので、**構造的に capability-based security になる**。
- **WASI** は WIT で定義された標準インタフェース群 (filesystem, clocks, sockets, http...)。
  - 0.2 (2024): component model ベース
  - 0.3 (2026-06 ratified): `stream<T>` / `future<T>` / `async func` が component model にネイティブで入った。`wasi:io` は廃止。Wasmtime 46 からデフォルトで有効
- 試作のアプリは `gui:app` の world を実装する。ホストに意味ツリーを渡し、保存を使うアプリは `storage` を import する。初期案の `gui:shell` は `wit/shell.wit` に残してある。[実装中の WIT](./proto-canvas/component/wit/app.wit)
- 参考: **wasi-gfx** (`wasi:webgpu`, `wasi:surface`, `wasi:frame-buffer`) は WASI に GPU/画面を持ち込む提案。canvas ノード部分の参考になる。
- ホスト:
  - **wasmtime**: Rust API が最も充実している。C API にも component の API が入ったが、resource / async がどこまで使えるかは `crates/c-api/include/wasmtime/component/` のヘッダで要確認
  - **jco**: ブラウザ / Node 向けに component を JS + core wasm に変換する。同じコンポーネントをブラウザでも動かせる

---

## 6. Odin の位置づけ

- 得意なこと: ネイティブのホスト、レンダラ、レイアウトエンジン。`vendor` に SDL2/SDL3、raylib、wgpu、Metal などのバインディングがある。ターゲットに `js_wasm32` / `wasi_wasm32` / `freestanding_wasm32` がある。
- 苦手なこと: **Component Model のゲスト側**。`wit-bindgen` は Odin に対応していないので、canonical ABI のグルーを手書きする必要がある。
- 実装では TypeScript の shell が意味ツリー、入力の解釈、タイル配置、描画命令の生成を受け持つ。ブラウザとネイティブで同じコードを使う。
- ネイティブでは Node が shell とアプリを動かし、Odin の別プロセスが SDL3 の窓・入力と wgpu-native の描画を受け持つ。WIT コンポーネントは jco が変換し、Node の Worker で実行する。[設計判断](./DECISIONS.md)

---

## 7. 実装状況とロードマップ

### デスクトップと Linux を画面から操作する

窓は既定で固定されている。タイトルバー左上の鍵を押すとフローティングに切り替わり、タイトルバーで移動し、端や角でリサイズできる。鍵をもう一度押すと現在の位置とサイズで固定する。画面上端の中央付近で放すと最大化し、ペーンの中央で放すとその枠に収まる。スナップした窓は引き離すと通常サイズに戻る。パネルの「自動整列」または Alt+E で窓を並べ直せる。タイトルバーの「−」「□」「×」で最小化・最大化・終了する。右のウィンドウ一覧で選ぶと、ドックや別のタブにある窓も戻る。Alt とバッククォートで次の窓、Shift を加えると前の窓へ移る。Alt+L のランチャーではアプリ名を入力し、Enter で検索結果の先頭を開ける。これらはブラウザ版とネイティブ版で共通のシェル操作。[公開デスクトップ](https://mizchi.github.io/madobe/)

ブラウザ版の「Linux の起動設定」で実行環境、メモリ、画面、ネットワーク、音声、共有フォルダー、永続ディスクを選べる。保存すると URL に反映され、次の Linux 起動時に使われる。「Linux ターミナルを開く」→「システム操作」で、ゲストのプロセス・メモリ・ディスク・ネットワークを確認し、再起動・シャットダウンできる。既定の端末は同じタブで一時停止・再開できる。

名前付きディスクは `/data` にマウントされる。Linux のシャットダウン後、起動設定にある「書き出す」でバックアップを保存できる。復元先のディスク名とファイルを選んで「復元」を押し、Linux を起動する。プロセスと一時ディレクトリは一時停止に、タブを閉じた後にも必要なファイルは永続ディスクに保存する。[一連の操作の検証](./browser-wayland/controls-smoke.mjs)

### ファイルと端末を並べて使う

公開デスクトップで「ファイルを開く」を選ぶ。Linux が未起動なら、起動設定で指定した永続ディスクを使って端末を起動する。ディスク名が空なら `workspace` を使う。起動済みの端末にディスクがないときは、起動設定でディスク名と Wayland 端末を選び、端末の「システム操作」から再起動する。

ファイル一覧でフォルダーを開く、名前で絞り込む、フォルダーや UTF-8 テキストを作る操作ができる。文書を開いたら「端末と並べる」で同じ `/data` を扱う端末を左に出す。狭い画面では上下に並ぶ。「ディスクに保存」または Ctrl+S（macOS は ⌘S）で書き込み、更新後の内容は端末からも読める。ページを開き直すと文書を読み直し、同じブラウザに保存した未保存の下書きがあれば復元する。端末側で先に文書が変わっていたときは編集を保持し、エディターからの上書きを拒む。本文の編集上限は 128 KiB。[公開デスクトップ](https://mizchi.github.io/madobe/) · [通しテスト](./browser-wayland/files-smoke.mjs)

### 2026-12-02 時点で動くもの

たとえば、MCP クライアントから agent の作業場で Notes にメモを保存すると、人の Notes は元のまま表示される。人がネイティブの承認パネルで変更前後を読み、「人のワークスペースに書く」を押すと、すでに開いている Notes にメモが現れる。この一連の操作は E2E で確認した。[ネイティブ E2E](./proto-canvas/e2e/native.ts)

| 領域 | 実装と確認範囲 |
|---|---|
| デスクトップ | タイルの分割・移動・タブ化、フォーカス移動、通知、セッション復元が動く。Todo・Settings・Notes・Calendar・Terminal を開ける。[操作方法](./proto-canvas/README.md) |
| Odin の描画と入力 | ブラウザは WebGPU、Linux の窓は SDL3 + wgpu-native。X11 では Xvfb 上で画素、キー入力、リサイズを確認。Wayland は Sway 上でウィンドウを開き、日本語の未確定表示・変換・確定後の描画を確認した。描画にはソフトウェア Vulkan を使用した。[検証記録](./VALIDATION.md) |
| AI との共同操作 | MCP で意味ツリーを読み、操作を提案できる。agent の作業場での保存、人による持ち込みの承認・却下、競合時の上書き防止が動く。変更前後の全文表示とページスクロールはローカルの実装に含まれる。[ワークスペース](./PLATFORM.md#ワークスペース-人--agent) |
| アプリと生成 UI | WIT パッケージの読み込み、Worker の応答期限、能力ごとの許可を実装。組み込みアプリ間では Terminal が Calendar に予定追加を依頼できる。ブラウザでは UI テンプレートの適用・検査・再利用を試せる。[プラットフォーム](./PLATFORM.md) · [テンプレートの検証](./VERISS.md) |
| アクセシビリティと文字入力 | ブラウザは ARIA、Linux は AT-SPI で意味ツリーを公開する。Notes は矢印・ドラッグによる選択範囲を日本語で置換できる。ネイティブ版は OS の IME または azooKey の実辞書で入力する。[入力プロトコル](./PROTOCOL.md) · [実機確認項目](./human_checks.md) |

単体テストに加えて、Linux のヘッドレス・X11・AT-SPI と、macOS の SDL3 / Metal の窓を CI で検証している。アプリ内 IME は macOS と Linux で「日本語」の確定を確認した。Linux のシステム IME は X11 の IBus / Mozc と、Wayland の Fcitx 5 / Mozc で検証した。macOS 15 では標準の日本語入力を選んだ状態で両方式を試し、変換中は Notes の本文が変わらず、確定時に「日本語」が入ることを確認した。物理キーボードと Orca / VoiceOver の実機確認は H14 で追う。[試作の検証結果](./proto-canvas/README.md#結果) · [H14](./human_checks.md#h14-ネイティブのホストを実機で使う)

### 次の開発順

| 順番 | 開発項目 | 完了の目安 |
|---|---|---|
| 1 | **完了 · 持ち込みの結果を表示する。** パネルに提案 ID と反映・却下・競合の結果を残し、Linux では AT-SPI にも通知する。 | Notes で 3 通りを再現し、パネル、AT-SPI の状態と通知、MCP の応答、保存値を照合した。競合時は人の追記が残る。 |
| 2 | **文中のキャレット移動と範囲置換を実装。** Notes の選択範囲に未確定の読みを表示し、確定したときに一度だけ本文を書き換える。 | Chromium、SDL3 / X11 の azooKey、AT-SPI クライアントで確認済み。Linux デスクトップ実機での候補位置・HiDPI・Orca・窓の × は H14 で確認する。 |
| 3 | **macOS の単体アプリを試せる形にする。** Node・レンダラ・辞書・フォントを同梱した配布物は Metal の CI で検証済み。実機での Retina 表示と NSAccessibility を進める。 | Mac 上で配布物から起動し、Retina で Notes に日本語を入力できる。VoiceOver で変更内容を読み、承認した値が再起動後にも残る。 |
| 4 | **実際の AI クライアントで共同作業を評価する。** Notes への追記とタイル変更を題材にする。SDK での自動確認から、人が結果を予測して承認できるかの評価へ進む。 | 各タスクの成否、提案・承認の回数、人が予想した結果と実際の差を H1・H10 に記録する。意味ツリーとスクリーンショットの費用・成功率の比較は H9 で扱う。 |

実装順と検証結果は作業ロードマップで更新する。[開発ロードマップ](./ROADMAP.md)

Mac 実機の起動確認と H10 の試用は、環境がそろえば並行して進められる。翻訳、WIT パッケージからのアプリ間依頼、自前の Wayland コンポジタと DRM/KMS は、その後の拡張候補に置く。[翻訳の設計](./TRANSLATION.md) · [プラットフォームの実装範囲](./PLATFORM.md)

### ブラウザ内で既存の Linux アプリを動かす

ブラウザ版の「Linux ターミナル」から、Linux コンテナ内の Wayland 端末 `foot` と BusyBox の対話シェルを起動できる。Canvas と Odin/WebGPU で、オフラインでのコマンド実行、Notes とのフォーカス切替、タイルのリサイズ、終了と再起動を確認した。端末用 rootfs を起動イメージに組み込み、VM の初期化を簡素化した。日本語フォントを加える前の Odin/WebGPU の比較では、閉じて開き直す時間の中央値が 1.29 秒から 1.17 秒に短縮し、タイル初回の配信量は合計 8.71 MB になった。現在は日本語表示用に M PLUS 1 Code の通常ウェイトを同梱し、端末用の圧縮 rootfs が約 0.98 MB 増えた。次は Wayland 接続後のキーバインド設定と連続スクロールの負荷を測る。[デモ・起動時間の比較](./browser-wayland/README.md#linux-ターミナルの起動時間)

## 参考

- Wayland: https://wayland.freedesktop.org/ / Wayland Book: https://wayland-book.com/
- Hyprland の wlroots 離脱: https://hypr.land/news/independentHyprland
- WASI 0.3: https://bytecodealliance.org/articles/WASI-0.3
- Component Model: https://component-model.bytecodealliance.org/
- json-render: https://github.com/vercel-labs/json-render
