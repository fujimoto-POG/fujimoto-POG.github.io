#!/usr/bin/env python3
"""みんなのPOG改 の情報収集ツール（Python 3 標準ライブラリのみ）。

使い方（リポジトリのルートで実行）:
  python3 tools/pog.py results 2026-12-12 2026-12-13           # 成績の確認だけ（data.json は変えない）
  python3 tools/pog.py results 2026-12-12 2026-12-13 --write   # data.json に追加・本賞金加算・updatedAt 更新・過ぎた予定を削除
  python3 tools/pog.py entries 2026-12-12 2026-12-13           # 出馬表／特別登録に指名馬がいるか
  python3 tools/pog.py status                                  # netkeiba で 現役／抹消 を確認
  python3 tools/pog.py news 14                                 # デイリー「うま屋」直近14日の記事から指名馬の記述を抜き出す
  python3 tools/pog.py findid 馬名                              # netkeiba の馬ID を探す
  python3 tools/pog.py auto                                    # 自動更新（GitHub Actions 用）：成績・出走予定（確定／特別登録）・抹消を data.json に書き込む
"""
import datetime as dt
import json
import os
import re
import sys
import time
import unicodedata
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, 'data.json')
UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36'
N = lambda s: unicodedata.normalize('NFKC', s)
ROMAN = {'1': 'I', '2': 'II', '3': 'III'}


def get(url, data=None, enc=None):
    err = None
    for _ in range(3):
        try:
            req = urllib.request.Request(url, data=data, headers={'User-Agent': UA, 'Referer': 'https://race.netkeiba.com/'})
            b = urllib.request.urlopen(req, timeout=30).read()
            time.sleep(0.4)
            if enc:
                return b.decode(enc, 'replace')
            try:
                return b.decode('utf-8')
            except UnicodeDecodeError:
                return b.decode('euc-jp', 'replace')
        except Exception as e:  # noqa: BLE001
            err = e
            time.sleep(2)
    raise err


def load():
    return json.load(open(DATA, encoding='utf-8'))


def save(d):
    open(DATA, 'w', encoding='utf-8').write(json.dumps(d, ensure_ascii=False, indent=1) + '\n')


def days(a, b):
    x, y = dt.date.fromisoformat(a), dt.date.fromisoformat(b)
    while x <= y:
        yield x.isoformat()
        x += dt.timedelta(days=1)


def race_ids(day):
    s = get(f'https://race.netkeiba.com/top/race_list_sub.html?kaisai_date={day.replace("-", "")}')
    return sorted(set(re.findall(r'race_id=(\d{12})', s)))


def race_name(title):
    """'東スポ杯２歳Ｓ(G2) 結果・払戻 | 2026年11月23日 東京11R ...' -> ('東京', 11, '東スポ杯2歳S（GII）')"""
    m = re.match(r'(.*?) (?:結果・払戻|出馬表) \| \d+年\d+月\d+日 (\S+?)(\d+)R', title)
    name = N(m.group(1))
    name = re.sub(r'\(G(\d)\)', lambda g: f'（G{ROMAN[g.group(1)]}）', name)
    name = re.sub(r'\((L|OP)\)', r'（\1）', name)
    name = re.sub(r'\([^)]*クラス\)', '', name)
    return m.group(2), int(m.group(3)), name.strip()


# ---------- JRA 公式結果ページの CNAME ----------
CODE = re.compile(r'pw01s[a-z]{2}[0-9a-z]+/[0-9A-F]{2}')
_jra = {}


def jra(cname):
    if cname not in _jra:
        body = urllib.parse.urlencode({'cname': cname}).encode()
        _jra[cname] = get('https://www.jra.go.jp/JRADB/accessS.html', data=body, enc='cp932')
    return _jra[cname]


def jra_cname(race_id, date):
    pp, yy, kk, dd, rr = race_id[4:6], race_id[0:4], race_id[6:8], race_id[8:10], race_id[10:12]
    d8 = date.replace('-', '')
    want_day, want_race, ym = f'pw01srl10{pp}{yy}{kk}{dd}{d8}', f'pw01sde10{pp}{yy}{kk}{dd}{rr}{d8}', d8[:6]
    seen, todo = set(), ['pw01skl00999999/B3']
    while todo:
        c = todo.pop()
        if c in seen:
            continue
        seen.add(c)
        for x in set(CODE.findall(jra(c))):
            if x.startswith(want_day):
                for y in CODE.findall(jra(x)):
                    if y.startswith(want_race):
                        return y
                return None
            m = re.match(r'pw01skl[01]0(\d{6})/', x)
            if m and m.group(1) == ym and x not in seen:
                todo.append(x)
    return None


