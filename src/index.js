/**
 * Private Docker Hub registry mirror for Cloudflare Workers.
 *
 * Based on dannyge/cf-docker-worker (Apache-2.0), with these changes:
 * 1. Fail closed: no SECRET_TOKEN configured -> everything is 404.
 *    (Upstream defaulted to an open, unauthenticated proxy.)
 * 2. redirect: 'manual' so blob 307s to Docker Hub's CloudFront CDN are
 *    returned to the client, which downloads layers directly instead of
 *    streaming every layer through the Worker.
 *    (Upstream used redirect: 'follow', proxying all layer bytes.)
 * 3. The WWW-Authenticate realm points back at this Worker, so the token
 *    request actually passes through here and the optional Docker Hub
 *    read-only credentials can be injected (avoids anonymous 429s).
 *    (Upstream pointed the realm at auth.docker.io directly, so its
 *    credential injection never ran.)
 * 4. Pull-only: GET/HEAD only, /v2/ paths only, token scopes restricted
 *    to repository pull.
 *
 * Secrets (Worker secrets, never in code):
 *   SECRET_TOKEN     required, [A-Za-z0-9_-]+, e.g. 48 hex chars
 *   DOCKERHUB_USER   optional, with DOCKERHUB_TOKEN (read-only PAT)
 *   DOCKERHUB_TOKEN  optional
 *
 * Client (/etc/docker/daemon.json):
 *   { "registry-mirrors": ["https://docker.example.com/v2/<SECRET_TOKEN>/"] }
 */

const UPSTREAM = 'https://registry-1.docker.io';
const AUTH_URL = 'https://auth.docker.io/token';
const SERVICE = 'registry.docker.io';

const notFound = () => new Response('Not Found', { status: 404 });

// Headers worth forwarding to the registry. Everything else (cf-*,
// x-forwarded-*, cookies, ...) is dropped.
const FORWARD_HEADERS = [
  'accept',
  'authorization',
  'user-agent',
  'range',
  'if-match',
  'if-none-match',
  'if-modified-since',
  'if-unmodified-since',
];

function pickHeaders(request) {
  const headers = new Headers();
  for (const name of FORWARD_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

/**
 * Strip the secret from the path and return the upstream registry path,
 * or null when the request is not authenticated.
 *
 * Docker appends /v2/... to the configured mirror prefix, so with
 * registry-mirrors = ["https://host/v2/<SECRET>/"] requests arrive as
 * /v2/<SECRET>/v2/<repo>/manifests/<tag>.
 */
function authenticate(url, secret) {
  const path = url.pathname;

  if (url.searchParams.get('token') === secret) {
    url.searchParams.delete('token');
    return path;
  }
  const v2Prefix = `/v2/${secret}/`;
  if (path.startsWith(v2Prefix)) {
    const rest = path.slice(v2Prefix.length);
    return rest === 'v2' || rest.startsWith('v2/') ? `/${rest}` : `/v2/${rest}`;
  }
  if (path === `/v2/${secret}` || path === `/v2/${secret}/`) return '/v2/';
  const rootPrefix = `/${secret}/`;
  if (path.startsWith(rootPrefix)) return `/${path.slice(rootPrefix.length)}`;
  return null;
}

export default {
  async fetch(request, env) {
    const secret = (env.SECRET_TOKEN || '').trim();
    // Fail closed: an unconfigured mirror must not become a public proxy.
    if (!secret || !/^[A-Za-z0-9_-]+$/.test(secret)) return notFound();
    if (request.method !== 'GET' && request.method !== 'HEAD') return notFound();

    const url = new URL(request.url);
    const rawPath = authenticate(url, secret);
    if (rawPath === null) return notFound();

    // Token endpoint on this Worker; the realm below points here so the
    // optional Docker Hub credentials can be injected.
    const realm = `${url.origin}/${secret}/token`;
    const challenge = `Bearer realm="${realm}",service="${SERVICE}"`;

    if (rawPath === '/v2' || rawPath === '/v2/') {
      return new Response(JSON.stringify({ status: 'ok' }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'WWW-Authenticate': challenge,
          'Docker-Distribution-Api-Version': 'registry/2.0',
        },
      });
    }

    if (rawPath === '/token') {
      if (request.method !== 'GET') return notFound();
      const service = url.searchParams.get('service');
      if (service && service !== SERVICE) return notFound();
      // Injected credentials must only ever mint pull tokens.
      for (const scope of url.searchParams.getAll('scope')) {
        for (const part of scope.split(' ')) {
          if (part && !/^repository:[^:]+:pull$/.test(part)) return notFound();
        }
      }
      const headers = pickHeaders(request);
      if (env.DOCKERHUB_USER && env.DOCKERHUB_TOKEN) {
        headers.set(
          'Authorization',
          `Basic ${btoa(`${env.DOCKERHUB_USER}:${env.DOCKERHUB_TOKEN}`)}`,
        );
      }
      const authUrl = new URL(AUTH_URL);
      authUrl.search = url.search;
      return fetch(authUrl.toString(), { method: 'GET', headers });
    }

    if (!rawPath.startsWith('/v2/')) return notFound();

    const forwardUrl = new URL(rawPath + url.search, UPSTREAM);
    const response = await fetch(forwardUrl.toString(), {
      method: request.method,
      headers: pickHeaders(request),
      // Return blob redirects (to CloudFront) to the client untouched so
      // layers download directly from the CDN, not through this Worker.
      redirect: 'manual',
    });

    const headers = new Headers(response.headers);
    headers.set('Docker-Distribution-Api-Version', 'registry/2.0');
    headers.delete('set-cookie');
    if (response.status === 401 && headers.has('WWW-Authenticate')) {
      headers.set(
        'WWW-Authenticate',
        headers.get('WWW-Authenticate').replace(/realm="[^"]+"/, `realm="${realm}"`),
      );
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};
