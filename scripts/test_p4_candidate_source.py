from copy import deepcopy
import hashlib
import json
from pathlib import Path
import tempfile
import stat
import unittest
from unittest.mock import patch
import sys
sys.path.insert(0,str(Path(__file__).parent))
import check_delivery_source as checker


class CandidateSourceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.record=checker.candidate_record('HEAD')
        cls.source=checker.tree(cls.record['source_commit'])
        cls.trees={name:value['source_tree_id'] for name,value in cls.record['components'].items()}

    def validate(self,record=None,current=None,release=False):
        return checker.validate_candidate(record or self.record,current or self.source,self.source,
            self.record['source_tree_id'],self.trees,release=release)

    def built_record(self):
        record=deepcopy(self.record);record['release_state']='BUILT'
        for number,(name,component) in enumerate(record['components'].items(),1):
            component.update(target_base_sha='1'*40,delivery_sha=str(number+1)*40,target_tree_id='a'*40,
                preservation_receipt_sha256='b'*64,image_digest_ref='registry.invalid/'+name+'@sha256:'+'c'*64)
            component['BEE']={'state':'SUCCESS','source':component['delivery_sha'],'number':number,'id':number,
                              'receipt_sha256':'d'*64,'receipt_path':'governance/evidence/'+name+'-build.json'}
        for item in record['file_mapping']:
            item['company_mode']=item['mode'];item['company_git_object_id']=item['git_object_id']
        return record

    def test_fixed_three_component_source_only_is_a_candidate(self):
        self.assertEqual(self.validate(),len(self.record['file_mapping']))
        self.assertEqual(set(self.record['components']),{'core','portal','functions'})
        self.assertTrue(all(v['BEE']['state']=='PENDING' and v['image_digest_ref'] is None
                            for v in self.record['components'].values()))

    def test_uncommitted_placeholder_is_not_verified(self):
        record=deepcopy(self.record);record['status']='PENDING_SOURCE'
        with self.assertRaisesRegex(ValueError,'PENDING_SOURCE'):self.validate(record)
        with patch.object(checker,'validate_foundation_history',return_value=772),patch.object(
                checker.subprocess,'check_output',return_value=' M functions/p4/brand_review.py\n'):
            with self.assertRaisesRegex(ValueError,'uncommitted'):checker.candidate_main(prepare=True)

    def test_each_component_drift_and_missing_mapping_is_rejected(self):
        for name in self.trees:
            item=next(v for v in self.record['file_mapping'] if v['component']==name)
            current={**self.source,item['path']:('100644','0'*40)}
            with self.subTest(name=name),self.assertRaisesRegex(ValueError,'source changed'):
                self.validate(current=current)
            record=deepcopy(self.record);record['file_mapping']=[v for v in record['file_mapping'] if v['path']!=item['path']]
            with self.assertRaisesRegex(ValueError,'cover every'):self.validate(record)
        current={**self.source,'functions/p4/new_unmapped.py':('100644','0'*40)}
        with self.assertRaisesRegex(ValueError,'source changed'):self.validate(current=current)

    def test_tree_mode_duplicate_and_target_mismatches_are_rejected(self):
        for mutate in (lambda r:r.update(source_tree_id='0'*40),
                       lambda r:r['components']['functions'].update(source_tree_id='0'*40),
                       lambda r:r['components']['portal'].update(target_branch='main'),
                       lambda r:r['file_mapping'][0].update(mode='100755' if r['file_mapping'][0]['mode']=='100644' else '100644'),
                       lambda r:r['file_mapping'].append(deepcopy(r['file_mapping'][0]))):
            record=deepcopy(self.record);mutate(record)
            with self.assertRaises(ValueError):self.validate(record)

    def test_pending_or_fabricated_builds_cannot_certify_release(self):
        with self.assertRaisesRegex(ValueError,'RELEASE_PENDING'):self.validate(release=True)
        with self.assertRaisesRegex(ValueError,'cannot claim'):self.validate(self.built_record())
        with self.assertRaisesRegex(ValueError,'RELEASE_PENDING'):self.validate(self.built_record(),release=True)
        with patch.object(checker,'validate_foundation_history',return_value=772):
            with self.assertRaisesRegex(ValueError,'RELEASE_PENDING'):checker.candidate_main(release=True)

    def test_prepare_only_replaces_its_own_manifest(self):
        with tempfile.TemporaryDirectory() as temp:
            output=Path(temp).resolve()/'candidate.json';output.write_text('{"kind":"important-document"}')
            with patch.object(checker,'CANDIDATE_PATH',output),patch.object(checker,'validate_foundation_history',return_value=772),patch.object(
                checker.subprocess,'check_output',return_value=''),patch.object(checker,'candidate_record',return_value=self.record):
                with self.assertRaisesRegex(ValueError,'unrelated'):checker.candidate_main(prepare=True)
            self.assertEqual(json.loads(output.read_text()),{'kind':'important-document'})

    def test_fixed_historical_foundation_is_still_checked(self):
        self.assertEqual(checker.validate_foundation_history(),772)

    def test_non_delivery_still_cannot_omit_or_change_any_fixed_source(self):
        record = deepcopy(self.record)
        item = record['file_mapping'][0]
        item.update(company_path=None, company_mode=None, company_git_object_id=None,
                    base_mode=None, base_git_object_id=None, role='source_only',
                    source_only_kind='local_validation', reason='Synthetic reviewed exclusion')
        current = {**self.source, item['path']:('100644','e'*40)}
        with self.assertRaisesRegex(ValueError, 'source changed'):self.validate(record, current)
        item['git_object_id'] = 'e'*40
        with self.assertRaisesRegex(ValueError, 'cover every'):self.validate(record)
        record['file_mapping'].remove(item)
        with self.assertRaisesRegex(ValueError, 'cover every'):self.validate(record)



