"""Coupon-only immutable revision receipts; synthetic transports, original authorization gates."""
import json

from p4.platform import digest
from p4.web_authority import SESSION, CSRF
from p4.tests.test_brand_review import setup, create, WRITE, coupon_identity, xlsx


def capture(client):
    task = create(client, 'coupon').json()
    path = '/api/p4/v1/rapido/tasks/' + task['task_id']
    packet = {'task_id': task['task_id'], 'standard_sha256': task['standard_sha256'],
              'collection_complete': True, 'platform_identity': coupon_identity(task),
              'records': [{'url': 'https://synthetic.test/coupon?type_id=C1', 'fields': {}}]}
    result = client.post(path + '/captures', headers=WRITE, json=packet)
    assert result.status_code == 200
    current = result.json()
    body = {'standard_sha256': task['standard_sha256'], 'capture_sha256': current['capture_sha256'],
            'expected_revision': 0, 'reviews': [{'coupon_id': 'C1', 'status': 'passed', 'note': 'synthetic'}]}
    return path, current, body


def stored(files, item):
    content = files.data[item['operation_id']]
    assert len(content) == item['size']
    return json.loads(content)


def test_coupon_revisions_preserve_original_and_current_archive(setup):
    app, client, files, _ = setup
    path, initial, body = capture(client)
    original = initial['file_archive']['output']['files'][0]
    original_bytes = files.data[original['operation_id']]
    first = client.post(path + '/coupon-reviews', headers=WRITE, json=body)
    assert first.status_code == 200
    first = first.json()
    assert first['coupon_review_revision'] == 1
    assert first['file_archive']['state'] == 'VERIFIED'
    assert stored(files, first['file_archive']['output']['files'][0])['result'] == first['result']
    body = {**body, 'expected_revision': 1, 'reviews': [{'coupon_id': 'C1', 'status': 'problem', 'note': 'corrected'}]}
    second = client.post(path + '/coupon-reviews', headers=WRITE, json=body)
    assert second.status_code == 200
    second = second.json()
    assert second['coupon_review_revision'] == 2
    archived = stored(files, second['file_archive']['output']['files'][0])
    assert archived['result'] == second['result']
    assert archived['coupon_review_revision'] == 2 and archived['coupon_reviews'] == second['coupon_reviews']
    assert second['review_result']['result_sha256'] == digest(archived['result'])
    history = second['file_archive']['coupon_history']
    assert len(history) == 2 and history[0]['files'][0] == original
    assert stored(files, history[1]['files'][0])['result'] == first['result']
    assert files.data[original['operation_id']] == original_bytes


def test_coupon_unknown_upload_retry_only_finishes_same_revision(setup):
    app, client, files, calls = setup
    path, initial, body = capture(client)
    files.pending = True
    response = client.post(path + '/coupon-reviews', headers=WRITE, json=body)
    assert response.status_code == 503 and response.json()['detail'] == 'COUPON_REVIEW_ARCHIVE_PENDING'
    task = app.state.pilot.state.get(initial['task_id'])
    operation = task['coupon_review_pending']['archive']['files'][0]['operation_id']
    public = client.get('/api/p4/v1/tasks/' + initial['task_id']).json()
    assert public['coupon_review_revision'] == 0 and public['file_archive']['state'] == 'PENDING'
    assert public['review_outcome'] == 'UNKNOWN'
    engine_calls = len(calls)
    changed = {**body, 'reviews': [{'coupon_id': 'C1', 'status': 'problem', 'note': 'different packet'}]}
    assert client.post(path + '/coupon-reviews', headers=WRITE, json=changed).status_code == 409
    files.pending = False
    response = client.post(path + '/coupon-reviews', headers=WRITE, json=body)
    assert response.status_code == 200
    task = response.json()
    assert task['coupon_review_revision'] == 1 and task['file_archive']['state'] == 'VERIFIED'
    assert task['file_archive']['output']['files'][0]['operation_id'] == operation
    assert len(calls) == engine_calls
    assert client.post(path + '/coupon-reviews', headers=WRITE, json=body).status_code == 409


def test_coupon_history_download_stays_task_owner_and_verified_scoped(setup, monkeypatch):
    app, client, files, _ = setup
    path, initial, body = capture(client)
    final = client.post(path + '/coupon-reviews', headers=WRITE, json=body).json()
    historical = final['file_archive']['coupon_history'][0]['files'][0]['file_id']
    monkeypatch.setattr(app.state.pilot.authority, 'download',
                        lambda request, task, item, authorization=None: {'file_id': item['file_id']})
    root = '/api/p4/v1/tasks/' + initial['task_id'] + '/files/' + historical + '/access-authorizations'
    assert client.post(root, headers=WRITE).status_code == 200
    response = client.post('/api/p4/v1/rapido/tasks', headers={**WRITE, 'Idempotency-Key': 'other-task'},
                           json={'brand_id': 'rapido', 'application_id': 'p4-rapido-review', 'shop_id': 'rapido-shop',
                                 'standard': {'operation': 'price', 'files': {'price': xlsx()}}})
    assert response.status_code == 201
    other = response.json()
    assert client.post('/api/p4/v1/tasks/' + other['task_id'] + '/files/' + historical + '/access-authorizations', headers=WRITE).status_code == 404
    assert client.post(root, headers={**WRITE, 'Cookie': f'{SESSION}=other; {CSRF}=synthetic-csrf'}).status_code in (403, 404)
    def unverified(task):
        task['coupon_review_archives'].insert(0, {'state': 'PENDING', 'files': [{'file_id': 'unverified'}]})
    app.state.pilot.state.mutate(initial['task_id'], unverified)
    assert client.post('/api/p4/v1/tasks/' + initial['task_id'] + '/files/unverified/access-authorizations', headers=WRITE).status_code == 404
