"""One listener, synthetic five-scope enrollment; no merchants, keys or deployment."""
import copy
import json
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from p4 import cli
from p4.pilot import create_pilot_app, PREFIX
from p4.stop_proof import StopProofVerifier, TrustedSigner
from p4.tests.test_af_hco_service_profile import (
    Authority, body, configure, scope, secret,
    test_stored_old_or_forged_contract_rejected_at_all_task_boundaries as check_old_task,
)


def collectors():
    return [dict(tool=tool, brand=brand, brand_id=bid, application_id=app, shop_id=shop,
                 workspace_secret_env='OPS_P4_' + brand.upper() + '_WORKSPACE_SECRET')
            for tool, brand, bid, app, shop in [
                ('bape', 'BAPE', 'b3fcfcc319ba669fae2a92780cc62601', 'p4-bape-price-verification', '22'),
                ('rapido', 'RAPIDO', '842552234f8c9496f6c55ba2359ae221', 'p4-rapido-review', 'sit-rapido-review'),
                ('columbia', 'Columbia', '44fb5b8cf9f4700a8ca57bd06605377e', 'p4-columbia-review', 'sit-columbia-review'),
            ]]


def enrolled(monkeypatch):
    cfg, trust, launched = configure(monkeypatch, ('ANF', 'HCO'))
    service = cli.configured_service_transport({})
    service.http = httpx.Client(base_url='https://core.invalid/api/core/v1/',
        transport=httpx.MockTransport(lambda request: httpx.Response(200, json={'execution': None})))
    service.close = service.http.close
    rows = collectors()
    for i, row in enumerate(rows, 5):
        monkeypatch.setenv(row['workspace_secret_env'], secret(i))
        name = 'OPS_P4_' + row['brand'].upper() + '_STOP_PROOF_SECRET'
        monkeypatch.setenv(name, secret(i + 10))
        trust.append(dict(key_id='synthetic-' + row['brand'], secret_env=name,
                          brand_id=row['brand_id'], application_id=row['application_id'], store_id=row['shop_id']))
    # The existing source config also holds historical daily settings; this
    # profile consumes only its exact three collector rows, never starts daily.
    pilots = dict(review_pilots=[*cfg['review_pilots'], *rows], anf_hco_daily={'not_consumed': True})
    monkeypatch.setenv('OPS_FIRST_PILOTS_CONFIG_JSON', json.dumps(pilots))
    monkeypatch.setenv('OPS_P4_STOP_PROOF_TRUST_JSON', json.dumps(trust))
    monkeypatch.setattr('sys.argv', ['p4', '--container', '--enrolled-reviews-from-env'])
    return cfg, pilots, trust, launched


def test_explicit_enrolled_cli_keeps_five_scopes_and_starts_no_other_apps(monkeypatch):
    cfg, pilots, trust, launched = enrolled(monkeypatch)
    import p4.sit_container
    monkeypatch.setattr(p4.sit_container, 'start_daily_report', lambda *a: pytest.fail('daily started'))
    counted = []
    from p4.stop_proof import configured_stop_proof_verifier
    def once(rows, **kwargs):
        counted.append(copy.deepcopy(rows))
        return configured_stop_proof_verifier(rows, **kwargs)
    monkeypatch.setattr('p4.stop_proof.configured_stop_proof_verifier', once)
    cli.main()
    assert len(launched) == 1 and len(counted) == 1 and len(counted[0]) == 5
    with TestClient(launched[0]) as client:
        assert client.get('/api/health').json()['portable_stop_proof'] == {
            'anf': True, 'hco': True, 'bape': True, 'rapido': True, 'columbia': True}
        for path in ('/p1/health', '/api/p4/v2/tasks', '/api/p3/v1/health', '/api/p4/v1/anf/activity-list-tasks'):
            assert client.get(path).status_code == 404


@pytest.mark.parametrize('failure', ['missing', 'duplicate', 'scope', 'workspace-name', 'af-scope',
                                   'proof-missing', 'proof-extra', 'proof-reuse', 'workspace-reuse', 'off'])
def test_enrolled_config_rejects_inexact_scope_or_credentials(monkeypatch, failure):
    cfg, pilots, trust, launched = enrolled(monkeypatch)
    if failure == 'missing': pilots['review_pilots'].pop()
    elif failure == 'duplicate': pilots['review_pilots'].append(copy.deepcopy(pilots['review_pilots'][-1]))
    elif failure == 'scope': pilots['review_pilots'][-1]['shop_id'] = 'other'
    elif failure == 'workspace-name': pilots['review_pilots'][-1]['workspace_secret_env'] = 'OPS_P4_ANF_WORKSPACE_SECRET'
    elif failure == 'af-scope': cfg['review_pilots'][0]['shop_id'] = 'other'
    elif failure == 'proof-missing': trust.pop()
    elif failure == 'proof-extra': trust.append({**trust[-1], 'key_id': 'other', 'store_id': 'other'})
    elif failure == 'proof-reuse': monkeypatch.setenv(trust[-1]['secret_env'], secret(12))
    elif failure == 'workspace-reuse': monkeypatch.setenv(pilots['review_pilots'][-1]['workspace_secret_env'], secret(2))
    elif failure == 'off': monkeypatch.setenv('OPS_P4_REQUIRE_PORTABLE_PROOF', '0')
    monkeypatch.setenv('OPS_AF_HCO_REVIEW_CONFIG_JSON', json.dumps(cfg))
    monkeypatch.setenv('OPS_FIRST_PILOTS_CONFIG_JSON', json.dumps(pilots))
    monkeypatch.setenv('OPS_P4_STOP_PROOF_TRUST_JSON', json.dumps(trust))
    with pytest.raises(ValueError): cli.main()
    assert launched == []


