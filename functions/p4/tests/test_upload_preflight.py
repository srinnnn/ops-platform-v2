"""Execute-only employees cannot parse inline workbooks or leave a draft task."""
import httpx
import pytest

from p4 import brand_review, bape_routes
from p4.tests.test_brand_review import setup, WRITE


@pytest.mark.parametrize('entry', ['rapido-create', 'columbia-create', 'columbia-preview',
                                 'bape-create', 'bape-inspection'])
def test_no_file_upload_rejected_before_business_parser_or_task(setup, monkeypatch, entry):
    app, client, files, calls = setup
    workspace = app.state.pilot
    def permissions(request):
        if request.url.path.endswith('/me'):
            return httpx.Response(200, json={'employee_id': 'employee'})
        if request.url.path.endswith('/me/permissions'):
            return httpx.Response(200, json={'employee_id': 'employee', 'brand_id': request.url.params['brand_id'],
                'permissions': [{'module_id': 'P4', 'application_id': request.url.params['application_id'], 'action': action}
                                for action in ('view', 'execute')]})
        raise AssertionError('Denied upload reached a binding, archive or execution request')
    workspace.authority.transport = httpx.MockTransport(permissions)
    def forbidden(*args, **kwargs):
        raise AssertionError('Denied upload reached business parsing, task creation or archive')
    monkeypatch.setattr(brand_review, 'confirmed_standard', forbidden)
    monkeypatch.setattr(brand_review, 'standard', forbidden)
    monkeypatch.setattr(bape_routes, '_workbook', forbidden)
    monkeypatch.setattr(bape_routes, 'validate_parameters', forbidden)
    monkeypatch.setattr(workspace.state, 'create', forbidden)
    monkeypatch.setattr(workspace, 'stage', forbidden)
    before = workspace.state.store.db.execute('SELECT count(*) FROM tasks').fetchone()[0]
    if entry == 'rapido-create':
        response = client.post('/api/p4/v1/rapido/tasks', headers=WRITE, json={
            'brand_id': 'rapido', 'application_id': 'p4-rapido-review', 'shop_id': 'rapido-shop', 'standard': {}})
    elif entry.startswith('columbia'):
        path = '/api/p4/v1/columbia/' + ('preview' if entry.endswith('preview') else 'tasks')
        response = client.post(path, headers=WRITE, params={'brand_id': 'columbia', 'shop_id': 'columbia-shop'}, json={})
    else:
        workspace.scopes['bape', 'p4-bape-price-verification', 'bape-shop'] = {
            'tool': 'bape', 'brand': 'BAPE', 'brand_id': 'bape',
            'application_id': 'p4-bape-price-verification', 'shop_id': 'bape-shop'}
        path = '/api/p4/v1/bape/price-verifications' + ('/inspection' if entry.endswith('inspection') else '')
        response = client.post(path, headers=WRITE, data={
            'brand_id': 'bape', 'application_id': 'p4-bape-price-verification', 'shop_id': 'bape-shop', 'mapping': '{}'},
            files={'file': ('synthetic.xlsx', b'not parsed before permission', 'application/octet-stream')})
    assert response.status_code == 403 and response.json()['detail'] == 'PERMISSION_DENIED'
    assert workspace.state.store.db.execute('SELECT count(*) FROM tasks').fetchone()[0] == before == 0
    assert files.names == [] and calls == []
