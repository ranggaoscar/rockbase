"""End-to-end checks against the actual file:// artifact. Synthetic data only."""
import argparse
import csv
from datetime import date
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZIP_DEFLATED

BASE = Path(__file__).resolve().parents[1] / 'build' / 'portable'
HTML = 'RockBase-Portable.html'
EN = {
    'Chart': [['Date','Clicks','Impressions','CTR','Position'], ['2026-08-01',10,1000,'1%',4.6],['2026-08-02',13,800,'1.625%',5.1]],
    'Queries': [['Top queries','Clicks','Impressions','CTR','Position'],['kopi, "buah" & susu',4,240,'1.67%',4.6], ['Toko Tes Kopi',10,200,'5%',1.3],['harga kopi',2,341,'0.59%',7.1]],
    'Pages': [['Top pages','Clicks','Impressions','CTR','Position'],['https://example.org/menu/',11,250,'4.4%',3.4]],
    'Countries': [['Country','Clicks','Impressions','CTR','Position'],['Indonesia',10,410,'2.44%',8.2]],
    'Devices': [['Device','Clicks','Impressions','CTR','Position'],['Mobile',17,570,'2.98%',7]],
    'Search appearance': [['Search Appearance','Clicks','Impressions','CTR','Position'],['Product snippets',4,55,'7.27%',2]],
    'Filters': [['Filter','Value'],['Search type','Web'],['Date','Custom range']],
}
ID = {
    'Filter': [['Filter','Nilai'],['Jenis penelusuran','Web']],
    'Halaman':[['Halaman teratas','Klik','Tayangan','RKT','Posisi'],['https://example.org/produk/',3,960,'0,31%','3,1']],
    'Kueri':[['Kueri teratas','Klik','Tayangan','CTR','Posisi rata-rata'], ['biji kopi',12,'1.240','0,97%','6,2'], ['kopi senja',1,'3.001','0,03%','7,24']],
    'Tanggal':[['Tanggal','Klik','Tayangan','CTR','Posisi'],[date(2026,9,1),44,5500,'0,8%','7,6']],
    'Negara':[['Negara','Klik','Tayangan','CTR','Posisi'],['Indonesia',22,1540,'1,43%',3]],
    'Perangkat':[['Perangkat','Klik','Tayangan','CTR','Posisi'],['Desktop',25,2600,'0,96%',4]],
    'Tampilan penelusuran':[['Tampilan penelusuran','Klik','Tayangan','CTR','Posisi'],['Cuplikan produk',7,130,'5,38%',2]],
}

def table(rows, sep=',', encoding='utf-8-sig'):
    out=io.StringIO(newline='')
    csv.writer(out,delimiter=sep).writerows(rows)
    return out.getvalue().encode(encoding)

def archive(tables):
    out=io.BytesIO()
    with ZipFile(out,'w',ZIP_DEFLATED) as z:
        for key,rows in tables.items():
            z.writestr('GSC/'+key+'.csv',table(rows))
    return out.getvalue()

def workbook(tables, engine):
    out=io.BytesIO()
    if engine=='shared':
        import xlsxwriter
        with xlsxwriter.Workbook(out, {'in_memory':True}) as book:
            for key,rows in tables.items():
                ws=book.add_worksheet(key)
                for idx,row in enumerate(rows):
                    ws.write_row(idx,0,row)
    else:
        import openpyxl
        book=openpyxl.Workbook()
        for idx,(key,rows) in enumerate(tables.items()):
            ws=book.create_sheet() if idx else book.active
            ws.title=key
            for row in rows:
                ws.append(row)
        book.save(out)
    return out.getvalue()

def upload(name,blob):
    return {'name':name,'mimeType':'application/octet-stream','buffer':blob}

