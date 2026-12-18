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
    assert 'item_activity' not in result and 'checked_at' not in result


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


CHECKED_AT = '2028-02-29 12:30:00'


@pytest.mark.parametrize('shop', ['ANF0S01', 'HCO0S01'])
@pytest.mark.parametrize('target_kind,peer_kind', [(0, 2), (2, 0), (0, 0), (2, 2), (3, 3), (0, 3), (2, 3)])
def test_new_scan_recomputes_cross_kind_and_original_matches_in_each_shop(shop, target_kind, peer_kind):
    offers = {0: '满 600 元减 120 元', 2: '满 2 件打 7.5 折'}
    target = promotion(kind=target_kind)
    peer = promotion('P2', kind=peer_kind, label='另一项优惠', sharable=False, start=target['end'],
                     end='2028-03-01 23:59:59')
    if target_kind in offers:
        target['offer'] = offers[target_kind]
    if peer_kind in offers:
        peer['offer'] = offers[peer_kind]
    rows = [scan_row('P2', shop=shop, kind=peer_kind, start=peer['start'], end=peer['end']),
            scan_row(shop=shop, kind=target_kind, final_status=6)]
    raw = scanned(rows, peer | dict(codes=['A', 'Z', 'OTHER']), target=target, checked_at=CHECKED_AT)
    evidence = ReviewEvidence.model_validate_json(json.dumps(raw))
    result = evaluate_evidence(evidence, 'P1', ['Z', 'B', 'A'])
    assert result['checked_at'] == CHECKED_AT
    assert result['item_activity'] is True
    assert result['activity'] == target | dict(phase='生效中', sub_type='ITEM_ACTIVITY')
    assert result['overlaps'] == [peer | dict(phase='待生效', sub_type='ITEM_ACTIVITY', shared_count=2, same_label=False,
                                              rule_status='REVIEW_REQUIRED')]
    assert result['duplicate_check'] == {
        'pending_ids': [],
        'matches': [dict(id='P2', start=target['end'], end=target['end'], codes=['Z', 'A'])],
    }
    assert 'scan' not in result and result['label_validity'] == 'UNCONFIRMED'


def test_gift_target_keeps_each_shared_product_window_across_promotions_and_phases():
    gift_end = '2028-02-29 12:40:00'
    reduction_start = '2028-02-29 12:40:01'
    discount_start = '2028-02-29 12:35:00'
    target = promotion(kind=3)
    rows = [
        scan_row(kind=3, final_status=6),
        scan_row('P2', kind=3, final_status=6, end=gift_end),
        scan_row('P3', kind=0, start=reduction_start),
        scan_row('P4', kind=2, status=1, final_status=20, start=discount_start),
        scan_row('P5', kind=3, final_status=6),
        scan_row('P6', kind=3, start='2028-02-29 13:00:01', end='2028-02-29 14:00:00'),
    ]
    raw = scanned(
        rows, promotion('P2', kind=3, end=gift_end, codes=['A']),
        promotion('P3', kind=0, start=reduction_start, codes=['A'], sharable=False),
        promotion('P4', kind=2, start=discount_start, codes=['A']),
        promotion('P5', kind=3, codes=['OTHER']), target=target, checked_at=CHECKED_AT,
    )
    result = evaluate_evidence(ReviewEvidence.model_validate(raw), 'P1', ['A'])
    assert result['duplicate_check'] == {
        'pending_ids': [],
        'matches': [
            dict(id='P2', start=target['start'], end=gift_end, codes=['A']),
            dict(id='P3', start=reduction_start, end=target['end'], codes=['A']),
            dict(id='P4', start=discount_start, end=target['end'], codes=['A']),
        ],
    }
    assert [(r['id'], r['phase'], r['shared_count']) for r in result['overlaps']] == [
        ('P2', '生效中', 1), ('P3', '待生效', 1), ('P4', '审核中', 1), ('P5', '生效中', 0)]
    assert all(r['rule_status'] == 'REVIEW_REQUIRED' for r in result['overlaps'])


