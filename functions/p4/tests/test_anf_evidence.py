"""Synthetic checks for the AF/HCO promotion evidence contract."""
import json

from pydantic import BaseModel
import pytest

from p4.anf_evidence import ReviewEvidence, evaluate_evidence


class Capture(BaseModel, strict=True, extra='forbid'):
    evidence: ReviewEvidence


def promotion(activity='P1', **updates):
    row = dict(id=activity, start='2028-02-29 12:00:00', end='2028-02-29 13:00:00',
               label='示例', sharable=True, shareType='PRICE', kind=2, all_products=False)
    return {**row, **updates}


def data(*peers, **updates):
    return dict(target=promotion(), peers=list(peers), list_total=12, elapsed_ms=150) | updates


def test_nested_capture_and_inclusive_boundaries():
    raw = data(
        promotion('P2', start='2028-02-28 12:00:00', end='2028-02-29 11:59:59', all_products=True),
        promotion('P3', start='2028-02-28 12:00:00', end='2028-02-29 12:00:00', all_products=True),
        promotion('P4', start='2028-02-29 13:00:00', end='2028-03-01 00:00:00',
                  label='另一个活动', sharable=False, kind=3, codes=['B', 'C']),
        promotion('P5', start='2028-02-29 13:00:01', end='2028-03-01 00:00:00', codes=['A']),
        promotion('P6', start='2028-02-29 12:20:00', end='2028-02-29 12:20:00', codes=['C']),
    )
    capture = Capture.model_validate_json(json.dumps({'evidence': raw}))
    result = evaluate_evidence(capture.evidence, 'P1', ['A', 'B'])
    assert result['activity'] == raw['target']
    assert result['elapsed_ms'] == 150 and result['list_total'] == 12
    assert result['label_validity'] == 'UNCONFIRMED'
    assert [(row['id'], row['same_label'], row['shared_count']) for row in result['overlaps']] == [
        ('P3', True, 2), ('P4', False, 1), ('P6', True, 0)]
    for row in result['overlaps']:
        assert row['rule_status'] == 'REVIEW_REQUIRED'
        assert 'codes' not in row
    assert result['overlaps'][1]['kind'] == 3 and result['overlaps'][1]['sharable'] is False
    assert json.loads(json.dumps(result)) == result


@pytest.mark.parametrize('label', ['', '  '])
def test_blank_labels_do_not_match(label):
    raw = data(promotion('P2', label=label, all_products=True), target=promotion(label=label))
    result = evaluate_evidence(ReviewEvidence.model_validate(raw), 'P1', ['A'])
    assert result['overlaps'][0]['same_label'] is False


def test_no_peers_still_cannot_confirm_label_validity():
    evidence = ReviewEvidence.model_validate(data(list_total=1, elapsed_ms=0))
    result = evaluate_evidence(evidence, 'P1', ['A'])
    assert result['overlaps'] == [] and result['label_validity'] == 'UNCONFIRMED'
    assert 'duplicate_check' not in result


def scan_row(activity='P1', **updates):
    detail = promotion(activity)
    return dict(id=activity, start=detail['start'], end=detail['end'], shop='ANF0S01',
                sub_type='ITEM_ACTIVITY', kind=2, status=2, final_status=2) | updates


def scanned(rows, *peers, **updates):
    return data(*peers, scan=rows, list_total=len(rows)) | updates


def test_scheduled_target_and_peers_use_common_window_and_target_spu_order():
    start = '2028-02-29 12:35:00'
    future = '2028-03-01 00:00:00'
    before = '2028-02-28 00:00:00'
    boundary = '2028-02-29 12:00:00'
    rows = [scan_row('P2', start=start, end=future), scan_row(),
            scan_row('P3', start=before, end=boundary, final_status=6), scan_row('P4')]
    raw = scanned(
        rows,
        promotion('P2', start=start, end=future, label='另一档折扣', sharable=False, codes=['A', 'Z', 'X']),
        promotion('P3', start=before, end=boundary, all_products=True),
        promotion('P4', codes=['OTHER']),
    )
    result = evaluate_evidence(ReviewEvidence.model_validate(raw), 'P1', ['Z', 'C', 'A'])
    assert result['duplicate_check'] == {
        'pending_ids': [],
        'matches': [
            dict(id='P2', start=start, end=raw['target']['end'], codes=['Z', 'A']),
            dict(id='P3', start=boundary, end=boundary, codes=['Z', 'C', 'A']),
        ],
    }
    assert [(r['id'], r['shared_count']) for r in result['overlaps']] == [('P2', 2), ('P3', 3), ('P4', 0)]
    assert all(r['rule_status'] == 'REVIEW_REQUIRED' for r in result['overlaps'])
    assert result['label_validity'] == 'UNCONFIRMED'
    assert result['list_total'] == len(rows) and 'scan' not in result


