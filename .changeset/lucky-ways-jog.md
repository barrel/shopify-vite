---
"vite-plugin-shopify": patch
---

Recursively include modulepreload links and stylesheets for nested imported chunks, deduplicating shared chunks and CSS. Dependency CSS is now output before the entry's own CSS.
