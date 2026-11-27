"""Read-only schedule import and explicit, one-to-one task comparison."""
from __future__ import annotations

import re
from collections import Counter
from dataclasses import asdict, dataclass, field
from datetime import date, datetime
from pathlib import Path

import openpyxl

from . import DATE_RULE, RULE_VERSION


def normalize_speech(value):
    if not isinstance(value, str):
        raise ValueError('文案必须为文字，不能为空值、数值或公式')
    # Do not remove punctuation, emoji, variation selectors, or zero-width joiners.
    return re.sub(r'\s+', '', value)


def parse_date(value, year=None):
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if not isinstance(value, str):
        raise ValueError('日期缺失或格式无法识别')
    value = value.strip()
    full = re.fullmatch(r'(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:[ T]\d{2}:\d{2}(?::\d{2})?)?', value)
    if full:
        return date(*map(int, full.groups())).isoformat()
    short = re.fullmatch(r'(?:周[一二三四五六日天]\s*)?[（(]?\s*(\d{1,2})/(\d{1,2})\s*[）)]?', value)
    if short and year is not None:
        return date(year, *map(int, short.groups())).isoformat()
    raise ValueError('日期格式不明确，或缺少使用者确认的年份')


@dataclass
class ScheduleRow:
    key: str
    sheet: str
    row: int
    date_raw: str
    day: str
    group: str
    category: str
    speech: str
    errors: list[str] = field(default_factory=list)


def read_schedule(path, year, *, review_only=True):
    if isinstance(year, bool) or not isinstance(year, int) or not 1900 <= year <= 9999:
        raise ValueError('请明确填写排期年份（1900—9999）')
    if Path(path).suffix.lower() != '.xlsx':
        raise ValueError('品牌排期仅支持 .xlsx')
    workbook = openpyxl.load_workbook(path, data_only=False, read_only=False)
    result = []
    try:
        sheets = workbook.worksheets
        if review_only:
            sheets = sheets[:2]
            channels = [re.search(r'(?:^|-)(正价|奥莱)$', s.title) for s in sheets]
            if len(sheets) != 2 or any(m is None for m in channels) or {m[1] for m in channels} != {'正价', '奥莱'}:
                raise ValueError('前两个工作表必须为正价、奥莱排期，请检查文件；不会自动使用HQ或其他工作表')
        for sheet in sheets:
            headers = [sheet.cell(2, i).value for i in range(1, 6)]
            if headers != ['日期', '发布时间', '分类', '投放社群', '参考文案']:
                raise ValueError(f'{sheet.title}：第2行前5列与已验证的排期模板不符，停止导入')

            def cell(row, col):
                for merged in sheet.merged_cells.ranges:
                    if merged.min_row <= row <= merged.max_row and merged.min_col <= col <= merged.max_col:
                        return sheet.cell(merged.min_row, merged.min_col)
                return sheet.cell(row, col)

            for r in range(3, sheet.max_row + 1):
                if not any(sheet.cell(r, c).value is not None for c in range(1, 6)):
                    continue
                values = [cell(r, c) for c in [1, 3, 4, 5]]
                errors = []
                for c in values:
                    if c.data_type in ('f', 'e'):
                        errors.append(f'{c.coordinate} 为公式或Excel错误，不能自动判断')
                raw_day, category, group, speech = [c.value for c in values]
                day = ''
                try:
                    day = parse_date(raw_day, year)
                except ValueError as exc:
                    errors.append(str(exc))
                if not isinstance(speech, str) or not normalize_speech(speech):
                    errors.append('参考文案缺失或不是有效文字')
                result.append(ScheduleRow(f'{sheet.title}!{r}', sheet.title, r, str(raw_day or ''),
                                          day, str(group or ''), str(category or ''),
                                          speech if isinstance(speech, str) else '', errors))
    finally:
        workbook.close()
    if not result:
        raise ValueError('排期表没有可复核记录')
    return result


def suggest_mapping(task, rows):
    """Suggestions only; caller must ask user to confirm them before comparison."""
    name = task.get('name', '')
    match = re.fullmatch(r'(\d{2})(\d{2})(正价|奥莱)-(东区|南区|北区)', name)
    if not match:
        return ''
    month, day, channel, region = match.groups()
    candidates = [r for r in rows if r.day and r.day[5:] == f'{month}-{day}'
                  and r.sheet.endswith('-' + channel) and r.group in (region, channel + '店-' + region)]
    return candidates[0].key if len(candidates) == 1 else ''


def candidate_rows(task, rows):
    """Limit the selector to the active task's scheduled day; never infer its wording match."""
    if task.get('status') != '生效中':
        return []
    match = re.match(r'^(\d{2})(\d{2})(?=$|正价|奥莱|-)', task.get('name', ''))
    if not match:
        # Unknown naming cannot safely narrow the source date; keep confirmation explicit.
        return rows
    month_day = f'{match[1]}-{match[2]}'
    return [r for r in rows if r.day and r.day[5:] == month_day]


