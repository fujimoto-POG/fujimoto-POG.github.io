#!/usr/bin/env python3
"""みんなのPOG改 の情報収集ツール（Python 3 標準ライブラリのみ）。

使い方（リポジトリのルートで実行）:
  python3 tools/pog.py results 2026-12-12 2026-12-13           # 成績の確認だけ（data.json は変えない）
  python3 tools/pog.py results 2026-12-12 2026-12-13 --write   # data.json に追加・本賞金加算・updatedAt 更新・過ぎた予定を削除
  python3 tools/pog.py entries                                 # 今週の JRA 出馬表（確定）／特別登録（予定）に指名馬がいるか
  python3 tools/pog.py status                                  # 仮名の馬の正式名・抹消を JRA 一覧で確認して書き込む（Mac なら netkeiba でも確認）
  python3 tools/pog.py news 14                                 # デイリー「うま屋」直近14日の記事から指名馬の記述を抜き出す
  python3 tools/pog.py findid 馬名                              # netkeiba の馬ID を探す
  python3 tools/pog.py stamp status 手動                         # 管理画面に出す「最終更新」を今の時刻にする（status / results / schedule、自動 or 手動）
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


def stamp(key, by=None):
    """管理画面の「最終更新」用に、lastRun[key] を今の日本時間にする。key は status / results / schedule。"""
    if key not in ('status', 'results', 'schedule'):
        raise SystemExit(f'stamp: {key} は status / results / schedule のどれか')
    by = by or ('自動' if os.environ.get('GITHUB_ACTIONS') else '手動')
    d = load()
    d.setdefault('lastRun', {})[key] = {'at': now_jst().strftime('%Y-%m-%d %H:%M'), 'by': by}
    save(d)
    print(f'最終更新を記録: {key} {d["lastRun"][key]["at"]}（{by}）')


def days(a, b):
    x, y = dt.date.fromisoformat(a), dt.date.fromisoformat(b)
    while x <= y:
        yield x.isoformat()
        x += dt.timedelta(days=1)


# ---------- JRA 公式サイト（クラウドからも接続できる） ----------
# ページは https://www.jra.go.jp/JRADB/access{種類}.html に cname を POST して取る（cp932）。
#   S=レース結果  D=出馬表  T=特別レース登録馬
# cname の末尾2桁はチェック値で計算できないので、一覧ページからたどって取る。
VENUE = {'01': '札幌', '02': '函館', '03': '福島', '04': '新潟', '05': '東京',
         '06': '中山', '07': '中京', '08': '京都', '09': '阪神', '10': '小倉'}
GRADE = {'g1': '（GI）', 'g2': '（GII）', 'g3': '（GIII）', 'listed': '（L）'}
_jra = {}
_unfinished = {}  # 日付 -> 結果がまだ出ていないレース数（出馬表からたどったときに分かる）


def jra(cname, kind='S'):
    if (kind, cname) not in _jra:
        body = urllib.parse.urlencode({'cname': cname}).encode()
        _jra[(kind, cname)] = get(f'https://www.jra.go.jp/JRADB/access{kind}.html', data=body, enc='cp932')
    return _jra[(kind, cname)]


def jcodes(s, prefix):
    return sorted(set(re.findall(re.escape(prefix) + r'[0-9A-Za-z]*/[0-9A-F]{2}', s)))


def jra_title(block):
    """レース見出しから「エリカ賞（1勝クラス）」「東京スポーツ杯2歳ステークス（GII）」「2歳新馬」などを作る。"""
    m = re.search(r'<span class="race_name">(.*?)</span>', block, re.S)
    raw = m.group(1) if m else ''
    name = N(re.sub(r'<[^>]+>', '', raw)).strip()
    g = re.search(r'icon_grade_(\w+)\.png', raw)
    cat = re.search(r'<div class="cell category">(.*?)</div>', block, re.S)
    cls = re.search(r'<div class="cell class">(.*?)</div>', block, re.S)
    cat = N(re.sub(r'<[^>]+>', '', cat.group(1))).strip() if cat else ''
    cls = N(re.sub(r'<[^>]+>', '', cls.group(1))).strip() if cls else ''
    if name.startswith('メイクデビュー'):
        return f'{cat}新馬'
    if g and g.group(1) in GRADE:
        return name + GRADE[g.group(1)]
    if 'クラス' in cls and cls not in name:
        return f'{name}（{cls}）'
    return name


def jra_result_days(d8):
    """その日の開催（場ごと）の結果一覧ページの cname。直近は一覧から、古い日は月別ページからたどる。"""
    # 当日（最新の開催日）のページは srl00 / sde01、翌日以降は srl10 / sde10 になる。どちらも受け付ける
    found = [c for c in jcodes(jra('pw01sli00/AF'), 'pw01srl') if c[19:27] == d8]
    if found:
        return found
    seen, todo = set(), ['pw01skl00999999/B3']
    while todo:
        c = todo.pop()
        if c in seen:
            continue
        seen.add(c)
        s = jra(c)
        found = [x for x in jcodes(s, 'pw01srl') if x[19:27] == d8]
        if found:
            return found
        todo += [x for x in jcodes(s, 'pw01skl') if x[9:15] == d8[:6] and x not in seen]
    return []


def jra_result_races(d8):
    """その日の全レースの結果ページの cname。
    JRA の「結果一覧」にその日が載るのは夜遅く（土曜21時半の時点で未掲載だったことがある）。
    出馬表の日別ページ（pw01drl..）には各レースの結果ページへのリンクが当日から付くので、一覧に無ければそちらからたどる。"""
    codes = {}
    def add(page):
        for c in jcodes(page, 'pw01sde'):
            if re.match(r'pw01sde(01|10)\d{20}/', c):
                codes.setdefault(c[9:29], c)   # 同じレースは1つに
    for dc in jra_result_days(d8):
        add(jra(dc))
    if not codes:
        for dc in jcodes(jra('pw01dli00/F3', 'D'), 'pw01drl'):
            if dc[19:27] == d8:
                add(jra(dc, 'D'))
    return sorted(codes.values())


def jra_results(day):
    """その日の全レースの結果: [{raceId, jra, venue, rno, title, prizes, rows:[{horse, place, pop}]}]"""
    d8 = day.replace('-', '')
    out = []
    for rc in jra_result_races(d8):
        m = re.match(r'pw01sde(?:01|10)(\d\d)(\d{4})(\d\d)(\d\d)(\d\d)(\d{8})/', rc)
        if not m or m.group(6) != d8:
            continue
        pp, yy, kk, dd, rr = m.group(1, 2, 3, 4, 5)
        s = jra(rc)
        if '<td class="place">' not in s:
            _unfinished[day] = _unfinished.get(day, 0) + 1
            continue
        pu = re.search(r'<ul class="prize">(.*?)</ul>\s*</div>', s, re.S)
        prizes = [int(x.replace(',', '')) * 10000 for x in re.findall(r'<span class="num">([\d,]+)</span>', pu.group(1))][:5] if pu else []
        rows = []
        for tr in re.findall(r'<tr>\s*<td class="place">.*?</tr>', s, re.S):
            hn = re.search(r'<td class="horse">.*?>([^<>]+)</a>', tr, re.S)
            pl = re.search(r'<td class="place">\s*(.*?)\s*</td>', tr, re.S)
            po = re.search(r'<td class="pop">\s*(\d+)', tr)
            if hn:
                rows.append({'horse': N(hn.group(1)).strip(), 'place': N(re.sub(r'<[^>]+>', '', pl.group(1))).strip() if pl else '',
                             'pop': int(po.group(1)) if po else None})
        out.append({'raceId': f'{yy}{pp}{kk}{dd}{rr}', 'jra': rc, 'venue': VENUE.get(pp, pp), 'rno': int(rr),
                    'title': jra_title(s), 'prizes': prizes, 'rows': rows})
    return out


def jra_entries():
    """今週の出馬表（木曜16時ごろ発表）: [{date, venue, rno, title, url, horses}]"""
    out = []
    for drl in jcodes(jra('pw01dli00/F3', 'D'), 'pw01drl00'):
        s = jra(drl, 'D')
        d8 = drl[19:27]
        date = f'{d8[:4]}-{d8[4:6]}-{d8[6:]}'
        dde = {c[19:21]: c for c in jcodes(s, 'pw01dde01')}
        des = jcodes(s, 'pw01des01')
        if not des:
            continue
        page = jra(des[0], 'D')
        for blk in re.split(r'<li id="syutsuba_', page)[1:]:
            rno = re.match(r'(\d+)R', blk)
            if not rno:
                continue
            rr = f'{int(rno.group(1)):02d}'
            horses = [N(x).strip() for x in re.findall(r'<td class="horse">.*?>([^<>]+)</a>', blk, re.S)]
            url = f'https://www.jra.go.jp/JRADB/accessD.html?CNAME={dde[rr]}' if rr in dde else ''
            out.append({'date': date, 'venue': VENUE.get(drl[9:11], drl[9:11]), 'rno': int(rr),
                        'title': jra_title(blk), 'url': url, 'horses': horses})
    return out


def jra_tokubetsu():
    """特別レース登録馬（日曜発表）: [{date, venue, rno, title, url, horses}]"""
    out = []
    for c in jcodes(jra('pw03trl00/29', 'T'), 'pw03tde00'):
        m = re.match(r'pw03tde00(\d\d)(\d\d)(\d\d)(\d\d)(\d{8})/', c)
        if not m:
            continue
        s = jra(c, 'T')
        d8 = m.group(5)
        horses = [N(re.sub(r'<[^>]+>', '', x)).strip() for x in re.findall(r'<td class="horse">(.*?)</td>', s, re.S)]
        out.append({'date': f'{d8[:4]}-{d8[4:6]}-{d8[6:]}', 'venue': VENUE.get(m.group(1), m.group(1)), 'rno': int(m.group(4)),
                    'title': jra_title(s), 'url': f'https://www.jra.go.jp/JRADB/accessT.html?CNAME={c}', 'horses': horses})
    return out


# ---------- commands ----------
def cmd_results(a, b, write=False):
    d = load()
    by = {h['name']: h for h in d['horses']}
    found = []
    # 開催があるはずの直近の日（土日か出走予定のある日で、昨日以降）に結果が 0 件なら、JRA の掲載待ちとみなして
    # updatedAt をその前日までに留める（進めてしまうと、その日の結果が以後取り込まれなくなるため）
    sched_days = {s['date'] for s in d.get('schedule', [])}
    recent = (now_jst().date() - dt.timedelta(days=1)).isoformat()
    for day in days(a, b):
        races = jra_results(day)
        print(f'{day}: {len(races)} races' + (f'（結果未確定 {_unfinished[day]}）' if _unfinished.get(day) else ''), file=sys.stderr)
        if day >= recent and (_unfinished.get(day) or not races and (
                dt.date.fromisoformat(day).weekday() >= 5 or day in sched_days)):
            nb = (dt.date.fromisoformat(day) - dt.timedelta(days=1)).isoformat()
            if nb < b:
                print(f'{day}: 開催日のはずが結果が未掲載のため、updatedAt は {nb} までにする', file=sys.stderr)
                b = nb
        for r in races:
            for row in r['rows']:
                if row['horse'] in by:
                    found.append({'horse': row['horse'], 'date': day, 'race': f"{r['venue']} {r['title']}",
                                  'rank': row['place'], 'pop': row['pop'], 'raceId': r['raceId'],
                                  'jra': r['jra'], 'prizes': r['prizes']})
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
        elif '除' in f['rank']:
            finish, n = '除外', None
        else:
            finish, n = (f['rank'] or '着外'), None
        prize = f['prizes'][n - 1] if n and n <= len(f['prizes']) else 0
        e = {'date': f['date'], 'race': f['race'], 'finish': finish}
        if f['pop']:
            e['pop'] = f['pop']
        e['raceId'] = f['raceId']
        e['jra'] = f['jra']
        e['prize'] = prize   # そのレースで得た本賞金（画面の「獲得ポイント」）
        added.append((h, e, prize))
        print(f"追加 {h['owner']} {h['name']} {e['date']} {e['race']} {finish} {e.get('pop', '-')}人気 本賞金+{prize // 10000}万円")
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


def cmd_entries():
    """今週の出馬表（確定）と特別登録（予定）に指名馬がいるかを表示する（data.json は変えない）。"""
    d = load()
    names = {h['name']: h['owner'] for h in d['horses']}
    for kind, races in (('確定（出馬表）', jra_entries()), ('予定（特別登録）', jra_tokubetsu())):
        for r in races:
            for hn in r['horses']:
                if hn in names:
                    print(f"{kind} {r['date']} {r['venue']}{r['rno']}R {r['title']} | {hn}（{names[hn]}） | {len(r['horses'])}頭 | {r['url']}")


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


def fix_sameday_links():
    """当日に取り込んだ結果の JRA リンクは当日用（pw01sde01..）なので、翌日以降に通常の（pw01sde10..）へ差し替える。"""
    d = load()
    today = now_jst().date().isoformat()
    todo = {e['date'] for h in d['horses'] for e in h['races']
            if e.get('jra', '').startswith('pw01sde01') and e['date'] < today}
    n = 0
    for day in sorted(todo):
        new = {c[9:29]: c for c in jra_result_races(day.replace('-', '')) if c.startswith('pw01sde10')}
        for h in d['horses']:
            for e in h['races']:
                c = e.get('jra', '')
                if e['date'] == day and c.startswith('pw01sde01') and c[9:29] in new:
                    e['jra'] = new[c[9:29]]
                    n += 1
    if n:
        save(d)
    print(f'JRAリンク: 当日用 {n} 件を通常のリンクに差し替え' if n else 'JRAリンク: 差し替えなし')


def cmd_results_auto():
    """updatedAt の翌日から、今日（17時以降）または昨日までを取り込んで書き込む。"""
    try:
        fix_sameday_links()
    except Exception as ex:
        print('JRAリンクの差し替えに失敗:', ex)
    d = load()
    n = now_jst()
    end = n.date() if n.hour >= 17 else n.date() - dt.timedelta(days=1)
    start = dt.date.fromisoformat(d['updatedAt']) + dt.timedelta(days=1)
    if start > end:
        print(f'成績: 対象日なし（updatedAt={d["updatedAt"]}）')
        return
    cmd_results(start.isoformat(), end.isoformat(), True)


def cmd_entries_auto():
    """JRA の出馬表（木曜16時ごろ発表）にいる馬は「確定」、特別登録（日曜発表）にいる馬は「予定」として schedule に書き込む。"""
    d = load()
    names = {h['name'] for h in d['horses']}
    today = now_jst().date().isoformat()
    sched = d.setdefault('schedule', [])
    changed = []
    entries = jra_entries()
    entered = {(r['date'], hn) for r in entries for hn in r['horses']}
    for r in entries:
        if r['date'] <= d['updatedAt']:
            continue   # 成績を取り込み済みの日（終わったレース）は書かない
        race = f"{r['venue']}{r['rno']}R {r['title']}"
        for hn in r['horses']:
            if hn not in names:
                continue
            if any(x['horse'] == hn and x['date'] == r['date'] and x['type'] == '確定' for x in sched):
                continue
            sched[:] = [x for x in sched if not (x['horse'] == hn and x['type'] == '予定')]
            sched.append({'horse': hn, 'date': r['date'], 'race': race, 'type': '確定', 'checkedAt': today, 'url': r['url']})
            m, dd = int(r['date'][5:7]), int(r['date'][8:])
            add_info(d, today, hn, '確定', f'{m}/{dd} {race}に出走確定（JRA出馬表）', 'JRA出馬表', r['url'])
            changed.append(f"確定 {r['date']} {race} {hn}")
    for r in jra_tokubetsu():
        race = f"{r['venue']}{r['rno']}R {r['title']}"
        for hn in r['horses']:
            if hn not in names or (r['date'], hn) in entered:
                continue
            if any(x['horse'] == hn and x['date'] == r['date'] for x in sched):
                continue
            if any(x['horse'] == hn and x['type'] == '確定' and x['date'] >= today for x in sched):
                continue
            sched.append({'horse': hn, 'date': r['date'], 'race': race, 'type': '予定', 'source': 'JRA特別登録',
                          'checkedAt': today, 'url': r['url']})
            m, dd = int(r['date'][5:7]), int(r['date'][8:])
            add_info(d, today, hn, '出走予定', f'{m}/{dd} {race}へ（特別登録）', 'JRA特別登録', r['url'])
            changed.append(f"予定 {r['date']} {race} {hn}（特別登録）")
    sched[:] = [x for x in sched if x['date'] > d['updatedAt']]
    if changed:
        sched.sort(key=lambda x: (x['date'], x['race'], x['horse']))
    d['infoUpdatedAt'] = today
    save(d)
    print('出走予定:', '、'.join(changed) if changed else '変更なし')


def jra_lists():
    """JRA「競走馬登録・抹消一覧」: (登録 [{name, sire, dam, date}], 抹消 [{name, sire, dam, date}])。直近1か月ほど。"""
    idx = jra('pv156liH1/98', 'V')
    reg, gone = [], []
    for c in sorted(set(re.findall(r'pv1[56][a-z]{3}10\d{8}/[0-9A-F]{2}', idx))):
        s = jra(c, 'V')
        d8 = c[9:17]
        date = f'{d8[:4]}-{d8[4:6]}-{d8[6:]}'
        for tr in re.findall(r'<tr>\s*<th scope="row">.*?</tr>', s, re.S):
            name = N(re.sub(r'<[^>]+>', '', re.search(r'<th scope="row">(.*?)</th>', tr, re.S).group(1))).strip()
            par = re.search(r'<div class="parent">(.*?)</div>', tr, re.S)
            pa = [N(x).strip() for x in re.split(r'<br\s*/?>|</span>\s*<span>', re.sub(r'^\s*<span>|</span>\s*$', '', par.group(1).strip()))] if par else []
            pa = [re.sub(r'<[^>]+>', '', x).strip() for x in pa]
            e = {'name': name, 'sire': pa[0] if pa else '', 'dam': pa[1] if len(pa) > 1 else '', 'date': date}
            (reg if c.startswith('pv15') else gone).append(e)
    return reg, gone


def cmd_names_auto():
    """仮名（provisional）の馬の正式名を JRA の競走馬登録一覧（父・母で照合）から探して書き換える。"""
    d = load()
    today = now_jst().date().isoformat()
    reg, _ = jra_lists()
    changed = []
    for h in d['horses']:
        if not h.get('provisional'):
            continue
        hit = [r for r in reg if r['sire'] == h['sire'] and r['dam'] == h['dam']]
        if not hit:
            continue
        old, new = h['name'], hit[0]['name']
        h['name'], h['formerName'] = new, old
        del h['provisional']
        for x in d.get('schedule', []) + d.get('info', []):
            if x['horse'] == old:
                x['horse'] = new
        url = f"https://db.netkeiba.com/horse/{h['netkeibaId']}/" if h.get('netkeibaId') else None
        add_info(d, today, new, '馬名決定', f'馬名が「{new}」に決定（旧：{old}、{hit[0]["date"][5:].replace("-", "/")}JRA登録）', 'JRA競走馬登録', url)
        changed.append(f'{old} → {new}')
    if changed:
        save(d)
    print('馬名:', '、'.join(changed) if changed else '新たな馬名決定なし')


def cmd_status_auto():
    """JRA の抹消一覧に載った指名馬に status「抹消」を付ける（他の status は触らない）。"""
    d = load()
    today = now_jst().date().isoformat()
    _, gone = jra_lists()
    changed = []
    for h in d['horses']:
        if (h.get('status') or {}).get('label') == '抹消':
            continue
        hit = [g for g in gone if g['name'] == h['name'] and (not g['dam'] or g['dam'] == h['dam'])]
        if not hit:
            continue
        url = f"https://db.netkeiba.com/horse/{h['netkeibaId']}/" if h.get('netkeibaId') else None
        h['status'] = {'label': '抹消', 'note': f"JRA登録抹消（{hit[0]['date'][5:].replace('-', '/')}）", 'source': 'JRA抹消一覧',
                       'checkedAt': today}
        if url:
            h['status']['url'] = url
        add_info(d, today, h['name'], '抹消', f"JRA登録抹消（{hit[0]['date'][5:].replace('-', '/')}）", 'JRA抹消一覧', url)
        changed.append(h['name'])
    d['infoUpdatedAt'] = today
    save(d)
    print('抹消:', '、'.join(changed) if changed else '新たな抹消なし')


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


# ---------- 登録馬紹介（netkeiba。Mac のみ。1回集めれば変わらない情報） ----------
def _cells(html):
    return [re.sub(r'\s+', ' ', re.sub(r'<[^>]+>', '', c).replace('&nbsp;', ' ')).strip()
            for c in re.findall(r'<t[dh][^>]*>(.*?)</t[dh]>', html, re.S)]


def nk_prof(hid):
    """netkeiba の馬ページのプロフィール表 {項目: 値}。"""
    s = get(f'https://db.netkeiba.com/horse/{hid}/')
    m = re.search(r'<table[^>]*class="db_prof_table.*?</table>', s, re.S)
    out = {}
    for th, td in re.findall(r'<th>(.*?)</th>\s*<td[^>]*>(.*?)</td>', m.group(0) if m else '', re.S):
        out[N(re.sub(r'<[^>]+>', '', th)).strip()] = re.sub(r'\s+', ' ', N(re.sub(r'<[^>]+>', '', td))).strip()
    return out


def nk_profile(h):
    """data.json の horses[].profile に入れる内容を作る（評判 note は別に Claude が書く）。"""
    hid = h['netkeibaId']
    pr = nk_prof(hid)
    prof = {'checkedAt': now_jst().date().isoformat(), 'url': f'https://db.netkeiba.com/horse/{hid}/'}
    m = re.match(r'(.+?)\s*\((美浦|栗東|地方|海外)\)', pr.get('調教師', ''))
    if m:
        prof['trainer'], prof['center'] = m.group(1), m.group(2)
    elif pr.get('調教師'):
        prof['trainer'] = pr['調教師']
    for k, key in (('馬主', 'ownerName'), ('生産者', 'breeder'), ('産地', 'area'), ('生年月日', 'birth'),
                   ('セリ取引価格', 'sale'), ('募集情報', 'club')):
        v = pr.get(k, '')
        if v and v not in ('-', '−'):
            prof[key] = v
    # 兄弟：母の産駒一覧から、この馬より年上で、名前が付いた馬
    ped = get(f'https://db.netkeiba.com/horse/ped/{hid}/')
    dam = [i for i, n in re.findall(r'href="(?:https://db\.netkeiba\.com)?/horse/(\w{10})/"[^>]*>\s*([^<]+?)\s*<', ped)
           if N(n).startswith(N(h['dam']))]
    sibs = []
    if dam:
        mare = get(f'https://db.netkeiba.com/horse/mare/{dam[0]}/')
        for tr in re.findall(r'<tr.*?</tr>', mare, re.S):
            c = _cells(tr)
            sid = re.search(r'/horse/(\d{10})/', tr)
            if len(c) < 4 or not c[0].isdigit() or not sid or sid.group(1) == hid:
                continue
            year, name, sex, sire = c[0], c[1], c[2], c[3]
            if int(year) >= int(hid[:4]) or name.endswith(year) or 'の' + year in name:
                continue
            sp = nk_prof(sid.group(1))
            rec = re.search(r'\[(\d+-\d+-\d+-\d+)\]', sp.get('通算成績', ''))
            sibs.append({'name': name, 'year': int(year), 'sex': sex, 'sire': sire,
                         'record': rec.group(1) if rec else '', 'best': sp.get('主な勝鞍', '').replace('-', '').strip()})
    prof['siblings'] = sorted(sibs, key=lambda x: -x['year'])
    return prof


def cmd_profile(owner, write=False):
    """参加者の指名馬の登録馬紹介（厩舎・馬主・生産者・落札額・兄弟）を netkeiba から集める。評判（note）は残す。"""
    d = load()
    for h in d['horses']:
        if h['owner'] != owner or not h.get('netkeibaId'):
            continue
        prof = nk_profile(h)
        old = h.get('profile', {})
        for k in ('note', 'noteSource', 'noteUrl'):
            if k in old:
                prof[k] = old[k]
        print(h['name'], json.dumps(prof, ensure_ascii=False))
        h['profile'] = prof
    if write:
        save(d)
        print('書き込みました')


if __name__ == '__main__':
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        sys.exit(1)
    c, rest = args[0], args[1:]
    if c == 'auto':
        # 成績・出走予定は JRA 公式（クラウドから接続可）。馬名・抹消は netkeiba（クラウドからは拒否されるので失敗しても続ける）
        for step in (cmd_results_auto, cmd_entries_auto, cmd_names_auto, cmd_status_auto):
            try:
                step()
                key = {cmd_results_auto: 'results', cmd_entries_auto: 'schedule'}.get(step)
                if key:
                    stamp(key)   # 成功した処理だけ「最終更新」を記録
            except Exception as e:  # noqa: BLE001
                print(f'{step.__name__}: 失敗（{e}）')
    elif c == 'results':
        cmd_results(rest[0], rest[1] if len(rest) > 1 and not rest[1].startswith('--') else rest[0], '--write' in rest)
        if '--write' in rest:
            stamp('results')
    elif c == 'stamp':
        stamp(rest[0], rest[1] if len(rest) > 1 else None)
    elif c == 'entries':
        cmd_entries()
    elif c == 'status':
        cmd_names_auto()
        cmd_status_auto()
        try:
            cmd_status()
        except Exception as e:  # noqa: BLE001
            print(f'netkeiba の確認は省略（{e}）')
    elif c == 'news':
        cmd_news(*rest)
    elif c == 'profile':
        cmd_profile(rest[0], '--write' in rest)
    elif c == 'findid':
        cmd_findid(rest[0])
    else:
        print(__doc__)
        sys.exit(1)
