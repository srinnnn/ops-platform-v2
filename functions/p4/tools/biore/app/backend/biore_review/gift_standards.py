"""Read gift clauses from the confirmed period, preserving every source cell."""
import re
from datetime import datetime
from openpyxl.utils.cell import column_index_from_string
from .store import canonical,digest
from .gift_names import parse_name_rules
from .smart_import import propose_period


def rule_sources(books,phase,sources=None):
    tag=re.sub(r'现货|预售|抢先|活动|复查|核验','',phase.split('|')[0]).strip()
    available={(artifact,s['name']) for artifact,book in books.items() for s in book['sheets']}
    if sources is not None:
        if not isinstance(sources,list) or len(sources)>200 or any(not isinstance(x,dict) or set(x)!={'artifact_id','sheet'} for x in sources):raise ValueError('加赠来源格式无效，请重新选择工作表')
        chosen=[(x['artifact_id'],x['sheet']) for x in sources]
        if len(set(chosen))!=len(chosen) or any(x not in available for x in chosen):raise ValueError('加赠来源不属于本次文件或工作表重复，请重新选择')
        return sources
    return [{'artifact_id':artifact,'sheet':s['name']} for artifact,book in books.items() for s in book['sheets'] if not s.get('hidden') and re.search('赠品|玩法',s['name']) and (not tag or tag in s['name'] or s['name'].strip() in {'赠品','玩法配置','赠品规则'})]


def extract_standards(books,phase,start,end,sources=None):
    begin,finish=datetime.fromisoformat(start),datetime.fromisoformat(end)
    selected={(x['artifact_id'],x['sheet']) for x in rule_sources(books,phase,sources)}
    found=[]
    for artifact,book in books.items():
        for sheet in book['sheets']:
            name=sheet['name']
            if (artifact,name) not in selected:continue
            rows={}
            for address,cell in sheet['cells'].items():
                m=re.fullmatch(r'([A-Z]+)(\d+)',address)
                if m and cell.get('value') is not None:rows.setdefault(int(m[2]),{})[m[1]]=(address,str(cell['value']))
            for row,cols in sorted(rows.items()):
                for col,(address,raw) in cols.items():
                    if not re.search(r'赠|送|享',raw) or not re.search(r'满\s*\d|备注|预售|随机|任选|抽奖|积分|前\s*\d+[hH小时]|买即赠|加赠',raw):continue
                    # A clause's dates and labels come from its own row/column area.
                    context=[]
                    for previous in range(max(1,row-2),row+1):
                        context.extend((a,t) for c,(a,t) in sorted(rows.get(previous,{}).items(),key=lambda x:column_index_from_string(x[0])) if column_index_from_string(c)<=column_index_from_string(col))
                    period=next((propose_period(t,begin) for a,t in reversed(context) if propose_period(t,begin)),None)
                    if period and (datetime.fromisoformat(period['end'])<begin or datetime.fromisoformat(period['start'])>finish):continue
                    memo=re.search(r'备注\s*[“"「](.+?)[“”"」]',raw)
                    unsupported=re.search(r'抽奖|积分|锁定|兑换|挑战|购物金|核销',raw)
                    pieces=re.split(r'[；;]',raw)
                    for piece in pieces:
                        threshold=re.search(r'满\s*(\d+(?:\.\d+)?)\s*元?',piece)
                        gift=re.search(r'(?:赠送|赠|送|享)\s*(.+)',piece,re.S)
                        issues=[]
                        kind='memo' if '备注' in raw else 'presale' if '预售' in raw else 'threshold'
                        if unsupported:issues.append('该条含'+unsupported[0]+'玩法，尚未适配对应后台配置字段');kind='unsupported'
                        if not threshold:issues.append('标准未明确可比较的满额门槛')
                        if kind=='memo' and not memo:issues.append('标准提到备注，但没有明确备注口令')
                        if not period:issues.append('此条规则未取得明确起止时间，请确认它适用于本期')
                        gift_text=re.sub(r'[（(][^）)]*(?:限量|份|价值|效期)[^）)]*[）)]','',gift[1] if gift else '')
                        gift_text=re.sub(r'限量\s*\d+\s*(?:份|件|个)?','',gift_text).strip()
                        gifts=[]
                        try:
                            if gift_text in {'','品'}:raise ValueError('该条赠品名称位置未能识别，保留原文待确认')
                            gifts=parse_name_rules(gift_text)
                        except ValueError as error:issues.append(str(error))
                        rule={'kind':kind,'threshold':threshold[1] if threshold else None,'memo':memo[1].strip() if memo else None,
                              'member':False if re.search(r'不限会员|非会员|不限制会员',raw) else True if '会员' in raw else None,'order_type':'presale' if '预售' in raw or '预售' in phase else 'standard' if '现货' in phase else 'any',
                              'gifts':gifts,'start':period['start'] if period else None,'end':period['end'] if period else None,'issues':issues,
                              'source':[{'artifact_id':artifact,'sheet':name,'cell':address,'raw':raw,'context':[{'cell':a,'raw':t} for a,t in context]}]}
                        key={k:v for k,v in rule.items() if k!='source'}
                        rule['id']='gift-rule-'+digest(canonical(key).encode())[:20]
                        old=next((r for r in found if r['id']==rule['id']),None)
                        if old:old['source']+=rule['source']
                        else:found.append(rule)
    return found
