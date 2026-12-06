import React, {useState} from 'react';
import {cleanup,fireEvent,render,screen,within} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import BrandSelect from './BrandSelect';

afterEach(cleanup);
const names=['Coach','Nike','Loro Piana','Calvin Klein','爱茉莉','Swisse','Tommy Hilfiger','博世','Columbia','罗森','Vans','Nespresso','Rituals','Armani','Crocs','香港迪士尼','Rapido','DESCENTE（迪桑特）','Hollister','AAPE','BAPE','Thom Browne','PNS','Abercrombie & Fitch','华润零售','碧柔','安踏'];
const options=[{value:'',label:'全部品牌'},...names.map((label,index)=>({value:String(index),label}))];
function Picker(){const [value,setValue]=useState('');return <><BrandSelect aria-label="品牌范围" value={value} onChange={setValue} options={options}/><output>{value}</output></>;}

it('shows original artwork and brand names for every current brand without altering their values',()=>{
 render(<Picker/>);
 fireEvent.click(screen.getByRole('combobox',{name:'品牌范围'}));
 const list=screen.getByRole('listbox',{name:'品牌范围'}),items=within(list).getAllByRole('option');
 expect(items).toHaveLength(28);
 for(const name of names){expect(within(list).getByRole('option',{name}).querySelector('svg image')).not.toBeNull();}
 fireEvent.click(within(list).getByRole('option',{name:'Loro Piana'}));
 expect(screen.queryByRole('listbox')).toBeNull();
 expect(screen.getByRole('combobox').textContent).toContain('Loro Piana');
 expect(screen.getByRole('status').textContent).toBe('2');
});

it('supports keyboard selection, typeahead, escape and outside dismissal',()=>{
 render(<Picker/>);const input=screen.getByRole('combobox');input.focus();
 fireEvent.keyDown(input,{key:'ArrowDown'});fireEvent.keyDown(input,{key:'n'});fireEvent.keyDown(input,{key:'Enter'});
 expect(input.textContent).toContain('Nike');expect(document.activeElement).toBe(input);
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
