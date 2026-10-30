// @ts-check
import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';

// GitHub Pages project site: https://aibridge.github.io/aibridge
// (publish prep — the repo URL is still a placeholder, see package.json.)
// `base` is applied to outgoing asset URLs by Astro itself; internal <a> hrefs
// are wired through src/lib/base.js so they carry the base in every environment.
export default defineConfig({
  site: 'https://aibridge.github.io',
  base: '/aibridge',
  integrations: [react()],
  vite: {
    plugins: [tailwindcss()],
  },
});
