"""Compare fixed gifts and independent configuration clauses, never orders."""
import re
from datetime import datetime,timezone
from decimal import Decimal
from .gift_names import name_parts
from .oms_gifts import dt


def title_matches(expected,actual):
    try:
        core,sizes=name_parts(expected);other,other_sizes=name_parts(actual)
        return core in other and sizes<=other_sizes
    except ValueError:return False


def activity_state(a,at,order_type=None):
    if a.get('status')=='9':return '已终止'
    if a.get('status')!='7':return '活动状态未适配'
    windows=a.get('time_windows',[])
    relevant=[t for t in windows if order_type in {None,'any'} or bool(t.get('isPresell'))==(order_type=='presale')]
    if not relevant:return '订单类型不适用'
    if any(dt(t['tsStartTime'])<=at<=dt(t['tsEndTime']) for t in relevant):return '当前有效'
    return '当前时间不在活动窗口'


def relevant_windows(activity,order_type):
    return [t for t in activity.get('time_windows',[]) if order_type in {None,'any'} or bool(t.get('isPresell'))==(order_type=='presale')]


def covers_period(activity,order_type,start,end):
    cursor=datetime.fromisoformat(start).replace(microsecond=0)
    finish=datetime.fromisoformat(end).replace(microsecond=0)
    for window in sorted(relevant_windows(activity,order_type),key=lambda t:dt(t['tsStartTime'])):
        begin,last=dt(window['tsStartTime']),dt(window['tsEndTime'])
        if last<cursor:continue
        if begin>cursor:return False
        cursor=max(cursor,last)
        if cursor>=finish:return True
    return False


def direct_sku_rule(activity,rule,entry,at,order_type):
    if activity_state(activity,at,order_type)!='当前有效' or activity.get('buyer_memo') or activity.get('seller_memo'):return False
    if activity.get('member_switch')!='0':return False
    settings=activity.get('restrictions',{})
    if settings.get('designationGuidesType') not in {None,'0'} or settings.get('shoppingGuides') or settings.get('firstOrderNotAttend') not in {None,False,'0',0} or settings.get('rdOrderLabels'):return False
    scopes=rule.get('scope',[])
    if not scopes or any(s.get('rdSkuType')!='7' or s.get('has_exclusions') or s.get('has_assembled') for s in scopes):return False
    if not any(str(x.get('pfSkuId'))==entry.sku_id for s in scopes for x in s.get('skuList',[])):return False
    return rule.get('threshold') is not None and Decimal(str(rule['threshold']))==0


