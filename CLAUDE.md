# みんなのPOG改 サイト

表示専用の静的サイト。GitHub Pages（リポジトリ `fujimoto-POG/fujimoto-POG.github.io`、ブランチ `main`）で https://fujimoto-pog.github.io に公開。
サーバーや GAS は使わない。成績の更新は Claude が `data.json` を書き換えて push する。

## ファイル
- `index.html` — 画面。`data.json` を読んで表示するだけ。
- `data.json` — すべてのデータ。
- `tools/pog.py` — 情報収集ツール（Python 3 標準ライブラリのみ。追加インストール不要）。リポジトリのルートで実行する。
  - データ元は **JRA 公式サイト**（`www.jra.go.jp/JRADB/access{S|D|T|V}.html` に cname を POST）。netkeiba はクラウド（GitHub Actions・スマホの Claude）からは 403 で拒否されるため、自動の処理には使わない（拒否を回避する工夫もしない）。
  - `python3 tools/pog.py results 開始日 終了日` … その期間の JRA 結果から指名馬の出走を探して表示（着順・人気・本賞金・raceId・JRA リンクまで）。JRA の結果ページは「払戻期間内」（約2か月）のみ。JRA の「結果一覧」にその日が載るのは夜遅く（土曜21時台でも未掲載のことがある）ので、一覧に無い日は出馬表の日別ページ（各レースの結果リンクが当日から付く）からたどる。結果の出ていないレースが残る日や、開催日なのに0件の日は updatedAt を進めない。JRA はレース当日だけページの番号が別の形（結果一覧 `pw01srl00..`・結果 `pw01sde01..`。翌日から `srl10`・`sde10`）になるので両方を受け付ける。当日に取り込んだ結果の `jra` リンクは、次の成績の自動処理で通常の `sde10` に差し替える。`--write` を付けると data.json に追加し、本賞金を加算、`updatedAt` を終了日にし、過ぎた出走予定を消す。
  - `python3 tools/pog.py entries` … 今週の JRA 出馬表（木曜16時ごろ発表 → 確定）と特別レース登録馬（日曜発表 → 予定）に指名馬がいるかを表示。
  - `python3 tools/pog.py status` … JRA「競走馬登録・抹消一覧」で、仮名の馬の正式名（父・母で照合）と抹消を確認して data.json に書き込む。Mac なら続けて netkeiba の 現役／抹消 も並べて表示（クラウドでは省略）。
  - `python3 tools/pog.py news 14` … デイリー「うま屋」の直近14日の記事本文から指名馬の記述を抜き出す（次走・故障・放牧の手がかり）。
  - `python3 tools/pog.py findid 馬名` … netkeiba の馬ID を探す（Mac のみ）。
  - `python3 tools/pog.py profile 参加者名 --write` … 登録馬紹介ページ用に、その参加者の指名馬の厩舎・馬主・生産者・生年月日・落札額（セリ）／募集価格（クラブ）・年上の兄弟（母の産駒の通算成績と主な勝鞍）を netkeiba から集めて `horses[].profile` に書く（Mac のみ。1回集めれば変わらない情報。`note` など手で書いた評判は残す）。
  - `python3 tools/pog.py stamp status 手動` … 管理画面の「最終更新」（`lastRun`）を今の日時にする（status＝馬の状態、results＝成績、schedule＝出走予定）。Claude が状態・成績・予定の作業をしたら最後に必ず実行する（`results --write` と `auto` は自動で記録する）。
  - `python3 tools/pog.py auto` … 成績・出走予定・馬名・抹消をまとめて自動処理（GitHub Actions が使う）。
  ツールの結果だけで足りないとき（スポニチ・報知・日刊・サンスポ・東スポ、クラブ近況など）は WebSearch で補う。

## 公開の確認について
ユーザーは「data.json などをサイトに公開していいですか？」と聞かれずに公開することを希望している（2026-12-10）。POG サイトの作業では、`main` への commit と push を確認なしで行ってよい。ただし data.json が正しい JSON か、schedule の馬名が horses にあるかは push 前に必ず確かめる。

