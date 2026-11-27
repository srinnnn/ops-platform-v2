import copy
import io
import json
import zipfile
import pytest
from biore_review.gift_presentation import present_gift,present_run

AT='2026-10-23T12:00:00+08:00'

def fixed(**changes):
    r={'entry_id':'e','item_id':'123','sku_id':'456','module':'gift','gift_scope':'fixed','reason_code':'FIXED_NOT_FOUND',
       'status':'UNKNOWN','reason':'技术依据 PM_OLD','expected':[{'name':'斜挎包','quantity':None}],
       'channels':{'qianniu':{'status':'FAIL','reason':'未找到'},'oms':{'state':'READ_COMPLETE','activities':[]}}}
    r.update(changes);return r


def test_missing_both_channels_names_the_expected_gift_without_claiming_a_proven_merchant_error():
    r=fixed();out=present_gift(r,at=AT)
    assert '表里要求送「斜挎包」' in out['display_reason'] and '千牛和OMS都没找到本期给这个规格' in out['display_reason']
    assert out['status']=='UNKNOWN' and out['reason']==r['reason']
    assert '没有配置' not in out['display_reason']


@pytest.mark.parametrize('start,end,expected,forbidden',[
    ('2026-04-01 00:00:00','2026-04-07 23:59:59','2026年4月7日结束','尚未开始'),
    ('2026-11-01 00:00:00','2026-11-07 23:59:59','2026年11月1日开始','已结束'),
    ('invalid','invalid','尚未确认活动是否可用','已结束'),
])
def test_name_only_activity_states_use_the_saved_capture_time(start,end,expected,forbidden):
    r=fixed();r['channels']['oms']['historical_name_matches']=[{'activity_code':'PM_OLD','start':start,'end':end}]
    out=present_gift(r,observation={'captured_at':AT},at='2030-01-01T00:00:00Z')
    assert expected in out['display_reason'] and forbidden not in out['display_reason']
    assert 'PM_OLD' not in out['display_reason'] and 'PM_OLD' in str(out['display_details'])
    assert '同一赠品' in out['display_action'] or '同一赠品' in str(out['display_details'])


def test_several_old_activities_are_summarized_without_claiming_gift_details_were_read():
    r=fixed();r['channels']['oms']['historical_name_matches']=[{'activity_code':'PM'+str(i),'start':'2026-08-01 00:00:00','end':f'2026-08-{day:02d} 23:59:59'} for i,day in enumerate([13,19,19,7])]
    out=present_gift(r,at=AT)
    assert '4个同名旧活动' in out['display_reason'] and '2026年8月19日结束' in out['display_reason']
    assert '没有该活动赠品详情' in str(out['display_details'])


def test_other_sku_is_explained_without_claiming_its_gift_is_identical():
    out=present_gift(fixed(reason_code='SKU_CONFIGURED_ELSEWHERE',related_sku_ids=['789']),at=AT)
    assert '表里这个规格没找到，同商品另一个规格有赠品配置' in out['display_reason']
    assert '789' not in out['display_reason'] and '789' in str(out['display_details'])
    assert '同一个赠品' not in out['display_reason']


@pytest.mark.parametrize('reason,label',[
    ('需要登录OMS后台','需要登录'),('当前账号没有权限','账号权限不足'),('后台店铺与本期清单不一致','查到的店铺不对'),
    ('证据时间无效或超过15分钟新鲜度限制','数据已过期'),('采集时间无效','数据时间不明'),('采集商品ID不匹配','读到其他商品'),
    ('同一标准名称对应多个后台赠品，无法唯一确定','同名赠品不唯一'),('多个标准赠品对应同一后台赠品，无法唯一核对','赠品对应关系不清'),('赠品活动在导出期间变化','读取时配置有变化'),
    ('下载失败 timeout','赠品读取失败'),('标准文件读取缺口：赠品单元格错误','表里要求没读清'),
    ('赠品描述含未适配的选择/条件规则','这类赠送方式待确认'),('采集字段无效或不完整','赠品数据不完整'),('未收到本项采集证据','还没读到赠品'),
])
def test_read_failures_and_unclear_standards_are_not_presented_as_missing_configuration(reason,label):
    r=fixed(reason=reason,reason_code='STANDARD_OR_RECEIPT_GAP')
    out=present_gift(r,at=AT)
    assert out['display_status']==label and '没找到本期给这个规格' not in out['display_reason']
    assert out['status']=='UNKNOWN' and out['display_action']


def test_fixed_quantity_difference_does_not_hide_behind_general_name_message():
    out=present_gift(fixed(status='FAIL',reason_code='FIXED_DIFFERENCE',expected=[{'name':'斜挎包','quantity':2}],actual=[{'title':'斜挎包','quantity':1}],
        comparisons=[{'status':'FAIL','reason':'原表明确数量与后台不一致','expected':{'name':'斜挎包','quantity':2},'actual':{'title':'斜挎包','quantity':1}}]),at=AT)
    assert '表里2份，后台1份' in out['display_reason']


