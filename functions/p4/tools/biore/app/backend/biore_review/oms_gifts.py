"""Validate fresh read-only OMS receipts; never executes remote requests."""
from datetime import datetime,timezone,timedelta
from .store import canonical,digest

SHOP='碧柔天猫官方旗舰店（新）'
CODE='BIORE0S04'

def dt(value):
    if not isinstance(value,str):raise ValueError('OMS时间缺失')
    return datetime.fromisoformat(value.replace(' ','T')).replace(tzinfo=timezone(timedelta(hours=8)))

def overlaps(activity,start,end):
    slots=activity.get('spInfoTimeSlotList')
    if not isinstance(slots,list) or not slots:raise ValueError('OMS生效时间列表缺失')
    for t in slots:
        if dt(t['tsEndTime'])<=dt(t['tsStartTime']):raise ValueError('OMS生效窗口无效')
    return any(dt(t['tsStartTime'])<=end and dt(t['tsEndTime'])>=start for t in slots)

def validate_oms(batch,plan,run):
    if plan.shop_name!='碧柔官方旗舰店':raise ValueError('当前OMS店铺仅适配碧柔官方旗舰店')
    if not isinstance(batch,dict) or batch.get('scope')!='oms_tail_readonly_v1':raise ValueError('OMS完整范围证明缺失')
    now=datetime.now(timezone.utc);started=datetime.fromisoformat(run['started_at'])
    def receipt(r,endpoint):
        if not isinstance(r,dict) or set(r)!={'query','data','received_at','fields_sha256','shop_code','shop_name'}:raise ValueError('OMS回执结构无效')
        if r['shop_code']!=CODE or r['shop_name']!=SHOP:raise ValueError('OMS店铺不一致')
        at=datetime.fromisoformat(r['received_at'])
        if at.tzinfo is None or at<started-timedelta(seconds=2) or at>now+timedelta(seconds=30) or now-at>timedelta(minutes=15):raise ValueError('OMS回执不是本轮新鲜证据')
        if r['query'].get('endpoint')!=endpoint or digest(canonical(r['data']).encode())!=r['fields_sha256']:raise ValueError('OMS查询来源或字段哈希不一致')
        return r['data']
    def listing(rows):
        if not isinstance(rows,list) or not 1<=len(rows)<=100:raise ValueError('OMS分页回执缺失')
        total=rows[0].get('data',{}).get('total')
        if type(total) is not int or not 0<=total<=2000 or len(rows)!=max(1,(total+19)//20):raise ValueError('OMS分页数量不一致')
        all=[]
        for p,r in enumerate(rows):
            d=receipt(r,'searchSpInfoList')
            expected={'params':{'spInfoOrderExtList':[{'specialType':None}],'_submitted':True,'_submitting':False},'page':{'size':20,'start':p*20,'skip':p*20},'httpOptions':{'responseType':'json'},'_cache':False,'_loading':False,'_noEmitOnError':False,'sorts':[{'field':'createTime','type':'desc'}]}
            if r['query'].get('body')!=expected or d.get('page')!=p or d.get('total')!=total or len(d.get('activities',[]))!=max(0,min(20,total-p*20)):raise ValueError('OMS全局分页范围不一致')
            all.extend(d['activities'])
        if len({a['id'] for a in all})!=total:raise ValueError('OMS活动重复')
        if any(a.get('shopCode')!=CODE or a.get('shopName')!=SHOP for a in all):raise ValueError('OMS列表混入其他店铺')
        return all
    activities=listing(batch.get('pages'))
    if listing(batch.get('after_pages'))!=activities:raise ValueError('OMS列表在查询期间变化')
    start,end=datetime.fromisoformat(plan.phase_start),datetime.fromisoformat(plan.phase_end)
    selected=[a for a in activities if overlaps(a,start,end)]
    details=batch.get('details')
    if not isinstance(details,list) or len(details)!=len(selected) or len(selected)>100:raise ValueError('OMS本期活动详情缺失')
    output=[]
    for a,r in zip(selected,details):
        d=receipt(r,'searchSingleSpInfo')
        if r['query'].get('body')!={'spDocNo':a['spDocNo'],'shopCode':CODE,'id':a['id']}:raise ValueError('OMS详情查询对象不一致')
        if any(d.get(k)!=v for k,v in a.items()) or not isinstance(d.get('spRuleList'),list):raise ValueError('OMS详情与活动列表不一致')
        output.append(d)
    after=batch.get('after_details')
    if not isinstance(after,list) or len(after)!=len(details):raise ValueError('OMS详情复查缺失')
    for before,r in zip(details,after):
        if receipt(r,'searchSingleSpInfo')!=before['data'] or r['query']!=before['query']:raise ValueError('OMS规则在查询期间变化')
        if r['received_at']<before['received_at']:raise ValueError('OMS详情复查时间乱序')
    return output

def entry_rules(activities,entry=None):
    """Expose applicable candidates, keeping unsupported scopes explicit."""
    out=[]
    for a in activities:
        rules=[]
        for r in a['spRuleList']:
            scopes=r.get('spRuleDetailList',[])
            # Observed OMS type 7 is explicit platform SKU inclusion; type 4 all goods.
            if entry is not None and scopes and all(s.get('rdSkuType')=='7' and not any(str(x.get('pfSkuId'))==entry.sku_id for x in s.get('skuList',[])) for s in scopes):continue
            gifts=[{'code':s.get('skuCode'),'title':s.get('skuName'),'quantity_per_order':g.get('once'),
                    'selection_mode':g.get('giftApply'),'alternatives':len(g.get('spGiftSkuList',[]))}
                   for g in r.get('spGiftList',[]) for s in g.get('spGiftSkuList',[])]
            rules.append({'rule_id':r.get('id'),'threshold':r.get('rulePrice'),'priority':r.get('rulePriority'),
                          'scope':scopes,'gifts':gifts,'assessment':'条件待确认；未将候选赠品计为确定赠送'})
        if rules:out.append({'activity_id':a['id'],'activity_code':a['spDocNo'],'name':a['spName'],
                            'status':a['status'],'status_label':{'7':'进行中','9':'已终止'}.get(a['status'],'未适配状态'),
                            'time_windows':a['spInfoTimeSlotList'],'buyer_memo':a.get('buyerMemo'),'seller_memo':a.get('sellerMemo'),
                            'order_type':a.get('orderType'),'application_mode':a.get('spApply'),'member_switch':a.get('attendPromotionMemberSwitch'),
                            'restrictions':{k:a.get(k) for k in ['designationGuidesType','shoppingGuides','repeatAttendCheck','maxApplyNum','firstOrderNotAttend','rdOrderLabels','groupNo','groupName','spOrderSourceTypes']},'rules':rules})
    return {'state':'READ_COMPLETE','shop_name':SHOP,'shop_code':CODE,'activities':out,
            'note':'候选规则分别展示；满额口径、备注、人群、预售、随机及叠加条件未确认前不作通过证明'}
