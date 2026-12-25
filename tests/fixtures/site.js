/**
 * A small site with one healthy page, one sign-in flow, and one page that is
 * broken in every way the engine reports. Used by the integration tests, by
 * scripts/mcp-smoke.js, and by the self-demo workflow.
 *
 *   PORT=4173 node tests/fixtures/site.js
 */

const http = require('http');

/**
 * @param {string} title
 * @param {string} body
 */
const page = (title, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

/** @type {Record<string, (url: URL, basePath: string) => string | null>} */
const routes = {
  '/': (_url, basePath) =>
    page('Home', `<main><h1>Fixture home</h1><a href="${basePath}/login">Sign in</a></main>`),
  '/login': (_url, basePath) =>
    page(
      'Sign in',
      `<main><h1>Sign in</h1>
       <form onsubmit="event.preventDefault(); location.href = '${basePath}/account?user=' + encodeURIComponent(document.querySelector('#email').value)">
         <input id="email" type="email" required>
         <button type="submit">Continue</button>
       </form></main>`,
    ),
  '/account': (url) =>
    page('Account', `<main><h1>Account</h1><p id="who">Signed in as ${url.searchParams.get('user') || 'nobody'}</p></main>`),
  '/broken': () =>
    page(
      'Broken',
      `<main><h1>Broken page</h1><p id="status">Loading</p></main>
       <script>
         console.error('checkout widget failed to mount');
         fetch('/api/cart').then(() => { throw new Error('cart total is undefined'); });
       </script>`,
    ),
  // Complains if anything from an earlier visit is still in the browser.
  '/visits': () =>
    page(
      'Visits',
      `<main><h1>Visits</h1></main>
       <script>
         const visits = Number(localStorage.getItem('visits') || 0) + 1;
         localStorage.setItem('visits', String(visits));
         if (visits > 1 || document.cookie.includes('seen=1')) console.error('state leaked from an earlier route');
         document.cookie = 'seen=1; path=/';
       </script>`,
    ),
  // Accepts the connection and never answers. Used to test cancellation.
  '/slow': () => null,
};

/**
 * @param {object} [options]
 * @param {number} [options.port] 0 picks a free one
 * @param {number} [options.latencyMs] delay added to every response
 * @param {string} [options.basePath] serve the site under this prefix, like a GitHub Pages project site ("/repo"); anything outside it is a 404
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
function startFixtureSite({ port = 0, latencyMs = 0, basePath = '' } = {}) {
  const server = http.createServer((req, res) => {
    // ?delay=MS holds one response back; latencyMs holds all of them back.
    const delay = latencyMs + (Number(new URL(req.url || '/', 'http://fixture').searchParams.get('delay')) || 0);
    if (delay > 0) setTimeout(() => respond(req, res), delay);
    else respond(req, res);
  });

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  function respond(req, res) {
    const url = new URL(req.url || '/', 'http://fixture');
    if (url.pathname === '/api/cart') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"boom"}');
      return;
    }
    const inside = url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
    const render = inside ? routes[url.pathname.slice(basePath.length) || '/'] : undefined;
    if (!render) {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end(page('Not found', '<h1>Not found</h1>'));
      return;
    }
    const html = render(url, basePath);
    if (html === null) return; // /slow never answers
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(html);
  }

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = /** @type {import('net').AddressInfo} */ (server.address());
      resolve({
        url: `http://127.0.0.1:${address.port}${basePath}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

module.exports = { startFixtureSite };

if (require.main === module) {
  startFixtureSite({ port: Number(process.env.PORT) || 4173 }).then((site) => {
    console.log(`Fixture site listening on ${site.url}`);
  });
}
