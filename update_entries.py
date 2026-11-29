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
    # SP版は静的HTMLにrace_idが含まれる（PC版はJSレンダリング必要で取得不可）
    url = f"https://race.sp.netkeiba.com/?pid=race_list&kaisai_date={date_str}"
    html = fetch(url)
    if not html:
        return []
    race_ids = re.findall(r'race_id=(\d{12})', html)
    return list(dict.fromkeys(race_ids))

def get_shutuba_entries(race_id):
    """出馬表から馬名・レース名・レース日付を取得（SP版優先、PC版フォールバック）"""
    venue_code = race_id[4:6]
    race_num = int(race_id[10:12])
    venue = VENUE_MAP.get(venue_code, '')
    default_race_name = f"{venue}{race_num}R"

    # SP版を試す（静的HTML）
    sp_url = f"https://race.sp.netkeiba.com/?pid=race_shutuba&race_id={race_id}"
    html = fetch(sp_url)

    race_date = None
    race_name = ''
    horse_names = []

    if html:
        # 日付を抽出
        date_m = re.search(r'(\d{4})年(\d{1,2})月(\d{1,2})日', html)
        if date_m:
            y, m, d = date_m.groups()
            race_date = f"{y}{int(m):02d}{int(d):02d}"

        # レース名をタイトルから取得
        title_m = re.search(r'<title>([^|<]+)', html)
        if title_m:
            raw = title_m.group(1).strip()
            raw = re.sub(r'\s*出馬表\s*', '', raw).strip()
            if raw and 'netkeiba' not in raw.lower():
                race_name = raw

        # 馬名: HorseNameクラスのdivから取得
        for m in re.finditer(r'class="[^"]*Horse_Name[^"]*"[^>]*>(.*?)</div>', html, re.DOTALL):
            name = clean_html(m.group(1)).strip()
            if name and len(name) >= 2:
                horse_names.append(name)

    # SP版で馬名が取れなければPC版を試す
    if not horse_names:
        pc_url = f"https://race.netkeiba.com/race/shutuba.html?race_id={race_id}"
        html_pc = fetch(pc_url)
        if html_pc:
            if not race_date:
                date_m = re.search(r'(\d{4})年(\d{1,2})月(\d{1,2})日', html_pc)
                if date_m:
                    y, m, d = date_m.groups()
                    race_date = f"{y}{int(m):02d}{int(d):02d}"
            for m in re.finditer(r'class="[^"]*HorseName[^"]*"[^>]*>(.*?)</(?:span|td|div)>', html_pc, re.DOTALL):
                name = clean_html(m.group(1)).strip()
                if name and len(name) >= 2:
                    horse_names.append(name)
            if not horse_names:
                for m in re.finditer(r'href="[^"]*(?:/horse/|horse_id=)\d+[^"]*"[^>]*>([ァ-ヺ]{2,})</a>', html_pc):
                    horse_names.append(m.group(1).strip())

    return race_name or default_race_name, race_date, list(dict.fromkeys(horse_names))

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
            race_name, actual_date, horse_names = get_shutuba_entries(race_id)
            time.sleep(0.3)

            # SP版race_listは複数日分を返すので、日付が一致するもののみ処理
            if actual_date and actual_date != date_str:
                continue

            for name in horse_names:
                if name in pog_horses:
                    formatted_date = f"{date_str[:4]}-{date_str[4:6]}-{date_str[6:]}"
                    source = f"https://race.netkeiba.com/race/shutuba.html?race_id={race_id}"
                    confirmed[name] = {
                        'name': name,
                        'date': formatted_date,
                        'race': race_name or race_id,
                        'status': '確定',
                        'source': source,
                    }
                    print(f"  確定: {name} → {formatted_date} {race_name}")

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
