from p4.web_workspace import review_timing


def test_delivery_requires_confirmed_archive_and_preserves_missing_or_reversed_times():
    row = {"state": "COMPLETED", "delivery_origin_at": "2030-01-01T10:00:00+08:00",
           "delivered_at": "2030-01-01T02:00:02.012Z"}
    unknown = {"executionMs": None, "deliveryMs": None}
    assert review_timing(row, True) == {"executionMs": None, "deliveryMs": 2012}
    assert review_timing(row, False) == unknown
    assert review_timing({}, True) == unknown
    assert review_timing(dict(row, delivered_at="2029-01-01T00:00:00Z"), True) == unknown
    assert review_timing(dict(row, state="UNKNOWN"), True) == unknown
