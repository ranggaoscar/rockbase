import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {AdbInstagramUiAdapter,UiNode} from '../services/instagram/AdbInstagramUiAdapter';
const sheet:UiNode[]=JSON.parse(readFileSync(__dirname+'/fixtures/instagram-458/reel-about-id.json','utf8'));
const details=sheet.filter(x=>!x.resourceId.includes('_nux_')&&!x.resourceId.endsWith('background_dimmer'));
const cancel=sheet.find(n=>n.contentDesc==='Batal')!;
const save=sheet.find(n=>n.contentDesc==='Simpan draf')!;
async function test(changed:UiNode[],profile:boolean,expected:number){
 const taps:number[][]=[];let calls=0;
 const t={dumpHierarchy:async()=>[details,sheet,changed,details,[],[]][calls++]??[],focusedPackage:async()=> 'com.instagram.android',tap:async(x:number,y:number)=>{taps.push([x,y])}};
 const a=new AdbInstagramUiAdapter('test',t as any) as any;
 a.stagedReel='selected video';a.clearProfile=async(_:UiNode[],user:string)=>profile&&user==='grid_garis';
 await assert.rejects(a.reachPublishBoundary('disable_meta_ai'),/Tentang Reels/);
 assert.equal(await a.saveAboutReel('grid_garis'),profile&&expected===3);
 assert.deepEqual(taps,[[799,2131],[cancel.center.x,cancel.center.y],[save.center.x,save.center.y]].slice(0,expected));
 assert.equal(await a.saveAboutReel('grid_garis'),false);
}
(async()=>{await test(sheet,true,3);await test(sheet,false,3);await test(details,false,1);await test([...sheet,cancel],false,1);await test([...sheet,{...cancel,resourceId:'com.instagram.android:id/dialog'}],false,1);console.log('PASS: cancel and save only; unexpected sheets, duplicate buttons and wrong profile fail closed')})().catch(e=>{console.error(e);process.exitCode=1});
