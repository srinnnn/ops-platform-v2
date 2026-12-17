"""Keep the daily price workbook independent of promotion review aliases."""
from io import BytesIO
from unittest.mock import Mock

from fastapi.testclient import TestClient
from openpyxl import Workbook
import pytest

from p4.tools.anf.anf import app
from p4.tools.anf.anf.daily_prices import inspect_daily_prices
from p4.tools.anf.anf.service import Settings


HEADERS = ['Brand', '商品编号', 'Price Flag', '生效时间']


@pytest.mark.parametrize('extra', ['KIC', '商品编码', '促销生效时间'])
def test_daily_prices_do_not_remap_promotion_aliases(tmp_path, extra):
    book = Workbook()
    book.active.append([*HEADERS, extra])
    book.active.append(['ANF', '001', 'RL', '12.17-12.25', '其他字段'])
    path = tmp_path / 'daily.xlsx'
    book.save(path)

    sheet, = inspect_daily_prices(path)['sheets']
    assert sheet['valid']
    assert sheet['fields'] == dict(brand=0, code=1, price_flag=2, effective_period=3)
    assert sheet['period_examples'] == ['12.17-12.25']
    assert sheet['flag_values'] == [dict(value='RL', count=1)]


def test_daily_upload_keeps_other_sheets_usable_and_requires_original_daily_headers(tmp_path, monkeypatch):
    book = Workbook()
    book.active.append([*HEADERS, '生效时间'])
    book.create_sheet('缺原商品编号').append(['Brand', 'KIC', 'Price Flag', '生效时间'])
    book.create_sheet('缺原生效时间').append(['Brand', '商品编号', 'Price Flag', '促销生效时间'])
    book.create_sheet('缺价格标记').append(['Brand', '商品编号', '生效时间'])
    good = book.create_sheet('可用')
    good.append(HEADERS)
    good.append(['HCO', '002', 'RP', '12.20-12.25'])
    content = BytesIO()
    book.save(content)

    monkeypatch.setattr(app, 'configured_signers', lambda: {})
    settings = Settings(tmp_path / 'data', tmp_path / 'profile', tmp_path / 'runs')
    with TestClient(app.create_app(settings, browser_factory=Mock(), archive_token='')) as client:
        response = client.post('/api/daily-inputs', data=dict(kind='PRICE', brand='HCO'),
                               files={'file': ('daily.xlsx', content.getvalue())})
    assert response.status_code == 200, response.text
    result = response.json()
    assert result['validation_scope'] == 'STRUCTURE_ONLY'
    duplicate, code, period, flag, valid = result['sheets']
    assert not duplicate['valid'] and duplicate['ambiguous_fields'] == {'effective_period': [3, 4]}
    assert not code['valid'] and code['missing_fields'] == ['code']
    assert not period['valid'] and period['missing_fields'] == ['effective_period']
    assert not flag['valid'] and flag['missing_fields'] == ['price_flag']
    assert valid['valid'] and valid['brand_values'] == [dict(value='HCO', count=1)]
