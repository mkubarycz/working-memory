import { it } from 'vitest';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const scenarios = [
  { id: 'live-viewport', name: 'completes directional shrink when the live viewport narrows below compact width' },
  { id: 'outward', name: 'closes details on outward horizontal intent while honoring exact native boundary clamps' },
  { id: 'remove-opening', name: 'cancels navigation when its expanded message disappears during the opening wait' },
  { id: 'handoff-boundary', name: 'keeps a still-held mouse native when contraction reaches a new boundary and the user reverses' },
  { id: 'flick-opening', name: 'delivers remaining genuine precise input after opening and shrink with native completion' },
  { id: 'short-row', name: 'closes into all-visible short rows and clamps pinned shrink to legal native bounds' },
  { id: 'touch', name: 'preserves genuine native touch dragging without routing it through the mouse handoff' },
  { id: 'handoff-cleanup', name: 'releases held mouse handoffs on cancel, blur and component destruction without losing new input' },
  { id: 'opening-input', name: 'preserves clicks, reading and reversal or navigation arriving during disclosure' },
  { id: 'handoff', name: 'continues first finite wheel and fast or held native drags after shrinking' },
  { id: 'flick-open', name: 'continues genuine precise flicks after pinned shrink in both directions' },
  { id: 'sequence', name: 'pins real article edges through resize-corrected shrink before available native navigation' },
  { id: 'flick-boundary', name: 'finishes a precise flick at the native edge and preserves ordinary snap correction' },
  { id: 'flick', name: 'finishes precise native trackpad-like flicks beyond one viewport in both directions and accepts reverse input' },
  { id: 'response', name: 'tracks actual native progress through far selection, partial drag, reversal and stationary frames' },
  { id: 'layout', name: 'keeps fixed layout and bounded painted cards through end disclosure, sizing and independent carousel lifetimes' },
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
    // Replay the package's published pixel trace through supported Electron native input fields.
    const recordsFlick = scenario === 'flick' || scenario === 'flick-boundary' || scenario === 'flick-open' || scenario === 'flick-opening';
    const recorded = recordsFlick ? JSON.parse(await readFile(new URL('../node_modules/wheel-gestures/src/test/fixtures/swipe-left-trackpad.json', import.meta.url), 'utf8')).wheelEvents as { deltaX: number; timeStamp: number }[] : [];
    const flickTrace = recorded.map((event, index) => ({ delta: Math.abs(event.deltaX), delay: index ? event.timeStamp - recorded[index - 1].timeStamp : 0 }));
    const fixture = `<script>
      import AgentMessageCallouts from '/src/renderer/documents/AgentMessageCallouts.svelte';
      import AgentMessageCard from '/src/renderer/documents/AgentMessageCard.svelte';
      import WheelGestures from 'wheel-gestures';
      import '/src/renderer/style.css';
      document.addEventListener('emblaInit',event=>{
        const root=event.detail.rootNode(),snapshot=()=>{
          root.dataset.nativeProgress=String(event.detail.scrollProgress());
          root.dataset.nativeSnaps=JSON.stringify(event.detail.scrollSnapList());
          root.dataset.nativeSelected=String(event.detail.selectedScrollSnap());
        };snapshot();
        if(${['live-viewport','sequence','outward','handoff','handoff-boundary','handoff-cleanup','opening-input','remove-opening','short-row','touch'].includes(scenario)}){
          window.__nativeApi=event.detail;window.__reInits=0;window.__resizes=0;
          event.detail.on('reInit',()=>window.__reInits++).on('resize',()=>window.__resizes++);
        }
        if(${['handoff','handoff-boundary','handoff-cleanup','opening-input'].includes(scenario)}){
          window.__syntheticDowns=0;window.__nativeMoves=[];window.__blurEvents=0;
          document.addEventListener('mousedown',event=>{if(root.contains(event.target)&&!event.isTrusted)window.__syntheticDowns++;},true);
          document.addEventListener('mousemove',event=>window.__nativeMoves.push(event.isTrusted),true);
          window.addEventListener('blur',()=>window.__blurEvents++);
        }
        if(${recordsFlick}){
          const api=event.detail;
          window.__wheelPackets=[];
          window.__nativeGestures=[];
          window.__nativeApi=event.detail;
          if(${scenario === 'flick'}){
            // Native boundary release can precede the wheel source's adaptive quiet timeout.
            const observer=WheelGestures({preventWheelAction:false,reverseSign:[true,true,false]});
            window.__wheelSourcePhase={ending:true,at:performance.now()};
            observer.on('wheel',state=>{window.__wheelSourcePhase={ending:state.isEnding,momentum:state.isMomentum,at:performance.now()};});
            observer.observe(root);
          }
          const openingProbe=${scenario === 'flick-opening'},packetIds=new WeakMap();
          const observeReady=()=>{
            const evidence=window.__opening;if(!evidence||evidence.ready)return;
            if(root.classList.contains('shrinking-details')){evidence.seenShrink=true;return;}
            if(!evidence.seenShrink||root.querySelector('.expanded'))return;
            const slots=api.slideNodes().map(node=>node.getBoundingClientRect()),available=root.clientWidth;
            if(slots.some(slot=>Math.abs(slot.width-Math.min(240,available))>=.5))return;
            const range=slots.at(-1).right-slots[0].left-available,snaps=api.scrollSnapList();
            const error=Math.max(...slots.map((slot,index)=>{
              const offset=slot.left-slots[0].left-(evidence.align==='end'?available-slot.width:0);
              const expected=index===0?0:index===slots.length-1?1:Math.max(0,Math.min(range,offset))/range;
              return Math.abs(snaps[index]-expected)*range;
            }));
            if(error<1)evidence.ready={at:performance.now(),origin:'DOM compact marker observation after native measurement',
              firstLeft:position(),progress:api.scrollProgress(),selected:api.selectedScrollSnap(),snaps,range,measurementError:error};
          };
          if(openingProbe){
            const delivered=event=>{
              const evidence=window.__opening,id=packetIds.get(event);
              if(evidence&&id!==undefined)evidence.delivered.push({ordinal:id,x:event.deltaX,y:event.deltaY,trusted:event.isTrusted});
            };
            root.addEventListener('wheel',delivered);
            event.detail.on('reInit',()=>{
              root.removeEventListener('wheel',delivered);root.addEventListener('wheel',delivered);
              const evidence=window.__opening;
              if(evidence)evidence.reinits.push({at:performance.now(),shrinking:root.classList.contains('shrinking-details'),
                compact:api.slideNodes().every(node=>Math.abs(node.getBoundingClientRect().width-Math.min(240,root.clientWidth))<.5),seenShrink:evidence.seenShrink});
            });
            new MutationObserver(observeReady).observe(root,{attributes:true,attributeFilter:['class'],childList:true,subtree:true});
          }
          let gesture=null;
          const position=()=>root.querySelector('.agent-message').getBoundingClientRect().left;
          const update=()=>{
            if(!gesture)return;
            const left=position();gesture.minLeft=Math.min(gesture.minLeft,left);gesture.maxLeft=Math.max(gesture.maxLeft,left);
          };
          event.detail.on('pointerDown',api=>{
            if(gesture)throw new Error('Native pointer phases must not overlap');
            const left=position();
            gesture={startLeft:left,minLeft:left,maxLeft:left,startProgress:api.scrollProgress(),start:performance.now()};
            window.__nativeGestures.push(gesture);
          }).on('scroll',update).on('pointerUp',api=>{
            if(!gesture)throw new Error('Native pointer release requires a matching start');
            update();Object.assign(gesture,{end:performance.now(),endProgress:api.scrollProgress()});gesture=null;
          });
          document.addEventListener('wheel',event=>{
            if(!root.contains(event.target))return;
            const packet={x:event.deltaX,y:event.deltaY,mode:event.deltaMode,trusted:event.isTrusted,t:event.timeStamp,wheelDragging:root.classList.contains('is-wheel-dragging')};
            window.__wheelPackets.push(packet);
            const evidence=openingProbe&&window.__opening;
            if(evidence){
              const ordinal=evidence.packets.length+1;packetIds.set(event,ordinal);
              evidence.packets.push({...packet,ordinal,at:performance.now(),shrinking:root.classList.contains('shrinking-details')});
            }
          },true);
        }
        window.__transportMoving=false;
        event.detail.on('scroll',()=>{snapshot();window.__transportMoving=true;queueMicrotask(()=>window.__observeMotion?.());});
        event.detail.on('reInit',()=>{snapshot();window.__transportMoving=false;});
        event.detail.on('resize',()=>{snapshot();queueMicrotask(()=>window.__observeMotion?.('resize'));});
        event.detail.on('settle',()=>queueMicrotask(()=>{window.__transportMoving=false;}));
        event.detail.on('select',()=>{
          snapshot();
          const atSnap=event.detail.scrollProgress()===event.detail.scrollSnapList()[event.detail.selectedScrollSnap()];
          if(atSnap||matchMedia('(prefers-reduced-motion: reduce)').matches)queueMicrotask(()=>{window.__transportMoving=false;});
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
        extras:Array.from({length:${recordsFlick ? 17 : 5}},(_,i)=>({id:'extra-'+i,agentId:'agent',agentName:'Other Agent',
          title:'Ordinary message '+i,description:'Useful ordinary preview '+i,recommendedAction:'',category:'completion',
          status:'open',severity:'info',attention:false,topics:['topic'],relations:[],createdAt:1,updatedAt:1})),
        snoozes:[],statuses:[],decisions:[],fail:false,hold:false,release:null,secondary:false,showCarousel:true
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
      {#if state.showCarousel}<AgentMessageCallouts agentMessages={[state.message,state.approval,...state.extras]} onSetAgentMessageStatus={status}
        onSnooze={snooze} onRecordDecision={decide}/>{/if}
      {#if state.message.status==='resolved'}
        <section class="history" aria-label="Message history"><AgentMessageCard message={state.message} onSetStatus={status}/></section>
      {/if}
    </main>
    {#if state.secondary}
      <aside class="secondary"><AgentMessageCallouts
        agentMessages={state.extras.slice(0,3).map(message=>({...message,id:'secondary-'+message.id}))}
        onSetAgentMessageStatus={(id,status)=>state.statuses.push({id,status})}/></aside>
    {/if}
    <div style="height:1000px" aria-hidden="true"></div>
    <style>:global(body){overflow:auto;}main{max-width:900px;margin:12px auto;padding:0 8px;}.secondary{max-width:600px;margin:12px auto;padding:0 8px;}</style>`;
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
        const flickTrace=${JSON.stringify(flickTrace)};
        app.setPath('userData',${JSON.stringify(join(directory,'profile'))});
        app.whenReady().then(async()=>{
          const window=new BrowserWindow({show:false,width:1000,height:800,useContentSize:true,webPreferences:{offscreen:true,backgroundThrottling:false}});
          window.webContents.on('console-message',event=>{if(event.level==='error')console.error(event.message);});
          async function closeFixture(){
            if(window.isDestroyed())return;
            if(window.webContents.debugger.isAttached())window.webContents.debugger.detach();
            const closed=once(window,'closed'),destroyed=once(window.webContents,'destroyed');
            window.close();await Promise.all([closed,destroyed]);
          }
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
          const firstLeft=()=>evaluate('document.querySelector(".agent-message-tile .agent-message").getBoundingClientRect().left');
          const resting=()=>wait('!window.__transportMoving&&new Promise(resolve=>{const a=[];const sample=()=>{a.push(document.querySelector(".agent-message-tile .agent-message").getBoundingClientRect().left);if(a.length<8)requestAnimationFrame(sample);else resolve(Math.max(...a)-Math.min(...a)<.5);};sample();})');
          const carouselKey=async name=>{await evaluate(viewport+'.focus()');await key(name);};
          async function settledScale(){
            await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
            const snapshot=await evaluate('(()=>{const root='+viewport+',tiles=[...root.querySelectorAll(".agent-message-tile")];return{available:root.clientWidth,progress:Number(root.dataset.nativeProgress),snaps:JSON.parse(root.dataset.nativeSnaps),reduced:matchMedia("(prefers-reduced-motion: reduce)").matches,slides:tiles.map(e=>{const card=e.querySelector(".agent-message"),r=card.getBoundingClientRect(),transform=getComputedStyle(card).transform;return{id:e.dataset.messageId,width:r.width,height:r.height,layoutWidth:card.offsetWidth,layoutHeight:card.offsetHeight,scale:transform==="none"?1:new DOMMatrixReadOnly(transform).a,expanded:e.classList.contains("expanded")};}),active:tiles.find(e=>e.classList.contains("is-snapped")).dataset.messageId};})()');
            assertScales([snapshot]);
            assert.ok(snapshot.slides.every(slide=>Math.abs(slide.layoutWidth-Math.min(240,snapshot.available))<1),JSON.stringify(snapshot));
            return snapshot.active;
          }
          function assertScales(samples){
            for(const sample of samples){
              const interval=sample.snaps.find(snap=>snap>0)??1;
              sample.slides.forEach((slide,index)=>{
                const snap=sample.snaps.length===1?sample.snaps[0]:sample.snaps[index];
                const expected=sample.reduced||slide.expanded?1:1-.06*Math.min(1,Math.abs(snap-sample.progress)/interval);
                assert.ok(Math.abs(slide.scale-expected)<.00001,'Painted emphasis must match the SAME actual native progress: '+JSON.stringify({slide,expected,progress:sample.progress}));
                assert.ok(Math.abs(slide.width-slide.layoutWidth*slide.scale)<1&&Math.abs(slide.height-slide.layoutHeight*slide.scale)<1,'Measure actual painted width AND height, not slot sizes');
              });
            }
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
          function nativeMotionCoupling(samples,range){
            let rawRate=0,unexpectedRate=0,couplingError=0,untrackedSteps=0,worstStep=null;
            for(let i=1;i<samples.length;i++){
              const before=samples[i-1],after=samples[i],edges=before.slides.flatMap(slide=>['left','right'].map(edge=>({id:slide.id,edge})))
                .filter(({id,edge})=>[before,after].every(sample=>{
                  const slide=sample.slides.find(value=>value.id===id);
                  return slide[edge]>=sample.viewport.left&&slide[edge]<=sample.viewport.right&&slide.bottom>sample.viewport.top&&slide.top<sample.viewport.bottom;
                }));
              if(!edges.length)untrackedSteps++;
              for(const {id,edge} of edges){
                const a=before.slides.find(slide=>slide.id===id),b=after.slides.find(slide=>slide.id===id);
                const delta=b[edge]-a[edge],nativeDelta=-(after.progress-before.progress)*range;
                const expected=nativeDelta+(edge==='right'?b.layoutWidth*b.scale-a.layoutWidth*a.scale:0);
                const error=Math.abs(delta-expected),dt=Math.max(1,after.t-before.t);
                const rate=Math.max(0,Math.abs(delta)-12)/dt;
                rawRate=Math.max(rawRate,rate);unexpectedRate=Math.max(unexpectedRate,Math.max(0,error-12)/dt);
                if(error>couplingError){
                  couplingError=error;
                  const timing=sample=>({t:sample.t,frameTime:sample.frameTime,rafTime:sample.rafTime,renderPhase:sample.renderPhase,wallTime:sample.wallTime,rendered:sample.rendered,progress:sample.progress});
                  worstStep={id,edge,delta,nativeDelta,expected,error,rawRate:rate,before:timing(before),after:timing(after)};
                }
              }
            }
            return{rawRate,unexpectedRate,couplingError,untrackedSteps,worstStep};
          }
          async function recordMotion(action,control='input'){
            await evaluate(\`(()=>{let started,startFailed;window.__motionStarted=new Promise((resolve,reject)=>{started=resolve;startFailed=reject;});window.__motion=new Promise((resolve,reject)=>{
              const samples=[],start=performance.now(),track=document.querySelector(".agent-message-slider");
              const observeRender=['input','jump'].includes(\${JSON.stringify(control)});
              const nativeRaf=window.requestAnimationFrame;let activeFrame=null;
              window.requestAnimationFrame=callback=>nativeRaf.call(window,time=>{
                activeFrame=time;
                try{callback(time);}finally{queueMicrotask(()=>{activeFrame=null;});}
              });
              window.__motionActionDone=false;
              const animation=\${JSON.stringify(control)}==='hitch'?track.animate([{translate:'0px'},{translate:'-240px'}],{duration:200,easing:'linear',fill:'forwards'}):null;
              let attempts=0,finished=false,baselineFrozen=false;
              const finish=error=>{
                if(finished)return;finished=true;clearTimeout(deadline);
                window.requestAnimationFrame=nativeRaf;
                if(error)error.message+=' '+JSON.stringify({elapsed:performance.now()-start,inputDone:window.__motionActionDone,moving:window.__transportMoving,
                  packets:window.__wheelPackets?.length,gestures:window.__nativeGestures?.slice(-4),
                  animations:document.getAnimations().map(animation=>({state:animation.playState,time:animation.currentTime})),
                  tail:samples.slice(-10).map(sample=>({t:sample.t,wallTime:sample.wallTime,progress:sample.progress,selected:sample.selected,
                    shrinking:sample.shrinking,reInits:sample.reInits,wheelDragging:sample.wheelDragging,dragging:sample.dragging,left:sample.slides[0]?.left}))});
                window.__observeMotion=null;
                animation?.cancel();track.style.translate='';
                if(error){if(!samples.length)startFailed(error);reject(error);}
                else resolve(samples);
              };
              const deadline=setTimeout(()=>finish(new Error('Motion probe exceeded 5000ms with '+samples.length+' distinct rendered frames')),5000);
              const read=(frameTime,callbackTime,legacyX)=>{
                const root=document.querySelector(".agent-message-viewport"),viewport=root.getBoundingClientRect();
                const slides=[...root.querySelectorAll(".agent-message-tile")].map(e=>{const card=e.querySelector(".agent-message"),r=card.getBoundingClientRect(),slot=e.getBoundingClientRect(),transform=getComputedStyle(card).transform;return{id:e.dataset.messageId,left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height,layoutWidth:card.offsetWidth,layoutHeight:card.offsetHeight,scale:transform==="none"?1:new DOMMatrixReadOnly(transform).a,slotLeft:slot.left,slotRight:slot.right,expanded:e.classList.contains("expanded")};});
                return{t:document.timeline.currentTime,frameTime,rafTime:activeFrame,callbackTime,wallTime:performance.now(),legacyX,
                  animationTime:animation?.currentTime,animationStart:animation?.startTime,animationPending:animation?.pending,
                  translate:animation?getComputedStyle(track).translate:undefined,
                  viewport:{left:Math.max(0,viewport.left),right:Math.min(innerWidth,viewport.right),top:Math.max(0,viewport.top),bottom:Math.min(innerHeight,viewport.bottom)},slides,
                  progress:Number(root.dataset.nativeProgress),snaps:JSON.parse(root.dataset.nativeSnaps),selected:Number(root.dataset.nativeSelected),reduced:matchMedia("(prefers-reduced-motion: reduce)").matches,
                  wheelDragging:root.classList.contains("is-wheel-dragging"),dragging:root.classList.contains("is-dragging"),
                  shrinking:root.classList.contains("shrinking-details"),reInits:window.__reInits,resizes:window.__resizes,
                  active:[...root.querySelectorAll(".is-snapped")].map(e=>e.dataset.messageId).join(",")};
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
              const capture=(frameTime,callbackTime,legacyX,rendered=false,renderPhase='raf')=>{
                const observation={...read(frameTime,callbackTime,legacyX),rendered,renderPhase},first=!samples.length;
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
              window.__observeMotion=observeRender?(phase='scroll')=>{
                // Native scroll can render synchronously in an input task, before a frame is presented.
                const frame=phase==='resize'?document.timeline.currentTime:activeFrame;
                if(finished||frame===null)return;
                try{capture(frame,performance.now(),undefined,true,phase);}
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
                const callbackTime=performance.now(),legacyX=\${JSON.stringify(control)}==='hitch'?document.querySelector(".agent-message-tile .agent-message").getBoundingClientRect().left:undefined;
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
          function visualLayout(samples,gesture){
            assertScales(samples);
            const errors=samples.flatMap(sample=>sample.slides.slice(1).map((slide,i)=>{
              const before=sample.slides[i],paintedGap=slide.left-before.right,layoutGap=slide.slotLeft-before.slotRight;
              assert.ok(paintedGap>=-1,'Painted cards must not overlap: '+gesture);
              return Math.max(Math.abs(layoutGap-10),Math.abs(paintedGap-(layoutGap+before.layoutWidth-before.width)));
            }));
            const layoutError=Math.max(...errors);
            assert.ok(layoutError<1,'Fixed native spacing and scale-derived painted gaps must agree: '+JSON.stringify({gesture,layoutError,samples}));
            return layoutError;
          }
          async function motion(gesture,action){
            const samples=await recordMotion(action);
            const {speed,landmarks}=visibleMotion(samples),layoutError=visualLayout(samples,gesture);
            assert.ok(speed<6,'Native '+gesture+' must not turn a width change into a positional jump: '+JSON.stringify({speed,landmarks,samples}));
            const tail=samples.slice(-10);
            assert.ok(landmarks.every(({id,edge})=>{
              const positions=tail.map(sample=>sample.slides.find(slide=>slide.id===id)[edge]);
              return Math.max(...positions)-Math.min(...positions)<1;
            }),'Transport must settle without flapping');
            assert.equal(new Set(tail.map(s=>s.active)).size,1,'Native selection must remain stable after settling');
            console.log('Embla native motion: '+JSON.stringify({gesture,maxNormalizedStep:speed,layoutError,landmarks,active:tail.at(-1).active}));
            return samples;
          }
          async function visit(id){
            await wait('document.getAnimations().every(a=>a.playState==="finished")');
            await wait(viewport+'.getAttribute("aria-busy")==="false"');
            await carouselKey('Home');await resting();
            for(let i=0;i<8;i++){
              const inside=await evaluate('(()=>{const r='+card(id)+'.getBoundingClientRect(),v='+viewport+'.getBoundingClientRect();return r.left>=v.left-1&&r.right<=v.right+1;})()');
              if(inside){await resting();return;}
              await key('ArrowRight');await resting();
            }
            throw new Error('Carousel could not reveal '+id+': '+await evaluate('JSON.stringify({left:document.querySelector(".agent-message-tile .agent-message").getBoundingClientRect().left,viewport:'+viewport+'.getBoundingClientRect().toJSON(),scrollLeft:'+viewport+'.scrollLeft,focused:document.activeElement?.outerHTML,expanded:document.querySelector(".expanded")?.dataset.messageId})'));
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
          async function preciseFlick(direction){
            const point=await evaluate('(()=>{const r='+viewport+'.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+15};})()');
            const started=performance.now();let scheduled=started;
            for(const packet of flickTrace){
              scheduled+=packet.delay;
              const remaining=scheduled-performance.now();
              if(remaining>0)await delay(remaining);
              window.webContents.sendInputEvent({type:'mouseWheel',...point,deltaX:-direction*packet.delta,deltaY:0,
                wheelTicksX:0,wheelTicksY:0,hasPreciseScrollingDeltas:true,canScroll:true});
            }
            console.log('Precise native replay timing: '+JSON.stringify({direction,packets:flickTrace.length,intendedSpan:scheduled-started,elapsed:performance.now()-started}));
          }
          async function completedFlick(direction){
            if(scenario==='flick'){
              const phase=await evaluate('window.__wheelSourcePhase');
              await wait('window.__wheelSourcePhase.ending');
              console.log('Independent native flick source readiness: '+JSON.stringify({direction,phase,ready:await evaluate('window.__wheelSourcePhase')}));
            }
            await evaluate('window.__wheelPackets=[];window.__nativeGestures=[]');
            const samples=await recordMotion(()=>preciseFlick(direction));
            const packets=await evaluate('window.__wheelPackets');
            const first=samples[0],last=samples.at(-1),available=first.viewport.right-first.viewport.left;
            const range=last.slides.at(-1).slotRight-last.slides[0].slotLeft-available;
            const travel=(first.slides[0].left-last.slides[0].left)*direction;
            const gestures=await evaluate('window.__nativeGestures');
            assert.ok(gestures.length>0&&gestures.every((gesture,i)=>Number.isFinite(gesture.start)&&Number.isFinite(gesture.end)&&gesture.end>=gesture.start&&(!i||gesture.start>=gestures[i-1].end)),'Every native pointer phase must release in order: '+JSON.stringify({direction,gestures,packets:packets.length,pixels:packets.reduce((sum,packet)=>sum+Math.abs(packet.x),0),first,last,sourcePhase:scenario==='flick'?await evaluate('window.__wheelSourcePhase'):undefined}));
            const dragged=Math.max(...gestures.map(gesture=>direction===1?gesture.startLeft-gesture.minLeft:gesture.maxLeft-gesture.startLeft));
            assert.ok(range>available*3,'Flick regression needs a real range beyond the plugin one-viewport ceiling');
            assert.ok(packets.length>0&&packets.every(packet=>packet.mode===0&&packet.trusted&&packet.x*direction>0),'Observe actual trusted native precise pixel wheel packets: '+JSON.stringify(packets.slice(0,4)));
            assert.equal(packets.reduce((sum,packet)=>sum+Math.abs(packet.x),0),flickTrace.reduce((sum,packet)=>sum+packet.delta,0),'Native packet coalescing must preserve the complete source pixel budget');
            const peak=Math.max(...packets.map(packet=>Math.abs(packet.x)));
            assert.ok(peak>Math.abs(packets[0].x)&&Math.abs(packets.at(-1).x)<peak,'Native input must contain an accelerating burst and a decaying tail');
            assert.ok(packets.every((packet,i)=>Number.isFinite(packet.t)&&(!i||packet.t>=packets[i-1].t)),'Observed native packet times must be finite and ordered');
            const release=gestures.at(-1),netAfterRelease=(last.progress-release.endProgress)*range*direction;
            const expandedStart=first.slides.some(slide=>slide.expanded),nativeTravel=(last.progress-gestures[0].startProgress)*range*direction;
            console.log('Precise native flick: '+JSON.stringify({direction,expandedStart,packets:packets.length,inputPixels:packets.reduce((n,p)=>n+Math.abs(p.x),0),range,available,dragged,travel,nativeTravel,netAfterRelease,selected:last.selected,gestures,tailEnd:packets.at(-1).t}));
            if(expandedStart){
              assert.ok(dragged>1&&nativeTravel>1&&packets.some(packet=>packet.wheelDragging),'Input remaining after shrink must reach native wheel transport and continue in its requested direction: '+JSON.stringify({dragged,nativeTravel,gestures}));
            }else{
              assert.ok(dragged>available+Math.min(240,available),'ONE active native gesture must pass the one-viewport ceiling by at least another compact card, not sum several clipped gestures: '+JSON.stringify({dragged,available,travel,gestures}));
              assert.ok(travel>available+1,'A vigorous native flick must traverse beyond one viewport, not be clipped or snap back: '+JSON.stringify({travel,available,netAfterRelease,selected:last.selected}));
              const coupling=nativeMotionCoupling(samples,range);
              assert.ok(coupling.couplingError<1&&coupling.unexpectedRate<6,'Fast native flick geometry must follow actual native progress without an extra jump: '+JSON.stringify(coupling));
            }
            assert.ok(Math.abs(last.snaps[last.selected]-last.progress)*range<1,'Flick must finish at its selected settled native snap');
            assert.ok(!last.wheelDragging&&!last.dragging&&!await evaluate('window.__transportMoving'),'Flick completion must release native and synthetic dragging');
            assert.ok(samples.slice(-10).every(sample=>Math.abs(sample.progress-last.progress)*range<1),'Final native snap must be stable');
            visualLayout(samples,'precise native flick');
            return last;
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
            assert.equal(await settledScale(),'reminder');
            const compactGeometry=await evaluate('[...document.querySelectorAll(".agent-message-tile")].map(e=>{const c=e.querySelector(".agent-message"),r=c.getBoundingClientRect();return{id:e.dataset.messageId,width:r.width,height:r.height,layoutWidth:c.offsetWidth,layoutHeight:c.offsetHeight,byline:!!e.querySelector(".message-from")};})');
            console.log('Embla compact geometry: '+JSON.stringify(compactGeometry));
            assert.ok(compactGeometry.every(e=>e.layoutWidth===240&&e.height<=112.5+.5&&!e.byline&&e.width>=240*.94-1&&e.width<=240+1));
            assert.ok(Math.max(...compactGeometry.map(e=>e.layoutHeight))-Math.min(...compactGeometry.map(e=>e.layoutHeight))<1,'Natural compact layout heights stay equal while painted scaling is measured separately');
            assert.ok(await evaluate('[...document.querySelectorAll(".agent-message footer")].every(f=>!f.querySelector(".message-from")&&f.innerText.trim()===f.querySelector("time").innerText.trim())'));
            if(scenario==='live-viewport'){
              await toggle('reminder');
              await wait('document.getAnimations().every(animation=>animation.playState==="finished")');await resting();
              await carouselKey('ArrowRight');
              await wait(viewport+'.classList.contains("shrinking-details")&&'+tile('reminder')+'.getAnimations().some(animation=>animation.playState==="running")&&'+tile('reminder')+'.getBoundingClientRect().width>240.5');
              const before=await evaluate('({available:'+viewport+'.clientWidth,width:'+tile('reminder')+'.getBoundingClientRect().width,busy:!!document.querySelector(".header-controls[aria-busy=true]")})');
              assert.ok(before.available>240&&before.width>240.5&&before.busy,'Resize during an actual directional width animation before compact readiness: '+JSON.stringify(before));
              window.setContentSize(220,800);await wait('innerWidth===220');
              await wait('document.getAnimations().every(animation=>animation.playState==="finished")&&window.__nativeApi.slideNodes().every(node=>Math.abs(node.getBoundingClientRect().width-Math.min(240,'+viewport+'.clientWidth))<.5)');
              await resting();
              const compact=await evaluate('(()=>{const root='+viewport+';return{available:root.clientWidth,widths:window.__nativeApi.slideNodes().map(node=>node.getBoundingClientRect().width),selected:Number(root.dataset.nativeSelected),progress:Number(root.dataset.nativeProgress),snaps:JSON.parse(root.dataset.nativeSnaps),shrinking:root.classList.contains("shrinking-details"),expanded:!!root.querySelector(".expanded"),dragging:root.classList.contains("is-dragging"),wheelDragging:root.classList.contains("is-wheel-dragging"),busy:!!root.querySelector(".header-controls[aria-busy=true]"),actionsRestored:[...root.querySelectorAll(".header-controls > button")].every(button=>!button.disabled),menuRestored:[...root.querySelectorAll(".header-controls > details")].every(menu=>!menu.inert&&menu.querySelector("summary").getAttribute("aria-disabled")==="false")};})()');
              console.log('Live viewport shrink readiness: '+JSON.stringify({before,compact}));
              assert.ok(compact.available>0&&compact.available<240&&compact.widths.every(width=>Math.abs(width-compact.available)<.5),'Measure every compact slot against the actual narrowed viewport: '+JSON.stringify(compact));
              assert.ok(!compact.shrinking&&!compact.expanded&&!compact.dragging&&!compact.wheelDragging&&!compact.busy&&compact.actionsRestored&&compact.menuRestored,'Live compact measurement must release queued navigation and restore actions: '+JSON.stringify(compact));
              assert.equal(compact.selected,1,'The original native Right request completes after live compact readiness');
              assert.ok(Math.abs(compact.progress-compact.snaps[compact.selected])<.0001);
              await carouselKey('ArrowRight');
              assert.equal(await settledScale(),'extra-0','Subsequent ordinary native Right remains usable without toggling or remounting');
              const after=await evaluate('({selected:Number('+viewport+'.dataset.nativeSelected),progress:Number('+viewport+'.dataset.nativeProgress),snaps:JSON.parse('+viewport+'.dataset.nativeSnaps),dragging:'+viewport+'.classList.contains("is-dragging"),wheelDragging:'+viewport+'.classList.contains("is-wheel-dragging"),shrinking:'+viewport+'.classList.contains("shrinking-details"),busy:!!document.querySelector(".header-controls[aria-busy=true]")})');
              assert.equal(after.selected,2);
              assert.ok(!after.dragging&&!after.wheelDragging&&!after.shrinking&&!after.busy&&Math.abs(after.progress-after.snaps[after.selected])<.0001,'Subsequent native navigation settles and releases cleanly: '+JSON.stringify(after));
            }
            if(scenario==='outward'){
              for(const [id,index,direction] of [['reminder',0,-1],['extra-4',6,1]]){
                for(const mode of ['key','wheel','drag']){
                  await evaluate('window.__nativeApi.scrollTo('+index+',true)');await resting();await toggle(id);
                  await wait('document.getAnimations().every(animation=>animation.playState==="finished")');await resting();
                  const samples=await recordMotion(async()=>{
                    if(mode==='key')await carouselKey(direction===1?'ArrowRight':'ArrowLeft');
                    else{
                      const point=await evaluate('(()=>{const r='+card(id)+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+8};})()');
                      if(mode==='wheel')window.webContents.sendInputEvent({type:'mouseWheel',...point,deltaX:-direction*120,deltaY:0,wheelTicksX:-direction,hasPreciseScrollingDeltas:false,canScroll:true});
                      else{
                        await command('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',buttons:1,clickCount:1});
                        await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x-direction*80,y:point.y,button:'left',buttons:1});
                        await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x-direction*80,y:point.y,button:'left',buttons:0,clickCount:1});
                      }
                    }
                  });
                  let clampError=0;
                  for(const sample of samples){
                    const selected=sample.slides.find(slide=>slide.id===id),available=sample.viewport.right-sample.viewport.left;
                    const range=Math.max(0,sample.slides.at(-1).slotRight-sample.slides[0].slotLeft-available);
                    const preferred=index*250-(direction===1?0:available-(selected.slotRight-selected.slotLeft));
                    const first=sample.viewport.left-Math.max(0,Math.min(range,preferred));
                    clampError=Math.max(clampError,Math.abs(sample.slides[0].left-first),Math.abs(selected.left-(first+index*250)));
                  }
                  const last=samples.at(-1),selected=last.slides.find(slide=>slide.id===id),range=last.slides.at(-1).slotRight-last.slides[0].slotLeft-(last.viewport.right-last.viewport.left);
                  const result={id,mode,direction,clampError,progress:last.progress,selected:last.selected,
                    closed:last.slides.every(slide=>!slide.expanded&&slide.layoutWidth===240),
                    visible:selected.left>=last.viewport.left-1&&selected.right<=last.viewport.right+1,
                    released:!last.dragging&&!last.wheelDragging,edgeError:Math.abs(last.progress-(direction===1?1:0))*range};
                  console.log('Outward intent native clamp: '+JSON.stringify(result));
                  assert.ok(result.clampError<1&&result.closed&&result.visible&&result.released&&result.edgeError<1,'Outward intent closes without inventing motion or violating native clamp: '+JSON.stringify(result));
                  visualLayout(samples,'outward intent '+mode);
                }
              }
            }
            if(scenario==='remove-opening'){
              await evaluate('window.__nativeApi.scrollTo(1)');await resting();await toggle('approval');
              await wait(tile('approval')+'.getAnimations().some(animation=>animation.playState==="running")');
              await carouselKey('ArrowRight');
              await evaluate('window.__actions.approval.status="resolved"');
              await wait('!'+tile('approval')+'&&document.querySelectorAll(".agent-message-tile").length===6');
              await wait('document.getAnimations().every(animation=>animation.playState==="finished")');await resting();
              await wait('!document.querySelector(".header-controls[aria-busy=true]")');
              const before=await evaluate('({progress:Number('+viewport+'.dataset.nativeProgress),left:document.querySelector(".agent-message").getBoundingClientRect().left,shrinking:'+viewport+'.classList.contains("shrinking-details")})');
              const next=before.progress>0?'Home':'End';
              const samples=await recordMotion(()=>carouselKey(next)),last=samples.at(-1);
              const result={before,next,after:{progress:last.progress,left:last.slides[0].left,selected:last.selected,shrinking:await evaluate(viewport+'.classList.contains("shrinking-details")')}};
              console.log('Removed-opening navigation cancellation: '+JSON.stringify(result));
              assert.ok(Math.abs(last.slides[0].left-before.left)>1&&!result.after.shrinking,'Removing the captured opening slide must cancel its wait and leave subsequent native navigation usable: '+JSON.stringify(result));
              assert.ok(!last.slides.some(slide=>slide.expanded)&&!last.dragging&&!last.wheelDragging);
              assert.ok(Math.abs(last.progress-last.snaps[last.selected])<.0001);
            }
            if(scenario==='handoff-boundary'){
              await evaluate('window.__nativeApi.scrollTo(4)');await resting();await toggle('extra-2');
              await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
              const point=await evaluate('(()=>{const r='+card('extra-2')+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+150,y:r.top+8};})()');
              await evaluate('window.__syntheticDowns=0;window.__nativeMoves=[]');
              let ready;
              const samples=await recordMotion(async()=>{
                await command('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',buttons:1,clickCount:1});
                await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x-80,y:point.y,button:'left',buttons:1});
                await wait('!document.querySelector(".expanded")&&!'+viewport+'.classList.contains("shrinking-details")');
                ready=await evaluate('({at:performance.now(),left:document.querySelector(".agent-message").getBoundingClientRect().left,progress:Number('+viewport+'.dataset.nativeProgress),dragging:'+viewport+'.classList.contains("is-dragging")})');
                for(let i=1;i<=12;i++){await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x-80+12*i,y:point.y,button:'left',buttons:1});await delay(12);}
                await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x+64,y:point.y,button:'left',buttons:0,clickCount:1});
              });
              const last=samples.at(-1),travel=last.slides[0].left-ready.left;
              const result={ready,travel,selected:last.selected,progress:last.progress,dragging:last.dragging,wheelDragging:last.wheelDragging,starts:await evaluate('window.__syntheticDowns')};
              console.log('New-boundary held reversal: '+JSON.stringify(result));
              assert.ok(ready.progress>.999&&ready.dragging&&travel>0&&last.progress<ready.progress,'A still-held mouse must reverse natively after contraction reaches its original-direction boundary: '+JSON.stringify(result));
              assert.equal(result.starts,1);
              assert.ok(await evaluate('window.__nativeMoves.every(Boolean)'));
              assert.ok(!last.slides.some(slide=>slide.expanded)&&!last.dragging&&!last.wheelDragging);
              assert.ok(Math.abs(last.snaps[last.selected]-last.progress)*(last.slides.at(-1).slotRight-last.slides[0].slotLeft-(last.viewport.right-last.viewport.left))<1);
            }
            if(scenario==='flick-opening'){
              const outcome=async(samples,id,direction)=>{
                const evidence=await evaluate('window.__opening'),gestures=await evaluate('window.__nativeGestures');
                const last=samples.at(-1),range=last.slides.at(-1).slotRight-last.slides[0].slotLeft-(last.viewport.right-last.viewport.left);
                const ready=evidence.ready,remaining=ready?evidence.packets.filter(packet=>packet.at>=ready.at):[];
                const missing=remaining.filter(packet=>!evidence.delivered.some(delivery=>delivery.ordinal===packet.ordinal&&delivery.x===packet.x&&delivery.y===packet.y&&delivery.trusted));
                const postReInit=ready?evidence.reinits.filter(event=>event.at>=ready.at||event.seenShrink&&event.compact&&!event.shrinking):[];
                const forward=ready&&ready.snaps.filter(snap=>(snap-ready.progress)*direction>0);
                const tail=samples.slice(-10);
                const peak=Math.max(...evidence.packets.map(packet=>Math.abs(packet.x)));
                const post=ready?samples.filter(sample=>sample.wallTime>=ready.at):[];
                const coupling=nativeMotionCoupling(post,range);
                const postRate=coupling.rawRate,untrackedSteps=coupling.untrackedSteps,worstStep=coupling.worstStep;
                const checks={ready:!!ready,shrinkBeforeNative:!!ready&&gestures.every(gesture=>gesture.start>=ready.at),
                  packets:evidence.packets.length>0&&evidence.packets.every(packet=>packet.trusted&&packet.mode===0),
                  fullPixelBudget:evidence.packets.reduce((sum,packet)=>sum+Math.abs(packet.x),0)===flickTrace.reduce((sum,packet)=>sum+packet.delta,0),
                  burstAndDecay:peak>Math.abs(evidence.packets[0]?.x)&&Math.abs(evidence.packets.at(-1)?.x)<peak,
                  nativePhases:(!remaining.length||gestures.length>0)&&gestures.every((gesture,i)=>Number.isFinite(gesture.end)&&gesture.end>=gesture.start&&(!i||gesture.start>=gestures[i-1].end)),
                  delivery:missing.length===0,noPostReadyReInit:postReInit.length===0,
                  postCompactMotion:post.length>1&&untrackedSteps===0&&coupling.couplingError<1&&coupling.unexpectedRate<6,
                  direction:!!ready&&(forward.length?forward.some(snap=>Math.abs(snap-last.progress)*range<1)
                    &&(ready.firstLeft-last.slides[0].left)*direction>0:last.slides.every(slide=>slide.left>=last.viewport.left-1&&slide.right<=last.viewport.right+1)),
                  compact:last.slides.every(slide=>!slide.expanded&&slide.layoutWidth===240),
                  released:!last.dragging&&!last.wheelDragging,
                  snap:Math.abs(last.snaps[last.selected]-last.progress)*range<1,
                  stable:tail.length===10&&tail.every(sample=>Math.abs(sample.progress-last.progress)*range<1),
                  noAnimation:!await evaluate('document.getAnimations().some(animation=>animation.playState==="running")')};
                const pixels=packets=>packets.reduce((sum,packet)=>sum+Math.abs(packet.x),0);
                const report={id,direction,checks,ready,gestures,postReInit,postRate,coupling,worstStep,untrackedSteps,
                  packetBudget:{total:{count:evidence.packets.length,pixels:pixels(evidence.packets)},
                    before:{count:evidence.packets.length-remaining.length,pixels:pixels(evidence.packets)-pixels(remaining)},
                    after:{count:remaining.length,pixels:pixels(remaining),missing:missing.map(packet=>packet.ordinal)}},
                  fromReadiness:ready?(ready.firstLeft-last.slides[0].left)*direction:null,
                  fromPointer:gestures.length?(gestures[0].startLeft-last.slides[0].left)*direction:null,
                  selected:last.selected,progress:last.progress,snapError:Math.abs(last.snaps[last.selected]-last.progress)*range};
                console.log('Opening-time native outcome: '+JSON.stringify(report));
                assert.ok(Object.values(checks).every(Boolean),'Opening input must shrink, deliver and complete native navigation: '+JSON.stringify(report));
                visualLayout(samples,'precise input during opening');
              };
              for(const [id,index,direction] of [['reminder',0,1],['extra-10',12,-1]]){
                await evaluate('window.__nativeApi.scrollTo('+index+')');await resting();
                await toggle(id);await wait(tile(id)+'.classList.contains("expanded")');
                await evaluate('window.__nativeGestures=[];window.__wheelPackets=[];window.__opening={align:'+JSON.stringify(direction===1?'start':'end')+',packets:[],delivered:[],reinits:[],seenShrink:false,ready:null}');
                const samples=await recordMotion(()=>preciseFlick(direction));
                await outcome(samples,id,direction);
              }
            }
            if(scenario==='short-row'){
              await evaluate('window.__savedExtras=window.__actions.extras;window.__actions.extras=[]');await wait('document.querySelectorAll(".agent-message-tile").length===2');await settledScale();
              const close=async(id,keyName,preceding,mode='key')=>{
                await toggle(id);await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
                const samples=await recordMotion(async()=>{
                  if(mode==='key')await carouselKey(keyName);
                  else if(mode==='drag'){
                    const point=await evaluate('(()=>{const r='+card(id)+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+150,y:r.top+8};})()');
                    await command('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',buttons:1,clickCount:1});
                    await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x+80,y:point.y,button:'left',buttons:1});
                    await wait('!document.querySelector(".expanded")&&!'+viewport+'.classList.contains("shrinking-details")');
                    assert.ok(!await evaluate(viewport+'.classList.contains("is-dragging")'),'All-fit compact geometry has no native drag range to hand off');
                    await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x+80,y:point.y,button:'left',buttons:0,clickCount:1});
                  }
                  else{const point=await evaluate('(()=>{const r='+viewport+'.getBoundingClientRect();return{x:r.left+100,y:r.top+15};})()');
                    window.webContents.sendInputEvent({type:'mouseWheel',...point,deltaX:120,deltaY:0,wheelTicksX:1,hasPreciseScrollingDeltas:false,canScroll:true});}
                });
                const frames=samples.filter(sample=>sample.shrinking);
                for(const frame of samples){
                  const selected=frame.slides.find(slide=>slide.id===id);
                  const expected=Math.min(samples[0].slides.find(slide=>slide.id===id).right,frame.viewport.left+preceding+selected.width);
                  assert.ok(Math.abs(selected.right-expected)<1,'Pin the actual right edge until native start containment legitimately clamps it: '+JSON.stringify({selected,expected,frame}));
                }
                for(const frame of samples){
                  const selected=frame.slides.find(slide=>slide.id===id);
                  const expectedTrack=frame.viewport.left-Math.max(0,preceding+selected.width-(frame.viewport.right-frame.viewport.left));
                  assert.ok(Math.abs(frame.slides[0].slotLeft-expectedTrack)<1,'Actual track displacement must exactly match the pinned shrink and native clamp, not an unexplained rebase');
                }
                const rawRate=Math.max(0,...samples.slice(1).map((sample,i)=>Math.max(0,Math.abs(sample.slides[0].slotLeft-samples[i].slides[0].slotLeft)-12)/Math.max(1,sample.t-samples[i].t)));
                const navigationRate=Math.max(0,...samples.slice(1).map((sample,i)=>sample.shrinking||samples[i].shrinking?0:Math.max(0,Math.abs(sample.slides[0].slotLeft-samples[i].slides[0].slotLeft)-12)/Math.max(1,sample.t-samples[i].t)));
                assert.ok(navigationRate<6,'Native navigation after intentional width contraction retains the unchanged motion bound');
                console.log('Contained shrink: '+JSON.stringify({id,preceding,mode,rawRate,navigationRate,frames:frames.map(frame=>({t:frame.t,width:frame.slides.find(slide=>slide.id===id).width,track:frame.slides[0].slotLeft,rendered:frame.rendered,resizes:frame.resizes}))}));
                const last=samples.at(-1);
                assert.ok(!last.slides.some(slide=>slide.expanded)&&!last.dragging&&!last.wheelDragging);
                return last;
              };
              let last=await close('approval','ArrowLeft',250);
              assert.ok(last.slides.every(slide=>slide.left>=last.viewport.left-1&&slide.right<=last.viewport.right+1),'Both compact cards fit visibly without invented scroll range');
              last=await close('approval','ArrowLeft',250,'wheel');
              assert.ok(last.slides.every(slide=>slide.left>=last.viewport.left-1&&slide.right<=last.viewport.right+1));
              last=await close('approval','ArrowLeft',250,'drag');
              assert.ok(last.slides.every(slide=>slide.left>=last.viewport.left-1&&slide.right<=last.viewport.right+1));
              await evaluate('window.__actions.extras=window.__savedExtras;document.querySelector("main").style.maxWidth="none"');
              window.setContentSize(1400,800);await wait('innerWidth===1400');await resting();
              await evaluate('window.__nativeApi.scrollTo(3)');await resting();
              last=await close('extra-1','ArrowLeft',750);
              const selected=last.slides.find(slide=>slide.id==='extra-1');
              assert.ok(selected.left>=last.viewport.left-1&&selected.right<=last.viewport.right+1,'A wider viewport clamps the requested pin without clipping the resulting compact card');
              await command('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});await frames();
              await toggle('extra-1');await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
              await carouselKey('ArrowLeft');await wait('!document.querySelector(".expanded")');await resting();
              assert.equal(await evaluate('document.getAnimations().some(a=>a.playState==="running")'),false);
              assert.ok(!await evaluate(viewport+'.classList.contains("is-dragging")'));
            }
            if(scenario==='touch'){
              await command('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
              await evaluate('window.__touchPackets=[];for(const type of ["touchstart","touchmove","touchend","touchcancel"])document.addEventListener(type,event=>window.__touchPackets.push({type:event.type,trusted:event.isTrusted,target:event.target.className,points:event.touches.length}),true)');
              const touch=async()=>{
                const point=await evaluate('(()=>{const r='+card('reminder')+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+8};})()');
                await command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
                for(let i=1;i<=12;i++){await command('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:point.x-240*i/12,y:point.y}]});await delay(12);}
                await command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
              };
              const before=await firstLeft();await recordMotion(touch);
              assert.ok(await firstLeft()<before-100,'A genuine native touch swipe still moves compact transport: '+JSON.stringify(await evaluate('window.__touchPackets')));
              await carouselKey('Home');await settledScale();await toggle('reminder');await wait(tile('reminder')+'.classList.contains("expanded")');await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
              const expandedLeft=await firstLeft(),expandedTouch=await recordMotion(touch);
              const touchEvidence={peakTravel:Math.max(...expandedTouch.map(sample=>expandedLeft-sample.slides[0].left)),finalLeft:await firstLeft(),expanded:await evaluate(tile('reminder')+'.classList.contains("expanded")'),selected:expandedTouch.at(-1).selected,packets:await evaluate('window.__touchPackets')};
              console.log('Native touch preservation: '+JSON.stringify(touchEvidence));
              assert.ok(touchEvidence.peakTravel>10&&touchEvidence.expanded,'Native expanded touch behavior is preserved; a valid native snap correction is not auto-collapse: '+JSON.stringify(touchEvidence));
              assert.ok(!await evaluate(viewport+'.classList.contains("is-dragging")'));
            }
            if(scenario==='handoff'){
              const open=async(id,index)=>{
                await evaluate('window.__nativeApi.scrollTo('+index+')');await resting();await toggle(id);
                await wait(tile(id)+'.classList.contains("expanded")');await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
                return evaluate('(()=>{const r='+card(id)+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+100,y:r.top+8};})()');
              };
              let point=await open('reminder',0);
              const finite=await recordMotion(async()=>window.webContents.sendInputEvent({type:'mouseWheel',...point,deltaX:-120,deltaY:0,wheelTicksX:-1,hasPreciseScrollingDeltas:false,canScroll:true}));
              assert.ok(!finite.at(-1).slides[0].expanded&&finite.at(-1).selected===1,'The first finite wheel must close and continue without a second packet');
              point=await open('reminder',0);
              const fast=await recordMotion(async()=>{
                await command('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',buttons:1,clickCount:1});
                await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x-144,y:point.y,button:'left',buttons:1});
                assert.ok(await evaluate(viewport+'.classList.contains("shrinking-details")||!!document.querySelector(".expanded")'),'The fast-release stimulus must actually finish before compact readiness');
                await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x-144,y:point.y,button:'left',buttons:0,clickCount:1});
              });
              console.log('Fast drag handoff: '+JSON.stringify({selected:fast.at(-1).selected,progress:fast.at(-1).progress,dragging:fast.at(-1).dragging}));
              assert.ok(!fast.at(-1).slides[0].expanded&&fast.at(-1).selected===1&&!fast.at(-1).dragging,'A drag ending before shrink must still perform its requested navigation');
              point=await open('extra-4',6);
              await evaluate('window.__syntheticDowns=0;window.__nativeMoves=[]');
              const held=await recordMotion(async()=>{
                await command('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',buttons:1,clickCount:1});
                for(let i=1;i<=5;i++){await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x+80*i,y:point.y,button:'left',buttons:1});await delay(12);}
                await wait('!document.querySelector(".expanded")&&!'+viewport+'.classList.contains("shrinking-details")');
                for(let i=1;i<=12;i++){await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x+400+12*i,y:point.y,button:'left',buttons:1});await delay(12);}
                await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x+544,y:point.y,button:'left',buttons:0,clickCount:1});
              });
              const last=held.at(-1);
              console.log('Held drag handoff: '+JSON.stringify({selected:last.selected,progress:last.progress,dragging:last.dragging}));
              assert.ok(!last.slides[6].expanded&&last.progress<.99&&!last.dragging,'A still-held real pointer must continue natively and release after shrink');
              const trackRate=Math.max(0,...held.slice(1).map((sample,i)=>Math.max(0,Math.abs(sample.slides[0].slotLeft-held[i].slides[0].slotLeft)-12)/Math.max(1,sample.t-held[i].t)));
              assert.ok(trackRate<6,'Substantial pre-shrink motion must not become a fresh-timestamp teleport: '+JSON.stringify({trackRate,samples:held}));
              assert.ok(Math.abs(last.snaps[last.selected]-last.progress)<.0001);
              assert.equal(await evaluate('window.__syntheticDowns'),1,'A held real mouse needs exactly one public gesture-start handoff');
              assert.ok(await evaluate('window.__nativeMoves.length>12&&window.__nativeMoves.every(Boolean)'),'All post-start movement remains actual native input');
              assert.equal(await evaluate('window.__actions.statuses.length'),0);
            }
            if(scenario==='handoff-cleanup'){
              const start=async()=>{
                await carouselKey('Home');await settledScale();await toggle('reminder');
                await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
                const point=await evaluate('(()=>{const r='+card('reminder')+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+150,y:r.top+8};})()');
                await command('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',buttons:1,clickCount:1});
                await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x-80,y:point.y,button:'left',buttons:1});
                await wait('!'+viewport+'.classList.contains("shrinking-details")&&!document.querySelector(".expanded")&&'+viewport+'.classList.contains("is-dragging")');
                return point;
              };
              let point=await start();
              await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x-80,y:point.y,button:'left',buttons:0,clickCount:1});await resting();
              assert.equal(await settledScale(),'approval','A held release without a further move still completes its remembered intent');
              point=await start();await key('Escape');
              await wait('!'+viewport+'.classList.contains("is-dragging")');
              await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x-80,y:point.y,button:'left',buttons:0,clickCount:1});await resting();
              point=await start();
              await evaluate('dispatchEvent(new Event("blur"))');
              await wait('window.__blurEvents>0&&!'+viewport+'.classList.contains("is-dragging")');
              await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x-80,y:point.y,button:'left',buttons:0,clickCount:1});
              point=await start();
              await command('Input.dispatchMouseEvent',{type:'mousePressed',x:point.x-50,y:point.y,button:'left',buttons:1,clickCount:1});
              await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x-50,y:point.y,button:'left',buttons:0,clickCount:1});
              await wait('!'+viewport+'.classList.contains("is-dragging")');await resting();
              if(await evaluate('!!document.querySelector(".expanded")')){await toggle('reminder');await wait('!document.querySelector(".expanded")');await resting();}
              point=await start();
              await evaluate('window.__actions.showCarousel=false');await wait('!document.querySelector(".agent-message-viewport")');
              await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x-80,y:point.y,button:'left',buttons:0,clickCount:1});
              await evaluate('window.__actions.showCarousel=true');await wait(viewport+'.getAttribute("aria-busy")==="false"');
              assert.equal(await settledScale(),'reminder');
              assert.ok(!await evaluate('!!document.querySelector(".header-controls[aria-busy=true]")'),'Destroyed disclosure work must not lock a recreated row');
              await carouselKey('ArrowRight');assert.equal(await settledScale(),'approval','A recreated instance accepts fresh input without a held class');
              assert.ok(!await evaluate(viewport+'.classList.contains("is-dragging")'));
            }
            if(scenario==='opening-input'){
              await toggle('reminder');await wait(tile('reminder')+'.classList.contains("expanded")');await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
              await toggle('reminder');await wait('!document.querySelector(".expanded")');await settledScale();
              await toggle('reminder');await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
              const before=await firstLeft(),point=await evaluate('(()=>{const r='+viewport+'.getBoundingClientRect();return{x:r.left+100,y:r.top+30};})()');
              window.webContents.sendInputEvent({type:'mouseWheel',...point,deltaX:0,deltaY:-180,hasPreciseScrollingDeltas:true,canScroll:true});
              await wait('scrollY>0');assert.ok(await evaluate(tile('reminder')+'.classList.contains("expanded")'));assert.ok(Math.abs((await firstLeft())-before)<1);
              await evaluate('scrollTo(0,0)');await menu('reminder');
              assert.ok(await evaluate(tile('reminder')+'.classList.contains("expanded")'));await key('Escape');
              await toggle('reminder');await wait('!document.querySelector(".expanded")');await settledScale();
              await toggle('reminder');
              await carouselKey('End');await wait('!document.querySelector(".expanded")');await settledScale();
              assert.equal(await evaluate('Number('+viewport+'.dataset.nativeSelected)'),6,'End arriving during opening must wait for actual disclosure completion and still navigate');
              await toggle('extra-4');await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
              await carouselKey('Home');await settledScale();assert.equal(await evaluate('Number('+viewport+'.dataset.nativeSelected)'),0);
              await carouselKey('ArrowRight');await settledScale();await toggle('approval');
              await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
              const drag=await evaluate('(()=>{const r='+card('approval')+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+150,y:r.top+8};})()');
              await recordMotion(async()=>{
                await command('Input.dispatchMouseEvent',{type:'mousePressed',...drag,button:'left',buttons:1,clickCount:1});
                await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:drag.x-40,y:drag.y,button:'left',buttons:1});await delay(35);
                await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:drag.x+50,y:drag.y,button:'left',buttons:1});
                await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:drag.x+50,y:drag.y,button:'left',buttons:0,clickCount:1});
              });
              assert.equal(await settledScale(),'reminder','Reversal during shrink must retain the latest fast-drag direction');
              assert.equal(await evaluate('window.__actions.statuses.length'),0);
            }
            if(scenario==='flick-open'){
              await toggle('reminder');await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
              await completedFlick(1);
              await evaluate('window.__nativeApi.scrollTo(12)');await resting();await toggle('extra-10');
              await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
              await completedFlick(-1);
            }
            if(scenario==='sequence'){
              const results=[];
              for(const [id,index,keyName] of [['reminder',0,'ArrowRight'],['extra-1',3,'ArrowRight'],['extra-1',3,'ArrowLeft'],['extra-4',6,'ArrowLeft']]){
                await evaluate('window.__nativeApi.scrollTo('+index+')');await resting();
                await toggle(id);await wait(tile(id)+'.classList.contains("expanded")');
                await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
                const samples=await recordMotion(()=>carouselKey(keyName));
                const edge=keyName==='ArrowRight'?'left':'right',first=samples[0],last=samples.at(-1),start=first.slides.find(slide=>slide.id===id);
                const shrinking=samples.filter(sample=>sample.shrinking);
                const pinnedError=Math.max(0,...shrinking.map(sample=>Math.abs(sample.slides.find(slide=>slide.id===id)[edge]-start[edge])));
                const maxTrackRate=Math.max(0,...samples.slice(1).map((sample,i)=>Math.max(0,Math.abs(sample.slides[0].slotLeft-samples[i].slides[0].slotLeft)-12)/Math.max(1,sample.t-samples[i].t)));
                const trace=shrinking.map(sample=>{const card=sample.slides.find(slide=>slide.id===id);return{t:sample.t,width:card.width,left:card.left,right:card.right,track:sample.slides[0].slotLeft,reInits:sample.reInits,resizes:sample.resizes,rendered:sample.rendered};});
                const result={id,keyName,edge,pinnedError,maxTrackRate,frames:shrinking.length,trace,
                  finalExpanded:last.slides.find(slide=>slide.id===id).expanded,selected:last.selected,progress:last.progress,
                  settled:Math.abs(last.snaps[last.selected]-last.progress)<.0001};
                results.push(result);console.log('Resize-corrected pinned shrink: '+JSON.stringify(result));await settledScale();
              }
              assert.ok(results.every(result=>result.frames>1&&result.trace.some(frame=>frame.width<500)),'Observe actual visible shrink, including near-compact geometry');
              assert.ok(results.every(result=>result.pinnedError<1),'The real pinned article edge must stay fixed after native resize correction: '+JSON.stringify(results));
              assert.ok(results.every(result=>result.maxTrackRate<6),'Shrink and retained native alignment must not teleport the actual track: '+JSON.stringify(results));
              assert.ok(results.every(result=>!result.finalExpanded&&result.settled));
            }
            if(scenario==='flick-boundary'){
              await evaluate('window.__nativeApi.scrollTo(6)');await resting();
              const edge=await completedFlick(-1);
              assert.equal(edge.selected,0,'A flick through the beginning must settle at that exact native edge');
              await evaluate('window.__nativeApi.scrollTo(6)');await resting();
              const point=await evaluate('(()=>{const r='+card('extra-4')+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+8};})()');
              const correction=await motion('native snap correction',()=>mouseDrag(point,-40));
              const first=correction[0],last=correction.at(-1);
              assert.ok(correction.some(sample=>sample.slides[0].left<first.slides[0].left-10),'Observe actual forward drag before native snap correction');
              assert.ok(Math.abs(last.slides[0].left-first.slides[0].left)<1&&last.selected===6,'A small genuine drag may correctly snap back instead of having positive net coast');
              assert.ok(!last.wheelDragging&&!last.dragging);
            }
            if(scenario==='flick'){
              await completedFlick(1);
              await completedFlick(-1);
              await evaluate('window.__wheelPackets=[]');
              const repeated=await recordMotion(async()=>{await preciseFlick(1);await preciseFlick(-1);});
              const last=repeated.at(-1);
              assert.ok(!last.wheelDragging&&!last.dragging&&!await evaluate('window.__transportMoving'));
              assert.ok(Math.abs(last.snaps[last.selected]-last.progress)<.0001,'Repeated reversal must complete at its selected native snap');
              assert.ok(repeated.some((sample,i)=>i&&sample.progress>repeated[i-1].progress+.001)&&repeated.some((sample,i)=>i&&sample.progress<repeated[i-1].progress-.001),'Repeated native flicks must actually travel in both directions');
              visualLayout(repeated,'repeated precise flick reversal');
              await carouselKey('End');await settledScale();
              const edge=await recordMotion(()=>preciseFlick(1));
              assert.ok(Math.abs(edge.at(-1).progress-1)<.0001&&!edge.at(-1).wheelDragging&&!edge.at(-1).dragging,'A precise flick into the native end edge must settle and release dragging');
              visualLayout(edge,'precise native end containment');
              await completedFlick(-1);
              await carouselKey('Home');await settledScale();
              const before=await firstLeft(),point=await evaluate('(()=>{const r='+viewport+'.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+15};})()');
              for(let i=0;i<3;i++){window.webContents.sendInputEvent({type:'mouseWheel',...point,deltaX:-120,deltaY:0,wheelTicksX:-1,hasPreciseScrollingDeltas:false,canScroll:true});await delay(25);}
              await resting();assert.ok(await firstLeft()<before-100,'Discrete native wheel ticks still move the carousel');
              const beforeVertical=await firstLeft();
              window.webContents.sendInputEvent({type:'mouseWheel',...point,deltaX:0,deltaY:-180,wheelTicksY:0,hasPreciseScrollingDeltas:true,canScroll:true});
              await wait('scrollY>0');await resting();
              assert.ok(Math.abs((await firstLeft())-beforeVertical)<1,'Vertical native wheel remains page scrolling');
            }
            if(scenario==='response'){
              const far=await recordMotion(()=>carouselKey('End'));visualLayout(far,'far selected destination');
              const early=far.find(sample=>sample.selected===6&&sample.progress>.001&&sample.progress<.2);
              assert.ok(early&&early.slides[6].scale<.96&&early.slides[0].scale>early.slides[6].scale,'A far selected target must not gain emphasis ahead of its actual physical progress');
              const stationary=await recordMotion(async()=>{});
              assert.ok(stationary.every(sample=>Math.abs(sample.progress-stationary[0].progress)<1e-9&&sample.slides.every((slide,index)=>slide.scale===stationary[0].slides[index].scale)),'Steady native progress must stop all emphasis changes without a later animation');
              await settledScale();await carouselKey('Home');await settledScale();
              const point=await evaluate('(()=>{const r='+card('approval')+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+8};})()');
              const partial=await motion('partial drag and reversal',async()=>{
                await command('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',buttons:1,clickCount:1});
                for(const dx of [-24,-48,-72,-96,-72,-48,-24]){await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x+dx,y:point.y,button:'left',buttons:1});await delay(12);}
                await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x-24,y:point.y,button:'left',buttons:0,clickCount:1});
              });
              assert.ok(partial.some((sample,i)=>i&&sample.progress>partial[i-1].progress+.001)&&partial.some((sample,i)=>i&&sample.progress<partial[i-1].progress-.001),'Native progress must be observed in both directions during partial dragging');
              assert.ok(partial.some(sample=>sample.selected===0&&sample.progress>.02&&sample.slides[0].scale<.999),'Emphasis must follow partial physical dragging even before destination selection changes');
              await settledScale();await carouselKey('Home');await settledScale();
              await motion('rapid selection retarget',async()=>{await carouselKey('ArrowRight');await key('ArrowRight');await key('ArrowLeft');});
            }
            if(scenario==='layout'){
              const packing={};
              packing.end=visualLayout(await recordMotion(()=>carouselKey('End')),'native end selection');await settledScale();
              packing.open=visualLayout(await recordMotion(async()=>{await toggle('extra-4');await wait(tile('extra-4')+'.classList.contains("expanded")');}),'inline opening');
              assert.ok(await evaluate('Math.abs('+card('extra-4')+'.getBoundingClientRect().width-'+viewport+'.clientWidth)<1'));
              packing.close=visualLayout(await recordMotion(async()=>{await toggle('extra-4');await wait('!document.querySelector(".expanded")');}),'inline collapse');await settledScale();
              packing.narrow=visualLayout(await recordMotion(async()=>{window.setContentSize(340,800);await wait('innerWidth===340');}),'responsive narrowing');
              await carouselKey('End');await settledScale();
              assert.ok(await evaluate('(()=>{const r='+card('extra-4')+'.getBoundingClientRect(),v='+viewport+'.getBoundingClientRect();return Math.abs(r.width-Math.min(240,v.width))<1&&Math.abs(r.right-v.right)<1;})()'),'Narrow native end contains the actual full-scale compact card');
              packing.wide=visualLayout(await recordMotion(async()=>{window.setContentSize(1000,800);await wait('innerWidth===1000');}),'responsive restoration');
              await carouselKey('Home');await settledScale();
              await evaluate('window.__actions.secondary=true');await wait('document.querySelector(".secondary .agent-message-viewport")?.getAttribute("aria-busy")==="false"');
              const mainBefore=await evaluate('({progress:Number(document.querySelector("main .agent-message-viewport").dataset.nativeProgress),widths:[...document.querySelectorAll("main .agent-message")].map(e=>e.getBoundingClientRect().width)})');
              await evaluate('document.querySelector(".secondary .agent-message-viewport").focus()');await key('ArrowRight');
              await wait('document.querySelector(".secondary .is-snapped")?.dataset.messageId==="secondary-extra-1"');
              const instances=await evaluate('new Promise(resolve=>{const a=[];const sample=()=>{a.push(["main",".secondary"].map(scope=>{const root=document.querySelector(scope),cards=[...root.querySelectorAll(".agent-message")].map(e=>{const r=e.getBoundingClientRect();return{left:r.left,right:r.right,width:r.width};});return{progress:Number(root.querySelector(".agent-message-viewport").dataset.nativeProgress),cards};}));if(a.length<20)requestAnimationFrame(sample);else resolve(a);};sample();})');
              assert.ok(instances.every(pair=>pair[0].progress===mainBefore.progress&&pair[0].cards.every((card,index)=>Math.abs(card.width-mainBefore.widths[index])<.001)),'The second carousel must not mutate the first instance progress/scale');
              assert.ok(instances.every(pair=>pair.every(row=>row.cards.slice(1).every((card,i)=>card.left>=row.cards[i].right))),'Independent instances retain non-overlapping painted cards');
              assert.ok(instances.at(-1)[1].cards[1].width>instances[0][1].cards[1].width,'The second instance scales from its own actual moving progress');
              await key('ArrowLeft');await evaluate('window.__actions.secondary=false');await wait('!document.querySelector(".secondary")');
              await carouselKey('ArrowRight');assert.equal(await settledScale(),'approval','Removing another moving carousel leaves this native instance functional');
              await evaluate('window.__actions.secondary=true');await wait('document.querySelector(".secondary .is-snapped")?.dataset.messageId==="secondary-extra-0"');
              await wait('Math.abs(document.querySelector(".secondary .agent-message").getBoundingClientRect().width-240)<1');
              assert.equal(await evaluate('Number(document.querySelector(".secondary .agent-message-viewport").dataset.nativeProgress)'),0,'A recreated carousel starts with its own progress state');
              await evaluate('window.__actions.secondary=false');await wait('!document.querySelector(".secondary")');
              assert.equal(await evaluate('window.__actions.statuses.length'),0);
              console.log('Fixed layout / painted-gap errors: '+JSON.stringify(packing));
            }
            if(scenario==='reduced'){
              const reducedGaps={};
              reducedGaps.right=visualLayout(await recordMotion(()=>carouselKey('ArrowRight')),'initial reduced-motion Right');
              assert.equal(await settledScale(),'approval');
              reducedGaps.left=visualLayout(await recordMotion(()=>carouselKey('ArrowLeft')),'initial reduced-motion Left');await resting();assert.equal(await settledScale(),'reminder');
              await visit('extra-4');await toggle('extra-4');
              await wait(tile('extra-4')+'.classList.contains("expanded")');await resting();
              assert.ok(await evaluate('(()=>{const r='+card('extra-4')+'.getBoundingClientRect(),v='+viewport+'.getBoundingClientRect();return Math.abs(r.width-v.width)<1&&Math.abs(r.left-v.left)<1;})()'));
              assert.equal(await evaluate('document.getAnimations().some(a=>a.playState==="running")'),false);
              await toggle('extra-4');await wait('!document.querySelector(".expanded")');await settledScale();
              console.log('Reduced-motion gap errors: '+JSON.stringify(reducedGaps));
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
            const jumpRange=jumped[0].slides.at(-1).slotRight-jumped[0].slides[0].slotLeft-(jumped[0].viewport.right-jumped[0].viewport.left);
            const jumpCoupling=nativeMotionCoupling(jumped,jumpRange);
            assert.ok(jumpCoupling.couplingError>700&&jumpCoupling.unexpectedRate>6,'Native coupling checks must reject the real persistent 720px DOM jump: '+JSON.stringify(jumpCoupling));
            console.log('Visible jump negative control: '+JSON.stringify({jumpRate}));
            assert.ok(Math.abs(jumped[1].slides[0].left-jumped[0].slides[0].left-720)<1,'A same-frame update must not overwrite the baseline or erase the next-frame jump');
            assert.ok(jumpRate>=6,'A deliberate visible positional jump must still fail the unchanged motion limit');
            await frames();
            const initial=await firstLeft();
            await carouselKey('ArrowRight');await wait('document.querySelector(".agent-message-tile .agent-message").getBoundingClientRect().left < '+(initial-100));
            await resting();assert.equal(await evaluate(viewport+'.scrollLeft'),0,'Embla transport uses transforms, not native horizontal scrolling');
            await carouselKey('ArrowLeft');await wait('Math.abs(document.querySelector(".agent-message-tile .agent-message").getBoundingClientRect().left-'+initial+')<1');
            await carouselKey('End');await resting();
            assert.equal(await settledScale(),'extra-4');
            assert.ok(await evaluate('(()=>{const r='+card('extra-4')+'.getBoundingClientRect(),v='+viewport+'.getBoundingClientRect();return Math.abs(r.right-v.right)<1;})()'));
            await carouselKey('Home');await resting();
            const wheelPoint=await evaluate('(()=>{const r='+viewport+'.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+15};})()');
            await motion('horizontal wheel',async()=>{for(let i=0;i<3;i++){
              await command('Input.dispatchMouseEvent',{type:'mouseWheel',...wheelPoint,deltaX:120,deltaY:0});
              if(i===0)await evaluate('requestAnimationFrame(()=>{const end=performance.now()+75;while(performance.now()<end){}});void 0');
              await delay(25);
            }});
            await settledScale();
            await wait('document.querySelector(".agent-message-tile .agent-message").getBoundingClientRect().left < '+(initial-100));await resting();
            const beforeVertical=await firstLeft();
            await command('Input.dispatchMouseEvent',{type:'mouseWheel',...wheelPoint,deltaX:0,deltaY:180});
            await wait('scrollY>0');await resting();
            assert.ok(Math.abs((await firstLeft())-beforeVertical)<1,'Vertical wheel remains page scrolling');
            await evaluate('scrollTo(0,0)');await carouselKey('Home');await resting();
            await settledScale();await carouselKey('ArrowRight');
            await wait('window.__transportMoving');
            const interrupted=await firstLeft();
            await motion('wheel during magnification',async()=>{for(let i=0;i<3;i++){await command('Input.dispatchMouseEvent',{type:'mouseWheel',...wheelPoint,deltaX:120,deltaY:0});await delay(25);}});
            await settledScale();
            assert.ok(await firstLeft()<interrupted-100,'Wheel input interrupting a coast must continue actual native movement');
            await settledScale();await carouselKey('Home');await settledScale();
            await carouselKey('ArrowRight');
            await wait('window.__transportMoving');
            const shortDrag=await evaluate('(()=>{const r='+card('approval')+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+8};})()');
            assert.ok(await evaluate(viewport+'.getBoundingClientRect().left-'+card('reminder')+'.getBoundingClientRect().left<125'),'Interrupt the coast while its physical position is still nearest the first native snap');
            await motion('short drag during magnification',()=>mouseDrag(shortDrag,-20));
            assert.equal(await settledScale(),'reminder','Interrupting an early coast preserves the nearest native snap without a reinitialization jump');
            await carouselKey('ArrowRight');await settledScale();
            const alignedDrag=await evaluate('(()=>{const r='+card('approval')+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+8};})()');
            await motion('short drag from aligned snap',()=>mouseDrag(alignedDrag,-20));
            assert.equal(await settledScale(),'approval','A short interrupted drag keeps its native snap without a reinitialization jump');
            await carouselKey('Home');await settledScale();
            const dragPoint=await evaluate('(()=>{const r='+card('extra-0')+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+8};})()');
            await motion('title drag',()=>mouseDrag(dragPoint,-300));
            await settledScale();
            await wait('document.querySelector(".agent-message-tile .agent-message").getBoundingClientRect().left < '+(initial-100));await resting();
            assert.equal(await evaluate('document.querySelector(".expanded")'),null,'Dragging a title must not expand it');
            assert.equal(await evaluate('window.__actions.statuses.length'),0);
            }
            if(scenario==='inline'){
            const dragPoint=await evaluate('(()=>{const r='+card('extra-0')+'.querySelector(".message-title").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+8};})()');
            await mouseDrag(dragPoint,-300);await settledScale();
            assert.equal(await evaluate('document.querySelector(".expanded")'),null,'A preceding drag must not expand before inline interactions');
            assert.equal(await evaluate('window.__actions.statuses.length'),0);
            for(const id of ['reminder','extra-1','extra-4']){
              await visit(id);await toggle(id);
              await wait(tile(id)+'.classList.contains("expanded")');await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
              assert.ok(await evaluate(card(id)+'.querySelector(".message-from")!==null'),'Expanded cards restore their agent byline');
              assert.ok(await evaluate('(()=>{const r='+card(id)+'.getBoundingClientRect(),v='+viewport+'.getBoundingClientRect();return Math.abs(r.width-v.width)<1&&Math.abs(r.left-v.left)<1&&Math.abs(r.right-v.right)<1;})()'),
                'First, middle and last expanded cards fill/align the real viewport');
              const positions=await evaluate('new Promise(resolve=>{const a=[];const tick=()=>{a.push('+card(id)+'.getBoundingClientRect().left);if(a.length<12)requestAnimationFrame(tick);else resolve(a);};tick();})');
              assert.ok(Math.max(...positions)-Math.min(...positions)<1,'Expanded transport must not flap after settling');
              if(id==='extra-4'){
                window.setContentSize(640,780);await wait('innerWidth===640');await resting();
                await wait('Math.abs('+card(id)+'.getBoundingClientRect().width-'+viewport+'.clientWidth)<1');
                assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
                window.setContentSize(1000,800);await wait('innerWidth===1000');await resting();
              }
              await toggle(id);await wait('!'+tile(id)+'.classList.contains("expanded")');await wait('document.getAnimations().every(a=>a.playState==="finished")');await resting();
              assert.equal(await settledScale(),id,'Collapse returns to the native snap with progress-driven compact emphasis');
              assert.equal(await evaluate(card(id)+'.querySelector(".message-from")'),null);
            }
            }
            if(scenario==='structure'){
            await visit('extra-1');await toggle('extra-1');await wait(tile('extra-1')+'.classList.contains("expanded")');
            await evaluate('void(window.__actions.extras=window.__actions.extras.filter(m=>m.id!=="extra-1"))');
            await wait('!document.querySelector(".expanded")&&!'+tile('extra-1'));await resting();
            await visit('extra-2');await toggle('extra-2');await wait(tile('extra-2')+'.classList.contains("expanded")');
            await evaluate('void(window.__actions.extras=[...window.__actions.extras].reverse())');await resting();
            await wait('Math.abs('+card('extra-2')+'.getBoundingClientRect().left-'+viewport+'.getBoundingClientRect().left)<1');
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
            await carouselKey('End');await settledScale();
            const groupGaps=visualLayout(await recordMotion(async()=>{await evaluate('void(window.__actions.extras=[])');}),'compact active removal into a native snapped group');
            await wait('document.querySelectorAll(".agent-message-tile").length===2');
            assert.equal(await settledScale(),'reminder','Removing a compact card follows native reinitialization');
            assert.equal(await evaluate('document.querySelectorAll(".is-snapped").length'),2,'The official plugin can mark a whole contained group');
            assert.ok(await evaluate('[...document.querySelectorAll(".agent-message-slider .agent-message")].every(e=>Math.abs(e.getBoundingClientRect().width-240)<1)'),'Contained cards sharing the only native snap remain full scale together');
            console.log('Grouped-end gap error: '+groupGaps);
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
            await wait('!document.querySelector(".header-controls[aria-busy=true]")');
            await evaluate(card('reminder')+'.querySelector("[aria-label=\\\\"Close card\\\\"]").click()');
            await wait('!document.querySelector(".agent-message-slider [data-agent-message-id=reminder]")&&document.querySelector(".history")');
            assert.equal(await evaluate('document.querySelector(".history time").textContent'),'Closed');
            await menu('reminder');await click('Reopen');
            await wait('document.querySelector(".agent-message-slider [data-agent-message-id=reminder]")&&!document.querySelector(".history")');
            await command('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
            await frames();
            await evaluate(card('reminder')+'.querySelector(".message-title").click()');await frames();
            assert.equal(await evaluate('document.getAnimations().some(a=>a.playState==="running")'),false);
            await carouselKey('End');await wait('!document.querySelector(".expanded")');await resting();
            const reducedEnd=await evaluate('(()=>{const root='+viewport+',v=root.getBoundingClientRect(),snaps=JSON.parse(root.dataset.nativeSnaps);return{snaps,progress:Number(root.dataset.nativeProgress),selected:Number(root.dataset.nativeSelected),cards:[...root.querySelectorAll(".agent-message")].map(card=>card.getBoundingClientRect().toJSON()),viewport:v.toJSON(),dragging:root.classList.contains("is-dragging"),wheelDragging:root.classList.contains("is-wheel-dragging"),animations:document.getAnimations().some(a=>a.playState==="running")};})()');
            assert.equal(reducedEnd.snaps.length,1);
            assert.equal(reducedEnd.progress,reducedEnd.snaps[reducedEnd.selected]);
            assert.ok(reducedEnd.cards.length===2&&reducedEnd.cards.every(card=>card.width===240&&card.left>=reducedEnd.viewport.left-1&&card.right<=reducedEnd.viewport.right+1));
            assert.ok(!reducedEnd.dragging&&!reducedEnd.wheelDragging&&!reducedEnd.animations,'Reduced-motion End closes first and leaves both compact cards visible at the sole native snap');
            }
            const ids=await evaluate('[...document.querySelectorAll("[id]")].map(e=>e.id)');
            assert.equal(new Set(ids).size,ids.length);
            console.log('Embla interaction assertions completed; closing native fixture');
            await closeFixture();
            console.log('Embla native fixture completed and destroyed');app.exit(0);
          }catch(error){console.error(error);await closeFixture();app.exit(1);}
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
