"""SIT bootstrap for the two enrolled review shops."""
from collections.abc import Mapping, Sequence
from hashlib import sha256
import json
import os
import re

from fastapi import FastAPI
import httpx

from platform_task_workspace import TaskWorkspaceClient
from ..core_files import FileArchiveError, file_scope, read_bytes
from ..core_service_files import CoreServiceFileTransport
from ..file_archive import original_file_limit
from ..runtime_base import ReviewServiceConfig, create_review_service_app
from ..web_auth import CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE, checked_origin
from ..workspace_store import CoreWorkspaceStore, RETENTION_STATE_DETAIL_PRUNED, ReviewFileGateway
from .domain import APPLICATION_ID, BRAND_IDS, BRAND_SHOPS
from .clearance import APPLICATION_ID as CLEARANCE_APPLICATION_ID
from .clearance.service import AfHcoClearanceModule
from .daily.domain import APPLICATION_ID as DAILY_APPLICATION_ID
from .daily.service import AfHcoDailyModule
from .service import AfHcoReviewModule
from .sort_preview import APPLICATION_ID as SORT_APPLICATION_ID
from .sort_preview.service import AfHcoSortModule
from .workbooks import AF_HCO_SOURCE_FILE_BYTES


def _unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('DUPLICATE_CONFIG_FIELD')
    return result


def load_sit_config(env: Mapping[str, str] | None = None) -> dict:
    env = os.environ if env is None else env
    if env.get('ENV_ORIGIN') != 'sit':
        raise ValueError('SIT_ENV_REQUIRED')
    try:
        cfg = json.loads(env['OPS_AF_HCO_REVIEW_CONFIG_JSON'], object_pairs_hook=_unique_fields)
        public = checked_origin(cfg['public_origin'], False)
        core = checked_origin(cfg.get('core_origin', cfg.get('biore_archive_core_origin')), False)
        pilots = cfg['review_pilots']
        if not isinstance(pilots, list) or len(pilots) != 2 or {p['brand'] for p in pilots} != set(BRAND_IDS):
            raise ValueError
        for p in pilots:
            brand = p['brand']
            if (p['brand_id'] != BRAND_IDS[brand] or p['shop_id'] != BRAND_SHOPS[brand]
                    or p['application_id'] != APPLICATION_ID or p['tool'] != 'anf'
                    or p.get('operation', 'activity_review') != 'activity_review'
                    or p['workspace_secret_env'] != f'OPS_P4_{brand}_WORKSPACE_SECRET'
                    or not isinstance(p.get('label', ''), str)):
                raise ValueError
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError('INVALID_AF_HCO_REVIEW_CONFIG') from exc
    return dict(public_origin=public, core_origin=core, review_pilots=pilots)


def filter_af_hco_stop_proof_trust(raw_trust_json: str, scopes: Sequence[dict]) -> list[dict]:
    wanted = {(p['brand_id'], p['application_id'], p['shop_id']): p['brand'] for p in scopes
              if p['brand'] in BRAND_IDS and p['brand_id'] == BRAND_IDS[p['brand']]
              and p['shop_id'] == BRAND_SHOPS[p['brand']] and p['application_id'] == APPLICATION_ID}
    rows = json.loads(raw_trust_json, object_pairs_hook=_unique_fields)
    if not isinstance(rows, list) or not wanted or len(wanted) != len(scopes):
        raise ValueError('INVALID_STOP_PROOF_TRUST')
    chosen = {}
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError('INVALID_STOP_PROOF_TRUST')
        scope = row.get('brand_id'), row.get('application_id'), row.get('store_id')
        if scope not in wanted:
            continue
        if (scope in chosen or not isinstance(row.get('key_id'), str) or not row['key_id'].strip()
                or row.get('secret_env') != f'OPS_P4_{wanted[scope]}_STOP_PROOF_SECRET'):
            raise ValueError('INVALID_STOP_PROOF_TRUST')
        chosen[scope] = row
    if len({r['key_id'] for r in chosen.values()}) != len(wanted):
        raise ValueError('INCOMPLETE_STOP_PROOF_TRUST')
    return [chosen[key] for key in wanted]


