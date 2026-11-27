from __future__ import annotations

from collections import Counter
from datetime import datetime, timezone, timedelta
from decimal import Decimal, ROUND_HALF_UP, ROUND_UP, ROUND_DOWN

from .models import PlanInput, Entry
from .workbook import FormulaEngine, CannotVerify
from .coupon_receipts import ENDPOINT, validate_query_receipts, validate_seller_session
from .gift_names import compare_names
from .seller_prices import selected_price, LABEL as SELLER_PRICE_LABEL, NOTE as SELLER_PRICE_NOTE

LABELS = {"calculation":"优惠独立验算","formula":"公式自检","coupon":"优惠券配置","gift":"商品买赠","price":"价格比较","stock":"券量预警"}
ROUNDING = {"half_up":ROUND_HALF_UP,"up":ROUND_UP,"down":ROUND_DOWN}


def result(entry, module, status, reason, **detail):
    return {"entry_id":entry.id,"item_id":entry.item_id,"sku_id":entry.sku_id,"module":module,
            "status":status,"reason":reason,**detail}


def calculate(entry: Entry):
    input_errors=entry.source.get('calculation_errors',entry.input_errors)
    if input_errors:
        return result(entry,"calculation","UNKNOWN","；".join(input_errors))
    if not entry.calculation_confirmed or entry.activity_price is None or entry.target_price is None:
        return result(entry,"calculation","UNKNOWN","缺少已确认的计算规则、活动价或目标价")
    base = remaining = Decimal(entry.activity_price)
    trace = []
    for step in entry.discounts:
        value = Decimal(step.value)
        if step.kind == "percent":
            if value > 100:
                return result(entry,"calculation","UNKNOWN","优惠比例超出100%")
            amount = ((base if step.base=="activity" else remaining)*value/100).quantize(
                Decimal(1).scaleb(-step.digits),rounding=ROUNDING[step.rounding])
        else:
            amount = value.quantize(Decimal(1).scaleb(-step.digits),rounding=ROUNDING[step.rounding])
        trace.append({"name":step.name,"before":str(remaining),"kind":step.kind,"value":step.value,
                      "base":step.base,"digits":step.digits,"rounding":step.rounding,"deduct":str(amount),"after":str(remaining-amount)})
        remaining -= amount
    actual = remaining.quantize(Decimal("0.01"),rounding=ROUND_HALF_UP)
    target = Decimal(entry.target_price).quantize(Decimal("0.01"),rounding=ROUND_HALF_UP)
    return result(entry,"calculation","PASS" if actual==target and actual>=0 else "FAIL",
                  "独立计算与表内目标一致" if actual==target and actual>=0 else "独立计算与表内目标不一致或结果为负",
                  expected=str(target),actual=str(actual),difference=str(actual-target),trace=trace)


def formula_check(entry, books):
    source = entry.source
    artifact, sheet = source.get("artifact_id"), source.get("sheet")
    if artifact not in books or not sheet:
        return result(entry,"formula","UNKNOWN","缺少原始公式来源")
    checked, issues = [], []
    engine = FormulaEngine(books[artifact])
    cells = engine.sheets.get(sheet,{})
    for field,address in source.get("cells",{}).items():
        cell = cells.get(address,{})
        if cell.get("type")=="e":
            issues.append({"cell":address,"field":field,"reason":"原单元格错误","value":cell.get("value")})
        if not cell.get("formula"):
            continue
        try:
            value = engine.cell(sheet,address)
            cached = cell.get("value")
            if isinstance(value,Decimal):
                if cached is None or str(cached).startswith("#"):
                    raise CannotVerify("保存缓存为空或错误，不能确认原表结果一致")
                same = abs(value-Decimal(str(cached))) <= Decimal("0.000000001")
            else:
                same = str(value)==str(cached)
            checked.append({"cell":address,"field":field,"formula":cell["formula"],"cached":cached,
                            "recomputed":str(value),"status":"PASS" if same else "FAIL"})
        except (CannotVerify,ArithmeticError,ValueError,RecursionError) as error:
            issues.append({"cell":address,"field":field,"formula":cell["formula"],"reason":str(error)})
    status = "FAIL" if any(c["status"]=="FAIL" for c in checked) else "UNKNOWN" if issues else "PASS" if checked else "NOT_APPLICABLE"
    reason="本行所选字段没有Excel公式可复算；优惠金额是否正确请看优惠独立验算" if status=="NOT_APPLICABLE" else "仅对本记录映射字段及其依赖验算；不等于整本Excel审计"
    return result(entry,"formula",status,reason,checked=checked,issues=issues)


