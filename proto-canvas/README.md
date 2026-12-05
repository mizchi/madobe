# proto-canvas

[PROTOCOL.md](../PROTOCOL.md) のパイプラインを、ブラウザの Canvas で最小限に通した試作。

![提案のプレビュー](docs/proposal-preview.png)

## 何があるか

| 層 | ファイル | 内容 |
|---|---|---|
| P1 意味ツリー | `src/tree.ts`, `src/apps/*.ts` | Todo と Settings の 2 つのアプリ。view を知らず、ARIA 語彙のツリーを出すだけ |
| P2 意味的な入力 | `src/shell.ts` `dispatch` | 人間のクリックやキー入力は、hit test でノードを特定して action にする。agent は承認済みの提案の範囲でしか通らない。すべて監査ログに残る |
| P3 template | `src/catalog.ts` | json-render 風のカタログ。静的検査 (語彙・値の範囲・自己再帰の禁止) |
| キャッシュ | `src/signature.ts`, `src/cache.ts` | 構造シグネチャ (値と件数に依存しない) → template。ephemeral / pinned / rejected |
| 展開 | `src/expand.ts` | 決定的に展開する。操作できるノードの抜け・重複、role との不一致があれば、その template を捨てて既定レンダラに戻す |
| レイアウト | `src/layout.ts` | portable な flex の部分集合の簡易版 (後で crater-layout に置き換え、veriss で証明する) |
| P4b 描画 | `src/render.ts`, `src/backend/canvas.ts` | display list → Canvas 2D |
| P4b 描画 (Odin + wgpu、**Odin の主な backend**) | `backend-odin-gpu/gpu.odin`, `src/backend/odin-gpu.ts` | 同じ display list を GPU のインスタンス描画 (draw call 1 回) で描く。ブラウザでは WebGPU、ネイティブでは wgpu-native ([../DECISIONS.md](../DECISIONS.md)) |
| P4b 描画 (Odin、ソフトウェア) | `backend-odin/raster.odin`, `src/backend/odin.ts` | 同じ display list を、Odin (js_wasm32) のソフトウェア描画で描く。文字は stb_truetype。GPU 版の比較の基準と、GPU が使えないときの代わり |
| a11y | `src/backend/aria.ts` | 意味ツリーを ARIA 付きの見えない DOM に写し、widget の位置に重ねる。スクリーンリーダーの操作は人の意味的な操作として shell に戻る。AI の提案と拒否は `aria-live` で読み上げる |
| P5 IME | `src/backend/canvas.ts` | 隠し textarea に OS の IME を任せる。preedit は表示だけで木に入れず、確定文字列を `replaceSelectedText` にする |
| veriss への lowering | `src/lower.ts` | View Tree → HTML + CSS + 文字の契約 ([VERISS.md](../VERISS.md)) |
| wasm コンポーネント | `component/`, `src/apps/component-app.ts` | Rust の Todo を WIT のコンポーネントにしたもの。import は `host.emit` だけ (std の WASI はホストが絞る) |
| 既存アプリ | `legacy/`, `src/legacy/` | GTK のアプリを AT-SPI で読み、意味ツリーに写して同じ権限モデルで操作する |
| MCP | `mcp/server.ts`, `src/mcp-link.ts` | AI 向けの口。読む・提案する・待つだけで、承認の tool は無い |
| プラットフォーム | `src/platform/`, `src/apps/manifests.ts`, `src/apps/launcher.ts` | アプリの manifest と registry、能力の確認付きのシステムのサービス (storage / clipboard / 通知 / アプリの起動 / 擬似端末)、許可の要求 (人だけが答える)、セッションの保存と復元 ([../PLATFORM.md](../PLATFORM.md)) |
| アプリの例: Terminal | `src/apps/terminal/`, `pty/server.ts` | libghostty-vt (ghostty-web の wasm) の端末。画面は意味ツリーの `log`。内蔵シェル、または `?pty=` でホストの bash |
| アプリのパッケージ | `src/platform/packages.ts`, `src/platform/worker-runner.ts`, `packages/` | `app.json` + `.wasm`。glue はホストが jco の `generate` で作る (パッケージの JS は動かさない)。能力 = import。コンポーネントは Worker で動き、応答しなければ止める |
| アプリの例: Calendar | `src/apps/calendar.ts` | 月の表を ARIA の table で出す。列は等幅の行 (`equal`) で揃える。予定は storage、今日の予定を通知 |
| テーマ | `src/theme.ts`, `www/index.html` | ライト / ダーク (システムに従う・明示)。lowering はダークを `prefers-color-scheme: dark` の色の宣言として出し、veriss が両方のコントラストを検査する |
| ワークスペース | `src/platform/services.ts`, `src/apps/agent-desk.ts`, `src/platform/platform.ts` | 人と agent のワークスペース (Alt+1 / Alt+2)。agent は自分のワークスペースで直接操作し、保存は重ねた層に溜まる。持ち込みは人が承認する |
| 通知 | `src/shell.ts` (`drawNotices`), `src/platform/platform.ts` | 通知を窓より上の層に描く (アプリから描けない)。出どころは manifest の名前。6 秒で消え、押すと出した窓へ移る |
| ネイティブのホスト | `native/host.ts`, `native/renderer/main.odin`, `native/panel.ts` | ブラウザを使わずに動かす。Node でプラットフォームと shell を組み立て、Odin の描画プロセス (SDL3 + wgpu-native) が描く。人だけが答えるパネルはホストが描く |

