"""Lease-bound Rituals catalogue transport. Only Functions selects fields and evaluates prices."""
import math
import time
import re

import httpx

from .collector_stop_receipts import SCOPES
from .core_files import _id, _json, canonical, digest
from .web_device_worker import ExecutionReconciliationRequired, Worker, portable_stop_context

APPLICATION = 'rituals-price-audit'
BRAND, STORE, TOOL = SCOPES[APPLICATION]
EXTENSION_ID = 'ildgkmkodjdgdbpgnkhnkebmiofncgnm'
CHANNELS = {'mini_program', 'wechat_shop'}
HASH = re.compile('[a-f0-9]{64}')
# Never forward an extra response field, page URL, request header or browser profile.
SOURCE_KEYS = frozenset("""
    channel format requested_codes captured_at shop_before shop_after id name status
    before after page total pages rows code sku_ids queries item_id item_code sku_id
    sku_code sku_status store_sale_price quotes snapshot list_price details requested_id
    product_id detail_price
""".split())


class RitualsArchivePending(ExecutionReconciliationRequired):
    """The same lease may continue reading a submitted result after shutdown."""


def check_source_keys(value):
    if isinstance(value, dict):
        if not value.keys() <= SOURCE_KEYS:
            raise ValueError('RITUALS_UNEXPECTED_SOURCE_FIELD')
        for child in value.values():
            check_source_keys(child)
    elif isinstance(value, list):
        for child in value:
            check_source_keys(child)


def check_scope(value, assignment):
    expected = dict(task_id=assignment['task_id'], execution_id=assignment['execution_id'],
                    application_id=APPLICATION, brand_id=BRAND, shop_id=STORE, tool=TOOL, operation='price')
    if not isinstance(value, dict) or any(value.get(k) != v for k, v in expected.items()):
        raise ValueError('RITUALS_SCOPE_MISMATCH')


class LeasedCapture:
    """Single-upload transport shared by the two controlled collection channels."""
    def _upload(self, packet):
        self.capture_sha = digest(packet['captures'])
        self.verify_lease()
        try:
            receipt = _json(self.remote.post(self.path + '/device-captures', headers=self.headers, json=packet))
        except (httpx.HTTPError, ValueError) as error:
            if isinstance(error, httpx.HTTPStatusError) and error.response.status_code < 500:
                raise
            # Release the native channel before waiting for a delayed archive.
            # Only an authoritative negative receipt can allow a retry.
            self.stage = 'AWAIT_RECEIPT'
            return {'task_id': self.tid, 'pending': True}
        else:
            if (receipt.get('task_id') != self.tid or receipt.get('capture_sha256') != self.capture_sha
                    or receipt.get('standard_sha256') != self.input['standard_sha256']
                    or not HASH.fullmatch(receipt.get('result_sha256', '')) or type(receipt.get('complete')) is not bool):
                raise ExecutionReconciliationRequired('RITUALS_RECEIPT_MISMATCH')
            self.receipt = {k: receipt[k] for k in ('complete', 'result_sha256')}
        self.stage = 'RECEIVED'
        return {'task_id': self.tid, 'received': True}

    def snapshot(self):
        if self.stage not in ('RECEIVED', 'AWAIT_RECEIPT'):
            raise ExecutionReconciliationRequired('RITUALS_CAPTURE_NOT_SUBMITTED')
        return {'standard_sha256': self.input['standard_sha256'], 'capture_sha256': self.capture_sha,
                'receipt': self.receipt}

    def restore(self, snapshot):
        # Only a locally authenticated record of both RPC and browser shutdown
        # can enter this path. The merchant pages are never reopened here.
        self.input = {'standard_sha256': snapshot['standard_sha256']}
        self.capture_sha, self.receipt = snapshot['capture_sha256'], snapshot['receipt']
        self.stage = 'AWAIT_RECEIPT'

    def report(self, wait=None):
        wait = wait or time.sleep
        pending = False
        for attempt in range(5):
            if attempt:
                wait(3)
            self.verify_lease()
            try:
                task = self.result()
            except httpx.HTTPStatusError as error:
                if error.response.status_code != 503:
                    raise ExecutionReconciliationRequired('RITUALS_READBACK_REJECTED') from None
                pending = True
            except httpx.TransportError:
                continue
            else:
                if (task.get('file_archive', {}).get('state') != 'VERIFIED'
                        or task.get('state') not in ('COMPLETED', 'INCOMPLETE')):
                    raise ExecutionReconciliationRequired('RITUALS_ARCHIVE_UNCONFIRMED')
                return {'result_id': self.tid, 'result_sha256': digest(task['result'])}
        if pending:
            raise RitualsArchivePending('RITUALS_ARCHIVE_PENDING')
        raise ExecutionReconciliationRequired('RITUALS_READBACK_UNAVAILABLE')

    def result(self):
        task = _json(self.remote.get(self.path + '/collector-result', headers=self.headers, timeout=10))
        self.check_scope(task, self.assignment)
        if (task.get('standard_sha256') != self.input['standard_sha256']
                or task.get('capture_sha256') != self.capture_sha or not isinstance(task.get('result'), dict)
                or self.receipt and (self.receipt['result_sha256'] != digest(task['result'])
                                     or self.receipt['complete'] != task['result'].get('complete'))):
            raise ExecutionReconciliationRequired('RITUALS_RESULT_MISMATCH')
        return task