def test_unknown_status_kind_or_scope_keeps_known_matches_and_lists_only_unresolved_rows():
    rows = [
        scan_row(final_status=6), scan_row('P2', status=99), scan_row('P3', final_status=99),
        scan_row('P4', kind=None), scan_row('P5'), scan_row('P6'), scan_row('P7'),
        scan_row('P8', status=4, kind=None), scan_row('P9', final_status=10),
        scan_row('P10', start='2028-02-29 13:00:01', end='2028-03-01 00:00:00'),
        scan_row('P11', start='2028-02-28 00:00:00', end='2028-02-29 11:59:59', kind=None),
        scan_row('P12', sub_type='CARRIAGE_ACTIVITY'), scan_row('P13', kind=6),
        scan_row('P14', sub_type='BINDING_ACTIVITY'), scan_row('P15', kind=1, status=99),
    ]
    raw = scanned(rows, promotion('P5'), promotion('P7', codes=['A']))
    result = evaluate_evidence(ReviewEvidence.model_validate(raw), 'P1', ['A'])
    assert result['duplicate_check'] == {
        'pending_ids': ['P2', 'P3', 'P4', 'P5', 'P6'],
        'matches': [dict(id='P7', start=rows[0]['start'], end=rows[0]['end'], codes=['A'])],
    }
    assert [r['id'] for r in result['overlaps']] == ['P7']


def test_explicit_null_status_preserves_matches_and_known_exclusions():
    rows = [
        scan_row(), scan_row('P2'), scan_row('P3', status=None), scan_row('P4', final_status=None),
        scan_row('P5', status=None, final_status=None, kind=None),
        scan_row('P6', status=4, final_status=None), scan_row('P7', status=None, final_status=10),
        scan_row('P8', status=None, kind=6), scan_row('P9', final_status=None, kind=3),
        scan_row('P10', final_status=None, start='2028-02-29 13:00:01', end='2028-02-29 14:00:00'),
    ]
    raw = scanned(rows, promotion('P2', codes=['A']))
    evidence = ReviewEvidence.model_validate_json(json.dumps(raw))
    result = evaluate_evidence(evidence, 'P1', ['A'])
    assert result['duplicate_check'] == {
        'pending_ids': ['P3', 'P4', 'P5'],
        'matches': [dict(id='P2', start=rows[0]['start'], end=rows[0]['end'], codes=['A'])],
    }
    assert [r['id'] for r in result['overlaps']] == ['P2']


def test_complete_scan_without_shared_products_has_no_unresolved_rows_or_matches():
    raw = scanned([scan_row(), scan_row('P2')], promotion('P2', codes=['OTHER']))
    result = evaluate_evidence(ReviewEvidence.model_validate(raw), 'P1', ['A'])
    assert result['duplicate_check'] == {'pending_ids': [], 'matches': []}
    assert result['overlaps'][0]['shared_count'] == 0


def test_full_intersection_is_not_truncated_or_sorted_by_peer_codes():
    codes = [f'SYNTHETIC{i}' for i in range(8137)]
    raw = scanned([scan_row(), scan_row('P2')], promotion('P2', codes=codes[::-1]))
    result = evaluate_evidence(ReviewEvidence.model_validate(raw), 'P1', codes)
    assert result['overlaps'][0]['shared_count'] == len(codes)
    assert result['duplicate_check']['matches'][0]['codes'] == codes


@pytest.mark.parametrize('updates', [
    dict(scan=None), dict(scan=[]), dict(list_total=3), dict(scan=[scan_row(), scan_row()]),
    dict(scan=[scan_row('P2'), scan_row('P3')]), dict(scan=[scan_row(), scan_row('P2', shop='HCO0S01')]),
    dict(duplicate_check={'pending_ids': [], 'matches': []}), dict(matches=[]), dict(pending_ids=[]),
])
def test_scan_must_be_complete_unique_single_shop_and_free_of_client_conclusions(updates):
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(scanned([scan_row(), scan_row('P2')], **updates))


