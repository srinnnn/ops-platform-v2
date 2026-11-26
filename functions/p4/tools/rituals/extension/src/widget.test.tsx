// @vitest-environment jsdom
import React, {act} from 'react';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

vi.mock('./panel',()=>({App:()=>React.createElement('div',null,'测试核验界面')}));

describe('in-page widget',()=>{
  beforeEach(()=>{
    vi.resetModules();
    (globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
    document.body.innerHTML='';
    vi.stubGlobal('location',{origin:'https://weisas-admin.baozun.com',hash:'#/commodity/commoditylibrary',
      pathname:'/newframe/'});
    vi.stubGlobal('CSSStyleSheet',class {replaceSync(_css:string){}});
    vi.stubGlobal('chrome',{runtime:{onMessage:{addListener:vi.fn()},sendMessage:vi.fn().mockResolvedValue({ok:true,result:{persisted:true}})}});
  });
  afterEach(()=>{
    document.querySelector('#rituals-price-audit-launcher')?.remove();
    document.querySelector('#rituals-price-audit-widget')?.remove();
    vi.unstubAllGlobals();
  });

  it('adds a visible launcher on the commodity page and opens a DOM-inspectable panel',async()=>{
    await import('./widget');
    const launcher=document.querySelector('#rituals-price-audit-launcher') as HTMLButtonElement;
    expect(launcher?.textContent).toContain('Rituals 上新核价');
    await act(async()=>{launcher.click();});
    const host=document.querySelector('#rituals-price-audit-widget') as HTMLElement;
    expect(host?.shadowRoot?.textContent).toContain('测试核验界面');
    expect(launcher.getAttribute('aria-expanded')).toBe('true');
    const close=host.shadowRoot?.querySelector('#widget-close') as HTMLButtonElement;
    await act(async()=>{close.click();});
    expect(host.style.display).toBe('none');
    expect(launcher.getAttribute('aria-expanded')).toBe('false');
    await act(async()=>{launcher.click();});
    expect(document.querySelector('#rituals-price-audit-widget')).toBe(host);
    expect(host.style.display).toBe('block');
    expect(host.shadowRoot?.textContent).toContain('测试核验界面');
  });
});
