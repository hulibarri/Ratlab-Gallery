import {test} from 'node:test';
import assert from 'node:assert/strict';
import {handler} from './counter.mjs';
import {readFile} from 'node:fs/promises';

const origin = 'https://gallery.ratlabgolf.com';
const sections = ['now','archive','putter','guides','howto','circlet','food','models','drops','h26','links','privacy','terms','search'];
const req = (body, headers={}, method='POST', path='/') => new Request('https://example.invalid'+path, {
  method, headers:{ origin, 'Content-Type':'text/plain;charset=UTF-8', ...headers }, body
});

test('all allowed views count once, with no reply body or cookies', async()=>{
  const seen = [];
  const app = handler(async value=>seen.push(value));
  for (const value of sections) {
    const res = await app.fetch(req(value));
    assert.equal(res.status,204);
    assert.equal(res.headers.get('access-control-allow-origin'),origin);
    assert.equal(res.headers.has('set-cookie'),false);
    assert.equal(res.body,null);
  }
  assert.deepEqual(seen,sections);
  const schema = await readFile(new URL('./schema.sql', import.meta.url),'utf-8');
  assert.deepEqual([...schema.split('CHECK (section IN (')[1].split('))')[0].matchAll(/'([a-z0-9]+)'/g)].map(x=>x[1]),sections);
});

test('unsupported input, credentials, privacy opt outs and other origins cannot count', async()=>{
  let calls = 0;
  const app = handler(async()=>{calls++});
  for(const [request, status] of [
    [req('now',{DNT:'1'}),204],
    [req('privacy',{'sec-gpc':'1'}),204],
    [req('now',{cookie:'dummy'}),400],
    [req('now',{authorization:'dummy'}),400],
    [req('now',{referer:origin}),400],
    [req('archive',{origin:'https://example.invalid'}),403],
    [req('now',{origin:''}),403],
    [req('now',{'content-type':'application/json'}),415],
    [req(undefined,{},'GET'),405],
    [req(undefined,{'access-control-request-method':'POST'},'OPTIONS'),204],
    [req('search',{},'POST','/?q=x'),404],
    [req('search',{},'POST','/other'),404],
    [req('abcdefghijklm'),413],
    [req('now',{'content-length':'8888'}),413],
    [req('login'),400],
    [req('watch'),400],
    [req('vault'),400],
    [req('now\n'),400],
    [req('Now'),400],
    [req(''),400],
    [req('\uFEFFnow'),400],
    [req('now\u0000'),400],
    [req('{"a":"now"}'),400]
  ]) {
    const result = await app.fetch(request);
    assert.equal(result.status,status);
    if (status===403) assert.equal(result.headers.has('access-control-allow-origin'),false);
  }
  assert.equal(calls,0);
});

test('database errors stay private and never retry', async()=>{
  let calls=0;
  const app=handler(async()=>{calls++; throw Error('private');});
  const res=await app.fetch(req('food'));
  assert.equal(res.status,503);
  assert.equal(await res.text(),'');
  assert.equal(calls,1);
});