def main():
    args=argparse.ArgumentParser(description=__doc__)
    args.add_argument('--channel',choices=['chromium','chrome','msedge','firefox','webkit'],default='chromium')
    args.add_argument('--screens',type=Path)
    args.add_argument('--path',type=Path,default=BASE)
    opts=args.parse_args()
    from playwright.sync_api import sync_playwright,expect
    expect.set_options(timeout=3500)
    with TemporaryDirectory() as tmp, sync_playwright() as driver:
        target=Path(tmp)/'Uji berkas lokal'/'RockBase Portable.html'
        target.parent.mkdir()
        with ZipFile(opts.path/'RockBase-Portable-1.0.0.zip') as z:
            assert z.testzip() is None
            assert z.read(HTML)==(opts.path/HTML).read_bytes()
            target.write_bytes(z.read(HTML))
        if opts.channel in ('chrome','msedge'):
            b=driver.chromium.launch(channel=opts.channel,headless=True)
        else:
            b=getattr(driver,opts.channel).launch(headless=True)
        page=b.new_page(offline=True,viewport={'width':1440,'height':900})
        failed=[]
        page.on('request',lambda r:failed.append(r.url) if not r.url.startswith('file:') else None)
        page.on('pageerror',lambda error:failed.append(str(error)))
        page.on('console',lambda m:failed.append(m.text[:320]) if m.type=='error' else None)
        page.set_default_timeout(3500)
        page.goto(target.as_uri(),wait_until='networkidle')
        loc=page.locator
        def button(name):
            return page.get_by_role('button',name=name,exact=True)
        def pick(payload):
            with page.expect_file_chooser() as ev:
                button('Ganti file' if button('Ganti file').count() else 'Pilih file').click()
            ev.value.set_files(payload)
        def replace(payload):
            pick(payload)
            button('Ganti').click()
            expect(loc('dialog[open]')).to_have_count(0)
        def save():
            with page.expect_download() as ev:
                button('Simpan snapshot ↓').click()
            return json.loads(ev.value.path().read_text(encoding='utf8'))
        def screen(name,width,height):
            page.set_viewport_size({'width':width,'height':height})
            page.evaluate('document.fonts.ready')
            page.wait_for_timeout(110)
            assert page.evaluate('document.documentElement.scrollWidth')<=width,(name,width)
            if opts.screens:
                opts.screens.mkdir(parents=True,exist_ok=True)
                page.screenshot(path=str(opts.screens/(name+'.png')))
        def verify(tables):
            d=save()
            assert len(d['queries'])==len(tables[list(tables)[1 if tables is EN else 2]])-1
            assert not d.get('atlas'), 'Separate dimensions must not become query relationships'
            assert set(d['file']['tables'])=={'pages','dates','countries','devices','appearance'}
            assert d['file']['filters']
            if tables is EN:
                assert d['total']==dict(clicks=23,impressions=1800)
                assert d['periods']['current']['startDate']=='2026-08-01'
                assert d['queries'][0]['query']=='kopi, "buah" & susu'
            else:
                assert d['total']==dict(clicks=44,impressions=5500)
                assert d['periods']['current']['startDate']=='2026-09-01'
                assert d['queries'][1]['position']==7.24
                assert d['queries'][1]['impressions']==3001
            button('Tabel GSC').click()
            for key in d['file']['tables']:
                loc('[aria-label="Tabel GSC"]').select_option(key)
                expect(loc('tbody tr')).to_have_count(len(d['file']['tables'][key]))
            button('Keyword SEO').click()
        for w,h in [(1440,900),(1024,768),(768,1024),(390,844),(320,660)]:
            screen('landing-'+str(w),w,h)
        button('Panduan').click()
        expect(loc('dialog[open]')).to_contain_text('Performa')
        button('Tutup panduan').click()
        button('Lisensi').click()
        expect(loc('dialog[open]')).to_contain_text('MIT License')
        button('Tutup').click()
        button('Jelajahi data contoh').click()
        button('Bandingkan').click()
        button('Lihat 2D').click()
        button('Lihat 3D').click()
        button('Tutup laporan').click()
        button('Tutup').click()
        screen('start',1366,864)
        pick(upload('report.zip',archive(EN)))
        expect(loc('.rb-table tbody tr')).to_have_count(3)
        verify(EN)
        print('ZIP, GSC tables, daily totals verified',flush=True)
        replace(upload('laporan.xlsx',workbook(ID,'inline')))
        verify(ID)
        replace(upload('workbook.xlsx',workbook(EN,'shared')))
        verify(EN)
        replace(upload('GSC.zip',archive(ID)))
        verify(ID)
        print('XLSX, inline/shared strings, Excel dates, English and Indonesian verified',flush=True)
        for w,h in [(1366,900),(1024,768),(768,1024),(390,844),(320,660)]:
            screen('report-'+str(w),w,h)
        replace(upload('queries.csv',table(ID['Kueri'],';')))
        d=save()
        assert d['queries'][1]['impressions']==3001 and d['queries'][0]['position']==6.2
        assert d['total'] is None and not d['periods']['current']['startDate']
        replace(upload('queries.csv',table(EN['Queries'],'\t','utf-16')))
        assert save()['queries'][0]['position']==4.6
        replace([upload('unusual_name.csv',table(EN['Pages'])),upload('abc.csv',table(EN['Queries']))])
        d=save()
        assert len(d['queries'])==3 and len(d['file']['tables']['pages'])==1
        replace(upload('pages.csv',table(EN['Pages'])))
        expect(loc('tbody')).to_contain_text('example.org/menu/')
        assert len(save()['queries'])==0
        print('Delimited formats, multiple CSV and standalone pages verified',flush=True)
        replace(upload('comparison.csv',(opts.path/'contoh-gsc.csv').read_bytes()))
        assert save()['queries'][0]['previous']['clicks']==18
        loc('[aria-label=Kelas]').select_option('Non-brand')
        expect(loc('.rb-alias input').first).to_be_visible()
        loc('.rb-alias input').first.fill('Sangrai Contoh')
        expect(loc('.rb-table h3')).to_contain_text('18 keyword')
        loc('[aria-label=Sinyal]').select_option('target')
        loc('.rb-table tbody tr button[aria-pressed]').first.click()
        button('Pilihan (1)').click()
        loc('input[placeholder*="Misalnya"]').fill('Rencana Agustus')
        snap=save()
        assert snap['campaign']['name']=='Rencana Agustus'
        with page.expect_download() as ev:
            button('Ekspor CSV ↓').click()
        assert len(list(csv.reader(io.StringIO(ev.value.path().read_text(encoding='utf-8-sig')))))==2
        replace(upload('restore.json',json.dumps(snap).encode()))
        expect(button('Pilihan (1)')).to_be_visible()
        pick(upload('different.csv',table(EN['Queries'])))
        button('Batal').click()
        expect(button('Pilihan (1)')).to_be_visible()
        for name,blob in [
          ('app.zip',(opts.path/'RockBase-Portable-1.0.0.zip').read_bytes()),
          ('empty.csv',b''),('not-gsc.csv',b'a,b\n1,2'),('bad.xlsx',b'corrupt'),('bad.zip',b'corrupt'),
          ('old.xls',b'not xlsx'),('broken.json',b'{}'),
          ('duplicate.zip',archive({'a':EN['Queries'],'b':EN['Queries']}))]:
            pick(upload(name,blob))
            expect(loc('[role=alert]')).to_contain_text('tetap terbuka')
            expect(button('Pilihan (1)')).to_be_visible()
            button('Tutup pesan').click()
        print('Campaign selection, export, restore, cancel, error recovery verified',flush=True)
        button('Tutup laporan').click()
        button('Tutup').click()
        page.evaluate("""text=>{
            const dt=new DataTransfer();
            dt.items.add(new File([text],'Kueri.csv',{type:'text/csv'}))
            for(const type of ['dragover','drop'])window.dispatchEvent(new DragEvent(type,{dataTransfer:dt}))
        }""",'Kueri teratas,Klik,Tayangan\nuji,1,5\nkesalahan,salah,4')
        expect(loc('.rb-atlas')).to_contain_text('baris dilewati')
        snap=save()
        assert len(snap['queries'])==1 and snap['queries'][0].get('position') is None
        replace(upload('partial.json',json.dumps(snap).encode()))
        assert save()['queries']==snap['queries']
        print('Drag-and-drop, missing position, malformed row verified',flush=True)
        large=[['Top queries','Clicks','Impressions','CTR','Position']]
        large.extend([f'produk {n}',1,80,'1.25%',8.2] for n in range(1000))
        replace(upload('Queries.csv',table(large)))
        expect(loc('.rb-atlas')).to_contain_text('1.000 baris')
        assert len(save()['queries'])==1000
        loc('.controls input').fill('produk 999')
        expect(loc('.rb-table tbody tr')).to_have_count(1)
        comp=[['Top queries','Previous 7 days Clicks','Last 7 days Clicks',
               'Previous 7 days Impressions','Last 7 days Impressions',
               'Previous 7 days Position','Last 7 days Position'],
              ['test',0,1,3,14,9.6,7.9]]
        replace(upload('compare.xlsx',workbook({'Queries':comp},'shared')))
        q=save()['queries'][0]
        assert (q['clicks'],q['impressions'],q['position'],q['previous']['impressions'])==(1,14,7.9,3)
        button('Bandingkan').click()
        expect(loc('.inspector')).to_contain_text('+11')
        replace(upload('safe.csv',table([['Kueri','Klik','Tayangan','Posisi'],['=2+2',1,10,8],['<b>uji</b>',1,20,5]])))
        expect(loc('table tbody b')).to_have_count(0)
        with page.expect_download() as ev:
            button('Ekspor CSV ↓').click()
        assert "'=2+2" in ev.value.path().read_text(encoding='utf-8-sig')
        print('1,000 rows, reversed comparison columns and safe CSV export verified',flush=True)
        assert not failed,failed
        assert page.evaluate('localStorage.length')==0
        b.close()
        print('PASS',opts.channel,'no network requests or runtime errors')

if __name__=='__main__':
    main()
