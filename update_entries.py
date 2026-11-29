#!/usr/bin/env python3
"""
POG指名馬の確定出走情報をNetKeibaから取得してpog-data.jsonを更新する
"""
import json
import re
import sys
import time
from datetime import date, timedelta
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
            print(f"Error {url}: {e}", file=sys.stderr)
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
    url = f"https://race.netkeiba.com/top/race_list.html?kaisai_date={date_str}"
    html = fetch(url)
    if not html:
        return []
    race_ids = re.findall(r'race_id=(\d{12})', html)
    return list(dict.fromkeys(race_ids))

def get_shutuba_entries(race_id):
    """出馬表から馬名とレース名を取得"""
    url = f"https://race.netkeiba.com/race/shutuba.html?race_id={race_id}"
    html = fetch(url)
    if not html:
        return None, []

    # レース名を複数パターンで取得
    race_name = ''
    for pattern in [
        r'<h1[^>]*class="[^"]*RaceName[^"]*"[^>]*>(.*?)</h1>',
        r'<div[^>]*class="[^"]*RaceName[^"]*"[^>]*>(.*?)</div>',
        r'<title>([^|<]+)',
    ]:
        m = re.search(pattern, html, re.DOTALL)
        if m:
            name = clean_html(m.group(1))
            if name and 'netkeiba' not in name.lower() and len(name) > 1:
                race_name = name
                break

    if not race_name:
        venue_code = race_id[4:6]
        race_num = int(race_id[10:12])
        venue = VENUE_MAP.get(venue_code, '')
        race_name = f"{venue}{race_num}R"

    # 馬名を出馬表テーブルから取得（複数パターン）
    horse_names = []

    # パターン1: HorseName クラス内のリンクテキスト
    for m in re.finditer(r'class="[^"]*HorseName[^"]*"[^>]*>(.*?)</(?:span|td|div)>', html, re.DOTALL):
        name = clean_html(m.group(1)).strip()
        if name and len(name) >= 2:
            horse_names.append(name)

    # パターン2: horse IDへのリンクテキスト（カタカナのみ）
    if not horse_names:
        for m in re.finditer(r'href="[^"]*(?:/horse/|horse_id=)\d+[^"]*"[^>]*>([ァ-ヺ]{2,})</a>', html):
            horse_names.append(m.group(1).strip())

    return race_name, list(dict.fromkeys(horse_names))

def main():
    base_dir = Path(__file__).parent
    seed_js_path = base_dir / 'seed.js'
    pog_data_path = base_dir / 'pog-data.json'

    pog_horses = get_pog_horses(seed_js_path)
    print(f"POG指名馬: {len(pog_horses)}頭")

    with open(pog_data_path, encoding='utf-8') as f:
        pog_data = json.load(f)

    today = date.today()
    # 今日から8日後まで確認
    check_dates = [(today + timedelta(days=i)).strftime('%Y%m%d') for i in range(8)]

    confirmed = {}  # horse_name -> entry dict

    for date_str in check_dates:
        race_date = f"{date_str[:4]}-{date_str[4:6]}-{date_str[6:]}"
        race_ids = get_race_ids_for_date(date_str)
        if not race_ids:
            continue
        print(f"{race_date}: {len(race_ids)}レース", flush=True)

        for race_id in race_ids:
            race_name, horse_names = get_shutuba_entries(race_id)
            time.sleep(0.3)

            for name in horse_names:
                if name in pog_horses:
                    source = f"https://race.netkeiba.com/race/shutuba.html?race_id={race_id}"
                    confirmed[name] = {
                        'name': name,
                        'date': race_date,
                        'race': race_name or race_id,
                        'status': '確定',
                        'source': source,
                    }
                    print(f"  確定: {name} → {race_date} {race_name}")

    if not confirmed:
        print("対象期間に確定出走馬なし")
        return

    # pog-data.json を更新
    existing = list(pog_data.get('upcoming', []))
    for name, entry in confirmed.items():
        idx = next((i for i, e in enumerate(existing) if e['name'] == name), -1)
        if idx >= 0:
            existing[idx] = entry
        else:
            existing.append(entry)

    existing.sort(key=lambda x: x['date'])
    pog_data['upcoming'] = existing

    with open(pog_data_path, 'w', encoding='utf-8') as f:
        json.dump(pog_data, f, ensure_ascii=False)

    print(f"完了: {len(confirmed)}頭を更新")

if __name__ == '__main__':
    main()
