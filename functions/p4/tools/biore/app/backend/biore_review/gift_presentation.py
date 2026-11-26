"""Read-only business wording for saved gift reports; never re-evaluate evidence."""
from copy import deepcopy
from datetime import datetime, timezone, timedelta


def timestamp(value):
    if not value:return None
    try:
        parsed=datetime.fromisoformat(str(value).replace('Z','+00:00'))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone(timedelta(hours=8)))
    except (TypeError,ValueError):return None


def gift_names(gifts):
    if not isinstance(gifts,list):return ''
    return ' + '.join(str(g.get('name') or g.get('title') or ('赠品编号'+str(g['gift_id']) if g.get('gift_id') else '名称未读清')) for g in gifts)


def period_state(start,end,at):
    begin,last=timestamp(start),timestamp(end)
    if not at or not begin or not last:return '时间未确认'
    if last<at:return '赠送时间已结束'
    if begin>at:return '尚未开始赠送'
    return '核查时处于活动时间内'


def short_date(value):
    parsed=timestamp(value)
    return f'{parsed.year}年{parsed.month}月{parsed.day}日' if parsed else '日期未读清'


def data_gap(reason):
    """Known evidence failures must not be described as absent configuration."""
    if any(x in reason for x in ('登录','登陆','会话过期')):return ('需要登录','后台登录已失效，赠品数据没读到，暂时不能判断。','到提示的千牛或OMS页面登录，等待程序接着读取。')
    if any(x in reason for x in ('权限','无权','未授权')):return ('账号权限不足','当前账号没有读到赠品配置的权限，暂时不能判断。','确认账号有查看对应店铺赠品活动的权限，再重新核查。')
    if '店铺' in reason and any(x in reason for x in ('不一致','不匹配','混入')):return ('查到的店铺不对','后台当前店铺与本次表格对应的店铺不同，不能用这份赠品数据核对。','切换到本次核查的正确店铺后重新读取。')
    if any(x in reason for x in ('15分钟','新鲜','证据过期','不是本轮')):return ('数据已过期','赠品数据已超过本轮允许的有效时间，不能当作现在的配置。','重新读取本轮赠品数据，不用旧数据补齐。')
    if '时间无效' in reason or '采集时间' in reason:return ('数据时间不明','赠品数据的读取时间不可靠，暂时不能判断是否是本轮数据。','检查电脑时间后重新读取；仍失败时查看展开的原始提示。')
    if '商品ID不匹配' in reason or '查询对象' in reason:return ('读到其他商品','后台返回的不是表里这个商品，不能用来判断它的赠品。','核对商品编号，重新读取这个商品。')
    if any(x in reason for x in ('SKU','规格')) and any(x in reason for x in ('缺少','未填写','缺SKU')):return ('缺规格编号','表里没填商品规格编号，无法确定该查哪个规格的赠品。','补齐表里这一行的规格编号（SKU），重新导入核查。')
    if '多个标准赠品' in reason:return ('赠品对应关系不清','表里多个赠品名称对应到后台同一个赠品，不能确定是否已经配齐。','核对表里是否重复写了同一赠品，或后台是否少配了不同赠品。')
    if any(x in reason for x in ('多个后台赠品','多个ID','多个当前规则')):return ('同名赠品不唯一','一个赠品名称对应多条后台记录，暂时不能确定是不是同一个赠品。','展开看同名记录，确认应对应哪一个赠品，不把数量直接相加。')
    if any(x in reason for x in ('导出期间变化','查询期间变化','规则在查询期间变化')):return ('读取时配置有变化','查询前后读到的赠品配置不一样，这轮结果不够可靠。','等后台配置稳定后重新核查。')
    if any(x in reason for x in ('超时','timeout','网络','下载失败')):return ('赠品读取失败','读取赠品时超时、网络或下载失败，还不能判断后台是否配好。','确认网络和后台登录正常后重新读取，展开查看具体失败位置。')
    if '标准文件读取缺口' in reason or '赠品名称规则未确认' in reason or '未提供可识别' in reason:return ('表里要求没读清','表里这一行的赠品要求没有读清楚，暂时无法和后台比较。','展开查看原表位置和未读清的内容，修正后重新导入。')
    if any(x in reason for x in ('选择/条件','尚未适配','未适配','不支持')):return ('这类赠送方式待确认','这条赠送方式还不能自动核对，不能据此说后台配错了。','展开查看具体玩法，确认赠送条件和对应配置。')
    if any(x in reason for x in ('字段','分页','完整','哈希','证明','官方导出')):return ('赠品数据不完整','赠品数据缺字段、未读全或来源未核实，这次还不能判断后台是否配好。','按展开提示补齐本轮后台读取；未读到不等于后台没配置。')
    if '未收到' in reason:return ('还没读到赠品','这条商品还没收到赠品查询结果，暂时不能判断。','完成本轮赠品读取，或按失败提示重新核查。')
    return None


