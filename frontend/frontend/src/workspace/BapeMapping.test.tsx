import React from 'react';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {expect,it,afterEach} from 'vitest';
import BapeMapping from './BapeMapping';

afterEach(cleanup);
it('preserves an edited inspection when the surrounding page refreshes',()=>{
  const inspection={sheets:['价格','备选'].map(name=>({name,rows:[{number:1,values:[name+'编码']}]}))};
  const view=(status:string)=><div><span>{status}</span><BapeMapping inspection={inspection}/></div>;
  const page=render(view('读取中'));
  fireEvent.change(screen.getByLabelText('工作表'),{target:{value:'备选'}});
  fireEvent.change(screen.getByLabelText('编码列序号'),{target:{value:'2'}});
  page.rerender(view('已读取'));
  expect(screen.getByText('备选编码',{selector:'td'})).toBeTruthy();
  expect((screen.getByLabelText('编码列序号') as HTMLInputElement).value).toBe('2');
  fireEvent.change(screen.getByLabelText('工作表'),{target:{value:'价格'}});
  expect(screen.getByText('价格编码',{selector:'td'})).toBeTruthy();
});
