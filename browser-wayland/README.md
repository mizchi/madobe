# ブラウザ内の Linux コンテナで Wayland を動かす

ブラウザ版デスクトップの「Linux ターミナル」から、ゲストの BusyBox 対話シェルを開ける。端末は独立したタイルで、Notes と並べて使える。タイルの「起動時間」に、起動イメージの受信から初回描画とシェル初期化までの実測が出る。[デスクトップ](http://127.0.0.1:4173/desktop/) · [Wayland 端末単体](http://127.0.0.1:4173/?app=foot) · [Wayland 入力デモ](http://127.0.0.1:4173/)

## 試し方

Linux の x86_64 環境で、Node.js 24 以降、npm、pnpm、Python 3、Zig 0.16、LLVM 22 を使う。unkernel のビルドには CMake、Ninja、flex、bison、bc、m4、e2fsprogs、Meson、pkg-config、Python の PyYAML も必要。初回は Linux と LLVM のソースを取得し、Wasm リンカーからコンパイルする。[unkernel のビルド手順](../vendor/unkernel/kernel/README.md) · [CI の依存ツール](../.github/workflows/desktop.yml)

以下はリポジトリのルートから実行する。

```sh
git submodule update --init vendor/unkernel
cd browser-wayland
npm ci
npm run build:unkernel
npm run prepare:guest
pnpm --dir ../proto-canvas install --frozen-lockfile
npm run build:desktop
npm start
```

`npm ci` は `node_modules/unkernel` を submodule の作業ツリーにリンクする。`npm run build:unkernel` はそのソースから単一 CPU 版と SMP 版の Linux カーネル、初期 RAM ディスク、データディスクのテンプレート、SDK をビルドする。unkernel を編集したあとは `npm run build:unkernel` と `npm run prepare:guest` を再実行する。上流のビルドで使う並列数は `JOBS`、出力先は `KW_BUILD` で指定できる。

[デスクトップ](http://127.0.0.1:4173/desktop/) を JSPI 対応の Chromium で開き、右パネルの「Linux ターミナル を開く」を押す。端末をクリックして `uname -smr` や `stty size` を実行できる。隣の Notes をクリックすると入力先が移る。ワークスペースを切り替えても端末は動き続ける。タイルを閉じるとゲストは終了し、次に開くとファイルも新しい状態から始まる。

デスクトップの既定の描画は Canvas。Odin と wasm-ld、IPAex ゴシックがある環境では、次の 2 コマンドで [Odin/WebGPU 版](http://127.0.0.1:4173/desktop/?backend=odin-gpu&font=fonts/ipaexg.ttf) も使える。ゲストの Wayland サーフェスはどちらも Canvas 2D で表示する。[Odin のビルド手順](../proto-canvas/README.md)

```sh
pnpm --dir ../proto-canvas fonts
pnpm --dir ../proto-canvas build:odin-gpu
```

自動検証は配信サーバーを起動したまま別の端末で実行する。既存の Chromium を使う場合は `CHROMIUM=/path/to/chrome` を指定できる。

```sh
npx playwright-core install chromium
npm run smoke             # wev の画素と入力
npm run smoke:desktop     # シェルでコマンド実行、リサイズ、フォーカス、終了と再起動
npm run bench             # 端末単体。初回 / 同じページのリロードを各 5 回
npm run bench -- 'http://127.0.0.1:4173/desktop/?backend=odin-gpu&font=fonts/ipaexg.ttf'
```

`bench` は各試行の段階別 ms と中央値・最小・最大を JSON で出力する。`RUNS=10` で回数を変更できる。デスクトップ指定時は同じページで閉じて開き直し、ランチャーを押してからシェルが応答可能になるまでの時間も取る。起動の途中経過は DevTools の User Timing に `linux.*` としても残る。[計測コード](./bench.mjs)

変更前後を比較するには、それぞれのディレクトリで配信サーバーを別ポートに立ち上げる。両方のデスクトップ URL を現在の `bench` に渡すと、各組の実行順を「変更前→変更後」「変更後→変更前」と交互に入れ替える。

```sh
RUNS=8 npm run bench -- "$BEFORE_URL" "$AFTER_URL"
```

### 同じ Linux セッションで複数の窓を開く

デスクトップの「アプリ」で「Wayland 端末」を押すたびに、同じ Linux セッションに端末が開く。端末から起動した Wayland アプリも Madobe のウィンドウ一覧に加わる。窓ごとに配置・入力・終了を操作でき、すべての窓を閉じたあとも「Wayland セッションを停止」を押すまで Linux は動き続ける。コンテキストメニューは隣のタイルに張り出しても操作できる。同じアプリがフォーカス中の窓から開いたダイアログを閉じると、元の窓に入力が戻る。

テーマとアクセントカラーの変更は窓枠に反映される。新しく開く端末の前景・背景・ANSI 色は、その時点のライト／ダーク設定で決まる。[ブラウザでの通し試験](./wayland-windows-smoke.mjs)

「設定」→「Linux の起動設定」から、次回起動時のキーボード配列を「ブラウザに従う」・「US」・「Dvorak」から選べる。「ブラウザに従う」ではブラウザが入力した文字・記号を用い、「Dvorak」では物理キーを Dvorak 配列として扱う。[入力の通し試験](./keyboard-layout-smoke.mjs)

タブを閉じる前に「アプリ」→「休止して保存」を押す。保存完了後に同じブラウザでデスクトップを開くと、開いていた Wayland 窓とゲスト内のプロセスを復元する。「アプリ」の「Linux セッション」には保存日時・ディスク名・窓数が出る。「保存時の設定で再試行」は窓をすべて閉じた状態からも使える。「保存を残して新規起動」は一時ディスクを使い、保存済みセッションを保持する。この操作はゲスト側で画面を保持する標準の `session` モードで使える。保存先はそのブラウザの IndexedDB。

Wayland 窓を選ぶと、「Linux からコピー」「Linux に貼り付け」でホストとテキストを受け渡せる。端末の文字は選択してからコピーする。「ウィンドウ」の検索には最小化した窓と非表示のタブも出る。自動整列は直後に取り消せる。

「Linux の起動設定」の永続ディスク名を指定すると、Wayland セッションの `/data` にそのディスクをマウントする。同じ名前のディスクを同時に使える VM は1つ。保存後に別の VM が同じディスクを書き換えた場合は、復元を拒み、保存データを保持する。[復元の通し試験](./wayland-tab-restore-smoke.mjs)

## Linux の実行ホストを切り替える

unkernel / kwemu は 4 vCPU で起動する。「設定」→「Linux の起動設定」の「仮想 CPU 数」で 1・2・4 を選べ、URL の `?cpus=1` でも指定できる。2 または 4 で起動すると SMP カーネルを取得する。Odin ホストと実行ホストの引き継ぎは 1 vCPU で使う。メモリを「自動」にすると、複数 vCPU の Wayland セッションには 128 MiB、それ以外には 96 MiB を割り当てる。Wayland セッションの復元では保存時の vCPU 数とメモリ容量を使う。

デスクトップの URL に `?runtime=odin` を付けて「Linux ターミナル」を開くと、Madobe のホストがゲストを起動する。`?runtime=unkernel` が従来の SDK で、省略時もこちらを使う。描画方式の `backend` とは独立して選べる。手元で Odin ホストを使う場合は、このディレクトリで Odin と LLVM の wasm-ld、ld.lld を PATH に入れて `npm run build:odin-runtime` と `npm run build:odin-guest` を実行する。[Odin ホストで試す](https://mizchi.github.io/madobe/?runtime=odin&backend=odin-gpu&font=fonts/ipaexg.ttf) · [unkernel SDK で試す](https://mizchi.github.io/madobe/?runtime=unkernel&backend=odin-gpu&font=fonts/ipaexg.ttf)

| 層 | Odin ホストで使う実装 |
|---|---|
| VM の起動と入出力 | Odin/Wasm が Linux の起動引数、読み取り専用 initramfs、WASI の時計待ちと virtio-vsock の接続・転送・クレジット・切断を処理。ブラウザの Worker が WebAssembly JSPI、タイマー、乱数、メモリ間コピーを担当する。 |
| プロセスと端末 | Madobe の kwtty クライアントが `exec` と `spawn`、stdin/stdout/stderr、PTY サイズ、シグナル、終了状態を扱う。ゲスト内では Odin で書いた静的 AArch64 ELF が fork/exec、Linux パイプ・PTY、シグナル、子の回収を担当する。このデモのゲストアカウントは root。 |
| CPU、OS、アプリ | Wasm 版 Linux カーネルを使い、AArch64 実行器を `cpu=kwemu`、`cpu=hybrid`、`cpu=odin` から選べる。kwemu が生成したホットブロックの範囲と寿命を Odin 側で管理し、Worker で Wasm 関数として登録・解放する。`jit=0` でインタープリターに切り替えられる。Wayland の wland、foot、Alpine の ELF と initramfs は両ホストで共通。 |
| VM の構成 | unkernel / kwemu は既定で 4 vCPU、Odin は 1 vCPU。起動ごとに新しい rootfs。名前付き ext4 ディスク、NIC、共有ファイル、スナップショットに対応。 |

ゲスト内のサービスも独立して選べる。`runtime=odin` は Odin ゲストを、`runtime=unkernel` は kwbox を既定とし、`agent=odin` または `agent=kwbox` で組み替えられる。Odin ゲストを選ぶと約 15.6 KB の圧縮 initramfs 層を追加する。[ゲスト内の実装](./odin-guest) · [クロスビルド](./build-guest-agent.py)

ブラウザの同じテストをホストとゲストの 4 通りで実行し、並行したコマンド、環境変数と作業ディレクトリ、日本語とバイナリ入出力、1,048,613 バイトの往復、PTY のリサイズ、終了コード 23 と SIGTERM を照合している。デスクトップの E2E では選んだホストのモジュール取得も監視する。[プロセスの比較テスト](./runtime-smoke.mjs) · [Wayland の E2E](./desktop-smoke.mjs) · [Odin のホスト実装](./odin-runtime) · [対応する上流 ABI](https://github.com/pithings/unkernel/tree/3ef745b6d1bbe3c0af1f96cb0ed5591bf7ea2d56/js/core)

同じローカル静的サーバーで上流 SDK と Odin インタープリター版を 6 組交互に測った。初回のクリックからシェルまでの中央値は上流 1,691 ms、Odin 2,207 ms。Enter から 2,000 行目の描画までは上流 213 ms、Odin 984 ms だった。ゲスト側のカーネル・rootfs は同一で、計測時には同じマシンで他のテストも動いていた。[各回の結果](./benchmarks/2026-12-02-odin-interpreter.json)

Odin ホストと JIT を固定し、ゲスト内のサービスだけを切り替えた 6 組で、クリックからシェルまでの中央値は初回が kwbox 1,897 ms、Odin 1,478 ms、再起動が 1,494 ms、1,088 ms だった。採取したマシンでは他のプロセスも動作していた。[全 24 起動の記録](./benchmarks/2026-12-02-odin-guest.json)

Odin のホスト JIT はゲストの同じ 2 MiB の SHA-256 計算で、インタープリターと同じダイジェストを返した。手元の単独試行は JIT あり 122 ms と 111 ms、なし 856 ms。対話端末は別に 8 組交互に比べた。初回のシェル準備は 2,113 → 2,229 ms、2,000 行の描画は 917 → 856 ms。再起動時の描画は 516 → 986 ms で、JIT の有効化だけでタイルの描画が速くなるという結果は得られなかった。[8 組の記録](./benchmarks/2026-12-02-odin-jit.json) · [JIT の寿命管理](./odin-runtime/jit.odin)

Odin ホストでは Linux の `sched_yield` を Worker のメッセージキューに返し、4 ms 未満の時計待ちには `Atomics.waitAsync` が使えるときに使う。旧版のタイマーと 10 組交互に測ると、クリックからシェルまでの中央値は初回 1,044 → 976 ms、再起動 802 → 710 ms で、ともに 9 組で短縮した。2,000 行の描画は初回 274 → 299 ms、再起動 314 → 285 ms だった。[各回の起動・入力・描画](./benchmarks/2026-12-02-odin-worker.json)

公開 Pages の同一リビジョン（`8e1f189`、Worker の待ち時間を変更する前）でも 6 組を採取した。クリックからシェルまでの中央値は初回が上流 2,794 ms、Odin 2,417 ms、開き直しが 1,232 ms、1,447 ms。最初の Enter から応答までは初回が 33 ms、223 ms、2,000 行の描画は 265 ms、796 ms。いずれも実際の Wayland 端末での値。[公開ページの全試行](./benchmarks/2026-12-02-pages-runtimes.json)

ゲストの `spawn` と `exec` はユーザー名または UID を受け取る。Odin のサービスはゲストの `/etc/passwd` と `/etc/group` からホーム、シェル、補助グループを読み、子プロセスの UID・GID と PTY の所有者を設定する。4 構成の試験では UID 1654 のユーザーを作り、名前と数値による起動、補助グループ 1998、ホームと端末権限 0620 を照合した。[ゲストのアカウント処理](./odin-guest/account.odin)

現在のホストとゲストを一緒に切り替え、CPU を kwemu に固定して 7 組交互に測定した。Chromium 153、同じローカル静的サイト、Odin/WebGPU での中央値。初回のクリックからシェルまでは上流 SDK + kwbox が 1,528 ms、Odin ホスト + Odin ゲストが 1,479 ms。Enter から最初の応答は 27 / 117 ms、2,000 行目の描画は 202 / 526 ms。開き直しのシェル準備は 1,042 / 1,053 ms だった。[全 28 起動の記録](./benchmarks/2026-12-02-hosts-current.json)

### Linux ターミナルからデスクトップを操作する

「設定」で「このタブの Linux にデスクトップの読み取り・操作を許可」をオンにする。「Wayland 端末」または「Linux ターミナル」から次のコマンドを使える。

```sh
madobe-ui windows
madobe-ui notifications
madobe-ui tree todo
madobe-ui click todo i1
madobe-ui status p1
madobe-ui --agent launch todo
```

応答は JSON。個人側の操作は「アクティビティ」に提案として出る。`status` には実行時に返った提案 ID を渡す。`--agent` では Agent の作業場を使い、通常の操作はその場で反映される。許可をオフにするとアクセスが止まり、承認待ちの提案も取り下げられる。対応コマンドは `madobe-ui --help` で確認できる。 [ゲストからの通し試験](./guest-ui-smoke.mjs)

`madobe-ui notifications` は通知センターを読み取り、通知をアプリ別・新着順の JSON で返す。束が折りたたまれていても個別の本文を取得できる。

### Node.js と MoonBit を必要なときに読み込む

ローカルの `browser-wayland` ディレクトリで `npm run prepare:tools` を一度実行する。ハッシュを固定した配布物から、初回実行時に取得するアーカイブを作る。Linux のメモリを 256 MiB に設定して起動し、端末から次を実行する。現在の Linux イメージを使うため、既存のセッションを復元した場合は Linux を再起動する。

```sh
node -p '6 * 7'
moonc -v
printf 'pub fn answer() -> Int { 6 * 7 }\n' > /tmp/answer.mbt
moonc compile -target js -exported_functions answer -o /tmp/answer.mjs /tmp/answer.mbt
node -e 'import("/tmp/answer.mjs").then(m => console.log(m.answer()))'
```

最初と最後のコマンドは `42` を表示する。Node.js は ARM64 Linux の実行ファイルで、MoonBit は公式の Wasm 版 `moonc` をその Node.js 上で実行する。`node` と `moonc` の初回実行で必要なアーカイブを読み込み、同じ VM の後続の実行で再利用する。 [アーカイブの生成](./prepare-tools.py) · [コンパイルの通し試験](./guest-tools-smoke.mjs) · [MoonBit の Wasm コンパイラ](https://www.moonbitlang.com/blog/moonbit-wasm-toolchain)

### AArch64 命令を Odin で実行する

`?cpu=hybrid` は Odin ホストを選び、Linux がユーザープロセスを走らせる `kw_run` で Odin の命令実行器を呼ぶ。Linux の 4 段のページテーブルから命令を読み、整数の加減算・論理演算・比較・分岐・サブルーチン呼び出し・SVC を実行する。ページフォルトと割り込みは Linux へ返す。未対応命令に到達すると、その時点の PC、レジスタ、残り命令数を使い、kwemu が続行する。既定は従来の kwemu。拡張カーネルは指定時だけ取得する。[ハイブリッド CPU のデモ](https://mizchi.github.io/madobe/?cpu=hybrid) · [Odin 実装](./odin-runtime/cpu.odin) · [上流の CPU ABI](https://github.com/pithings/unkernel/blob/3ef745b6d1bbe3c0af1f96cb0ed5591bf7ea2d56/include/kw_emu.h)

同一の AArch64 ELF を上流の CPU と比較した。整数テストのテキスト領域では Odin が 60,037 命令を実行し、kwemu への引き継ぎは 0 回。両 CPU で `ODIN-OK` と終了コード 19 が一致した。引き継ぎ確認用の ELF では多項式乗算 PMULL を kwemu が実行し、双方で 49 を返す。テーブル参照 TBL / TBX は Odin が扱う。Wayland の `foot` もこの構成で実際に起動する。Linux 自体と未対応の命令実行は引き続き上流に依存する。[整数テスト](./cpu-tests/integer.S) · [Linux 上での比較](./cpu-smoke.mjs)

単一・ペアの整数ロード／ストア、符号拡張、前後のインデックス更新、ページをまたぐ非整列アクセスにも対応する。実際の子プロセスを読み取り専用ページへの書き込みで SIGSEGV にし、手前のページが変わらないことを確認した。同じ memfd の書き込み用・実行用マッピングで命令を書き換えた場合も、kwemu が古い命令を再実行せず、新しい値が返る。[ページ境界](./cpu-tests/fault.S) · [異なるマッピング](./cpu-tests/alias.S)

端末の初回描画までに実行したユーザーモード命令をログに表示する。Odin と Linux のメモリを別々に保持したまま Wasm 内で直接読み書きすると、同じ 5 組の中央値で初回起動が 1,914 → 1,493 ms、開き直しが 1,656 → 1,353 ms になった。この設定では初回描画までの約 26% を Odin が実行した。`quantum=128` なら未対応命令を処理したあと早く Odin に戻る。`quantum=0` なら次の Linux イベントまで kwemu が続ける。[条件と全測定値](./benchmarks/2026-12-02-cpu-memory.json)

128 命令設定で Odin の割合は約 41%。5 組の中央値で従来の kwemu と比べ、初回起動は 1,047 → 2,015 ms、2,000 行描画は 274 → 698 ms だった。CPU の既定値は kwemu を維持している。[CPU の割合と所要時間](./benchmarks/2026-12-02-cpu-coverage.json)

条件付き比較、桁上がり、長い乗算、TLS、128 ビットのベクター転送、レーン演算・並べ替えを追加した。初回描画時の `profile=1` は kwemu に戻った命令を上位 12 ビットで集計する。追加前後の AB/BA 5 組で Odin の命令割合は 25.7% → 92.7%、クリックからシェルは 1,394 → 2,361 ms、2,000 行描画は 471 → 588 ms だった。いずれも同じ 1,024 命令の引き継ぎ単位。広い命令範囲をインタープリターで処理した結果を含む。[対応前後の全測定](./benchmarks/2026-12-02-cpu-vector.json)

FPCR の 4 種の丸めモード、FPSR のフラグ、binary32 / binary64 の正規数の加減乗除を Odin に実装した。実 Linux で 32,768 件の値と例外フラグを集約したダイジェストは両 CPU で一致し、対象 ELF の 327,887 命令で kwemu への引き継ぎは 0 回だった。初期の比較では正規数を対象にした。端値と例外フラグの検証結果は下記の独立 CPU の節にある。[演算と丸め](./odin-runtime/cpu_float.odin) · [比較用 ELF](./cpu-tests/floating.S)

`?cpujit=1` は Odin による AArch64 → Wasm コンパイルも有効にする。Linux の実行ページにある整数ループを、その CPU のレジスタを読み書きする Wasm 関数に変換する。書き換え可能な別のマッピングから命令を更新した場合には再コンパイルする。端末で頻出したバイト埋めと 16 バイト転送は、同じ物理ページ内でアクセス権と重複を確認して一括処理する。[デモ](https://mizchi.github.io/madobe/?cpujit=1) · [コンパイラ](./odin-runtime/cpu_compile.odin) · [別名経由の書き換え](./cpu-tests/recompile.S)

同じ Linux ELF でレジスタ演算を 200 万回繰り返した 9 回の中央値は、Odin インタープリター 123.0 ms、Odin JIT 34.5 ms、kwemu 10.6 ms。Wayland 端末の初回描画では約 955 万命令を一括処理し、汎用ループのコンパイルによる実行は 0 命令だった。同一ビルドで有効・無効を交互に測った 5 組では、クリックからシェルまでの中央値が 5,781 → 6,710 ms、開き直しは 4,250 → 4,992 ms。既定の CPU は kwemu のまま。バックグラウンドでも負荷試験が動いていたので、比較にはこの組の測定値を使う。[端末の全測定値](./benchmarks/2026-12-02-cpu-loops.json) · [レジスタ演算の全測定値](./benchmarks/2026-12-02-cpu-loops-micro.json)


### kwemu を外して Wayland を動かす

デスクトップを `?cpu=odin` で開き、「Linux ターミナル」を選ぶ。専用の Wasm カーネルから kwemu のユーザーモード実行関数 `kw_run` の元の本体を取り除き、Linux から Odin の実行器を直接呼ぶ。圧縮カーネルは 2,799,136 バイト（通常版は 2,990,663 バイト）。別途 Odin の CPU ホストを読み込む。Linux カーネル、Alpine、wland、foot は共通で、上流 SDK の JavaScript はこの構成では読み込まない。[公開デモ](https://mizchi.github.io/madobe/?cpu=odin) · [カーネルの生成](./cpu_image.py)

BusyBox のシェルと `sha256sum`、Wayland コンポジタ、端末のフォント処理と初回描画までを実行した。ARMv8.0 の基本機能をゲストに通知し、単一 CPU 上の排他的ロード／ストア、SIMD 構造体転送・シフト、浮動小数点の型変換、平方根、融合積和などを扱う。初回描画の一例は Odin 178,219,120 命令、kwemu 0 命令。未実装の命令・演算に遭遇したゲストプロセスには Linux が SIGILL を送る。`profile=1` でブラウザのコンソールにその PC と命令語を出せる。[Odin CPU](./odin-runtime/cpu.odin) · [実 Linux 上の差分試験](./cpu-smoke.mjs)

独立 CPU のスナップショットは同じ専用カーネルで復元する。CI では PTY を開いたシェルの PID・出力履歴・端末サイズを引き継ぐ。上流ホストへの引き継ぎを試すには共通カーネルの `?handoff=1` を使う。デモ以外の Linux アプリを走らせるときは、対象の命令や例外処理を上流と比較できる `?cpu=hybrid` も用意している。[端末の復元試験](./terminal-restore-smoke.mjs) · [上流ホストとの引き継ぎ](https://mizchi.github.io/madobe/?handoff=1)

同一の Odin ホスト・ゲストと Odin/WebGPU を固定し、CPU だけを変えて Chromium 153 で 7 組交互に測った。端末のクリックからシェル、Enter から応答、2,000 行目の描画までの中央値は次の通り。独立 CPU の全 14 起動で初回描画は 1.44〜1.46 億命令、kwemu への引き継ぎは 0 回。[生データと条件](./benchmarks/2026-12-02-cpu-standalone.json)

| CPU | 初回起動 | 開き直し | 初回の Enter 応答 | 初回の 2,000 行描画 |
|---|---:|---:|---:|---:|
| kwemu | 1,506 ms | 1,195 ms | 122 ms | 778 ms |
| Odin | 3,384 ms | 2,634 ms | 238 ms | 1,194 ms |

Alpine 配布の SQLite 3.49.2 を実 Linux で起動し、上流で作った ext4 上の WAL データベースを Odin CPU で更新した。2,048 行のトランザクション、セーブポイントからのロールバック、索引検索と JSON 関数を実行し、両 CPU で更新後の集計・整合性検査が一致する。検証はこのディレクトリで `node cpu-sqlite-smoke.mjs <サイトの linux/ URL>`。追加パッケージは試験時だけ取得する。書き込みトランザクションを開いたまま独立 CPU の VM を保存・復元し、別の接続には以前の集計だけが見えることと、元の SQLite プロセスがコミットできることも確認する。[SQLite の通し試験](./cpu-sqlite-smoke.mjs)

浮動小数点では binary32 / binary64 の加減乗除・平方根・融合積和、符号付きゼロ、非正規数、無限大、NaN と例外フラグを比較する。16 通りの FPCR 設定で 9 演算のビット列と FPSR を照合した。独立 CPU の JIT 有無も同じ ELF で走らせる。CPU に kwemu を選ぶ場合は Odin 命令実行器のコード・インポートを除いた 15,957 バイトのホストを使う。[端値の比較](./cpu-tests/fp-edges.S) · [ホストのビルド](./build-runtime.mjs)

同じ `KernelHandle` の `write` / `input`、`resize`、`onOutput` / `output` で両ホストの Linux コンソールを操作できる。Odin ホストはバイト列を維持し、出力ストリームを初めて読むまで直近 1 MiB を保持する。実際の `/dev/hvc0` の非 UTF-8 入出力、39 行 × 94 桁のサイズ、`stop` と `exited` が返す終了結果を照合した。[コンソール互換試験](./console-smoke.mjs)

独立 CPU のメモリ命令で、直前に変換したページを専用の短い経路から読む変更も試した。9 組で初回起動の中央値は 2,690 → 2,485 ms だったが、短縮は 4 組で、開き直しは 2,385 → 2,429 ms。入力と描画も結果が分かれたため、この変更は採用せず、公開版には共通のロード・ストア処理を使っている。[全 36 起動の試行](./benchmarks/2026-12-02-cached-scalar-trial.json)

## Linux の共有メモリをホストで読む

`?buffers=kwshm` でブラウザ側に Wayland コンポジタを置き、`foot` が提供するピクセル領域を ID で読む。Odin が Linux のページ一覧を検査・連結し、Worker が 1 回のメッセージでそのフレームの変更領域をコピーする。`?buffers=copy&runtime=odin` は同じコンポジタへピクセルを VSOCK で送る比較用。通常のデモとホスト引き継ぎにはゲスト側のコンポジタを使う。[共有メモリ版の端末](https://mizchi.github.io/madobe/?buffers=kwshm) · [ピクセルの読み込み](./wayland-buffers.js)

`createKernel({shm:true, ...})` では `vm.shm.open/create/openId`、ハンドルの読み書き・サイズ変更後の `refresh`・解放が使える。Odin → unkernel → Odin の間で 16,391 B のファイルを開いたまま復元し、各ホストとゲスト内の SHA-256 が一致した。読み出しは Worker 経由の非同期コピー。[相互運用テスト](./shm-smoke.mjs) · [Odin のデバイス処理](./odin-runtime/shm.odin)

6 組の交互試験で、シェル初回描画時点の VSOCK 受信量は 20,899 → 5,188 B、クリックからシェルまでの中央値は 1,140 → 1,027 ms。共有メモリから Worker 経由で読んだピクセルは 1,903,496 B だった。2,000 行出力の描画は初回 182 → 162 ms、開き直しは 150 → 152 ms。[測定値](./benchmarks/2026-12-02-wayland-buffers.json)

### ブラウザと Linux でファイルを共有する

`?share=1` で Linux ターミナルを開く。「共有フォルダー /shared」でファイルを選ぶと、ゲストの `/shared` に現れる。端末で編集し、同じメニューに相対パスを入れると保存できる。ファイルツリーは実行中の VM に付属するブラウザのメモリ上に置く。[共有フォルダーのデモ](https://mizchi.github.io/madobe/?share=1) · [ブラウザでの往復試験](./shared-files-smoke.mjs)

Odin の 9P2000.L サーバーが VSOCK 564 で Linux の v9fs に応答する。`vm.mount(path, tree, {readOnly})` と起動時の `mounts` をサポートする。通常ファイルの読み書き・追記、ディレクトリ、名前変更、削除、権限変更を実装した。AArch64 の Odin ヘルパーが Linux の `mount(2)` を呼ぶ。上流のヘルパーを退避して、日本語名と 1 MiB 超のバイナリ、名前変更・削除後のファイル記述子を照合した。共有をマウントした状態でもスナップショットを作れる。復元時には同じホスト側のファイルツリーを渡す。[プロトコル](./p9-server/server.odin) · [相互運用テスト](./mount-smoke.mjs)

`?share=1&handoff=1` では共有中のブラウザファイルを持ったままホストを往復できる。9P のファイル識別子・開き方と VSOCK の流量制御を保存し、Linux が保存済みのソケットを再利用する。端末で開いた読み取り・追記用の 2 つの記述子を保ち、同じ PID が 3 ホストで順に別の行を読んだ。共有ツリーの実体はブラウザに残り、スナップショットには含まれない。[ファイル付き移行デモ](https://mizchi.github.io/madobe/?share=1&handoff=1) · [記述子とオフセットの試験](./mount-restore-smoke.mjs)

### ゲスト内の TCP サービスに接続する

`await vm.connect(port)` はゲストの `127.0.0.1` に接続し、ブラウザに読み書き用ストリームを返す。ホストとゲストの両方を Odin にしても、Wayland と同じ VM の VSOCK を経由して通信できる。書き込み側を閉じた後もサーバーの応答を最後まで読める。CI はゲスト上の BusyBox `nc` を使い、1 MiB を超えるバイナリの往復、送信前の挨拶と EOF 後の応答、未使用ポートの接続拒否をホスト・ゲストの 4 組で照合する。[TCP 中継の Odin 実装](./odin-guest/tcp.odin) · [相互運用テスト](./runtime-smoke.mjs)

## 両ホストで同じデータディスクを使う

デスクトップ URL に `disk=work` を加えると、Linux ターミナルの `/data` に ext4 ボリュームが現れる。`echo hello > /data/message` を実行し、タイルを閉じる。次に同じブラウザ・同じオリジン・同じディスク名で起動すると、ホストを切り替えても `cat /data/message` で読める。`/tmp` は起動ごとに空になる。[Odin でディスクを開く](https://mizchi.github.io/madobe/?runtime=odin&disk=work) · [unkernel で同じディスクを開く](https://mizchi.github.io/madobe/?runtime=unkernel&disk=work)

Odin のブロックデバイスは Linux の読み書き、flush、discard、write-zeroes と完了割り込みを扱う。ブラウザでは両ホストが同じ IndexedDB の 4 KiB ブロックとメタデータ形式を使う。空の ext4 は上流のテンプレートから作り、論理容量は 4 GiB、取得量は 17,542 B。変更したブロックをトランザクションで保存し、同じディスクはブラウザの Web Lock で 1 台の VM が開く。名前を指定したときにだけディスクを取得する。[Odin の転送処理](./odin-runtime/block.odin) · [ストレージ実装](./odin-runtime/disk.mjs)

E2E は Odin → unkernel → Odin と毎回 VM を作り直す。311,297 B のファイルの SHA-256、権限 0640、日本語の追記、二重オープンを確認する。2 回目は `sync` の直後にマウントした状態で VM を停止し、3 回目で再マウントして読む。[相互運用テスト](./disk-smoke.mjs)

## 稼働中の VM を別のホストで再開する

公開デモに `handoff=1` を付け、Linux ターミナルで `cd /tmp`、`export MARK=hello`、`echo $$` を実行する。「unkernel へ引き継ぐ」を押すと同じ Wayland ウィンドウが戻る。`echo "$$ $PWD $MARK"` でシェルの PID、作業場所、変数が残っていることを確認できる。「Odin へ引き継ぐ」で戻せる。UI はスナップショットに外側の PTY が記録された後に元の Worker を止める。ゲスト内の wlandr が新しいビューアへ画面を再送する。[引き継ぎデモ](https://mizchi.github.io/madobe/?runtime=odin&handoff=1) · [Wayland の往復試験](./wayland-handoff-smoke.mjs)

Odin の `vm.snapshot({stop:true})` は Linux の全タスクが停止した時点で使用中のページ、時計、コンソール、VSOCK の設定、ディスク世代を保存する。`createKernel({kernel,restore:snapshot,...})` で同じカーネルの `kw_resume` から再開できる。対象は wasm32、1 CPU、VSOCK、任意の ext4・共有メモリ・ネットワーク。上流ホストで復元する際は同じデバイス構成、ディスク、MAC アドレスとファイルツリーを指定する。データを保存してから VM を止める場合は `snapshot({commit:save})` を使う。保存が失敗したときは元の VM が続行する。[メモリコピー](./odin-runtime/snapshot.odin) · [ホスト API](./odin-runtime/runtime.mjs)

試験では Odin → unkernel → Odin の順に移し、Linux の boot ID、パイプで待機していたプロセスの PID と開始時刻、`/tmp` の日本語ファイル、マウント中の ext4 を照合した。各復元後に同じプロセスに別の入力を渡して応答を確認する。ブラウザ側のストリームは復元後に接続し直す。保存後に書き変わったディスクや別ビルドのカーネルを渡すと復元を拒否する。[相互復元テスト](./snapshot-smoke.mjs)

端末を `vm.spawn("sh",[],{detachable:true})` で開くと、保存結果の `ttys` から `vm.attach(snapshot.ttys[0])` で元の PTY を引き継げる。再接続時は最大 64 KiB の出力を再送し、`replay:false` で新しい出力から読める。Odin ゲストは元のプロセスに新しい接続の FD を渡す。CI は両方のゲストで、2 度のホスト移行、端末サイズ、PID、終了コードを照合する。[再接続の通し試験](./terminal-restore-smoke.mjs)

### タイルの起動チェックポイント

デスクトップに `boot=checkpoint` を指定すると、最初のタイルで `uname` が返った時点の VM をタブ内に保持する。次に開くと、その時点から新しい Worker を起動する。端末を使い始めた後の変更は次のタイルに持ち越さない。カーネル・rootfs・エージェントの SHA-256 を照合し、名前付きディスクを使うときは通常起動を選ぶ。ページを閉じると保持した内容も解放する。[Odin で試す](https://mizchi.github.io/madobe/?runtime=odin&boot=checkpoint)

ローカルの同じ静的サイトで 8 組を交互に測ると、開き直しからシェルが描かれるまでの中央値は通常の 1,086 ms から 892 ms になった。このうち VM 作成から `uname` までは 263 → 111 ms。初回は通常 1,444 ms、保存あり 1,415 ms で、保存処理そのものは 88 ms。上流互換の `KWSNAP1` はゼロだけの 64 KiB ページを省く。Odin の Worker は復元先のメモリへ直接展開する。[全 32 起動の記録](./benchmarks/2026-12-02-boot-checkpoint.json) · [ファイル形式](./odin-runtime/snapshot.mjs)

## kido.sh で何が動いているか

[kido](https://github.com/kido-sh/kido) のネイティブ版は Apple Silicon または ARM64 Linux 上で Darwin の micro-VM を起動する。ブラウザ版は同じ目的に別の実装を使う。公開デモを Chromium で開き、シリアル端末で `uname -smr` を実行した結果は `Darwin 25.5.0 arm64` だった。[公開デモ](https://play.kido.sh/) · [kido-wasm の構成](https://github.com/kido-sh/kido-wasm/tree/db147cc768ab357c43c57ce5d79e325de311b516)

- **CPU と OS**　Web Worker の中で Rust 製の Wasm が ARM64 の命令、MMU、割り込み、タイマー、仮想デバイスを実装し、XNU と既存の arm64 バイナリを実行する。シリアル出力をブラウザの端末に接続する。[マシンとデバイス](https://github.com/kido-sh/kido-wasm/tree/db147cc768ab357c43c57ce5d79e325de311b516/crates) · [Worker](https://github.com/kido-sh/kido-wasm/blob/db147cc768ab357c43c57ce5d79e325de311b516/web/src/vm-worker.js)
- **起動と通信**　Instant はシェルまで起動済みのスナップショットを復元する。ディスクは必要なチャンクだけ取得し、OPFS をキャッシュに使う。Cold Boot は XNU の先頭命令から始まる。外部 TCP 接続には Wisp の WebSocket リレーを使える。[kido-wasm](https://github.com/kido-sh/kido-wasm/tree/db147cc768ab357c43c57ce5d79e325de311b516)
- **描画**　ゲストの Metal 呼び出しを専用の仮想デバイスが受け、対応するシェーダーを WGSL に変換して WebGPU で実行する。Wayland クライアントを描くには、Linux、コンポジタ、画面・入力の接続が別途必要になる。ARM64 Image と initrd のローダーはあるが、公開デモで確認できたゲストは Darwin。[Metal デバイス](https://github.com/kido-sh/kido-wasm/tree/db147cc768ab357c43c57ce5d79e325de311b516/crates/virtio-metal) · [ブートローダー](https://github.com/kido-sh/kido-wasm/blob/db147cc768ab357c43c57ce5d79e325de311b516/crates/devices/src/boot.rs)

## 今回の Linux 側の構成

```text
Chromium のタブ
├─ ページ本体         wland viewer → Canvas 2D
│                       ↕ フレーム・入力 (タブ内の vsock)
└─ Web Worker        unkernel (Wasm にコンパイルした Linux カーネル)
    └─ コンテナ       専用 rootfs、PID / mount / UTS / IPC namespace
        ├─ PID 1     BusyBox sh
        ├─ wlandr    Wayland コンポジタ (--profile session)
        └─ foot / wev   Alpine の arm64 ELF ↔ /run/wayland/wayland-0
```

unkernel はシステムコールを Linux カーネルで処理し、ユーザー空間の既存 ARM64 命令を kwemu で実行する。ビルド時に SDK の BusyBox と Alpine のバイナリをまとめ、用途別の initramfs を作る。どちらもコンポジタと wev を含み、端末版には foot、依存ライブラリ、DejaVu Sans Mono、Compose と terminfo が加わる。タイルを開くと圧縮カーネル（2.99 MB）と選択したイメージ（wev 1.87 MB、foot 3.92 MB）を取得する。VM の初期化スクリプトが procfs、devpts、ループバックと、SDK がコマンドを起動するための `kwbox` を準備する。カーネルが展開した `/opt/wayland` に BusyBox をコピーし、`unshare` と `chroot` でコンテナを起動する。[unkernel の構成](https://github.com/pithings/unkernel#-how-it-works) · [イメージ作成](./prepare.py) · [VM 初期化](./vm-init.sh) · [コンテナ初期化](./guest-init.sh)

unkernel の標準 Wayland デモではコンポジタがページ側にいる。この試作では wland の session モードを選び、クライアントの共有メモリと Wayland ソケットをコンテナ内で扱う。ブラウザには画面の更新をコピーし、逆向きに入力を送る。ネットワーク越しの VM、WebSocket サーバー、ホストの Wayland セッションは起動に不要。OCI イメージの取り込み、Docker/runc、信頼できないアプリ向けの権限分離は検証範囲外。[標準デモの接続](https://github.com/pithings/unkernel/blob/ad2302694d52105f94d9ea5afeaf92ad22deca12/web/src/wayland.ts) · [wland の session モード](https://github.com/pithings/wland/tree/002383796c74597894915157484431dd4afdf1f0)

## Linux ターミナルの起動時間

### 端末イメージの転送量

foot の圧縮 initramfs は 4,973,217 B から 3,917,500 B に減った。Alpine の FreeType と Graphite2 を使い、HarfBuzz の Unicode データをライブラリに組み込む構成で GLib、PCRE2、libintl の配信を省いた。英字の合字、合成文字、アラビア語、ギリシャ文字とキリル文字を実際の foot に出力し、変更前後で 430 × 115 px の表示領域が一致した。ライブラリはソースとパッケージの版を固定して再ビルドできる。[再ビルド手順](./harfbuzz/rebuild.sh)

ゲストの配信を 5 Mbit/s、リクエストあたりの追加待ちを 60 ms にしたローカルサーバーで両構成を 8 組交互に測定した。ランチャーを押してシェルが使えるまでの初回中央値は 15.78 → 14.91 秒で、8 組すべて短縮した。同じページでの再起動は 1.29 → 1.89 秒で、短縮したのは 4 組だった。[計測条件・各組の値・画素比較](./benchmarks/2026-12-02-foot-shaping.json)

### 公開ページでの起動・入力・長い出力

2026-12-02、Ryzen 7 7700、WSL2、Chromium 153.0.8010.12、1600 × 920、SwiftShader で公開 URL を 5 回計測した。初回は毎回新しいブラウザでランチャーを押す。再起動は同じデスクトップでタイルを閉じ、新しい Worker とゲストを立ち上げる。[全 10 起動の記録](./benchmarks/2026-12-02-pages-input.json)

| 操作 | 初回の中央値（最小〜最大） | 再起動の中央値（最小〜最大） |
|---|---:|---:|
| ランチャーをクリック → 最初の端末画面とシェルが準備完了 | 4,990 ms（2,960〜6,293） | 3,931 ms（2,078〜6,605） |
| 最初の文字キー → 短いコマンドの応答（コマンドを打つ時間を含む） | 296 ms（165〜624） | 317 ms（100〜415） |
| 同じコマンドの Enter → foot が端末タイトルを更新 | 70 ms（64〜111） | 95 ms（33〜107） |
| 2,000 行を出力するコマンドの Enter → 末尾を foot が解釈 | 429 ms（315〜758） | 403 ms（216〜702） |
| 同じ Enter → 末尾の色を Wayland の Canvas で読み戻し | 620 ms（449〜1,122） | 511 ms（290〜843） |

入力はブラウザの物理キーイベントから Wayland と PTY を通る。最後の行に既知の背景色を付け、出力後のタイトル更新からアニメーションフレームごとに Canvas を読み取る。最後の行が描画面に届いたことを検出するまでを測り、物理ディスプレイの表示遅延は含めない。回線・ホスト負荷・ソフトウェア GPU の影響があるため、localhost の別時刻の値とは直接比較できない。[計測コード](./terminal-input.mjs) · [公開デモ](https://mizchi.github.io/madobe/?backend=odin-gpu&font=fonts/ipaexg.ttf)

```sh
RUNS=5 CHROMIUM=/path/to/chrome node bench.mjs 'https://mizchi.github.io/madobe/?backend=odin-gpu&font=fonts/ipaexg.ttf'
```

### 第 2 回　VM の初期化とキーボード

2026-12-02、Ryzen 7 7700 の WSL2、ヘッドレス Chromium 153.0.8010.12、Odin/WebGPU（SwiftShader）、1600 × 920、localhost。第 1 回の実装と今回の実装を 10 組、AB/BA 交互に起動した。初回は新しいブラウザ、再起動は同じデスクトップでタイルを閉じ、新しい Worker と rootfs で開き直した。クリックからの計測は初回描画とシェル初期化の両方がそろった時点まで。[各試行と入力検証の記録](./benchmarks/2026-12-02-vm-init.json)

| 中央値 | 初回（変更前 → 変更後） | 再起動（変更前 → 変更後） |
|---|---:|---:|
| クリック → 初回描画・シェル初期化 | 1,609 → 1,580 ms | **1,292 → 1,168 ms** |
| カーネル開始 → `uname` 応答 | 477 → 373 ms | 255 → 153 ms |
| Wayland 接続 → foot の初回描画 | 691 → 741 ms | 675 → 715 ms |

再起動は 10 組中 9 組で短縮した。初回は 10 組中 4 組で短縮し、変更後の範囲は 1,170〜4,828 ms。カーネル初期化は短くなったものの、初回起動全体や Wayland 接続後の描画時間の改善は今回の計測では確認できなかった。

ターミナル用 VM は、procfs と PTY をマウントし、ループバックを有効にして、BusyBox の init から `kwbox tty serve` を起動する。これでブラウザはゲスト内のコマンドを実行できる。ディスクの探索、ディストリビューションの選択、ログイン用コンソール、ハードウェアの探索はこの VM の起動経路から外した。Wayland ビューアの準備とゲストの `uname` 応答待ちは並行して進める。[VM 初期化](./vm-init.sh) · [ページの起動処理](./demo.js)

`foot` のライブラリ呼び出しをゲスト内で 5 回測った中央値は、Fontconfig 初期化が 18 ms、Compose テーブル作成が 69 ms、キーマップの読み込みが 75 ms だった。そこでビルド時に Compose のコメントと空白を整理し、456,061 B を 241,392 B にした。引用文字列とルール順を維持し、全 5,145 通りのキー列、出力文字列、出力 keysym の一致を照合した。ゲスト内でも Alpine aarch64 の `xkbcli-compile-compose` 1.8.1 で原本と圧縮後の定義をそれぞれコンパイルし、出力がバイト単位で一致した。別の交互比較（各 6 回）で、テーブル作成の中央値は 75.2 → 64.4 ms。端末は同梱の DejaVu Sans Mono を指定し、起動時の等幅フォント判定も省いた。[イメージ作成](./prepare.py) · [libxkbcommon の Compose API](https://xkbcommon.org/doc/current/group__compose.html)

配信サーバーは unkernel の大きな JS モジュール 2 個と wland の Wasm を、gzip に対応するブラウザへ圧縮して返す。3 ファイルの HTTP 本文は合計 2,006,360 → 578,566 B。ランチャーを押した後の Linux タイル全体では、カーネル、rootfs、JS を含めて 10,157,446 → 8,714,686 B になった。圧縮ファイルはゲストイメージと同じ `npm run prepare:guest` で作成する。[配信サーバー](./serve.py) · [タイルの配信量を測る E2E](./desktop-smoke.mjs)

JS と起動イメージをクリック直後から並行取得する案も、別の 10 組で比較した。この時間帯はホストの負荷が高く、同じ変更前実装の中央値も変わった。初回は 4.43 → 3.81 秒、再起動は 2.62 → 3.03 秒だったため、ファイルの取得順は従来どおりとした。

### 第 1 回　rootfs とソケット待ち

Odin/WebGPU のランチャーを押してから、`foot` の最初の Wayland 描画と対話シェルの初期化が両方完了するまでの中央値は、初回 **2.054 秒 → 1.624 秒**、同じデスクトップで閉じて開き直すと **1.724 秒 → 1.342 秒** になった。初回も再起動も 8 組中 7 組で短縮した。2026-12-02、Ryzen 7 7700、WSL2 x86_64、Chromium 153.0.8010.12、1600 × 920、SwiftShader、localhost で変更前後を交互に計測した。[全 32 起動の記録](./benchmarks/2026-12-02-tuning.json)

| 中央値 | 初回（変更前 → 変更後） | 閉じて再起動（変更前 → 変更後） |
|---|---:|---:|
| クリック → 初回描画・シェル初期化 | 2,054 → 1,624 ms（−21%） | 1,724 → 1,342 ms（−22%） |
| Wayland 接続 → foot の初回描画 | 772 → 689 ms | 790 → 736 ms |
| カーネルと端末用 rootfs の HTTP 本文合計 | 16,806,136 → 7,979,208 B（−53%） | 同じファイルを使う |

初回は毎回ブラウザを新規起動する。再起動ではブラウザを開いたままタイルを閉じ、新しい Worker と rootfs で起動する。クリックと完了通知は親ページの同じ時計で測る。変更後の 8 回の範囲は初回 1,483〜2,134 ms、再起動 1,133〜2,314 ms。配信量は 2 ファイルの本文サイズで、端末の初回描画は Wayland の toplevel commit で判定する。[計測コード](./bench.mjs) · [クリックからの計測](./launch-time.mjs)

- **rootfs を起動イメージに含めた。** 変更前はカーネル起動後に 2 個の tar をゲストに転送・展開し、初回の中央値で 328 ms を使っていた。現在は起動中に Linux が initramfs を展開する。1 CPU・ディスクなしの構成に合わせ、配信用 Wasm から内蔵 initrd、ディスク、SMP パッチを取り出し、カーネルを gzip 圧縮した。内蔵 initrd の中身は用途別のイメージに引き継いだ。[カーネルと initramfs の生成](./boot_image.py)
- **Wayland ソケットを待つ間に PTY を準備する。** 変更前を 1 回トレースすると、ソケット作成から `foot` 起動までは約 115 ms、`FcInit` は約 22 ms だった。コンポジタ起動直後に devpts と BusyBox を準備し、ソケットの再確認間隔を 100 ms から 10 ms に短縮した。[ゲストの起動処理](./guest-init.sh)

## 初期実装の計測記録

2026-12-02、Ryzen 7 7700 の WSL2、ヘッドレス Chromium 153.0.8010.12、1600 × 920。localhost の静的サーバーを使い、Odin/WebGPU は SwiftShader で描画した。各試行は新規ブラウザでデスクトップを開くところから始め、ランチャーで端末を開くまで Linux 用の Wasm とアーカイブを取得しないことを E2E で確認した。下表は各 5 回の中央値。再起動時も Worker と rootfs は毎回作り直す。[全試行の記録](./benchmarks/2026-12-02.json)

| Odin/WebGPU で計測した区間 | 初回 | 同じデスクトップで閉じて再起動 |
|---|---:|---:|
| ランチャーをクリック → シェル初期化・最初の端末画面 | **1,343 ms** | **1,320 ms** |
| ゲストページと JS モジュールの読み込み | 86 ms | 13 ms |
| カーネル作成 → 最初の `uname` の応答 | 446 ms | 319 ms |
| アーカイブの取得とブラウザ側 gzip 解凍（カーネルと並行） | 129 ms | 158 ms |
| rootfs の作成・転送・tar 展開 | 255 ms | 306 ms |
| ビューア初期化 | 13 ms | 6 ms |
| コンテナ起動 → コンポジタの vsock 接続 | 22 ms | 22 ms |
| vsock 接続 → 端末の最初の toplevel commit | 530 ms | 606 ms |

クリックからの全体時間は、初回が 1,317〜1,676 ms、再起動が 1,150〜2,628 ms。シェルの初期化完了は、対話シェルの起動ファイルが送る端末タイトルと Wayland の最初の toplevel commit の両方で判定する。画面の物理表示時刻は含まない。端末単体のページ開始から同じ地点までは初回 1,876 ms、リロード 1,445 ms だった。実際の入力経路は別の E2E で `uname` と `stty size` を実行して確認している。[デスクトップ E2E](./desktop-smoke.mjs)

**解凍位置の比較**では、同じ端末アーカイブを使い、ゲストの BusyBox で gzip 解凍する構成と、ブラウザの `DecompressionStream` で解凍してから tar を渡す構成を各 3 回試した。rootfs 準備の中央値は 519 → 239 ms、ページ開始からシェル初期化までは 1,387 → 1,129 ms。後者を採用した。これは Compose と terminfo を追加する前の比較で、上表は追加後の構成。

**入力と寿命**は Canvas と Odin/WebGPU の両方で確認した。オフラインにして端末でファイルを作り、Notes に入力し、ブラウザをリサイズすると PTY は 19 行 × 66 桁から 22 行 × 77 桁になった。ワークスペースを往復しても端末のファイルとプロセスは残った。タイルを閉じると Worker が終了し、新しく開いた端末にそのファイルはなかった。

## ホスト描画の Linux ターミナル

ローカルのデスクトップ `/desktop/` で「Linux ターミナル」を起動すると、ディスクなしの既定構成ではゲストの PTY に直接つながる。画面はホスト側の Ghostty が描画し、内蔵 Terminal と同じ URL から Wasm を読み込む。この経路の initramfs には `foot`、Wayland リレー、ゲスト用フォントが不要になる。メモリを 256 MiB 以上に設定すると、Node と MoonBit を最初に呼んだときに読み込む。

「システム操作」から一時停止すると、同じタブでゲストのシェルと端末のスクロールバックを復元できる。永続ディスクや起動チェックポイントを選んだ場合と、URL に `terminal=foot` を指定した場合は `foot` で起動する。GUI アプリやタブのセッション保存は「Wayland 端末」から使える。

```sh
# browser-wayland/ で実行
node pty-terminal-smoke.mjs http://127.0.0.1:4173/desktop/
RUNS=8 npm run bench -- 'http://127.0.0.1:4173/desktop/?terminal=foot' \
  'http://127.0.0.1:4173/desktop/'
```

## タイルを閉じてからの再起動

同じデスクトップで Linux タイルを開き直すときは、コンパイル済みのカーネルを再利用する。最初のクリックで取得した `WebAssembly.Module` をデスクトップが 1 個保持し、ビルドしたカーネルの SHA-256 が一致する場合に次の Worker へ渡す。毎回 VM と rootfs は新しくなり、閉じたゲストのプロセスや `/tmp` のファイルは次のタイルに引き継がれない。デスクトップを再読み込みするとこのキャッシュも消える。

WSL2 の同じ Chromium で変更前後を5 回の時間帯に分けて交互に 30 組ずつ測った。表は中央値で、時間にはローカルの HTTP 配信とソフトウェア GPU による描画を含む。

| 操作 | 変更前 | 変更後 |
|---|---:|---:|
| 新規ブラウザでクリック → シェル | 1,300.5 ms | 1,375.5 ms |
| 同じページで開き直し → シェル | 999.5 ms | 948 ms |
| 開き直し時の VM 作成 → `uname` 応答 | 299.5 ms | 254 ms |

開き直しの VM 作成は 30 組中 27 組で短くなり、ペアごとの差の中央値は −43.5 ms。初回はカーネルの取得とコンパイルが必要だった。再起動時にはカーネルの HTTP リクエストが増えず、閉じた Worker が終了することも通し試験で確認する。[計測条件と全測定値](./benchmarks/2026-12-02-compiled-kernel.json) · [起動・終了のテスト](./desktop-smoke.mjs)

この版を GitHub Pages に配信して 5 回の新規 Chromium で実行すると、クリックからシェルまで初回の中央値は 2.41 秒（1.47〜4.61 秒）、同じページで開き直すと 1.83 秒（0.96〜2.29 秒）だった。新規ブラウザでの最初のコマンド応答は 21 ms、2,000 行目の描画は 342 ms が中央値。公開回線での観測値であり、変更前後の比較は上表のローカル交互測定を使う。[公開環境の全試行](./benchmarks/2026-12-02-pages-reopen.json) · [配信した CI](https://github.com/mizchi/madobe/actions/runs/46738038921)

## 最初の wev 試作の実測

2026-12-02、Ryzen 7 7700、x86_64 WSL2、ヘッドレス Chromium 153.0.8010.12。localhost の静的 HTTP 配信で、毎回ブラウザを新規起動し、HTTP キャッシュとゲストのスナップショットを使わずに 5 回測った。初めてインターネットから取得する時間は回線に依存する。

| 指標 | 結果 |
|---|---|
| ゲスト | `Linux 7.3.4+ aarch64`、1 CPU、ゲストメモリ 96 MiB。ブラウザ全体の使用量は未計測 |
| コンテナ | 内側の PID 1、hostname `wayland-demo`、外側と異なる PID・mount namespace ID を毎回確認 |
| 配信量 | 18 リクエスト、HTTP 本文合計 約 15.13 MiB。カーネル＋initramfs が 12,692,003 B、コンテナ用アーカイブが約 999 KB |
| 最初の画面更新 | ナビゲーション開始からゲストの最初の surface commit まで 661 / 681 / 800 / 675 / 668 ms、中央値 **675 ms** |
| 描画 | 毎回 640 × 480 の Canvas からゲストが描いた 2 色を読み戻した |
| 入力 | 起動後にブラウザをオフラインにし、左クリックの押下・解放と `a`〜`k` のゲスト到達を確認。各回 10 キーで計測した DOM keydown → ゲストの文字ログ反映の中央値は 13〜14 ms |

依存とゲストアーカイブを作り直した後の追加 1 回も通過した。初回更新は 1,208 ms、キー入力の中央値は 11 ms だった。入力の値はゲストのイベント出力がページに戻るまでの時間。連続再描画の FPS やディスプレイに画素が出るまでの遅延は別途測る。[計測スクリプト](./smoke.mjs)

## 次の検証

- Wayland 接続から初回描画までに、foot がキーバインドとキーコードを照合する時間を測る。初回描画と最初のキー入力の両方を測り、どちらが短くなったかを確認する。
- 長い出力をスクロールさせ、表示面積ごとのフレーム間隔とブラウザ全体のメモリ使用量を測る。比較候補はページ側コンポジタがゲストの共有バッファを読む経路。[unkernel の GUI デモ](https://github.com/pithings/unkernel)
- 現在の端末フォントは欧文向け。日本語フォント、IME、ゲストの AT-SPI は別途検証する。


## Linux からブラウザの HTTP 配信に接続する

[`?net=fetch` の端末](https://mizchi.github.io/madobe/?net=fetch) で `wget -qO- http://madobe.test/boot-revisions.json` を実行すると、そのデモに配信されたゲストイメージのハッシュが表示される。`net=fetch&handoff=1` では、同じシェルを移行した後にも接続できる。登録先の URL へのリクエストにはブラウザの Fetch と CORS が適用される。

`createKernel({net:{routes:{"madobe.test":"https://example.com/files/"}}})` は Odin の Ethernet、ARP、IPv4、ICMP、DHCP、DNS、TCP を起動する。ゲストの DHCP クライアントは `10.0.2.15/24` を取得し、`10.0.2.2` がゲートウェイ、`10.0.2.3` が DNS になる。登録名の HTTP GET と HEAD を処理し、受信ウィンドウに合わせて本文を分割する。生の Ethernet を使う場合は `net:{mac,attach(device),send(frame),close()}` を渡し、受信フレームを `device.receiveFrame(frame)` に渡す。外部 TCP/UDP は Wisp v1 リレーを指定して利用できる。Tailscale は今後の対象。[ネットワーク実装](./odin-net/) · [上流のデバイス ABI](https://github.com/pithings/unkernel/blob/3ef745b6d1bbe3c0af1f96cb0ed5591bf7ea2d56/kernel/patches/linux/wasm-kwnet-an-Ethernet-device-backed-by-the-JavaScri.patch)

実 Linux 2 台で ping と 1,048,613 バイトの転送を行い、クライアントを Odin → unkernel → Odin と移行して全回で同じ SHA-256 を確認した。ゲートウェイでは実際の `udhcpc`、`nslookup`、`wget` を実行し、2,990,663 バイトの配信物とブラウザで取得した原本を照合する。移行前には処理中のゲートウェイ接続を閉じる必要がある。[仮想 LAN の試験](./ethernet-smoke.mjs) · [ゲートウェイの試験](./gateway-smoke.mjs)


## Linux のフレームバッファと evdev

[`?display=fb&handoff=1` のデモ](https://mizchi.github.io/madobe/?display=fb&handoff=1) を開き、Linux タイルの画面をクリックする。ポインターまたは矢印キーで印を動かし、クリックまたはスペースで色を切り替える。ゲストの AArch64 Odin プログラムが `/dev/fb0` を mmap し、`/dev/input/event0〜2` からキーボード・相対マウス・絶対座標タブレットのイベントを読む。通常の Wayland 端末はこのデモ専用の約 3.3 KB の initramfs を取得しない。[ゲストプログラム](./odin-fb/main.odin)

`createKernel({display:{width:320,height:192,dpi:96}})` は Linux の kwfb と kwinput を有効にする。`await vm.readFrame()` は RGBA のコピーを返し、`vm.evdev.key()`、`move()`、`moveTo()` が実際の evdev デバイスに入力する。Odin ホストで XRGB8888 の変換、入力リング、SYN_REPORT、押下キーの解放を処理する。スナップショットはフレームバッファのアドレス・モード、未読イベントと押下キーを保存し、復元先のホストでキーを解放する。実 Linux の同じプロセスを Odin → unkernel → Odin と移行し、各段階で入力後の画素値と画面サイズを照合する。[デバイス試験](./framebuffer-smoke.mjs) · [公開画面と同じ操作の試験](./framebuffer-ui-smoke.mjs)

## Linux のサウンドカードを Odin で動かす

`?sound=1` で Linux タイルを開き、「テスト音を再生」を押すと、ゲストの Odin バイナリが `/dev/dsp` に書いた 500 Hz のステレオ音を Web Audio で再生する。端末からは `/madobe-pcm play8`（8 kHz、モノラル）と `/madobe-pcm play16`（16 kHz、ステレオ）も使える。音声デバイスを使うときだけ 2.7 kB のホスト Wasm と 3.5 kB のゲスト層を読み込む。[音声とホスト引き継ぎのデモ](https://mizchi.github.io/madobe/?sound=1&handoff=1) · [ゲストの再生・録音](./odin-pcm/main.odin)

`createKernel({sound:{onChunk,onState}, soundIn:{read,onState}})` で再生先と録音元を指定する。U8 / S16_LE、モノラル / ステレオ、ゲストの入出力メモリと OSS / ALSA の状態遷移を Odin が扱う。録音はアプリが渡したサンプルを使い、`soundIn:true` は無音を返す。共有メモリ環境では両方に `onRing` を指定でき、上流の AudioWorklet 用の読み書き器をそのまま使える。デモの録音デバイスは無効。[ホスト実装](./odin-sound/sound.odin) · [上流の Linux ドライバ ABI](https://github.com/pithings/unkernel/blob/3ef745b6d1bbe3c0af1f96cb0ed5591bf7ea2d56/kernel/patches/linux/wasm-kwsnd-ALSA-playback-and-capture-with-the-JavaSc.patch)

同じ Linux プロセスがサウンドカードを開いたまま Odin → unkernel → Odin へ移行した。各ホストで 4,096 フレームの左右の PCM が一致した。U8 と S16 の録音は既知の振幅をゲストが読み取った。上流のリング読み書き器では累計 256 KiB を超える再生、折り返しと録音を検証した。ブラウザ試験ではボタン入力から実際の Web Audio 出力ノードに渡った左右のサンプルまで照合する。[ゲストとの相互運用試験](./sound-smoke.mjs) · [ブラウザの再生試験](./sound-ui-smoke.mjs)


## Wisp 経由で Linux の TCP と UDP を使う

デスクトップ URL に `net=wisp` と `relay` を付ける。たとえば `?net=wisp&relay=wss%3A%2F%2Frelay.example%2Fwisp%2F` の中継先を自分のサーバーに置き換える。ゲストの DNS は名前に `198.18.0.0/15` の仮アドレスを割り当て、Wisp CONNECT で元の名前を送り、中継先が名前解決する。TCP 接続と UDP データグラムは同じ WebSocket を共有する。登録済みの HTTP ルートはブラウザの fetch を使う。中継先の指定がない通常の起動では外部 WebSocket 接続は発生しない。[Wisp v1 の仕様](https://github.com/MercuryWorkshop/wisp-protocol/blob/v1/protocol.md) · [Odin のワイヤ形式](./odin-net/wisp.odin)

API は `createKernel({net:{kind:"net",backend:{kind:"wisp",servers:["wss://relay.example/wisp/"]}}})`。ゲストが TLS を終端し、リレーはバイト列を運ぶ。リレーからの送信許可と Linux の TCP ウィンドウを結び、保留データ量に上限を設ける。UDP は IPv4 フラグメントを再構成し、返りのデータグラムを MTU に合わせて分割する。Wisp v1 の TCP ではゲストの FIN だけをリレー先へ伝える操作がない。スナップショットは通信が落ち着いてから取得する。Odin 間の復元では DNS の仮アドレスも保存する。[TCP とフロー制御](./odin-net/tcp.odin) · [UDP と IPv4 の再構成](./odin-net/udp.odin)

実 Linux の BusyBox wget がローカルの TLS サーバーから 262,163 バイトを取り、TCP の往復とともに SHA-256 が一致する。Wisp の送信許可を 1 パケットずつに制限して試験する。別の AArch64 ELF は 0・1・1,472・1,473・8,193・65,003 バイトを UDP で送り、全サイズで返りの境界と中身を照合する。手元の WSL2 では大きなデータグラムをテスト中継先で折り返し、Linux CI は全サイズを OS の UDP ソケットまで転送する。[ゲストを使う試験](./wisp-smoke.mjs)
