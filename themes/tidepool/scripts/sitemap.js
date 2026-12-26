/**
 * Generate /sitemap.xml and /robots.txt for search-engine discovery.
 *
 * The sitemap lists the homepage, standalone pages and every post with an
 * absolute URL and a last-modified date, so crawlers can discover the site
 * without walking every link. robots.txt points crawlers at the sitemap and
 * opens the whole site. Disable with `sitemap: false` in the theme config.
 */

'use strict';

function escapeText(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function urlEntry(loc, lastmod, changefreq, priority) {
  let entry = '  <url>\n';
  entry += `    <loc>${escapeText(loc)}</loc>\n`;
  if (lastmod) entry += `    <lastmod>${escapeText(lastmod)}</lastmod>\n`;
  if (changefreq) entry += `    <changefreq>${changefreq}</changefreq>\n`;
  if (priority != null) entry += `    <priority>${priority}</priority>\n`;
  entry += '  </url>\n';
  return entry;
}

hexo.extend.generator.register('tidepool-sitemap', function (locals) {
  const config = hexo.theme.config.sitemap || {};
  if (config.enable === false) return [];

  const base = String(hexo.config.url || '').replace(/\/+$/, '');
  const rootPath = String(hexo.config.root || '/').replace(/\/+$/, '');

  const locFor = (path) => {
    const cleaned = String(path || '')
      .replace(/\/index\.html$/, '/')
      .replace(/index\.html$/, '')
      .replace(/^\/+/, '');
    const suffix = cleaned ? `/${cleaned}` : '/';
    return `${base}${rootPath === '/' ? '' : rootPath}${suffix}`;
  };

  const lastmod = (item) => {
    const date = item.updated || item.date;
    return date && typeof date.format === 'function' ? date.format('YYYY-MM-DD') : '';
  };

  const entries = [urlEntry(locFor(''), '', 'daily', '1.0')];

  const pages = locals.pages ? locals.pages.sort('-date').toArray() : [];
  pages.forEach((page) => {
    entries.push(urlEntry(locFor(page.path), lastmod(page), 'monthly', '0.8'));
  });

  const posts = locals.posts ? locals.posts.sort('-date').toArray() : [];
  posts.forEach((post) => {
    entries.push(urlEntry(locFor(post.path), lastmod(post), 'monthly', '0.6'));
  });

  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join('')}</urlset>\n`;
  const robots = `User-agent: *\nAllow: /\nSitemap: ${locFor('sitemap.xml')}\n`;

  return [
    { path: 'sitemap.xml', data: sitemap },
    { path: 'robots.txt', data: robots }
  ];
});
