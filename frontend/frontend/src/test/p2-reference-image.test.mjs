// @vitest-environment node
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { expect, test, vi } from 'vitest';

const asset = (name) => readFileSync(new URL('../../../modules/p2-image/' + name, import.meta.url), 'utf8');

test('reference search accepts a 10 MiB photo, explains a server size refusal and rejects larger files before upload', async () => {
  const dom = new JSDOM(asset('index.html'), { url: 'https://fixture.invalid/', runScripts: 'outside-only' });
  const { window } = dom;
  try {
    const requests = [];
    window.fetch = (url, options) => {
      if (url !== '/api/vector/image-search') return new Promise(() => {});
      requests.push({ size: options.body.get('image').size, id: options.body.get('image_id') });
      return Promise.resolve(new Response('File too large', { status: 413 }));
    };
    window.eval(asset('app.js'));
    const input = window.document.getElementById('image-search-file');
    const button = window.document.getElementById('image-search-btn');
    const status = window.document.getElementById('image-search-status');
    function select(size) {
      const file = new window.File([new Uint8Array(size)], 'photo.jpg', { type: 'image/jpeg' });
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      input.dispatchEvent(new window.Event('change'));
    }
    const limit = 10 * 1024 * 1024;
    select(limit);
    expect(button.disabled).toBe(false);
    button.click();
    await vi.waitFor(() => expect(status.textContent).toContain('缩小文件'));
    expect(requests[0]).toEqual({ size: limit, id: expect.stringMatching(/^[0-9a-f]{32}$/) });
    button.click();
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]).toEqual(requests[0]);
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    select(limit + 1);
    expect(button.disabled).toBe(true);
    expect(status.textContent).toContain('10 MiB');
    button.click();
    expect(requests).toHaveLength(2);
  } finally {
    window.close();
  }
});

test('a stale reference search cannot change the status or re-enable a newer upload', async () => {
  const dom = new JSDOM(asset('index.html'), { url: 'https://fixture.invalid/', runScripts: 'outside-only' });
  const { window } = dom;
  try {
    const pending = [];
    window.fetch = (url, options) => {
      if (url !== '/api/vector/image-search') return new Promise(() => {});
      return new Promise((resolve) => pending.push({ resolve, id: options.body.get('image_id') }));
    };
    window.eval(asset('app.js'));
    const input = window.document.getElementById('image-search-file');
    const button = window.document.getElementById('image-search-btn');
    const status = window.document.getElementById('image-search-status');
    function select(name) {
      const file = new window.File([new Uint8Array(1)], name, { type: 'image/jpeg' });
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      input.dispatchEvent(new window.Event('change'));
      button.click();
    }
    select('first.jpg');
    select('second.jpg');
    expect(pending).toHaveLength(2);
    expect(pending[0].id).not.toBe(pending[1].id);
    pending[0].resolve(new Response('File too large', { status: 413 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(status.textContent).toContain('正在计算');
    expect(button.disabled).toBe(true);
    pending[1].resolve(Response.json({ count: 0, results: [] }));
    await vi.waitFor(() => expect(status.textContent).toContain('找到 0 张相似图片'));
    expect(button.disabled).toBe(false);
  } finally {
    window.close();
  }
});
