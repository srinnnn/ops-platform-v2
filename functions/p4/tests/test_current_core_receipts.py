import hashlib,uuid
from urllib.parse import quote
import httpx

def test_receipt_file_upload_replay_readback_and_gate(core):
    core['control']('receipts')
    b=core['brand'];operation=str(uuid.uuid4());key=uuid.uuid4().hex
    with httpx.Client(base_url=core['url']+'/api/core/v1',headers={'X-Synthetic-Identity':'user'}) as client:
        fields={'brand_id':b,'module_id':'P4','application_id':'p4-review','task_id':'synthetic'}
        raw=b'P4 SYNTHETIC RECEIPT SAMPLE'
        def upload(headers):
            return client.post('/files',headers=headers,data=fields,files={'file':(quote('核验+%2F😀.txt',safe='+'),raw,'text/plain')})
        assert upload({'Idempotency-Key':key}).status_code==422
        headers={'Operation-Id':operation,'Idempotency-Key':key}
        first=upload(headers);assert first.status_code==201,first.text
        fid=first.json()['file_id'];assert first.json()['sha256']==hashlib.sha256(raw).hexdigest()
        replay=upload(headers);assert replay.status_code==200,replay.text
        assert replay.json()['state']=='COMMITTED' and replay.json()['result_ref']['id']==fid
        assert 'file_id' not in replay.json()  # replay is a receipt, not a second upload
        other=client.post('/files',headers={'Operation-Id':str(uuid.uuid4()),'Idempotency-Key':uuid.uuid4().hex},data=fields,files={'file':('other.txt',raw,'text/plain')})
        assert other.status_code==409
        receipt=client.get('/operations/'+operation);assert receipt.status_code==200,receipt.text
        assert receipt.json()['state']=='COMMITTED'
        ack=client.put('/operations/'+operation+'/acknowledgement',json={'mode':'OBJECT_VERIFIED'})
        assert ack.status_code==200,ack.text
        assert ack.json()['acknowledgement_state']=='ACKNOWLEDGED'
