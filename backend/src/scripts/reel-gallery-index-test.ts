import assert from 'node:assert/strict';
import { AdbInstagramUiAdapter,parseTileCreatedAt } from '../services/instagram/AdbInstagramUiAdapter';
const name='29a0890c-9abd-439c-ae0e-62c050fa98ff.mp4';
const p='/sdcard/Pictures/RockBase/'+name;
const row=`Row: 0 _id=29503, _data=/storage/emulated/0/Pictures/RockBase/${name}, date_added=1797398731, date_modified=1797398731, datetaken=1797398731000, _size=14083431`;
const expected=parseTileCreatedAt('Dipilih Gambar Mini Video dibuat pada 16 Desember 2026 12:25');
async function read(rows:string[],extra=false){
 const tr=(new AdbInstagramUiAdapter('test') as any).transport;
 tr.run=async (args:string[])=>{const s=args.join(' ');if(s.includes('ls -l'))return `-rw-rw---- 1 root sdcard_rw 14083431 2026-12-16 12:26 ${name}`;
 if(s.includes('date -d'))return '2026-12-16 12:25';
 if(s.includes('_display_name'))return rows.length>1?rows.shift():rows[0];
 if(s.includes('content query'))return 'Row: 0 _id=29503'+(extra?'\nRow: 1 _id=29504':'');throw Error('unexpected '+s)};
 return tr.fileTimestampMinutes(p);
}
(async()=>{assert.equal(await read(['No result found.',row]),expected);console.log('PASS delayed MediaStore, minute rollover');for(const v of [row.replace('14083431','999'),row.replace('/RockBase/','/else/'),row+'\n'+row])await assert.rejects(read([v]));await assert.rejects(read([row],true));console.log('PASS mismatched size, path, duplicate and same-minute video blocked');
 // Android 15: no datetaken for a metadata-free video; the file's own date (same clock) is used instead.
 assert.equal(await read([row.replace('datetaken=1797398731000','datetaken=NULL')]),expected);
 assert.equal(await read([row.replace(', datetaken=1797398731000','')]),expected);
 await assert.rejects(read([row.replace('datetaken=1797398731000','datetaken=NULL').replace(/date_(added|modified)=1797398731/g,'date_$1=NULL')]),/not indexed/);
 console.log('PASS Android 15 NULL datetaken falls back to the file date; no date at all still refused')})().catch(e=>{console.error(e);process.exitCode=1});
