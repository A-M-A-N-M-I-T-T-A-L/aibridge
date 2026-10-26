/**
 * Prefix a site-root path with the configured base ("/websession" on GitHub Pages,
 * "" when the site is served from a domain root). Astro rewrites built asset URLs
 * automatically, but anchor hrefs need this helper.
 */
const raw = import.meta.env.BASE_URL ?? '/';
export const base = raw.replace(/\/+$/, '');

/** @param {string} [path] Site-root path, e.g. "/docs". */
export function b(path = '') {
  return `${base}${path}`;
}