@pytest.mark.parametrize('state,start,end,label',[
    ('已终止','2026-10-01 00:00:00','2026-11-01 00:00:00','相关活动已终止'),
    ('当前时间不在活动窗口','2026-04-01 00:00:00','2026-04-07 00:00:00','赠送时间已结束'),
    ('当前时间不在活动窗口','2026-11-01 00:00:00','2026-11-07 00:00:00','活动还没开始'),
    ('当前有效','2026-10-01 00:00:00','2026-11-01 00:00:00','需确认赠送条件'),
    ('订单类型不适用','2026-10-01 00:00:00','2026-11-01 00:00:00','需确认适用活动'),
])
def test_detail_confirmed_gifts_distinguish_termination_dates_and_conditions(state,start,end,label):
    r=fixed(related_oms=[{'activity_code':'PM_DETAIL','state':state,'threshold':99}])
    r['channels']['oms']['activities']=[{'activity_code':'PM_DETAIL','time_windows':[{'tsStartTime':start,'tsEndTime':end}]}]
    out=present_gift(r,at=AT)
    assert out['display_status']==label and out['status']=='UNKNOWN'
    assert '都没找到本期给这个规格' not in out['display_reason']


def test_mixed_old_and_future_name_only_activities_do_not_get_called_all_expired():
    r=fixed();r['channels']['oms']['historical_name_matches']=[
        {'activity_code':'past','start':'2026-04-01 00:00:00','end':'2026-04-07 23:59:59'},
        {'activity_code':'future','start':'2026-11-01 00:00:00','end':'2026-11-07 23:59:59'}]
    out=present_gift(r,at=AT)
    assert '有的已结束、有的尚未开始' in out['display_reason']


def test_order_unknown_new_play_is_explained_without_affecting_fixed_results():
    r=fixed(gift_scope='order',standard={'issues':['标准未明确可比较的满额门槛','此条规则未取得明确起止时间','该条含抽奖玩法，尚未适配对应后台配置字段']})
    out=present_gift(r,at=AT)
    assert all(s in out['display_reason'] for s in ['没写满多少元才送','没确认哪段时间赠送','这类玩法还不能自动核对'])
    assert out['status']=='UNKNOWN' and out['reason']==r['reason']


def test_order_rule_explains_threshold_name_and_time_without_activity_codes():
    r=fixed(gift_scope='order',status='FAIL',standard={'gifts':[{'name':'化妆包'}]},comparisons=[
        {'field':'满额门槛','expected':'99','actual':'109','status':'FAIL'},
        {'field':'赠品名称及规格','expected':'化妆包','actual':'帆布袋','status':'FAIL'},
        {'field':'活动时间覆盖标准区间','expected':'long date','actual':'long date','status':'FAIL'}])
    out=present_gift(r,at=AT)
    assert '表里满99元才送，后台设置满109元才送' in out['display_reason']
    assert '表里送「化妆包」，后台送「帆布袋」' in out['display_reason']
    assert '整段日期' in out['display_reason'] and 'PM_OLD' not in out['display_reason']


def test_reading_and_exporting_old_report_does_not_rewrite_saved_results(tmp_path):
    from biore_review.api import create_app
    from fastapi.testclient import TestClient
    app=create_app(tmp_path,'token',background=False,minimum_free=0);store=app.state.store
    plan={'id':'p','entries':[{'id':'e','expected_gift_names':[{'name':'斜挎包'}]}],'artifact_ids':[]}
    run={'id':'r','plan_id':'p','status':'COMPLETED','ended_at':AT,'observations':[],'report':{'results':[fixed()],'conclusion':'INCOMPLETE'}}
    store.put('plan','p',plan,'TEST');store.put('run','r',run,'TEST')
    before=copy.deepcopy(store.get('run','r'))
    with TestClient(app) as client:
        response=client.get('/api/v1/runs/r',headers={'Authorization':'Bearer token'})
        assert response.status_code==200
        assert '表里要求送「斜挎包」' in response.json()['run']['report']['results'][0]['display_reason']
        assert store.get('run','r')==before
        exported=client.get('/api/v1/runs/r/evidence-package',headers={'Authorization':'Bearer token'})
        assert exported.status_code==200
        archive=zipfile.ZipFile(io.BytesIO(exported.content))
        assert json.loads(archive.read('run.json'))==before
        page=archive.read('report.html').decode()
        assert '表里要求送「斜挎包」' in page and '<details>' in page and '技术依据 PM_OLD' in page
        assert store.get('run','r')==before


def test_findings_and_report_share_wording_without_changing_counts():
    run={'report':{'results':[fixed()],'counts':{'UNKNOWN':1}},'ended_at':AT}
    findings=[{'result':fixed(),'actions':[]}];before=copy.deepcopy((run,findings))
    shown,listed=present_run(run,{'entries':[]},findings)
    assert shown['report']['results'][0]['display_reason']==listed[0]['result']['display_reason']
    assert shown['report']['counts']=={'UNKNOWN':1} and (run,findings)==before


@pytest.mark.parametrize('new_name',['春游折叠杯','冬季香薰石'])
def test_next_period_gift_name_identifiers_and_dates_are_taken_only_from_new_evidence(new_name):
    r=fixed(item_id='987650001',sku_id='987650002',expected=[{'name':new_name,'quantity':None}])
    r['channels']['oms']['historical_name_matches']=[{'activity_code':'NEW_PERIOD_2028','start':'2028-05-01 00:00:00','end':'2028-05-09 23:59:59'}]
    out=present_gift(r,observation={'captured_at':'2028-04-23T12:00:00+08:00'})
    assert f'表里要求送「{new_name}」' in out['display_reason']
    assert '2028年5月1日开始' in out['display_reason']
    assert 'NEW_PERIOD_2028' in str(out['display_details']) and '987650002' in str(out['display_details'])
    assert all(old not in out['display_reason'] for old in ['斜挎包','湿敷棉','抽拉卡包','2026'])