# ---------- commands ----------
def cmd_results(a, b, write=False):
    d = load()
    by = {h['name']: h for h in d['horses']}
    found = []
    for day in days(a, b):
        ids = race_ids(day)
        print(f'{day}: {len(ids)} races', file=sys.stderr)
        for rid in ids:
            s = get(f'https://race.netkeiba.com/race/result.html?race_id={rid}')
            if 'HorseList' not in s:
                continue
            venue, rno, name = race_name(re.search(r'<title>(.*?)</title>', s).group(1))
            d2 = re.search(r'class="RaceData02"[^>]*>(.*?)</div>', s, re.S)
            pm = re.search(r'本賞金:([\d,]+)万円', d2.group(1) if d2 else '')
            prizes = [int(x) * 10000 for x in pm.group(1).split(',')] if pm else []
            for row in re.findall(r'<tr[^>]*HorseList[^>]*>.*?</tr>', s, re.S):
                hn = re.search(r'class="HorseNameSpan"[^>]*>\s*([^<]+?)\s*<', row)
                if not hn or hn.group(1) not in by:
                    continue
                rank = re.search(r'class="Rank"[^>]*>\s*([^<\s]*)', row).group(1)
                pop = re.search(r'class="OddsPeople"[^>]*>\s*(\d+)', row)
                found.append({'horse': hn.group(1), 'date': day, 'race': f'{venue} {name}', 'rank': rank,
                              'pop': int(pop.group(1)) if pop else None, 'raceId': rid, 'prizes': prizes})
    added = []
    for f in found:
        h = by[f['horse']]
        if any(e.get('raceId') == f['raceId'] or (e['date'] == f['date'] and e['race'] == f['race']) for e in h['races']):
            print('既にあり', f['horse'], f['date'], f['race'])
            continue
        if f['rank'].isdigit():
            finish, n = f'{f["rank"]}着', int(f['rank'])
        elif '中' in f['rank']:
            finish, n = '中止', None
        elif '取' in f['rank']:
            finish, n = '取消', None
        else:
            finish, n = '除外', None
        prize = f['prizes'][n - 1] if n and n <= len(f['prizes']) else 0
        e = {'date': f['date'], 'race': f['race'], 'finish': finish}
        if f['pop']:
            e['pop'] = f['pop']
        e['raceId'] = f['raceId']
        c = jra_cname(f['raceId'], f['date'])
        if c:
            e['jra'] = c
        added.append((h, e, prize))
        print(f"追加 {h['owner']} {h['name']} {e['date']} {e['race']} {finish} {e.get('pop', '-')}人気 本賞金+{prize // 10000}万円 jra={'あり' if c else 'なし'}")
    if write:
        for h, e, prize in added:
            if e['finish'] in ('取消', '除外'):
                continue
            h['races'].insert(0, e)
            h['races'].sort(key=lambda x: (x['date'], x.get('raceId', '')), reverse=True)
            h['prize'] = h.get('prize', 0) + prize
        d['updatedAt'] = b
        before = len(d.get('schedule', []))
        d['schedule'] = [s for s in d.get('schedule', []) if s['date'] > b]
        save(d)
        print(f'書き込み: {len(added)}件, updatedAt={b}, 過ぎた出走予定を{before - len(d["schedule"])}件削除')
    else:
        print(f'確認のみ: {len(added)}件（--write で data.json に反映）')


def cmd_entries(*dates):
    d = load()
    names = {h['name']: h['owner'] for h in d['horses']}
    for day in dates:
        for rid in race_ids(day):
            s = get(f'https://race.netkeiba.com/race/shutuba.html?race_id={rid}')
            t = re.search(r'<title>(.*?)</title>', s)
            if not t:
                continue
            listed = set(re.findall(r'class="HorseName"[^>]*>.*?title="([^"]+)"', s, re.S))
            mine = sorted(n for n in names if n in listed)
            if not mine:
                continue
            try:
                venue, rno, name = race_name(t.group(1))
            except AttributeError:
                venue, rno, name = '?', int(rid[10:]), N(t.group(1))
            gate = '出馬表（枠順確定）' if re.search(r'class="Waku\d', s) else '登録（枠順前）'
            for n in mine:
                print(f'{day} {venue}{rno}R {name} | {n}（{names[n]}） | {len(listed)}頭 {gate} | https://race.netkeiba.com/race/shutuba.html?race_id={rid}')


JST = dt.timezone(dt.timedelta(hours=9))


def now_jst():
    return dt.datetime.now(JST)


def add_info(d, date, horse, kind, text, source=None, url=None):
    """情報タブ用の履歴（data.json の info、新しい順）に1件足す。同じ内容が既にあれば足さない。"""
    info = d.setdefault('info', [])
    if any(x['horse'] == horse and x['kind'] == kind and x['text'] == text for x in info):
        return
    e = {'date': date, 'horse': horse, 'kind': kind, 'text': text}
    if source:
        e['source'] = source
    if url:
        e['url'] = url
    info.insert(0, e)
    info.sort(key=lambda x: x['date'], reverse=True)


