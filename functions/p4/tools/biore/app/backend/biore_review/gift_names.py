"""Compare the names and explicit counts in the confirmed standard file."""
import re
import unicodedata
from decimal import Decimal

PACK_SPEC=r'\d+\s*片\s*[/／]\s*(?:包|袋|盒)'


def parse_name_rules(text):
    text=str(text).strip()
    if text in {'无','无赠品','不赠','不送','无赠送'}: return []
    if not text or re.search(r'任选|二选一|随机|或者|或|满.*送|限.*件|[/／|]',re.sub(PACK_SPEC,'',text)):
        raise ValueError('赠品描述含未适配的选择/条件规则，需保留缺口')
    rules=[]
    for part in re.split(r'[+＋、\n]+',text):
        part=part.strip()
        if not part:raise ValueError('赠品描述存在空白项目')
        quantity=None
        matched=re.search(r'\s*[*×xX]\s*(\d+)\s*$',part)
        if matched:
            quantity=int(matched[1]);part=part[:matched.start()].strip()
            if quantity<=0:raise ValueError('赠品数量须大于0')
        else:
            count=re.search(r'(\d+)\s*(?:个|件|支|瓶|袋|包|盒|片|套|份)\s*$',part)
            leading=re.match(r'^(\d+)\s*(?:个|件|支|瓶|袋|包|盒|片|套|份)\s*',part)
            if count:quantity=int(count[1]);part=part[:count.start()].strip()
            elif leading:quantity=int(leading[1]);part=part[leading.end():].strip()
        without_sizes=re.sub(r'\d+(?:\.\d+)?\s*(?:ml|g|克|毫升)','',re.sub(PACK_SPEC,'',part),flags=re.IGNORECASE)
        if re.search(r'[*×\d]|[一二两三四五六七八九十]+(?:个|件|支|瓶|袋|包|盒|片|套|份)',without_sizes) or not part or quantity is not None and quantity<=0:
            raise ValueError('赠品名称或数量格式无法识别')
        rules.append({'name':part,'quantity':quantity})
    if len({r['name'] for r in rules})!=len(rules):raise ValueError('赠品描述有重复名称，数量需明确')
    return rules


def name_parts(text):
    if not isinstance(text,str) or not text.strip():raise ValueError('后台赠品名称缺失')
    normalized=unicodedata.normalize('NFKC',text).lower()
    normalized=re.sub(r'【[^】]*】','',normalized)
    for phrase in ['款式随机发货','款式随机','单拍不发货','随机发货','加赠赠品','小样','biore','碧柔']:
        normalized=normalized.replace(phrase,'')
    # Volumes are exact tokens: 10 ml must never match 110 ml or 10 g.
    sizes=[(format(Decimal(number).normalize(),'f'),unit) for number,unit in re.findall(r'(\d+(?:\.\d+)?)\s*(ml|g|克|毫升|片)',normalized)]
    sizes=[(number,{'克':'g','毫升':'ml'}.get(unit,unit)) for number,unit in sizes]
    normalized=re.sub(r'\d+\s*片\s*[/／]\s*(?:包|袋|盒)','',normalized)
    normalized=re.sub(r'\d+(?:\.\d+)?\s*(?:ml|g|克|毫升|片)','',normalized)
    core=re.sub(r'[\W_\d]+','',normalized)
    if not core:raise ValueError('赠品名称缺少可辨识品名')
    return core,set(sizes)


def compare_names(rules,gifts):
    if not isinstance(rules,list) or not isinstance(gifts,list):raise ValueError('赠品标准或观测列表缺失')
    for gift in gifts:
        if not isinstance(gift,dict) or not isinstance(gift.get('gift_id'),str) or not gift['gift_id'].isdigit() or type(gift.get('quantity')) is not int or gift['quantity']<=0:
            raise ValueError('后台赠品ID或数量无效')
    used=set();comparisons=[];quantity_unchecked=[]
    for rule in rules:
        if not isinstance(rule,dict):raise ValueError('赠品名称标准无效')
        expected_core,expected_sizes=name_parts(rule.get('name'))
        if rule.get('quantity') is not None and (type(rule['quantity']) is not int or rule['quantity']<=0):raise ValueError('赠品标准数量无效')
        candidates=[]
        for i,gift in enumerate(gifts):
            actual_core,actual_sizes=name_parts(gift.get('title'))
            if expected_core in actual_core and expected_sizes<=actual_sizes:candidates.append(i)
        if len(candidates)>1:
            return {'status':'UNKNOWN','reason':'同一标准名称对应多个后台赠品，无法唯一确定','expected':rules,'actual':gifts}
        if not candidates:
            comparisons.append({'expected':rule,'actual':None,'status':'FAIL','reason':'后台未匹配到标准文件中的赠品'})
            continue
        i=candidates[0]
        if i in used:return {'status':'UNKNOWN','reason':'多个标准赠品对应同一后台赠品，无法唯一核对','expected':rules,'actual':gifts}
        used.add(i);gift=gifts[i]
        same=rule.get('quantity') is None or gift['quantity']==rule['quantity']
        comparisons.append({'expected':rule,'actual':gift,'status':'PASS' if same else 'FAIL','reason':'名称一致' if same else '原表明确数量与后台不一致'})
        if rule.get('quantity') is None:quantity_unchecked.append(rule['name'])
    unmatched=[g for i,g in enumerate(gifts) if i not in used]
    failed=bool(unmatched) or any(c['status']=='FAIL' for c in comparisons)
    reason='赠品名称、明确数量或配置范围与标准文件不一致' if failed else '赠品名称及原表明确数量一致'
    if not failed and quantity_unchecked:reason='赠品名称一致；原表未注明的数量未作比较'
    return {'status':'FAIL' if failed else 'PASS','reason':reason,'expected':rules,'actual':gifts,
            'comparisons':comparisons,'unmatched':unmatched,'quantity_not_in_standard':quantity_unchecked}
