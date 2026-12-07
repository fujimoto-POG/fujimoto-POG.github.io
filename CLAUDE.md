# みんなのPOG改 サイト

表示専用の静的サイト。GitHub Pages（リポジトリ `fujimoto-POG/fujimoto-POG.github.io`、ブランチ `main`）で https://fujimoto-pog.github.io に公開。
サーバーや GAS は使わない。成績の更新は Claude が `data.json` を書き換えて push する。

## ファイル
- `index.html` — 画面。`data.json` を読んで表示するだけ。
- `data.json` — すべてのデータ。

## data.json の形
```json
{
  "season": "2026-2027",
  "updatedAt": "YYYY-MM-DD",          // 成績を確認した日
  "owners": ["ふじえもん", ...],       // 参加者8人（並び順は固定、表示は賞金順）
  "horses": [{
    "name": "馬名", "owner": "参加者名", "sire": "父", "dam": "母",
    "formerName": "旧名（任意）", "provisional": true,   // 仮名のときだけ
    "netkeibaId": "2024106455",        // db.netkeiba.com/horse/<ID>/ 。仮名で未登録の馬は無し
    "prize": 9300000,                  // 本賞金（円）。JRA/netkeiba の「本賞金」の累計
    "races": [{ "date": "YYYY-MM-DD", "race": "競馬場 レース名", "finish": "1着", "pop": 3,
                "raceId": "202605050711",                  // netkeiba の race_id（年4+場2+回2+日2+R2）
                "jra": "pw01sde1005202605061120261123/CF" }]  // JRA 公式結果ページの CNAME
    // 新しい順。pop は単勝人気
  }]
}
```
- 戦績（1-0-0-2 など）は `races` の着順から画面側で計算する。データに戦績欄はない。
- `finish` は「N着」「中止」「取消」「除外」のいずれか。中止は着外に数え、取消・除外は数えない。

## 「成績を更新して」と頼まれたとき
1. `updatedAt` の翌日から今日までに、指名馬80頭のうち出走した馬を netkeiba などで調べる。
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
5. 変更した馬・レースの一覧をユーザーに見せて確認をもらってから、commit して push する。
6. 公開後 1〜2 分で反映。https://fujimoto-pog.github.io/data.json で確認する。

## 確認用プレビュー
macOS の権限でデスクトップから直接サーバーを起動できないため、作業用フォルダに `index.html` と `data.json` をコピーして `python3 -m http.server` で表示する。
