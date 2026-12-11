"""Keep original RAPIDO human issue acknowledgements beside immutable results."""
from fastapi import HTTPException, Request

from .platform import digest
from .pilot_state import stamp


def install_issue_handling(app, reviews):
    @app.post('/api/p4/v1/rapido/tasks/{tid}/issue-handling')
    def save(request: Request, tid: str, body: dict):
        task = reviews.owned(request, tid, 'rapido')
        result = task.get('result')
        if task['operation'] not in ('listing_before', 'listing_after') or not isinstance(result, dict):
            raise HTTPException(409, 'ISSUE_RESULT_REQUIRED')
        if (set(body) != {'standard_sha256', 'result_sha256', 'expected_revision', 'issue_id', 'handled'}
                or type(body['expected_revision']) is not int or body['expected_revision'] < 0
                or not isinstance(body['issue_id'], str) or type(body['handled']) is not bool):
            raise HTTPException(422, 'INVALID_ISSUE_HANDLING')
        if body['standard_sha256'] != task['standard_sha256'] or body['result_sha256'] != digest(result):
            raise HTTPException(409, 'ISSUE_RESULT_BINDING_MISMATCH')
        rows = [row for row in result.get('results', []) if str(row.get('id')) == body['issue_id']]
        if len(rows) != 1 or rows[0].get('status') == '一致':
            raise HTTPException(422, 'ISSUE_NOT_FOUND')
        row = rows[0]
        # Same source facts as original issueFingerprint; never change the conclusion.
        fingerprint = digest([row.get(key) for key in ('key', 'sku', 'kind', 'field', 'status',
                                                       'expected', 'actual', 'reason', 'source', 'target')])
        request_hash = digest(body)

        def record(current):
            if current.get('issue_handling_request') == request_hash:
                return
            if current.get('issue_handling_revision', 0) != body['expected_revision']:
                raise HTTPException(409, 'ISSUE_HANDLING_REVISION_CONFLICT')
            if digest(current.get('result')) != body['result_sha256']:
                raise HTTPException(409, 'ISSUE_RESULT_BINDING_MISMATCH')
            saved = dict(current.get('issue_handling', {}))
            saved[body['issue_id']] = {
                'id': body['issue_id'], 'handled': body['handled'], 'fingerprint': fingerprint,
                'time': stamp(), 'reason': '用户确认已解决或按特殊要求不再提醒',
                **{key: row.get(key) for key in ('key', 'sku', 'field')},
                'originalStatus': row['status'], 'result_sha256': body['result_sha256'],
            }
            current.update(issue_handling=saved, issue_handling_revision=body['expected_revision'] + 1,
                           issue_handling_request=request_hash)

        return reviews.response(reviews.ws.state.mutate(tid, record))