def test_new_scan_preserves_unknown_cross_kind_rows_and_excludes_only_known_non_candidates():
    past = '2028-02-29 12:29:59'
    rows = [
        scan_row(final_status=6), scan_row('P2', kind=0, final_status=6, end=CHECKED_AT),
        scan_row('P3', kind=0, status=None), scan_row('P4', kind=0, final_status=99),
        scan_row('P5', kind=None), scan_row('P6', kind=0, final_status=6), scan_row('P7', kind=0, final_status=6),
        scan_row('P8', kind=0, status=4), scan_row('P9', kind=0, final_status=10),
        scan_row('P10', kind=0, end=past, final_status=6), scan_row('P11', kind=None, end=past),
        scan_row('P12', kind=0, sub_type='BINDING_ACTIVITY'), scan_row('P13', kind=6),
        scan_row('P14', kind=0, start='2028-02-29 13:00:01', end='2028-03-01 00:00:00'),
        scan_row('P15', kind=0, final_status=6), scan_row('P16', kind=3), scan_row('P17', sub_type='CARRIAGE_ACTIVITY'),
        scan_row('P18', kind=7, final_status=6),
    ]
    raw = scanned(rows, promotion('P2', kind=0, end=CHECKED_AT, all_products=True),
                  promotion('P7', kind=0), promotion('P15', kind=0, codes=['OTHER']), checked_at=CHECKED_AT)
    result = evaluate_evidence(ReviewEvidence.model_validate(raw), 'P1', ['Z', 'A'])
    assert result['duplicate_check'] == {
        'pending_ids': ['P3', 'P4', 'P5', 'P6', 'P7', 'P12', 'P16'],
        'matches': [dict(id='P2', start=rows[0]['start'], end=CHECKED_AT, codes=['Z', 'A'])],
    }
    assert [(row['id'], row['shared_count']) for row in result['overlaps']] == [('P2', 2), ('P15', 0)]


@pytest.mark.parametrize('target_status,peer_status', [(1, 20), (20, 1)])
def test_under_review_activities_can_be_target_and_peer_even_before_their_start(target_status, peer_status):
    rows = [scan_row(status=target_status, final_status=20),
            scan_row('P2', kind=0, status=peer_status, final_status=20)]
    raw = scanned(rows, promotion('P2', kind=0, codes=['A'], offer='满' * 160),
                  checked_at='2028-02-29 11:59:59')
    result = evaluate_evidence(ReviewEvidence.model_validate(raw), 'P1', ['A'])
    assert result['activity']['phase'] == result['overlaps'][0]['phase'] == '审核中'
    assert result['overlaps'][0]['offer'] == '满' * 160
    assert 'offer' not in result['activity']
    assert result['duplicate_check'] == {
        'pending_ids': [],
        'matches': [dict(id='P2', start=rows[0]['start'], end=rows[0]['end'], codes=['A'])],
    }


def test_new_scan_separates_exclusions_from_unknown_or_inconsistent_status():
    rows = [
        scan_row(final_status=6), scan_row('P2', status=1, final_status=1),
        scan_row('P3', status=3, final_status=3), scan_row('P4', status=4, final_status=20),
        scan_row('P5', status=None, final_status=0), scan_row('P6', status=None, final_status=4),
        scan_row('P7', status=None, final_status=20), scan_row('P8', status=99, final_status=20),
        scan_row('P9', status=2, final_status=20), scan_row('P10', status=20, final_status=None),
        scan_row('P11', final_status=2), scan_row('P12', start='2028-02-29 12:30:01', final_status=6),
        scan_row('P13', final_status=6, start=CHECKED_AT),
        scan_row('P14', status=None, final_status=9), scan_row('P15', final_status=21),
        scan_row('P16', status=0, final_status=20), scan_row('P17', status=3, final_status=6),
    ]
    raw = scanned(rows, promotion('P13', start=CHECKED_AT, codes=['A']), checked_at=CHECKED_AT)
    result = evaluate_evidence(ReviewEvidence.model_validate(raw), 'P1', ['A'])
    assert result['duplicate_check'] == {
        'pending_ids': ['P7', 'P8', 'P9', 'P10', 'P11', 'P12', 'P16', 'P17'],
        'matches': [dict(id='P13', start=CHECKED_AT, end=rows[0]['end'], codes=['A'])],
    }
    assert result['overlaps'][0]['phase'] == '生效中'


@pytest.mark.parametrize('status,final_status,when', [
    (1, 1, CHECKED_AT), (None, 20, CHECKED_AT), (2, 20, CHECKED_AT),
    (2, 2, '2028-02-29 12:00:00'), (2, 6, '2028-02-29 11:59:59'),
    (20, 20, '2028-02-29 13:00:01'), (2, 10, CHECKED_AT), (2, 9, CHECKED_AT), (2, 21, CHECKED_AT),
])
def test_new_scan_rejects_unconfirmed_or_excluded_target(status, final_status, when):
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(scanned([scan_row(status=status, final_status=final_status)], checked_at=when))


