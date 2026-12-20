import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

const ENV = { SECRET_TOKEN: 'secret' };

function mockFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test('fails closed without SECRET_TOKEN', async () => {
  const res = await worker.fetch(new Request('https://m.example/v2/library/nginx/manifests/latest'), {});
  assert.equal(res.status, 404);
});

test('rejects wrong secret and non-GET methods', async () => {
  assert.equal((await worker.fetch(new Request('https://m.example/v2/nope/v2/'), ENV)).status, 404);
  assert.equal((await worker.fetch(new Request('https://m.example/v2/secret/v2/', { method: 'POST' }), ENV)).status, 404);
  assert.equal((await worker.fetch(new Request('https://m.example/'), ENV)).status, 404);
});

test('normalizes mirror prefixes and rewrites auth realm to this worker', async () => {
  const { calls, restore } = mockFetch(async () => new Response(null, {
    status: 401,
    headers: { 'WWW-Authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:calciumion/new-api:pull"' },
  }));
  try {
    for (const path of [
      '/v2/secret/v2/calciumion/new-api/manifests/latest',
      '/v2/secret/calciumion/new-api/manifests/latest',
      '/secret/v2/calciumion/new-api/manifests/latest',
      '/v2/calciumion/new-api/manifests/latest?token=secret',
    ]) {
      const res = await worker.fetch(new Request('https://m.example' + path), ENV);
      assert.equal(res.status, 401);
      assert.match(res.headers.get('WWW-Authenticate'), /realm="https:\/\/m\.example\/secret\/token"/);
      assert.match(res.headers.get('WWW-Authenticate'), /repository:calciumion\/new-api:pull/);
    }
    assert.deepEqual(
      calls.map((c) => c.url),
      Array(4).fill('https://registry-1.docker.io/v2/calciumion/new-api/manifests/latest'),
    );
    assert.ok(calls.every((c) => c.init.redirect === 'manual'));
  } finally { restore(); }
});

test('blob redirect is passed through to the client (direct CDN download)', async () => {
  const { restore } = mockFetch(async () => new Response(null, {
    status: 307,
    headers: { Location: 'https://production.cloudfront.docker.com/abc?sig=x' },
  }));
  try {
    const res = await worker.fetch(
      new Request('https://m.example/v2/secret/v2/library/nginx/blobs/sha256:abc'), ENV);
    assert.equal(res.status, 307);
    assert.equal(res.headers.get('Location'), 'https://production.cloudfront.docker.com/abc?sig=x');
  } finally { restore(); }
});

test('token endpoint injects Docker Hub credentials, pull scope only', async () => {
  const { calls, restore } = mockFetch(async () => new Response('{"token":"t"}', { status: 200 }));
  const env = { ...ENV, DOCKERHUB_USER: 'me', DOCKERHUB_TOKEN: 'pat' };
  try {
    const ok = await worker.fetch(new Request(
      'https://m.example/secret/token?service=registry.docker.io&scope=repository:library/nginx:pull'), env);
    assert.equal(ok.status, 200);
    assert.equal(calls[0].url, 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/nginx:pull');
    assert.equal(calls[0].init.headers.get('Authorization'), `Basic ${btoa('me:pat')}`);

    const push = await worker.fetch(new Request(
      'https://m.example/secret/token?service=registry.docker.io&scope=repository:me/app:push'), env);
    assert.equal(push.status, 404);
    assert.equal(calls.length, 1);
  } finally { restore(); }
});

test('v2 handshake advertises this worker as token realm', async () => {
  const res = await worker.fetch(new Request('https://m.example/v2/secret/v2/'), ENV);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('WWW-Authenticate'), /realm="https:\/\/m\.example\/secret\/token"/);
});
