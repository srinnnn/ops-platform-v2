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


@pytest.mark.parametrize('updates', [
    {'id': 'P'}, {'id': 'p2'}, {'id': 'P２'}, {'start': '2028-02-29T12:00:00'},
    {'start': '2028-02-29 12:00'}, {'start': '2027-02-29 12:00:00'},
    {'start': '2028-02-29 13:00:01'}, {'end': '2028-02-29 24:00:00'},
    {'end': '2028-02-29 13:00:00 +0800'}, {'all_products': 1}, {'sharable': 'false'},
    {'shareType': '  '}, {'kind': True}, {'label': None}, {'rule_status': 'OK'},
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
