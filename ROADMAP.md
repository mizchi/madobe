# Madobe の開発ロードマップ

2026-12-02 の作業は日本時間 09:00 まで。先に配信経路を完成させ、以降の変更は同じ公開デモとテストで確認する。

| 項目 | 今できること | 次に確認すること |
|---|---|---|
| 配信とリリース | main から Pages を配信。CI でブラウザ版、Linux x86_64、Mac arm64 の配布物を作り、展開後に起動する。 | 最初のバージョンタグで 3 種の配布物と SHA256SUMS を公開する。 |
| ネイティブ IME | OS の入力とアプリ内 azooKey をフラグで選択。Linux の X11 / Wayland と macOS の配布版でかな漢字変換を検証済み。 | 実機で Mac の候補ウィンドウとキャレットの位置を確認する。 |
| 長文レビューと承認 | 長い Notes を最後まで読み、承認・却下・競合の結果を画面と Linux の AT-SPI で確認できる。競合時は人の変更が残る。 | 物理端末で人が長文をレビューし、読み上げとスクロールの使い勝手を確かめる。 |
| 文中の編集 | ブラウザと SDL3 の窓で選択範囲を置換し、日本語の確定時に本文を更新する。 | Retina の表示倍率、物理 JIS キーボード、VoiceOver / Orca の操作感を確かめる。 |
| ブラウザ内 Linux | Pages で実際の Wayland 端末を開き、初回起動、最初のコマンド、2,000 行の描画までを測定。 | 同じページで繰り返し起動したときのメモリと配信量を測る。Wayland 端末で Dvorak 配列を選べるようにし、文字入力とショートカットを実機で検証する。 |
| unkernel の置き換え | Odin のホスト、ゲストの起動サービス、ext4・9P・ネットワーク・画面・音声が動く。実行中の VM を上流ホストと往復できる。 | 独立 AArch64 CPU の命令互換性を広げ、端末の入力応答と描画を同じ条件で比較する。 |

