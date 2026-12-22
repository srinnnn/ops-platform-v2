const check = (ok, reason) => { if (!ok) throw Error('CATALOG_' + reason); };
const digest = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);

export function verifyCatalogReceipt(task, receipt, captureSha256) {
  const archive=receipt?.file_archive, input=archive?.inputs, out=archive?.output;
  check(archive?.state==='VERIFIED' && input?.state==='VERIFIED' &&
    Array.isArray(input.files) && input.files.length===1 && digest(task.standard_sha256) &&
    input.files[0]?.sha256===task.standard_sha256 && typeof input.files[0].file_id==='string' &&
    input.files[0].file_id.trim(), 'RECEIPT');
  check(receipt?.task_id === task.task_id && receipt.execution_id === task.execution_id &&
    digest(captureSha256) && receipt.capture_sha256 === captureSha256 &&
    receipt.result_id === task.task_id && digest(receipt.result_sha256) && digest(receipt.output_sha256) &&
    out?.state === 'VERIFIED' && Array.isArray(out.files) && out.files.length === 1 &&
    typeof out.files[0]?.file_id === 'string' && out.files[0].file_id.trim() &&
    out.files[0].sha256 === receipt.output_sha256, 'RECEIPT');
  return {state:'archived', result_id:receipt.result_id, result_sha256:receipt.result_sha256,
    capture_sha256:receipt.capture_sha256};
}
