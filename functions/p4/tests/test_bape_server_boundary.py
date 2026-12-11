"""Old employee-computed business results must not bypass server calculation."""
from fastapi.testclient import TestClient
from p4.pilot import create_pilot_app
import pytest


@pytest.mark.parametrize('tool', ['bape', 'rapido', 'columbia'])
def test_bape_client_results_and_outputs_are_rejected(tmp_path, tool):
    app = create_pilot_app(tmp_path, object(), [])
    app.state.pilot.leased = lambda request, tid: {'tool': tool}
    with TestClient(app) as client:
        result = client.post('/api/p4/v1/tasks/fixture/results', json={'result_id': 'fixture', 'details': {'outcome': 'PASS'}})
        assert result.status_code == 403
        assert result.json()['detail'] == tool.upper() + '_SERVER_COMPUTATION_REQUIRED'
        output = client.put('/api/p4/v1/tasks/fixture/archive/output', content=b'client result', headers={'X-P4-Filename': 'result.csv', 'X-P4-Sha256': 'a' * 64})
        assert output.status_code == 403
        assert output.json()['detail'] == tool.upper() + '_SERVER_COMPUTATION_REQUIRED'
