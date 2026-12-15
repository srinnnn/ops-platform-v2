"""Same 0.3 client: preserve AF child guards and route only collector scopes to P4."""
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path
import inspect
import json
from hashlib import sha256
import os
import subprocess
import sys
import unittest
from unittest.mock import patch

import app
import private_data
from review_link import validate_native_review_link
from version import VERSION,DELIVERY_MODE


class Client030IntegrationTests(unittest.TestCase):
    def test_original_af_sources_and_profile_boundary_remain_exact(self):
        root=Path(__file__).resolve().parent.parent
        provenance=json.loads((root/'employee-agent/p4-integration-provenance.json').read_text(encoding='utf-8'))
        self.assertEqual(provenance['client_baseline_commit'],'bc17e740ad16900f4fb2ab9d87d833ae1be43289')
        pins={row['path']:row['sha256'] for row in provenance['baseline_imports']}
        # 8e78e92 integrated the verified AF speed changes after the original import.
        # Device-bound single-use approvals extend only the isolated pipe endpoints.
        pins.update({
            'employee-agent/review_child.py':'a6f3205ccdec01ef115f7781e35b065a745cf1bca6ff1f4cfa9541bd8518a1b5',
            'employee-agent/review_adapter.py':'14cc06986c52826123066be47b72f6f080775f73b31f39abdaf7b2069917a848',
            'employee-agent/review_payload.py':'3c856f50130af33431ceb5d18ef5d07d3d8548a992e09679a6a8871d5ea1fecb',
            'employee-agent/private_data.py':'ba0f3bc11d2c2871e13d1dcdf1d3ad27b473f07fe37d306157fcb28cc061e30b',
        })
        for name in ('review_adapter.py','review_child.py','review_link.py','review_payload.py','private_data.py'):
            self.assertEqual(sha256((root/'employee-agent'/name).read_bytes()).hexdigest(),pins['employee-agent/'+name],name)
        self.assertIn('review_profiles',inspect.signature(private_data.ensure_private_data_dir).parameters)
        self.assertEqual((VERSION,DELIVERY_MODE),('0.3.1','NATIVE_REVIEW_DUAL_RUNTIME_CANDIDATE'))

    def test_original_and_common_af_uris_still_call_only_original_isolated_adapter(self):
        for brand in ('e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'):
            for prefix in ('ops-p4-review://start?','ops-anf-employee://review?'):
                link=prefix+'brand_id='+brand+'&application_id=p4-anf-hco-review&task_id=synthetic'
                for args in ([link],['--review-url',link]):
                    with self.subTest(brand=brand,prefix=prefix,args=args),patch.object(sys,'argv',['agent.exe',*args]),\
                         patch('review_adapter.launch_review_link',return_value=0) as af,patch('p4_components.start_review') as collector:
                        self.assertEqual(app.main(),0);af.assert_called_once_with(link);collector.assert_not_called()

    def test_four_collector_scopes_never_enter_af_child(self):
        for brand,application in [('b3fcfcc319ba669fae2a92780cc62601','p4-bape-price-verification'),
            ('842552234f8c9496f6c55ba2359ae221','p4-rapido-review'),('44fb5b8cf9f4700a8ca57bd06605377e','p4-columbia-review'),
            ('6fda585d42e1e842fcdc26a34888c3be','rituals-price-audit')]:
            link='ops-p4-review://start?brand_id='+brand+'&application_id='+application+'&task_id='+'a'*32
            with self.subTest(application=application),patch.object(sys,'argv',['agent.exe','--review-url',link]),\
                 patch('review_adapter.launch_review_link') as af,patch('p4_components.start_review') as collector:
                self.assertEqual(app.main(),0);collector.assert_called_once_with(link);af.assert_not_called()
            with self.assertRaises(ValueError):validate_native_review_link(link)

    def test_invalid_af_scope_is_rejected_by_original_guard_before_payload_or_collector(self):
        link='ops-p4-review://start?brand_id=wrong&application_id=p4-anf-hco-review&task_id=synthetic'
        with patch.object(sys,'argv',['agent.exe','--review-url',link]),patch('review_adapter.verify_payload') as payload,\
             patch('p4_components.start_review') as collector,redirect_stderr(StringIO()):
            self.assertEqual(app.main(),1);payload.assert_not_called();collector.assert_not_called()


if __name__=='__main__':unittest.main()
