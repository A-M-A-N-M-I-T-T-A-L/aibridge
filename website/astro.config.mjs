// @ts-check
import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';

// GitHub Pages project site: https://a-m-a-n-m-i-t-t-a-l.github.io/aibridge
// `base` is applied to outgoing asset URLs by Astro itself; internal <a> hrefs
// are wired through src/lib/base.js so they carry the base in every environment.
export default defineConfig({
  site: 'https://a-m-a-n-m-i-t-t-a-l.github.io',
  base: '/aibridge',
  integrations: [react()],
  vite: {
    plugins: [tailwindcss()],
  },
});