def _money(value):
    number = Decimal(str(value))
    if not number.is_finite(): raise ValueError("不是有限金额")
    return number


def compare_observation(plan: PlanInput, entry: Entry, module, observation, evaluated_at=None):
    if not observation:
        return result(entry,module,"UNKNOWN","未收到本项采集证据")
    if module=='gift' and plan.gift_channel_mode=='rules_separate_v2':
        from .gift_rules import fixed_gift
        single=plan.model_copy(update={'gift_channel_mode':'qianniu_only'})
        qianniu=compare_observation(single,entry,module,observation,evaluated_at)
        return fixed_gift(plan,entry,observation,qianniu)
    if module=='gift' and plan.gift_channel_mode=='dual_separate':
        data=observation.get('data',{})
        if not isinstance(data.get('oms'),dict) or data['oms'].get('state')!='READ_COMPLETE':
            return result(entry,module,'UNKNOWN','OMS渠道尚未完成读取，不能作为双渠道赠品结论')
        single=plan.model_copy(update={'gift_channel_mode':'qianniu_only'})
        qianniu=compare_observation(single,entry,module,observation,evaluated_at)
        candidates=data['oms'].get('activities',[])
        status='UNKNOWN' if candidates else qianniu['status']
        reason='千牛与OMS分别展示；OMS规则条件待确认，未合并数量或判定配齐' if candidates else qianniu['reason']
        if qianniu['status']=='UNKNOWN':reason+='；千牛：'+qianniu['reason'] if candidates else ''
        return result(entry,module,status,reason,channels={'qianniu':qianniu,'oms':data['oms']},
                      expected=qianniu.get('expected'),actual=qianniu.get('actual'),evidence_id=observation.get('evidence_id'))
    if observation.get("error") or not observation.get("complete"):
        return result(entry,module,"UNKNOWN",observation.get("error") or "采集未证明完整",evidence_id=observation.get("evidence_id"))
    if observation.get("shop_name")!=plan.shop_name:
        return result(entry,module,"UNKNOWN","后台店铺与本期清单不一致")
    try:
        captured = datetime.fromisoformat(observation["captured_at"])
    except (ValueError,TypeError,KeyError):
        return result(entry,module,"UNKNOWN","采集时间无效")
    current = evaluated_at or datetime.now(timezone.utc)
    if captured.tzinfo is None or captured>current+timedelta(seconds=30) or (current-captured).total_seconds()>900:
        return result(entry,module,"UNKNOWN","证据时间无效或超过15分钟新鲜度限制")
    data = observation["data"]
    if data.get("item_id")!=entry.item_id:
        return result(entry,module,"UNKNOWN","采集商品ID不匹配")
    dependencies={'price':{'target_price','sku_id'},'coupon':{'activity_price','coupon_discount','coupon_id',*plan.coupon_fields},
                  'stock':{'activity_price','coupon_discount','coupon_id'},'gift':{'gift','gift_id','gift_quantity','sku_id'}}
    gaps=[v for k,v in entry.source.get('field_issues',{}).items() if k in dependencies.get(module,set())]
    if gaps:return result(entry,module,'UNKNOWN','标准文件读取缺口：'+'；'.join(gaps))
    try:
        if module=="price":
            if plan.price_source=="seller_common":
                if not plan.seller_price_basis_confirmed or plan.price_label!=SELLER_PRICE_LABEL:
                    return result(entry,module,'UNKNOWN','后台普惠价格与表格到手价口径尚未确认')
                if not plan.price_phase_confirmed or not datetime.fromisoformat(plan.phase_start)<=captured<=datetime.fromisoformat(plan.phase_end):
                    return result(entry,module,'UNKNOWN','后台普惠价格采集不在已确认的本期阶段')
                if observation.get('source_url')!='https://shell.mkt.taobao.com/oneclick/getSkuList':
                    return result(entry,module,'UNKNOWN','后台普惠价格来源地址不一致')
                s,received=selected_price(data,entry,observation['captured_at'],current)
                if entry.target_price is None:return result(entry,module,'UNKNOWN',entry.source.get('field_issues',{}).get('target_price') or '表格缺少本SKU目标到手价')
                actual,expected=_money(s['price']),_money(entry.target_price)
                difference=actual-expected;failed=abs(difference)>_money(plan.price_tolerance)
                return result(entry,module,'FAIL' if failed else 'PASS','后台普惠券后价偏差超过阈值' if failed else '后台普惠券后价在阈值内',
                              expected=str(expected),actual=str(actual),difference=str(difference),tolerance=plan.price_tolerance,
                              price_source='seller_common',price_label=SELLER_PRICE_LABEL,scope_note=SELLER_PRICE_NOTE,
                              price_standard=entry.source.get('saved_formula_values',{}).get('target_price') or entry.source.get('recomputed_formula_values',{}).get('target_price'),
                              captured_at=received.isoformat(),origin_price=s['origin_price'],activity_price=s['activity_price'],
                              discounts=s['discounts'],extra_discounts=s['extra_discounts'],evidence_id=observation.get('evidence_id'))
            if plan.collector_mode=="seller":
                if data.get("account_mode")!="seller":
                    return result(entry,module,"UNKNOWN","当前价格未证明使用同一个卖家账号")
                validate_seller_session(data.get("seller_session"),entry.item_id,observation["captured_at"],current)
            if data.get("price_kind") in {"merchant_estimate", "estimated", "list_price"} or any(word in str(data.get("label", "")) for word in ("预估", "优惠前", "标价")):
                return result(entry,module,"UNKNOWN","仅取得预估价或优惠前价，不能替代实际访问价",context=data.get("context"),evidence_id=observation.get("evidence_id"))
            if not plan.price_phase_confirmed:
                return result(entry,module,"UNKNOWN","本期页面价格阶段口径尚未确认")
            if not datetime.fromisoformat(plan.phase_start)<=captured<=datetime.fromisoformat(plan.phase_end):
                return result(entry,module,"UNKNOWN","页面价格采集时点不在本期阶段内")
            if not entry.sku_id or data.get("sku_id")!=entry.sku_id or data.get("sku_selected") is not True:
                return result(entry,module,"UNKNOWN","无法证明已选中对应SKU")
            if data.get("quantity")!=entry.quantity or data.get("label")!=plan.price_label or data.get("buyer_scene")!=plan.buyer_scene:
                return result(entry,module,"UNKNOWN","数量、价格标签或账号场景不一致")
            if data.get("operator_scene_confirmed") is not True:
                return result(entry,module,"UNKNOWN","固定测试账号及会员场景未经操作人确认")
            if data.get("is_range") or data.get("unavailable") or entry.target_price is None:
                return result(entry,module,"UNKNOWN","只有起价/区间、无货或缺少目标价")
            if data.get("phase_confirmed") is not True:
                return result(entry,module,"UNKNOWN","页面有预热/未来优惠等提示，需确认本次观察价阶段口径")
            actual, expected = _money(data["price"]), _money(entry.target_price)
            difference = actual-expected
            failed = abs(difference)>_money(plan.price_tolerance)
            return result(entry,module,"FAIL" if failed else "PASS","观察价超过阈值" if failed else "观察价在阈值内",
                          expected=str(expected),actual=str(actual),difference=str(difference),tolerance=plan.price_tolerance,
                          context=data.get("context"),evidence_id=observation.get("evidence_id"))
        if module in {"coupon","stock"}:
            if observation.get("source_url")==ENDPOINT or data.get("scope_basis"):
                validate_query_receipts(data,observation["captured_at"],current)
            coupons = data.get("coupons")
            if not isinstance(coupons,list) or data.get("enumeration_complete") is not True or data.get("total")!=len(coupons):
                return result(entry,module,"UNKNOWN","券分页或关联范围完整性未通过")
            if any(not isinstance(c,dict) or not c.get("coupon_id") for c in coupons) or len({c["coupon_id"] for c in coupons})!=len(coupons):
                return result(entry,module,"UNKNOWN","券标识缺失或分页出现重复券ID")
            phase_start,phase_end=datetime.fromisoformat(plan.phase_start),datetime.fromisoformat(plan.phase_end)
            scoped=[]
            for coupon in coupons:
                if not coupon.get("use_start") or not coupon.get("use_end"):
                    return result(entry,module,"UNKNOWN","券缺少使用时间，无法区分本期和历史配置")
                use_start,use_end=datetime.fromisoformat(coupon["use_start"]),datetime.fromisoformat(coupon["use_end"])
                if use_start.tzinfo is None or use_end.tzinfo is None or use_end<use_start:
                    return result(entry,module,"UNKNOWN","券使用时间无效")
                if use_start<=phase_end and use_end>=phase_start:
                    scoped.append(coupon)
            if module=="stock":
                explicitly_no_coupon=bool(entry.expected_coupons) and all(c.get('amount') is not None and _money(c['amount'])==0 and not c.get('coupon_id') for c in entry.expected_coupons)
                if not scoped:
                    if explicitly_no_coupon:return result(entry,module,'NOT_APPLICABLE','标准明确商品券为0，完整查询未发现本期券，无券量可查',coupons=[])
                    return result(entry,module,"UNKNOWN","本期未找到适用券，不能以0异常通过")
                if entry.activity_price is None:return result(entry,module,"UNKNOWN","缺少活动价，无法确认本SKU可领取券的门槛")
                scoped=[c for c in scoped if _money(c["threshold"])<=_money(entry.activity_price)*entry.quantity]
                pinned={c["coupon_id"] for c in entry.expected_coupons if c.get("coupon_id")}
                amounts={_money(c["amount"]) for c in entry.expected_coupons if c.get("amount") is not None}
                if pinned:scoped=[c for c in scoped if c.get("coupon_id") in pinned]
                elif amounts:scoped=[c for c in scoped if _money(c["amount"]) in amounts]
                elif scoped:
                    strongest=max(_money(c["amount"]) for c in scoped)
                    scoped=[c for c in scoped if _money(c["amount"])==strongest]
                if not scoped:return result(entry,module,"UNKNOWN","表格商品券为0，后台存在非零券，请先核对券配置" if explicitly_no_coupon else "未找到符合本SKU门槛及本期预期优惠的券")
                if pinned and not pinned<={c.get("coupon_id") for c in scoped}:
                    return result(entry,module,"UNKNOWN","部分预期券ID未取得适用额度证据")
                if amounts and not pinned and not amounts<={_money(c["amount"]) for c in scoped}:
                    return result(entry,module,"UNKNOWN","部分预期优惠面额未取得适用额度证据")
                current_coupons=[c for c in scoped if datetime.fromisoformat(c["use_start"])<=current<=datetime.fromisoformat(c["use_end"])]
                # Ended replacements must not claim the equivalent current offer is unavailable.
                groups={}
                for c in current_coupons:groups.setdefault(c.get("coupon_id") if pinned else _money(c["amount"]),[]).append(c)
                chosen=[];retired_excluded=[]
                for group in groups.values():
                    active=[c for c in group if "结束" not in str(c.get("status","")) and datetime.fromisoformat(c["claim_start"])<=current<=datetime.fromisoformat(c["claim_end"])]
                    retired=[c for c in group if "结束" in str(c.get("status","")) or current>datetime.fromisoformat(c["claim_end"])]
                    chosen.extend(active if active else retired if retired else group)
                    if active:retired_excluded.extend(c.get("coupon_id") for c in retired)
                statuses=[]
                for coupon in chosen:
                    total,claimed = int(coupon["total"]),int(coupon["claimed"])
                    if type(coupon['total']) is not int or type(coupon['claimed']) is not int or total<0 or claimed<0 or claimed>total: raise ValueError("券量数据无效")
                    use_end = datetime.fromisoformat(coupon["use_end"])
                    claim_start = datetime.fromisoformat(coupon["claim_start"])
                    claim_end = datetime.fromisoformat(coupon["claim_end"])
                    if min(use_end,claim_start,claim_end).tzinfo is None: raise ValueError("券时间没有时区")
                    use_start = datetime.fromisoformat(coupon["use_start"])
                    if current<use_start or current>use_end: continue
                    if current>claim_end or "结束" in str(coupon.get("status","")):
                        statuses.append({"coupon_id":coupon.get("coupon_id"),"remaining":total-claimed,"total":total,
                                         "claimed":claimed,"amount":coupon.get("amount"),"availability":"ENDED",
                                         "status":"FAIL","reason":"本期券领取窗口已结束或活动已结束"})
                        continue
                    if current<claim_start: continue
                    left=total-claimed
                    near = left==0 or (plan.stock_remaining is not None and left<=plan.stock_remaining) or (plan.stock_ratio is not None and total>0 and Decimal(left)/total<=Decimal(plan.stock_ratio))
                    statuses.append({"coupon_id":coupon.get("coupon_id"),"remaining":left,"total":total,
                                     "claimed":claimed,"amount":coupon.get("amount"),
                                     "availability":"EXHAUSTED" if left==0 else "LOW" if near else "SUFFICIENT",
                                     "status":"FAIL" if near else "PASS","reason":"已耗尽" if left==0 else "临近耗尽" if near else "很充足"})
                return result(entry,module,"FAIL" if any(s["status"]=="FAIL" for s in statuses) else "PASS" if statuses else "NOT_APPLICABLE",
                              "仅表示新领取券的可获得性，不代表已领券失效",coupons=statuses,
                              captured_at=observation["captured_at"],warning_remaining=plan.stock_remaining,warning_ratio=plan.stock_ratio,
                              retired_equivalent_excluded=retired_excluded)
            if not plan.coupon_basis_confirmed or not entry.expected_coupons:
                return result(entry,module,"UNKNOWN","未确认单张券/合计优惠口径，或缺少预期券规则")
            if entry.activity_price is None:
                return result(entry,module,"UNKNOWN","缺少活动价，无法确认券门槛和最优券")
            eligible=[]
            for coupon in scoped:
                if coupon.get("threshold") is None or coupon.get("amount") is None:
                    return result(entry,module,"UNKNOWN","本期券缺少门槛或面额")
                if _money(coupon["threshold"])<=_money(entry.activity_price)*entry.quantity and "结束" not in str(coupon.get("status","")):
                    eligible.append(coupon)
            if len(entry.expected_coupons)==1 and eligible:
                strongest=max(_money(c["amount"]) for c in eligible)
                compared=[c for c in eligible if _money(c["amount"])==strongest]
            else:
                compared=eligible
            # The daily amount-only check follows the standard file. Multiple
            # same-amount configurations are evidence, not a required ID/count standard.
            if plan.coupon_fields==['amount'] and len(entry.expected_coupons)==1 and not entry.expected_coupons[0].get('coupon_id'):
                expected=entry.expected_coupons[0]
                if expected.get('amount') is None:return result(entry,module,'UNKNOWN','标准文件未提供券金额')
                amount=_money(expected['amount'])
                actual=max((_money(c['amount']) for c in compared),default=Decimal('0'))
                same=actual==amount
                return result(entry,module,'PASS' if same else 'FAIL','券金额一致' if same else '后台券金额与标准文件不一致',
                              expected=str(amount),actual=str(actual),comparisons=[{'expected':expected,'actual':c,'status':'PASS' if _money(c['amount'])==amount else 'FAIL'} for c in compared],
                              comparison_scope='标准文件券金额精确比较；券ID和配置张数仅作追溯',
                              historical_excluded=len(coupons)-len(scoped),weaker_eligible_excluded=len(eligible)-len(compared))
            comparisons=[]
            used=set()
            for expected in entry.expected_coupons:
                missing=[f for f in plan.coupon_fields if expected.get(f) is None]
                if missing: return result(entry,module,"UNKNOWN","表内缺少待核验字段："+",".join(missing))
                for field in plan.coupon_fields:
                    if field in {"use_start","use_end","claim_start","claim_end"}:
                        try:
                            expected_time=datetime.fromisoformat(str(expected[field]))
                        except (TypeError,ValueError):
                            return result(entry,module,"UNKNOWN","表内券时间格式无效："+field)
                        if expected_time.tzinfo is None:
                            return result(entry,module,"UNKNOWN","表内券时间缺少时区："+field)
                candidates = [(i,c) for i,c in enumerate(compared) if i not in used and (not expected.get("coupon_id") or c.get("coupon_id")==expected["coupon_id"])]
                def equals(c,f):
                    if c.get(f) is None: return False
                    return _money(c[f])==_money(expected[f]) if f in {"amount","threshold"} else datetime.fromisoformat(c[f])==datetime.fromisoformat(expected[f])
                matches=[(i,c) for i,c in candidates if all(equals(c,f) for f in plan.coupon_fields)]
                if len(matches)>1 and not expected.get("coupon_id"):
                    return result(entry,module,"UNKNOWN","存在多张同额同字段券，标准未指定券ID；需确认配置数量及适用范围",
                                  comparisons=[{"expected":expected,"matches":len(matches),"actual":[c for i,c in matches],"status":"UNKNOWN"}])
                if len(matches)!=1:
                    comparisons.append({"expected":expected,"matches":len(matches),"status":"FAIL","reason":"漏配、字段不一致或多条歧义"})
                else:
                    i,c=matches[0];used.add(i)
                    comparisons.append({"expected":expected,"actual":c,
                                        "status":"FAIL" if "结束" in str(c.get("status","")) else "PASS",
                                        "reason":"本期券活动已结束" if "结束" in str(c.get("status","")) else "字段一致"})
            unmatched=[c for i,c in enumerate(compared) if i not in used]
            # Never quietly ignore additional coupons: their applicability/overlap needs review.
            failed=bool(unmatched) or any(c["status"]=="FAIL" for c in comparisons)
            return result(entry,module,"FAIL" if failed else "PASS","核对本期可用且满足活动价门槛的券；单张预期按最大优惠券比较",comparisons=comparisons,unmatched=unmatched,
                          historical_excluded=len(coupons)-len(scoped),weaker_eligible_excluded=len(eligible)-len(compared))
        if module=="gift":
            if entry.expected_gifts is None and entry.expected_gift_names is None: return result(entry,module,"UNKNOWN","标准文件未提供可识别的赠品名称或ID规则")
            if not entry.sku_id or data.get("sku_id")!=entry.sku_id:
                return result(entry,module,"UNKNOWN","赠品缺少对应SKU证据")
            if data.get("activity_type")!="item_sku_gift" or data.get("scope_complete") is not True:
                return result(entry,module,"UNKNOWN","仅支持商品/SKU买赠，当前范围未证明完整")
            def normalized(gifts):
                if not isinstance(gifts,list): raise ValueError("缺少赠品列表")
                if any(not isinstance(g.get("gift_id"),str) or not g["gift_id"].isdigit() or type(g.get("quantity")) is not int or g["quantity"]<=0 for g in gifts): raise ValueError("赠品ID或数量无效")
                return Counter((g["gift_id"],str(g.get("gift_sku_id","0")),g["quantity"]) for g in gifts)
            if not data.get("activity_start") or not data.get("activity_end"):
                return result(entry,module,"UNKNOWN","缺少赠品活动生效窗口")
            start,end=datetime.fromisoformat(data["activity_start"]),datetime.fromisoformat(data["activity_end"])
            if start.tzinfo is None or end.tzinfo is None or start>datetime.fromisoformat(plan.phase_start) or end<datetime.fromisoformat(plan.phase_end):
                return result(entry,module,"FAIL","赠品活动时间未覆盖本期阶段")
            if entry.expected_gifts is None:
                compared_names=compare_names(entry.expected_gift_names,data.get('gifts'))
                status,reason=compared_names.pop('status'),compared_names.pop('reason')
                scope_note='仅核验当前商品/SKU买赠活动及其官方导出；不覆盖其他赠送工具或人工履约。'
                if status=='FAIL' and not data.get('gifts') and data.get('scope_basis')=='seller_global_activity_exports_v1':
                    reason='本期商品买赠官方导出未包含该商品/SKU，未匹配到标准赠品'
                    if data.get('related_sku_ids'):reason+='；同商品存在其他SKU配置，请核对标准SKU是否已更换'
                return result(entry,module,status,reason,**compared_names,scope_note=scope_note,related_sku_ids=data.get('related_sku_ids',[]),matched_rows=data.get('matched_rows',[]),provenance=observation.get('provenance'),evidence_id=observation.get('evidence_id'))
            same=normalized(entry.expected_gifts)==normalized(data.get("gifts"))
            return result(entry,module,"PASS" if same else "FAIL","商品买赠ID及数量一致" if same else "错赠、漏赠、多赠或数量不一致",expected=entry.expected_gifts,actual=data.get("gifts"),provenance=observation.get("provenance"),evidence_id=observation.get("evidence_id"))
    except (KeyError,ValueError,TypeError,ArithmeticError) as error:
        return result(entry,module,"UNKNOWN","采集字段无效或不完整："+str(error))
    return result(entry,module,"UNKNOWN","不支持的检查")


