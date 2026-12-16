import { chromium, firefox, webkit } from 'playwright';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { defineForm, createRouter, browserTarget } from '@0disoft/typehtml';
import { toNodeListener } from '@0disoft/typehtml/adapters/node';
import assert from 'node:assert/strict';
const graph = await defineForm({
  format: 'typehtml-form/3',
  id: 'g',
  fields: {
    quantity: { type: 'integer', minimum: 1 },
    items: {
      type: 'collection',
      key: 'id',
      maxItems: 5,
      fields: { id: { type: 'string', required: true }, qty: { type: 'integer', minimum: 1 } },
    },
  },
  actions: { save: { path: '/save', output: 'opaque' } },
});
const target = browserTarget(graph, 'save');
const server = createServer();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = 'http://127.0.0.1:' + server.address().port;
let posts = 0;
const router = createRouter(graph, {
  allowedOrigins: [origin],
  authenticate: () => ({}),
  csrfToken: () => 'token',
  authorize: () => true,
  execute: () => ({}),
  success: () => ({ location: '/done' }),
  onError: console.error,
});
server.on(
  'request',
  toNodeListener(
    async (request) => {
      if (request.method === 'POST') {
        posts++;
        return router(request);
      }
      if (request.url.endsWith('/client.js'))
        return new Response(readFileSync(new URL('./client.js', import.meta.url)), {
          headers: { 'Content-Type': 'application/javascript' },
        });
      return new Response(
        '<form method=post action="' +
          target.url +
          '"><input name=_bc_csrf value=token><div id="one"><input type=hidden name="items{QQ}.id" value=A><input aria-describedby="hint" name="items{QQ}.qty" value=0></div><div id="two"><input type=hidden name="items{Qg}.id" value=B><input name="items{Qg}.qty" value=2></div><span id="hint">Quantity</span><button>Send</button></form><script type=module>import {enhanceForm} from "/client.js";window.ctrl=enhanceForm(document.querySelector("form"),{actions:[' +
          JSON.stringify(target) +
          '],errors:{container:document.body,message:i=>i.code,focus:"first"},onInvalid:i=>window.invalid=i.length,onSuccess:()=>window.ok=true,onError:e=>window.err=e.message})</script>',
        { headers: { 'Content-Type': 'text/html' } },
      );
    },
    { origin },
  ),
);
let failures = 0;
for (const engine of [chromium, firefox, webkit]) {
  let browser;
  try {
    browser = await engine.launch({ headless: true });
    const p = await browser.newPage();
    p.setDefaultTimeout(8000);
    p.on('pageerror', (e) => console.error(e.message));
    await p.goto(origin);
    await p.waitForFunction(() => window.ctrl);
    const n = posts;
    await p.evaluate(() => {
      const f = document.querySelector('form');
      f.requestSubmit();
      f.requestSubmit();
      f.prepend(document.querySelector('#two'));
    });
    await p.waitForFunction(() => window.invalid === 1);
    assert.equal(posts, n + 1);
    const first=p.locator('#one input:not([type=hidden])');
    assert.equal(await first.evaluate(el=>el===document.activeElement),true);
    const id=await p.locator('[data-typehtml-error-summary] li').getAttribute('id');
    assert.equal(await first.getAttribute('aria-describedby'),'hint '+id);
    assert.equal(await p.locator('#one input:not([type=hidden])').getAttribute('aria-invalid'), 'true');
    await p.evaluate(() => {
      window.invalid = -1;
      document.querySelector('form').requestSubmit();
      document.querySelector('#one input:not([type=hidden])').value = '2';
    });
    await p.waitForFunction(() => window.invalid === 0);
    assert.equal(await first.getAttribute('aria-describedby'),'hint');
    assert.equal(await p.locator('[data-typehtml-error-summary]').count(),0);
    await p.evaluate(() => {
      document.querySelector('form').requestSubmit();
      window.ctrl.cancel();
    });
    await p.waitForFunction(() => window.ctrl.getSnapshot().status === 'cancelled');
    await p.evaluate(() => {
      window.invalid = -1;
      const button = document.querySelector('button');
      button.name = 'quantity';
      button.value = '0';
    });
    await p.click('button');
    await p.waitForFunction(() => window.invalid === 1);
    assert.equal(await p.locator('button').getAttribute('aria-invalid'), 'true');
    await p.evaluate(() => {
      window.invalid = -1;
      const button = document.querySelector('button');
      button.form.requestSubmit(button);
      button.value = '1';
    });
    await p.waitForFunction(() => window.invalid === 0);
    assert.equal(await p.locator('button').getAttribute('aria-invalid'), null);
    await p.click('button');
    await p.waitForFunction(() => window.ok);
    await p.evaluate(() => window.ctrl.dispose());
    const native = await browser.newPage({ javaScriptEnabled: false });
    await native.goto(origin);
    await native.fill('#one input:not([type=hidden])', '2');
    await native.click('button');
    await native.waitForURL(origin + '/done', { timeout: 8000 });
    console.log(engine.name(), 'passed');
  } catch (e) {
    failures++;
    console.error(engine.name(), String(e).slice(0, 450));
  } finally {
    await browser?.close();
  }
}
server.close();
process.exitCode = failures ? 1 : 0;
