import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {AdbInstagramUiAdapter,UiNode} from '../services/instagram/AdbInstagramUiAdapter';
// Replay sanitized UI plus only the empty text placeholder (no account or media).
const dir=__dirname+'/fixtures/instagram-458/';
const details:UiNode[]=JSON.parse(readFileSync(dir+'reel-compose-details.json','utf8'));
const rgba=Buffer.alloc(1080*2400*4,255);
import { inflateSync } from 'node:zlib';
const strip=inflateSync(Buffer.from(readFileSync(dir+'reel-placeholder.b64','utf8'),'base64'));
for(let y=0;y<90;y++) strip.copy(rgba,((1100+y)*1080+32)*4,y*888*4,(y+1)*888*4);
const ok={...details.find(n=>n.contentDesc==='Selanjutnya')!,text:'Oke',contentDesc:'Oke',resourceId:'com.instagram.android:id/action_bar_button_text',center:{x:986,y:190},bounds:{x1:913,y1:123,x2:1058,y2:256}};
async function replay(nodes:UiNode[],pixels:Buffer,success:boolean){
 const taps:number[][]=[],sent:string[]=[];
 const tr={focusedPackage:async()=> 'com.instagram.android',dumpHierarchy:async()=>taps.length===1?[...nodes,ok]:nodes,screenRaw:async()=>({width:1080,height:2400,rgba:pixels}),tap:async(x:number,y:number)=>{taps.push([x,y])},sendText:async(s:string)=>{sent.push(s)}};
 const a=new AdbInstagramUiAdapter('offline',tr as any) as any;
 a.stagedReel='checked video';
 if(success){await a.enterReelCaption(['Travertine']);assert.deepEqual(taps,[[324,1135],[986,190]]);assert.deepEqual(sent,['Travertine']);}
 else {await assert.rejects(a.enterReelCaption(['test']),/layout not recognized|obscured/);assert.deepEqual(taps,[]);assert.deepEqual(sent,[])}
}
// The cover layout is replayed from the recorded Redmi screens in android-reel-live-test.ts.
(async()=>{await replay(details,rgba,true);await replay(details,Buffer.alloc(rgba.length,255),false);await replay(details.filter(n=>n.text!=='Tambahkan Label AI'),rgba,false);await replay([...details,ok],rgba,false);await replay([...details,{...ok,resourceId:'com.instagram.android:id/dialog'}],rgba,false);console.log('PASS direct Reel: caption only; blank, missing anchors, editing, overlay blocked')})().catch(e=>{console.error(e);process.exitCode=1});