def present_gift(result,entry=None,observation=None,at=None,activities=()):
    """Add display fields to a copy. status/reason and all saved records are intact."""
    r=deepcopy(result)
    if r.get('module')!='gift':return r
    entry=entry or {};observation=observation or {}
    at=timestamp(observation.get('captured_at')) or timestamp(at)
    expected=r.get('expected',entry.get('expected_gift_names'))
    name=gift_names(expected)
    requirement='表里要求送「'+name+'」' if name else '表里这条赠品要求'
    action=r.get('required_action') or '核对表里要求和后台配置。'
    details=[]
    def detail(label,value):
        if value is not None and value!='':details.append({'label':label,'value':str(value)})
    def done(label,summary,action=action):
        detail('原始核对说明',r.get('reason'))
        detail('本轮查询时间',observation.get('captured_at'))
        r.update(display_status=label,display_reason=summary,display_action=action,display_details=details)
        return r
    detail('表里要求的赠品',name or ('无商品固定赠品' if expected==[] else '没有读清'))
    source=entry.get('source',{})
    detail('原表位置',(source.get('sheet','')+' 第'+str(source['row'])+'行') if source.get('row') else source.get('sheet'))
    if r.get('gift_scope')=='order':return present_order(r,at,details,activities)
    code=r.get('reason_code')
    oms=(r.get('channels') or {}).get('oms') or observation.get('data',{}).get('oms') or {}
    actual=gift_names(r.get('actual'))
    detail('表里要核查的规格编号',r.get('sku_id'))
    if code in {'SOURCE_INCOMPLETE','STANDARD_OR_RECEIPT_GAP'} or not r.get('gift_scope') and r.get('status')=='UNKNOWN':
        gap=data_gap(r.get('reason',''))
        if gap:return done(*gap)
    if '活动时间未覆盖' in r.get('reason',''):
        return done('赠送时间不符','后台赠品活动的时间没有覆盖表里要求的整段日期。','展开核对表里日期和后台日期，确认哪一份是本期有效要求。')
    if not r.get('gift_scope'):
        if r.get('status')=='UNKNOWN':return done('条件还没确认','这份报告的赠品来源或赠送条件还没确认完整，暂时不能判断。','查看当时的查询依据；旧版双渠道报告需用新版重新核查才能分别判断。')
        if r.get('status')=='FAIL' and not r.get('actual'):
            return done('已查范围没找到',requirement+'，这份报告当时查询的后台范围内没找到对应配置。','展开查看当时查了哪些后台；未查询的渠道不能直接判为没有配置。')
        if r.get('status')=='FAIL':code='FIXED_DIFFERENCE'
        elif r.get('status')=='PASS':return done('按当时范围一致','表里赠品要求与当时已查询的后台配置一致。','查看详情确认这份历史报告当时覆盖的后台范围。')
    if code=='SKU_MISSING':
        detail('原表位置',entry.get('source',{}).get('cells',{}).get('sku_id'))
        return done('缺规格编号','表里没填商品规格编号，无法确定该查哪个规格的赠品。','补齐表里这一行的规格编号（SKU），重新导入核查。')
    if code=='SKU_CONFIGURED_ELSEWHERE':
        other=r.get('related_sku_ids') or observation.get('data',{}).get('related_sku_ids',[])
        detail('千牛有赠品配置的其他规格编号','、'.join(other))
        return done('需核对规格',requirement+'；表里这个规格没找到，同商品另一个规格有赠品配置。','先核对表里填的规格是否正确；若正确，再检查本规格是否漏配赠品。')
    if code in {'SOURCE_INCOMPLETE','OMS_INCOMPLETE'}:
        return done('数据没读完',('OMS赠品数据没读完整' if code=='OMS_INCOMPLETE' else '赠品数据没读完整')+'，这次还不能判断后台是否配好。','按详情提示完成后台登录或重新读取，再看核查结果。')
    if code=='STANDARD_OR_RECEIPT_GAP':
        return done('要求或数据不清','这条赠品要求或后台数据没读清楚，暂时无法比较。','展开查看具体缺什么，只补充该项信息。')
    if code in {'FIXED_MATCHED','FIXED_MATCHED_OMS'}:
        return done('一致',requirement+'，后台已找到对应赠品配置。' if name else '表里不要求送商品固定赠品，后台也未发现额外固定赠品。','无需处理这项；满额、备注等加赠另看订单加赠规则。')
    if code=='FIXED_DIFFERENCE':
        detail('后台配置的赠品',actual)
        if '另配置' in r.get('reason',''):
            summary='OMS给这个规格额外配了表里没写的赠品。'
        elif name and actual and name!=actual:
            summary=requirement+'，后台配的是「'+actual+'」，赠品名称或规格不一致。'
        elif any('数量' in c.get('reason','') and c.get('status')=='FAIL' for c in r.get('comparisons',[])):
            counts=[f"{c.get('expected',{}).get('name','赠品')}：表里{c.get('expected',{}).get('quantity')}份，后台{c.get('actual',{}).get('quantity')}份" for c in r.get('comparisons',[]) if c.get('status')=='FAIL' and c.get('actual')]
            summary='赠品相同，但每单赠送数量不同：'+'；'.join(counts)+'。'
        else:summary='这个规格的赠品配置与表里不同，请核对赠品名称、规格或数量。'
        return done('赠品不一致',summary,'核对表里要求是否更新；若表里正确，再检查后台对应配置。')
    if code=='FIXED_NOT_FOUND':
        related=r.get('related_oms',[])
        for x in related:detail('OMS相关赠品配置',x.get('activity_code','')+'；'+x.get('state','')+'；门槛'+str(x.get('threshold'))+'元')
        if related:
            states={x.get('state') for x in related}
            if '当前有效' in states:
                current=[x for x in related if x.get('state')=='当前有效']
                conditions=[]
                if len(current)==1:
                    clause=current[0]
                    if clause.get('threshold') not in {None,0,'0'}:conditions.append('满'+str(clause['threshold'])+'元')
                    activity=next((a for a in oms.get('activities',[]) if a.get('activity_code')==clause.get('activity_code')),{})
                    if activity.get('buyer_memo'):conditions.append('买家备注「'+activity['buyer_memo']+'」')
                    if activity.get('member_switch')=='1':conditions.append('仅限会员')
                restriction='，但要求'+'、'.join(conditions) if conditions else '，但赠送条件或适用商品尚未对应到表里这个规格'
                return done('需确认赠送条件',requirement+'；OMS找到该赠品的活动'+restriction+'，不能确认这个规格会直接获赠。','展开核对满额、备注和适用商品条件，确认它是不是表里要求的赠送方式。')
            if states=={'已终止'}:
                return done('相关活动已终止',requirement+'，本期没找到对应配置；OMS找到该赠品的活动，但活动已终止。','确认本期是否应继续赠送；已终止的活动不能作为现在赠送的依据。')
            windows=[t for a in oms.get('activities',[]) if a.get('activity_code') in {x.get('activity_code') for x in related} for t in a.get('time_windows',[])]
            states={period_state(t.get('tsStartTime'),t.get('tsEndTime'),at) for t in windows}
            if states=={'赠送时间已结束'}:
                return done('赠送时间已结束',requirement+'，本期没找到对应配置；OMS中该赠品活动的赠送时间已经结束。','确认本期是否有新的赠送活动，或表里是否仍应保留该赠品。')
            if states=={'尚未开始赠送'}:
                return done('活动还没开始',requirement+'；OMS找到该赠品，但活动还没开始，不能作为现在赠送的依据。','确认本次核查时间和后台活动开始时间。')
            return done('需确认适用活动',requirement+'；OMS有相关赠品活动，但时间、订单类型或适用条件不符合本次核查。','展开查看相关活动，确认本期实际使用哪条赠送规则。')
        historical=oms.get('historical_name_matches',[])
        if historical:
            states=[period_state(x.get('start'),x.get('end'),at) for x in historical]
            for x,state in zip(historical,states):detail('同名活动（仅查到活动名称）',x.get('activity_code','')+'；'+state+'；'+str(x.get('start'))+' 至 '+str(x.get('end'))+'；没有该活动赠品详情，不能确认是同一赠品')
            prefix=requirement+'，本期没找到对应配置；'
            if set(states)=={'赠送时间已结束'}:
                latest=max(x['end'] for x in historical)
                return done('只找到同名旧活动',prefix+f'OMS只找到{len(historical)}个同名旧活动，最晚已于{short_date(latest)}结束。','本期是否仍送该赠品需要确认；旧活动只查到名称，尚未确认里面是否是同一赠品。')
            if set(states)=={'尚未开始赠送'}:
                first=min(x['start'] for x in historical)
                return done('同名活动未开始',prefix+'OMS同名活动还没开始，最早'+short_date(first)+'开始。','尚未开始的活动不能证明现在会送；还需核对活动详情是否是同一赠品。')
            if set(states)<={'赠送时间已结束','尚未开始赠送'}:
                return done('同名活动时间不符',prefix+'OMS同名活动有的已结束、有的尚未开始，都不在本次核查时间内。','展开查看各活动日期；还需确认这些活动实际赠品是否与表里相同。')
            return done('同名活动待确认',prefix+'OMS只查到同名活动，尚未确认活动是否可用、里面是否是同一赠品。','展开查看同名活动信息，确认本期实际赠品配置。')
        return done('本期没找到赠品',requirement+'，但千牛和OMS都没找到本期给这个规格送该赠品的配置。','先确认本期是否还送这个赠品；若仍要送，再检查赠品配在哪个后台、哪个商品规格。')
    return done('待确认' if r.get('status')=='UNKNOWN' else '赠品不一致',r.get('reason','这项赠品还需要核对。'))


