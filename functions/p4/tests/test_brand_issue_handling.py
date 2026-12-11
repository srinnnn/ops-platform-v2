"""Original human acknowledgements cannot overwrite price conclusions or files."""
from copy import deepcopy

import pytest

from p4 import brand_review
from p4.platform import digest
from p4.tests.test_brand_review import setup, create, packet, xlsx, WRITE, SESSION


@pytest.fixture
def completed(setup, monkeypatch):
    app, client, files, _ = setup
    row = {'id': 1, 'key': 'SYNTHETIC', 'sku': '001', 'field': '售价',
           'expected': 80, 'actual': 81, 'status': '不一致', 'reason': '原表价格不同',
           'source': {'sheet': '品牌', 'row': 2}, 'target': {'sheet': '平台', 'row': 2}}
    def engine(name, *args):
        return {'complete': True, 'outcome': 'FAIL'} if name == 'summarize_review' else {
            'results': [row, {**row, 'id': 2, 'status': '一致'}]}
    monkeypatch.setattr(brand_review, 'engine', engine)
    task = create(client, 'listing_after').json()
    path = '/api/p4/v1/rapido/tasks/' + task['task_id']
    response = client.post(path + '/captures', headers=WRITE,
                           json=packet(task, files={'backend': xlsx()}))
    assert response.status_code == 200, response.text
    task = response.json()
    body = {'standard_sha256': task['standard_sha256'], 'result_sha256': digest(task['result']),
            'expected_revision': 0, 'issue_id': '1', 'handled': True}
    return app, client, files, path, task, body


def test_acknowledge_cancel_restore_and_retry_preserve_original(completed):
    _, client, files, path, task, body = completed
    archived = deepcopy(files.data)
    result = client.post(path + '/issue-handling', headers=WRITE, json=body)
    assert result.status_code == 200, result.text
    current = result.json()
    assert current['issue_handling']['1']['handled'] is True
    assert current['issue_handling']['1']['originalStatus'] == '不一致'
    assert current['issue_handling_revision'] == 1
    assert current['result'] == task['result']
    assert current['review_result'] == task['review_result']
    assert current['file_archive'] == task['file_archive']
    assert files.data == archived
    retry = client.post(path + '/issue-handling', headers=WRITE, json=body).json()
    assert retry['issue_handling_revision'] == 1
    restored = client.get('/api/p4/v1/tasks/' + task['task_id']).json()
    assert restored['issue_handling'] == current['issue_handling']
    cancelled = client.post(path + '/issue-handling', headers=WRITE,
                            json={**body, 'expected_revision': 1, 'handled': False}).json()
    assert cancelled['issue_handling']['1']['handled'] is False
    assert cancelled['issue_handling_revision'] == 2
    assert cancelled['review_outcome'] == 'FAIL'
    assert client.post(path + '/issue-handling', headers=WRITE, json=body).status_code == 409


@pytest.mark.parametrize('change,status', [
    ({'issue_id': '2'}, 422), ({'issue_id': 'absent'}, 422), ({'handled': 'true'}, 422),
    ({'standard_sha256': '0' * 64}, 409), ({'result_sha256': '0' * 64}, 409),
    ({'expected_revision': 3}, 409), ({'expected_revision': True}, 422),
])
def test_binding_and_revision_are_checked_before_mutation(completed, change, status):
    _, client, _, path, task, body = completed
    assert client.post(path + '/issue-handling', headers=WRITE, json={**body, **change}).status_code == status
    current = client.get('/api/p4/v1/tasks/' + task['task_id']).json()
    assert not current.get('issue_handling')
    assert current['result'] == task['result']


def test_owner_and_csrf_cannot_acknowledge(completed):
    _, client, _, path, _, body = completed
    assert client.post(path + '/issue-handling', json=body).status_code == 403
    client.cookies.set(SESSION, 'other')
    assert client.post(path + '/issue-handling', headers=WRITE, json=body).status_code == 404