## 自動更新（GitHub Actions・Mac 不要）
- `.github/workflows/auto-update.yml` が `python3 tools/pog.py auto` を実行し、変更があれば `main` に push する。
- 日本時間：土 20:30・日 20:30・月 7:00（成績）、木 19:30・金 19:30（出馬表）。どの回も成績・出走予定・馬名・抹消をまとめて確認する（すべて JRA 公式から）。
  - JRA 出馬表に載った馬は「確定」（同じ馬の「予定」は消す）、特別レース登録馬に載った馬は「予定」（source "JRA特別登録"）。
  - 仮名の馬は JRA の競走馬登録一覧（父・母で照合）に載ったら正式名に書き換える。抹消は JRA 抹消一覧で確認。
  - 1つの処理が失敗しても他は続ける。結果は実行ページの Annotations（ログインなしで見られる）に出る。
  - `tools/` かワークフローを push したときも1回動く（動作確認用）。
  - ニュースからの「予定」と故障・放牧は扱わない（Claude に頼む）。
- GitHub の「Actions」→「自動更新」→「Run workflow」で手動実行もできる。
- 自動更新のコミットがあるので、作業前に必ず `git pull` する。

## 自動更新（Claude の定期タスク）
- 木曜19時の「出走予定・馬の状態（ニュースからの予定・故障・放牧）」は、2026-12-13 に **クラウドの定期タスク**「【毎週木曜】POG出走予定の自動更新（クラウド）」へ移した（Mac 不要。https://claude.ai/code/routines/trig_01CuJfBEKGQD5jvQMKVfnVZ1 、モデル Opus 5.5）。Mac 側の同名タスクと月曜の成績タスクは停止中。
- 毎週 土・日 21時「【毎週土日】POG自動更新の確認」、月曜 7時30分「【毎週月曜】POG自動更新の確認」：GitHub Actions の自動更新が成功したか・公開版が最新かを確かめ、取り込まれた結果を報告する。漏れや失敗があれば直して公開する（2026-12-11 追加）。
- ユーザーの希望で、定期タスクも手動の依頼も、確認なしで公開（commit・push）まで行う。

## スマホ（クラウドの Claude Code）から作業するとき
- このリポジトリを直接 clone した状態で動く。作業後は `main` に commit して push すれば公開される（ブランチや PR は作らない）。
- netkeiba はクラウドからは 403 で拒否される（仕様。回避しない）。成績・出走予定・馬名・抹消は `tools/pog.py` が JRA 公式から取るのでクラウドでも動く。故障・放牧・次走はデイリー（`news`）や WebSearch で調べる。
- JRA・デイリーにも接続できないときは、環境のネットワーク設定が制限されている。
- 確認なしで commit・push まで進め、最後に変更内容の一覧を報告する。

