import React from 'react';
import {cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import {expect,it,afterEach} from 'vitest';
import BapeMapping,{readBapeMapping,type BapeInspection} from './BapeMapping';

afterEach(cleanup);
it('表头在预览之外时手动指定行列，变更须再次核对并拦截越界及重复列',()=>{
  const read=show({sheets:[{name:'表',rows:[]}]});
  const manualConfirm=document.querySelector<HTMLInputElement>('input[name="confirmed"]')!;
  expect(manualConfirm.closest('label')?.hidden).toBe(true);
  expect(manualConfirm.disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox',{name:/手动填写/}));
  choose('表头行号','100');choose('编码类型','PLU');choose('编码列字母或序号','a');choose('目标价列字母或序号','XFD');
  expect(read().error).toContain('勾选确认');
  const confirm=screen.getByRole('checkbox',{name:/我已对照/}) as HTMLInputElement;
  fireEvent.click(confirm);
  expect(read().mapping).toEqual({sheet:'表',header_row:100,code_column:1,price_column:16384,grain:'PLU'});
  choose('目标价列字母或序号','1');expect(confirm.checked).toBe(false);
  expect(read().error).toContain('不能重复');
  choose('目标价列字母或序号','XFE');fireEvent.click(confirm);
  expect(read().mapping).toBeUndefined();
  choose('目标价列字母或序号','41');choose('表头行号','101');
  expect(read().mapping).toBeUndefined();
  choose('表头行号','9');fireEvent.click(confirm);
  expect(read().mapping?.price_column).toBe(41);
  choose('表头行号','2');choose('编码列字母或序号','AO');choose('目标价列字母或序号','AP');
  fireEvent.click(confirm);
  expect(read().mapping).toEqual({sheet:'表',header_row:2,code_column:41,price_column:42,grain:'PLU'});
  choose('编码列字母或序号','A');fireEvent.click(confirm);
  expect(read().mapping).toBeUndefined();
});
const sample={name:'WeChat',rows:[
  {number:1,values:['汇总','=SUM(G3:AN48)']},
  {number:2,values:['PLU','Brand Code','Cat',"B’ Cat",'Type Details','SKU RRP','到手价','到手价dis%']},
  {number:3,values:['0008','样例','类别','分类','细节','600','320','53%']},
  {number:4,values:['0009','','','','','','=F4*0.5']},
]};
const input=(name:string)=>screen.getByLabelText(name) as HTMLSelectElement;
const choose=(name:string,value:string)=>fireEvent.change(input(name),{target:{value}});
function show(inspection:BapeInspection){
  const page=render(<form><BapeMapping inspection={inspection}/></form>);
  return ()=>readBapeMapping(inspection,new FormData(page.container.querySelector('form')!));
}

it('跳过汇总，在唯一工作表匹配 PLU 和到手价，只预览所选列，公式不展开',()=>{
  const read=show({sheets:[{name:'说明',rows:[]},sample]});
  expect(read().mapping).toEqual({sheet:'WeChat',header_row:2,code_column:1,price_column:7,grain:'PLU'});
  expect(input('编码列').selectedOptions[0].textContent).toBe('A · PLU');
  expect(input('目标价列').selectedOptions[0].textContent).toBe('G · 到手价');
  const table=within(screen.getByRole('table'));
  expect(table.getByText('0008')).toBeTruthy();
  expect(table.getByText('320')).toBeTruthy();
  expect(table.getByText(/公式/)).toBeTruthy();
  expect(table.queryByText(/RRP|dis%|汇总/)).toBeNull();
  expect(screen.queryByText(/=SUM|=F4/)).toBeNull();
  expect(input('商品编码辅助列（可选）').disabled).toBe(true);
  choose('表头行','1');expect(read().mapping).toBeUndefined();
  choose('表头行','2');expect(read().mapping?.price_column).toBe(7);
});
it('保留同一个预览中手动修改的选列，切换工作表和外围刷新不串用',()=>{
  const inspection={sheets:['价格','备选'].map(name=>({name,rows:[{number:1,values:['SKU',name+'编码','金额']},{number:2,values:['SKU1',name+'编号','200']}]}))};
  const view=(status:string)=><div><span>{status}</span><BapeMapping inspection={inspection}/></div>;
  const page=render(view('读取中'));
  expect(input('工作表').value).toBe('');
  choose('工作表','备选');choose('编码列','2');
  page.rerender(view('已读取'));
  expect(screen.getByText('备选编号',{selector:'td'})).toBeTruthy();
  expect(input('编码列').value).toBe('2');
  choose('工作表','价格');
  expect(input('编码列').value).toBe('1');
  expect(screen.getByText('SKU1',{selector:'td'})).toBeTruthy();
  choose('工作表','备选');expect(input('编码列').value).toBe('2');
});
it('重复的行和列均等待选择，编码、目标价和辅助列不允许冲突',()=>{
  const values=['SKU','PLU','目标价','到手价','SKU RRP','到手价dis%'];
  const read=show({sheets:[{name:'表',rows:[{number:1,values},{number:2,values}]}]});
  expect(input('表头行').value).toBe('');
  choose('表头行','2');
  expect(input('编码列').value).toBe('');
  expect(input('目标价列').value).toBe('');
  expect(read().mapping).toBeUndefined();
  choose('编码类型','SKU');
  choose('目标价列','1');expect(read().error).toContain('不能重复');
  for(const value of ['5','6']){choose('目标价列',value);expect(read().mapping).toBeUndefined();}
  choose('目标价列','4');choose('商品编码辅助列（可选）','4');
  expect(read().error).toContain('不能重复');
  choose('商品编码辅助列（可选）','2');expect(read().mapping?.product_column).toBe(2);
  choose('编码类型','PLU');
  expect(read().mapping).toEqual({sheet:'表',header_row:2,grain:'PLU',code_column:2,price_column:4});
});
it('跨 Z 列以后的列字母仍按原位置计算，空白和公式不可选，表格内容仅以文本呈现',()=>{
  const values=['PLU',' ','=SUM(X1:X2)',...Array(35).fill(''),'<img src=x>','到手价'];
  const read=show({sheets:[{name:'宽表',rows:[{number:2,values}]}]});
  expect(input('目标价列').selectedOptions[0].textContent).toBe('AN · 到手价');
  expect(input('编码列').options.length).toBe(4);
  expect(document.querySelector('img')).toBeNull();
  expect(read().mapping?.price_column).toBe(40);
});
it('无匹配表头时不默认第 1 行，空列及越界选择都不会转成有效映射',()=>{
  const inspection={sheets:[{name:'表',rows:[{number:1,values:['编码','金额']},{number:3,values:['001','100']}]}]};
  const read=show(inspection);
  expect(input('表头行').value).toBe('');
  choose('表头行','1');choose('编码列','1');choose('编码类型','PLU');choose('目标价列','2');
  expect(input('编码列').value).toBe('1');
  expect(read().mapping?.price_column).toBe(2);
  for(const [name,value] of [['code',''],['price','0'],['code','3'],['product','3'],['header','2'],['sheet','另一表']]){
    const fields=new FormData(document.querySelector('form')!);fields.set(name,value);
    expect(readBapeMapping(inspection,fields).mapping).toBeUndefined();
  }
});