@pytest.mark.parametrize('boundary', ['not-container', 'not-sit', 'biore-recovery'])
def test_enrolled_cli_requires_its_explicit_sit_boundary(monkeypatch, boundary):
    _, _, _, launched = enrolled(monkeypatch)
    if boundary == 'not-container':
        monkeypatch.setattr('sys.argv', ['p4', '--enrolled-reviews-from-env'])
    elif boundary == 'not-sit':
        monkeypatch.setenv('ENV_ORIGIN', 'production')
    else:
        monkeypatch.setattr('sys.argv', ['p4', '--container', '--enrolled-reviews-from-env', '--resume-biore-archive', 'old'])
    with pytest.raises(SystemExit): cli.main()
    assert launched == []


def test_original_af_only_still_rejects_five_scope_trust(monkeypatch):
    _, _, _, launched = enrolled(monkeypatch)
    monkeypatch.setattr('sys.argv', ['p4', '--container', '--af-hco-review-from-env'])
    with pytest.raises(ValueError, match='INVALID_STOP_PROOF_TRUST_SCOPE'): cli.main()
    assert launched == []


def test_enrolled_cli_never_enters_company_shared_gateway(monkeypatch):
    _, _, _, launched = enrolled(monkeypatch)
    def forbidden(app):
        pytest.fail('Dedicated five-scope listener called the company shared gateway')
    cli.main(wrap_application=forbidden)
    assert len(launched) == 1
    with TestClient(launched[0]) as client:
        for path in ('/workbench/p2/', '/api/p3/v1/health', '/p1/health', '/api/p4/v2/tasks'):
            assert client.get(path).status_code == 404


@pytest.mark.parametrize('mutation', [{}, {'execution_contract': 'wrong'}])
def test_enrolled_af_contract_and_listing_keep_original_denials(tmp_path, mutation):
    rows = [scope('ANF'), scope('HCO'), *collectors()]
    verifier = StopProofVerifier({str(i): TrustedSigner(
        (row['brand_id'], row['application_id'], row['shop_id']), bytes([i + 30]) * 32)
        for i, row in enumerate(rows)})
    class ProfileAuthority(Authority):
        def devices(self, brand, application):
            from p4.web_device_authority import CoreReviewDevices
            return CoreReviewDevices('https://core.invalid', brand=brand, application=application,
                transport=httpx.MockTransport(lambda request: httpx.Response(503)))
    app = create_pilot_app(tmp_path, ProfileAuthority(), rows, stop_proof_verifier=verifier,
                           enrolled_review_profile=True)
    with TestClient(app, headers={'X-Test-Owner': 'synthetic-employee'}) as client:
        check_old_task((client, app.state.pilot), mutation)
        for row in rows[:2]:
            params = {k: row[k] for k in ('brand_id', 'application_id')}
            assert client.get(PREFIX + '/device', params={**params, 'task_type': 'anf_activity_list'}).status_code == 404
            created = client.post(PREFIX + '/tasks', json=body(row), headers={'Idempotency-Key': row['brand']})
            assert created.status_code == 201 and created.json()['execution_contract'] == 'af-hco-review-v1'
        # Existing generic task URLs must still read the three collector scopes;
        # applying the AF contract to the entire listener would break them.
        for row in rows[2:]:
            params = {k: row[k] for k in ('brand_id', 'application_id')}
            shops = client.get(PREFIX + '/pilot-shops', params=params)
            assert shops.status_code == 200 and shops.json()['items'] == [{'shop_id': row['shop_id'], 'label': row['shop_id']}]
            task = app.state.pilot.state.create('synthetic-employee', row['brand'], {
                **row, 'operation': 'price_review' if row['tool'] == 'bape' else 'coupon',
                'pilot': 1, 'parameters': {}, 'standard_sha256': 'a' * 64})
            detail = client.get(PREFIX + '/tasks/' + task['task_id'])
            assert detail.status_code == 200 and detail.json()['task_id'] == task['task_id']
            listing = client.get(PREFIX + '/tasks', params=params)
            assert listing.status_code == 200 and [item['task_id'] for item in listing.json()['items']] == [task['task_id']]


def test_enrolled_profile_has_explicit_sit_entry_and_original_af_entry_unchanged():
    text = (Path(__file__).parents[2] / 'delivery/p4/container-entrypoint.sh').read_text(encoding='utf-8')
    section = text.split('enrolled-p4-reviews-shanghai-sit)', 1)[1].split(';;', 1)[0]
    assert '--enrolled-reviews-from-env' in section and 'ENV_ORIGIN' in section
    section = text.split('af-hco-review-shanghai-sit)', 1)[1].split(';;', 1)[0]
    assert '--af-hco-review-from-env' in section and '--enrolled-reviews-from-env' not in section