## data.json の形
```json
{
  "season": "2026-2027",
  "updatedAt": "YYYY-MM-DD",          // 成績を確認した日（画面上部「成績」）
  "infoUpdatedAt": "YYYY-MM-DD",      // 出走予定・馬の状態を確認した日（画面上部「情報」）。情報を確認したら変更がなくても今日にする
  "lastRun": {                        // 管理画面の各ボタンの右に出す「最終更新」。自動更新（auto）は成績・出走予定を記録。
    "status": {"at": "YYYY-MM-DD HH:MM", "by": "自動" | "手動"},   // Claude の作業は最後に `python3 tools/pog.py stamp status|results|schedule 自動|手動` を実行する
    "results": {...}, "schedule": {...} },
  "owners": ["コージマン", ...],       // 参加者8人。参加者ボタンはこの順（ユーザー指定）
  "ownerColors": {"ふじえもん": 0, ...}, // 参加者ごとの色番号（index.html の --o0〜--o7）。並び替えても色は変えない
  "info": [{                           // 「情報」タブの履歴。新しい順。消さずに積み上げる
    "date": "YYYY-MM-DD",              // 情報を確認した日
    "horse": "馬名", "kind": "故障" | "放牧" | "抹消" | "確定" | "出走予定" | "復帰" | "その他",
    "text": "12/26 中山 ホープフルS（GI）へ（状態に問題がなければ）",
    "source": "デイリースポーツ", "url": "https://..."   // 任意
  }],
  "schedule": [{                       // 出走予定
    "horse": "馬名", "date": "YYYY-MM-DD", "race": "阪神9R エリカ賞",
    "type": "確定" | "予定",            // 確定=JRA出馬表、予定=netkeiba・新聞・掲示板など
    "source": "スポーツ報知",           // 予定の情報元（確定では不要）
    "checkedAt": "YYYY-MM-DD",          // 確認した日
    "url": "https://...",               // 情報元／JRA出馬表のページ（任意）
    "note": "鞍上未定など（任意）"
  }],
  "horses": [{
    "name": "馬名", "owner": "参加者名", "sire": "父", "dam": "母",
    "formerName": "旧名（任意）", "provisional": true,   // 仮名のときだけ
    "netkeibaId": "2024106455",        // db.netkeiba.com/horse/<ID>/ 。仮名で未登録の馬は無し
    "prize": 9300000,                  // 本賞金（円）。JRA/netkeiba の「本賞金」の累計
    "status": {                        // 馬の状態（任意）。馬名の右に小さく表示。問題がなくなったら消す
      "label": "故障" | "抹消" | "放牧",  // 他の言葉も可（灰色で表示）
      "note": "右前脚骨折・全治6カ月以上", "source": "デイリースポーツ",
      "checkedAt": "YYYY-MM-DD", "url": "https://..." },
    "profile": {                       // 登録馬紹介（任意。tools/pog.py profile で作る）
      "trainer": "上村洋行", "center": "栗東", "ownerName": "TORACING", "breeder": "ノーザンファーム", "area": "安平町",
      "birth": "2024年1月31日",
      "sale": "8,580万円 (2024年 セレクトセール)",   // セリの落札額（無ければ無し）
      "club": "1口:100万円/40口",                    // クラブの募集（画面で募集総額に直す。無ければ無し）
      "siblings": [{ "name": "兄弟名", "year": 2021, "sex": "牡", "sire": "父", "record": "6-2-1-2", "best": "25'安田記念(G1)" }],
      "note": "デビュー前の評判（任意・自分の言葉で短く）", "noteSource": "情報元", "noteUrl": "https://...",
      "checkedAt": "YYYY-MM-DD", "url": "https://db.netkeiba.com/horse/<ID>/" },
    "races": [{ "date": "YYYY-MM-DD", "race": "競馬場 レース名", "finish": "1着", "pop": 3,
                "raceId": "202605050711",                  // netkeiba の race_id（年4+場2+回2+日2+R2）
                "jra": "pw01sde1005202605061120261123/CF",  // JRA 公式結果ページの CNAME
                "prize": 15000000 }]                         // そのレースの本賞金（円。6着以下は0）。結果タブに「獲得 +1,500万円」と小さく出す。合計は horses[].prize と一致させる
    // 新しい順。pop は単勝人気
  }]
}
```
- 戦績（1-0-0-2 など）は `races` の着順から画面側で計算する。データに戦績欄はない。
- `finish` は「N着」「中止」「取消」「除外」のいずれか。中止は着外に数え、取消・除外は数えない。

## 登録馬紹介ページ
- 順位タブの各参加者の右「登録馬紹介」→ `#owner/<参加者名>` に、その参加者の指名馬の成績（1着-2着-3着-4着以下）・本賞金・デビュー前の情報（profile）・兄弟を表示する。
- 2026-12-13 に全80頭の profile を集めた。無い馬は「準備中」、まだ競走馬登録前の馬は厩舎が「未定」と出る（登録されたら `profile 参加者名 --write` で取り直す）。
- デビュー前の評判（note）は確かな出典が見つかった馬だけ、自分の言葉で短く書く（記事の文章はそのまま載せない）。

## 「成績を更新して」と頼まれたとき
1. `updatedAt` の翌日から今日までに、指名馬80頭のうち出走した馬を調べる。基本は `python3 tools/pog.py results 開始日 終了日 --write`（JRA 公式）。以下は手で調べるときの参考（netkeiba は Mac からのみ）。
2. 新しいレースを `races` の先頭に追加する（同じ日付・レース名が既にあれば追加しない）。人気（`pop`）も入れる。
   - 結果ページ `race.netkeiba.com/race/result.html?race_id=...` の `OddsPeople` が人気、`RaceData02` の「本賞金:」が1〜5着の本賞金。
   - 馬ID が分かっている馬は `db.netkeiba.com/horse/result/<ID>/` の成績表でも確認できる。
   - `raceId` も入れる。`jra` は JRA の CNAME で、末尾2桁はチェック値なので計算できない。JRA のページをたどって取る：
     `https://www.jra.go.jp/JRADB/accessS.html` に POST `cname=pw01skl00999999/B3` → 月別 `pw01skl10YYYYMM/..` → 開催日 `pw01srl10{場}{年}{回}{日}{YYYYMMDD}/..` → その中の `pw01sde10{場}{年}{回}{日}{R}{YYYYMMDD}/..` がレースの CNAME（ページは cp932）。
     リンクは `https://www.jra.go.jp/JRADB/accessS.html?CNAME=<CNAME>`。
   - 仮名の馬が正式名で登録されたら `name` を新しい名前に、`formerName` に仮名を入れ、`provisional` を消して `netkeibaId` を付ける。
   - 馬ID 検索は `https://db.netkeiba.com/?pid=horse_list&match=1&word=<UTF-8でURLエンコードした馬名>`（1頭なら馬ページへ転送される。同名が複数なら 2024 年生まれで、`/horse/ped/<ID>/` の父母で照合）。
