// Shared look for the standalone HTML pages the journal serves (the contact
// invite landing, the GitHub link confirmation): the Matron palette and
// system type, light by default and dark under prefers-color-scheme. Pages
// add only their own layout and read colours from the custom properties
// below. Inline <style> only; no font or stylesheet fetches.
export const PAGE_CSS = `
:root{color-scheme:light dark;--page:#f7f5f0;--card:#fff;--sunken:#e6e4de;--text:#1b1815;--text-2:#5c574f;--line:#d8d1c5;--accent:#0a606d;--on-accent:#fff;--link:#0a606d;--danger:#a71c1c;--shadow:0 1px 3px rgba(30,28,20,.05),0 6px 18px rgba(30,28,20,.07);--font:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;--mono:ui-monospace,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace}
@media (prefers-color-scheme:dark){:root{--page:#141a24;--card:#1c2431;--sunken:#0f141c;--text:#e6eaf1;--text-2:#afb8c6;--line:#2c3646;--accent:#6ecddc;--on-accent:#16181a;--link:#6ecddc;--danger:#ef9f9f;--shadow:0 1px 3px rgba(0,0,0,.25),0 6px 18px rgba(0,0,0,.3)}}
body{font:16px/1.45 var(--font);margin:0;padding:24px;background:var(--page);color:var(--text)}
a{color:var(--link)}
.card{background:var(--card);border-radius:16px;box-shadow:inset 0 0 0 1px var(--line),var(--shadow)}
button{font:inherit;font-weight:600;border:0;border-radius:11px;padding:10px 16px;cursor:pointer;background:var(--accent);color:var(--on-accent)}
button.plain{background:var(--sunken);color:var(--text);font-weight:500;box-shadow:inset 0 0 0 1px var(--line)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
`
