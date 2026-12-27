# Search Atlas

For a standalone HTML file or imports from Google Search Console, see [RockBase Portable](PORTABLE.md). In the full application, open **Opportunities → Search Atlas** in Local Mode and use **Impor GSC / snapshot**. The same screen is available at `/atlas`. Server Mode keeps local Google data disabled. The Atlas page uses Indonesian labels.

## Start with your own data

1. Register your site in SEO Intelligence. Associate a brand if you want competitor comparisons.
2. Open **Tools → Google**, connect a read-only account, and map an accessible property to that site in Search Console.
3. Choose the site and either 7 or 28 days in Search Atlas. Use **Sinkronkan Atlas** for an explicit Google read. Opening the page reads saved evidence only.
4. Under **Atur merek dan istilah ambigu**, supply comma-separated names and aliases. Own-brand phrases take priority over other brands. The review list matches whole queries. Verify likely misspellings and product names. Imported data can be viewed before specifying brand names. Enter a brand to activate the non-brand filter.
5. Pick **Prospek komersial** to inspect non-brand candidates with commercial wording, five or more impressions and average position up to 20. These are editable research inputs, not a revenue forecast. **Beberapa URL** finds queries associated with more than one page. Confirm intent before concluding that pages compete.
6. Select bars or table rows. Drag to rotate, use the arrow keys for rotation and selection, or switch to 2D. Toggle **Bandingkan** when a prior period is available. Each 3D lane shows up to eight prominent rows, fewer on small screens. The active result can replace the last row. Height uses square root of impressions. The table preserves original values.
7. Use **Pilih keyword** and **Pilihan** to name a campaign and export the filtered rows as CSV. Save a private JSON file before changing site, period, workspace or leaving the page. **Impor GSC / snapshot** restores the file and its saved selection locally, replacing the live view until closed. Imported files are labeled separately and never written to the connected Google cache. The file limit is 32 MB.

## Evidence

- The GSC Web report uses final data, Pacific dates, and a prior non-overlapping window. Totals come directly from the property. Grouped rows can omit anonymized queries. Query/page, country and device results are separate requests. Never add them together. The Indonesia filter uses at least five Indonesian impressions and keeps global position and counts.
- The optional detail sync runs up to six additional requests against the mapped property. It requests up to 5,000 rows per breakdown. A cap is disclosed. The base report retains its six-hour cache lifetime. Disconnect and remapping clear the derived report. Older reports can be enriched with an explicit sync.
- GEO uses the Search Console [generative AI scope](https://developers.google.com/search/blog/2026/12/search-console-api-ai-platforms) for Web totals and pages. These metrics are already part of Web results. The API exposes no individual AI query or position. The page link is an exact URL match and does not attribute AI performance to a Web keyword. A missing report is unavailable. There are no inferred chatbot citations, market volumes, ad costs, competitor traffic or rankings.
- Register and scan competitor websites explicitly in **Opportunities → Competitors**. Atlas reads completed snapshots for the same workspace and brand. Topic matching checks meaningful terms against observed title, description, headings and URL. The full Competitors view has the original crawl. Missing data does not prove absence.
- Exports may include confidential queries, URLs and business context. Keep them outside Git. The JSON snapshot is unencrypted. A file loaded by the user is not independently verified by Google.

## Verification

Run from the respective package directories.

- Frontend — `node scripts/atlas-test.cjs`, `node scripts/product-nav-test.cjs`, `npm run build`. Set `VITE_ROCKBASE_MODE=local` to include the local view in a production build.
- Backend — `node -r ts-node/register/transpile-only src/scripts/gsc-atlas-test.ts`, `node -r ts-node/register/transpile-only src/scripts/gsc-routes-test.ts`, and `node -r ts-node/register/transpile-only src/scripts/gsc-analytics-test.ts`.
- The managed crawler binds loopback before reporting its port to the parent. It prefers 8765 and asks the OS for a free port on conflict. A standalone Python launch retains its previous default.
