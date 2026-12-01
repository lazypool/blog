/**
 * Generate `index.swup.html` partials for Swup navigation.
 *
 * Swup replaces only the `#swup` container, yet fetches the whole page. The
 * persistent chrome around `#swup` (nav, sidebar, icon sprite, footer, search)
 * accounts for about half of every page, so this filter emits a sibling
 * fragment that keeps only `<head>` and `<main id="swup">`. The client then
 * fetches that fragment instead of the full page.
 */

'use strict';

function readRoute(path) {
  return new Promise((resolve, reject) => {
    const stream = hexo.route.get(path);
    if (!stream) return resolve(null);
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

function buildPartial(html) {
  const root = (html.match(/<html[^>]*>/i) || ['<html>'])[0];
  const head = (html.match(/<head[\s\S]*?<\/head>/i) || [])[0];
  const main = (html.match(/<main id="swup"[^>]*>[\s\S]*?<\/main>/i) || [])[0];
  if (!head || !main) return null;
  return `<!DOCTYPE html>\n${root}\n${head}\n<body>\n${main}\n</body>\n</html>\n`;
}

hexo.extend.filter.register('after_generate', function () {
  const features = hexo.theme.config.features || {};
  if (features.swup === false) return;

  const route = hexo.route;
  const paths = route.list().filter((path) => /index\.html$/.test(path));

  return Promise.all(
    paths.map((path) =>
      readRoute(path).then((html) => {
        if (html == null) return;
        const partial = buildPartial(html);
        if (partial != null) route.set(path.replace(/index\.html$/, 'index.swup.html'), partial);
      })
    )
  );
});