def automatic_compare(tasks, rows, *, collection_complete=False):
    """Resolve by task identity/date, never by choosing the closest web wording.

    Equivalent date/text rows share one logical source and retain all provenance.
    Distinct same-day texts remain ambiguous even if one equals the web wording.
    """
    mapping, resolutions = {}, {}
    for task in tasks:
        candidates = []
        match = re.match(r'^(\d{2})(\d{2})(?=$|正价|奥莱|-)', task.get('name', ''))
        if match:
            candidates = candidate_rows(task, rows)
            channel = re.search(r'正价|奥莱', task.get('name', ''))
            if channel:
                candidates = [r for r in candidates if r.sheet.endswith('-' + channel[0]) or channel[0] in r.group]
            region = re.search(r'(东区|南区|北区)$', task.get('name', ''))
            if region:
                candidates = [r for r in candidates if region[0] in r.group]
        groups = {}
        for row in candidates:
            # Invalid rows must not disappear into an apparently valid duplicate.
            identity = (row.day, normalize_speech(row.speech), tuple(row.errors))
            groups.setdefault(identity, []).append(row)
        reason = ''
        if not match:
            reason = '任务名称中没有可明确识别的排期月日，无法自动确定对应内容'
        elif not groups:
            reason = '正价、奥莱两个工作表中未找到任务对应的排期'
        elif len(groups) > 1:
            reason = f'同日存在 {len(groups)} 份不同文案或无效来源，无法唯一确定对应内容'
        else:
            mapping[task.get('id')] = next(iter(groups.values()))[0].key
        resolutions[task.get('id')] = (candidates, reason)

    # Compare each independently: identical brand content may legitimately serve
    # several active tasks. Global task ID/name checks still happen below.
    result = compare(tasks, rows, mapping, DATE_RULE, mapping_confirmed=True,
                     collection_complete=collection_complete, allow_shared_sources=True)
    used = set()
    for record in result['records']:
        candidates, reason = resolutions[record['task_id']]
        record['candidates'] = [asdict(r) for r in candidates]
        used.update(r.key for r in candidates)
        if reason:
            record['reasons'] = [r for r in record['reasons'] if r != '未选择有效的品牌表对应行'] + [reason]
        elif record['source']:
            record['source'] = '；'.join(r.key for r in candidates)
    result['sources'] = [asdict(r) for r in rows if r.key in used]
    result['summary']['matching_mode'] = '按任务月日及明确渠道自动对应；同日相同文案合并；歧义不判通过'
    result['summary']['mapping_confirmed'] = False
    return result


def compare(tasks, rows, mapping, date_rule, *, mapping_confirmed=False, collection_complete=False, allow_shared_sources=False):
    if date_rule != DATE_RULE:
        raise ValueError('开始、结束日期必须均等于排期日期，不支持仅核对开始日期')
    if not mapping_confirmed:
        raise ValueError('必须先确认任务与品牌表原始行的对应关系')
    index = {r.key: r for r in rows}
    if len(index) != len(rows):
        raise ValueError('品牌来源行标识重复')
    id_counts = Counter(t.get('id', '') for t in tasks)
    name_counts = Counter(t.get('name', '') for t in tasks)
    selected_counts = Counter(mapping.get(t.get('id')) for t in tasks if mapping.get(t.get('id')))
    records = []
    for task in tasks:
        reasons = []
        key = mapping.get(task.get('id'))
        source = index.get(key)
        invalid = False
        if not task.get('id') or id_counts[task.get('id')] != 1 or not task.get('name') or name_counts[task.get('name')] != 1:
            reasons.append('任务标识或任务名称缺失/重复，需确认')
            invalid = True
        if task.get('status') != '生效中':
            reasons.append('任务状态不是已验证的生效中')
            invalid = True
        if task.get('error'):
            reasons.append(task['error'])
            invalid = True
        if not source:
            reasons.append('未选择有效的品牌表对应行')
            invalid = True
        elif source.errors:
            reasons.extend(source.errors)
            invalid = True
        if key and selected_counts[key] > 1 and not allow_shared_sources:
            reasons.append('多个网页任务对应同一品牌行，需人工确认后制定共享规则')
            invalid = True
        date_equal = speech_equal = None
        if not invalid:
            try:
                start = parse_date(task.get('start'))
                end = parse_date(task.get('end'))
                if end < start:
                    raise ValueError('网页结束日期早于开始日期')
                date_equal = start == source.day and end == source.day
                if not date_equal:
                    reasons.append('派发日期与排期日期不一致')
                speech = normalize_speech(task.get('speech'))
                if not speech:
                    raise ValueError('网页参考话术为空')
                speech_equal = speech == normalize_speech(source.speech)
                if not speech_equal:
                    reasons.append('参考话术文字不一致')
            except ValueError as exc:
                reasons.append(str(exc))
                invalid = True
        status = '待确认' if invalid else ('一致' if date_equal and speech_equal else '不一致')
        records.append({'task_id': task.get('id', ''), 'task_name': task.get('name', ''),
                        'source': key or '', 'brand_date': source.day if source else '',
                        'web_start': task.get('start', ''), 'web_end': task.get('end', ''),
                        'brand_speech': source.speech if source else '', 'web_speech': task.get('speech', ''),
                        'date_equal': date_equal, 'speech_equal': speech_equal, 'status': status,
                        'reasons': reasons, 'url': task.get('url', '')})
    counts = dict(Counter(r['status'] for r in records))
    if not collection_complete:
        status = '采集未完成，不能形成整批结论'
    elif not records:
        status = '没有生效中任务，未执行内容复核'
    elif counts.get('待确认'):
        status = '存在待确认项目'
    elif counts.get('不一致'):
        status = '存在日期或文案差异'
    else:
        status = '本次生效中任务日期与文案全部一致'
    return {'summary': {'status': status, 'total': len(tasks), 'processed': len(records), 'counts': counts,
                         'collection_complete': collection_complete, 'date_rule': date_rule,
                         'rule_version': RULE_VERSION, 'mapping_confirmed': True},
            'records': records, 'sources': [asdict(r) for r in rows if r.key in {v for v in mapping.values() if v}]}
