import { it } from 'vitest';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const scenarios = [
  { id: 'reduced', name: 'starts in reduced motion and keeps native selection, repeated Right navigation and inline expansion settled' },
  { id: 'transport', name: 'keeps magnification and native wheel, drag and keyboard transport smooth through interrupted gestures' },
  { id: 'inline', name: 'expands first, middle and last cards inline through repeated Right navigation and responsive resizing' },
  { id: 'structure', name: 'preserves expansion, focus and selectable authored content through removal and reorder' },
  { id: 'actions', name: 'keeps grouped selection, Snooze, decisions, closed history and reduced-motion navigation accessible' },
] as const;
type NativeScenario = typeof scenarios[number]['id'];

async function runNativeScenario(scenario: NativeScenario): Promise<void> {
    const executable: unknown = createRequire(import.meta.url)('electron');
    if (typeof executable !== 'string') throw new Error('Electron is unavailable.');
    const directory = await mkdtemp(join(tmpdir(), 'working-memory-card-actions-'));
    const fixture = `<script>
      import AgentMessageCallouts from '/src/renderer/documents/AgentMessageCallouts.svelte';
      import AgentMessageCard from '/src/renderer/documents/AgentMessageCard.svelte';
      import '/src/renderer/style.css';
      document.addEventListener('emblaInit',event=>{
        window.__transportMoving=false;
        event.detail.on('scroll',()=>{window.__transportMoving=true;window.__observeMotion?.();});
        event.detail.on('reInit',()=>{window.__transportMoving=false;});
        event.detail.on('settle',()=>queueMicrotask(()=>{window.__transportMoving=false;}));
        event.detail.on('select',()=>{
          if(matchMedia('(prefers-reduced-motion: reduce)').matches)queueMicrotask(()=>{window.__transportMoving=false;});
        });
      },true);
      const state=$state({
        message:{id:'reminder',agentId:'agent',agentName:'Reminder Agent',title:'Review X, Y, Z',
          description:'**Authored reminder** with [documentation](https://example.com).',recommendedAction:'Review the evidence.',
          category:'reminder',dueAt:Math.floor(Date.now()/1000)+2,status:'open',severity:'info',attention:false,
          topics:['topic'],relations:[],createdAt:1,updatedAt:1},
        approval:{id:'approval',agentId:'agent',agentName:'Review Agent',title:'Record a communication decision',
          description:'An approval is not execution authority.',recommendedAction:'Review',category:'approval',status:'open',
          severity:'info',attention:false,topics:['topic'],relations:[],createdAt:1,updatedAt:1},
        extras:Array.from({length:5},(_,i)=>({id:'extra-'+i,agentId:'agent',agentName:'Other Agent',
          title:'Ordinary message '+i,description:'Useful ordinary preview '+i,recommendedAction:'',category:'completion',
          status:'open',severity:'info',attention:false,topics:['topic'],relations:[],createdAt:1,updatedAt:1})),
        snoozes:[],statuses:[],decisions:[],fail:false,hold:false,release:null
      });window.__actions=state;
      const status=(id,value)=>{state.statuses.push({id,status:value});(id==='reminder'?state.message:state.approval).status=value;};
      async function snooze(id,dueAt){
        state.snoozes.push({id,dueAt});if(state.hold)await new Promise(r=>state.release=r);
        if(state.fail)throw new Error('Snooze failed');state.message.dueAt=dueAt;state.message.status='open';
      }
      async function decide(id,outcome,decidedBy){
        state.decisions.push({id,outcome,decidedBy});state.approval.decision={outcome,decided_by:decidedBy,reason:'Communication only'};
      }
    </script>
    <main>
      <AgentMessageCallouts agentMessages={[state.message,state.approval,...state.extras]} onSetAgentMessageStatus={status}
        onSnooze={snooze} onRecordDecision={decide}/>
      {#if state.message.status==='resolved'}
        <section class="history" aria-label="Message history"><AgentMessageCard message={state.message} onSetStatus={status}/></section>
      {/if}
    </main>
    <div style="height:1000px" aria-hidden="true"></div>
    <style>:global(body){overflow:auto;}main{max-width:900px;margin:12px auto;padding:0 8px;}</style>`;
    const server = await createServer({
      configFile: false, root: process.cwd(), logLevel: 'error', cacheDir: join(directory, 'cache'),
      optimizeDeps: { include: ['svelte','markdown-it','chrono-node','zod',
        'embla-carousel-svelte','embla-carousel-wheel-gestures','embla-carousel-class-names'] },
      plugins: [svelte(), {
        name: 'card-actions-fixture',
        resolveId: id => ['/actions.svelte','/actions.js'].includes(id) ? '\0'+id : undefined,
        load: id => id === '\0/actions.svelte' ? fixture : id === '\0/actions.js'
          ? 'import{mount}from"svelte";import View from"/actions.svelte";mount(View,{target:document.getElementById("app")});' : undefined,
        configureServer(vite) { vite.middlewares.use((req,res,next)=>{
          if(req.url!=='/actions'){next();return;}res.setHeader('content-type','text/html');
          res.end('<div id="app"></div><script type="module" src="/actions.js"></script>');
        }); },
      }], server: { host: '127.0.0.1', port: 0 }, appType: 'custom',
    });
    try {
      await server.listen();
      await server.transformRequest('/actions.svelte');
      await server.waitForRequestsIdle();
      const address = server.httpServer?.address();
      if (!address || typeof address === 'string') throw new Error('Fixture did not bind.');
      const script = join(directory, 'actions.cjs');
      await writeFile(script, `
        const{app,BrowserWindow}=require('electron');const assert=require('node:assert/strict');const{once}=require('node:events');
        const scenario=${JSON.stringify(scenario)};
        app.setPath('userData',${JSON.stringify(join(directory,'profile'))});
        app.whenReady().then(async()=>{
          const window=new BrowserWindow({show:false,width:1000,height:800,useContentSize:true,webPreferences:{offscreen:true,backgroundThrottling:false}});
          window.webContents.on('console-message',event=>{if(event.level==='error')console.error(event.message);});
          const bounded=async(label,operation)=>{let timer;try{return await Promise.race([new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Timed out: '+label)),7000);}),operation()]);}finally{clearTimeout(timer);}};
          const evaluate=code=>bounded('Evaluation: '+code,()=>window.webContents.executeJavaScript(code));
          const command=(name,parameters)=>bounded('CDP '+name+' '+JSON.stringify(parameters),()=>window.webContents.debugger.sendCommand(name,parameters));
          const delay=ms=>new Promise(r=>setTimeout(r,ms));
          const wait=async code=>{const end=Date.now()+7000;while(Date.now()<end){if(await evaluate(code))return;await delay(20);}throw new Error('Timed out: '+code+'\\n'+await evaluate('document.body.innerText'));};
          const card=id=>'document.querySelector(\\'.agent-message[data-agent-message-id="'+id+'"]\\')';
          const frames=()=>evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
          const key=async name=>{const keys={Escape:['Escape','Escape',27,''],Space:[' ','Space',32,' '],
            ArrowRight:['ArrowRight','ArrowRight',39,''],ArrowLeft:['ArrowLeft','ArrowLeft',37,''],
            ArrowUp:['ArrowUp','ArrowUp',38,''],ArrowDown:['ArrowDown','ArrowDown',40,''],
            Home:['Home','Home',36,''],End:['End','End',35,'']};const k=keys[name];
            for(const type of ['keyDown','keyUp'])await command('Input.dispatchKeyEvent',{type,key:k[0],code:k[1],windowsVirtualKeyCode:k[2],...(type==='keyDown'?{text:k[3]}:{})});await frames();};
          const click=label=>evaluate('(()=>{const e=[...document.querySelectorAll("button")].find(b=>(b.getAttribute("aria-label")||b.textContent.trim())==='+JSON.stringify(label)+');e.focus();e.click();})()');
          async function menu(id){
            await evaluate(card(id)+'.querySelector("summary").click()');
            await wait(card(id)+'.querySelector(".menu-items").matches(":popover-open")');
          }
          const viewport='document.querySelector(".agent-message-viewport")';
          const tile=id=>'document.querySelector(\\'.agent-message-tile[data-message-id="'+id+'"]\\')';
          const firstLeft=()=>evaluate('document.querySelector(".agent-message-tile").getBoundingClientRect().left');
          const resting=()=>wait('!window.__transportMoving&&new Promise(resolve=>{const a=[];const sample=()=>{a.push(document.querySelector(".agent-message-tile").getBoundingClientRect().left);if(a.length<8)requestAnimationFrame(sample);else resolve(Math.max(...a)-Math.min(...a)<.5);};sample();})');
          const carouselKey=async name=>{await evaluate(viewport+'.focus()');await key(name);};
          async function magnified(){
            await wait('document.querySelector(".magnified")?.dataset.messageId===document.querySelector(".is-snapped")?.dataset.messageId');
            await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
            const layout=await evaluate('(()=>{const tiles=[...document.querySelectorAll(".agent-message-tile")],active=tiles.find(e=>e.classList.contains("is-snapped"));return tiles.map(e=>({id:e.dataset.messageId,width:e.getBoundingClientRect().width,active:e===active}));})()');
            assert.equal(layout.filter(e=>Math.abs(e.width-420)<1).length,1,JSON.stringify(layout));
            assert.ok(layout.every(e=>Math.abs(e.width-(e.active?420:240))<1),JSON.stringify(layout));
            return layout.find(e=>e.active).id;
          }
          function visibleMotion(samples){
            assert.ok(samples.length>=10,'Motion needs an adequate tail of distinct rendered frames');
            assert.ok(samples.every(sample=>Number.isFinite(sample.t)),'Document frame times must be finite');
            // Keep each physical edge visible throughout; the offscreen first slide can resize to anchor another card.
            const landmarks=samples[0].slides.flatMap(slide=>['left','right'].map(edge=>({id:slide.id,edge})))
              .filter(({id,edge})=>samples.every(sample=>{
                const slide=sample.slides.find(slide=>slide.id===id);
                return slide&&slide[edge]>=sample.viewport.left&&slide[edge]<=sample.viewport.right
                  &&slide.bottom>sample.viewport.top&&slide.top<sample.viewport.bottom;
              }));
            assert.ok(landmarks.length,'Motion needs a consistent visible card edge, not an offscreen anchor');
            let speed=0;
            for(let i=1;i<samples.length;i++){
              assert.ok(samples[i].t>samples[i-1].t,'Every sample must represent a distinct rendered frame');
              for(const {id,edge} of landmarks){
                const before=samples[i-1].slides.find(slide=>slide.id===id)[edge],after=samples[i].slides.find(slide=>slide.id===id)[edge];
                speed=Math.max(speed,Math.max(0,Math.abs(after-before)-12)/Math.max(1,samples[i].t-samples[i-1].t));
              }
            }
            return {speed,landmarks};
          }
          async function recordMotion(action,control='input'){
            await evaluate(\`(()=>{let started,startFailed;window.__motionStarted=new Promise((resolve,reject)=>{started=resolve;startFailed=reject;});window.__motion=new Promise((resolve,reject)=>{
              const samples=[],start=performance.now(),track=document.querySelector(".agent-message-slider");
              const observeRender=['input','jump'].includes(\${JSON.stringify(control)});
              window.__motionActionDone=false;
              const animation=\${JSON.stringify(control)}==='hitch'?track.animate([{translate:'0px'},{translate:'-240px'}],{duration:200,easing:'linear',fill:'forwards'}):null;
              let attempts=0,finished=false,baselineFrozen=false;
              const finish=error=>{
                if(finished)return;finished=true;clearTimeout(deadline);
                window.__observeMotion=null;
                animation?.cancel();track.style.translate='';
                if(error){if(!samples.length)startFailed(error);reject(error);}
                else resolve(samples);
              };
              const deadline=setTimeout(()=>finish(new Error('Motion probe exceeded 5000ms with '+samples.length+' distinct rendered frames')),5000);
              const read=(frameTime,callbackTime,legacyX)=>{
                const viewport=document.querySelector(".agent-message-viewport").getBoundingClientRect();
                const slides=[...document.querySelectorAll(".agent-message-tile")].map(e=>{const r=e.getBoundingClientRect();return{id:e.dataset.messageId,left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width};});
                return{t:document.timeline.currentTime,frameTime,callbackTime,wallTime:performance.now(),legacyX,
                  animationTime:animation?.currentTime,animationStart:animation?.startTime,animationPending:animation?.pending,
                  translate:animation?getComputedStyle(track).translate:undefined,
                  viewport:{left:Math.max(0,viewport.left),right:Math.min(innerWidth,viewport.right),top:Math.max(0,viewport.top),bottom:Math.min(innerHeight,viewport.bottom)},slides,
                  active:[...document.querySelectorAll(".is-snapped")].map(e=>e.dataset.messageId).join(",")};
              };
              const observe=(observation,rendered=false)=>{
                if(!Number.isFinite(observation.t))throw new Error('Document frame time must be finite');
                if(samples.length&&observation.t<samples.at(-1).t)throw new Error('Document frame time must not regress');
                if(samples.length&&observation.t===samples.at(-1).t){
                  // Prefer the actual render in this frame, never overwriting the released pre-input baseline.
                  if(rendered&&(samples.length>1||!baselineFrozen))samples[samples.length-1]=observation;
                  return false;
                }
                samples.push(observation);return true;
              };
              const capture=(frameTime,callbackTime,legacyX,rendered=false)=>{
                const observation={...read(frameTime,callbackTime,legacyX),rendered},first=!samples.length;
                observe(observation,rendered);
                if(first){
                  const release=()=>{baselineFrozen=true;started(true);};
                  if(\${JSON.stringify(control)}==='input')setTimeout(release,0);else release();
                  if(['duplicate','jump'].includes(\${JSON.stringify(control)})){
                    track.style.translate=\${JSON.stringify(control)}==='jump'?'720px':'25px';
                    const duplicate=read(frameTime,performance.now());
                    if(duplicate.t!==observation.t)throw new Error('Control must update DOM within the same document frame');
                    observe(duplicate);
                    if(\${JSON.stringify(control)}==='jump')window.__observeMotion?.();
                  }
                }
              };
              window.__observeMotion=observeRender?()=>{
                if(finished)return;
                try{capture(document.timeline.currentTime,performance.now(),undefined,true);}
                catch(error){finish(error);}
              }:null;
              const schedule=()=>{
                if(finished)return;
                if(\${JSON.stringify(control)}==='hitch'&&attempts===1)requestAnimationFrame(()=>{const end=performance.now()+75;while(performance.now()<end){}});
                attempts++;
                requestAnimationFrame(sample);
              };
              const sample=frameTime=>{
                if(finished)return;
                const callbackTime=performance.now(),legacyX=\${JSON.stringify(control)}==='hitch'?document.querySelector(".agent-message-tile").getBoundingClientRect().left:undefined;
                // Read in the frame's animation phase; later tasks can expose a synthesized timeline tick.
                try{
                  capture(frameTime,callbackTime,legacyX);
                  const tail=samples.slice(-10),stable=tail.length===10&&samples.at(-1).slides.every(slide=>{
                    const positions=tail.map(sample=>sample.slides.find(value=>value.id===slide.id).left);
                    return Math.max(...positions)-Math.min(...positions)<1;
                  }),ready=window.__motionActionDone&&!window.__transportMoving&&!document.getAnimations().some(a=>a.playState==="running");
                  if(performance.now()-start>=5000)finish(new Error('Motion probe exceeded 5000ms'));
                  // Preserve the observer's callback order instead of switching sides of a running loop.
                  else if(performance.now()-start<300||!stable||!ready)schedule();
                  else finish();
                }catch(error){finish(error);}
              };
              schedule();
            });})();void 0\`);
            await evaluate('window.__motionStarted');
            await action();
            await evaluate('window.__motionActionDone=true');
            return evaluate('window.__motion');
          }
          async function motion(gesture,action){
            const samples=await recordMotion(action);
            const {speed,landmarks}=visibleMotion(samples);
            assert.ok(speed<6,'Native '+gesture+' must not turn a width change into a positional jump: '+JSON.stringify({speed,landmarks,samples}));
            const tail=samples.slice(-10);
            assert.ok(landmarks.every(({id,edge})=>{
              const positions=tail.map(sample=>sample.slides.find(slide=>slide.id===id)[edge]);
              return Math.max(...positions)-Math.min(...positions)<1;
            }),'Transport must settle without flapping');
            assert.equal(new Set(tail.map(s=>s.active)).size,1,'Native selection must remain stable after settling');
            console.log('Embla native motion: '+JSON.stringify({gesture,maxNormalizedStep:speed,landmarks,active:tail.at(-1).active}));
          }
          async function visit(id){
            await wait('document.getAnimations().every(a=>a.playState==="finished")');
            await wait(viewport+'.getAttribute("aria-busy")==="false"');
            await carouselKey('Home');await resting();
            for(let i=0;i<8;i++){
              const inside=await evaluate('(()=>{const r='+tile(id)+'.getBoundingClientRect(),v='+viewport+'.getBoundingClientRect();return r.left>=v.left-1&&r.right<=v.right+1;})()');
              if(inside){await resting();return;}
              await key('ArrowRight');await resting();
            }
            throw new Error('Carousel could not reveal '+id+': '+await evaluate('JSON.stringify({left:document.querySelector(".agent-message-tile").getBoundingClientRect().left,viewport:'+viewport+'.getBoundingClientRect().toJSON(),scrollLeft:'+viewport+'.scrollLeft,focused:document.activeElement?.outerHTML,expanded:document.querySelector(".expanded")?.dataset.messageId})'));
          }
          async function mouseDrag(point,dx,dy=0){
            await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x,y:point.y});
            await command('Input.dispatchMouseEvent',{type:'mousePressed',x:point.x,y:point.y,button:'left',buttons:1,clickCount:1});
            for(let i=1;i<=12;i++){
              await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x+dx*i/12,y:point.y+dy*i/12,button:'left',buttons:1});
              await delay(12);
            }
            await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x+dx,y:point.y+dy,button:'left',buttons:0,clickCount:1});
          }
          async function toggle(id){
            const point=await evaluate('(()=>{const e='+card(id)+'.querySelector(".message-title"),r=e.getBoundingClientRect();const x=r.left+r.width/2,y=r.top+Math.min(10,r.height/2);return{x,y,hit:e.contains(document.elementFromPoint(x,y))};})()');
            assert.ok(point.hit,'Native click must hit a visible title');
            await command('Input.dispatchMouseEvent',{type:'mousePressed',x:point.x,y:point.y,button:'left',buttons:1,clickCount:1});
            await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x,y:point.y,button:'left',buttons:0,clickCount:1});
          }
          try{
            await window.loadURL('about:blank');
            window.webContents.debugger.attach('1.3');
            await command('Emulation.setFocusEmulationEnabled',{enabled:true});
            await command('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:scenario==='reduced'?'reduce':'no-preference'}]});
            await window.loadURL('http://127.0.0.1:${address.port}/actions');
            assert.equal(await evaluate('matchMedia("(prefers-reduced-motion: reduce)").matches'),scenario==='reduced');
            await wait(card('reminder'));
            await wait(viewport+'.getAttribute("aria-busy")==="false"');
            assert.equal(await magnified(),'reminder');
            const compactGeometry=await evaluate('[...document.querySelectorAll(".agent-message-tile")].map(e=>({id:e.dataset.messageId,width:e.getBoundingClientRect().width,height:e.getBoundingClientRect().height,byline:!!e.querySelector(".message-from")}))');
            console.log('Embla compact geometry: '+JSON.stringify(compactGeometry));
            assert.ok(compactGeometry.every(e=>e.height<=112.5+.5&&!e.byline));
            assert.ok(Math.max(...compactGeometry.map(e=>e.height))-Math.min(...compactGeometry.map(e=>e.height))<1);
            assert.ok(await evaluate('[...document.querySelectorAll(".agent-message footer")].every(f=>!f.querySelector(".message-from")&&f.innerText.trim()===f.querySelector("time").innerText.trim())'));
            if(scenario==='reduced'){
              await carouselKey('ArrowRight');
              assert.equal(await magnified(),'approval');
              await carouselKey('ArrowLeft');await resting();assert.equal(await magnified(),'reminder');
              await visit('extra-4');await toggle('extra-4');
              await wait(tile('extra-4')+'.classList.contains("expanded")');await resting();
              assert.ok(await evaluate('(()=>{const r='+tile('extra-4')+'.getBoundingClientRect(),v='+viewport+'.getBoundingClientRect();return Math.abs(r.width-v.width)<1&&Math.abs(r.left-v.left)<1;})()'));
              assert.equal(await evaluate('document.getAnimations().some(a=>a.playState==="running")'),false);
              await toggle('extra-4');await wait('!document.querySelector(".expanded")');await magnified();
            }
            if(scenario==='transport'){
            const duplicated=await recordMotion(async()=>{},'duplicate');
            const duplicateRate=visibleMotion(duplicated).speed;
            console.log('Same-frame 25px control: '+JSON.stringify({duplicateRate,before:duplicated[0].t,after:duplicated[1].t}));
            assert.ok(duplicateRate<6,'An unpresented same-frame DOM update is not a one-millisecond rendered jump');
            assert.ok(Math.abs(duplicated[1].slides[0].left-duplicated[0].slides[0].left-25)<1,'Keep the pre-input baseline and observe the 25px change on the next rendered frame');
            const linear=await recordMotion(async()=>evaluate(\`(()=>{
              const track=document.querySelector(".agent-message-slider");let distance=0;
              const step=()=>{distance=Math.min(400,distance+64);track.style.translate=-distance+"px";if(distance<400)requestAnimationFrame(step);};
              requestAnimationFrame(step);
            })()\`));
            const linearRate=visibleMotion(linear).speed;
            console.log('Frame-step calibration: '+JSON.stringify({linearRate}));
            assert.ok(linearRate<6,'A 64px/frame rAF reference must not gain a false double step from observer reordering: '+JSON.stringify({linearRate,samples:linear}));
            const stalled=await recordMotion(async()=>evaluate(\`(()=>{
              const track=document.querySelector(".agent-message-slider");let start,frames=0;
              const step=time=>{
                start??=time;const distance=Math.min(400,2*(time-start));track.style.translate=-distance+"px";
                window.__observeMotion?.();
                if(++frames===3){const end=performance.now()+75;while(performance.now()<end){}}
                if(distance<400)requestAnimationFrame(step);
              };requestAnimationFrame(step);
            })()\`));
            const stalledRate=visibleMotion(stalled).speed;
            console.log('Rendered-frame hitch calibration: '+JSON.stringify({stalledRate}));
            assert.ok(stalledRate<6,'A rendered 2px/ms reference must not attribute a stalled frame to the next short frame: '+JSON.stringify({stalledRate,samples:stalled}));
            // A preceding rAF callback can stall delivery while the compositor keeps linear motion.
            const hitched=await recordMotion(async()=>{},'hitch');
            assert.ok(hitched.every(sample=>Math.abs(sample.t-sample.frameTime)<.001),
              'Geometry must be captured in its animation frame, not a later task with a near-duplicate document clock');
            const legacyRate=Math.max(...hitched.slice(1).map((s,i)=>Math.max(0,Math.abs(s.legacyX-hitched[i].legacyX)-12)/Math.max(1,s.callbackTime-hitched[i].callbackTime)));
            console.log('Hitch calibration: '+JSON.stringify({legacyRate,visible:visibleMotion(hitched)}));
            assert.ok(visibleMotion(hitched).speed<6,'Frame-aligned visible motion must tolerate a bounded main-thread hitch: '+JSON.stringify(hitched.map(({slides,...timing})=>({...timing,slides:slides.map(({id,left,right,width})=>({id,left,right,width}))}))));
            const jumped=await recordMotion(async()=>{},'jump');
            const jumpRate=visibleMotion(jumped).speed;
            console.log('Visible jump negative control: '+JSON.stringify({jumpRate}));
            assert.ok(Math.abs(jumped[1].slides[0].left-jumped[0].slides[0].left-720)<1,'A same-frame update must not overwrite the baseline or erase the next-frame jump');
            assert.ok(jumpRate>=6,'A deliberate visible positional jump must still fail the unchanged motion limit');
            await frames();
            const initial=await firstLeft();
            await carouselKey('ArrowRight');await wait('document.querySelector(".agent-message-tile").getBoundingClientRect().left < '+(initial-100));
            await resting();assert.equal(await evaluate(viewport+'.scrollLeft'),0,'Embla transport uses transforms, not native horizontal scrolling');
            await carouselKey('ArrowLeft');await wait('Math.abs(document.querySelector(".agent-message-tile").getBoundingClientRect().left-'+initial+')<1');
            await carouselKey('End');await resting();
            assert.equal(await magnified(),'extra-4');
            assert.ok(await evaluate('(()=>{const r='+tile('extra-4')+'.getBoundingClientRect(),v='+viewport+'.getBoundingClientRect();return Math.abs(r.right-v.right)<1;})()'));
            await carouselKey('Home');await resting();
            const wheelPoint=await evaluate('(()=>{const r='+viewport+'.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+15};})()');
            await motion('horizontal wheel',async()=>{for(let i=0;i<3;i++){
              await command('Input.dispatchMouseEvent',{type:'mouseWheel',...wheelPoint,deltaX:120,deltaY:0});
              if(i===0)await evaluate('requestAnimationFrame(()=>{const end=performance.now()+75;while(performance.now()<end){}});void 0');
              await delay(25);
            }});
            await magnified();
            await wait('document.querySelector(".agent-message-tile").getBoundingClientRect().left < '+(initial-100));await resting();
            const beforeVertical=await firstLeft();
            await command('Input.dispatchMouseEvent',{type:'mouseWheel',...wheelPoint,deltaX:0,deltaY:180});
            await wait('scrollY>0');await resting();
            assert.ok(Math.abs((await firstLeft())-beforeVertical)<1,'Vertical wheel remains page scrolling');
            await evaluate('scrollTo(0,0)');await carouselKey('Home');await resting();
            await magnified();await carouselKey('ArrowRight');
            await wait('[...document.querySelectorAll(".agent-message-tile")].some(e=>e.getAnimations().some(a=>a.playState==="running"))');
            const interrupted=await evaluate('document.querySelector(".is-snapped").dataset.messageId');
            await motion('wheel during magnification',async()=>{for(let i=0;i<3;i++){await command('Input.dispatchMouseEvent',{type:'mouseWheel',...wheelPoint,deltaX:120,deltaY:0});await delay(25);}});
            assert.notEqual(await magnified(),interrupted,'Wheel input during width transition must advance native selection');
            await magnified();await carouselKey('Home');await magnified();
            await carouselKey('ArrowRight');
            await wait('[...document.querySelectorAll(".agent-message-tile")].some(e=>e.getAnimations().some(a=>a.playState==="running"))');
            const shortDrag=await evaluate('(()=>{const r='+card('approval')+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+8};})()');
            await motion('short drag during magnification',()=>mouseDrag(shortDrag,-20));
            assert.equal(await magnified(),'approval','A short interrupted drag keeps its native snap without a reinitialization jump');
            await carouselKey('Home');await magnified();
            const dragPoint=await evaluate('(()=>{const r='+card('extra-0')+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+8};})()');
            await motion('title drag',()=>mouseDrag(dragPoint,-300));
            await magnified();
            await wait('document.querySelector(".agent-message-tile").getBoundingClientRect().left < '+(initial-100));await resting();
            assert.equal(await evaluate('document.querySelector(".expanded")'),null,'Dragging a title must not expand it');
            assert.equal(await evaluate('window.__actions.statuses.length'),0);
            }
            if(scenario==='inline'){
            const dragPoint=await evaluate('(()=>{const r='+card('extra-0')+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+8};})()');
            await mouseDrag(dragPoint,-300);await magnified();
            assert.equal(await evaluate('document.querySelector(".expanded")'),null,'A preceding drag must not expand before inline interactions');
            assert.equal(await evaluate('window.__actions.statuses.length'),0);
            for(const id of ['reminder','extra-1','extra-4']){
              await visit(id);await toggle(id);
              await wait(tile(id)+'.classList.contains("expanded")');await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
              assert.ok(await evaluate(card(id)+'.querySelector(".message-from")!==null'),'Expanded cards restore their agent byline');
              assert.ok(await evaluate('(()=>{const r='+tile(id)+'.getBoundingClientRect(),v='+viewport+'.getBoundingClientRect();return Math.abs(r.width-v.width)<1&&Math.abs(r.left-v.left)<1&&Math.abs(r.right-v.right)<1;})()'),
                'First, middle and last expanded cards fill/align the real viewport');
              const positions=await evaluate('new Promise(resolve=>{const a=[];const tick=()=>{a.push('+tile(id)+'.getBoundingClientRect().left);if(a.length<12)requestAnimationFrame(tick);else resolve(a);};tick();})');
              assert.ok(Math.max(...positions)-Math.min(...positions)<1,'Expanded transport must not flap after settling');
              if(id==='extra-4'){
                window.setContentSize(640,780);await wait('innerWidth===640');await resting();
                await wait('Math.abs('+tile(id)+'.getBoundingClientRect().width-'+viewport+'.clientWidth)<1');
                assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
                window.setContentSize(1000,800);await wait('innerWidth===1000');await resting();
              }
              await toggle(id);await wait('!'+tile(id)+'.classList.contains("expanded")');await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
              assert.equal(await magnified(),id,'Collapse returns to the native active magnified card');
              assert.equal(await evaluate(card(id)+'.querySelector(".message-from")'),null);
            }
            }
            if(scenario==='structure'){
            await visit('extra-1');await toggle('extra-1');await wait(tile('extra-1')+'.classList.contains("expanded")');
            await evaluate('void(window.__actions.extras=window.__actions.extras.filter(m=>m.id!=="extra-1"))');
            await wait('!document.querySelector(".expanded")&&!'+tile('extra-1'));await resting();
            await visit('extra-2');await toggle('extra-2');await wait(tile('extra-2')+'.classList.contains("expanded")');
            await evaluate('void(window.__actions.extras=[...window.__actions.extras].reverse())');await resting();
            await wait('Math.abs('+tile('extra-2')+'.getBoundingClientRect().left-'+viewport+'.getBoundingClientRect().left)<1');
            assert.equal(await evaluate('document.activeElement.closest(".agent-message-tile")?.dataset.messageId'),'extra-2','Reordering preserves focus within the expanded card');
            await toggle('extra-2');await wait('!document.querySelector(".expanded")');await resting();
            await visit('reminder');await toggle('reminder');await wait(card('reminder')+'.querySelector(".markdown-body")');await resting();
            const selectionPoint=await evaluate('(()=>{const r='+card('reminder')+'.querySelector(".markdown-body p").getBoundingClientRect();return{x:r.left+3,y:r.top+8};})()');
            const selectionLeft=await firstLeft();await mouseDrag(selectionPoint,200);
            assert.ok(await evaluate('getSelection().toString().length>0'),'Expanded authored text remains selectable');
            assert.ok(Math.abs((await firstLeft())-selectionLeft)<1);
            assert.ok(await evaluate(tile('reminder')+'.classList.contains("expanded")'));
            await evaluate('getSelection().removeAllRanges()');await toggle('reminder');await wait('!document.querySelector(".expanded")');await resting();
            }
            if(scenario==='actions'){
            await carouselKey('End');await magnified();
            await evaluate('void(window.__actions.extras=[])');
            await wait('document.querySelectorAll(".agent-message-tile").length===2');
            assert.equal(await magnified(),'reminder','Removing the magnified compact card follows native reinitialization');
            assert.equal(await evaluate('document.querySelectorAll(".is-snapped").length'),2,'The official plugin can mark a whole contained group');
            assert.equal(await evaluate('document.querySelectorAll(".magnified").length'),1,'Only one member of a native snapped group magnifies');
            assert.equal(await evaluate('document.body.innerText.includes("Acknowledge")'),false);
            assert.ok(await evaluate('[...document.querySelectorAll(".header-controls")].every(e=>e.querySelectorAll(":scope > button,:scope > details > summary").length<=3)'));
            await wait(card('reminder')+'.classList.contains("overdue")');
            assert.equal(await evaluate('getComputedStyle('+card('reminder')+').borderLeftColor'),'rgb(196, 43, 28)');
            await menu('reminder');await click('Snooze');await wait('document.querySelector("dialog:modal")');
            assert.deepEqual(await evaluate('[...document.querySelectorAll("dialog .presets button")].map(b=>b.getAttribute("aria-label"))'),['10 minutes','1 hour','Tomorrow','Next week']);
            await key('Escape');await wait('!document.querySelector("dialog[open]")');
            assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'),'More card actions');
            await menu('reminder');await click('Snooze');await wait('document.querySelector("dialog:modal")');
            await evaluate('window.__actions.fail=true');await click('1 hour');
            await wait('document.querySelector("dialog [role=alert]")?.textContent==="Snooze failed"');
            await evaluate('window.__actions.fail=false;window.__actions.hold=true');await click('1 hour');
            await wait('document.querySelector("dialog button").disabled');
            await key('Escape');assert.equal(await evaluate('document.querySelector("dialog:modal")!==null'),true);
            await evaluate('window.__actions.release()');await wait('!document.querySelector("dialog[open]")');
            assert.ok(Math.abs(await evaluate('window.__actions.snoozes.at(-1).dueAt')-Math.floor(Date.now()/1000)-3600)<4);
            await evaluate('window.__actions.hold=false');
            await menu('reminder');await click('Snooze');await wait('document.querySelector("dialog:modal")');await click('Custom');
            await wait('document.querySelector("dialog input")===document.activeElement');
            await evaluate('(()=>{const i=document.querySelector("dialog input");i.value="tomorrow at 25:00";i.dispatchEvent(new Event("input",{bubbles:true}));})()');
            await wait('document.querySelector("dialog input").getAttribute("aria-invalid")==="true"');
            assert.equal(await evaluate('document.querySelector("dialog button[type=submit]").disabled'),true);
            await evaluate('(()=>{const i=document.querySelector("dialog input");i.value="in 45 minutes";i.dispatchEvent(new Event("input",{bubbles:true}));})()');
            await wait('document.querySelector("dialog time")');await evaluate('document.querySelector("dialog form").requestSubmit()');
            await wait('!document.querySelector("dialog[open]")');
            await menu('approval');
            await evaluate('(()=>{const i='+card('approval')+'.querySelector("input");i.value="Reviewer";i.dispatchEvent(new Event("input",{bubbles:true}));i.focus();i.setSelectionRange(4,4);})()');
            await key('Home');
            assert.equal(await evaluate('document.activeElement==='+card('approval')+'.querySelector("input")'),true);
            assert.equal(await evaluate(card('approval')+'.querySelector("input").selectionStart'),0);
            await key('End');
            assert.equal(await evaluate('document.activeElement==='+card('approval')+'.querySelector("input")'),true);
            assert.equal(await evaluate(card('approval')+'.querySelector("input").selectionStart'),8);
            for(const name of ['ArrowUp','ArrowDown']){
              await key(name);
              assert.equal(await evaluate('document.activeElement==='+card('approval')+'.querySelector("input")'),true);
              assert.equal(await evaluate(card('approval')+'.querySelector("input").value'),'Reviewer');
            }
            await key('Escape');await wait('!document.querySelector("[role=menu]:popover-open")');
            assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'),'More card actions');
            await menu('approval');
            await click('Record approved');await wait('window.__actions.decisions.length===1');
            assert.equal(await evaluate('window.__actions.approval.status'),'open','A communication decision never closes a message or authorizes execution');
            await evaluate(card('reminder')+'.querySelector(".message-title").focus()');await key('Space');
            await wait('document.querySelector(".agent-message-tile.expanded")');
            assert.equal(await evaluate(card('reminder')+'.querySelector(".markdown-body strong").textContent'),'Authored reminder');
            await evaluate(card('reminder')+'.querySelector(".message-title").focus()');await key('Space');
            await wait('!document.querySelector(".agent-message-tile.expanded")');
            await evaluate(card('reminder')+'.querySelector("[aria-label=\\\\"Close card\\\\"]").click()');
            await wait('!document.querySelector(".agent-message-slider [data-agent-message-id=reminder]")&&document.querySelector(".history")');
            assert.equal(await evaluate('document.querySelector(".history time").textContent'),'Closed');
            await menu('reminder');await click('Reopen');
            await wait('document.querySelector(".agent-message-slider [data-agent-message-id=reminder]")&&!document.querySelector(".history")');
            await command('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
            await frames();
            await evaluate(card('reminder')+'.querySelector(".message-title").click()');await frames();
            assert.equal(await evaluate('document.getAnimations().some(a=>a.playState==="running")'),false);
            await carouselKey('End');await frames();
            assert.ok(await evaluate('(()=>{const r='+tile('approval')+'.getBoundingClientRect(),v='+viewport+'.getBoundingClientRect();return Math.abs(r.right-v.right)<1;})()'),
              'Reduced-motion keyboard navigation reaches its final snap without animation');
            }
            const ids=await evaluate('[...document.querySelectorAll("[id]")].map(e=>e.id)');
            assert.equal(new Set(ids).size,ids.length);
            console.log('Embla interaction assertions completed; closing native fixture');
            window.webContents.debugger.detach();
            const closed=once(window,'closed'),destroyed=once(window.webContents,'destroyed');window.close();await Promise.all([closed,destroyed]);
            console.log('Embla native fixture completed and destroyed');app.exit(0);
          }catch(error){console.error(error);window.destroy();app.exit(1);}
        });
      `);
      const { stdout } = await promisify(execFile)(executable, [script], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '' }, timeout: 45000 });
      if (!stdout.includes('Embla interaction assertions completed; closing native fixture')) throw new Error('Native assertions did not complete: '+stdout);
      if (!stdout.includes('Embla native fixture completed and destroyed')) throw new Error('Native fixture did not complete: '+stdout);
      console.info(stdout.trim());
    } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
}

for (const scenario of scenarios) {
  it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)(
    scenario.name, () => runNativeScenario(scenario.id), 80000,
  );
}
