// @ts-check
import { defineConfig } from 'astro/config';

// GitHub Pages project site: https://websession.github.io/websession
// `base` is applied to outgoing asset URLs by Astro itself; internal <a> hrefs
// are wired through src/lib/base.js so they carry the base in every environment.
export default defineConfig({
  site: 'https://websession.github.io',
  base: '/websession',
});