class CompanyGitObjectTests(unittest.TestCase):
    def setUp(self):
        import subprocess
        self.temp=tempfile.TemporaryDirectory();self.root=Path(self.temp.name).resolve()
        self.repos={};self.record={'source_commit':'a'*40,'release_state':'BUILT','components':{},'file_mapping':[]}
        self.original={}
        for index,(name,(prefix,repository,branch)) in enumerate(checker.COMPONENT_TARGETS.items(),1):
            repo=self.root/name
            subprocess.run(['git','init','--bare',str(repo)],capture_output=True,check=True)
            self.repos[name]=repo
            canonical=self.blob(repo,b'canonical code')
            retained=self.blob(repo,b'synthetic company configuration')
            base_tree=self.mktree(repo,{'company-only.cfg':retained})
            base=self.commit(repo,base_tree)
            target_tree=self.mktree(repo,{'app.py':canonical,'company-only.cfg':retained})
            delivery=self.commit(repo,target_tree,base)
            self.original[name]=(base,delivery,target_tree,canonical,retained)
            self.record['components'][name]={'source_prefix':prefix,'source_tree_id':'b'*40,'target_repository':repository,
                'target_branch':branch,'target_base_sha':base,'delivery_sha':delivery,'target_tree_id':target_tree,
                'controlled_delivery_adaptations':[],
                'preserved_company_files':[{'path':'company-only.cfg','mode':'100644','git_object_id':retained}],
                'image_digest_ref':'registry.invalid/'+name+'@sha256:'+'c'*64,
                'BEE':{'state':'SUCCESS','source':delivery,'number':index,'id':index}}
            self.record['file_mapping'].append({'component':name,'component_path':'app.py','path':prefix+'/app.py',
                'mode':'100644','git_object_id':canonical,'company_mode':'100644','company_git_object_id':canonical})

    def tearDown(self):self.temp.cleanup()

    def command(self,repo,args,data=None):
        import subprocess
        return subprocess.check_output(['git','--no-replace-objects','-C',str(repo),*args],input=data,stderr=subprocess.PIPE).decode().strip()

    def blob(self,repo,data):return self.command(repo,['hash-object','-w','--stdin'],data)

    def mktree(self,repo,files):
        payload=''.join('100644 blob '+oid+'\t'+name+'\n' for name,oid in sorted(files.items())).encode()
        return self.command(repo,['mktree'],payload)

    def commit(self,repo,tree,parent=None):
        body='tree '+tree+'\n'+('parent '+parent+'\n' if parent else '')
        body+='author Synthetic <synthetic@localhost> 1 +0000\ncommitter Synthetic <synthetic@localhost> 1 +0000\n\nsynthetic fixture\n'
        return self.command(repo,['hash-object','-t','commit','-w','--stdin'],body.encode())

    def deliver(self,files):
        name='core';base,_,_,_,_=self.original[name]
        target=self.mktree(self.repos[name],files);delivery=self.commit(self.repos[name],target,base)
        self.record['components'][name].update(delivery_sha=delivery,target_tree_id=target)
        return delivery

    def test_actual_company_objects_and_successful_receipts_are_bound(self):
        checker.validate_company_git_trees(self.record,self.repos)
        directory=self.root/'governance/evidence';directory.mkdir(parents=True)
        for name,component in self.record['components'].items():
            build=component['BEE']
            receipt={'repository':component['target_repository'],'delivery_sha':component['delivery_sha'],
                'target_tree_id':component['target_tree_id'],'source_commit':self.record['source_commit'],
                'build_number':build['number'],'build_id':build['id'],'result':'SUCCESS','image_digest_ref':component['image_digest_ref']}
            path='governance/evidence/'+name+'-build.json';raw=json.dumps(receipt).encode();(self.root/path).write_bytes(raw)
            build.update(receipt_path=path,receipt_sha256=hashlib.sha256(raw).hexdigest())
            receipt={key:component[key] for key in ('target_base_sha','delivery_sha','target_tree_id','preserved_company_files')}
            receipt.update(source_commit=self.record['source_commit'],source_tree_id=component['source_tree_id'])
            path='governance/evidence/'+name+'-preserve.json';raw=json.dumps(receipt).encode();(self.root/path).write_bytes(raw)
            component.update(preservation_receipt_path=path,preservation_receipt_sha256=hashlib.sha256(raw).hexdigest())
        with patch.object(checker,'ROOT',self.root):checker.validate_release_builds(self.record)
        self.record['components']['core']['BEE']['source']='0'*40
        with patch.object(checker,'ROOT',self.root),self.assertRaisesRegex(ValueError,'successful BEE'):
            checker.validate_release_builds(self.record)

    def test_missing_canonical_file_and_unmapped_executable_are_rejected(self):
        _,_,_,canonical,retained=self.original['core']
        self.deliver({'company-only.cfg':retained})
        with self.assertRaisesRegex(ValueError,'missing or differs'):checker.validate_company_git_trees(self.record,self.repos)
        self.deliver({'app.py':canonical,'company-only.cfg':retained,'extra.exe':canonical})
        with self.assertRaisesRegex(ValueError,'unmapped addition'):checker.validate_company_git_trees(self.record,self.repos)

    def test_missing_base_or_delivery_blob_is_rejected(self):
        repo = self.repos['core']
        for label, oid in (('delivery', self.original['core'][3]), ('base', self.original['core'][4])):
            with self.subTest(tree=label):
                path = repo / 'objects' / oid[:2] / oid[2:]
                self.assertIn(self.root, path.parents)
                raw = path.read_bytes()
                path.chmod(stat.S_IWRITE | stat.S_IREAD)
                path.unlink()
                try:
                    with self.assertRaisesRegex(ValueError, 'blob is missing or has the wrong object type'):
                        checker.validate_company_git_trees(self.record, self.repos)
                finally:
                    path.write_bytes(raw)

    def test_deleted_changed_or_falsely_empty_preservation_is_rejected(self):
        _,_,_,canonical,retained=self.original['core']
        self.deliver({'app.py':canonical})
        with self.assertRaisesRegex(ValueError,'base file was deleted or changed'):checker.validate_company_git_trees(self.record,self.repos)
        changed=self.blob(self.repos['core'],b'changed company configuration')
        self.deliver({'app.py':canonical,'company-only.cfg':changed})
        with self.assertRaisesRegex(ValueError,'base file was deleted or changed'):checker.validate_company_git_trees(self.record,self.repos)
        self.deliver({'app.py':canonical,'company-only.cfg':retained})
        self.record['components']['core']['preserved_company_files']=[]
        with self.assertRaisesRegex(ValueError,'actual complete base-tree difference'):checker.validate_company_git_trees(self.record,self.repos)

    def test_forged_commit_tree_or_ancestry_is_rejected(self):
        component=self.record['components']['core'];base,delivery,target,canonical,retained=self.original['core']
        component['delivery_sha']='f'*40
        with self.assertRaisesRegex(ValueError,'Git object or ancestry'):checker.validate_company_git_trees(self.record,self.repos)
        component['delivery_sha']=delivery;component['target_tree_id']='0'*40
        with self.assertRaisesRegex(ValueError,'commit/tree mismatch'):checker.validate_company_git_trees(self.record,self.repos)
        component['target_tree_id']=target
        unrelated=self.commit(self.repos['core'],self.mktree(self.repos['core'],{'different.cfg':retained}))
        component['target_base_sha']=unrelated
        with self.assertRaisesRegex(ValueError,'Git object or ancestry'):checker.validate_company_git_trees(self.record,self.repos)

    def test_replace_cannot_hide_a_missing_file_and_grafts_are_refused(self):
        repo=self.repos['core'];base,good,target,canonical,retained=self.original['core']
        bad=self.deliver({'company-only.cfg':retained})
        folder=repo/'refs/replace';folder.mkdir();(folder/bad).write_text(good+'\n')
        with self.assertRaisesRegex(ValueError,'missing or differs'):checker.validate_company_git_trees(self.record,self.repos)
        self.record['components']['core'].update(delivery_sha=good,target_tree_id=target)
        graft=repo/'info/grafts';graft.parent.mkdir(exist_ok=True);graft.write_text(good+'\n')
        with self.assertRaisesRegex(ValueError,'grafts'):checker.validate_company_git_trees(self.record,self.repos)