配布版の起動方法と実機での確認手順はそれぞれの文書にまとめた。[実装状況](./README.md#7-実装状況とロードマップ) · [実機確認](./human_checks.md)

## unkernel の UI との比較

上流デモのランチャー、ウィンドウ、Control Center、Settings、System の操作を基準に、madobe の対応と次の受け入れ試験を整理した。[上流のデスクトップ](https://unkernel.dev/) · [Control Center](https://github.com/pithings/unkernel/blob/eb6f2a24958bc4687a019971764d1b869dd562ba/web/src/components/ControlCenter.tsx) · [Settings](https://github.com/pithings/unkernel/blob/eb6f2a24958bc4687a019971764d1b869dd562ba/web/src/components/Settings.tsx) · [System](https://github.com/pithings/unkernel/blob/eb6f2a24958bc4687a019971764d1b869dd562ba/web/src/components/Overview.tsx)

| 操作 | madobe でできること | 次に実装・検証すること |
|---|---|---|
| アプリと窓 | 検索起動、ワークスペース切替、窓一覧、タイトルバーの最小化・最大化・終了、自由移動、四辺・四隅リサイズ、配置の保存と自動整列、タブ・分割、全画面表示（ブラウザ）。窓一覧はネイティブのキーボードと AT-SPI にも公開。 | **優先 1**　同じ VM の複数の Wayland アプリを別々の窓として扱う。一方を閉じても他方の端末が入力を受け、プロセスが生きていることを試験する。 |
| 電源とセッション | 起動・シャットダウン・設定を適用する再起動。Wayland の session モードは VM のメモリをタブ内に退避し、Worker を作り直して同じシェルを再開。 | **優先 2**　ブラウザを閉じた後の休止復帰。容量不足やディスク世代の不一致を表示し、失敗時も保存済みの状態を保持する。 |
| システムモニター | 表示時と更新ボタンで実際の Linux の uptime、メモリ、PID・コマンド、マウント使用量、NIC カウンターを読む。 | **優先 3**　プロセス単位の CPU 推移、プロセス終了、ポートと転送の一覧。停止した PID の再利用も検証する。 |
| ストレージと設定 | URL で再現できる CPU・メモリ・画面・通信・音声・共有設定。名前付き ext4 のバックアップ、復元、初期化。稼働中のディスクは別タブからも変更を拒む。ファイル一覧から UTF-8 文書を作成・編集し、同じゲストの端末と並べられる。保存した文書と下書きは再読み込みで復元。 | ファイルの移動・ゴミ箱、共通の開く／保存ダイアログ、ホストとゲスト間のドラッグを扱う。 |
| デバイス | Wayland / framebuffer、音声出力、Fetch / Wisp 中継を選べる。 | ゲスト側の対応と合わせて GPU、マイク、カメラ、Serial、USB、Bluetooth の許可・接続・切断を表示する。 |

公開版の操作手順と、停止・復元を両ホストで確かめるテストを用意した。[操作手順](./README.md#デスクトップと-linux-を画面から操作する) · [E2E](./browser-wayland/controls-smoke.mjs)

## unkernel を置き換える順序

1. **実装済み**　起動引数と initramfs に必要な WASI、VSOCK とフロー制御を Odin に実装した。ブラウザ API と JSPI は薄い JavaScript 層から使う。両ホストで実際の `uname`、PTY・パイプ、コンテナの分離、Wayland の入力と描画を照合する。[構成と試し方](./browser-wayland/README.md#linux-の実行ホストを切り替える)
2. **ホスト JIT を実装済み**　kwemu が生成する Wasm ブロックを独自ホストでコンパイル・破棄する。2 MiB のダイジェストと、JIT を切り替えた端末の起動・入力・描画 8 組を測定した。次は Worker の待ち時間と長時間稼働時のメモリを追う。
3. **ゲスト内の起動サービスを実装済み**　AArch64 の Odin バイナリがプロセス起動、パイプ、PTY、シグナルと終了通知を扱う。ホスト 2 種 × ゲスト 2 種の全組合せで実際の Linux のプロセスと入出力を照合する。
4. **用途別デバイス**　名前付き ext4 ボリュームの書き込み・停止・別ホストでの再起動を実装・検証した。ループバック TCP の接続・半閉じ・切断も 4 組で照合した。共有メモリ kwshm で Wayland の変更領域を取得し、実行中の Linux の共有ファイルも両ホスト間で相互復元した。Linux の /dev/fb0 と evdev のキーボード・マウス・タブレットも Odin で扱い、画面を開いたままホスト間を移行できる。ALSA / OSS の再生・録音も実装し、同じプロセスがサウンドカードを開いた状態で両ホストを往復する。[音声のデモと試験](./browser-wayland/README.md#linux-のサウンドカードを-odin-で動かす)　Ethernet・DHCP・DNS・TCP を Odin に移し、実 Linux の wget でブラウザの登録済み HTTP 宛先を読める。指定した Wisp v1 リレーで Linux の HTTPS、TCP・UDP の往復とフラグメント再構成も使える。[ネットワークの境界](./browser-wayland/README.md#wisp-経由で-linux-の-tcp-と-udp-を使う)　2 台の VM の仮想 LAN と、NIC を含むスナップショットも両方向に照合した。9P2000.L を実装し、ブラウザで選んだファイルを実端末で編集・保存できる。[相互運用テスト](./browser-wayland/disk-smoke.mjs)
5. **スナップショットを実装済み**　Odin → 上流 → Odin と Worker を作り直しても同じ Linux プロセスが応答した。復元時にカーネル、デバイスとディスクの書き込み世代を確認する。公開デモは `handoff=1` で稼働中の Wayland ウィンドウをホスト間で往復できる。シェルの PID、作業ディレクトリ、環境変数と画面を引き継ぐ。マウント済みブラウザファイルの読み取り位置と追記先も両ホスト間で維持する。初回の状態をタブ内に保持すると、8 組で開き直しの中央値が 1,086 → 892 ms になった。[試験条件](./browser-wayland/README.md#稼働中の-vm-を別のホストで再開する)
6. **カーネルと CPU**　Linux のユーザーモード AArch64 命令の一部を Odin で実行する `cpu=hybrid` を実装した。専用 ELF の 60,037 命令を引き継ぎなしで実行し、上流と標準出力・終了コードを照合した。同じ経路で Wayland 端末も起動する。ページをまたぐロード・ストアと物理ページの別名による命令書き換えも照合済み。整数の拡張、SIMD のメモリ転送・レーン演算、正規数の浮動小数点演算を追加。初回描画の命令割合は約 26% → 93%、シェルまでの中央値は 1.39 → 2.36 秒。Odin 製のループ JIT は 200 万回の整数ループを 123.0 → 34.5 ms に短縮した。Wayland の起動は改善しておらず、次はコンパイル対象の選別と端末のホットループ、例外的な FP 入力に取り組む。Linux カーネル本体は引き続き上流。[デモと CPU の境界](./browser-wayland/README.md#aarch64-命令を-odin-で実行する)

7. **独立 CPU で Wayland が起動**　`cpu=odin` は kwemu の実行関数を除いた専用カーネルを使う。実 Linux の BusyBox と Wayland 端末が起動し、初回描画の一例では約 1 億 7,800 万命令を Odin が実行した。同じ CPU でスナップショットから PID と PTY を復元できる。次は対応外の SIMD、浮動小数点の端値、デコードとメモリアクセスの時間を実アプリ別に追う。SMP、カメラ、USB、Bluetooth、Linux カーネル本体は未移植。[独立 CPU の対応範囲](./browser-wayland/README.md#kwemu-を外して-wayland-を動かす)

### 次に置き換える範囲

| 優先順 | 上流との対応 | 完了を判断する試験 |
|---|---|---|
| 1. CPU の互換性と速度 | 独立 CPU は Wayland と SQLite が動く。スタンドアロンの初回起動は 7 組の中央値で 3.38 秒、同じ Odin ホストの kwemu は 1.51 秒。 | 実アプリを追加し、命令・例外を上流と照合する。変更ごとに実端末の起動、入力応答、2,000 行の描画を再測定する。 |
| 2. Linux ゲストの GPU | framebuffer / evdev と Wayland の共有バッファは実装済み。ゲストの virtio-gpu KMS、virgl 3D、VA は未移植。 | まず実 Linux の DRM/KMS クライアントで modeset、バッファ交換、リサイズを確認する。 |
| 3. 外部デバイス | ALSA / OSS と Wisp の TCP・UDP は実装済み。カメラ、Web Serial、USB、Bluetooth は未移植。 | シリアルは Linux の ttyACM とホストの双方向転送・切断、カメラは V4L2 の交渉とフレーム内容を確認する。 |
| 4. VM の構成 | wasm32・1 CPU・単一の ext4 データディスクに対応。Linux 本体は上流ビルドを使う。 | SMP / memory64 と複数ディスクの ABI、割り込み、排他・復元を独立して検証する。 |

[上流のデバイス構成](https://github.com/pithings/unkernel/blob/3ef745b6d1bbe3c0af1f96cb0ed5591bf7ea2d56/js/core/kernel.ts) · [CPU と SQLite の測定結果](./browser-wayland/README.md#kwemu-を外して-wayland-を動かす)

## 長時間動作の結果

- **ブラウザの開き直し**　04:11〜08:50 の同一 Chromium タブで Linux タイルを 42 回起動した。全回で前回のゲストファイルが消え、閉じた後の Worker は 0、親以外のフレームは 0。カーネル取得は合計 1 回だった。GC 後のドキュメント数は 2 で一定だった一方、最初と最後の観測で DOM ノードは 712 → 907、イベントリスナーは 62 → 101。この長時間試験は通常の上流 CPU、Chromium 153、Odin/WebGPU を使った。追加で独立 CPU の端末を各 10 回開き直し、ゲストへのクリック方法だけを変更した。Playwright の要素指定では iframe 要素の弱参照が 10 件残り、同じ位置へマウス座標で入力すると 0 件で、ノード 601・リスナー 59 のままだった。両方式ともゲストの document・window と Worker は毎回解放された。[計測ごとの値](./browser-wayland/benchmarks/2026-12-02-long-run.json)
- **ネイティブ IME**　Linux 上でビルドの異なる azooKey 変換プロセスを約 5 時間半と約 5 時間動かし、それぞれ 2,160 / 2,000 セッションで「東京」と「日本語」の確定、およびフォーカスを移した後の状態を確認した。08:50 の最後の各 160 回で Space から候補までの中央値は 4.41 / 4.26 ms、95 パーセンタイルは 6.23 / 6.70 ms。メモリの観測範囲は両ビルドとも約 33〜34 MiB RSS。Mac の実機での JIS 入力と読み上げは別の確認項目。[ビルドごとの生データ](./browser-wayland/benchmarks/2026-12-02-long-run.json)

## 検証の記録

- **ネイティブ IME**　Linux の SDL3 / X11 の窓で OS 入力と `--ime azookey` の両方が通った。後者では `nihongo` の読みを表示し、「日本語」の候補選択・確定、取消、フォーカス移動、英数への切替を実際のキー入力で確認した。実辞書を使う単独試験は入力した「とうきょう」から「東京」を返すことも確かめる。[起動と操作方法](./proto-canvas/README.md#ネイティブの日本語入力)
- **公開デモ**　GitHub Pages に配信した Odin/WebGPU 版で実際の描画と共有メモリの有効化を確認した。初回起動からシェルまで手元の Chromium で 2.93 秒、ゲストの HTTP 本文は約 8.60 MB だった（各 1 回）。オフライン入力・リサイズ・終了・再起動も通った。[公開デモ](https://mizchi.github.io/madobe/?backend=odin-gpu&font=fonts/ipaexg.ttf) · [初回の配信](https://github.com/mizchi/madobe/actions/runs/46704744823)
- **長い変更のレビュー**　ソフトウェア GPU のネイティブ E2E で再現したタイムアウトを解消した。「作業記録。」を 300 回繰り返した本文の折り返しは、同じ 69 行・同じ先頭行の幅で、手元の単回計測で 17.91 秒から 0.97 秒になった。文字幅を計るときの言語を描画と揃え、検証用の多言語の上限計算を省いた。ヘッドレス E2E 全 14 項目と X11 の Page Down / Page Up が通った。
- **承認・却下・競合**　Notes への持ち込みの結果がパネルに残り、Linux の AT-SPI では決定を読み上げた後も状態を読み直せる。3 通りとも MCP の応答・表示・AT-SPI・人の Notes を照合した。競合時は人の追記が残った。[実機インターフェースのテスト](./proto-canvas/e2e/native-a11y.ts)
- **文中の日本語編集**　Chromium で「昨日は雨です」の「雨」に IME 入力を重ね、「晴れ」に確定して前後の文が残ることを確認した。逆方向のドラッグ、全選択・削除、Linux の AT-SPI からの範囲指定も通った。SDL3 の窓では「日本語かな」の先頭を azooKey の「東京」に変換し「東京かな」が残った。[ブラウザ E2E](./proto-canvas/e2e/smoke.cjs) · [X11 E2E](./proto-canvas/e2e/native-window.ts)
- **起動後の応答と描画**　公開ページの新規 Chromium 5 回で、最初のコマンドは Enter から応答まで中央値 70 ms。2,000 行を流して最後の行が Wayland の画面に描かれるまで中央値 620 ms（449〜1,122 ms）だった。同じ計測でクリックからシェル準備までの中央値は 4.99 秒。[条件と測定値](./browser-wayland/README.md#公開ページでの起動入力長い出力)
- **macOS のネイティブ窓**　GitHub Actions の macOS 15 arm64 で通常の SDL3 窓（1024 × 653、1x）を開き、Apple の仮想 Metal デバイスで候補を描画し PNG に読み戻した。ホスト入力から「日本語」の確定と Notes の値を照合した。Linux の X11 では候補のマウス選択と F6 / F7 による文字種の確定も確認した。[macOS の実行結果](https://github.com/mizchi/madobe/actions/runs/46712463435/job/142875397792)
- **Mac の日本語入力**　macOS 15 arm64 のテスト機 2 台で日本語入力ソースを選び、配布版の SDL3 窓に Quartz からキーを送った。標準入力とアプリ内 azooKey のどちらでも、未確定の間は Notes が空のまま、Return 後に「日本語」が入った。[両方の入力経路の試験](https://github.com/mizchi/madobe/actions/runs/46741084532)
- **Mac の配布物**　macOS 15 arm64 の CI で同梱した Node、SDL3、変換辞書を使って起動した。ビルド元の SDL3 と Swift の辞書を移動してから、日本語を含むパスに ZIP を展開し、ヘッドレス 14 項目と Metal の通常の窓で「日本語」の確定を確認した。[起動方法](./README.md#mac-で日本語入力を試す) · [検証した成果物](https://github.com/mizchi/madobe/actions/runs/46714656921)
- **Linux のシステム IME**　IBus / Mozc を使い、X11 のキー入力から「にほんご」の未確定表示、「日本語」の候補・確定、次の「かな」の取消まで 5 回続けて通った。Ubuntu 24.04 のテストは専用の D-Bus セッションで IBus の非同期モードを使用する。アプリ内入力では変換前の読みを ← / →、Home / End、Backspace、Delete で編集できる。[テストと操作方法](./proto-canvas/README.md#ネイティブの日本語入力)
- **Linux の配布物**　Ubuntu 24.04 x86_64 用アーカイブを日本語を含むパスに展開し、ビルド時の SDL3・SwiftPM の辞書を隠して検証した。ヘッドレス 14 項目、AT-SPI 7 項目、X11 のシステム入力・azooKey・Mozc の各 8 項目が通った。[起動方法](./README.md#linux-で日本語入力を試す)
- **Wayland の日本語入力**　Xwayland を無効にした Sway とソフトウェア Vulkan で Linux 配布版を起動した。アプリ内 azooKey とシステムの Fcitx 5 / Mozc の両方で、Wayland のキー入力から「にほんご」を「日本語」に変換し、Enter を押した時点で Notes が更新されることを確認した。SDL 3.4.22 で Sway を 18 回作り直して両方式が毎回通り、配布用アーカイブの展開後にも再確認した。[Wayland の検証環境](./proto-canvas/e2e/wayland-session.sh)
- **JIS キーと端末での確定**　Linux / X11 で「変換」から辞書候補を開き、「無変換」で読みを確定して英数に戻れる。端末の入力欄ではアプリ内 azooKey と IBus / Mozc の両方で「学校」「です」を順に確定し、次の Enter で初めて「学校です」が模擬シェルに送られた。[ネイティブ入力の検証](./proto-canvas/e2e/native-window.ts)
- **スクリーンリーダーの変換候補**　Linux の AT-SPI に現在のページをリストとして公開した。入力欄のフォーカスを保ったまま選択変更を通知し、表示位置からの候補の検索、2 ページ目の選択・確定、ページを移る前の項目への操作が無効になることを AT-SPI クライアントで検証した。[候補リストの通し試験](./proto-canvas/e2e/native-a11y.ts)

- **入力欄をまたぐ未確定の読み**　Notes で「たび」と入力中に Todo へ移り、「そら」だけを確定する操作を追加した。Linux の X11 と Wayland で、前の欄から遅れて届く確定が新しい欄に入らないことを確認した。[X11 のテスト](./proto-canvas/e2e/native-window.ts) · [Wayland のテスト](./proto-canvas/e2e/native.ts)

- **Linux タイルの再起動**　閉じた Worker を終了し、次の VM へコンパイル済みカーネルを渡す。ローカルの 30 組で、開き直しからシェルまでの中央値は 999.5 → 948 ms。新規ブラウザでの初回は 1,300.5 → 1,375.5 ms だった。[測定方法と全測定値](./browser-wayland/README.md#タイルを閉じてからの再起動)

- **再起動の公開試験**　Pages でカーネルの追加 HTTP リクエストがなく、以前のゲストの Worker とファイルが残らないことを確認した。新規ブラウザ 5 回では初回起動が中央値 2.41 秒、開き直しが 1.83 秒だった。[公開環境の全試行](./browser-wayland/benchmarks/2026-12-02-pages-reopen.json)