def fixed_gift(plan,entry,observation,qianniu):
    at=datetime.fromisoformat(observation['captured_at'])
    data=observation.get('data',{});oms=data.get('oms',{});expected=entry.expected_gift_names
    result={**qianniu,'gift_scope':'fixed','channels':{'qianniu':qianniu,'oms':oms},'diagnosis':[], 'reason_code':'FIXED_COMPARED'}
    def explain(code,status,why,action):
        result.update(reason_code=code,status=status,reason=why,required_action=action)
        result['diagnosis']=[{'why':why,'action':action}]
        return result
    if observation.get('error') or not observation.get('complete'):
        return explain('SOURCE_INCOMPLETE','UNKNOWN','赠品来源读取未完成：'+(observation.get('error') or '回执不完整'),'查看具体来源提示，完成登录或重新读取；不把采集失败当配置错误。')
    if not entry.sku_id:
        cell=entry.source.get('cells',{}).get('sku_id','SKU栏')
        return explain('SKU_MISSING','UNKNOWN',f'原表{cell}未提供SKU，无法定位具体规格；与赠品数量无关。','在本期机制表补齐该行SKU后重新导入。')
    if qianniu['status']=='UNKNOWN':
        return explain('STANDARD_OR_RECEIPT_GAP','UNKNOWN',qianniu['reason'],'按这条提示补齐标准或来源证据，不需要补写原表未要求的数量。')
    if oms.get('state')!='READ_COMPLETE':
        return explain('OMS_INCOMPLETE','UNKNOWN','OMS尚未完成读取，不能确认是否有对应固定赠品。','完成OMS登录或补齐本轮读取。')
    activities=oms.get('activities',[])
    order_type='presale' if '预售' in plan.phase else 'standard' if '现货' in plan.phase else 'any'
    relevant=[]
    for a in activities:
        for rule in a.get('rules',[]):
            matched=[g for g in rule.get('gifts',[]) if expected and any(title_matches(e['name'],g.get('title','')) for e in expected)]
            if matched:relevant.append({'activity_code':a['activity_code'],'state':activity_state(a,at,order_type),'threshold':rule.get('threshold'),'gifts':matched})
    result['related_oms']=relevant
    direct_rules=[(a,r) for a in activities for r in a.get('rules',[]) if direct_sku_rule(a,r,entry,at,order_type)]
    if qianniu['status']=='PASS':
        extras=[(a,r) for a,r in direct_rules if r.get('gifts') and expected is not None and (not expected or any(not any(title_matches(e['name'],g.get('title','')) for e in expected) for g in r['gifts']))]
        if extras:
            return explain('FIXED_DIFFERENCE','FAIL','千牛固定赠品与原表一致，但OMS当前SKU另配置了标准未列出的固定赠品：'+'；'.join(a['activity_code']+' '+ ' + '.join(g.get('title','') for g in r['gifts']) for a,r in extras),'核对这条SKU的额外固定赠品配置或本期标准；未把全店满赠混入比较。')
        return explain('FIXED_MATCHED','PASS',qianniu['reason']+'；仅指商品固定赠品，订单条件加赠另列。','无需处理此项；未写每单数量的赠品仅比较名称。')
    if data.get('gifts'):
        differences=[c.get('reason') for c in qianniu.get('comparisons',[]) if c.get('status')!='PASS']
        return explain('FIXED_DIFFERENCE','FAIL','固定赠品配置与标准不同：'+'；'.join(differences or [qianniu['reason']]),'对照具体赠品名称、规格或原表明确数量核查配置。')
    # OMS can independently prove a fixed SKU rule, but threshold/remark/global
    # candidates must never silently replace a fixed gift requirement.
    direct=[]
    for a,rule in direct_rules:
        if not covers_period(a,order_type,plan.phase_start,plan.phase_end):continue
        gifts=rule.get('gifts',[])
        if any(g.get('alternatives',0)>1 for g in gifts):continue
        if expected and len(gifts)==len(expected) and all(sum(title_matches(e['name'],g.get('title','')) for g in gifts)==1 for e in expected):
            if any(e.get('quantity') is not None and next(g.get('quantity_per_order') for g in gifts if title_matches(e['name'],g.get('title','')))!=e['quantity'] for e in expected):continue
            direct.append((a,rule))
    if len(direct)==1:
        a,rule=direct[0];result['actual']=rule['gifts'];result['fixed_source']='OMS'
        return explain('FIXED_MATCHED_OMS','PASS','OMS在当前SKU配置了无满额、无备注条件的固定赠品，名称及原表明确的每单数量一致。','无需处理；千牛没有记录不等于OMS没有配置。')
    related=data.get('related_sku_ids',[])
    if related:return explain('SKU_CONFIGURED_ELSEWHERE','UNKNOWN','标准SKU '+entry.sku_id+'未找到固定赠品；同商品在SKU '+ '、'.join(related)+' 有配置。','核对标准SKU是否更换或后台是否绑定错规格。')
    evidence='；'.join(f"OMS {x['activity_code']}：{x['state']}"+(f"，门槛{x['threshold']}元" if x['threshold'] is not None else '') for x in relevant)
    if not evidence and oms.get('historical_name_matches'):
        evidence='仅历史活动名称相关：'+'；'.join(x['activity_code']+' '+x['start']+' 至 '+x['end'] for x in oms['historical_name_matches'])+'（名称不作为本期赠品配置证明）'
    why='千牛本期导出未找到该SKU的固定赠品；'+(evidence if evidence else 'OMS本期候选规则也未找到对应赠品。')
    return explain('FIXED_NOT_FOUND','UNKNOWN',why,'核对本期配置位置、是否已赠完撤下或标准是否调整；历史活动不能证明当前已配置。')


