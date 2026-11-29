#!/usr/bin/env python3
import json
import re
import sys
import time
from datetime import date, timedelta, datetime, timezone
from pathlib import Path
import urllib.request
import urllib.error

HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
    'Referer': 'https://race.netkeiba.com/',
}

VENUE_MAP = {
    '01': '札幌', '02': '函館', '03': '福島', '04': '新潟',
    '05': '東京', '06': '中山', '07': '中京', '08': '京都',
    '09': '阪神', '10': '小倉',
}

def fetch(url, retries=3):
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
                try:
                    return raw.decode('utf-8')
                except UnicodeDecodeError:
                    return raw.decode('euc-jp', errors='replace')
        except urllib.error.HTTPError as e:
            print(f"HTTP {e.code}: {url}", file=sys.stderr)
            if e.code == 404:
                return None
            if i < retries - 1:
                time.sleep(2 ** i)
        except Exception as e:
            print(f"Error: {url}: {e}", file=sys.stderr)
            if i < retries - 1:
                time.sleep(2 ** i)
    return None

def clean_html(s):
    text = re.sub(r'<[^>]+>', ' ', s)
    return re.sub(r'\s+', ' ', text).strip()

def get_pog_horses(seed_js_path):
    content = Path(seed_js_path).read_text(encoding='utf-8')
    match = re.search(r'window\.POG_SEED\s*=\s*(\[.*?\]);', content, re.DOTALL)
    if not match:
        raise ValueError("seed.js に POG_SEED が見つかりません")
    horses = json.loads(match.group(1))
    return {h['name']: h for h in horses}

def get_race_ids_for_date(date_str):
    # SP版はJavaScript不要で静的HTMLにrace_idが含まれる
    url = f"https://race.sp.netkeiba.com/?pid=race_list&kaisai_date={date_str}"
    html = fetch(url)
    if not html:
        return []
    race_ids = re.findall(r'race_id=(\d{12})', html)
    return list(dict.fromkeys(race_ids))

def get_race_results(race_id):
    # SP版: 静的HTMLで結果を取得できる（db版はJSレンダリング必要）
    url = f"https://race.sp.netkeiba.com/?pid=race_result&race_id={race_id}"
    html = fetch(url)
    if not html:
        return None, None, []

    # タイトルから日付を抽出 (例: "京都２歳Ｓ | 2026年11月28日 京都11R ...")
    race_date = None
    date_match = re.search(r'(\d{4})年(\d{1,2})月(\d{1,2})日', html)
    if date_match:
        y, m, d = date_match.groups()
        race_date = f"{y}{int(m):02d}{int(d):02d}"

    # タイトルからレース名を抽出
    race_name = ''
    title_match = re.search(r'<title>([^|<]+)', html)
    if title_match:
        raw = title_match.group(1).strip()
        race_name = re.sub(r'\s*結果・払戻\s*', '', raw).strip()

    # ResultRefundテーブル（着順表）を解析
    table_match = re.search(
        r'<table[^>]*class="[^"]*ResultRefund[^"]*"[^>]*>(.*?)</table>',
        html, re.DOTALL
    )
    if not table_match:
        return race_name, race_date, []

    table_html = table_match.group(1)
    rows = re.findall(r'<tr[^>]*>(.*?)</tr>', table_html, re.DOTALL)

    results = []
    for row in rows[1:]:
        cells = re.findall(r'<td[^>]*>(.*?)</td>', row, re.DOTALL)
        if len(cells) < 4:
            continue
        # cells[0]="1 着" (clean_htmlがタグをスペース置換のため)
        place_text = clean_html(cells[0]).replace('着', '').strip()
        if not place_text.isdigit():
            continue
        place = int(place_text)
        # Horse_Name divがあればそれを使用、なければ最初の単語
        name_div = re.search(r'<div[^>]*class="[^"]*Horse_Name[^"]*"[^>]*>(.*?)</div>', cells[3], re.DOTALL)
        horse_name = clean_html(name_div.group(1)).strip() if name_div else clean_html(cells[3]).split()[0]
        if not horse_name:
            continue
        popularity = 0
        if len(cells) >= 6:
            pop_text = clean_html(cells[5])
            pop_match = re.search(r'(\d+)人気', pop_text)
            if pop_match:
                popularity = int(pop_match.group(1))
        results.append({'place': place, 'name': horse_name, 'popularity': popularity, 'prize': 0})

    return race_name, race_date, results

