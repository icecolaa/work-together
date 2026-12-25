import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Desktop} from '../skills/work-together/scripts/cdp.mjs';

function mockDesktop(t, event, connectTimeoutMs) {
  const timers = new Set();
  const {setTimeout, clearTimeout} = globalThis;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => {
    timers.delete(timer);
    clearTimeout(timer);
  });
  class Socket {
    closed = false;
    constructor(url) {
      assert.equal(url, 'ws://mock/page');
      if (event) queueMicrotask(() => this[event]({message: 'mock error'}));
    }
    close() {
      this.closed = true;
      this.onclose?.();
    }
  }
  const desktop = new Desktop('zcode', 1234, {
    WebSocket: Socket,
    connectTimeoutMs,
    fetch: async url => {
      assert.equal(url, 'http://127.0.0.1:1234/json/list');
      return {json: async () => [{type: 'page', url: 'file:///ZCode/resources/app', webSocketDebuggerUrl: 'ws://mock/page'}]};
    }
  });
  desktop.bootstrap = t.mock.fn(async () => {});
  t.after(() => {
    assert.equal(globalThis.setTimeout.mock.calls[0].arguments[1], connectTimeoutMs ?? 10000);
    assert.equal(timers.size, 0);
    assert.equal(desktop.ws.onopen, null);
    assert.equal(desktop.ws.onerror, null);
  });
  return desktop;
}

test('Desktop.connect 握手成功后清除超时，仅保留运行期监听', async t => {
  const desktop = mockDesktop(t, 'onopen');
  assert.equal(await desktop.connect(), desktop);
  assert.equal(desktop.bootstrap.mock.callCount(), 1);
  assert.equal(desktop.ws.closed, false);
  assert.equal(typeof desktop.ws.onmessage, 'function');
  assert.equal(typeof desktop.ws.onclose, 'function');
  desktop.close();
});

for (const [event, expected] of [
  [null, /WebSocket 握手超时.*10ms/],
  ['onclose', /握手期间连接提前关闭/],
  ['onerror', /握手失败.*mock error/]
]) {
  test(`Desktop.connect ${event || 'timeout'} 清理握手监听、定时器和连接`, async t => {
    const desktop = mockDesktop(t, event, 10);
    await assert.rejects(desktop.connect(), expected);
    assert.equal(desktop.bootstrap.mock.callCount(), 0);
    assert.equal(desktop.ws.closed, true);
    assert.equal(desktop.ws.onclose, null);
    assert.equal(desktop.ws.onmessage, undefined);
  });
}