class ExplicitCompanyMappingTests(unittest.TestCase):
    setUp = CompanyGitObjectTests.setUp
    tearDown = CompanyGitObjectTests.tearDown
    command = CompanyGitObjectTests.command
    blob = CompanyGitObjectTests.blob
    mktree = CompanyGitObjectTests.mktree
    commit = CompanyGitObjectTests.commit
    deliver = CompanyGitObjectTests.deliver

    def mapping(self):
        item = self.record['file_mapping'][0]
        item.update(company_path='renamed.py', base_mode=None, base_git_object_id=None,
                    role='renamed_exact', reason='Synthetic reviewed module rename')
        canonical, retained = self.original['core'][3:]
        self.deliver({'renamed.py': canonical, 'company-only.cfg': retained})
        return item

    def bind(self):
        component = self.record['components']['core']
        items = [v for v in self.record['file_mapping'] if v['component'] == 'core']
        covered = {v.get('company_path') for v in items + component.get('company_additions', [])}
        before = checker.company_tree(self.repos['core'], component['target_base_sha'])
        component['preserved_company_files'] = [dict(path=p, mode=m, git_object_id=oid)
            for p, (m, oid) in sorted(before.items()) if p not in covered]
        receipt = {k:component[k] for k in ('target_base_sha', 'delivery_sha', 'target_tree_id',
                                           'source_tree_id', 'preserved_company_files')}
        receipt.update(source_commit=self.record['source_commit'], file_mapping=deepcopy(items),
                       company_additions=deepcopy(component.get('company_additions', [])))
        path = 'governance/evidence/core-preserve.json'
        (self.root/path).parent.mkdir(parents=True, exist_ok=True)
        raw = json.dumps(receipt).encode(); (self.root/path).write_bytes(raw)
        component.update(preservation_receipt_path=path, preservation_receipt_sha256=hashlib.sha256(raw).hexdigest())

    def validate(self):
        with patch.object(checker, 'ROOT', self.root):
            checker.validate_company_git_trees(self.record, self.repos)

    def test_reviewed_rename_and_company_preservation_are_expressible(self):
        self.mapping(); self.bind(); self.validate()
        item = self.record['file_mapping'][0]
        item.update(company_path='company-only.cfg', role='company_preserved',
                    company_git_object_id=self.original['core'][4], base_mode='100644',
                    base_git_object_id=self.original['core'][4])
        self.deliver({'company-only.cfg': self.original['core'][4]})
        self.bind(); self.validate()

    def test_explicit_non_delivery_replacement_and_target_addition(self):
        item = self.mapping()
        extra = {**item, 'path':'backend/preview.py', 'component_path':'preview.py',
                 'company_path':None, 'company_mode':None, 'company_git_object_id':None,
                 'role':'source_only', 'source_only_kind':'local_validation', 'reason':'Synthetic local preview'}
        self.record['file_mapping'].append(extra)
        self.bind(); self.validate()
        extra.update(role='equivalent_replacement', replacements=[{'path':'renamed.py', 'mode':'100644',
                     'git_object_id':item['git_object_id']}])
        self.bind(); self.validate()
        canonical, retained = self.original['core'][3:]
        self.deliver({'renamed.py':canonical, 'company-only.cfg':retained, 'new.py':canonical})
        with self.assertRaisesRegex(ValueError, 'evidence'):self.validate()
        self.record['components']['core']['company_additions'] = [{
            'company_path':'new.py', 'company_mode':'100644', 'company_git_object_id':canonical,
            'base_mode':None, 'base_git_object_id':None, 'role':'target_added', 'reason':'Synthetic reviewed addition'}]
        self.bind(); self.validate()

    def test_missing_role_tuple_reason_or_frozen_evidence_is_rejected(self):
        self.mapping(); self.bind(); original = deepcopy(self.record)
        for field in ('role', 'reason', 'company_mode', 'base_git_object_id'):
            self.record = deepcopy(original); self.record['file_mapping'][0].pop(field)
            self.bind()
            with self.subTest(field=field), self.assertRaises(ValueError):self.validate()
        self.record = deepcopy(original)
        self.record['file_mapping'][0]['reason'] = 'Changed after reviewed receipt'
        with self.assertRaisesRegex(ValueError, 'evidence'):self.validate()
        self.record = deepcopy(original)
        self.record['components']['core']['preservation_receipt_sha256'] = '0'*64
        with self.assertRaisesRegex(ValueError, 'hash mismatch'):self.validate()

    def test_receipt_cannot_be_reused_for_another_source_or_component_tree(self):
        self.mapping(); self.bind(); original = deepcopy(self.record)
        self.record['source_commit'] = '0'*40
        with self.assertRaisesRegex(ValueError, 'evidence'):self.validate()
        self.record = deepcopy(original)
        self.record['components']['core']['source_tree_id'] = '0'*40
        with self.assertRaisesRegex(ValueError, 'evidence'):self.validate()

    def test_unsafe_duplicate_unknown_and_mismatched_targets_are_rejected(self):
        self.mapping(); original = deepcopy(self.record)
        for changes in ({'company_path':'../renamed.py'}, {'company_path':'/renamed.py'},
                        {'company_path':'a\\renamed.py'}, {'company_path':'*.py'},
                        {'company_path':'a//x'}, {'company_path':'a:renamed.py'},
                        {'company_mode':'100755'}, {'company_git_object_id':'0'*40},
                        {'base_mode':'100644'}, {'role':'unknown'}, {'reason':''}):
            self.record = deepcopy(original); self.record['file_mapping'][0].update(changes); self.bind()
            with self.subTest(changes=changes), self.assertRaises(ValueError):self.validate()
        self.record = deepcopy(original)
        duplicate = {**self.record['file_mapping'][0], 'path':'backend/other.py', 'component_path':'other.py'}
        self.record['file_mapping'].append(duplicate); self.bind()
        with self.assertRaisesRegex(ValueError, 'Duplicate target'):self.validate()

    def test_base_deletion_unmapped_addition_and_target_drift_are_rejected(self):
        self.mapping(); self.bind(); canonical, retained = self.original['core'][3:]
        for files in ({'renamed.py':canonical}, {'renamed.py':canonical, 'company-only.cfg':retained, 'bad.py':canonical},
                      {'renamed.py':retained, 'company-only.cfg':retained}):
            self.deliver(files); self.bind()
            with self.assertRaises(ValueError):self.validate()

    def test_source_only_cannot_be_approved_by_absence(self):
        item = self.mapping()
        item.update(company_path=None, company_mode=None, company_git_object_id=None,
                    role='source_only', source_only_kind='missing')
        self.bind()
        with self.assertRaisesRegex(ValueError, 'delivery role'):self.validate()
        item['source_only_kind'] = 'local_validation'; self.bind()
        # Even an evidenced exclusion cannot hide an unlisted produced target.
        with self.assertRaisesRegex(ValueError, 'unmapped addition'):self.validate()

    def test_explicit_mapping_still_rejects_missing_promisor_object_without_network(self):
        self.mapping(); self.bind(); repo=self.repos['core'];oid=self.original['core'][3]
        path=repo/'objects'/oid[:2]/oid[2:];path.chmod(stat.S_IWRITE|stat.S_IREAD);path.unlink()
        self.command(repo, ['config', 'remote.synthetic.promisor', 'true'])
        self.command(repo, ['config', 'remote.synthetic.url', 'https://must-not-contact.invalid/repo'])
        with self.assertRaisesRegex(ValueError, 'blob is missing'):self.validate()


if __name__=='__main__':unittest.main()