def venue_name(race_id):
    return VENUE_MAP.get(race_id[4:6], race_id[4:6])

def result_key(horse_name, date_str, race_id):
    formatted_date = f"{date_str[:4]}-{date_str[4:6]}-{date_str[6:8]}"
    return f"{horse_name}|{formatted_date}|{venue_name(race_id)}|{int(race_id[10:12])}"

def main():
    base_dir = Path(__file__).parent
    seed_js_path = base_dir / 'seed.js'
    pog_data_path = base_dir / 'pog-data.json'

    pog_horses = get_pog_horses(seed_js_path)
    print(f"POG馬数: {len(pog_horses)}頭")

    with open(pog_data_path, encoding='utf-8') as f:
        pog_data = json.load(f)

    covered_through = pog_data.get('coveredThrough', '')
    if covered_through:
        start_date = date.fromisoformat(covered_through) + timedelta(days=1)
    else:
        start_date = date.today() - timedelta(days=7)

    end_date = date.today()

    if start_date > end_date:
        print("すでに最新の状態です")
        return

    print(f"対象期間: {start_date} ～ {end_date}")

    existing_keys = {r.get('key', '') for r in pog_data.get('results', [])}
    new_results = []

    current = start_date
    while current <= end_date:
        date_str = current.strftime('%Y%m%d')
        race_ids = get_race_ids_for_date(date_str)
        if race_ids:
            print(f"{date_str}: {len(race_ids)}レース")

        for race_id in race_ids:
            race_name, race_date, results = get_race_results(race_id)
            if not results:
                time.sleep(0.5)
                continue
            # SP版は複数日分のIDを返すため、実際のレース日付と一致するもののみ処理
            if race_date and race_date != date_str:
                time.sleep(0.3)
                continue

            formatted_date = current.strftime('%Y-%m-%d')
            venue = venue_name(race_id)
            race_num = int(race_id[10:12])
            full_race_name = f"{venue}{race_num}R {race_name}" if race_name else f"{venue}{race_num}R"

            for result in results:
                if result['name'] not in pog_horses:
                    continue
                key = result_key(result['name'], date_str, race_id)
                if key in existing_keys:
                    continue
                entry = {
                    'name': result['name'],
                    'date': formatted_date,
                    'race': full_race_name,
                    'place': result['place'],
                    'popularity': result['popularity'],
                    'pointChange': result['prize'],
                    'resultSource': f"https://db.netkeiba.com/race/{race_id}/",
                    'key': key,
                }
                new_results.append(entry)
                existing_keys.add(key)
                print(f"  {result['name']} {result['place']}着 ({full_race_name}) 賞金{result['prize']:,}円")

            time.sleep(0.5)

        current += timedelta(days=1)
        time.sleep(0.3)

    if new_results:
        pog_data['results'] = new_results + pog_data.get('results', [])
        pog_data['resultAppliedAt'] = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')
        # 直近開催の確認フィールドを自動更新
        pog_data['resultsReviewedAt'] = end_date.isoformat()
        if start_date == end_date:
            pog_data['reviewedRecent'] = f"{start_date.month}/{start_date.day}のJRAレース"
        else:
            pog_data['reviewedRecent'] = f"{start_date.month}/{start_date.day}〜{end_date.month}/{end_date.day}のJRAレース"
        print(f"\n{len(new_results)}件の新しい成績を追加しました")
    else:
        print("\n新しい成績はありませんでした")

    today_str = date.today().isoformat()
    pog_data['checkedAt'] = today_str
    pog_data['coveredThrough'] = end_date.isoformat()
    if not pog_data.get('coveredSince'):
        pog_data['coveredSince'] = start_date.isoformat()

    with open(pog_data_path, 'w', encoding='utf-8') as f:
        json.dump(pog_data, f, ensure_ascii=False, separators=(',', ':'))

    print(f"pog-data.json を更新しました (coveredThrough: {end_date.isoformat()})")

if __name__ == '__main__':
    main()
