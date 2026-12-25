import React, {useState} from 'react';
import {cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import BrandSelect from './BrandSelect';

afterEach(cleanup);
const names=['West','North','Lake View','示例门店','𠮷店',...Array.from({length:22},(_,i)=>'示例 '+(i+1))];
const options=[{value:'',label:'全部品牌'},...names.map((label,index)=>({value:String(index),label}))];
function Picker(){const [value,setValue]=useState('');return <><BrandSelect aria-label="品牌范围" value={value} onChange={setValue} options={options}/><output>{value}</output></>;}

it('shows a local mark for each authorized display name without loading images or altering values',()=>{
 render(<Picker/>);
 fireEvent.click(screen.getByRole('combobox',{name:'品牌范围'}));
 const list=screen.getByRole('listbox',{name:'品牌范围'}),items=within(list).getAllByRole('option');
 expect(items).toHaveLength(28);
 for(const [index,name] of names.entries()){
   const option=items[index+1];
   expect(option.textContent).toContain(name);
   expect(option.querySelector('img,image')).toBeNull();
   expect(option.querySelector('.brand-logo-monogram')?.textContent).toBe(['We','No','LV','示例','𠮷店'][index]??'示'+String(index-4)[0]);
 }
 fireEvent.click(within(list).getByRole('option',{name:'Lake View'}));
 expect(screen.queryByRole('listbox')).toBeNull();
 expect(screen.getByRole('combobox').textContent).toContain('Lake View');
 expect(screen.getByRole('status').textContent).toBe('2');
});

it('supports keyboard selection, typeahead, escape and outside dismissal',()=>{
 render(<Picker/>);const input=screen.getByRole('combobox');input.focus();
 fireEvent.keyDown(input,{key:'ArrowDown'});fireEvent.keyDown(input,{key:'n'});fireEvent.keyDown(input,{key:'Enter'});
 expect(input.textContent).toContain('North');expect(document.activeElement).toBe(input);
 fireEvent.keyDown(input,{key:'ArrowDown'});fireEvent.keyDown(input,{key:'Home'});fireEvent.keyDown(input,{key:'Enter'});
 expect(input.textContent).toContain('全部品牌');
 fireEvent.click(input);fireEvent.keyDown(input,{key:'Escape'});expect(screen.queryByRole('listbox')).toBeNull();
 fireEvent.click(input);fireEvent.pointerDown(document.body);expect(screen.queryByRole('listbox')).toBeNull();
});

it('cannot choose a disabled scope or alter the selected scope on dismissal',()=>{
 const change=vi.fn();render(<BrandSelect aria-label="品牌范围" value="0" options={[...options,{value:'disabled',label:'当前品牌不可选',disabled:true}]} onChange={change}/>);
 const input=screen.getByRole('combobox');fireEvent.click(input);
 fireEvent.click(screen.getByRole('option',{name:'当前品牌不可选'}));expect(change).not.toHaveBeenCalled();
 fireEvent.keyDown(input,{key:'Tab'});expect(screen.queryByRole('listbox')).toBeNull();expect(change).not.toHaveBeenCalled();
});
