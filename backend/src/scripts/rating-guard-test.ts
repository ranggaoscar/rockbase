import assert from 'node:assert/strict';
import {AdbInstagramUiAdapter,parseUiXml} from '../services/instagram/AdbInstagramUiAdapter';
const popup=parseUiXml(['Beri peringkat Instagram','Jika Anda senang menggunakan Instagram, maukah Anda meluangkan waktu sejenak untuk memberinya peringkat?','Beri peringkat Instagram','Ingatkan saya nanti','Tidak, terima kasih'].map((text,i)=>`<node resource-id="com.instagram.android:id/rating_${i}" class="android.widget.TextView" clickable="${i>1}" enabled="true" text="${text}" bounds="[150,${900+i*150}][930,${990+i*150}]"/>`).join(''));
(async()=>{
 for(const test of ['normal','changed','wrong-slot','login','duplicate','stuck','moved','audio','not-session']){
  let reads=0;const taps:any[]=[];
  const tr={dumpHierarchy:async()=>{reads++;if(taps.length&&test!=='stuck')return [];if(test==='changed'&&reads>1)return [];
   if(test==='duplicate')return [...popup,popup[4]];
   if(test==='login'||test==='audio')return [...popup,{...popup[0],resourceId:'com.instagram.android:id/'+(test==='login'?'login_button':'clips_original_audio_nux_sheet_title')}];
   if(test==='moved'&&reads>1)return [...popup.slice(0,4),{...popup[4],center:{x:600,y:1545}}];return popup},focusedPackage:async()=>test==='wrong-slot'?'other.app':'com.instagram.android',tap:async(x:number,y:number)=>{taps.push([x,y])}};
  const a=new AdbInstagramUiAdapter('simtest',tr as any,999,{sleep:async()=>{},now:()=>0});
  if(test!=='not-session')await a.beginSession();
  if(test==='normal')assert.deepEqual(await a.dumpHierarchy(),[]);
  else if(test==='not-session')await a.dumpHierarchy();
  else await assert.rejects(a.dumpHierarchy(),/rating/i,test);
  assert.deepEqual(taps,['normal','stuck'].includes(test)?[[540,1545]]:[],test);
  await a.endSession();
 }
 console.log('PASS rating guard: 9 cases');
})().catch(e=>{console.error(e);process.exitCode=1});