## Chat

個人ワークスペースの「アプリ」から **Chat** を開けます。Enter または「送信」で送信し、生成中の応答を会話欄で確認できます。途中で「停止」を選べます。送信済みの会話は Madobe のローカル保存領域に残ります。「会話をリセット」で新しく始められます。

### ブラウザ版でモデルを選ぶ

Chat を開くとモデルを選べます。URL に `?chat=1` を付けると Chat を開いた状態で起動します。会話履歴は接続先ごとに保存します。

- **OpenRouter** は OAuth で接続し、Auto または一覧からモデルを選びます。モデル名や ID で検索できます。アプリやタイルの操作にはツール呼び出しに対応するモデルを選びます。会話と操作に必要な窓名・配置・操作項目の情報は OpenRouter に送信されます。接続キーはページのメモリに保持します。
- **Chrome 内蔵 AI** は日本語対応の Prompt API が利用できる端末で動きます。初回のモデル取得は Chrome が行います。
- **LFM2.5 JP · ONNX** は WebGPU の `shader-f16` を使います。選択すると約744 MBのモデルを取得し、Worker で実行します。[モデルと利用条件](https://huggingface.co/LiquidAI/LFM2.5-1.2B-JP-202606-ONNX)

Chat は個人ワークスペースの窓と操作項目を読み取れます。「Todo に『紅茶を買う』を追加して」「Todo と Notes のタイルを入れ替えて」のように頼めます。アプリの操作や起動、タイルの移動・入れ替え・タブ化・均等化は、コントロールセンターの「アクティビティ」に提案として表示されます。そこで承認すると実行されます。操作項目の読み取りで入力欄の値や文書本文は渡しません。[接続とツール呼び出しの通し試験](e2e/chat-models.mjs)

Chat の本文はドラッグで範囲を選び、macOS では `⌘C`、Linux や Windows では `Ctrl+C` でコピーできます。

### ネイティブ版でモデルに接続する

ネイティブ版では OpenAI 互換の Chat Completions エンドポイントを使えます。保存ファイル `kv.json` と同じディレクトリ（既定は `~/.local/share/ai-native-desktop/`）に `chat.json` を作成し、Madobe を再起動します。下の例はローカルで動いている Ollama 用です。`model` はサーバーで使えるモデル名に置き換えます。[Ollama の互換 API](https://docs.ollama.com/api/openai-compatibility#v1-chat-completions)

```json
{
  "endpoint": "http://127.0.0.1:11434/v1/chat/completions",
  "model": "qwen2.5:0.5b"
}
```

別の設定ファイルは起動時に `--chat-config /path/to/chat.json` で選べます。Bearer 認証が必要なサーバーには、起動するシェルの環境変数 `MADOBE_CHAT_API_KEY` でキーを渡します。接続先には HTTPS またはループバックの HTTP URL を指定します。

Chat にモデル名とホストが表示されます。送信するたびに現在の会話履歴を設定先に渡すため、モデルを切り替えて別の会話を始める場合は先に「会話をリセット」します。設定ファイルのないネイティブ版ではローカルデモが動きます。

別のプロトコルは [`ChatProvider`](src/apps/chat-provider.ts) で実装できます。`stream({ messages, signal })` はロール付きの会話履歴を受け、テキストの差分を `AsyncIterable<string>` で返します。`signal` は下流のリクエストに渡します。[manifest 登録](src/apps/manifests.ts) の `buildBuiltinManifests(provider)` に実装を渡せます。

Odin・MoonBit・Rust で Madobe に入れられるアプリを作る例は [examples](examples/README.md) にあります。
| アプリどうしの依頼 | `src/platform/services.ts` (`intents`), `src/apps/calendar.ts` (`handles`) | 書き込みは依頼にする。受ける側が handles と説明を持ち、頼む側は `intent:<topic>` を宣言する。頼むたびに人がパネルで答える |
| タイル | `src/tiling.ts`, `src/anim.ts`, `src/shell.ts` | 分割ツリー。窓のタイトルバーを掴んで運ぶと分割・入れ替えができる (下記)。境界はドラッグで動かせる。最小幅を下回ると「はみ出し」を出す |

右のパネルでは、次のことができる。

- テーマを選ぶ (システムに従う / ライト / ダーク)
- アプリを開く / 窓を閉じる (Alt+L でランチャー。タイトルバーの × でも閉じる)
- ワークスペースを切り替える (人 / agent)。agent の持ち込みの要求に答える
- アプリの許可の要求に答える (クリップボードの読み取り・通知・アプリの起動・ホストのシェル)。通知を見る
- agent として提案する (ゴースト表示 → 承認 / 却下)
- template を貼って適用・pin・reject する (LLM の出力の代わり)
- agent から見える意味ツリーと監査ログを見る

ブラウザのコンソールからは `agent.getTree()` と `agent.propose(intent, steps)` が使える。どちらも MCP の tool にそのまま写せる形にしてある。

## レイアウトの操作

ブラウザ版とネイティブ版は、起動時に窓を自動配置する。窓は既定で固定され、タイトルバー左上の鍵を押すと、その窓をフローティングに切り替えられる。フローティング中はタイトルバーで移動し、四辺または四隅でリサイズできる。鍵をもう一度押すと現在の位置とサイズで固定する。窓を重ねるとクリックした窓が手前に出る。画面上端の中央付近で放すと最大化する。ペーンの中央か、画面上端に接したペーンの上辺中央で放すと、そのペーンの枠に収まる。ドラッグ中はドロップ先の枠が表示される。スナップした窓を引き離すと通常サイズに戻る。ドラッグ中の Escape は操作を取り消す。窓の配置と固定状態は起動し直しても復元する。

パネルの「自動整列」または Alt+E で、最大化と手動の位置・サイズを解除し、窓を分割ツリーに沿って並べ直す。

### タイルの組み替え

ブラウザ版は `?layout=tile`、ネイティブ版は `--layout tile` でタイルの組み替えを選べる。

![ドロップ先のプレビュー](docs/dnd-preview.png)

窓のタイトルバー (左の ⠿) かタブを掴んで運ぶ。VS Code・Windows のスナップ・タイル型 WM の操作を組み合わせた。

| 落とす場所 / 操作 | 結果 |
|---|---|
| 別のペーンの端 (各辺から 28% の帯) | そのペーンをその向きに 2 分割し、運んだ窓を入れる |
| 別のペーンの中央 | 2 つの窓を入れ替える |
| 別のペーンのタイトルバー | タブにまとめる。タブを押すと切り替わり、タブを掴むとその窓だけを運べる (端へ運べばグループから出る) |
| ペーンの境界 (中心線から 12px) | 間に差し込む。両側が 2/3 に縮み、差し込んだ窓が 1/3 を取る |
| ワークスペースの外周 (28px の帯) | 全体をその向きに 2 分割し、端に置く |
| ドラッグ中に下に現れる受け口 | 最小化してドックに入れる。ドックの札を押すと、札の位置から一番大きいペーンを分けて戻る |
| タイトルバーのダブルクリック / Alt+Enter | ズーム (全体に広げる)。もう一度、または Esc で戻る |
| 境界のダブルクリック / Alt+E | 均等にする |
| Alt+方向キー | 向きの隣の窓と入れ替える (AeroSpace の move) |
| Alt+M | 最小化 |
| Escape | ドラッグを取り消す |
| ホイール | 窓の中身をスクロールする (Tab で移動すると、フォーカスした要素を見える位置まで送る) |

- **プレビュー**: ドロップ先は、青い半透明の矩形と「右に分割」などのラベルで示す。
  - プレビューは、ポインタの位置から広がって現れる。候補が変わると、少し弾むばねで次の候補へ滑る
  - パネルの「ライブプレビュー」をオンにすると、離す前からほかの窓が実際に場所を空けて動く。境界への差し込みは、常にこの表示になる
- **アニメーション**
  - 離すと、運んだ窓はプレビューの位置から、ほかの窓は元の位置から、臨界減衰のばねで新しい位置へ動く。中身は各フレームでその時点の幅に合わせて配置し直す
  - 最小化した窓は、ドックの札へ縮みながら消える
- **安全性**: 操作した結果、どれかの窓が自分の最小幅を下回る場合は、プレビューが赤くなる。理由が出て、離しても何も変わらない。最小幅は veriss で証明している下限と同じ値 ([VERISS.md](../VERISS.md))。最後の 1 枚は最小化できない
- **agent**: agent は人のドラッグを真似ない。`{kind: 'layout', op: {type: 'move' | 'zoom' | 'minimize' | 'restore' | 'equalize', ...}}` を提案する。
  - 提案すると、実行後の配置が破線で示される。承認すると、人の操作と同じアニメーションで動く
  - 最小幅を下回る提案は、提案の時点で拒否する。レイアウトの操作も監査ログに残る
  - パネルの「例: レイアウト」で試せる
- アニメーションは時刻を外から渡して進めるので、単体テストで決定的に確かめられる (`test/tiling.test.ts`、`test/layout-patterns.test.ts`)

## 動かし方

```sh
pnpm install
pnpm dev          # http://127.0.0.1:8123
pnpm test         # 単体テスト (node --test、型ストリップで .ts をそのまま実行)
pnpm typecheck
pnpm build && pnpm e2e   # Chromium で通し確認。--shots で screenshots/ に保存
pnpm build && pnpm e2e:a11y  # スクリーンリーダー向けのミラー DOM (アクセシビリティツリー、操作、読み上げ、axe-core)
pnpm build && pnpm e2e:dnd   # レイアウトの操作 14 項目。--video で screenshots/dnd.webm と dnd.gif を保存
pnpm build && pnpm veriss-diff   # veriss・Chromium・layout.ts の 3 者照合 (../VERISS.md)
pnpm veriss-repro        # veriss に報告した Unknown の最小再現
pnpm sway-bridge         # LayoutOp を実際の sway に写して比べる (下記)
pnpm font-diff           # 実際のフォント (IPAex ゴシック) で、veriss の計測・Chromium・layout.ts の幅を比べる
pnpm fonts && pnpm build && node e2e/font-shell.cjs   # ?font= で shell の計測を mizchi/font にしたアプリで、証明と描画の計測が一致するか
pnpm perf                # shell の 1 フレームと veriss の検証時間
pnpm build && pnpm e2e:mcp   # MCP サーバの通し確認 (MCP クライアント → サーバ → ブラウザの shell)
pnpm build:odin          # Odin の描画 backend を wasm にする (odin を PATH に置く)。?backend=odin&font=fonts/ipaexg.ttf で使う
pnpm fonts && pnpm build:odin && pnpm build && node e2e/odin.cjs   # Odin backend の確認 (Canvas 版との画素の差、文字幅、操作、描画時間)
pnpm build:odin-gpu      # Odin + wgpu の描画 backend を wasm にする。?backend=odin-gpu&font=fonts/ipaexg.ttf で使う (WebGPU が要る)
pnpm fonts && pnpm build:odin-gpu && pnpm build && node e2e/odin-gpu.cjs   # Odin + wgpu の確認 (GPU から読み戻した画素の比較など)
pnpm build:component     # Rust の Todo を WIT のコンポーネントにする (wasm32-wasip2 のターゲットが必要。component/todo.wasm はコミット済み)
pnpm atspi-bridge        # 既存の GTK アプリを AT-SPI で取り込む (sway / at-spi2-core / python3-pyatspi / gtk-3-examples が必要)
pnpm build && node e2e/perf-browser.cjs   # Chromium での 1 フレーム
pnpm build && pnpm e2e:terminal   # Terminal (libghostty-vt) の通し確認。ランチャー、キーボードと IME、色、許可、agent の提案、セッションの復元、ホストの bash
pnpm build && pnpm e2e:calendar   # Calendar の通し確認 (列の揃い、予定の追加、再読み込み、表のミラー)
pnpm build && pnpm e2e:theme      # テーマの切り替え (OS の設定、明示、保存、Canvas の画素)
pnpm build && pnpm e2e:packages   # パッケージ (WIT のコンポーネント) をパネルから入れ、開き、保存する
pnpm build && pnpm e2e:workspace  # agent のワークスペースで編集し、人がパネルで持ち込みを承認する
pnpm build && pnpm e2e:notices    # 通知が Canvas の上に出て、押すと窓へ移り、6 秒で消える
pnpm pty                 # ホストの擬似端末の橋。表示された URL を ?pty= に渡すと、Terminal の「ホストのシェルにつなぐ」が使える
```

### ネイティブのホスト (ブラウザを使わない)

描画プロセス (`native/renderer`) のビルドには、Odin、wgpu-native (v29.0.1.1。Odin の `vendor/wgpu/lib/wgpu-<os>-<arch>-release/lib/` に置く)、SDL3、Odin の stb (`vendor/stb/src` でビルド) が要る。

```sh
pnpm fonts                                      # Linux。mac は ipaexg.ttf を www/fonts/ に置く (または --font)
SDL3_LIB=/path/to/sdl3/lib pnpm build:native   # native/bin/renderer (ODIN= で odin の場所を変える)
pnpm native                                    # 窓を開く。-- --pty でホストの bash、-- --mcp ws://127.0.0.1:8130 で AI とつなぐ
                                               # -- --package www/packages/todo-rs/app.json でパッケージ、-- --a11y で AT-SPI
pnpm native -- --headless 1280x800 --control   # 窓なし。標準入力の JSON Lines で操作し、{"t":"capture","path":"x.png"} で書き出す
pnpm e2e:native          # 窓なしの通し確認 (Vulkan が要る。この環境は lavapipe)
pnpm e2e:native-window   # Xvfb の X11 の窓で、xdotool のマウス・キーボードを入れる
dbus-run-session -- bash e2e/wayland-session.sh --xwayland pnpm e2e:native --xwayland-window
pnpm e2e:native-a11y     # AT-SPI (Linux のスクリーンリーダーの口) に意味ツリーを出し、pyatspi から読んで操作する
```

XWayland の試験は一時的な Sway セッションで窓の描画と入力を確認する。CI では Mac と Linux の配布物を別の場所に展開して起動し、Linux では Wayland と XWayland の両方を確認する。

右のパネルには、agent が人のワークスペースに持ち込みたい変更がキーごとに並ぶ。「変更前」「変更後」で保存値を確認し、「人のワークスペースに書く」か「却下」を選ぶ。長い値はホイール、または F6 でパネルに移って Page Up / Page Down で読める。Tab でボタンを選び、Enter で確定する。

#### ネイティブの日本語入力

`--ime system`（既定）は SDL3 経由で OS の入力メソッドを使う。`--ime azookey` は Madobe の入力欄でローマ字をかなにし、azooKey の同梱辞書でかな漢字変換する。初回ビルドで依存と辞書を取得し、入力時の変換はローカルで完結する。追加ビルドには Swift 6.2.3 を使う。macOS 15 の CI では、配布版の SDL3 / Metal の窓へ Quartz からキーを送り、標準の日本語入力とアプリ内 azooKey の両方で「日本語」の確定を検証する。[Mac のキー入力試験](https://github.com/mizchi/madobe/actions/runs/46741084532)

```sh
# proto-canvas/ で、上記のネイティブ描画プロセスをビルドしてから実行する
pnpm build:ime
pnpm native --ime azookey
pnpm native --ime system
```

Linux では起動ログに SDL が選んだ表示方式と GPU が出る。Wayland 環境で明示的に試すには `SDL_VIDEO_DRIVER=wayland pnpm native --ime azookey` を実行する。システム入力を選ぶ場合はデスクトップで日本語 IME を有効にする。Sway の Fcitx 5 / Mozc と X11 の IBus / Mozc で Notes への確定を検証した。[Fcitx の Wayland 設定](https://fcitx-im.org/wiki/Using_Fcitx_5_on_Wayland)

Notes の入力欄に `nihongo` と打つと「にほんご」が未確定で表示される。Space で変換し、Space / ↓ で次の候補、Shift+Space / ↑ で前の候補に移る。Enter は表示中の候補または読みを確定し、数字 1〜9 または候補のクリックで、その候補を確定する。候補は 9 件ずつ表示され、Page Down / Page Up でページを移れる。数字は表示中のページに対応する。Esc は候補から読みへ戻り、もう一度押すと入力を取り消す。Alt+`Backquote` または JIS キーボードの「かな」「英数」で入力モードを切り替えられる。

入力欄やキャレットを移すと、その場所で編集中だった読みを取り消す。入力先を変えた後で OS の IME が前の変換の確定を通知しても、移動先の本文に混ざらない。

起動中に azooKey の変換プロセスが終了すると、未確定の読みを取り消し、パネルに「OS の IME（azooKey が終了）」と表示する。そのまま次の文字から OS の入力を使える。

読みを入力中は ← / →、Home / End で未確定文字の中を移動し、入力、Backspace、Delete で読みを直せる。Space と Enter は、どの位置からも読み全体を変換・確定する。

JIS キーボードでは「変換」でかな入力に入り、読みの入力後にもう一度押すと辞書の候補が出る。候補表示中に「変換」を押すと次の候補に移る。「無変換」は読みをそのまま確定して英数入力に戻る。

Shift+← / Shift+→ で変換する文節を 1 文字ずつ縮めたり伸ばしたりできる。確定すると後続の読みが残る。未確定中に F6 / F7 / F8 を押すと、ひらがな・全角カタカナ・半角カタカナで確定する。F9 / F10 は打鍵したローマ字を全角・半角で確定する。未確定文字がないときは F6 でホストのパネルへ移動する。

`--ime azookey --a11y` で起動した Linux 版では、スクリーンリーダーから入力欄のあるウィンドウの「変換候補」リストを開ける。表示中の候補、選択状態、全件中の位置を確認し、項目の click アクションでその候補を確定できる。

変換には macOS 版 azooKey と同じ Swift ライブラリを使い、Madobe 側が候補の表示、キー操作、フォーカスを担当する。候補を選んでいるあいだの文字はアプリに保存されない。[azooKey for macOS](https://github.com/azooKey/azooKey-Desktop) · [変換エンジン](https://github.com/azooKey/AzooKeyKanaKanjiConverter/tree/v0.11.2)

`pnpm test:ime` は実辞書で変換・確定・取消を確認する。長文で先頭の文節だけを確定すると、残りの読みを続けて変換できる。`pnpm e2e:native-window --azookey` は Linux の X11 上で実際のキー入力と Notes の保存値を照合する。

`pnpm e2e:native-window --mozc` は専用の X11・D-Bus セッションで、OS 入力の未確定表示、「日本語」への変換・確定、Esc の取消を確認する。Ubuntu 24.04 の IBus 1.5.29-rc2 では同期モードが未確定文字を消す通知を落とすため、この試験の IBus は非同期モードで起動する。[IBus の修正記録](https://github.com/ibus/ibus/issues/2596)

`pnpm -s bench:ime` は、新しい変換プロセスを 20 回起動し、最初の未確定文字が返るまでと、最初・次の Space から候補が返るまでを個別に測る。試行数は `RUNS` で変更できる。WSL2 / Ryzen 7 7700 での中央値はそれぞれ 15.1 ms、41.7 ms、4.9 ms だった。配布物の `madobe-ime` を引数に渡すと、そのバイナリと同梱辞書を計測できる。Native desktop CI は Mac と Linux の各配布物でこの試験を行い、`ime-timings-*` 成果物に全試行・中央値・p95 を保存する。時間は変換プロセスが応答するまで。[測定値と環境](./native/ime/benchmarks/2026-12-02-linux.json)

配布物を展開した CI でも各 20 回測った。表は中央値。Mac と Linux は異なるマシンでの測定値になる。[全試行・p95・バイナリの SHA-256](./native/ime/benchmarks/2026-12-02-distributions.json)

| 配布物と実行環境 | プロセス起動 → 最初の未確定文字 | 初回変換 | 次の変換 |
|---|---:|---:|---:|
| macOS arm64、仮想 Apple M1 | 14.3 ms | 88.4 ms | 6.8 ms |
| Linux x86_64、Intel Xeon 6975P-C | 7.0 ms | 31.7 ms | 3.7 ms |

テキスト欄をクリックすると、その位置にキャレットが移る。← / → は 1 書記素ずつ、Home / End は行頭と行末へ移動する。Shift を押して移動するか、ポインタをドラッグすると範囲を選択できる。Ctrl+A または Command+A は全選択。選択中に変換を始めると、その場に候補が表示され、確定時にその範囲だけを置き換える。

### AI (MCP クライアント) からつなぐ

```sh
pnpm dev    # http://127.0.0.1:8123/?mcp=ws://127.0.0.1:8130 を開く
```

MCP クライアントには、`node mcp/server.ts` を stdio のサーバとして登録する。窓の状態は `list_apps` / `list_installed` / `get_tree` / `get_layout` で読み、操作は `propose` / `wait_proposal` で人に提案する。agent のワークスペースには `workspace_get_tree` / `workspace_launch` / `workspace_act` / `propose_merge` / `wait_merge` を使う。

`list_notifications` は通知センターの未消去の通知を読み取る。応答の `total` は件数、`groups` は送信元アプリ別の束で、束も各通知も新着順。個別の通知には ID、送信元アプリ、ウィンドウ ID、タイトル、本文、受信時刻（Unix 時刻のミリ秒）が含まれる。ブラウザでは `agent.getNotifications()` からも同じ形式で取得できる。バナーが消えた後も、稼働中のセッションの通知センターから読める。

### sway への写像を試す

```sh
apt-get install -y --no-install-recommends sway foot fonts-dejavu-core
mkdir -p /tmp/sway/run && chmod 700 /tmp/sway/run
printf 'output HEADLESS-1 resolution 1400x800\ndefault_border none\ngaps inner 0\n' > /tmp/sway/config
XDG_RUNTIME_DIR=/tmp/sway/run WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1 WLR_RENDERER=pixman sway -c /tmp/sway/config &
export XDG_RUNTIME_DIR=/tmp/sway/run WAYLAND_DISPLAY=wayland-1 SWAYSOCK=$(ls /tmp/sway/run/sway-ipc.*.sock)
for a in todo settings notes; do foot --app-id=$a sh -c 'sleep 100000' & done
pnpm sway-bridge
```

結果は [VALIDATION.md](../VALIDATION.md) の 5a。

E2E は Playwright と Chromium を使う。この環境には入っているので package.json には入れていない (別の版を入れると、入っている Chromium を見つけられない)。無い環境では `pnpm add -D playwright && pnpm exec playwright install chromium` で入れる。

Node 24 以上が必要 (`.node-version`)。veriss がそれを要求する。この環境では `/opt/node24/bin` を PATH の先頭に置いて実行した。

## 結果

- 単体テスト 153 件 (うち veriss の検証 12 件、sway への写像 4 件)、E2E 12 件、レイアウト操作の E2E 14 件、Terminal の E2E 15 件、Calendar の E2E 6 件、テーマの E2E 6 件、パッケージの E2E 9 件、ワークスペースの E2E 4 件、通知の E2E 5 件、ネイティブのホストの E2E 14 件 (窓なし)、8 件 (X11 の窓)、6 件 (AT-SPI) が通る (Node 24、Playwright の Chromium)
- E2E の IME は、CDP の `Input.imeSetComposition` で実際の composition イベントを起こして確かめた。preedit は木に入らず、確定した `卵` だけが値になる
- LLM の template の代わりに「カード」template を適用すると、件数が変わっても (3 件 → 5 件) 同じキャッシュに当たる。pin すると再読み込み後も残る
- 操作を落とす template は、既定レンダラに戻り、理由がパネルに出る
- agent の直接操作 (承認なし) は拒否される。sensitive な提案は自動承認されない。Settings アプリは、承認済みでも agent からの全削除を自分で拒否する

## 簡略化していること

- 文字はすべて 1 行で、折り返さない。幅は Canvas の `measureText` で測る (veriss と統合するときは、shell 側の font metrics に移す。[VERISS.md](../VERISS.md))
- 空の list は、件数のある list と別のシグネチャになる
- LLM はまだ繋いでいない。template はパネルに貼る