@pytest.mark.parametrize('field', scan_row().keys())
def test_scan_fields_required_even_if_null_allowed(field):
    row = scan_row('P2')
    row.pop(field)
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(scanned([scan_row(), row]))


@pytest.mark.parametrize('updates', [
    dict(id='P１２'), dict(shop='OTHER'), dict(sub_type='OTHER'), dict(status=True), dict(final_status='6'),
    dict(kind=True), dict(kind='2'), dict(start='2027-02-29 12:00:00'), dict(end='2028-02-29 14:00:00 +0800'),
    dict(start='2028-02-29 13:00:01'), dict(eligible=True), dict(kind=-1),
])
def test_reject_malformed_scan_even_for_excluded_row(updates):
    row = scan_row('P2', status=4) | updates
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(scanned([scan_row(), row]))


@pytest.mark.parametrize('updates', [
    dict(status=4), dict(final_status=10), dict(status=7), dict(final_status=3), dict(kind=None),
    dict(kind=1), dict(start='2028-02-29 11:00:00'), dict(end='2028-02-29 12:59:59'),
    dict(sub_type='CARRIAGE_ACTIVITY'), dict(status=None), dict(final_status=None),
])
def test_reject_unknown_ineligible_or_mismatched_target_and_supplied_peers(updates):
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(scanned([scan_row(**updates)]))
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(scanned([scan_row(), scan_row('P2', **updates)], promotion('P2', codes=['A'])))


def test_reject_shipping_target_and_unrelated_or_inconsistent_peer_details():
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(scanned([scan_row(kind=6)], target=promotion(kind=6)))
    peer = promotion('P2', codes=['A'])
    after = dict(start='2028-02-29 13:00:01', end='2028-03-01 00:00:00')
    for row, detail in [
        (scan_row('P3'), peer), (scan_row('P2'), peer | dict(kind=3)),
        (scan_row('P2', kind=1), peer | dict(kind=1)), (scan_row('P2', sub_type='BINDING_ACTIVITY'), peer),
        (scan_row('P2', kind=6), peer | dict(kind=6)), (scan_row('P2', **after), peer | after),
    ]:
        with pytest.raises(ValueError):
            ReviewEvidence.model_validate(scanned([scan_row(), row], detail))


@pytest.mark.parametrize('updates', [
    {'id': 'P'}, {'id': 'p2'}, {'id': 'P２'}, {'start': '2028-02-29T12:00:00'},
    {'start': '2028-02-29 12:00'}, {'start': '2027-02-29 12:00:00'},
    {'start': '2028-02-29 13:00:01'}, {'end': '2028-02-29 24:00:00'},
    {'end': '2028-02-29 13:00:00 +0800'}, {'all_products': 1}, {'sharable': 'false'},
    {'shareType': '  '}, {'kind': True}, {'kind': -1}, {'label': None}, {'rule_status': 'OK'},
    {'codes': ['A']}, {'codes': None}
])
def test_bad_target_fails_closed(updates):
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(data(target=promotion(**updates)))


@pytest.mark.parametrize('updates', [
    {'list_total': 0}, {'list_total': True}, {'list_total': '3'}, {'elapsed_ms': -1},
    {'elapsed_ms': 1.5}, {'elapsed_ms': '0'}, {'label_validity': 'OK'}
])
def test_bad_summary_fails_closed(updates):
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(data(**updates))


@pytest.mark.parametrize('peer', [
    promotion('P1', codes=['A']), promotion('P2'), promotion('P2', codes=[]),
    promotion('P2', all_products=True, codes=['A']), promotion('P2', all_products=True, codes=None),
    promotion('P2', codes=['A', 'A']), promotion('P2', codes=['A', '#error']),
    promotion('P2', codes=['A', 1]), promotion('P2', codes=['A', 'A B']),
    promotion('P2', codes=['A'], shared_count=99),
])
def test_reject_invalid_or_duplicate_peer(peer):
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(data(peer))


def test_reject_duplicate_peers_and_impossible_list_count():
    p2 = promotion('P2', all_products=True)
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(data(p2, p2))
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(data(p2, list_total=1))


@pytest.mark.parametrize('activity_id,codes', [
    ('P2', ['A']), ('P1', []), ('P1', ['A', 'A']), ('P1', ['#NA']), ('P1', [123]),
    ('P1', ['A B']), ('P1', ['A' * 129]),
])
def test_primary_capture_must_match(activity_id, codes):
    with pytest.raises(ValueError):
        evaluate_evidence(ReviewEvidence.model_validate(data()), activity_id, codes)