def compare_rule(standard,activities,at):
    base={'entry_id':standard['id'],'item_id':'订单加赠规则','sku_id':None,'module':'gift','gift_scope':'order',
          'standard':standard,'expected':standard.get('gifts',[]),'status':'UNKNOWN','actual':[], 'comparisons':[]}
    def end(status,reason,action):return {**base,'status':status,'reason':reason,'required_action':action}
    if standard.get('issues'):return end('UNKNOWN','标准未能完整识别：'+'；'.join(standard['issues']),'核对此条来源单元格，只补齐列出的字段。')
    if not standard.get('gifts'):return end('UNKNOWN','本条标准没有可比较的赠品名称。','在原表写清这条规则的赠品名称。')
    if standard.get('start') and not datetime.fromisoformat(standard['start'])<=at<=datetime.fromisoformat(standard['end']):
        return end('NOT_APPLICABLE','此条标准不在本次采集时间内，作为历史/未来规则参考。','核查过去执行情况需要当时证据，不能用当前配置倒推。')
    current=[];history=[]
    for a in activities:
        for rule in a.get('rules',[]):
            name_match=any(title_matches(e['name'],g.get('title','')) for e in standard['gifts'] for g in rule.get('gifts',[]))
            memo=standard.get('memo');memo_match=bool(memo and memo in re.split('[,，]',a.get('buyer_memo') or ''))
            if not name_match and not memo_match:continue
            if activity_state(a,at,standard.get('order_type'))=='当前有效':current.append((a,rule))
            else:history.append({'activity_code':a['activity_code'],'state':activity_state(a,at,standard.get('order_type'))})
    base['history']=history
    if not current:return end('UNKNOWN','本期当前有效OMS配置未找到这条标准；'+('相关活动：'+'；'.join(x['activity_code']+' '+x['state'] for x in history) if history else '没有名称或备注口令对应的活动。'),'核对本期实际配置渠道；已终止规则不作为当前通过证明。')
    # Exact expected threshold resolves tiers; several equal candidates remain explicit.
    exact=[x for x in current if str(x[1].get('threshold'))==str(standard.get('threshold')) or x[1].get('threshold') is not None and Decimal(str(x[1]['threshold']))==Decimal(str(standard['threshold']))]
    choices=exact or current
    if len(choices)!=1:return end('UNKNOWN','同一标准对应多个当前规则，无法唯一确定配置。','核对规则范围或优先级，不能把多条赠品数量相加。')
    a,rule=choices[0];base.update(activity_code=a['activity_code'],rule_id=rule.get('rule_id'),actual=rule.get('gifts',[]))
    comparisons=[];unknown=[]
    def check(field,expected,actual,passed=None):comparisons.append({'field':field,'expected':expected,'actual':actual,'status':'PASS' if (expected==actual if passed is None else passed) else 'FAIL'})
    if rule.get('threshold') is None:unknown.append('后台门槛字段未提供')
    else:check('满额门槛',Decimal(str(standard['threshold'])),Decimal(str(rule['threshold'])))
    if standard.get('start') and standard.get('end'):
        windows=relevant_windows(a,standard.get('order_type'))
        check('活动时间覆盖标准区间',standard['start']+' 至 '+standard['end'],
              '；'.join(t['tsStartTime']+' 至 '+t['tsEndTime'] for t in windows),
              covers_period(a,standard.get('order_type'),standard['start'],standard['end']))
    else:unknown.append('标准缺少可核对的活动起止时间')
    expected_names=standard['gifts'];actual=rule.get('gifts',[])
    check('赠品名称及规格',' + '.join(e['name'] for e in expected_names),' + '.join(g.get('title','未读到名称') for g in actual),len(expected_names)==len(actual) and all(sum(title_matches(e['name'],g.get('title','')) for g in actual)==1 for e in expected_names))
    if standard.get('memo'):check('备注口令',standard['memo'],a.get('buyer_memo') or '未配置',standard['memo'] in re.split('[,，]',a.get('buyer_memo') or ''))
    elif a.get('buyer_memo'):unknown.append('后台另有备注条件，但标准未明确是否需要')
    if standard.get('member') is not None:
        if a.get('member_switch') in {'0','1'}:check('会员限制','仅会员' if standard['member'] else '不限制','仅会员' if a['member_switch']=='1' else '不限制')
        else:unknown.append('后台会员条件字段未适配')
    elif a.get('member_switch')=='1':unknown.append('后台限制会员，但标准未明确会员要求')
    elif a.get('member_switch') not in {'0','1'}:unknown.append('后台未取得可核对的会员限制字段')
    if a.get('seller_memo'):unknown.append('后台另有卖家备注条件，标准未提供对应要求')
    settings=a.get('restrictions',{})
    if settings.get('designationGuidesType') not in {None,'0'} or settings.get('shoppingGuides'):unknown.append('后台另有限定导购条件，标准未明确')
    if settings.get('rdOrderLabels'):unknown.append('后台另有限定订单标签，标准未明确')
    if settings.get('firstOrderNotAttend') not in {None,False,'0',0}:unknown.append('后台另有限首单条件，标准未明确')
    if any(g.get('alternatives',0)>1 for g in actual):unknown.append('后台存在多种候选赠品，标准未明确选择方式')
    for e in expected_names:
        if e.get('quantity') is None:continue
        match=[g for g in actual if title_matches(e['name'],g.get('title',''))]
        if len(match)!=1 or type(match[0].get('quantity_per_order')) is not int or match[0]['quantity_per_order']<=0:unknown.append('后台未提供可核对的每单赠送数量：'+e['name'])
        else:check('每单数量：'+e['name'],e['quantity'],match[0]['quantity_per_order'])
    if not rule.get('scope'):unknown.append('后台未提供完整适用商品范围')
    for scope in rule.get('scope',[]):
        if scope.get('rdSkuType')!='4' or scope.get('has_exclusions') or scope.get('has_assembled'):unknown.append('后台不是已验证的全店范围，需核对适用商品')
    base['comparisons']=[{**c,'expected':str(c['expected']) if isinstance(c['expected'],Decimal) else c['expected'],'actual':str(c['actual']) if isinstance(c['actual'],Decimal) else c['actual']} for c in comparisons]
    failed=[c for c in comparisons if c['status']=='FAIL']
    if failed:return end('FAIL','后台配置与标准不同：'+'；'.join(c['field']+'（标准 '+str(c['expected'])+'，后台 '+str(c['actual'])+'）' for c in failed),'核对这些配置差异，或确认业务是否已有新版标准。')
    if unknown:return end('UNKNOWN','已核对部分配置，仍缺：'+'；'.join(dict.fromkeys(unknown)),'只确认这些条件，不需要真实下单或证明顾客满足门槛。')
    return end('PASS','本条满额、备注、赠品和当前有效配置与标准一致；核对配置不需要真实订单。','无需处理。')