class RitualsDevice(LeasedCapture):
    check_scope = staticmethod(check_scope)
    tool = TOOL

    def __init__(self, remote, assignment, *, verify_lease):
        self.tid = _id(assignment['task_id'])
        self.eid = _id(assignment['execution_id'])
        if (not re.fullmatch('[a-f0-9]{32}', self.tid) or assignment.get('payload_ref') != self.tid
                or assignment.get('execution_target') != 'EMPLOYEE_AGENT'
                or assignment.get('shop_id', STORE) != STORE
                or (assignment.get('brand_id'), assignment.get('application_id')) != (BRAND, APPLICATION)):
            raise ValueError('RITUALS_ASSIGNMENT_MISMATCH')
        self.remote, self.verify_lease, self.assignment = remote, verify_lease, assignment
        self.path = '/api/p4/v1/rituals/tasks/' + self.tid
        self.headers = Worker.lease_headers(assignment)
        self.input = self.receipt = None
        self.stage = 'READY'

    def context(self):
        self.verify_lease()
        if self.input is None:
            task = _json(self.remote.get(self.path + '/input', headers=self.headers))
            check_scope(task, self.assignment)
            portable_stop_context(self.remote, self.assignment, task)
            codes, shops = task.get('codes'), task.get('channel_shops')
            if (not isinstance(codes, list) or not 1 <= len(codes) <= 1000
                    or any(not isinstance(c, str) or not re.fullmatch('[0-9]{6,12}', c) for c in codes)
                    or len(codes) != len(set(codes))
                    or not isinstance(shops, dict) or shops.keys() != CHANNELS
                    or not re.fullmatch('[0-9]{1,64}', shops['mini_program'])
                    or not re.fullmatch('wx[a-f0-9]{16}', shops['wechat_shop'])
                    or not all(HASH.fullmatch(task.get(k, '')) for k in ('standard_sha256', 'confirmation_sha256'))):
                raise ValueError('RITUALS_INPUT_MISMATCH')
            self.input = {k: task[k] for k in ('task_id', 'standard_sha256', 'codes', 'channel_shops')}
        return self.input

    def _validate(self, packet, *, index):
        task = self.context()
        keys = {'task_id', 'standard_sha256', 'captures'}
        if index:
            keys.add('format')
        if (not isinstance(packet, dict) or packet.keys() != keys
                or index and packet['format'] != 'rituals-source-index-v1'
                or packet['task_id'] != self.tid or packet['standard_sha256'] != task['standard_sha256']
                or not isinstance(packet['captures'], list) or len(packet['captures']) != 2
                or len(canonical(packet)) > 10 * 1024 * 1024):
            raise ValueError('RITUALS_CAPTURE_MISMATCH')
        check_source_keys(packet['captures'])
        times = {}
        for row in packet['captures']:
            channel = row.get('channel') if isinstance(row, dict) else None
            if (channel not in CHANNELS or channel in times or row.get('format') != 'catalogue-source-v1'
                    or row.get('requested_codes') != task['codes']
                    or type(row.get('captured_at')) not in (int, float) or not math.isfinite(row['captured_at'])):
                raise ValueError('RITUALS_CHANNEL_MISMATCH')
            times[channel] = row['captured_at']
            for name in ('shop_before', 'shop_after'):
                shop = row.get(name)
                if channel == 'wechat_shop':
                    shop = shop[0] if isinstance(shop, list) and len(shop) == 1 else None
                if not isinstance(shop, dict) or str(shop.get('id')) != task['channel_shops'][channel]:
                    raise ValueError('RITUALS_SHOP_MISMATCH')
        return times

    def plan(self, packet):
        if self.stage != 'READY':
            raise ValueError('RITUALS_PLAN_ALREADY_REQUESTED')
        self.stage = 'UNKNOWN'
        self.times = self._validate(packet, index=True)
        self.verify_lease()
        value = _json(self.remote.post(self.path + '/device-plan', headers=self.headers, json=packet))
        fields = value.get('fields')
        if (value.get('format') != 'rituals-source-fields-v1' or value.get('task_id') != self.tid
                or value.get('standard_sha256') != self.input['standard_sha256']
                or not isinstance(fields, dict) or fields.keys() != CHANNELS
                or any(fields[c].get('captured_at') != t for c, t in self.times.items())):
            raise ValueError('RITUALS_PLAN_MISMATCH')
        self.verify_lease()
        self.stage = 'PLANNED'
        return fields

    def capture(self, packet):
        if self.stage != 'PLANNED':
            raise ValueError('RITUALS_PLAN_REQUIRED')
        self.stage = 'UNKNOWN'
        if self._validate(packet, index=False) != self.times:
            raise ValueError('RITUALS_CAPTURE_MISMATCH')
        return self._upload(packet)
