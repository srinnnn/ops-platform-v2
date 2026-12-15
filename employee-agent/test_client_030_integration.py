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
    def test_windows_root_slash_is_removed_before_all_review_launchers(self):
        from review_link import BRANDS, COLLECTOR_BRANDS
        scopes = [('p4-anf-hco-review', brand) for brand in BRANDS] + list(COLLECTOR_BRANDS.items())
        for application, brand in scopes:
            af = application == 'p4-anf-hco-review'
            for prefix in ['ops-p4-review://start'] + (['ops-anf-employee://review'] if af else []):
                task = 'a'*32 if application == 'rituals-price-audit' else 'synthetic%2Dtask'
                query = f'?brand_id={brand}&application_id={application}&task_id={task}'
                for path in ('', '/'):
                    value = prefix + path + query
                    for args in ([value], ['--review-url', value]):
                        with self.subTest(application=application, args=args), patch.object(sys,'argv',['agent.exe',*args]), \
                                patch.object(sys,'frozen',True,create=True), patch.dict(os.environ,OPS_REVIEW_SYNTHETIC_HEADLESS='0'), \
                                patch('review_window.run_review_window') as window, patch('review_adapter.reserve_dispatch'), \
                                patch('p4_components.start_review') as collector:
                            self.assertEqual(app.main(),0)
                            (window if af else collector).assert_called_once_with(prefix + query)
                            (collector if af else window).assert_not_called()

    def test_invalid_paths_and_scopes_never_reach_any_review_launcher(self):
        from review_link import BRANDS, COLLECTOR_BRANDS
        query = '?brand_id='+sorted(BRANDS)[0]+'&application_id=p4-anf-hco-review&task_id=synthetic'
        with patch('review_adapter.launch_review_link') as child, patch('review_window.run_review_window') as window, \
                patch('review_adapter.reserve_dispatch') as reserve, patch('p4_components.start_review') as collector:
            for prefix in ('ops-p4-review://start','ops-anf-employee://review'):
                invalid = [prefix + path + query for path in ('//','/.','/..','/other','/%2F','%2F','/\\','/\t',':80/','@foreign/')]
                invalid += [prefix + '/' + query + suffix for suffix in ('#x','&task_id=x','&code_verifier=x','&extra=1')]
                invalid.append(prefix + '/' + query.replace('p4-anf-hco-review','p4-rapido-review'))
                if prefix.startswith('ops-anf'):
                    invalid.extend(prefix+f'/?brand_id={brand}&application_id={app_id}&task_id=task'
                                   for app_id,brand in COLLECTOR_BRANDS.items())
                for value in invalid:
                    with self.subTest(value=value), self.assertRaises(ValueError):
                        app.start_requested_review(value)
            for entry in (child,window,reserve,collector):
                entry.assert_not_called()

    def test_original_af_sources_and_profile_boundary_remain_exact(self):
        root=Path(__file__).resolve().parent.parent
        provenance=json.loads((root/'employee-agent/p4-integration-provenance.json').read_text(encoding='utf-8'))
        self.assertEqual(provenance['client_baseline_commit'],'bc17e740ad16900f4fb2ab9d87d833ae1be43289')
        pins={row['path']:row['sha256'] for row in provenance['baseline_imports']}
        # 8e78e92 integrated the verified AF speed changes after the original import.
        # 7af0a33 updated the AF/HCO adapter and child for task credentials. The parent
        # dispatch guard handles six brands; the original child stays AF/HCO only.
        pins.update({
            'employee-agent/review_child.py':'fbf980a58f2be5fe7cec8b345d3f1bd0fbb452810d936ee029dde50e05923ddf',
            'employee-agent/review_adapter.py':'55ca140d7f050694c6e03ce2b1b86a206acbb3bcc4a1fd744d051b89738ee5b4',
            'employee-agent/review_link.py':'47a1d90213ba60830cd19040a2837aa6e77395d36b74e6cf3262df3cbb622f09',
            'employee-agent/review_payload.py':'3c856f50130af33431ceb5d18ef5d07d3d8548a992e09679a6a8871d5ea1fecb',
            'employee-agent/private_data.py':'ec680b83cb70b8b8cfd471409563ee5ff7af90ca7b0cf4e6802433a516e2cc33',
        })
        for name in ('review_adapter.py','review_child.py','review_link.py','review_payload.py','private_data.py'):
            self.assertEqual(sha256((root/'employee-agent'/name).read_bytes()).hexdigest(),pins['employee-agent/'+name],name)
        self.assertIn('review_profiles',inspect.signature(private_data.ensure_private_data_dir).parameters)
        self.assertEqual((VERSION,DELIVERY_MODE),('0.3.1','NATIVE_REVIEW_DUAL_RUNTIME_CANDIDATE'))

    def test_original_and_common_af_uris_still_call_only_original_isolated_adapter(self):
        for brand in ('e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'):
            for prefix in ('ops-p4-review://start?','ops-anf-employee://review?'):
                link=prefix+'brand_id='+brand+'&application_id=p4-anf-hco-review&task_id=synthetic'
                windows_link = link.replace('?', '/?', 1)
                for args in ([link],['--review-url',link],[windows_link],['--review-url',windows_link]):
                    with self.subTest(brand=brand,prefix=prefix,args=args),patch.object(sys,'argv',['agent.exe',*args]),\
                         patch('review_adapter.launch_review_link',return_value=0) as af,patch('p4_components.start_review') as collector:
                        self.assertEqual(app.main(),0);af.assert_called_once_with(link);collector.assert_not_called()

    def test_four_collector_scopes_never_enter_af_child(self):
        for brand,application in [('b3fcfcc319ba669fae2a92780cc62601','p4-bape-price-verification'),
            ('842552234f8c9496f6c55ba2359ae221','p4-rapido-review'),('44fb5b8cf9f4700a8ca57bd06605377e','p4-columbia-review'),
            ('6fda585d42e1e842fcdc26a34888c3be','rituals-price-audit')]:
            link='ops-p4-review://start?brand_id='+brand+'&application_id='+application+'&task_id='+'a'*32
            with self.subTest(application=application),patch.object(sys,'argv',['agent.exe','--review-url',link]),\
                 patch('review_adapter.launch_review_link') as af,patch('p4_components.start_review') as collector,\
                 patch('review_adapter.reserve_dispatch') as reserve:
                self.assertEqual(app.main(),0);collector.assert_called_once_with(link);af.assert_not_called()
                reserve.return_value.__enter__.assert_called_once()
                reserve.return_value.__exit__.assert_called_once()
            with self.assertRaises(ValueError):validate_native_review_link(link)

    def test_invalid_af_scope_is_rejected_by_original_guard_before_payload_or_collector(self):
        link='ops-p4-review://start?brand_id=wrong&application_id=p4-anf-hco-review&task_id=synthetic'
        with patch.object(sys,'argv',['agent.exe','--review-url',link]),patch('review_adapter.verify_payload') as payload,\
             patch('p4_components.start_review') as collector,redirect_stderr(StringIO()):
            self.assertEqual(app.main(),1);payload.assert_not_called();collector.assert_not_called()


if __name__=='__main__':unittest.main()