def evaluate(plan: PlanInput, observations: list[dict], books: dict,gift_configuration=None):
    index={(o["entry_id"],o["module"]):o for o in observations}
    results=[]
    for entry in plan.entries:
        for module in plan.modules:
            if module=="calculation": results.append(calculate(entry))
            elif module=="formula": results.append(formula_check(entry,books))
            else: results.append(compare_observation(plan,entry,module,index.get((entry.id,module))))
    counts=Counter(r["status"] for r in results)
    # Formula auditing is retained for historical plans, outside the five daily checks.
    all_modules=set(LABELS)-{'formula'}
    excluded=sorted(all_modules-set(plan.modules))
    conclusion="FAIL" if counts["FAIL"] else "INCOMPLETE" if counts["UNKNOWN"] else "PASS"
    extra={}
    if plan.gift_channel_mode=='rules_separate_v2' and 'gift' in plan.modules:
        from .gift_rules import compare_rule,activity_state
        configuration=gift_configuration or {}
        if configuration.get('captured_at') and (datetime.now(timezone.utc)-datetime.fromisoformat(configuration['captured_at'])).total_seconds()>900:
            configuration={'state':'STALE'}
        at=datetime.fromisoformat(configuration['captured_at']) if configuration.get('captured_at') else datetime.now(timezone.utc)
        rules=[]
        for standard in plan.gift_rule_standards:
            if configuration.get('state')=='READ_COMPLETE':rules.append(compare_rule(standard,configuration.get('activities',[]),at))
            else:rules.append({'entry_id':standard['id'],'item_id':'订单加赠规则','sku_id':None,'module':'gift','gift_scope':'order','standard':standard,'status':'UNKNOWN','reason':'OMS证据已超过15分钟，需要重新读取。' if configuration.get('state')=='STALE' else 'OMS本轮读取未完成，无法核对本条加赠配置。','required_action':'完成OMS登录和完整读取，不把来源失败当配置错误。'})
        covered={(x.get('activity_code'),x.get('rule_id')) for x in rules}
        if configuration.get('state')=='READ_COMPLETE':
            order_type='presale' if '预售' in plan.phase else 'standard' if '现货' in plan.phase else 'any'
            for a in configuration.get('activities',[]):
                state=activity_state(a,at,order_type)
                if a.get('status')=='9':continue
                for clause in a.get('rules',[]):
                    if (a['activity_code'],clause.get('rule_id')) in covered:continue
                    # A directly scoped fixed rule is already assessed per SKU.
                    if clause.get('scope') and all(s.get('rdSkuType')=='7' for s in clause['scope']) and clause.get('threshold')==0 and not a.get('buyer_memo'):continue
                    rules.append({'entry_id':'backend-'+a['activity_code']+'-'+str(clause.get('rule_id')),'item_id':'订单加赠规则','sku_id':None,'module':'gift','gift_scope':'order',
                                  'unmatched_configuration':True,'activity_code':a['activity_code'],'actual':clause.get('gifts',[]),
                                  'status':'NOT_APPLICABLE' if state in {'订单类型不适用','当前时间不在活动窗口'} else 'UNKNOWN',
                                  'reason':('后台当前配置了本条加赠，但本期已识别标准未能与它对应。' if state=='当前有效' else state+'，未用于当前固定赠品结论。')+f"活动 {a['activity_code']}，门槛 {clause.get('threshold')} 元，赠品 "+' + '.join(g.get('title','') for g in clause.get('gifts',[])),
                                  'required_action':'核对是否应纳入本期标准；这一条不影响已匹配的固定赠品。'})
        rule_counts=Counter(x['status'] for x in rules)
        if rule_counts['FAIL']:conclusion='FAIL'
        elif rule_counts['UNKNOWN'] and conclusion=='PASS':conclusion='INCOMPLETE'
        extra={'gift_rule_results':rules,'gift_rule_counts':dict(rule_counts),
               'gift_fixed_diagnostics':dict(Counter(r.get('reason_code','UNKNOWN') for r in results if r['module']=='gift'))}
    return {"conclusion":conclusion,"expected":len(plan.entries)*len(plan.modules),"checked":sum(r["status"] in {"PASS","FAIL","NOT_APPLICABLE"} for r in results),
            "counts":dict(counts),"results":results,"excluded_modules":excluded,
            "full_scope":not excluded,"label":"本次所选范围核验结果；未选模块不在本次结论范围内",
            "calculated_at":datetime.now(timezone.utc).isoformat(),**extra}
