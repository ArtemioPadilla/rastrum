# Admin Console — Chrome Rendering Invariant

> Why every `/console/*` and `/consola/*` page must use `ConsoleLayout`,
> never `BaseLayout` directly. Background reading for anyone touching the
> 70+ console pages or adding a new one.

## TL;DR

- **Pages**: `src/pages/en/console/<route>/index.astro` and `src/pages/es/consola/<route>/index.astro` — wrap
  page bodies in `ConsoleLayout`, not `BaseLayout`.
- **Layout**: `src/components/ConsoleLayout.astro` — owns the sidebar,
  role pills, header chrome, and keybindings. No public `Header.astro` /
  `Footer.astro`.
- **Detection**: `BaseLayout.astro` calls `resolveChromeMode()` on the
  current path and emits `console.warn(...)` at build time if a
  console-prefixed path slipped through to it. Fix any such warning by
  switching the page to `ConsoleLayout`.

## What renders where

`ConsoleLayout` server-renders three role-scoped tab lists:

```html
<aside data-console-sidebar>
  <ul data-role="admin">    … 28 admin tabs … </ul>
  <ul data-role="moderator">… 5 mod tabs … </ul>
  <ul data-role="expert">   … 5 expert tabs … </ul>
</aside>
```

Plus three role pills in the header:

```html
<nav data-console-pills>
  <a data-console-pill="admin"    class="hidden …">Admin</a>
  <a data-console-pill="moderator" class="hidden …">Moderation</a>
  <a data-console-pill="expert"   class="hidden …">Expert</a>
</nav>
```

All three lists + all three pills start hidden. A client script in the
layout reads `await getUserRoles(user.id)` and:

1. Removes `hidden` from the pill for each role the user holds.
2. Picks the active role from `?role=…` (or the first held role) and
   reveals only that role's `<ul data-role="...">`.
3. Styles the active pill with the role's accent (`bg-emerald-700` for
   admin, `bg-amber-600` for moderator, `bg-sky-700` for expert).

This means the HTML is byte-stable across all users — only CSS class
flips happen client-side. No layout shift, no flash of wrong sidebar.

## Why we don't pre-resolve roles at build time

Astro is configured for **static output** (`output: 'static'`). At build
time we have no idea who is signed in. Server-rendering all three role
lists once and hiding the inactive ones is the cheapest correct
solution — total per-page overhead is ~3 KB of compressed HTML.

The alternative (lazy-loading the sidebar via JS after auth resolves)
would cause a ~200 ms blank-sidebar flash on every nav. Not worth it.

## When adding a new console tab

The contract is described in [`AGENTS.md` § "Console / privileged
surfaces"](../../AGENTS.md). One entry in `src/lib/console-tabs.ts`,
one route pair in `src/i18n/utils.ts`, one EN page, one ES page. Both
pages **must** wrap their content in `ConsoleLayout`:

```astro
---
import ConsoleLayout from '../../../../components/ConsoleLayout.astro';
import ConsoleNewTabView from '../../../../components/ConsoleNewTabView.astro';
const lang = 'en';
---
<ConsoleLayout lang={lang} title="New tab — Console">
  <ConsoleNewTabView lang={lang} />
</ConsoleLayout>
```

If you accidentally use `BaseLayout`, you'll see a `console.warn` in
`npm run build` output. Fix it before merging.

## Tabs off the sidebar ("More pages")

The sidebar lists about ten pages per role (admin: overview, users,
experts, observations, cron, flags, audit, anomalies, health, errors,
features; anomalies stays because nothing else shows the hourly
detector's findings). A
tab with a `hidden: '<reason>'` field in `console-tabs.ts`, or one that
belongs to a hidden feature (`feature`, see `src/lib/hidden-features.ts`),
is off the sidebar but keeps its page, its route and its role check. It
opens by URL and is listed under **More pages** in the `?` overlay (also
opened by the "More pages" button at the foot of the sidebar and the
mobile drawer), for the same role only: `ConsoleLayout` renders the
per-role lists into `[data-console-more]`, and the role toggle keeps them
on the active role.

To put a tab back in the sidebar, delete its `hidden` reason. The tests
in `tests/lib/console-tabs.test.ts` pin the listed set per role and
require a reason on every tab off the sidebar.

## Verifying the chrome ships in `dist/`

```bash
npm run build
grep -c 'data-console-pill\|<aside' dist/en/console/index.html
grep -c 'data-console-pill\|<aside' dist/en/console/anomalies/index.html
```

Both lines should return non-zero (the sidebar markup is one minified
line, so a count of 1 is normal). If either returns 0, the page is
missing console chrome.

## Mobile drawer

Below the `md` breakpoint the desktop `<aside>` is hidden (`md:block`)
and a hamburger button in the header (`md:hidden`) opens an off-canvas
left drawer carrying the same role-scoped tab lists. Three load-bearing
pieces:

1. **Markup is duplicated**, not relocated — the desktop `<aside
   data-console-sidebar>` and the mobile `<aside
   data-console-mobile-sidebar>` each render their own copy of the
   `<ul data-role="...">` elements. Cheaper than reparenting at every
   breakpoint flip and keeps SSR byte-stable.
2. **The hydrate script targets both** via the
   `[data-console-sidebar] ul[data-role], [data-console-mobile-sidebar]
   ul[data-role]` selector — so role flips reveal the right list in
   whichever copy is currently visible.
3. **Drawer behaviour**: Esc / backdrop click / in-drawer link click
   all close it. Body scroll is locked while open (`overflow: hidden`).
   `aria-modal="true"`, focus moves to the close button on open and
   restores on close.

i18n: `console.mobile_menu_{open,close,label}` (EN + ES).

Verify in `dist/`:

```bash
grep -c 'console-mobile-drawer\|console-mobile-toggle' dist/en/console/index.html
grep -c 'console-mobile-drawer\|console-mobile-toggle' dist/es/consola/index.html
```

Both should return ≥ 1.