class ReviewWorkspaceClient(TaskWorkspaceClient):
    def list(self, employee_id, cursor='0', *, idempotency_key=None):
        page = super().list(employee_id, cursor, idempotency_key=idempotency_key)
        # CoreWorkspaceStore projects only the summary, while Core adds these
        # two retention fields to the envelope after the immutable summary.
        for row in page['items']:
            if row.get('retention_state') == RETENTION_STATE_DETAIL_PRUNED:
                row['summary'] = {**row['summary'], 'retention_state': RETENTION_STATE_DETAIL_PRUNED,
                                  'detail_pruned_at': row.get('detail_pruned_at')}
        return page


class P3WorkspaceClient(ReviewWorkspaceClient):
    """The shared constructor supports P1/P4 only. Bind enrolled P3 routes here."""

    def __init__(self, http, brand_id, application_id, bearer):
        if brand_id not in BRAND_IDS.values() or application_id not in (CLEARANCE_APPLICATION_ID, SORT_APPLICATION_ID):
            raise ValueError('INVALID_TASK_WORKSPACE_SCOPE')
        self.http, self.bearer = http, bearer
        self.brand_id, self.application_id = brand_id, application_id
        self.path = f'service-task-workspaces/P3/{application_id}/{brand_id}/tasks'


class ReviewTransport(CoreServiceFileTransport):
    """Bind an authorized task before Core issues its archive credential."""

    def bind_original(self, request, task):
        scope = file_scope(task)
        intent = self.http.post(
            'service-task-intents', json={**scope, 'employee_id': task['employee_id']},
            headers={'Authorization': 'Bearer ' + self.workload_bearer()},
        )
        intent.raise_for_status()
        try:
            binding = intent.json()
            if (intent.status_code != 200 or not binding['binding_id']
                    or binding['state'] not in ('PENDING', 'ACTIVE')):
                raise ValueError
        except (ValueError, KeyError, TypeError) as exc:
            raise FileArchiveError('BINDING_UNCONFIRMED') from exc
        # The employee confirmation is request-local. Never put employee
        # cookies on the long-lived service/workspace client.
        with httpx.Client(base_url=self.http.base_url, timeout=8, trust_env=False, follow_redirects=False,
                          cookies={k: request.cookies[k] for k in (SESSION_COOKIE, CSRF_COOKIE)}) as client:
            bound = client.put(
                'service-task-bindings/' + scope.pop('task_id'), json=scope,
                headers={'Origin': request.headers['origin'], CSRF_HEADER: request.headers[CSRF_HEADER]},
            )
        bound.raise_for_status()
        try:
            receipt = bound.json()
            if (bound.status_code != 200 or receipt['state'] != 'ACTIVE'
                    or receipt['binding_id'] != binding['binding_id']):
                raise ValueError
        except (ValueError, KeyError, TypeError) as exc:
            raise FileArchiveError('BINDING_UNCONFIRMED') from exc

    def _read_original(self, scope, operation_id, expected_size, expected_sha256):
        if type(expected_size) is not int or expected_size > AF_HCO_SOURCE_FILE_BYTES:
            raise FileArchiveError('FILE_SIZE_LIMIT')
        if expected_size <= original_file_limit(scope):
            return super()._read_original(scope, operation_id, expected_size, expected_sha256)
        if scope['brand_id'] not in BRAND_IDS.values() or scope['application_id'] != APPLICATION_ID:
            raise FileArchiveError('FILE_SIZE_LIMIT')
        path = self._operation_path(operation_id) + '/content'
        token = self._credential(scope)
        for attempt in range(2):
            with self.http.stream('GET', path, headers={'Authorization': f'Bearer {token}'}) as response:
                if response.status_code in (401, 410):
                    response.read()
                if attempt == 0 and response.status_code == 401 and self._error_code(response) == 'UNAUTHENTICATED':
                    token = self._credential(scope, rejected=token)
                    continue
                response.raise_for_status()
                if (response.status_code != 200 or response.headers.get('content-type') != 'application/octet-stream'
                        or response.headers.get('content-length') != str(expected_size)
                        or response.headers.get('x-file-sha256') != expected_sha256):
                    raise FileArchiveError('FILE_DOWNLOAD_INTEGRITY_MISMATCH')
                data = read_bytes(response, expected_size)
                if len(data) != expected_size or sha256(data).hexdigest() != expected_sha256:
                    raise FileArchiveError('FILE_DOWNLOAD_INTEGRITY_MISMATCH')
                return data