def cmd_results_auto():
    """updatedAt の翌日から、今日（17時以降）または昨日までを取り込んで書き込む。"""
    d = load()
    n = now_jst()
    end = n.date() if n.hour >= 17 else n.date() - dt.timedelta(days=1)
    start = dt.date.fromisoformat(d['updatedAt']) + dt.timedelta(days=1)
    if start > end:
        print(f'成績: 対象日なし（updatedAt={d["updatedAt"]}）')
        return
    cmd_results(start.isoformat(), end.isoformat(), True)


def cmd_entries_auto():
    """今日から6日先までの出馬表・特別登録を見て schedule を書き込む。
    その週の木曜17時以降に載っていれば「確定」（出馬投票済み）、それより前は「予定」（JRA特別登録）。"""
    d = load()
    names = {h['name'] for h in d['horses']}
    n = now_jst()
    today = n.date()
    sched = d.setdefault('schedule', [])
    changed = []
    for i in range(7):
        day = today + dt.timedelta(days=i)
        thu = day - dt.timedelta(days=(day.weekday() - 3) % 7)
        confirmed = today > thu or (today == thu and n.hour >= 17)
        for rid in race_ids(day.isoformat()):
            s = get(f'https://race.netkeiba.com/race/shutuba.html?race_id={rid}')
            t = re.search(r'<title>(.*?)</title>', s)
            if not t:
                continue
            listed = set(re.findall(r'class="HorseName"[^>]*>.*?title="([^"]+)"', s, re.S))
            mine = sorted(x for x in names if x in listed)
            if not mine:
                continue
            try:
                venue, rno, name = race_name(t.group(1))
            except AttributeError:
                venue, rno, name = '?', int(rid[10:]), N(t.group(1))
            race = f'{venue}{rno}R {name}'
            url = f'https://race.netkeiba.com/race/shutuba.html?race_id={rid}'
            for hn in mine:
                same_day = [x for x in sched if x['horse'] == hn and x['date'] == day.isoformat()]
                if confirmed:
                    if any(x['type'] == '確定' for x in same_day):
                        continue
                    sched[:] = [x for x in sched if not (x['horse'] == hn and x['type'] == '予定')]
                    sched.append({'horse': hn, 'date': day.isoformat(), 'race': race, 'type': '確定',
                                  'checkedAt': today.isoformat(), 'url': url})
                    add_info(d, today.isoformat(), hn, '確定', f'{day.month}/{day.day} {race}に出走確定（出馬表）', 'netkeiba出馬表', url)
                    changed.append(f'確定 {day} {race} {hn}')
                else:
                    if same_day:
                        continue
                    sched.append({'horse': hn, 'date': day.isoformat(), 'race': race, 'type': '予定',
                                  'source': 'JRA特別登録', 'checkedAt': today.isoformat(), 'url': url})
                    add_info(d, today.isoformat(), hn, '出走予定', f'{day.month}/{day.day} {race}へ（特別登録）', 'JRA特別登録', url)
                    changed.append(f'予定 {day} {race} {hn}（特別登録）')
    kept = [x for x in sched if x['date'] > d['updatedAt']]
    sched[:] = kept
    if changed:
        sched.sort(key=lambda x: (x['date'], x['race'], x['horse']))
    d['infoUpdatedAt'] = today.isoformat()
    save(d)
    print('出走予定:', '、'.join(changed) if changed else '変更なし')


def cmd_status_auto():
    """netkeiba で「抹消」になった馬に status を付ける（他の status は触らない）。"""
    d = load()
    today = now_jst().date().isoformat()
    changed = []
    for h in d['horses']:
        if not h.get('netkeibaId') or (h.get('status') or {}).get('label') == '抹消':
            continue
        s = get(f"https://db.netkeiba.com/horse/{h['netkeibaId']}/")
        m = re.search(r'<p class="txt_01">\s*(\S+)', s)
        if m and m.group(1) == '抹消':
            h['status'] = {'label': '抹消', 'note': 'JRA登録抹消', 'source': 'netkeiba', 'checkedAt': today,
                           'url': f"https://db.netkeiba.com/horse/{h['netkeibaId']}/"}
            changed.append(h['name'])
            add_info(d, today, h['name'], '抹消', 'JRA登録抹消', 'netkeiba', h['status']['url'])
    d['infoUpdatedAt'] = today
    save(d)
    print('抹消:', '、'.join(changed) if changed else '新たな抹消なし')


