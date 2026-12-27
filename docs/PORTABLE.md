# RockBase Portable

[Download HTML](https://github.com/ranggaoscar/rockbase/releases/download/portable-v1.0.0/RockBase-Portable.html) · [Download ZIP](https://github.com/ranggaoscar/rockbase/releases/download/portable-v1.0.0/RockBase-Portable-1.0.0.zip) · [Release notes](https://github.com/ranggaoscar/rockbase/releases/tag/portable-v1.0.0)

**Untuk pengguna** — Buka `RockBase-Portable.html` di Chrome atau Edge. Kalau menerima paket aplikasi ZIP, ekstrak dulu. Untuk data dari Google, seret file ZIP, CSV, atau XLSX langsung ke halaman. Tidak perlu login, server, atau instalasi tambahan.

## First run

1. Open the HTML file with JavaScript enabled. The app, fonts and parser run locally. **Jelajahi data contoh** opens the synthetic coffee shop example.
2. In Google Search Console, open **Performance → Search results**. Select dates and enable clicks, impressions, CTR and average position. To compare two windows use the date comparison in GSC before exporting.
3. Choose **Export → Download CSV** and drop the downloaded data ZIP directly on the page, or use **Microsoft Excel** and open its `.xlsx` file. For already extracted CSVs, select the query file or several tables from the same export. Mixing reports can produce misleading context because ordinary CSV tables do not include a reliable property identifier.
4. For your own data, use **Pilih file** or drag files into the window. **Atur merek** accepts comma-separated brand names and spelling variants. Leave it empty for an unclassified view. Open **Non-brand** to exclude declared brands.
5. Select any keyword on the map or table. Choose **Prospek komersial** for an initial review of non-brand terms with commercial wording, at least five impressions and a reported average position up to 20. Review each suggestion. These rules can misread local names and product terms.
6. Use + to shortlist keywords. Open **Pilihan**, name the campaign and select **Ekspor CSV**. The export follows the active filters, across all pages. **Simpan snapshot** saves the report, brand settings, and selection as unencrypted JSON. Open that file with the same picker to resume. Keep client reports and snapshots outside Git.

Closing the tab clears the session. Keep each private download somewhere you control. The page has no analytics, remote libraries or API calls. Following a link to a source page leaves the offline experience.

## What is measured

- CSV supports Indonesian and English Performance headers, comma, semicolon and tab delimiters, quoted fields, UTF-8 with or without BOM and UTF-16 with BOM. The basic columns are **Top queries, Clicks, Impressions** or **Kueri teratas, Klik, Tayangan**. Position is optional. CTR is recalculated from clicks and impressions. Unavailable positions are shown as a dash. No ranking or volume is inferred.
- The importer detects headers in the first twelve rows. It reads separate query, page, device, country, search appearance and daily tables. The Google export can include filters. Each table keeps its own grain. A separate page table cannot prove a query-to-URL relationship. **Tabel GSC** displays available breakdowns and can be used even without a query table. An isolated query CSV cannot supply GEO or competitor data. Existing full Atlas JSON snapshots retain their own evidence.
- **Tayang grafik** and **Klik grafik** come from a unique, contiguous daily series of recognised dates. Without it, **Tayang kueri** and **Klik kueri** describe imported query rows only. They may undercount property totals. The [Google export guide](https://support.google.com/webmasters/answer/12919797?hl=en) describes the representative 1,000-row limit and report totals. Treat a keyword absent from the export as unknown.
- Comparison requires two sets of labelled columns in one report. The first group is interpreted as current unless explicitly marked as previous. Inspect labels before drawing conclusions. **Bandingkan** shows the previous height. A missing row or unavailable metric is not filled with zero. Arbitrary date ranges are supported in file imports. See [Search Atlas](SEARCH_ATLAS.md) for connected mode.
- Excel support targets standard, unencrypted GSC `.xlsx` workbooks. Legacy `.xls`, macros, password protection and spreadsheet formulas are unsupported. Use the original export. Unknown tables are skipped with a notice. Duplicate dimensions and ambiguous headers are rejected. Invalid rows are reported. Mixed exports should be opened separately.
- Limits per import are 32 MiB on disk, 24 MiB of selected archive entries, 256 archive entries, 24 CSV files, 128 columns, 350,000 cells and 50,000 data rows per table. Large reports may take longer on mobile devices.

## Building and testing

From the `frontend` directory with Node.js 22 or 24 and npm installed, run the following commands.

```sh
npm ci
npm run build:portable
node scripts/atlas-test.cjs
```

The generated files live under `frontend/build/portable/`. Distribute `RockBase-Portable.html` by itself, or the versioned ZIP containing the HTML, a synthetic CSV and a short guide. Neither artifact needs an HTTP server. The HTML contains the MIT license and third-party notices. This build is separate from the normal web bundle.

For the end-to-end test, the development machine also needs Python with Playwright, OpenPyXL, XlsxWriter and a Playwright Chromium installation. The test extracts the packaged HTML to a fresh folder, opens it offline and generates its own fixture files in memory.

```sh
python scripts/portable-test.py
python scripts/portable-test.py --channel chrome
python scripts/portable-test.py --channel msedge
```

The last two commands use the corresponding installed desktop browsers. Optional `--screens build/portable-qa` captures synthetic layouts. No Google account is used by these tests.