def create_sit_app(env: Mapping[str, str] | None = None) -> FastAPI:
    env = os.environ if env is None else env
    cfg = load_sit_config(env)
    pilots = cfg['review_pilots']
    trust = filter_af_hco_stop_proof_trust(env.get('OPS_P4_STOP_PROOF_TRUST_JSON', '[]'), pilots)
    names = (['OPS_BUSINESS_CORE_WORKLOAD_SECRET'] + [p['workspace_secret_env'] for p in pilots]
             + [row['secret_env'] for row in trust])
    daily = {(brand_id, DAILY_APPLICATION_ID): f'OPS_P1_{brand}_DAILY_WORKSPACE_SECRET'
             for brand, brand_id in BRAND_IDS.items() if f'OPS_P1_{brand}_DAILY_WORKSPACE_SECRET' in env}
    names.extend(daily.values())
    clearance = {(brand_id, CLEARANCE_APPLICATION_ID): f'OPS_P3_{brand}_CLEARANCE_WORKSPACE_SECRET'
                 for brand, brand_id in BRAND_IDS.items() if f'OPS_P3_{brand}_CLEARANCE_WORKSPACE_SECRET' in env}
    names.extend(clearance.values())
    sort = {(brand_id, SORT_APPLICATION_ID): f'OPS_P3_{brand}_SORT_WORKSPACE_SECRET'
            for brand, brand_id in BRAND_IDS.items() if f'OPS_P3_{brand}_SORT_WORKSPACE_SECRET' in env}
    names.extend(sort.values())
    values = [env.get(name, '') for name in names]
    if len(set(values)) != len(names) or any(not re.fullmatch(r'[A-Za-z0-9_-]{43,128}', s) for s in values):
        raise ValueError('INVALID_OR_REUSED_REVIEW_CREDENTIAL')
    config = ReviewServiceConfig(public_origin=cfg['public_origin'], core_origin=cfg['core_origin'],
                                 allowed_scopes=frozenset((p['brand_id'], APPLICATION_ID) for p in pilots)
                                 .union(daily, clearance, sort))
    transport = ReviewTransport(config.core_origin, lambda bearer=values[0]: bearer)
    try:
        clients = {
            (p['brand_id'], APPLICATION_ID): ReviewWorkspaceClient(
                transport.http, 'P4', APPLICATION_ID, p['brand_id'],
                lambda bearer=env[p['workspace_secret_env']]: bearer,
            ) for p in pilots
        }
        labels = {p['shop_id']: p.get('label', p['shop_id']) for p in pilots}
        modules = [AfHcoReviewModule(labels, bind_original=transport.bind_original)]
        if daily:
            daily_clients = {
                scope: ReviewWorkspaceClient(transport.http, 'P1', DAILY_APPLICATION_ID, scope[0],
                                             lambda bearer=env[name]: bearer)
                for scope, name in daily.items()
            }
            clients.update(daily_clients)
            modules.append(AfHcoDailyModule(daily_clients))
        for scopes, module in ((clearance, AfHcoClearanceModule), (sort, AfHcoSortModule)):
            if scopes:
                scoped_clients = {
                    scope: P3WorkspaceClient(transport.http, *scope, lambda bearer=env[name]: bearer)
                    for scope, name in scopes.items()
                }
                clients.update(scoped_clients)
                modules.append(module(scoped_clients))
        return create_review_service_app(
            config, modules=modules,
            store=CoreWorkspaceStore(clients),
            files=ReviewFileGateway(transport), closers=(transport.close,),
        )
    except Exception:
        transport.close()
        raise


if __name__ == '__main__':
    import uvicorn

    uvicorn.run(create_sit_app(), host='0.0.0.0', port=8080, workers=1, proxy_headers=False)
