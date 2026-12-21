// Tailwind 3 through PostCSS. Replaces @astrojs/tailwind, which has no Astro 7
// release (its peer range stops at Astro 5). autoprefixer was already used
// through that integration; Astro 7 minifies CSS with Lightning CSS, which
// keeps prefixes only for vite.build.cssTarget (set in astro.config.mjs).
export default {
  plugins: {
    tailwindcss: {},
    autoprefixer: {},
  },
};