def cmd_names_auto():
    """仮名（provisional）の馬の正式名が netkeiba に出ていたら、名前を書き換える。
    netkeiba では名前が決まるまで「母名の2024」と表示される。"""
    d = load()
    today = now_jst().date().isoformat()
    changed = []
    for h in d['horses']:
        if not h.get('provisional'):
            continue
        if not h.get('netkeibaId'):
            print(f"IDなし {h['name']}（findid で母名「{h['dam']}」から探す）")
            continue
        s = get(f"https://db.netkeiba.com/horse/{h['netkeibaId']}/")
        m = re.search(r'horse_title">\s*<h1>\s*(.*?)\s*</h1>', s, re.S)
        new = N(re.sub(r'<[^>]+>', '', m.group(1))).strip() if m else ''
        if not new or new.endswith('の2024') or new == h['name']:
            continue
        old = h['name']
        h['name'], h['formerName'] = new, old
        del h['provisional']
        for x in d.get('schedule', []) + d.get('info', []):
            if x['horse'] == old:
                x['horse'] = new
        add_info(d, today, new, '馬名決定', f'馬名が「{new}」に決定（旧：{old}）', 'netkeiba',
                 f"https://db.netkeiba.com/horse/{h['netkeibaId']}/")
        changed.append(f'{old} → {new}')
    if changed:
        save(d)
    print('馬名:', '、'.join(changed) if changed else '新たな馬名決定なし')


def cmd_status():
    d = load()
    for h in d['horses']:
        if not h.get('netkeibaId'):
            print(f"IDなし {h['name']}（{h['owner']}）")
            continue
        s = get(f"https://db.netkeiba.com/horse/{h['netkeibaId']}/")
        m = re.search(r'<p class="txt_01">\s*(\S+)', s)
        st = m.group(1) if m else '?'
        cur = (h.get('status') or {}).get('label', '')
        if st == '抹消' or cur:
            print(f"{h['name']}（{h['owner']}）netkeiba={st} 現在のstatus={cur or 'なし'}")
    print('（ここに出ない馬は netkeiba で現役または未登録）')


def cmd_news(n_days='14'):
    d = load()
    names = [h['name'] for h in d['horses'] if not h.get('provisional')]
    since = (dt.date.today() - dt.timedelta(days=int(n_days))).strftime('%Y/%m/%d')
    link = re.compile(r'/umaya/news/(\d{4}/\d\d/\d\d)/\d+\.shtml')
    seen, todo = set(), []
    for idx in ['/umaya/pog/', '/umaya/news/', '/umaya/']:
        todo += [m.group(0) for m in link.finditer(get('https://www.daily.co.jp' + idx))]
    while todo:
        p = todo.pop()
        if p in seen or link.match(p).group(1) < since:
            continue
        seen.add(p)
        s = get('https://www.daily.co.jp' + p)
        todo += [m.group(0) for m in link.finditer(s) if m.group(0) not in seen]
        h1 = re.search(r'<h1 class="ttl-main"[^>]*>(.*?)</h1>', s, re.S)
        body = N(re.sub(r'<[^>]+>', '', ' '.join(re.findall(r'<p class="news-detail-desc">(.*?)</p>', s, re.S))))
        for nm in names:
            i = body.find(N(nm))
            if i >= 0:
                print(f'## {nm} | {link.match(p).group(1)} | {N(re.sub("<[^>]+>", "", h1.group(1))) if h1 else ""}')
                print(f'   https://www.daily.co.jp{p}')
                print('   ' + body[max(0, i - 40): i + 220])
    print(f'（{len(seen)}記事を確認）', file=sys.stderr)


def cmd_findid(name):
    url = 'https://db.netkeiba.com/?pid=horse_list&match=1&word=' + urllib.parse.quote(name)
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    r = urllib.request.urlopen(req, timeout=30)
    final = r.geturl()
    m = re.search(r'/horse/(\d{10})/?', final)
    if m:
        print(m.group(1))
        return
    b = r.read()
    try:
        s = b.decode('utf-8')
    except UnicodeDecodeError:
        s = b.decode('euc-jp', 'replace')
    ids = sorted(set(re.findall(r'/horse/(20\d{8})/', s)))
    print('候補（2024年生まれは 2024 で始まる。/horse/ped/<ID>/ で父母を確認）:', ids)


if __name__ == '__main__':
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        sys.exit(1)
    c, rest = args[0], args[1:]
    if c == 'auto':
        cmd_names_auto()
        cmd_results_auto()
        cmd_entries_auto()
        cmd_status_auto()
    elif c == 'results':
        cmd_results(rest[0], rest[1] if len(rest) > 1 and not rest[1].startswith('--') else rest[0], '--write' in rest)
    elif c == 'entries':
        cmd_entries(*rest)
    elif c == 'status':
        cmd_names_auto()
        cmd_status()
    elif c == 'news':
        cmd_news(*rest)
    elif c == 'findid':
        cmd_findid(rest[0])
    else:
        print(__doc__)
        sys.exit(1)
