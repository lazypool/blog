/**
 * Progressive loading for oversized pages.
 *
 * Two cases share the same idea — render the first half inline so the Swup
 * transition stays fast, then let the client silently fetch the rest as a
 * sibling `index.deferred.html` fragment after the transition:
 *
 *   - taxonomy lists (tag / category): split the date-descending post list in
 *     half and defer the older half;
 *   - long article bodies: split the rendered HTML at a block boundary near
 *     the midpoint and defer the lower half.
 */

'use strict';

const SPLIT_MIN_CHUNK = 512;

function progressiveConfig() {
  const config = hexo.theme.config.progressive || {};
  return {
    enabled: config.enable !== false,
    min: config.min || 12,
    postMin: config.post_min || 16000
  };
}

function deferredPath(basePath) {
  let base = String(basePath || '').replace(/index\.html$/, '');
  if (base && !base.endsWith('/')) base += '/';
  return `${base}index.deferred.html`;
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

function splitPosts(posts) {
  const half = Math.ceil(posts.length / 2);
  return { head: posts.slice(0, half), tail: posts.slice(half) };
}

/**
 * EJS helper: given a post list and the current page path, return
 * `{ head, url }` when the list should be split, or `null` otherwise.
 */
hexo.extend.helper.register('tide_list_split', function (posts, basePath) {
  const { enabled, min } = progressiveConfig();
  if (!enabled) return null;

  const list = posts && posts.toArray ? posts.toArray() : posts || [];
  if (list.length <= min) return null;

  const { head, tail } = splitPosts(list);
  if (!tail.length) return null;

  return { head, url: this.url_for(deferredPath(basePath)) };
});

// ---------------------------------------------------------------------------
// Article bodies
// ---------------------------------------------------------------------------

// Split rendered HTML into two well-formed fragments at a top-level block
// boundary near the midpoint. Splitting right after a closing block tag that
// also empties the element stack keeps both halves self-contained, so math,
// code fences and tables are never cut in two. Tags that only close inside a
// `<figure>` wrapper (e.g. `</pre>` / `</table>`) are not valid boundaries:
// splitting there would leave `<figure>` open and break the surrounding page.
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);

const BLOCK_CLOSE = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'figure',
  'blockquote', 'table', 'ul', 'ol'
]);

const TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*?)?\/?>/g;

function splitHtml(html) {
  const target = Math.floor(html.length / 2);
  const stack = [];

  let boundary = -1;
  let bestDistance = Infinity;
  let match;
  while ((match = TAG_RE.exec(html))) {
    const token = match[0];
    const name = match[1].toLowerCase();

    if (token[1] === '/') {
      const idx = stack.lastIndexOf(name);
      if (idx !== -1) stack.length = idx;
      if (BLOCK_CLOSE.has(name) && stack.length === 0) {
        const end = match.index + token.length;
        const distance = Math.abs(end - target);
        if (distance < bestDistance) {
          bestDistance = distance;
          boundary = end;
        }
      }
    } else if (!token.endsWith('/>') && !VOID_ELEMENTS.has(name)) {
      stack.push(name);
    }
  }

  if (boundary <= 0) return null;
  const head = html.slice(0, boundary);
  const tail = html.slice(boundary);
  if (head.length < SPLIT_MIN_CHUNK || tail.length < SPLIT_MIN_CHUNK) return null;

  return { head, tail };
}

/**
 * EJS helper: given the rendered article body and the post path, return
 * `{ head, url }` when the body should be split, or `null` otherwise.
 */
hexo.extend.helper.register('tide_article_split', function (html, basePath) {
  const { enabled, postMin } = progressiveConfig();
  if (!enabled) return null;

  const source = String(html || '');
  if (source.length <= postMin) return null;

  const parts = splitHtml(source);
  if (!parts) return null;

  return { head: parts.head, url: this.url_for(deferredPath(basePath)) };
});

// ---------------------------------------------------------------------------
// Generator
// ---------------------------------------------------------------------------

hexo.extend.generator.register('tidepool-progressive', function (locals) {
  const { enabled, min, postMin } = progressiveConfig();
  if (!enabled) return [];

  const routes = [];

  const collectLists = (collection) => {
    collection.forEach((item) => {
      const posts = item.posts.sort('-date').toArray();
      if (posts.length <= min) return;

      const { tail } = splitPosts(posts);
      if (!tail.length) return;

      routes.push({
        path: deferredPath(item.path),
        layout: ['deferred-list'],
        data: { posts: tail }
      });
    });
  };

  collectLists(locals.tags || []);
  collectLists(locals.categories || []);

  locals.posts.toArray().forEach((post) => {
    const source = String(post.content || '');
    if (source.length <= postMin) return;

    const parts = splitHtml(source);
    if (!parts) return;

    routes.push({
      path: deferredPath(post.path),
      layout: ['deferred-article'],
      data: { body: parts.tail }
    });
  });

  return routes;
});