def test_new_scan_includes_cross_product_promotions_without_reinterpreting_old_scans():
    peer = promotion('P2', kind=0, codes=['A'])
    rows = [scan_row(), scan_row('P2', kind=0)]
    old = evaluate_evidence(ReviewEvidence.model_validate(scanned(rows)), 'P1', ['A'])
    assert old['duplicate_check'] == dict(pending_ids=[], matches=[])
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(scanned(rows, peer))
    rows = [scan_row(sub_type='BINDING_ACTIVITY', final_status=6),
            scan_row('P2', kind=0, final_status=6), scan_row('P3', kind=3, final_status=6)]
    gift = promotion('P3', kind=3, codes=['A'])
    raw = scanned(rows, peer, gift, checked_at=CHECKED_AT)
    result = evaluate_evidence(ReviewEvidence.model_validate(raw), 'P1', ['A'])
    assert result['activity']['sub_type'] == 'BINDING_ACTIVITY'
    assert [p['id'] for p in result['duplicate_check']['matches']] == ['P2','P3']


@pytest.mark.parametrize('kind', [0, 2])
def test_item_activity_flag_uses_target_subtype_not_kind_or_first_scan_row(kind):
    rows = [scan_row('P3', kind=kind, final_status=6),
            scan_row(kind=kind, sub_type='BINDING_ACTIVITY', final_status=6),
            scan_row('P2', kind=kind, sub_type='BINDING_ACTIVITY', final_status=6)]
    raw = scanned(rows, promotion('P2', kind=kind, codes=['A']), target=promotion(kind=kind),
                  checked_at=CHECKED_AT)
    result = evaluate_evidence(ReviewEvidence.model_validate(raw), 'P1', ['A'])
    assert result['item_activity'] is False
    assert [row['id'] for row in result['duplicate_check']['matches']] == ['P2']


def test_legacy_scan_preserves_report_and_upload_shape():
    rows = [scan_row(), scan_row('P2')]
    raw = scanned(rows, promotion('P2', all_products=True))
    evidence = ReviewEvidence.model_validate(raw)
    assert evidence.model_dump(exclude_none=True) == raw
    result = evaluate_evidence(evidence, 'P1', ['A'])
    assert 'checked_at' not in result and 'item_activity' not in result
    assert result['activity'] == raw['target']
    assert result['overlaps'] == [raw['peers'][0] | dict(shared_count=1, same_label=True,
                                                         rule_status='REVIEW_REQUIRED')]
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(scanned(rows, target=promotion(offer='满 2 件打 7.5 折')))
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(scanned(rows, promotion('P2', offer='满 2 件打 7.5 折')))


@pytest.mark.parametrize('when', [None, 1, '2027-02-29 12:00:00', '2028-02-29T12:00:00',
                                  '2028-02-29 12:00:00 +0800', '2028-02-29 13:00:01'])
def test_new_scan_rejects_invalid_checked_at_or_expired_target(when):
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(scanned([scan_row(final_status=6)], checked_at=when))


@pytest.mark.parametrize('offer', [None, '', '　 ', True, '满\n减', '折扣\u007f', '\u0085折扣', '折' * 161])
def test_new_scan_rejects_invalid_offer_on_target_or_peer(offer):
    rows = [scan_row(final_status=6), scan_row('P2', final_status=6)]
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(scanned(rows, checked_at=CHECKED_AT, target=promotion(offer=offer)))
    with pytest.raises(ValueError):
        ReviewEvidence.model_validate(scanned(rows, promotion('P2', offer=offer), checked_at=CHECKED_AT))


def test_new_scan_rejects_incomplete_inconsistent_or_client_decided_evidence():
    rows = [scan_row(final_status=6), scan_row('P2', kind=0, final_status=6)]
    expired = '2028-02-29 12:29:59'
    for raw in [
        data(), scanned(rows, list_total=3), scanned([rows[0], rows[0]]),
        scanned([rows[0], rows[1] | dict(shop='HCO0S01')]),
        scanned(rows, promotion('P2', kind=2, codes=['A'])),
        scanned(rows, promotion('P2', kind=0, phase='审核中')),
        scanned(rows, target=promotion(phase='生效中')),
        scanned(rows, item_activity=False),
        scanned(rows, duplicate_check=dict(pending_ids=[], matches=[])),
        scanned([rows[0], rows[1] | dict(status=None)], promotion('P2', kind=0, codes=['A'])),
        scanned([rows[0], rows[1] | dict(end=expired)], promotion('P2', kind=0, end=expired, codes=['A'])),
    ]:
        with pytest.raises(ValueError):
            ReviewEvidence.model_validate(raw | dict(checked_at=CHECKED_AT))
