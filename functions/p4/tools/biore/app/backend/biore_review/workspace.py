"""Read-only business views. Receipt progress is never a passing conclusion."""
from collections import Counter

BUSINESS_MODULES = ['calculation', 'coupon', 'gift', 'price', 'stock']
LABELS = {'calculation':'优惠金额验算','coupon':'优惠券核对','gift':'赠品核对','price':'到手价核对','stock':'券量检查'}
EVENT_LABELS = {
    'FINDING_ACKNOWLEDGED':'确认已悉知该项', 'FINDINGS_ACKNOWLEDGED':'保存悉知确认清单',
    'FINDING_ACTION':'历史处理记录', 'EVIDENCE_EXPORT_REQUESTED':'导出整合审计包',
    'RUN_REQUEST_ACCEPTED':'开始核验','AUTO_COLLECTION_RUNNING':'开始读取后台',
    'AUTO_COLLECTION_COMPLETED':'后台读取结束','AUTO_COLLECTION_FAILED':'后台读取失败',
    'AUTO_COLLECTION_WAITING_LOGIN':'等待业务登录卖家后台',
    'RUN_COMPLETED':'核验报告已生成','RUN_FINISHED':'核验报告已生成','RUN_INTERRUPTED':'核验中断',
    'REPORT_OPENED':'查看报告','COLLECTOR_CONTACT_LOST':'扩展连接中断',
    'COLLECTION_PROGRESS':'采集进度更新','USER_STOP_REQUESTED':'请求中断核验',
    'OBSERVATION_RECEIVED':'收到商品采集回执','OBSERVATION_EVIDENCE_STORED':'保存原始证据',
    'FINDING_CREATED':'记录异常或待确认项','FINDING_ACTION_ADDED':'追加处理说明',
    'ALERT_QUEUED':'生成提醒','ALERT_CONFIRMED':'确认已看到提醒',
    'COLLECTOR_HEARTBEAT':'扩展保持连接','PLAN_SCOPE_AND_RULES_CONFIRMED':'确认商品清单和规则',
    'INPUT_IMPORTED':'导入标准文件','MAPPING_CONFIRMED':'确认表格字段',
    'ALERT_EXPLICITLY_ACKNOWLEDGED':'确认已看到提醒','FINDING_ACTION_RECORDED':'追加处理说明',
    'COLLECTOR_EVENT':'采集过程说明','ALERT_RECORDED_IN_REPORT':'报告内记录提醒',
    'BACKUP_COMPLETED':'保存本轮备份','EVIDENCE_PACKAGE_EXPORTED':'导出证据包',
    'FINALIZATION_PROGRESS':'保存审计材料','FINALIZATION_COMPLETED':'审计材料保存完成',
}
TECHNICAL_EVENTS = {'COLLECTOR_HEARTBEAT','OBSERVATION_EVIDENCE_STORED','COLLECTION_PROGRESS','FINALIZATION_PROGRESS'}


def progress_view(run, plan):
    scope = run.get('module_scope', plan['modules'])
    modules = [m for m in scope if m in {'coupon','stock','price','gift'}]
    ids = {e['id'] for e in plan['entries']}
    observed = {(o['entry_id'],o['module']):o for o in run.get('observations',[]) if o['entry_id'] in ids and o['module'] in modules}
    expected = len(ids)*len(modules)
    rows = []
    for module in modules:
        receipts = [o for (entry,m),o in observed.items() if m == module]
        failed = sum(bool(o.get('error')) or not o.get('complete') for o in receipts)
        rows.append({'module':module,'label':LABELS[module],'total':len(ids),'received':len(receipts),'failed':failed})
    stage = run.get('collection_progress',{}).get('stage')
    stage = stage or next((m for m in ['coupon','stock','price','gift'] if any(r['module']==m and r['received']<r['total'] for r in rows)), 'report')
    collection_complete=bool(expected) and len(observed)==expected
    finalization=run.get('finalization')
    if finalization and finalization.get('stage')!='complete':stage=finalization['stage']
    elif collection_complete:stage='report'
    return {'total':expected,'received':len(observed),'failed':sum(r['failed'] for r in rows),
            'percent':min(100,int(len(observed)*100/expected)) if expected else 0,
            'collection_complete':collection_complete,'finalization':finalization,
            'modules':rows,'stage':stage,'gift_progress':run.get('gift_progress'),'item_id':run.get('collection_progress',{}).get('item_id'),
            'updated_at':max(filter(None,[run.get('collection_progress',{}).get('at'),run.get('heartbeat_at'),max((o.get('received_at',o['captured_at']) for o in observed.values()),default=None),run['started_at']])),
            'last_receipt_at':max((o.get('received_at',o['captured_at']) for o in observed.values()), default=None)}


def run_summary(run):
    keys = ['id','plan_id','status','started_at','ended_at','auto_collection','auto_error','connection',
            'heartbeat_at','collector_version','deadline_at','collection_progress','login_wait','check_mode','engine_version','price_source']
    output = {k:run.get(k) for k in keys}
    finalization=run.get('finalization')
    output['finalization']=finalization
    if finalization and finalization.get('stage')!='complete':
        output['status']='RUNNING'
        output['ended_at']=None
        return output
    report = run.get('report')
    if report:
        output['report'] = {k:report.get(k) for k in ['conclusion','counts','expected','interrupted']}
    return output


def business_issues(entry):
    """Formula verification notes do not require a business user's action."""
    return list(dict.fromkeys(entry.get('source',{}).get('field_issues',{}).values()))