3. 各馬の `prize` を本賞金の累計に更新する（netkeiba の馬ページの「獲得賞金」は付加賞を含むので、本賞金の合計で揃える）。
4. `updatedAt` を確認日に変える。
5. `schedule` から `date` が `updatedAt` 以前のものを消す（もう走った／過ぎた予定）。
6. commit して push する（ユーザーの希望で、公開前の確認は不要）。そのあと変更した馬・レースの一覧を報告する。
7. 公開後 1〜2 分で反映。https://fujimoto-pog.github.io/data.json で確認する。

## 「出走予定を更新して」と頼まれたとき
ルール（画面側でも同じ判定をしているが、データもこの通りに保つ）：
- 同じ馬に `確定` があれば、その馬の `予定` は消す。
- `date` が `updatedAt` 以前のものは消す（成績更新で日付を越えたら終わり）。

### 確定（JRA 出馬表）— 木曜の夕方以降に実施
0. 基本は `python3 tools/pog.py entries` で確認し、書き込みは自動更新（`auto`）に任せてよい。以下は手で調べるときの参考。
1. 今週末（土日、祝日開催があればその日も）の netkeiba 出馬表 `race.netkeiba.com/race/shutuba.html?race_id=...` を全レース見て、指名馬80頭の名前を探す（レース一覧は `race.netkeiba.com/top/race_list_sub.html?kaisai_date=YYYYMMDD`）。
2. 見つかった馬を `type: "確定"` で入れる。`race` は「場+R レース名」。`url` は JRA の出馬表ページ（`accessD.html` 側。分からなければ netkeiba 出馬表の URL でよい）。
3. その馬の `予定` を消す。

### 予定（報道・掲示板など）— いつでも
1. 指名馬ごとに次走の情報を探す：netkeiba ニュース／馬ページの掲示板、スポーツ紙（スポニチ・報知・日刊・サンスポ・デイリー・東スポ）、JRA の特別登録（日曜発表）、厩舎・クラブの近況など。WebSearch で「馬名 次走」も使う。
2. 情報があった馬だけ `type: "予定"` で入れる。`source` と `checkedAt`、分かれば `url` を必ず付ける。日付が「12月下旬」のように曖昧なら、レースが決まっていればそのレースの開催日を、決まっていなければ入れずに `note` で残すかユーザーに相談する。
3. 古い情報（新しい情報で上書きされたもの）は schedule から消す。確定がある馬は入れない。
   - schedule や status を足した・変えたときは、`info` の先頭にも1件ずつ足す（同じ内容が既にあれば足さない）。info は履歴なので消さない。
   - 最後に `infoUpdatedAt` を今日にする。
4. commit して push する（公開前の確認は不要）。そのあと一覧を報告する。

### 馬の状態（出走予定を集めるときに一緒に確認）
- 馬名：仮名（`provisional: true`）の馬は `netkeibaId` で netkeiba に登録済み（名前が決まるまで「母名の2024」と表示）。`python3 tools/pog.py status`（と自動更新の `auto`）が正式名を見つけると、`name` を新しい名前に、`formerName` に仮名を入れ、`provisional` を消し、schedule・info の馬名も書き換え、info に kind "馬名決定" を足す。
- 抹消：JRA の抹消一覧（`status`・`auto` が自動で確認）。Mac なら netkeiba の馬ページ `db.netkeiba.com/horse/<ID>/` の `<p class="txt_01">` が「抹消」なら `status.label = "抹消"`（「現役」は問題なし。未登録の馬は性別だけが出る）。
- 故障・放牧：ニュースや掲示板、クラブの近況で「骨折」「故障」「放牧」「休養」などが出ていれば入れる。`note` に内容、`source`・`checkedAt`・分かれば `url`。
- 放牧から帰厩した、復帰した、などで状態が終わったら `status` を消し、`info` に kind "復帰" で記録する。
- status を付けたときも `info` に同じ内容を1件足す。

## 確認用プレビュー（Mac で作業するとき）
macOS の権限でデスクトップから直接サーバーを起動できないため、作業用フォルダに `index.html` と `data.json` をコピーして `python3 -m http.server` で表示する。
