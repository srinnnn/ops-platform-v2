const button=document.querySelector('#load-samples');
button.addEventListener('click',async()=>{
  button.disabled=true;
  const form=document.querySelector('#run-form');
  try {
    for (const [field,names] of Object.entries({template:['template.xlsx'],page_input:['page.json'],inputs:['core.xlsx','rank.xlsx','orders.xlsx','children.xlsx']})) {
      const transfer=new DataTransfer();
      for (const name of names) {
        const response=await fetch('./samples/'+name);
        if (!response.ok) throw Error('读取验收样表失败。');
        transfer.items.add(new File([await response.blob()],name));
      }
      form.elements[field].files=transfer.files;
    }
    form.elements.report_date.value='2035-01-08';
    document.querySelector('#form-status').textContent='已载入六份合成样表。';
  } catch(error){document.querySelector('#form-status').textContent=error.message;}
  finally{button.disabled=false;}
});
