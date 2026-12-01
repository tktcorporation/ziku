# @tktco/ziku

## 2.2.2

### Patch Changes

- [#118](https://github.com/tktcorporation/ziku/pull/118) [`aa1a521`](https://github.com/tktcorporation/ziku/commit/aa1a521937a73c9bca1d62ee075d6d5e81548f73) Thanks [@tktcorporation](https://github.com/tktcorporation)! - GitHub への通信（GitHub API の呼び出しと、テンプレートの tarball ダウンロード）が環境変数のプロキシ設定（`HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`）に従うようにした。Node の組み込み `fetch` はこれらを読まないため、外向きの通信をプロキシ経由に限る環境では、要求が届かずに失敗していた。GitHub の認証情報をプロキシが付ける環境では、プロキシを迂回した要求が未認証として扱われ、1 時間 60 回の上限に当たっていた。
  
  プロキシの値を URL として解釈できない（`127.0.0.1:3128` のようにスキームが無い等）ときは、不正な値を持つ変数を名指しした警告を 1 回出し、直接接続のまま続ける。GitHub API の呼び出しでプロキシが接続を断ったとき（407 / 403 / 502 等）は、ziku の不具合としてではなく、プロキシの認証や許可する宛先の見直しとして案内する。プロキシの環境変数が無い環境の挙動は変わらない。

## 2.2.1

### Patch Changes

- [#115](https://github.com/tktcorporation/ziku/pull/115) [`185a82a`](https://github.com/tktcorporation/ziku/commit/185a82a5783ade788cc65d88c59d4bb5769d9e0d) Thanks [@tktcorporation](https://github.com/tktcorporation)! - `ziku aggregate` のレート制限ゲートは、記録された resetAt が既に過去で、かつ観測済みのより新しいウィンドウより古いと判定できる場合、それを陳腐化した検知とみなしてクリアしていた。ただし新しいウィンドウの観測自体が残量ゼロ（補充直後に別の並行リクエストで即座に使い切られた等、GitHub は成功レスポンスで残量ゼロを返しうる）なら、ウィンドウが新しいというだけでクリアしてはいけない。現在のクォータが実際に枯渇していることを示す直接の証拠を無視して問い合わせを再開し、再びレート制限のバーストを起こしうるため。新しい観測が実際に枠を残している場合に限ってクリアするようにした。

## 2.2.0

### Minor Changes

- [#112](https://github.com/tktcorporation/ziku/pull/112) [`1b4eae0`](https://github.com/tktcorporation/ziku/commit/1b4eae0313a450d691e55bfe4c4bffedd850fa8c) Thanks [@tktcorporation](https://github.com/tktcorporation)! - `ziku aggregate` が既定で候補を「直近90日以内に push されたリポジトリ」かつ「先頭30件」に絞って問い合わせるようになった。未認証 GitHub API は 60 req/hour のレート制限があり、owner 配下を無条件に全量列挙すると、候補ごとの後続処理（lock.json 取得・commit SHA 解決・内容ダウンロード）に入る前にクォータを使い切っていた。絞り込みは `--recent-days` / `--max-candidates` で変更できる。
  
  `AggregateSummary`（JSON レポートのスキーマ）に必須フィールド `candidatesScanned`（実際に問い合わせた候補数）が増えた。JSON レポートを下流のツール・エージェントが消費する前提のコマンドであるため、これ以前のスキーマで検証していた消費側は追随が必要。
  
  絞り込み後もレート制限に達した場合、それ以降の候補は個別に問い合わせず `skipped` へ理由付きでまとめて記録するようになった（以前は残り候補へ律儀に問い合わせ続け、同じレート制限応答を受け取るだけの無駄なリクエストを送っていた）。

### Patch Changes

- [#112](https://github.com/tktcorporation/ziku/pull/112) [`1b4eae0`](https://github.com/tktcorporation/ziku/commit/1b4eae0313a450d691e55bfe4c4bffedd850fa8c) Thanks [@tktcorporation](https://github.com/tktcorporation)! - `ziku aggregate` の候補ごとの commit SHA 解決（`resolveCandidateRef`）・テンプレート固定リビジョンの検証（`checkPinnedRef`）・lock.json 取得（`fetchRepoTextFile`）・リポジトリ正規名解決（`getRepoIdentity`）・`--since` 指定時のコミット日時取得（`getLastCommitDate`）が、GitHub のレート制限（429、コアクォータ超過の 403、または secondary rate limit を示す 403）を汎用的な失敗と区別せずに扱っていたため、レート制限を検知しても owner 横断のスキャン全体で共有するレート制限ゲートを立てず、残りの候補へ問い合わせを送り続けていた。いずれも候補・ファイルをまたいで並行に呼ばれ、secondary rate limit を誘発しやすい経路。レート制限を専用の種別として分類し、検知した時点でゲートを立てて以降の候補への問い合わせを止めるようにした。secondary rate limit の 403 は `x-ratelimit-remaining` / `retry-after` ヘッダーを付けずに返ることがあるため、ヘッダーで判定できない場合はレスポンス本文の案内文も確認する。`--since` 指定時、観測残量のリフレッシュ呼び出し自体がレート制限（403/429）を検知した場合も、成功レスポンスで残量ゼロを申告した場合もゲートを立てる。対象候補が pendingPush/conflicts を持たない場合は動的ブレーキの判定を一度も通らないため、このリフレッシュでの検知が唯一の伝播経路になる。
  
  候補数の事前絞り込みが使う「候補 1 件あたりの想定リクエスト数」に、テンプレートがリネーム・移管された後も lock.json が旧名を記録している利用リポジトリの正規名解決（候補ごとに異なる旧名を持つ場合、候補の数だけ発生しうる）を追加した（7 → 8）。見積もりが実際の消費より少ないと、レート制限の残量から安全と判断した候補数が実際にはまかなえず、処理の途中でクォータを使い切る。
  
  観測残量のマージ（`mergeObservedRateLimit`）は、resetAt が異なれば「ウィンドウが変わった」とみなして新しい観測値を無条件に採用していたため、リセット直後の並行リクエストで、新ウィンドウ（補充済み）の応答が先に届いて採用された後に旧ウィンドウ（枯渇寸前）への遅延応答が届くと、有効な新ウィンドウの観測を陳腐化した旧ウィンドウの値で上書きしてしまっていた。両方の resetAt が分かっており、かつ新しい観測が既存より古いウィンドウのものだと判定できる場合は棄却するようにした。
  
  実際に 403/429 を受け取ったとき、または成功レスポンスで残量ゼロを申告されたときにゲートを立てる箇所（`tryGitHubGated`・`resolveCandidateRef`・`checkPinnedRef`・差分処理フェーズの分類失敗・`--since` のクォータリフレッシュ）も同じ理由で見直した。失敗/観測の resetAt が既に過去（=リセット済み）で、かつ観測済みのより新しいウィンドウより古いと判定できる場合、遅延到着した陳腐化済みの結果とみなしてゲートを立てないようにした（ゲートを立てないだけで、その候補自身の処理結果は変わらない。後続の候補も影響を受けない）。判定を共通ヘルパーへ寄せ、同じ基準で判定する。「resetAt が既に過去」を要求するのは、retry-after 付きの secondary rate limit の resetAt（今 + retry-after 秒という短い未来時刻）を、無関係なコアクォータの観測値と比べて誤って陳腐化扱いしないため。差分処理フェーズの分類失敗は、giget 経由の失敗が resetAt を持たないため実際には到達しない防御的な分岐。`--since` のクォータリフレッシュは応答を await した直後に使うが、`concurrency > 1` ではこのリフレッシュ自体が複数候補にまたがって並行に発行されうるため、待つだけでは遅延到着を防げない。
  
  旧ウィンドウの 403 が「まだ何も観測していない」時点で先に完了すると、その時点では比較対象が無く陳腐化と判定できないため、ゲートは（当時の情報としては正しく）立ってしまう。その後、別のレスポンスで新ウィンドウの補充が観測されても、ゲート自身は誰も再確認しない限り立ったままになり、実際には枠が補充されているのに残りの候補が永久にスキップされ続けてしまう。ゲートを短絡チェックする箇所すべてで、読み取り時にも同じ陳腐化判定を適用し、古いと判明したゲートはその場でクリアして問い合わせを再開するようにした。

- [#109](https://github.com/tktcorporation/ziku/pull/109) [`45e2e1d`](https://github.com/tktcorporation/ziku/commit/45e2e1d2f6f4141f7101a6465bdc8d269b98d12a) Thanks [@tktcorporation](https://github.com/tktcorporation)! - 依存を更新する。ランタイム依存では `diff` を 9.0.0 へ上げた。unified diff の生成 (`createPatch`) と語単位ハイライト (`diffWords`) の出力は変わらない。

- [#111](https://github.com/tktcorporation/ziku/pull/111) [`b0fde35`](https://github.com/tktcorporation/ziku/commit/b0fde353490c6c547f1dba086498f341b665e1da) Thanks [@tktcorporation](https://github.com/tktcorporation)! - ランタイム依存の zod を 4.5.4 へ更新する。zod は成果物にバンドルされず外部依存として解決されるため、ziku を install した利用者が引く zod のバージョンが変わる。

## 2.1.0

### Minor Changes

- [#107](https://github.com/tktcorporation/ziku/pull/107) [`9622e69`](https://github.com/tktcorporation/ziku/commit/9622e69c89ebdd7a63deb685a827b7ea9257e814) Thanks [@tktcorporation](https://github.com/tktcorporation)! - 依存パッケージを更新し、既知の脆弱性 15 件を解消する。あわせて動作要件を Node.js 22 以上に引き上げる

  `@octokit/rest` が引く `content-type` 3.x が Node 22 以上を、`@clack/prompts` 1.3.0 以降が Node 20.12 以上を要求するため、これまでの `>=20.0.0` を満たせなくなった。Node 20 は 2026 年 4 月に EOL を迎えているため、依存を古い版に据え置くのではなく要件側を引き上げる。Node 20 / 21 では動作しなくなる。

## 2.0.2

### Patch Changes

- [#102](https://github.com/tktcorporation/ziku/pull/102) [`6991251`](https://github.com/tktcorporation/ziku/commit/6991251767f90674677f9f033ee45fdd9da1ed48) Thanks [@tktcorporation](https://github.com/tktcorporation)! - GitHub REST API で参照を引けなかったとき、`git ls-remote` で引き直すようにした。

  未認証の REST API は IP あたり 60 req/h で、共有 IP から実行する環境ではこの枠が他の利用者と混ざって枯れる。枠が尽きると既定ブランチ名を引けず、テンプレートの取得そのものが始まらない。git のプロトコルはこの枠を消費しないため、参照を引くだけの用途は git 側で足りる。

  - 既定ブランチ名（`git ls-remote --symref <url> HEAD`）と、ブランチ / タグが指すコミット SHA（`git ls-remote <url> <ref>`）の 2 か所が対象。テンプレート本体の取得はレート制限の対象外のエンドポイントを使うため変更しない。
  - git へ倒すのは、待てば直る失敗（レート制限・接続断・5xx）のときだけ。トークン拒否（401）は人がトークンを直すまで解消しないため倒さず、権限の切れたトークンのまま同期が進むのを防ぐ。git でも引けなかった場合は API 側の失敗理由をそのまま返す。
  - 倒したときは切り替えた事実と API 側の理由を stderr へ出す。API が使えない状態は `push` の PR 作成など git で代われない操作で失敗として現れるため、取得だけ通って原因が見えない状態にしない。
  - 同名のブランチとタグがある場合はブランチを採り、注釈付きタグはタグオブジェクトではなく指しているコミットの SHA を返す（GitHub の `/repos/{owner}/{repo}/commits/{ref}` と同じ結果になる）。

## 2.0.1

### Patch Changes

- [#100](https://github.com/tktcorporation/ziku/pull/100) [`d72b5a8`](https://github.com/tktcorporation/ziku/commit/d72b5a859e251919fd4c9266e949534b9d1d6573) Thanks [@tktcorporation](https://github.com/tktcorporation)! - `GITHUB_TOKEN` / `GH_TOKEN` に GitHub トークンの形をしていない値が入っている場合、その値を無視して未認証で続行するようにした。

  トークン以外の定型値（サンドボックス実行環境が `GITHUB_TOKEN` に置くプレースホルダ等）をそのまま Authorization ヘッダに載せると GitHub は 401 を返し、ziku は 401 を「人がトークンを直すまで解消しない失敗」として扱うため、未認証なら取得できる public テンプレートの取得まで中断していた。

  - 判定は接頭辞（`ghp_` / `gho_` / `ghu_` / `ghs_` / `ghr_` / `github_pat_`）と接頭辞導入前の 40 桁 16 進数で行う。使えるトークンかどうかは GitHub の 401 に委ね、ここでは「トークンかどうか」だけを見る。
  - 無視した場合は変数名を添えた警告を出す（1 コマンドの実行につき変数ごとに 1 回）。黙って未認証へ倒すと、private リポジトリでは 404 という無関係な症状に化けるため。警告は stderr へ出すので、`aggregate --json` の stdout は機械可読なまま保たれる。
  - 同じ判定を `gh auth token` の出力にも適用する。GitHub Actions が `GITHUB_TOKEN` に入れる `ghs_` から始まる installation token も受け付ける。

## 2.0.0

### Major Changes

- [#96](https://github.com/tktcorporation/ziku/pull/96) [`15a73fa`](https://github.com/tktcorporation/ziku/commit/15a73fa97d4da9f7889a47b9cd98f5503c85e9bc) Thanks [@tktcorporation](https://github.com/tktcorporation)! - `.ziku/lock.json` のスキーマと、コマンド間で揃っていなかったフラグの意味を変える。既存の lock は書き直しが必要になる。

  - 同期状態を `pending` / `synced` / `merging` の判別 union で表す。テンプレートの取得元も `github` / `local` と参照（branch / tag / commit）に構造化する。「同期済みだがベースが無い」「マージ中だがコンフリクトが空」といった、実際には起こりえない組み合わせを lock が保持できない。
  - `--force` は破壊的な操作の確認を省く意味に、`--yes` は対話プロンプトの既定を採る意味に統一する。どちらもコマンドをまたいで同じ意味を持つ。
  - 既定ブランチを引けなくても、コマンドは lock に控えた値で動き続ける。GitHub への一時的な問い合わせ失敗が、全コマンドの停止につながらない。

### Minor Changes

- [#95](https://github.com/tktcorporation/ziku/pull/95) [`4ddfbfb`](https://github.com/tktcorporation/ziku/commit/4ddfbfb3bdc5f09ccb22a76acf4cc0a8c141b138) Thanks [@tktcorporation](https://github.com/tktcorporation)! - `ziku aggregate` を追加した。テンプレートリポジトリで実行すると、GitHub 上で owner 配下のリポジトリを列挙してそのテンプレートの利用リポジトリを特定し、各リポジトリの未同期差分（テンプレートへ未還元 / テンプレートから未配布 / 双方が変更）を横断的に棚卸しする。

  - `--json` で JSON レポートを stdout へ出力、`--out=<path>` でファイルへ書き出す。既定は人間向けの要約表示で、リポジトリごとの件数・ファイルパス・スキップ理由を表示する。
  - `--owner` で探索先の owner を、`--since` で「この日時以降に変更があったリポジトリだけ」に絞り込める（`--since` は日付のみ・オフセット付き ISO 8601 のいずれも受け付け、UTC に正規化する）。
  - `--include-archived` でアーカイブ済みリポジトリも対象に含められる。`--concurrency` で並列処理数を調整できる。
  - 読み取り専用コマンドであり、対象リポジトリの状態を変更したりテンプレートへの統合（push）を行ったりはしない。出力した JSON レポートを後段のエージェントやオペレーターが読み、テンプレートへの反映は別途行う。
  - `.ziku/lock.json` の取得とリポジトリ内容のダウンロードを同じ commit SHA に固定する。スキャン中に対象リポジトリで `ziku pull` が並行して走っても、新しいファイルと古い `baseHashes` を突き合わせて実在しない conflict/pending を報告することがない。
  - `--since` で利用リポジトリ全件が除外された場合の件数を `summary.excludedBySince` に載せ、既定出力・JSON レポートの双方で「テンプレートを使っているリポジトリが無い」と誤読されないようにした。
  - テンプレートリポジトリがリネーム・移管された後も、利用リポジトリの `.ziku/lock.json` に残った旧名を GitHub のリダイレクト経由で正規名へ解決し、対象として拾う。正規名の解決が判定不能な失敗（レート制限・認証エラー等）に終わった場合は `skipped` に理由付きで残し、取りこぼしを黙って報告から消さない。
  - `pull` の衝突が未解決のリポジトリと、テンプレートの別リビジョンに固定しているリポジトリは比較対象から外し、理由を `skipped` に残す。前者は中間状態が統合対象に上がり、後者は追随していないだけの差分が未同期として並ぶため。
  - commit SHA の解決 URL で owner / repo / ref をエスケープする。git のブランチ名は `#` を許すため、素のまま差し込むとフラグメント以降が切り落とされて別のコミットを指すか 404 になる。`/` はこのエンドポイントが受け付ける区切りとして残す。

- [#96](https://github.com/tktcorporation/ziku/pull/96) [`15a73fa`](https://github.com/tktcorporation/ziku/commit/15a73fa97d4da9f7889a47b9cd98f5503c85e9bc) Thanks [@tktcorporation](https://github.com/tktcorporation)! - 同期でこれまで扱えなかった内容と操作に対応する。

  **扱える内容が増える**

  - 改行コード・BOM・バイナリファイルを、内容を壊さずに同期する。
  - `.ziku/ziku.jsonc` のマージが、コメントと `$schema` を保持する。
  - glob で追跡したパターンが、`push` でテンプレートへ伝播する。
  - 非公開テンプレートを、認証付きで取得できる。

  **操作が増える**

  - `ziku setup` に `--yes` (`-y`) を追加する。
  - `ziku push --yes` がファイル選択のプロンプトを省き、既定の選択で送る。
  - 対話メニューから `track` を選べる。

  **確認と保護が増える**

  - `ziku setup --remote` は、設定済みのテンプレートを規定パターンで置き換える前に検証する。
  - ベースを取得できないコンフリクトでも、`ziku pull` は解決の判断を利用者に残す。
  - テンプレートが `.ziku/ziku.jsonc` を削除しても、`pull` は同期ベースを保つ。次の `push` が設定ファイルを復活させる PR を立てない。

### Patch Changes

- [#96](https://github.com/tktcorporation/ziku/pull/96) [`15a73fa`](https://github.com/tktcorporation/ziku/commit/15a73fa97d4da9f7889a47b9cd98f5503c85e9bc) Thanks [@tktcorporation](https://github.com/tktcorporation)! - 同期の 3 点（同期ベース・ローカル・テンプレート）が実態とずれる不具合を修正する。

  **データが消える / 巻き戻る**

  - `pull` が gitignore されたファイルを上書きしていた。マシン固有の設定や資格情報が消える。
  - `push` が、送っていないファイルまで同期ベースを進めていた。テンプレートの更新が失われ、次の `push` がそれを巻き戻す。
  - `pull --continue` が、自動マージできなかったファイルを完了扱いにしてテンプレートの変更を捨てていた。
  - `init --dirs` で選ばなかったディレクトリの既存ファイルが、次の `pull` で上書きされていた。
  - `--force` が、テンプレート側の削除とローカルの編集が重なったファイルを確認なく削除していた。

  **同期が二度と通らなくなる**

  - `pull` の再実行でコンフリクトマーカーが入れ子になり、`push` が通らなくなっていた。
  - Markdown の setext 見出しをコンフリクトマーカーと誤検出し、`pull --continue` が通らなくなっていた。

  **コマンドが成立しない**

  - 認証ユーザーがテンプレートリポジトリの所有者だと、`push` と `setup --remote` が必ず失敗していた。案内文も、対象リポジトリ自身のリネームか削除を促していた。
  - `push --yes` が、非対話環境で入力待ちのまま止まっていた。
  - 一時的な通信エラーで、全コマンドが使えなくなっていた。

  **壊れた内容がそのまま流れる**

  - `.ziku/ziku.jsonc` の構文検証が働いておらず、壊れた JSON がクリーンマージとして確定していた。
  - バイナリが U+FFFD に潰れ、内容の違うファイルが同じハッシュになっていた。
  - テンプレート設定の読み取り失敗が「パターン無し」に潰れ、走査範囲が黙って空になっていた。
  - ネストした `.gitignore` の規則が、git と違う範囲で適用されていた。深い階層・行頭と行末の空白・リポジトリをまたぐ否定規則で、git が無視するファイルが同期対象に入っていた。

  **表示と実際が食い違う**

  - `push --dry-run` のプレビューと、実際に送る集合が食い違っていた。
  - PR のタイトルと本文が選択集合から作られ、自動更新した README が PR に載るのに本文へ出なかった。
  - 未追跡の検出が gitignore を再計算しており、`track` しても同期されないパターンが残っていた。
  - `.ziku/lock.json` を未追跡として報告し、`ziku track` を勧めていた。
  - 全角文字や TAB を含むパスで、サマリの桁が揃っていなかった。

  **取得先がずれる**

  - `source.ref` が無視され、既定ブランチが `main` に固定されていた。
  - 同期ベースのハッシュとコミット SHA が、別のツリーを指しうる形で記録されていた。

## 1.6.0

### Minor Changes

- [#93](https://github.com/tktcorporation/ziku/pull/93) [`ae90cac`](https://github.com/tktcorporation/ziku/commit/ae90cac8e6f8747222e245d5948f1e662222ff08) Thanks [@tktcorporation](https://github.com/tktcorporation)! - `ziku pull` / `ziku init` / `ziku track` に `--dryRun` (`-n`) オプションを追加した。実際にファイルを書き込む前に、何が変更されるかをプレビューできる。

  `ziku push` には既に `--dryRun` があったが、ファイルを実際に書き換える他のコマンドには同等のプレビュー手段がなかった。特に `pull` はテンプレート側の削除をローカルへ反映したり 3-way マージで既存ファイルを上書きしたりするため、実行前に内容を確認したいニーズがある。

  - `ziku pull --dryRun`: 自動更新・新規追加・削除候補・`ziku.jsonc` の union マージ内容を表示する。コンフリクトは実際と同じ auto-merge を試すが、結果はディスクへ書き込まない（未解決のまま残るファイルまでプレビューできる）。ファイルの書き込みや `.ziku/lock.json` の更新は行わない。
  - `ziku init --dryRun`: どのファイルが作成/上書きされるかを表示する。上書き戦略の判定（`prompt` 戦略の確認を含む）は通常どおり行うが、実際のファイル・`.ziku/ziku.jsonc`・`.ziku/lock.json` への書き込みは行わない。
  - `ziku track --dryRun`: `.ziku/ziku.jsonc` に追加されるパターンを表示するが、ファイルは書き込まない。

### Patch Changes

- [#91](https://github.com/tktcorporation/ziku/pull/91) [`6ad98a8`](https://github.com/tktcorporation/ziku/commit/6ad98a8704fa2cc745dd812173e916179c0c9d05) Thanks [@tktcorporation](https://github.com/tktcorporation)! - `ziku push --files=<path>` でファイル本体だけを指定すると、事前に `ziku track` 済みの include パターンが `.ziku/ziku.jsonc` の除外により push 候補から漏れる不具合を修正した。

  これまで `ziku track <path>` → `ziku push --files=<path>` の順で操作すると、ファイル本体はテンプレートに反映される一方、`.ziku/ziku.jsonc` は `--files` に含めていないため push 対象から漏れていた。ファイルは実在するのに include パターンがテンプレートへ伝わらず、他プロジェクトの `ziku pull` がそのファイルを一切検出できなくなっていた（[#90](https://github.com/tktcorporation/ziku/issues/90)）。

  - push されるファイルに対応する include パターンが `.ziku/ziku.jsonc` の未選択により漏れる場合、テンプレートの `.ziku/ziku.jsonc` へ関連パターンだけを自動的に同梱するようにした。無関係なローカル限定パターンまで一緒にテンプレートへ漏らすことはない。
  - `--dryRun` のプレビューでも、実 push で自動同梱される旨を事前に警告する。

## 1.5.0

### Minor Changes

- [#79](https://github.com/tktcorporation/ziku/pull/79) [`de7242f`](https://github.com/tktcorporation/ziku/commit/de7242fc81a2b82680ead42601e5ddf8bc2a1960) Thanks [@tktcorporation](https://github.com/tktcorporation)! - `ziku.jsonc`（include/exclude パターン定義）自体を双方向同期の対象にした。

  これまで `ziku track` でローカルの `ziku.jsonc` にパターンを追加して `ziku push` しても、`ziku.jsonc` 自体は同期対象に含まれず、テンプレートの `ziku.jsonc` にパターンが伝播しなかった。その結果、新しく追跡対象にしたファイルがテンプレートに物理的にはコピーされても、テンプレートの `ziku.jsonc` がパターンを知らないため、他プロジェクトの `init` / `pull` でそのファイルが取り込まれない「孤児化」が発生していた。パターン同期が pull の片方向（テンプレ → ローカルの加法マージ）にしか存在しなかったのが原因。

  `.ziku/ziku.jsonc` を「他の追跡ファイルと同じ 1 ファイル」として push / pull / status の差分検出（hashFiles / classify）に含めることで、ローカルで追加したパターンが push でテンプレートへ、テンプレートの追加が pull でローカルへ、双方向に同期されるようにした。

  `ziku.jsonc` の衝突（双方が編集）は、JSON が壊れる汎用テキスト diff3 ではなく、include/exclude を集合として扱う要素レベルの **加法マージ（和集合）** で解決する。ローカルの追加もテンプレートのパターンも失わず、いかなるパターンも削除しないため、テンプレートを壊さない。トレードオフとして、パターンの「削除」は自動伝播しない（各 `ziku.jsonc` を明示的に編集する必要がある）。

  `init` 時は、テンプレートのパターンの部分集合だけを選んで導入できる仕様を壊さないよう、`ziku.jsonc` のベースハッシュをローカル（書き出した部分集合）側で記録する。

### Patch Changes

- [#86](https://github.com/tktcorporation/ziku/pull/86) [`c813200`](https://github.com/tktcorporation/ziku/commit/c81320014cfbc6541ef748c1333a3f6deb73e5cf) Thanks [@tktcorporation](https://github.com/tktcorporation)! - `ziku push --dryRun` のプレビューが `--files` を反映しない不具合を修正した。

  これまで dry-run の「Files that would be pushed」は `--files` で絞る前の全候補を表示しており、実 push（`--files` で正しく絞られる）とプレビューが食い違っていた。スコープの事前確認が機能せず、誤 push の温床になっていた。

  - dry-run プレビューでも実 push と同じフィルタ規則を適用し、**実際に push される集合**を表示するようにした（`--files` 指定・未解決の衝突の除外・削除の既定除外）。
  - `--files` 指定時は存在しないパスを `Files not found` として警告し、絞り込み後の集合を表示する。
  - `--files` で未解決の衝突を明示指定した場合は、実 push が中断することを dry-run でも予告する。

- [#88](https://github.com/tktcorporation/ziku/pull/88) [`8ffe097`](https://github.com/tktcorporation/ziku/commit/8ffe097aed4f13483d5249b8f718413d58a3d43e) Thanks [@tktcorporation](https://github.com/tktcorporation)! - 非 TTY 環境（パイプ・ログリダイレクト・`--yes` での非対話実行）でスピナーが大量の制御文字を出力する不具合を修正した。

  `@clack/prompts` のスピナーは `process.env.CI === "true"` のときだけアニメーション描画を抑制するため、CI 環境変数が無いままパイプへ出力すると、フレーム（`◒◐◓◑` + CR）を 80ms 間隔で書き続け、数百行分の制御文字でログを埋めていた。

  `process.stdout.isTTY` で分岐し、非 TTY では開始メッセージを 1 行だけ出力する（失敗時のみ失敗行を追加）ようにした。TTY 環境でのアニメーション表示は従来どおり。

## 1.4.0

### Minor Changes

- [#78](https://github.com/tktcorporation/ziku/pull/78) [`c21f408`](https://github.com/tktcorporation/ziku/commit/c21f40807266ef43cf147fa41b8efad2e0f0ba07) Thanks [@tktcorporation](https://github.com/tktcorporation)! - `ziku push` 時に、監視フォルダ内の未追跡ファイル（ホワイトリスト外の新規ファイル）を検知したら、その場で追跡対象に取り込めるようにした。

  これまでは未追跡ファイルを検知しても警告ログを出すだけで push 対象に含めず、`--yes` 時は警告すら出なかった。そのため「ファイルを追加したのに同期されない」状態に気づきにくかった。

  - 対話モード: 未追跡ファイルを一覧から選択でき、選んだファイルは `ziku.jsonc` の `include` に追記された上で同じ push に含まれる（git の interactive add 相当）。include への永続化は push が成功した後にのみ行い、push 失敗・キャンセル時には設定を変更しない。
  - 非対話モード（`--yes`）/ プレビュー（`--dry-run`）: 暗黙の追加はせず、除外された未追跡ファイルと `ziku track` の案内を必ず表示する。設定変更は人間の明示操作に限定し、レビューされない `include` の自動膨張を防ぐ。

### Patch Changes

- [#76](https://github.com/tktcorporation/ziku/pull/76) [`4ffa2df`](https://github.com/tktcorporation/ziku/commit/4ffa2df3344ef9fdf72b0a6bfd1c716cd66945de) Thanks [@tktcorporation](https://github.com/tktcorporation)! - `ziku push` の未解決コンフリクトの扱いを見直した。

  これまでは「未解決の衝突があるけど続ける？」という曖昧な Yes/No を出し、「No」を選んでも実際には止まらず、未解決ファイルがマージ結果ではなくローカルの内容のまま push され、テンプレートの更新を黙って上書きしてしまう挙動になっていた。

  新しい挙動:

  - 自動マージできる衝突はこれまで通り auto-merge して push する。
  - 自動マージできなかった未解決の衝突は、**既定では push 対象から除外**する。衝突が 1 つでもあると無関係なファイルの push まで止めてしまう問題を避け、コンフリクトに巻き込まれていない変更はそのまま push できる。
  - 未解決の衝突は警告で一覧表示し、`ziku pull` での解決を促す。対話選択では既定で未選択にし、`conflict — resolve with ziku pull` とマークして見せる。
  - 未解決の衝突を**明示的に push 対象へ含めた場合のみ**（対話で選択、または `--files` で指定）、ローカル内容での暗黙の上書きを防ぐため確定的に中断し、対象ファイル名と `ziku pull` での解決手順を hint として提示する。

  `--yes`（非対話）でも未解決の衝突は push されない（暗黙の上書きをしない）安全性は維持している。

## 1.3.1

### Patch Changes

- [#74](https://github.com/tktcorporation/ziku/pull/74) [`9001469`](https://github.com/tktcorporation/ziku/commit/90014694c658456c798943a4556f5703d63c1f19) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Ctrl+C や `process.exit()` で中断された場合に `.ziku-temp` / `.ziku-temp-base` がターゲットディレクトリに残る問題を修正。

  二段構えで漏れを防ぐ:

  - **Effect.Scope による構造的保証**: 新規 API `acquireTempTemplate` を `Effect.addFinalizer` で実装。`resolveTemplateDirScoped` / `command-context` 経由で取得した temp dir は、Scope クローズ時 (成功・失敗・Fiber 中断いずれでも) に必ず削除される。
  - **同期 exit hook (最終防衛線)**: `src/utils/temp-tracker.ts` がアクティブな temp dir を Set で追跡し、`process` の `exit` / `SIGINT` / `SIGTERM` で同期削除する。Effect 機構が走らない `process.exit()` 経路を埋める。

## 1.3.0

### Minor Changes

- [#71](https://github.com/tktcorporation/ziku/pull/71) [`c5eb61f`](https://github.com/tktcorporation/ziku/commit/c5eb61f27edca1fb8f09914f5f4a32286bb58d99) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Add `ziku status` command to summarize pending pull/push and recommend the next action.

  `status` performs a 3-way comparison between the local files, `lock.json`'s `baseHashes`, and the current template, then groups changes into three buckets and proposes a single next action:

  - ⬇ **Pull pending** — template has changes (`autoUpdate`, `newFiles`, `deletedFiles`)
  - ⬆ **Push pending** — local has changes (`localOnly`, `deletedLocally`)
  - ⚠ **Conflict** — both sides changed (`conflicts`)

  The recommendation engine considers `lock.pendingMerge` first (suggests `ziku pull --continue`), then conflicts (`ziku pull` for 3-way merge), then the pull/push split (`ziku pull` first if both are non-empty), so the user can sync without thinking about ordering.

  `status` is purely observational, mirroring `git status` — no flags beyond the directory argument and always exits 0. CI gating ("require sync before merge") will be addressed by future commands such as `pull --dry-run` or `diff --exit-code` rather than overloading `status`.

  Internally, the shared `analyzeSync` helper consolidates the `hashFiles ×2 → classifyFiles` pattern that `pull` and `push` already use, so the three commands now share a single source of truth for 3-way comparison.

### Patch Changes

- [#69](https://github.com/tktcorporation/ziku/pull/69) [`a09d079`](https://github.com/tktcorporation/ziku/commit/a09d0799d39463c543f3cce7ce99514e3d0ea971) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Fix false "template repository not found" errors caused by GitHub API rate limiting, and tighten the check into a typed discriminated union so each outcome is handled explicitly.

  `checkRepoExists` previously returned `Promise<boolean>`, which conflated "the repo is confirmed missing (404)" with "we couldn't tell" (403 rate-limit, 5xx, network error). When the anonymous 60 req/h quota was exhausted, GitHub returns `403 + x-ratelimit-remaining: 0`, and `ziku init` mistook that for a missing repo.

  The probe now returns a tagged `RepoExistence`:

  - `Exists` — HEAD returned 2xx
  - `NotFound` — explicit 404
  - `RateLimited` — 403 with `x-ratelimit-remaining: 0`, including the reset time and whether the call was authenticated, so users get an actionable hint (set `GITHUB_TOKEN` / wait for reset)
  - `Unknown` — 5xx, unexpected 403, or network error; the init/setup flow logs a warning and keeps going so the download step surfaces the real error if any

  Callers in `init` / `setup` now use `match().exhaustive()` to handle every case explicitly, so future RepoExistence variants will surface as type errors. The probe also sends `Authorization: Bearer <token>` when a GitHub token is available (via `GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth token`), which raises the per-host quota from 60 req/h to 5000 req/h.

## 1.2.0

### Minor Changes

- [#63](https://github.com/tktcorporation/ziku/pull/63) [`f5a551c`](https://github.com/tktcorporation/ziku/commit/f5a551ceb0a7f9e74934bcfff26b428a62861356) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Add diff preview pane to file selection prompt during `ziku push`

## 1.1.1

### Patch Changes

- [#60](https://github.com/tktcorporation/ziku/pull/60) [`123d15c`](https://github.com/tktcorporation/ziku/commit/123d15cb69a89b44bd009ba8c53589bf5f841c7f) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix: pull の delete/modify conflict で ENOENT クラッシュを修正

- [#58](https://github.com/tktcorporation/ziku/pull/58) [`0e87a39`](https://github.com/tktcorporation/ziku/commit/0e87a39ee06f9434a4b85070383d0bf72aea3191) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix: push サマリーの差分行数を実際に PR に含まれる変更に基づいて計算するように修正

- [#61](https://github.com/tktcorporation/ziku/pull/61) [`d329e3a`](https://github.com/tktcorporation/ziku/commit/d329e3a1a48cd83b270b359e4d4802d10ae7d3f4) Thanks [@tktcorporation](https://github.com/tktcorporation)! - feat: ast-grep ルールで Effect のエラー握りつぶし（orElseSucceed に null/undefined/void）を検出・禁止

## 1.1.0

### Minor Changes

- [#56](https://github.com/tktcorporation/ziku/pull/56) [`c75f675`](https://github.com/tktcorporation/ziku/commit/c75f675e3d5bc20ffc70e642ca254253ef2c2a05) Thanks [@tktcorporation](https://github.com/tktcorporation)! - feat: ziku push でファイル削除をテンプレートに同期する

  ローカルで削除されたファイルを `ziku push` でテンプレートに反映できるようになりました。
  ファイル選択 UI に削除対象が表示され（デフォルト未選択）、GitHub PR またはローカルテンプレートへの削除同期が可能です。
  `--include-deletions` フラグで削除ファイルをデフォルト選択にできます。

### Patch Changes

- [#53](https://github.com/tktcorporation/ziku/pull/53) [`070d8d3`](https://github.com/tktcorporation/ziku/commit/070d8d3dc720c87b0a9c55827b612726b9720dc0) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix: 3-way merge のサイレント上書き・内容二重化を修正 ([#51](https://github.com/tktcorporation/ziku/issues/51))

  `diff` ライブラリの `applyPatch` を `node-diff3` の `diff3Merge` に置換し、git merge-file と同等の conflict 検出を実現。

## 1.0.4

### Patch Changes

- [#44](https://github.com/tktcorporation/ziku/pull/44) [`ec54c24`](https://github.com/tktcorporation/ziku/commit/ec54c2428c56dd6c88192fb8fe58ff8764ac3d42) Thanks [@tktcorporation](https://github.com/tktcorporation)! - 依存関係を更新し、pnpm セキュリティ設定を強化する。

  ## 依存関係のアップデート

  **dependencies:**

  - `@clack/prompts`: 1.0.1 → 1.2.0
  - `citty`: 0.1.6 → 0.2.2
  - `diff`: 8.0.3 → 8.0.4
  - `giget`: 2.0.0 → 3.2.0（全依存関係をバンドル済みで軽量化）
  - `tinyglobby`: 0.2.15 → 0.2.16
  - `zod`: 4.1.13 → 4.3.6

  **devDependencies:**

  - `@changesets/changelog-github`: 0.5.2 → 0.6.0
  - `@changesets/cli`: 2.29.8 → 2.30.0
  - `@types/node`: 22.19.2 → 22.19.17
  - `@vitest/coverage-v8`: 4.1.3 → 4.1.4
  - `memfs`: 4.51.1 → 4.57.1
  - `oxfmt`: 0.19.0 → 0.44.0
  - `oxlint`: 1.57.0 → 1.59.0
  - `tsdown`: 0.18.1 → 0.21.7
  - `vitest`: 4.1.3 → 4.1.4

  ## セキュリティ設定の強化

  `.npmrc` を新規作成し、以下の pnpm セキュリティ設定を追加:

  - `min-release-age=3 days`: 公開から 3 日未満のパッケージバージョンをインストール対象から除外。新バージョン公開直後のサプライチェーン攻撃を緩和する。
  - `ignore-scripts=true`: `pnpm.onlyBuiltDependencies` に明示されたパッケージ（`@ast-grep/cli`）以外のインストールスクリプトを無効化。

## 1.0.3

### Patch Changes

- [#40](https://github.com/tktcorporation/ziku/pull/40) [`1d2b944`](https://github.com/tktcorporation/ziku/commit/1d2b9441c59be114378a49fa61f22f147733a6e9) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Fix security vulnerabilities by updating vite (8.0.3 → 8.0.6) and defu (6.1.4 → 6.1.7)

## 1.0.2

### Patch Changes

- [#37](https://github.com/tktcorporation/ziku/pull/37) [`be08661`](https://github.com/tktcorporation/ziku/commit/be086611c9b7fe15e11bd89ecc2ba72c44a3d3de) Thanks [@tktcorporation](https://github.com/tktcorporation)! - docs: 補足セクションをコマンドファイルにコロケーションして自動生成に変更

- [#39](https://github.com/tktcorporation/ziku/pull/39) [`e526e90`](https://github.com/tktcorporation/ziku/commit/e526e906aa8dc4e64eb010c80d95f55e480da8f1) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix: ziku push 時の GitHub API 404 ログノイズを解消

  getContent による個別ファイル存在確認を getTree による一括取得に置き換え、
  @octokit/plugin-request-log が 404 レスポンスをコンソール出力する問題を根本的に解消。

## 1.0.1

### Patch Changes

- [#36](https://github.com/tktcorporation/ziku/pull/36) [`80df176`](https://github.com/tktcorporation/ziku/commit/80df1762fd35383f572ed303e13cd698716b18b8) Thanks [@tktcorporation](https://github.com/tktcorporation)! - test: ファイル削除の push → pull 同期を検証する E2E テストを追加

- [#34](https://github.com/tktcorporation/ziku/pull/34) [`9478cf6`](https://github.com/tktcorporation/ziku/commit/9478cf6f79aa70cf6636171b1865bcac8ce33c2a) Thanks [@tktcorporation](https://github.com/tktcorporation)! - README and lifecycle descriptions unified to English

## 1.0.0

### Major Changes

- [#33](https://github.com/tktcorporation/ziku/pull/33) [`f65d09e`](https://github.com/tktcorporation/ziku/commit/f65d09eb89716df7eec787372793ac2541ecd903) Thanks [@tktcorporation](https://github.com/tktcorporation)! - modules.jsonc を廃止し ziku.jsonc に統一。source を lock.json に分離。EffectTS DI パターン導入。ローカル push 対応。

### Minor Changes

- [#31](https://github.com/tktcorporation/ziku/pull/31) [`d964e0e`](https://github.com/tktcorporation/ziku/commit/d964e0e7f922b82110df7b5ee2cd90a2386bc4f0) Thanks [@tktcorporation](https://github.com/tktcorporation)! - modules.jsonc を常にモジュール形式に統一し、フラット形式を廃止

- [#32](https://github.com/tktcorporation/ziku/pull/32) [`c1ffce2`](https://github.com/tktcorporation/ziku/commit/c1ffce2767f1bfc8a9d6bb58c765015bd3cbd7f7) Thanks [@tktcorporation](https://github.com/tktcorporation)! - init コマンドからテンプレートリポジトリ初期化を分離し、setup コマンドとして独立

### Patch Changes

- [#29](https://github.com/tktcorporation/ziku/pull/29) [`7249bb0`](https://github.com/tktcorporation/ziku/commit/7249bb0606df06164c2517d71ddd9be36ddec285) Thanks [@tktcorporation](https://github.com/tktcorporation)! - modules/loader をテンプレート専用に純化し、push でモジュール形式テンプレートにパターン追加するとファイルが壊れるバグを修正

## 0.26.2

### Patch Changes

- [#25](https://github.com/tktcorporation/ziku/pull/25) [`3a3de80`](https://github.com/tktcorporation/ziku/commit/3a3de80d9ed3f1d56db08a52ddf87e86baf86c5b) Thanks [@tktcorporation](https://github.com/tktcorporation)! - MODULES_FILE 定数を export してモジュール間で共有、push.ts の重複定数を解消

- [#21](https://github.com/tktcorporation/ziku/pull/21) [`62f346c`](https://github.com/tktcorporation/ziku/commit/62f346c7f98f99c0c085f3b692bd945f136ab64c) Thanks [@tktcorporation](https://github.com/tktcorporation)! - refactor: oxlint 設定をカテゴリベースに再構築し、コード品質警告を修正

## 0.26.1

### Patch Changes

- [#19](https://github.com/tktcorporation/ziku/pull/19) [`b8726ea`](https://github.com/tktcorporation/ziku/commit/b8726ea7fb65fbd4e80b0f5aa211707c2542cbbf) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Fix release workflow npm upgrade, add ast-grep try/catch lint rule, resolve oxlint warnings

## 0.26.0

### Minor Changes

- [#17](https://github.com/tktcorporation/ziku/pull/17) [`357c8e4`](https://github.com/tktcorporation/ziku/commit/357c8e461379e4112c31bac4a739179df0655d78) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Reorganize config files: split `.ziku.json` into `.ziku/ziku.jsonc` (user config) and `.ziku/lock.json` (sync state)

  - User settings (source, include/exclude patterns) are now in `.ziku/ziku.jsonc` with JSONC support
  - Machine state (version, baseRef, baseHashes, pendingMerge) is now in `.ziku/lock.json`
  - Fix oxlint config not being auto-detected (rename to `.oxlintrc.json`)
  - Add strict TypeScript lint rules (no-unsafe-type-assertion, no-unsafe-argument, etc.)

- [#13](https://github.com/tktcorporation/ziku/pull/13) [`fc73f2f`](https://github.com/tktcorporation/ziku/commit/fc73f2fb92fbf3c364d30b275ae33ec2739ee483) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Improve template source detection for `ziku init`

  - Detect template candidates from both authenticated GitHub user and git remote owner
  - Interactive mode presents candidates for selection when multiple are found
  - `--from` now accepts owner name only (e.g., `--from my-org`) and auto-completes to `{owner}/.github`
  - Non-interactive mode (`--yes`) auto-uses a single candidate, errors with disambiguation hint when multiple found

- [#15](https://github.com/tktcorporation/ziku/pull/15) [`ba32fee`](https://github.com/tktcorporation/ziku/commit/ba32fee60a9b4aba04bf88e181bd2a75e90d4617) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Support `.ziku` as template repository name in addition to `.github`

  - Template auto-detection now checks both `.ziku` and `.github` repositories (`.ziku` preferred)
  - `--from owner` resolves to the first existing repo among `.ziku` / `.github`
  - Setup-aware candidate selection: repos with `.ziku/modules.jsonc` are prioritized
  - Interactive UI shows `(ready)` / `(not set up)` hints for each candidate

## 0.25.0

### Minor Changes

- [#8](https://github.com/tktcorporation/ziku/pull/8) [`1e10b40`](https://github.com/tktcorporation/ziku/commit/1e10b4044d3df652a4a63fd4269312f0dbbaff22) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Support running `ziku init` inside a template repository to generate `.ziku/modules.jsonc` locally with interactive module preset selection

- [#11](https://github.com/tktcorporation/ziku/pull/11) [`5e831ea`](https://github.com/tktcorporation/ziku/commit/5e831ea73e960f9b13b45582244d2400496788a5) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Effect TS / ts-pattern / 厳格 oxlint ルールの導入。ユーティリティ層の try/catch を Effect パターンに置換し、全 switch 文を ts-pattern の exhaustive match に変更。

- [#10](https://github.com/tktcorporation/ziku/pull/10) [`d611f4a`](https://github.com/tktcorporation/ziku/commit/d611f4afd1511e03b378aba5c533608d6bc9a923) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Refactor modules.jsonc to flat include/exclude format for local repos, keeping grouped format for template repos

## 0.24.0

### Minor Changes

- [#5](https://github.com/tktcorporation/ziku/pull/5) [`163789e`](https://github.com/tktcorporation/ziku/commit/163789e37a454b5b6e927a09347b1d39319511b6) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Rename .devenv / devenv to .ziku / ziku throughout the codebase

### Patch Changes

- [#6](https://github.com/tktcorporation/ziku/pull/6) [`4814d9f`](https://github.com/tktcorporation/ziku/commit/4814d9fac0d7f0cd5e60ef3f4d21500de6a4f138) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Add auto-generated Getting Started guide to README and generate JSON Schema for modules.jsonc from Zod schema

## 0.23.0

### Minor Changes

- [#2](https://github.com/tktcorporation/ziku/pull/2) [`e4ee35b`](https://github.com/tktcorporation/ziku/commit/e4ee35baf2aa9294faafbbc537bdcf1a00eece53) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Improve setup UX when template repository is missing or lacks `.devenv` configuration.

  - Check template repo existence before downloading, with interactive recovery options
  - When template repo not found: prompt to create it or specify another source
  - When template has no `.devenv/modules.jsonc`: offer to scaffold via PR or use built-in defaults
  - Remove hardcoded default template fallback (`tktcorporation/.github`)
  - Non-interactive mode errors clearly instead of silently falling back

- [#1](https://github.com/tktcorporation/ziku/pull/1) [`aa192c9`](https://github.com/tktcorporation/ziku/commit/aa192c99a0c749189c9785a910db8f67a9cd357d) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Remove `push --prepare` and `--execute` manifest workflow. Use `push --files` with `--yes` for non-interactive push instead.

- [#4](https://github.com/tktcorporation/ziku/pull/4) [`bf72668`](https://github.com/tktcorporation/ziku/commit/bf7266802352b9e73c10a5cac352f76e7566334d) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Remove `ai-docs` command in favor of built-in `--help` flags. Each interactive command now shows non-interactive usage hints automatically.

## 0.22.6

### Patch Changes

- [#174](https://github.com/tktcorporation/.github/pull/174) [`5f465cf`](https://github.com/tktcorporation/.github/commit/5f465cf801858841de3544af24c86f54f6843432) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix: pull のオートマージが base ダウンロード時にテンプレートを上書きしてマージが空振りするバグを修正

  downloadTemplateToTemp が常に同じ一時ディレクトリ (.ziku-temp) を使用していたため、
  base バージョンのダウンロード時に先にダウンロードしたテンプレートを上書きしていた。
  これにより base === template となり、パッチが空になってローカルファイルが変更されずに
  「Auto-merged」と表示される問題が発生していた。

  label 引数を追加し、base ダウンロード時に別ディレクトリ (.ziku-temp-base) を使用するよう修正。
  合わせて merge.ts を merge/ ディレクトリに分割してリファクタリング。

## 0.22.5

### Patch Changes

- [#172](https://github.com/tktcorporation/.github/pull/172) [`e5e0ef7`](https://github.com/tktcorporation/.github/commit/e5e0ef7cdb3e145771c9fce7b6f79ffcb7dd85aa) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix: 構造マージが検出した conflict を fuzz がサイレントに auto-merge する問題を修正

  JSON/TOML/YAML の構造マージがキーレベルで conflict を検出した場合、
  テキストマージの fuzz factor をスキップするようにした。

  これにより、配列の異なる要素追加や同じキーの異なる値変更など
  構造レベルの conflict が検出された場合、必ずコンフリクトマーカーが
  生成されるようになる。

## 0.22.4

### Patch Changes

- [#170](https://github.com/tktcorporation/.github/pull/170) [`bc9f6eb`](https://github.com/tktcorporation/.github/commit/bc9f6eb599de0476f559857570ee040ca21329ee) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix: JSONC コメント/フォーマットのみの変更がテンプレートにある場合に、構造マージからテキストマージへフォールバックする

  JSON 構造マージはパースされた値のみ比較するため、JSONC コメントやフォーマットの変更を検出できなかった。
  結果としてマージ結果がローカルと同一になり、テンプレートの変更が反映されないまま baseRef が更新されていた。
  構造マージ結果がローカルと同一の場合はテキストマージにフォールバックし、コメント/フォーマット差分を
  コンフリクトマーカーで可視化するように修正。

  また、テキストマージ後の構造検証に JSON/JSONC ファイルを追加し、fuzz 適用後に壊れた JSON が
  生成された場合もコンフリクトマーカーにフォールバックするようにした。

## 0.22.3

### Patch Changes

- [#166](https://github.com/tktcorporation/.github/pull/166) [`eab9508`](https://github.com/tktcorporation/.github/commit/eab9508e9cd335d4bebc2eed465c862564877fd0) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix: 差分行数の計算を unified diff ベースに修正

  push サマリーの行数表示が実際の変更量と大きくズレる問題を修正。
  "modified" ファイルで行数の差（local - template）を表示していたのを、
  unified diff の実際の変更行数に修正。
  また "added"/"deleted" で末尾改行による off-by-one エラーも修正。

## 0.22.2

### Patch Changes

- [#160](https://github.com/tktcorporation/.github/pull/160) [`c164820`](https://github.com/tktcorporation/.github/commit/c164820b23a19584a423471c1cf14f560ece071f) Thanks [@tktcorporation](https://github.com/tktcorporation)! - 構造マージ（JSON/TOML/YAML）でコンフリクト時にローカル値をサイレントに保持していた問題を修正。コンフリクトがある場合はテキストマージにフォールバックし、コンフリクトマーカー（<<<<<<< LOCAL / ======= / >>>>>>> TEMPLATE）を挿入してユーザーに手動解決を強制する。

## 0.22.1

### Patch Changes

- [#155](https://github.com/tktcorporation/.github/pull/155) [`2592ee9`](https://github.com/tktcorporation/.github/commit/2592ee9e6d821a6279e0595ea1a8bd0b4990d58f) Thanks [@tktcorporation](https://github.com/tktcorporation)! - giget キャッシュディレクトリに書き込み権限がない環境（Codespaces 等）で EACCES エラーが発生する問題を修正

## 0.22.0

### Minor Changes

- [#152](https://github.com/tktcorporation/.github/pull/152) [`7b6c868`](https://github.com/tktcorporation/.github/commit/7b6c868383127efe590ff485397ce147b2d8a21b) Thanks [@tktcorporation](https://github.com/tktcorporation)! - TOML/YAML ファイルの構造マージと post-merge バリデーションを追加
  - TOML ファイル (.toml) のキーレベル構造マージを追加。`[tools]` セクション重複等の破損を防止
  - YAML ファイル (.yml/.yaml) のキーレベル構造マージを追加
  - テキストマージ後に構造ファイルのパース検証を追加。fuzz patch が「成功」しても壊れた出力を生成した場合、コンフリクトマーカーにフォールバック

## 0.21.3

### Patch Changes

- [#149](https://github.com/tktcorporation/.github/pull/149) [`503b659`](https://github.com/tktcorporation/.github/commit/503b6599b3cc659cdd4c9d3f17b4d4d0945de8dd) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix: push の 3-way マージで local/template 引数が逆転していたバグを修正

  `ziku push` の automerge 時に `threeWayMerge` の `local` と `template` 引数が
  逆に渡されていたため、ユーザーの JSONC コメントやフォーマットが失われ、
  コンフリクト時にテンプレート側の値が優先される問題を修正。

  上流修正として `threeWayMerge` を named parameters + Zod branded types に変更し、
  同じ種類の取り違えをコンパイル時に検出できるようにした。

  また、`check` スクリプトに `typecheck`（oxlint --type-check）を追加し、
  ローカルの全チェック実行で型チェックも漏れなく実行されるようにした。

## 0.21.2

### Patch Changes

- [#143](https://github.com/tktcorporation/.github/pull/143) [`049c7f4`](https://github.com/tktcorporation/.github/commit/049c7f462ed38d4bc5bbc7a7d18b1f82cd4177fe) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix: push のファイル選定を classifyFiles 駆動に統一し、テンプレート変更のリバートを構造的に防止
  - push のデータフローを pull と統一: classifyFiles の結果を一次情報として pushable files を決定
  - localOnly + conflicts のみを push 対象とし、autoUpdate/newFiles/deletedFiles を構造的に除外
  - detectDiff はコンテンツ提供と表示目的のみに限定
  - baseHashes がない場合でも空 {} で classifyFiles を実行し、全差異を conflicts として扱う

## 0.21.1

### Patch Changes

- [#140](https://github.com/tktcorporation/.github/pull/140) [`e0c0923`](https://github.com/tktcorporation/.github/commit/e0c09236d373a0714dcac3ab677de6f838c70043) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Show "Auto-merged" success message when conflict files are resolved by 3-way merge

## 0.21.0

### Minor Changes

- [#133](https://github.com/tktcorporation/.github/pull/133) [`5d155c6`](https://github.com/tktcorporation/.github/commit/5d155c664ca4c815faf1e63f30ee75dbc17831ca) Thanks [@tktcorporation](https://github.com/tktcorporation)! - パッケージ名を `ziku` に変更し、`npx ziku` で直接呼び出せるようにした。
  `@tktco/ziku` は後方互換のためのラッパーとして維持。

## 0.20.0

### Minor Changes

- [#129](https://github.com/tktcorporation/.github/pull/129) [`3e680ca`](https://github.com/tktcorporation/.github/commit/3e680caa93a4605eadeb79c1bea242ab91b020a7) Thanks [@tktcorporation](https://github.com/tktcorporation)! - push コマンドから `--select` / `--no-select` オプションを削除。ファイル選択は常にインタラクティブに行われるようになり、非インタラクティブなファイル指定には `--files` オプションを使用する設計に変更。

## 0.19.0

### Minor Changes

- [#123](https://github.com/tktcorporation/.github/pull/123) [`b014816`](https://github.com/tktcorporation/.github/commit/b014816f0a74f301a5c1a3034f2e98cf81863b0e) Thanks [@tktcorporation](https://github.com/tktcorporation)! - `ziku push` に `--files` フラグを追加。カンマ区切りでファイルパスを指定し、ノンインタラクティブに特定ファイルのみをプッシュ可能に。AI エージェントが `--no-select --yes` で全差分をプッシュしてしまう問題を解決。

## 0.18.0

### Minor Changes

- [#113](https://github.com/tktcorporation/.github/pull/113) [`bb05918`](https://github.com/tktcorporation/.github/commit/bb05918003084fedeb6c0806531077f53fc5ea0a) Thanks [@tktcorporation](https://github.com/tktcorporation)! - push で --select をデフォルトの動作に変更。ファイル選択プロンプトがデフォルトで表示されるようになり、意図しないファイルの push を防止。従来の動作は --no-select で利用可能。

## 0.17.2

### Patch Changes

- [#110](https://github.com/tktcorporation/.github/pull/110) [`0154ead`](https://github.com/tktcorporation/.github/commit/0154ead9176bae8e2494db67bdf67c1f465b0292) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Improve `ziku push` UX to feel more like `git push`

  - Show git-style "To owner/repo → branch" header with file stats (`+N -M`) in push summary
  - Highlight commit hash (baseRef) in conflict warnings so users know exactly which version conflicts with
  - Post-push success output now shows branch name and PR number in git-push format
  - `--select` mode shows line-count hints (`+N -M`) alongside each file in the multiselect
  - Unresolved conflict messages now include a clear hint to run `ziku pull`

- [#110](https://github.com/tktcorporation/.github/pull/110) [`85d2c87`](https://github.com/tktcorporation/.github/commit/85d2c87ef1e01091c5e4936f1e5052f4c7c76ab7) Thanks [@tktcorporation](https://github.com/tktcorporation)! - refactor(pull): upstream fixes — remove duplicate conflict logic and type workarounds
  - Use `hasConflictMarkers()` from merge.ts in `runContinue` instead of raw `includes("<<<<<<<")`.
    Previously the check was incomplete (missing `=======` / `>>>>>>>` detection) and duplicated
    existing utility logic.
  - Collapse the `base あり/なし` branch in Step 8 into a single code path using `""` as the
    default base. The only difference was the first argument to `threeWayMerge`; the conflict
    logging was identical copypaste.
  - Extract `logMergeConflict()` helper so conflict reporting is defined once.
  - Change `getInstalledModulePatterns` parameter type from `{ excludePatterns?: string[] }` to
    `DevEnvConfig`, removing the `config as any` cast.
  - Remove unused `getPatternsByModuleIds` import.

## 0.17.1

### Patch Changes

- [#108](https://github.com/tktcorporation/.github/pull/108) [`d651a74`](https://github.com/tktcorporation/.github/commit/d651a749420e745b2238d0776af722e7a869ce9e) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Fix diff --verbose (now shows unified diff), pull deleted file selection prompt, track --list without patterns, and rename push --force to --yes (-f kept as alias)

## 0.17.0

### Minor Changes

- [#106](https://github.com/tktcorporation/.github/pull/106) [`885c8ae`](https://github.com/tktcorporation/.github/commit/885c8ae8d19c3ebee7e90705cd42ab3eff8726b7) Thanks [@tktcorporation](https://github.com/tktcorporation)! - push: 確認前に差分プレビューを表示 & Ctrl+C 時の一時ディレクトリクリーンアップ
  - Push summary の後、"Create PR?" の前にファイルごとの unified diff を表示するようにした。変更内容を確認してから判断できる。
  - Ctrl+C (process.exit) で終了した場合に .ziku-temp が残る問題を修正。process.on('exit') で同期クリーンアップを登録。

## 0.16.0

### Minor Changes

- [#104](https://github.com/tktcorporation/.github/pull/104) [`b2d9152`](https://github.com/tktcorporation/.github/commit/b2d9152e95a1a44edc20cd67a0971ab875a77976) Thanks [@tktcorporation](https://github.com/tktcorporation)! - pull コンフリクト解決を大幅改善
  - JSON/JSONC ファイルの構造マージ: キーレベルで deep merge し、ファイルを壊すコンフリクトマーカーの代わりに有効な JSON を出力。コンフリクトがあるキーはローカル値を保持しつつ、どのキーを確認すべきかを明示
  - テキストマージの精度向上: fuzz factor によるパッチ適用リトライと、ファイル全体ではなく hunk 単位のコンフリクトマーカーで影響範囲を最小化
  - .mcp.json, .claude/settings.json, .devcontainer/devcontainer.json 等の構造ファイルが pull 時に壊れなくなる

## 0.15.0

### Minor Changes

- [#101](https://github.com/tktcorporation/.github/pull/101) [`451a091`](https://github.com/tktcorporation/.github/commit/451a091336c2359c26c72b8cdcdf594c4505398d) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Improve push UX and add 3-way merge for conflict resolution
  - PR title and body are now auto-generated from changed files (no prompt by default)
  - Use `--edit` to interactively edit title/body, or `-m` to set title directly
  - File selection is skipped by default (all files included). Use `--select` to pick files
  - Summary is displayed before PR creation with a single confirmation prompt
  - init/pull now store `baseRef` (commit SHA) in `.ziku.json` for 3-way merge
  - push/pull conflicts are resolved via 3-way merge using `baseRef` to re-download the base template
  - Auto-merge succeeds silently; unresolvable conflicts prompt the user for confirmation

## 0.14.0

### Minor Changes

- [#98](https://github.com/tktcorporation/.github/pull/98) [`1c04012`](https://github.com/tktcorporation/.github/commit/1c0401254f57691c852fbea2c1d6f84ad0546a21) Thanks [@tktcorporation](https://github.com/tktcorporation)! - feat(ziku): add `ziku pull` command with 3-way merge engine

  テンプレートの最新変更をローカルに取り込む `ziku pull` コマンドを追加。
  3-way マージエンジンにより、ローカルの変更を保持しつつテンプレート更新を適用する。
  コンフリクト時はマーカーを挿入し、ユーザーが手動解決できる。

  - 新規: `ziku pull` コマンド
  - 新規: 3-way マージエンジン (`utils/merge.ts`)
  - 新規: ファイルハッシュユーティリティ (`utils/hash.ts`)
  - 改善: `ziku init` が baseHashes を `.ziku.json` に記録
  - 改善: `ziku push` がテンプレート側の変更を検出し pull を促す
  - 改善: DevEnvConfig スキーマに `baseRef` / `baseHashes` を追加

- [#98](https://github.com/tktcorporation/.github/pull/98) [`3421f14`](https://github.com/tktcorporation/.github/commit/3421f147d32668920665607f83c13916f897da6a) Thanks [@tktcorporation](https://github.com/tktcorporation)! - UX 改善: コマンドがコンテキストに応じたスマートなデフォルトを提案するように
  - init: 上書き戦略にスマートデフォルト（新規 →overwrite, 再実行 →skip）
  - push: 変更内容から PR タイトル・本文を自動生成してデフォルト表示
  - push: `gh auth token` からトークンを自動取得（環境変数不要に）
  - push: ファイル選択後の確認プロンプトのデフォルトを Yes に変更

## 0.13.0

### Minor Changes

- [#96](https://github.com/tktcorporation/.github/pull/96) [`83a133d`](https://github.com/tktcorporation/.github/commit/83a133daa962bdfa8a3963bccf38b6c5328f7a78) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Redesign CLI with @clack/prompts and unified error handling
  - Replace @inquirer/prompts + nanospinner with @clack/prompts for consistent UI
  - Introduce BermError for structured error handling with optional hints
  - Add unified UI layer (renderer, prompts, diff-view modules)
  - Remove old prompt and UI utility files

## 0.12.0

### Minor Changes

- [#92](https://github.com/tktcorporation/.github/pull/92) [`a1d859e`](https://github.com/tktcorporation/.github/commit/a1d859e00650fa16237c4315f3a30fba6d976cec) Thanks [@tktcorporation](https://github.com/tktcorporation)! - feat: add --from flag to init command for configurable template source

  `ziku init --from owner/repo` でテンプレートソースを指定可能に。
  未指定時は git remote origin からオーナーを自動検出し `{owner}/.github` を使用。
  検出できない場合はデフォルトの `tktcorporation/.github` にフォールバック。

## 0.11.2

### Patch Changes

- [#88](https://github.com/tktcorporation/.github/pull/88) [`8add69e`](https://github.com/tktcorporation/.github/commit/8add69e276683020ee855b5d3e8566f2a1b28054) Thanks [@tktcorporation](https://github.com/tktcorporation)! - `push --execute` で PR 作成成功後に `.ziku-push-manifest.yaml` を自動削除するように変更

## 0.11.1

### Patch Changes

- [#81](https://github.com/tktcorporation/.github/pull/81) [`b0957ca`](https://github.com/tktcorporation/.github/commit/b0957cac35cff736df8f1d8a8e74b724d8bc7c67) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix: Claude モジュールの patterns に hooks と rules を追加

- [#81](https://github.com/tktcorporation/.github/pull/81) [`53a5b6f`](https://github.com/tktcorporation/.github/commit/53a5b6fad6c7e66d4016a5914cd947b4c9e10aa4) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix: push --execute で未追跡ファイルの内容が PR に含まれないバグを修正

## 0.11.0

### Minor Changes

- [#79](https://github.com/tktcorporation/.github/pull/79) [`2bb2905`](https://github.com/tktcorporation/.github/commit/2bb2905ad1e8d937d2a453675ceade606722550f) Thanks [@tktcorporation](https://github.com/tktcorporation)! - init コマンドに --modules (-m) と --overwrite-strategy (-s) オプションを追加し、AI エージェントが非インタラクティブにモジュール選択と上書き戦略を指定可能に

### Patch Changes

- [#76](https://github.com/tktcorporation/.github/pull/76) [`4dff0e4`](https://github.com/tktcorporation/.github/commit/4dff0e4ec9d453d847329a1bed31221a2cf6d625) Thanks [@tktcorporation](https://github.com/tktcorporation)! - diff/push コマンドで未トラックファイル検出時に track コマンドの存在を案内し、AI ガイドに track コマンドの重要性を追記

- [#78](https://github.com/tktcorporation/.github/pull/78) [`f722b36`](https://github.com/tktcorporation/.github/commit/f722b36e22860c74aca5275bfce611a9e5c5d251) Thanks [@tktcorporation](https://github.com/tktcorporation)! - init コマンドでテンプレートの .ziku/modules.jsonc をターゲットプロジェクトにコピーするように修正。これにより init → track のワークフローが正しく動作するようになります。

## 0.10.0

### Minor Changes

- [#74](https://github.com/tktcorporation/.github/pull/74) [`64b3475`](https://github.com/tktcorporation/.github/commit/64b3475c39362cadc4a332fa3eeb91c7f5d8c12f) Thanks [@tktcorporation](https://github.com/tktcorporation)! - feat: add `track` command for non-interactive file tracking management

  AI エージェントが非インタラクティブにファイルパターンを `.ziku/modules.jsonc` のホワイトリストに追加できる `track` コマンドを追加。

  - `npx @tktco/ziku track ".cloud/rules/*.md"` でパターン追加（モジュール自動検出）
  - `--module` オプションで明示的にモジュール指定可能
  - 存在しないモジュールは自動作成（`--name`, `--description` でカスタマイズ可能）
  - `--list` で現在の追跡モジュール・パターン一覧を表示
  - AI agent guide にドキュメントを追加

### Patch Changes

- [#72](https://github.com/tktcorporation/.github/pull/72) [`c8beabc`](https://github.com/tktcorporation/.github/commit/c8beabcff2048bb932d0f5de34cf0ca552cc8d9d) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix(devcontainer): use Docker-compliant volume name for pnpm-store

  devcontainer 起動時の volume 名エラーを修正。`.github` というリポジトリ名により、`${localWorkspaceFolderBasename}-pnpm-store` が `.github-pnpm-store` に展開され、Docker の命名規則に違反していた問題を解決。`devcontainer-` プレフィックスを追加することで命名規則に準拠。

## 0.9.1

### Patch Changes

- [#69](https://github.com/tktcorporation/.github/pull/69) [`6ea205a`](https://github.com/tktcorporation/.github/commit/6ea205a2632b73cd20ba798e7ce7cea08e92fcb9) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Show AI agent hint in default command output

  When running `ziku` without arguments, the output now includes a hint for AI agents pointing them to the `ai-docs` command for non-interactive usage documentation.

## 0.9.0

### Minor Changes

- [#65](https://github.com/tktcorporation/.github/pull/65) [`03464f3`](https://github.com/tktcorporation/.github/commit/03464f39cf516de0e0018c58a5ab37246fa94764) Thanks [@tktcorporation](https://github.com/tktcorporation)! - feat(ziku): add ai-docs command for LLM-friendly documentation
  - Add `ai-docs` subcommand that outputs comprehensive documentation for AI coding agents
  - Create unified documentation source (src/docs/ai-guide.ts) for both CLI and README
  - Add "For AI Agents" section to README with non-interactive workflow instructions
  - Integrate ai-docs command into CLI help output

## 0.8.0

### Minor Changes

- [#61](https://github.com/tktcorporation/.github/pull/61) [`41ea99b`](https://github.com/tktcorporation/.github/commit/41ea99b9c0ed8f9fbe88c976735577cece92636c) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Add AI-agent friendly manifest-based push workflow

  - `--prepare` option: Generates a YAML manifest file (`.ziku-push-manifest.yaml`) for reviewing and editing file selections
  - `--execute` option: Creates a PR based on the manifest file without interactive prompts

  This enables AI agents (like Claude Code) to handle the push workflow by reading/editing the manifest file, rather than requiring interactive CLI input.

## 0.7.1

### Patch Changes

- [#51](https://github.com/tktcorporation/.github/pull/51) [`71d6e04`](https://github.com/tktcorporation/.github/commit/71d6e04edd297f79e56d1a6df40262da2e22d2a4) Thanks [@tktcorporation](https://github.com/tktcorporation)! - feat(init): gitignore 対象ファイルの同期時の挙動を改善

  - init 時に gitignore 対象のファイルがローカルに既存在する場合、上書きせずスキップして警告を表示
  - gitignore 対象のファイルがローカルに存在しない場合は、通常通りコピー
  - push 時は gitignore 対象ファイルを追跡対象から除外（既存の動作を維持）

  これにより、ローカルで編集した gitignore 対象ファイル（環境設定など）がテンプレート同期時に上書きされることを防止します。

- [#50](https://github.com/tktcorporation/.github/pull/50) [`f70e506`](https://github.com/tktcorporation/.github/commit/f70e50601bcedb3a19054463b11b6e77d83df3c8) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix(ziku): fix stdin conflict between @inquirer/prompts and interactive diff viewer
  - Clear existing keypress listeners before setting up interactive viewer to prevent conflicts with @inquirer/prompts
  - Call stdin.resume() to ensure stdin is in correct state after @inquirer/prompts usage
  - Properly restore stdin state in cleanup for subsequent prompts

## 0.7.0

### Minor Changes

- [#45](https://github.com/tktcorporation/.github/pull/45) [`4557ba0`](https://github.com/tktcorporation/.github/commit/4557ba09b019d2f8f0dbaad3f274d6c4e56c9731) Thanks [@tktcorporation](https://github.com/tktcorporation)! - feat(ziku): improve diff display with summary box and interactive viewer

  - Add new diff-viewer.ts with modern box-styled summary display
  - Show file changes grouped by type (added/modified/deleted) with line stats
  - Add interactive diff viewer with n/p navigation between files
  - Improve file selection UI with stats display

- [#45](https://github.com/tktcorporation/.github/pull/45) [`09b8e2e`](https://github.com/tktcorporation/.github/commit/09b8e2ebc31d44e1a771ef034fc8c5ed7a1e8edc) Thanks [@tktcorporation](https://github.com/tktcorporation)! - feat(ziku): add word-level diff and syntax highlighting
  - Word-level diff: highlight changed words with background colors
  - Syntax highlighting: automatic language detection based on file extension
  - Supports 30+ languages including TypeScript, JavaScript, JSON, YAML, etc.

### Patch Changes

- [#47](https://github.com/tktcorporation/.github/pull/47) [`052075d`](https://github.com/tktcorporation/.github/commit/052075dd830d4ccc8eae4b949a73db164e903df7) Thanks [@tktcorporation](https://github.com/tktcorporation)! - テストを大幅に拡充

  - config.ts: 設定ファイルの読み書きテスト
  - patterns.ts: パターンマッチングとマージのテスト
  - modules/schemas.ts: Zod スキーマバリデーションテスト
  - modules/loader.ts: modules.jsonc ローダーテスト
  - modules/index.ts: モジュールヘルパー関数テスト
  - untracked.ts: 未追跡ファイル検出テスト
  - readme.ts: README 生成テスト
  - diff-viewer.ts: 差分表示テスト
  - github.ts: GitHub API 連携テスト

  テスト数: 40 → 209 (+169 テスト)

## 0.6.0

### Minor Changes

- [#43](https://github.com/tktcorporation/.github/pull/43) [`6685140`](https://github.com/tktcorporation/.github/commit/66851404ab3aa2bb325dcf642460648213f56d2c) Thanks [@tktcorporation](https://github.com/tktcorporation)! - Improve CLI output with modern, user-friendly design
  - Add step-by-step progress indicators (e.g., [1/3], [2/3])
  - Add spinners for async operations (template download, diff detection)
  - Improve file operation results display with colored icons
  - Add summary section showing added/updated/skipped counts
  - Add "Next steps" guidance after successful operations
  - Add colored diff output with visual summary
  - Use consistent styling across all commands (init, push, diff)
  - Replace consola with picocolors + nanospinner for better UX

## 0.5.1

### Patch Changes

- [#34](https://github.com/tktcorporation/.github/pull/34) [`d142d5a`](https://github.com/tktcorporation/.github/commit/d142d5ad3b091ad33c1532c701c3b52609739bed) Thanks [@tktcorporation](https://github.com/tktcorporation)! - ツールチェーンを oxc エコシステムに移行
  - Biome → oxlint + oxfmt に移行
  - tsc --noEmit → oxlint --type-check に移行
  - unbuild → tsdown に移行

## 0.5.0

### Minor Changes

- [#32](https://github.com/tktcorporation/.github/pull/32) [`69db290`](https://github.com/tktcorporation/.github/commit/69db290f4757f65910f41f4557847c3e3d94540c) Thanks [@tktcorporation](https://github.com/tktcorporation)! - README 自動生成機能を追加
  - `pnpm run docs` で README のセクション（機能一覧・コマンド・生成ファイル）を自動生成
  - push コマンド実行時に README を自動更新して PR に含める
  - デフォルトコマンドをインタラクティブ選択に変更
  - 開発者向けドキュメントを CONTRIBUTING.md に移動

## 0.4.1

### Patch Changes

- [#26](https://github.com/tktcorporation/.github/pull/26) [`c490325`](https://github.com/tktcorporation/.github/commit/c4903250a0a7f8f84dae429ac5d7536b02af019f) Thanks [@tktcorporation](https://github.com/tktcorporation)! - ホワイトリスト追加フローを改善
  - ファイル選択 UI を罫線付きツリー形式に変更し、ディレクトリ構造を視覚化
  - ホワイトリスト追加後に moduleList を再パースし、新規ファイルが即座に PUSH 対象に含まれるように修正

## 0.4.0

### Minor Changes

- [#23](https://github.com/tktcorporation/.github/pull/23) [`ec36c47`](https://github.com/tktcorporation/.github/commit/ec36c474aac4e01b30ad018507f5fe7f9a305da2) Thanks [@tktcorporation](https://github.com/tktcorporation)! - push コマンドにホワイトリスト外ファイル検知機能を追加し、モジュール定義を外部化

  ### ホワイトリスト外ファイル検知

  - push 時にホワイトリスト（patterns）に含まれていないファイルを検出
  - モジュールごとにグループ化して選択 UI を表示
  - 選択したファイルを modules.jsonc に自動追加（PR に含まれる）
  - gitignore されているファイルは自動で除外

  ### モジュール定義の外部化

  - モジュール定義をコードから `.ziku/modules.jsonc` に外部化
  - テンプレートリポジトリの modules.jsonc から動的に読み込み
  - `customPatterns` を廃止し modules.jsonc に統合

  ### ディレクトリベースのモジュール設計

  - モジュール ID をディレクトリパスベースに変更（例: `.devcontainer`, `.github`, `.`）
  - ファイルパスから即座にモジュール ID を導出可能に
  - モジュール間のファイル重複を構造的に防止

## 0.3.0

### Minor Changes

- [#14](https://github.com/tktcorporation/.github/pull/14) [`c026ed5`](https://github.com/tktcorporation/.github/commit/c026ed55da57df6599f7c57cdbb5d29c05e3273d) Thanks [@tktcorporation](https://github.com/tktcorporation)! - .gitignore に記載されたファイルを自動的に除外する機能を追加

  - init, diff, push の全コマンドで .gitignore にマッチするファイルを除外
  - ローカルディレクトリとテンプレートリポジトリ両方の .gitignore をチェック
  - クレデンシャル等の機密情報の誤流出を防止

- [#16](https://github.com/tktcorporation/.github/pull/16) [`3d89baa`](https://github.com/tktcorporation/.github/commit/3d89baa1c236998be4cfb72b68b9b4a6480a7b4e) Thanks [@tktcorporation](https://github.com/tktcorporation)! - push コマンドに unified diff を見ながらファイルを選択できる機能を追加
  - デフォルトで差分を表示しながらチェックボックスでファイル選択が可能に
  - `--no-interactive` オプションで従来の確認プロンプトに切り替え可能
  - `--force` オプションは引き続き確認なしで全ファイルを push

## 0.2.0

### Minor Changes

- [#12](https://github.com/tktcorporation/.github/pull/12) [`798d3fb`](https://github.com/tktcorporation/.github/commit/798d3fb332bdffbc4feac24d9ed89a1b510d7fcf) Thanks [@tktcorporation](https://github.com/tktcorporation)! - 双方向同期機能とホワイトリスト形式を追加

  ### 新機能

  - `push` コマンド: ローカル変更を GitHub PR として自動送信
  - `diff` コマンド: ローカルとテンプレートの差分をプレビュー

  ### 破壊的変更

  - モジュール定義を `files` + `excludeFiles` 形式から `patterns` (glob) 形式に移行
  - テンプレート対象ファイルをホワイトリスト形式で明示的に指定するように変更

  ### 使用例

  ```bash
  # 差分を確認
  npx @tktco/ziku diff

  # ローカル変更を PR として送信
  npx @tktco/ziku push --message "feat: DevContainer設定を更新"

  # ドライラン
  npx @tktco/ziku push --dry-run
  ```

- [#10](https://github.com/tktcorporation/.github/pull/10) [`d932401`](https://github.com/tktcorporation/.github/commit/d93240170c298d5469e4c7646c383ac8e6aed90c) Thanks [@tktcorporation](https://github.com/tktcorporation)! - CLI 出力を改善
  - すべてのファイル操作に上書き戦略を適用
  - .ziku.json は常に更新（設定管理ファイルとして特別扱い）
  - セットアップ後にモジュール別説明を表示
  - 全スキップ時は「変更はありませんでした」と表示
  - ts-pattern で網羅的なパターンマッチング
  - Zod スキーマで型安全性を向上

## 0.1.3

### Patch Changes

- [#6](https://github.com/tktcorporation/.github/pull/6) [`91d9a86`](https://github.com/tktcorporation/.github/commit/91d9a86b9097af297c848eaf06ca58736dd552a5) Thanks [@tktcorporation](https://github.com/tktcorporation)! - feat: ビルド時にバージョン情報を埋め込み、実行時に表示するように改善

## 0.1.2

### Patch Changes

- [#4](https://github.com/tktcorporation/.github/pull/4) [`ae7c5e7`](https://github.com/tktcorporation/.github/commit/ae7c5e712b1a16963cd0cd920a92dd589f5e9f84) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix: overwriteStrategy オプションが正しく機能するように修正

  - "prompt" 戦略: ファイルごとにユーザーに上書き確認を表示
  - "skip" 戦略: 既存ファイルをスキップして新規ファイルのみコピー
  - "overwrite" 戦略: 既存ファイルを全て上書き

  また、Vitest によるテスト環境を追加

## 0.1.1

### Patch Changes

- [`c3dcb7a`](https://github.com/tktcorporation/.github/commit/c3dcb7a158a4eedc331fef98433537ed9969c20d) Thanks [@tktcorporation](https://github.com/tktcorporation)! - fix: ignore "init" argument as directory name

  When running `npx ziku init`, the "init" was interpreted as the target directory.
  Now "init" is ignored and files are extracted to the current directory.