def present_order(r,at,details,activities=()):
    standard=r.get('standard',{});name=gift_names(standard.get('gifts') or r.get('actual'))
    label='待确认';summary=r.get('reason','');action=r.get('required_action') or '核对这条加赠要求。'
    if r.get('status')=='FAIL':
        failed={c['field']:c for c in r.get('comparisons',[]) if c.get('status')=='FAIL'};parts=[]
        if '满额门槛' in failed:
            c=failed['满额门槛'];parts.append(f"表里满{c['expected']}元才送，后台设置满{c['actual']}元才送")
        if '赠品名称及规格' in failed:
            c=failed['赠品名称及规格'];parts.append(f"表里送「{c['expected']}」，后台送「{c['actual']}」")
        if '会员限制' in failed:
            c=failed['会员限制'];parts.append(('表里只送会员' if c['expected']=='仅会员' else '表里不限会员都能参加')+'，'+('后台只送会员' if c['actual']=='仅会员' else '后台所有人都能参加'))
        if '活动时间覆盖标准区间' in failed:parts.append('后台赠送时间没有覆盖表里要求的整段日期')
        for key,c in failed.items():
            if key not in {'满额门槛','赠品名称及规格','会员限制','活动时间覆盖标准区间'}:parts.append(key+'不同（表里'+str(c['expected'])+'，后台'+str(c['actual'])+'）')
        label='加赠要求不一致';summary='；'.join(parts)+'。' if parts else '这条订单加赠的后台配置与表里要求不同。'
        action='确认业务是否调整过赠送规则；若表里仍有效，再核对后台配置。'
    elif r.get('status')=='PASS':label='一致';summary='这条订单加赠的赠品和已明确条件，与后台配置一致。'
    elif r.get('status')=='NOT_APPLICABLE':
        state=period_state(standard.get('start'),standard.get('end'),at)
        label='本次不适用'
        summary='表里这条加赠的赠送时间已结束，本次不适用。' if state=='赠送时间已结束' else '表里这条加赠还没到赠送时间，本次不适用。' if state=='尚未开始赠送' else '这条加赠的时间或订单类型不适合本次核查。'
    elif r.get('unmatched_configuration'):
        summary='后台还配了「'+name+'」加赠，但本期表里没找到对应要求。';action='确认这条额外加赠是否属于本期活动。'
    elif standard.get('issues'):
        points=[]
        for issue in standard['issues']:
            if '门槛' in issue:points.append('没写满多少元才送')
            elif '起止时间' in issue:points.append('没确认哪段时间赠送')
            elif '口令' in issue:points.append('没写清买家要备注什么')
            elif '玩法' in issue:points.append('这类玩法还不能自动核对')
            elif '名称' in issue:points.append('没读清赠品名称')
            else:points.append('赠送要求还需确认')
        summary='这条加赠还不能判断：'+'；'.join(dict.fromkeys(points))+'。';action='展开查看表里原文，只确认上面这些问题。'
    elif '多个当前规则' in summary:
        summary='后台有多条可能对应「'+name+'」的赠送规则，暂时不能确定应比较哪条。';action='确认本期实际使用哪条赠送规则。'
    elif '没有可比较的赠品名称' in summary:
        summary='表里这条加赠没有读出具体送什么，暂时无法和后台比较。';action='确认这条加赠的具体赠品名称，再重新导入。'
    elif '未找到这条标准' in summary:
        history=r.get('history',[])
        summary='表里要求加赠「'+name+'」，OMS本期有效活动里没找到对应配置。'
        if history and all(x.get('state')=='已终止' for x in history):summary+='找到的相关活动都已终止。'
        else:
            windows=[t for a in activities if a.get('activity_code') in {x.get('activity_code') for x in history} for t in a.get('time_windows',[])]
            states={period_state(t.get('tsStartTime'),t.get('tsEndTime'),at) for t in windows}
            if states=={'赠送时间已结束'}:summary+='找到的相关活动赠送时间都已结束。'
            elif states=={'尚未开始赠送'}:summary+='找到的相关活动都还没开始赠送。'
            elif history and all(x.get('state')=='订单类型不适用' for x in history):summary+='找到的活动不适合本次现货或预售订单类型。'
        action='确认这条加赠本期是否仍执行、实际配在哪个后台。'
    elif '读取未完成' in summary or '超过15分钟' in summary:
        summary='OMS赠品数据没读完或已超过有效时间，这条加赠暂时不能判断。';action='完成后台登录或重新读取后再核查。'
    else:
        conditions=[plain for keyword,plain in [('门槛','满多少元才送'),('会员','是否只送会员'),('导购','是否只限指定导购'),('订单标签','哪些订单能参加'),('首单','首单能否参加'),('多种候选','多种赠品怎么选'),('商品范围','哪些商品能参加'),('备注','需要什么订单备注'),('每单赠送数量','每单送多少'),('活动起止时间','哪段时间赠送')] if keyword in summary]
        summary='这条加赠还要确认：'+'、'.join(conditions)+'。' if conditions else '这条加赠仍有未确认条件，暂时不能判断是否与表里一致。'
    details.append({'label':'原始核对说明','value':r.get('reason','')})
    r.update(display_status=label,display_reason=summary,display_action=action,display_details=details)
    return r


def present_run(run,plan,findings=()):
    shown=deepcopy(run);report=shown.get('report')
    if not report:return shown,deepcopy(list(findings))
    entries={e['id']:e for e in plan.get('entries',[])}
    observations={(o['entry_id'],o['module']):o for o in run.get('observations',[])}
    index={}
    for key in ('results','gift_rule_results'):
        if key not in report:continue
        report[key]=[present_gift(r,entries.get(r['entry_id']),observations.get((r['entry_id'],r['module'])),run.get('ended_at') or run.get('started_at'),run.get('gift_configuration',{}).get('activities',[])) for r in report[key]]
        index.update({(r['entry_id'],r['module']):r for r in report[key]})
    shown_findings=deepcopy(list(findings))
    for f in shown_findings:
        r=f['result'];f['result']=index.get((r['entry_id'],r['module']),r)
    return shown,shown_findings
