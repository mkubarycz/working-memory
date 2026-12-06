import { expect, it } from 'vitest';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

it.skipIf(process.platform === 'linux' && !process.env.DISPLAY).each([
  { scenario: 'review', name: 'reviews placement without writes, publishes only explicit choices, and delivers compact cards, menus, footer previews and metadata navigation' },
  { scenario: 'removal', name: 'synchronizes placement removal without remounting or writes and fences late responses' },
  { scenario: 'null', name: 'synchronizes authoritative null placement refresh over unchanged stored advice' },
  { scenario: 'newer', name: 'synchronizes null placement refresh without discarding newer incoming advice' },
  { scenario: 'publication', name: 'synchronizes immediate placement publication before collection catch-up and subsequent removal' },
  { scenario: 'choice-new', name: 'completes explicit new placement publication after old stored advice disappears' },
  { scenario: 'choice-accept', name: 'completes explicit placement acceptance after its stored advice disappears' },
  { scenario: 'choice-stale', name: 'completes explicit placement publication without resurrecting a removed same-ID response' },
  { scenario: 'collection-history', name: 'tracks placement membership removal with closed history and fences a late reply' },
  { scenario: 'collection-other', name: 'tracks placement membership removal while another open card stays selected' },
  { scenario: 'collection-optimistic', name: 'tracks placement membership without discarding an unobserved optimistic publication' },
  { scenario: 'collection-status', name: 'tracks placement membership without treating closure and history selection as deletion' },
  { scenario: 'authority-add', name: 'preserves null placement authority when unrelated closed history is added and removed' },
  { scenario: 'authority-remove', name: 'preserves null placement authority when pre-existing closed history is removed' },
  { scenario: 'authority-version', name: 'preserves null placement authority until a genuinely newer selected version arrives' },
  { scenario: 'authority-id', name: 'preserves null placement authority until a genuinely new selected record arrives' },
])('$name',
  async ({ scenario }) => {
    const executable: unknown = createRequire(import.meta.url)('electron');
    if (typeof executable !== 'string') throw new Error('Electron is unavailable.');
    const directory = await mkdtemp(join(tmpdir(), 'working-memory-placement-review-'));
    const module = (path: string) => JSON.stringify('/@fs/' + join(process.cwd(), '..', path).replaceAll('\\', '/'));
    const fixture = `<script>
      import TopicView from '/src/renderer/documents/TopicView.svelte';
      import WorkstreamView from '/src/renderer/documents/WorkstreamView.svelte';
      import {toAgentMessageVM} from ${module('shared/viewModels/agentMessageVms.ts')};
      import {placementMeaning} from ${module('control-plane/src/agentMessageCardContract.ts')};
      import '/src/renderer/style.css';
      document.addEventListener('emblaInit',event=>{
        if(!event.detail.rootNode().matches('.agent-message-viewport'))return;
        const root=event.detail.rootNode();
        window.__placementApi=event.detail;window.__placementReInits=0;window.__placementClickCapture=[];window.__placementMouseTargets=[];window.__placementResize=null;
        const witness=click=>{
          const target=click.target.closest('button,summary');
          if(target&&root.contains(target))window.__placementClickCapture.push({label:target.getAttribute('aria-label')||target.className,
            detail:click.detail,trusted:click.isTrusted,prevented:click.defaultPrevented,phase:click.eventPhase});
        };
        const attach=()=>{root.removeEventListener('click',witness,true);root.addEventListener('click',witness,true);};
        window.__attachPlacementCapture=attach;attach();
        event.detail.on('reInit',()=>{window.__placementReInits++;attach();});
        event.detail.on('resize',()=>{
          const card=root.querySelector('.agent-message.placement-card');if(!card)return;
          const controls=Object.fromEntries([...card.querySelectorAll('button[aria-label],summary[aria-label]')].map(button=>{
            const rect=button.getBoundingClientRect(),label=button.getAttribute('aria-label'),probe=window.__placementReleaseProbe;
            return[label,{x:rect.left+4,y:rect.top+rect.height/2,right:rect.right,top:rect.top,disabled:!!button.disabled,
              hit:probe?.label===label?button.contains(document.elementFromPoint(probe.x,probe.y)):null}];
          }));
          const toolbar=card.querySelector('.header-controls'),menu=toolbar.querySelector('details');
          window.__placementResize={at:performance.now(),width:card.getBoundingClientRect().width,available:root.clientWidth,
            shrinking:root.classList.contains('shrinking-details'),reInits:window.__placementReInits,controls,
            actionsBusy:toolbar.getAttribute('aria-busy')==='true',
            rowBlocked:[...root.querySelectorAll('.header-controls')].every(group=>group.getAttribute('aria-busy')==='true'&&[...group.querySelectorAll(':scope > button')].every(button=>button.disabled)),
            menuBlocked:!!menu?.inert&&menu.querySelector('summary').getAttribute('aria-disabled')==='true',
            menuOpen:!!menu?.open||!!menu?.querySelector('[popover]')?.matches(':popover-open')};
          if(card.closest('.agent-message-tile').getAnimations().some(animation=>animation.playState==='running')){
            window.__busyWidthFrames??=[];window.__busyWidthFrames.push(window.__placementResize);
          }
          const pending=window.__placementInput,frame=window.__placementResize;
          if(pending&&frame.shrinking&&frame.actionsBusy&&frame.width<frame.available-1&&frame.width>240.5){
            const control=frame.controls[pending.label];
            window.__placementReleaseProbe={label:pending.label,x:control.x+pending.dx,y:control.y};
            clearTimeout(pending.timer);window.__placementInput=null;
            pending.resolve({...control,reInits:frame.reInits,captures:window.__placementClickCapture.length,targets:window.__placementMouseTargets.length,
              actionsBusy:frame.actionsBusy,rowBlocked:frame.rowBlocked,menuBlocked:frame.menuBlocked,menuOpen:frame.menuOpen});
          }
        });
        for(const type of ['pointerdown','mousedown','mouseup'])document.addEventListener(type,mouse=>{
          if(!mouse.isTrusted||mouse.button!==0)return;
          const button=mouse.target.closest('button');
          window.__placementMouseTargets.push({type,label:button?.getAttribute('aria-label')||button?.className,
            inPlacement:!!button?.closest('.agent-message.placement-card')&&root.contains(button),
            target:mouse.target.tagName,targetClass:String(mouse.target.className),x:mouse.clientX,y:mouse.clientY,
            trusted:mouse.isTrusted,at:performance.now(),reInits:window.__placementReInits,
            buttons:mouse.buttons,progress:event.detail.scrollProgress(),
            inCarousel:root.contains(mouse.target),actionsBusy:!!root.querySelector('.header-controls[aria-busy=true]'),
            resizeAt:window.__placementResize?.at,scrollLeft:root.scrollLeft,shrinking:root.classList.contains('shrinking-details')});
        },true);
      },true);
      const state=$state({
        id:'source',version:3,body:'# Stored **Markdown**',title:'Saved Topic',status:'open',editable:true,saved:true,draft:false,
        environment:'first',auto:false,shown:true,view:'topic',width:900,hidden:false,phase:'ready',reads:0,writes:0,automatic:0,
        parent:'parent',parentTitle:'Suggested parent',target:'target',targetTitle:'Delivery',targetVersion:7,
        messages:[],next:1,revision:20,applied:[],saves:[],nav:[],reports:[],hold:false,releases:[],failPublish:false,
        memberships:[{id:'alpha',title:'Alpha',agentMessageCount:0,agentMessageSeverity:null}],focused:[],
        clock:false,inFlight:0,maxInFlight:0,holdRefresh:false,refreshReleases:[],nullRefresh:false,
        deferCollection:false,deferredMessages:[],updates:0,holdChoice:false,choiceReleases:[],newPublication:false
      });
      window.__review=state;
      Object.defineProperty(document,'hidden',{get:()=>state.hidden});
      const realSetTimeout=window.setTimeout.bind(window),realClearTimeout=window.clearTimeout.bind(window);
      const timers=new Map();let now=0,timer=-1;
      window.setTimeout=(callback,delay,...args)=>{
        if(!state.clock||delay<1000)return realSetTimeout(callback,delay,...args);
        const id=timer--;timers.set(id,{at:now+delay,callback:()=>callback(...args)});return id;
      };
      window.clearTimeout=id=>{if(!timers.delete(id))realClearTimeout(id);};
      state.advance=async milliseconds=>{
        const end=now+milliseconds;
        for(;;){const next=[...timers].filter(([,v])=>v.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!next)break;
          timers.delete(next[0]);now=next[1].at;next[1].callback();await new Promise(r=>realSetTimeout(r,0));}
        now=end;await new Promise(r=>realSetTimeout(r,0));
      };
      const result=()=>({state:state.phase==='error'?'ready':state.phase==='empty'?'ready':state.phase,
        sourceVersion:state.version,limited:false,suggestions:state.phase==='ready'?[{
          parent:state.parent?{id:state.parent,title:state.parentTitle,resourceVersion:state.targetVersion}:null,
          workstream:{id:state.target,title:state.targetTitle,resourceVersion:state.targetVersion},
          similarity:.8,confidence:{level:'high',reason:'Captured evidence'},
          parentConfidence:state.parent?{level:'high',reason:'Parent content'}:null,
          workstreamConfidence:{level:'medium',reason:'Workstream content'},
          parentRelationship:state.parent?'proposed':null,workstreamRelationship:'proposed',
          excerpt:'Matched authored content',evidence:state.parent?'parent-membership':'workstream-semantic'
        }]:[]});
      const publish=(id,value,force)=>{
        let current=state.messages.findLast(m=>m.environment===state.environment&&m.topics[0]===id&&m.card?.type==='placement');
        if(force&&state.newPublication)current=undefined;
        if(state.deferCollection&&current)current=$state.snapshot(current);
        if(!force&&current?.status==='resolved'&&placementMeaning(current.card.result)===placementMeaning(value))return current;
        if(!force&&!current&&!value.suggestions.length)return null;
        if(!force&&current?.status==='resolved'&&!value.suggestions.length)return current;
        if(!current||current.status==='resolved'){
          current={id:'placement-'+state.next++,agent_id:'placement-agent',agent_name:'Working Memory placement',
            title:value.suggestions.length?'Placement suggestion':'No placement recommended',description:'Shared advice',
            category:'request',severity:'info',status:'open',attention:false,recommended_action:'Review the captured advice',
            topics:[id],relations:[],dedupe_key:'topic-placement:'+id,created_by:'system',created_at:10,updated_at:10,
            resourceVersion:++state.revision,environment:state.environment,card:{type:'placement',result:value}};
          (state.deferCollection?state.deferredMessages:state.messages).push(current);
        }else{current.card={type:'placement',result:value};current.resourceVersion=++state.revision;}
        if(state.deferCollection&&!state.deferredMessages.some(message=>message.id===current.id))state.deferredMessages.push(current);
        return current;
      };
      window.workingMemory={
        onResourceDragResult:()=>()=>{},
        getRelatedTopics:async()=>({state:'ready',limited:false,results:[]}),
        suggestTopicPlacement:async()=>{
          state.inFlight++;state.maxInFlight=Math.max(state.maxInFlight,state.inFlight);
          try{
          state.reads++;const value=result();if(state.hold){state.hold=false;await new Promise(r=>state.releases.push(r));}
          if(state.phase==='error')throw new Error('Preview service unavailable');
          return value;
          }finally{state.inFlight--;}
        },
        refreshPlacementCard:async(id,version,choice)=>{
          state.inFlight++;state.maxInFlight=Math.max(state.maxInFlight,state.inFlight);
          try{
          if(version!==state.version)throw new Error('Conflict: the topic changed. Refresh preview.');
          if(!choice){
            if(state.phase==='error')throw new Error('Automatic placement unavailable');
            state.automatic++;const value=result();
            const response={result:value,message:!state.nullRefresh&&value.state==='ready'?$state.snapshot(publish(id,value,false)):null};
            if(state.holdRefresh){state.holdRefresh=false;await new Promise(r=>state.refreshReleases.push(r));}
            return response;
          }
          state.writes++;
          const value=choice.preview;
          if(state.failPublish)throw new Error('Permission denied while publishing');
          if(value.suggestions.some(s=>s.workstream.resourceVersion!==state.targetVersion))throw new Error('Conflict: the workstream changed');
          let response;
          if(choice.decision==='accept'){
            if(!value.suggestions.length)throw new Error('No recommendation to accept');
            state.applied.push($state.snapshot(value.suggestions[0]));
            for(const m of state.messages)if(m.environment===state.environment&&m.topics[0]===id&&m.card?.type==='placement'&&m.status==='open'){
              m.status='resolved';m.resourceVersion=++state.revision;
            }
            state.version++;
            response={result:value,message:null,decision:'accept'};
          }else response={result:value,message:$state.snapshot(publish(id,value,true)),decision:'publish'};
          if(state.holdChoice){state.holdChoice=false;await new Promise(r=>state.choiceReleases.push(r));}
          return response;
          }finally{state.inFlight--;}
        },
        setAgentMessageStatus:async(id,status)=>{
          const m=state.messages.find(m=>m.id===id);m.status=status;m.resourceVersion=++state.revision;
        },
        createSearchBugReport:async input=>{state.reports.push(input);return{id:'report',title:'Report',body:input.description};},
        getPublicFeedbackSettings:async()=>({enabled:true,state:'connected',destination:'https://feedback.example/api'}),
        prepareFeedback:async()=>({destination:'feedback.example',context:{desktop:{version:'fixture'},backend:{version:'fixture'}}}),
        sendFeedback:async(_id,requestId)=>({status:'queued',requestId,destination:'feedback.example',uploadedAt:new Date().toISOString()})
      };
      state.addStandard=()=>{
        state.messages.unshift({id:'standard',agent_id:'agent',agent_name:'A readable but deliberately long agent display name for wrapping checks',
          title:'Review the source',description:'**Useful authored preview** with a [safe link](https://example.com).\\n\\n'+
            'Expanded authored content remains selectable and naturally wrapped. '.repeat(60),
          category:'reminder',due_at:Math.floor(Date.now()/1000)+600,status:'open',severity:'info',attention:false,
          topics:[state.id],relations:[],created_at:10,updated_at:10,resourceVersion:++state.revision,environment:state.environment});
      };
      const messages=$derived(state.messages.filter(m=>m.environment===state.environment&&m.topics.includes(state.id)).map(toAgentMessageVM));
      const openTopic=id=>state.nav.push('topic:'+id),openWorkstream=id=>state.nav.push('workstream:'+id);
      const status=(id,value)=>window.workingMemory.setAgentMessageStatus(id,value);
      const snooze=async(id,dueAt)=>{const m=state.messages.find(m=>m.id===id);m.due_at=dueAt;m.status='open';m.resourceVersion=++state.revision;};
    </script>
    <svelte:document onclick={event=>{const a=event.target.closest('a');if(a){event.preventDefault();state.nav.push(a.href);}}}/>
    <main style:max-width="{state.width}px">
    {#if state.shown}
      {#if state.view==='topic'}
        <TopicView topic={{kind:'topic',id:state.id,title:state.title,body:state.body,status:state.status,
          resourceVersion:state.version,editable:state.editable,topicType:'type',typeMeta:null,topicTypes:[],
          parents:[],children:[],workstreams:state.memberships,focusedWorkstreams:state.focused,agentMessages:messages,
          createdAt:1,updatedAt:2}}
          draft={state.draft} saveState={state.saved?'saved':'pending'} placementAutoLoad={state.auto}
          placementEnvironment={state.environment} showRelatedTopics
          onSaveTopic={patch=>{state.saves.push(patch);if(patch.body!==undefined)state.body=patch.body;}}
          onOpenTopic={openTopic} onOpenWorkstream={openWorkstream} onSetAgentMessageStatus={status}
          onSnooze={snooze} onApplied={async()=>{}} onTopicAdded={async()=>{state.updates++;}}/>
      {:else}
        <WorkstreamView ws={{kind:'workstream',id:'ws',title:'Workstream',status:'progress',editable:true,
          createdAt:1,updatedAt:2,resourceVersion:1,closure:null,topics:[],tree:[],agentMessages:messages}}
          saveState="saved" onSave={patch=>state.saves.push(patch)} onOpenTopic={openTopic}
          onOpenAgentMessage={m=>openTopic(m.topics[0])} onAddTopic={()=>{}} onInvoke={()=>{}}
          onTogglePin={()=>{}} onSetAgentMessageStatus={status} onSnooze={snooze}/>
      {/if}
    {/if}
    </main>
    <style>:global(body){overflow:auto;}main{margin:12px auto;padding:0 8px;}</style>`;
    const vite = await createServer({
      configFile: false, root: process.cwd(), logLevel: 'error', cacheDir: join(directory, 'cache'),
      optimizeDeps: { include: ['svelte','zod','markdown-it','chrono-node','turndown'] },
      plugins: [svelte(), {
        name: 'placement-review-fixture',
        resolveId: id => ['/review.svelte','/review.js'].includes(id) ? '\0'+id : undefined,
        load: id => id === '\0/review.svelte' ? fixture : id === '\0/review.js'
          ? 'import{mount}from"svelte";import View from"/review.svelte";mount(View,{target:document.getElementById("app")});' : undefined,
        configureServer(server) { server.middlewares.use((req,res,next)=>{
          if(req.url!=='/review'){next();return;}res.setHeader('content-type','text/html');
          res.end('<div id="app"></div><script type="module" src="/review.js"></script>');
        }); },
      }], server: { host: '127.0.0.1', port: 0 }, appType: 'custom',
    });
    try {
      await vite.listen();
      await vite.transformRequest('/review.svelte');
      await vite.waitForRequestsIdle();
      const address = vite.httpServer?.address();
      if (!address || typeof address === 'string') throw new Error('Fixture did not bind.');
      const script = join(directory, 'review.cjs');
      await writeFile(script, `
        const{app,BrowserWindow}=require('electron');const assert=require('node:assert/strict');const{once}=require('node:events');
        const scenario=${JSON.stringify(scenario)};
        app.setPath('userData',${JSON.stringify(join(directory,'profile'))});
        app.whenReady().then(async()=>{
          const window=new BrowserWindow({show:false,width:1000,height:800,useContentSize:true,webPreferences:{offscreen:true,backgroundThrottling:false}});
          window.webContents.on('console-message',event=>console.error(event.message));
          const evaluate=async code=>{try{return await window.webContents.executeJavaScript(code);}catch(e){throw new Error('Evaluation: '+code,{cause:e});}};
          const delay=ms=>new Promise(r=>setTimeout(r,ms));
          const wait=async code=>{const end=Date.now()+7000;while(Date.now()<end){if(await evaluate(code))return;await delay(20);}throw new Error('Timed out: '+code+'\\n'+await evaluate('location.href+" "+document.documentElement.outerHTML.slice(0,2000)'));};
          const frames=()=>evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
          const key=async name=>{const keys={Enter:['Enter','Enter',13,'\\r'],Space:[' ','Space',32,' '],Escape:['Escape','Escape',27,''],ArrowDown:['ArrowDown','ArrowDown',40,'']};const[k,c,v,text]=keys[name];
            for(const type of ['keyDown','keyUp'])await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent',{type,key:k,code:c,windowsVirtualKeyCode:v,...(type==='keyDown'?{text}:{})});await frames();};
          const button=(label,scope='document')=>scope+'.querySelector('+JSON.stringify('[aria-label="'+label+'"]')+')';
          const click=label=>evaluate('(()=>{const e='+button(label)+';e.focus();e.click();})()');
          const popup='document.querySelector(".placement-review")';
          const popupClick=label=>evaluate(button(label,popup)+'.click()');
          const settled=async()=>{await wait('document.getAnimations().every(a=>a.playState==="finished")&&!document.querySelector(".header-controls[aria-busy=true]")');await frames();};
          async function headerReview(){
            await click('Topic actions');await wait('document.querySelector(".menu-items:popover-open [aria-label=\\\\\\"Refresh placement\\\\\\"]")');
            await click('Refresh placement');await wait('document.querySelector(".placement-review:modal")');
          }
          async function protectedControlDrag(label,phase,interaction='drag',wheelPoint,releaseAfterResize=false){
            const target=button(label,'document.querySelector(".agent-message.placement-card")');
            const dx=interaction==='click'?0:22;
            await evaluate('window.__attachPlacementCapture()');
            let before;
            if(phase==='right-pinned-close'){
              await evaluate('(()=>{window.__placementControlReady=new Promise((resolve,reject)=>{const pending={label:'+JSON.stringify(label)+',dx:'+dx+',resolve};pending.timer=setTimeout(()=>{if(window.__placementInput===pending)window.__placementInput=null;reject(new Error("Timed out waiting for an actual busy resize: "+JSON.stringify(window.__placementResize)));},7000);window.__placementInput=pending;});})()');
              // Keep the original control visible after resizing; inward continuation moves this last card offscreen.
              window.webContents.sendInputEvent({type:'mouseWheel',...wheelPoint,deltaX:releaseAfterResize?-120:120,deltaY:0,wheelTicksX:releaseAfterResize?-1:1,hasPreciseScrollingDeltas:false,canScroll:true});
              before=await evaluate('window.__placementControlReady');
            }else{
              before=await evaluate('(()=>{const e='+target+',r=e.getBoundingClientRect();return{x:r.left+4,y:r.top+r.height/2,right:r.right,top:r.top,reInits:window.__placementReInits,captures:window.__placementClickCapture.length,targets:window.__placementMouseTargets.length};})()');
              await evaluate('void(window.__placementReleaseProbe={label:'+JSON.stringify(label)+',x:'+(before.x+dx)+',y:'+before.y+'})');
            }
            await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mousePressed',x:before.x,y:before.y,button:'left',buttons:1,clickCount:1});
            if(phase==='right-pinned-close'){
              if(interaction==='drag')await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseMoved',x:before.x+dx,y:before.y,button:'left',buttons:1});
              before.afterMoveReInit=await evaluate('window.__placementReInits');
              await wait('window.__placementResize.reInits>'+before.afterMoveReInit);
            }else{
              for(let i=1;i<=3;i++){await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseMoved',x:before.x+22*i/3,y:before.y,button:'left',buttons:1});await delay(12);}
              await frames();
            }
            const release=phase==='right-pinned-close'
              ?await evaluate('({...window.__placementResize.controls['+JSON.stringify(label)+'],reInits:window.__placementResize.reInits,shrinking:window.__placementResize.shrinking,currentShrinking:document.querySelector(".agent-message-viewport").classList.contains("shrinking-details"),actionsBusy:window.__placementResize.actionsBusy,rowBlocked:window.__placementResize.rowBlocked,menuBlocked:window.__placementResize.menuBlocked,menuOpen:window.__placementResize.menuOpen})')
              :await evaluate('(()=>{const e='+target+',r=e.getBoundingClientRect();return{hit:e.contains(document.elementFromPoint('+(before.x+22)+','+before.y+')),right:r.right,top:r.top,reInits:window.__placementReInits,shrinking:false};})()');
            let releasePoint={x:before.x+dx,y:before.y};
            if(releaseAfterResize){
              await evaluate('new Promise((resolve,reject)=>{let timer;const root=document.querySelector(".agent-message-viewport");const finish=()=>{if(!root.querySelector(".header-controls[aria-busy=true]")){observer.disconnect();clearTimeout(timer);resolve();}};const observer=new MutationObserver(finish);observer.observe(root,{subtree:true,attributes:true,attributeFilter:["aria-busy"]});timer=setTimeout(()=>{observer.disconnect();reject(new Error("Actions did not restore before the held release"));},7000);finish();})');
              releasePoint=await evaluate('(()=>{const e='+target+',r=e.getBoundingClientRect(),x=r.right-4,y=r.top+r.height/2,api=window.__placementApi,nodes=api.slideNodes(),range=nodes.at(-1).getBoundingClientRect().right-nodes[0].getBoundingClientRect().left-api.rootNode().clientWidth;return{x,y,enabled:!e.disabled,hit:e.contains(document.elementFromPoint(x,y)),range,selected:api.selectedScrollSnap(),lastIndex:api.scrollSnapList().length-1,snapError:Math.abs(api.scrollProgress()-api.scrollSnapList().at(-1))*range};})()');
              assert.ok(releasePoint.enabled&&releasePoint.hit,'The held release must target the same now-enabled control');
              assert.ok(releasePoint.range>0&&releasePoint.selected===releasePoint.lastIndex&&releasePoint.snapError<1,'Outward input must leave the held control at the legal settled native end: '+JSON.stringify(releasePoint));
              await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseMoved',x:releasePoint.x,y:releasePoint.y,button:'left',buttons:1});
              await frames();
            }
            await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseReleased',x:releasePoint.x,y:releasePoint.y,button:'left',buttons:0,clickCount:1});
            await frames();
            const result=await evaluate('({applied:window.__review.applied.length,status:window.__review.messages.find(message=>message.card?.type==="placement").status,captures:window.__placementClickCapture.slice('+before.captures+'),targets:window.__placementMouseTargets.slice('+before.targets+')})');
            console.log('Placement control drag protection: '+JSON.stringify({label,phase,interaction,releaseAfterResize,before,release,releasePoint,...result}));
            if(phase!=='right-pinned-close')assert.ok(release.hit,'The genuine mouse release must still hit the action button, not miss it incidentally: '+JSON.stringify({label,phase,before,release}));
            if(phase==='right-pinned-close'){
              assert.ok(result.targets.some(mouse=>mouse.type==='pointerdown'&&mouse.trusted&&mouse.inCarousel&&mouse.actionsBusy),'The real native press must begin while row actions are unavailable: '+JSON.stringify({label,before,release,...result}));
              assert.ok(release.shrinking&&release.reInits>before.afterMoveReInit&&Math.abs(release.right-before.right)<1&&Math.abs(release.top-before.top)<1,'Exercise a stable right-pinned button with a native resize reset while held: '+JSON.stringify({before,release}));
            }
            if(releaseAfterResize){
              assert.ok(result.targets.some(mouse=>mouse.type==='mouseup'&&mouse.trusted&&mouse.inPlacement&&mouse.label===label),'The real held release must reach its original control after resizing: '+JSON.stringify({label,phase,interaction,releaseAfterResize,before,release,releasePoint,...result}));
              assert.ok(result.captures.filter(click=>click.label===label&&click.trusted&&click.detail>0).every(click=>click.prevented),'Any click from an unavailable press must remain suppressed after controls restore: '+JSON.stringify({label,releasePoint,...result}));
            }
            assert.equal(result.applied,0,'Dragging must not Accept');
            assert.equal(result.status,'open','Dragging must not Close');
            if(phase==='right-pinned-close'){
              assert.ok(before.actionsBusy&&release.actionsBusy&&before.rowBlocked&&release.rowBlocked&&before.menuBlocked&&release.menuBlocked&&!before.menuOpen&&!release.menuOpen,'Every row action and an already-open menu must remain unavailable throughout resizing');
              if(label!=='More card actions')assert.ok(before.disabled&&release.disabled,'Native action buttons must be disabled, not merely miss a hit test');
              assert.ok(!await evaluate('!!document.querySelector(".agent-message-tile.expanded")||!!document.querySelector(".menu-items:popover-open")'),'Blocked action attempts must not reopen details or activate a menu');
            }else{
              assert.ok(['mousedown','mouseup'].every(type=>result.targets.some(mouse=>mouse.type===type&&mouse.label===label&&mouse.inPlacement&&mouse.trusted)),'Both real native press and release must target the action button: '+JSON.stringify({label,phase,before,release,...result}));
              assert.ok(result.captures.some(click=>click.label===label&&click.detail>0&&click.trusted&&click.prevented&&click.phase===1),'The later same-root capture witness must run after drag suppression, allowing native cleanup: '+JSON.stringify({label,phase,before,release,...result}));
            }
          }
          let exitCode=0;
          try{
            await window.loadURL('about:blank');
            window.webContents.debugger.attach('1.3');
            await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true});
            await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
            await window.loadURL('http://127.0.0.1:${address.port}/review');
            assert.equal(await evaluate('matchMedia("(prefers-reduced-motion: reduce)").matches'),false);
            await wait('document.getElementById("tab-source")');
            assert.deepEqual(await evaluate('({width:innerWidth,height:innerHeight})'),{width:1000,height:800});
            if(scenario!=='review'){
              const visible=()=>evaluate('[...document.querySelectorAll(".agent-message.placement-card")].map(card=>card.dataset.agentMessageId)');
              const publish=async()=>{
                await headerReview();await wait(popup+'.querySelector(".placement-relation")');
                await popupClick('Minimize');await wait('!document.querySelector(".placement-review")');
                await settled();
              };
              if(scenario==='publication')await evaluate('window.__review.deferCollection=true');
              await publish();
              assert.deepEqual(await visible(),['placement-1']);
              assert.equal(await evaluate('window.__review.updates'),1,'Publication awaits the update callback');
              if(scenario.startsWith('authority-')){
                const addHistory=()=>evaluate('(()=>{const s=window.__review,m=JSON.parse(JSON.stringify(s.messages[0]));m.id="history-2";m.status="resolved";m.resourceVersion=++s.revision;s.messages.push(m);})()');
                if(scenario==='authority-remove')await addHistory();
                await evaluate('window.__review.nullRefresh=true;window.__review.auto=true');
                await wait('window.__review.automatic===1&&window.__review.inFlight===0');
                await frames();assert.deepEqual(await visible(),[],'A validated null response hides unchanged stale parent advice');
                const before=await evaluate('({version:window.__review.version,writes:window.__review.writes,automatic:window.__review.automatic,updates:window.__review.updates,selectedVersion:window.__review.messages[0].resourceVersion})');
                await evaluate('window.__topicWitness=document.querySelector(".title-input")');
                if(scenario==='authority-add'||scenario==='authority-remove'){
                  if(scenario==='authority-add'){
                    await addHistory();await frames();
                    assert.deepEqual(await visible(),[],'Unrelated history addition must not promote unchanged selected advice over null authority');
                  }
                  await evaluate('void(window.__review.messages=window.__review.messages.filter(m=>m.id!=="history-2"))');await frames();
                  assert.deepEqual(await visible(),[],'Unrelated history removal must not reset authoritative null to uninitialized state');
                  assert.deepEqual(await evaluate('window.__review.messages.map(m=>({id:m.id,status:m.status,resourceVersion:m.resourceVersion}))'),
                    [{id:'placement-1',status:'open',resourceVersion:before.selectedVersion}],'The selected stale parent record is unchanged');
                }else{
                  await evaluate('(()=>{const s=window.__review,m=JSON.parse(JSON.stringify(s.messages[0]));m.resourceVersion=++s.revision;m.card.result.suggestions[0].workstream.title="Genuinely new incoming advice";'+(scenario==='authority-id'?'m.id="placement-new";':'')+'s.messages=[m];})()');
                  await frames();
                  assert.deepEqual(await visible(),[scenario==='authority-id'?'placement-new':'placement-1'],'A genuinely new incoming ID/version overrides null authority');
                  assert.ok(await evaluate('document.querySelector(".compact-placement").innerText.includes("Genuinely new incoming advice")'));
                }
                assert.equal(await evaluate('document.querySelector(".title-input")===window.__topicWitness'),true,'Authority updates do not remount the Topic');
                assert.deepEqual(await evaluate('({version:window.__review.version,writes:window.__review.writes,automatic:window.__review.automatic,updates:window.__review.updates})'),
                  {version:before.version,writes:before.writes,automatic:before.automatic,updates:before.updates},'Input-only authority updates initiate no writes, refreshes or reconciliation callbacks');
              }else if(scenario.startsWith('collection-')){
                if(scenario==='collection-history'||scenario==='collection-status'){
                  await click('Close card');await wait('!document.querySelector(".agent-message")');
                }else await evaluate('window.__review.newPublication=true');
                if(scenario==='collection-optimistic')await evaluate('window.__review.deferCollection=true');
                await publish();
                assert.deepEqual(await visible(),scenario==='collection-other'?['placement-1','placement-2']:['placement-2']);
                if(scenario==='collection-history'||scenario==='collection-status'){
                  await evaluate('Object.assign(window.__review,{auto:true,holdRefresh:true,phase:'+JSON.stringify(scenario==='collection-status'?'pending':'ready')+',clock:'+JSON.stringify(scenario==='collection-status')+'});void 0');
                  await wait('window.__review.refreshReleases.length===1');
                }
                const before=await evaluate('({version:window.__review.version,writes:window.__review.writes,automatic:window.__review.automatic})');
                await evaluate('window.__topicWitness=document.querySelector(".title-input")');
                if(scenario==='collection-status'){
                  await evaluate('window.workingMemory.setAgentMessageStatus("placement-2","resolved")');await frames();
                  assert.deepEqual(await evaluate('window.__review.messages.map(m=>({id:m.id,status:m.status}))'),
                    [{id:'placement-1',status:'resolved'},{id:'placement-2',status:'resolved'}],'Closure retains both historical record IDs');
                  await evaluate('window.__review.refreshReleases.shift()()');
                  await wait('window.__review.inFlight===0');
                  await wait('document.querySelector(".placement-operation")?.innerText.includes("waiting for indexing")');
                  assert.equal(await evaluate('document.querySelector(".placement-operation").innerText.includes("Automatic checks stopped")'),false,'Selection falling back to history must not cancel a valid pending check');
                  await evaluate('window.__review.advance(2000)');
                  await wait('window.__review.automatic === '+(before.automatic+1));
                }else{
                  const removed=scenario==='collection-optimistic'?'placement-1':'placement-2';
                  await evaluate('void(window.__review.messages=window.__review.messages.filter(m=>m.id!=='+JSON.stringify(removed)+'))');await frames();
                  assert.deepEqual(await visible(),scenario==='collection-optimistic'?['placement-2']:scenario==='collection-other'?['placement-1']:[],
                    'Authoritative membership removal clears that observed card, not an unobserved optimistic record');
                  if(scenario==='collection-history'){
                    assert.equal(await evaluate('document.querySelector(".placement-operation")'),null,'Deletion clears the obsolete operation despite history fallback');
                    await evaluate('window.__review.refreshReleases.shift()()');
                    await wait('window.__review.inFlight===0');await frames();
                    assert.deepEqual(await visible(),[],'A late reply cannot restore the deleted newer card over closed history');
                    assert.deepEqual(await evaluate('window.__review.messages.map(m=>({id:m.id,status:m.status}))'),
                      [{id:'placement-1',status:'resolved'}],'Closed history is retained without changes');
                  }else if(scenario==='collection-optimistic'){
                    assert.equal(await evaluate('window.__review.messages.length'),0,'The optimistic record has not appeared in the parent collection');
                    assert.equal(await evaluate('window.__review.updates'),2,'Explicit publication completed reconciliation');
                    await evaluate('window.__review.messages=window.__review.deferredMessages;window.__review.deferredMessages=[]');await frames();
                    assert.deepEqual(await visible(),['placement-2']);
                    await evaluate('window.__review.messages=[]');await frames();
                    assert.deepEqual(await visible(),[],'Once observed in the collection, the new ID is authoritative on removal');
                  }
                }
                assert.equal(await evaluate('document.querySelector(".title-input")===window.__topicWitness'),true,'Membership updates do not remount the Topic');
                assert.deepEqual(await evaluate('({version:window.__review.version,writes:window.__review.writes,automatic:window.__review.automatic})'),
                  {...before,automatic:before.automatic+(scenario==='collection-status'?1:0)},'Membership synchronization does not write; valid pending recovery alone retries');
              }else if(scenario.startsWith('choice-')){
                await evaluate('Object.assign(window.__review,{holdChoice:true,deferCollection:'+JSON.stringify(scenario!=='choice-accept')+',newPublication:'+JSON.stringify(scenario==='choice-new')+'});void 0');
                await headerReview();await wait(popup+'.querySelector(".placement-relation")');
                await popupClick(scenario==='choice-accept'?'Accept':'Minimize');
                await wait('window.__review.choiceReleases.length===1');
                const before=await evaluate('({version:window.__review.version,writes:window.__review.writes,automatic:window.__review.automatic})');
                await evaluate('window.__review.messages=[]');await frames();
                assert.deepEqual(await visible(),[],'Old stored advice disappears while the choice is pending');
                const pendingProtected=await evaluate(button('Accept',popup)+'.title==="Wait for the current placement operation."&&[...document.querySelectorAll(".placement-review .popup-actions button")].every(button=>button.disabled)');
                await evaluate('window.__review.choiceReleases.shift()()');
                await wait('window.__review.inFlight===0');await frames();
                assert.equal(await evaluate('document.querySelector(".placement-review")'),null,'A validated explicit choice must complete and close its preview despite stored removal');
                assert.equal(await evaluate('window.__review.updates'),2,'The completed explicit choice must invoke reconciliation');
                assert.ok(pendingProtected,'The explicit mutation remains applying until it settles, despite stored removal');
                assert.equal(await evaluate('window.__review.messages.length'),0,'The authoritative parent collection has not caught up');
                assert.deepEqual(await visible(),scenario==='choice-new'?['placement-2']:[],'New record publication is immediate; an old same-ID snapshot cannot resurrect deleted advice');
                assert.equal(await evaluate('window.__review.applied.length'),scenario==='choice-accept'?1:0);
                assert.deepEqual(await evaluate('({version:window.__review.version,writes:window.__review.writes,automatic:window.__review.automatic})'),before,'Removal and completion initiate no additional writes or refreshes');
              }else{
              if(scenario==='publication'){
                assert.equal(await evaluate('window.__review.messages.length'),0,'Published advice appears before parent reload');
                await evaluate('window.__review.messages=window.__review.deferredMessages;window.__review.deferredMessages=[]');
                await frames();assert.deepEqual(await visible(),['placement-1']);
                await evaluate('window.__review.targetTitle="Newly published destination"');
                await publish();
                assert.equal(await evaluate('window.__review.messages[0].card.result.suggestions[0].workstream.title'),'Delivery');
                assert.ok(await evaluate('document.querySelector(".compact-placement").innerText.includes("Newly published destination")'),'Newer publication overrides the stale collection immediately');
                await evaluate('window.__review.messages=window.__review.deferredMessages;window.__review.deferredMessages=[]');
                await frames();assert.deepEqual(await visible(),['placement-1']);
              }else{
                await evaluate('window.__review.nullRefresh='+JSON.stringify(scenario!=='removal')+';window.__review.holdRefresh=true;window.__review.auto=true');
                await wait('window.__review.refreshReleases.length===1');
              }
              const before=await evaluate('({version:window.__review.version,writes:window.__review.writes,automatic:window.__review.automatic,updates:window.__review.updates})');
              await evaluate('window.__topicWitness=document.querySelector(".title-input")');
              if(scenario==='removal'||scenario==='publication'){
                await evaluate('window.__review.messages=[]');await frames();
                assert.deepEqual(await visible(),[],'Authoritative removal must clear the cached card immediately');
                assert.equal(await evaluate('document.querySelector(".placement-operation")'),null,'Removal clears the obsolete operation');
                if(scenario==='removal'){
                  await evaluate('window.__review.refreshReleases.shift()()');
                  await wait('window.__review.inFlight===0');await frames();
                  assert.deepEqual(await visible(),[],'A late pre-removal response must not resurrect the card');
                }
              }else{
                if(scenario==='newer'){
                  await evaluate('(()=>{const s=window.__review,m=JSON.parse(JSON.stringify(s.messages[0]));m.resourceVersion=++s.revision;m.card.result.suggestions[0].workstream.title="New incoming destination";s.messages=[m];})()');
                  await frames();
                }
                await evaluate('window.__review.refreshReleases.shift()()');
                await wait('window.__review.inFlight===0');await frames();
                if(scenario==='null'){
                  assert.equal(await evaluate('window.__review.messages.length'),1,'The parent collection has not caught up');
                  assert.deepEqual(await visible(),[],'Authoritative null must override unchanged stale stored advice');
                  assert.equal(await evaluate('window.__review.updates'),before.updates+1,'Removal requests parent reconciliation');
                }else{
                  assert.deepEqual(await visible(),['placement-1']);
                  assert.ok(await evaluate('document.querySelector(".compact-placement").innerText.includes("New incoming destination")'),'A genuinely newer incoming record wins over a null response started earlier');
                }
              }
              assert.equal(await evaluate('document.querySelector(".title-input")===window.__topicWitness'),true,'The Topic is not remounted');
              assert.deepEqual(await evaluate('({version:window.__review.version,writes:window.__review.writes,automatic:window.__review.automatic})'),
                {version:before.version,writes:before.writes,automatic:before.automatic},'Synchronization does not write or initiate another refresh');
              }
              assert.equal(await evaluate('window.__review.saves.length'),0);
              assert.equal(await evaluate('window.__review.status'),'open');
              assert.equal(await evaluate('window.__review.body'),'# Stored **Markdown**');
            }else{
            assert.equal(await evaluate('document.querySelector(".topic-metadata").innerText.match(/Status|Workstreams/)'),null);
            assert.equal(await evaluate('document.querySelector(".topic-metadata select[aria-label=Status]")!==null'),true);
            assert.equal(await evaluate('document.querySelector(".head-meta").innerText.startsWith("Updated")'),true);
            assert.equal(await evaluate('[...document.querySelectorAll(".head-meta [role=menuitem]")].some(e=>e.checkVisibility())'),false);
            await click('Topic dates');await wait('document.querySelector(".head-meta .menu-items:popover-open")');
            const dates=await evaluate('(()=>{const s=document.querySelector(".head-meta summary").getBoundingClientRect(),c=document.querySelector(".head-meta [role=menuitem]").getBoundingClientRect();return{below:c.top>=s.bottom,visible:c.height>0,tooltip:document.querySelector(".head-meta [role=menuitem]").title};})()');
            assert.ok(dates.below&&dates.visible&&dates.tooltip.startsWith('Created'));
            await key('Escape');assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'),'Topic dates');
            await evaluate('document.querySelector(".ws-chip").click()');
            assert.equal(await evaluate('window.__review.nav.at(-1)'),'workstream:alpha');
            await evaluate('window.__review.memberships=[{id:"alpha",title:"Alpha",agentMessageCount:0},{id:"beta",title:"Beta",agentMessageCount:0}];window.__review.focused=[{id:"beta",title:"Beta"}]');
            await evaluate(button('Workstreams')+'.focus()');await key('ArrowDown');
            await wait('document.querySelector("[role=menu][aria-label=Workstreams]:popover-open")');
            assert.deepEqual(await evaluate('[...document.querySelectorAll("[role=menu][aria-label=Workstreams] button")].map(b=>b.textContent.trim())'),['Alpha','Beta']);
            assert.equal(await evaluate('document.querySelector("[role=menu][aria-label=Workstreams] .codicon-pinned")!==null'),true);
            await evaluate('[...document.querySelectorAll("[role=menu][aria-label=Workstreams] button")][1].click()');
            assert.equal(await evaluate('window.__review.nav.at(-1)'),'workstream:beta');
            await click('Topic dates');await frames();
            await evaluate('document.querySelector(".title-input").dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}));document.querySelector(".title-input").focus()');
            await wait('!document.querySelector(".head-meta details").open');
            assert.equal(await evaluate('window.__review.saves.length'),0);
            await evaluate('window.__review.hold=true');
            await headerReview();await wait('window.__review.releases.length===1');
            assert.equal(await evaluate('window.__review.writes'),0);
            assert.equal(await evaluate('document.querySelector(".cm-editor").innerText.includes("Stored")'),true);
            await evaluate('window.__review.releases.shift()()');await wait(popup+'.querySelector(".placement-relation")');
            assert.equal(await evaluate('window.__review.messages.length'),0);
            assert.deepEqual(await evaluate('[...document.querySelectorAll(".placement-review .popup-actions button")].map(b=>b.getAttribute("aria-label"))'),['Accept','Minimize','Close preview']);
            await popupClick('Minimize');await wait('!document.querySelector(".placement-review")&&document.querySelector(".agent-message")');
            await settled();
            await wait('Math.abs(document.querySelector(".agent-message").getBoundingClientRect().width-240)<1');
            const compact=await evaluate('(()=>{const c=document.querySelector(".agent-message"),r=c.getBoundingClientRect(),h=c.querySelector("header").getBoundingClientRect(),p=c.querySelector(".card-preview").getBoundingClientRect(),f=c.querySelector("footer").getBoundingClientRect(),t=c.querySelector(".message-title"),range=document.createRange();range.selectNodeContents(t);return{width:r.width,height:r.height,headerHeight:h.height,titleHeight:t.getBoundingClientRect().height,titleLines:range.getClientRects().length,previewHeight:p.height,footerHeight:f.height,title:t.textContent.trim(),fullTitle:t.title,accessibleTitle:t.getAttribute("aria-label"),font:getComputedStyle(c.querySelector(".compact-placement")).fontSize,footerFont:parseFloat(getComputedStyle(c.querySelector("footer")).fontSize),text:c.querySelector(".card-preview").innerText,noOverlap:h.bottom<=p.top&&p.bottom<=f.top,right:r.right-f.right,bottom:r.bottom-f.bottom};})()');
            console.log('Placement card geometry: '+JSON.stringify(compact));
            assert.equal(compact.width,240);assert.equal(compact.font,'14px');
            assert.ok(compact.height<=112.5+.5,'Placement retains the original compact height budget (0.5px rounding tolerance): '+JSON.stringify(compact));
            assert.equal(compact.title,'Placement');assert.equal(compact.titleLines,1);
            assert.equal(compact.fullTitle,'Placement suggestion');assert.equal(compact.accessibleTitle,compact.fullTitle);
            assert.equal(await evaluate('document.querySelectorAll(".is-snapped").length'),1);
            assert.ok(compact.text.includes('Parent: Suggested parent')&&compact.text.includes('Workstream: Delivery'));
            assert.ok(compact.noOverlap&&compact.footerFont>=11&&compact.footerFont<14&&Math.abs(compact.right-11)<1&&Math.abs(compact.bottom-6)<1,JSON.stringify(compact));
            assert.equal(await evaluate('document.querySelector(".agent-message footer").innerText.trim()===document.querySelector(".agent-message footer time").innerText.trim()'),true);
            assert.equal(await evaluate('document.querySelector(".agent-message .message-from")'),null);
            await evaluate('window.__review.width=260');await settled();
            const narrow=await evaluate('(()=>{const c=document.querySelector(".agent-message"),r=c.getBoundingClientRect(),p=c.querySelector(".card-preview").getBoundingClientRect(),f=c.querySelector("footer").getBoundingClientRect();return{width:r.width,height:r.height,text:c.querySelector(".compact-placement").innerText,noOverlap:c.querySelector("header").getBoundingClientRect().bottom<=p.top&&p.bottom<=f.top};})()');
            console.log('Narrow placement geometry: '+JSON.stringify(narrow));
            assert.equal(narrow.width,240);assert.ok(narrow.height<=112.5+.5&&narrow.noOverlap);
            assert.equal(narrow.text,compact.text);
            await evaluate('window.__review.width=900');await settled();
            const toolbar=()=>evaluate('[...document.querySelectorAll(".agent-message .header-controls")].every(e=>e.querySelectorAll(":scope > button,:scope > details > summary").length<=3)');
            assert.equal(await toolbar(),true);
            await wait('document.querySelector(".agent-message-viewport").getAttribute("aria-busy")==="false"');
            for(const label of ['Accept','Close card']){
              const p=await evaluate('(()=>{const e=[...document.querySelectorAll(".agent-message button")].find(b=>b.getAttribute("aria-label")==='+JSON.stringify(label)+');const r=e.getBoundingClientRect();return{x:r.left+4,y:r.top+r.height/2};})()');
              await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mousePressed',x:p.x,y:p.y,button:'left',buttons:1,clickCount:1});
              for(let i=1;i<=8;i++){await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseMoved',x:p.x+22*i/8,y:p.y,button:'left',buttons:1});await delay(12);}
              await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseReleased',x:p.x+22,y:p.y,button:'left',buttons:0,clickCount:1});
              await frames();
              assert.equal(await evaluate('window.__review.applied.length'),0,'Dragging must not Accept');
              assert.equal(await evaluate('window.__review.messages[0].status'),'open','Dragging must not Close');
            }
            await wait('Math.abs(document.querySelector(".agent-message-tile").getBoundingClientRect().left-document.querySelector(".agent-message-viewport").getBoundingClientRect().left)<1');
            assert.equal(await evaluate('document.querySelector(".expand-alert,.codicon-expand-all,.codicon-collapse-all")'),null);
            await evaluate('document.querySelector(".message-title").focus()');await key('Enter');
            await wait('document.querySelector(".agent-message-tile.expanded")');
            await wait('document.querySelector(".agent-message-tile.expanded").getAnimations().some(animation=>animation.playState==="running")');
            assert.ok(await evaluate('document.querySelector(".header-controls").getAttribute("aria-busy")==="true"&&[...document.querySelectorAll(".header-controls > button")].every(button=>button.disabled)&&document.querySelector(".header-controls details").inert'),'Manual opening locks only actions while width changes');
            assert.equal(await evaluate('document.querySelector(".message-title").disabled'),false,'The dedicated title remains available during resizing');
            await key('Enter');await wait('!document.querySelector(".agent-message-tile.expanded")');await settled();
            assert.ok(await evaluate('[...document.querySelectorAll(".header-controls > button")].every(button=>!button.disabled)'),'Cancelling an opening restores controls after the reverse animation finishes');
            await key('Space');await wait('document.querySelector(".agent-message-tile.expanded")');await settled();
            assert.equal(await evaluate('document.querySelector(".message-title").textContent.trim()'),compact.fullTitle);
            assert.equal(await evaluate('document.querySelector(".placement-review")'),null);
            assert.ok(await evaluate('document.querySelector(".agent-message-tile.expanded").getBoundingClientRect().width>=document.querySelector(".agent-message-slider").clientWidth-4'));
            for(const label of ['Accept','Close card']){
              await protectedControlDrag(label,'expanded');
              await evaluate('document.querySelector(".agent-message.placement-card .message-title").focus()');await key('Enter');
              await wait('!document.querySelector(".agent-message-tile.expanded")');await settled();
              await key('Space');await wait('document.querySelector(".agent-message-tile.expanded")');await settled();
            }
            await evaluate('document.querySelector(".agent-message .topic-link").click()');
            assert.equal(await evaluate('window.__review.nav.at(-1)'),'topic:parent');
            assert.equal(await evaluate('document.querySelector(".agent-message-tile.expanded")!==null'),true);
            await evaluate('document.querySelector(".message-title").click()');await settled();
            await evaluate('window.__review.addStandard();const base=window.__review.messages[0];window.__review.messages.unshift(...[1,2,3].map(index=>({...base,id:"drag-standard-"+index,resourceVersion:++window.__review.revision})))');
            await wait('document.querySelectorAll(".agent-message-tile").length===5');await settled();
            for(const [label,interaction,releaseAfterResize] of [['Close card','drag'],['Accept','drag'],['More card actions','drag'],['Accept','click'],['Close card','click'],['More card actions','click'],['Close card','drag',true],['Accept','drag',true]]){
              await evaluate('window.__placementApi.scrollTo(4,true)');await settled();
              await evaluate('document.querySelector(".agent-message.placement-card .message-title").click()');await wait('document.querySelector(".agent-message.placement-card .message-title").getAttribute("aria-expanded")==="true"');await settled();
              const menuPoint=await evaluate('(()=>{const r=document.querySelector(".agent-message.placement-card summary").getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2};})()');
              for(const type of ['mousePressed','mouseReleased'])await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type,...menuPoint,button:'left',buttons:type==='mousePressed'?1:0,clickCount:1});
              await wait('document.querySelector(".agent-message.placement-card .menu-items:popover-open")');
              const wheelPoint=await evaluate('(()=>{const r=document.querySelector(".agent-message-viewport").getBoundingClientRect();return{x:r.left+100,y:r.top+15};})()');
              await protectedControlDrag(label,'right-pinned-close',interaction,wheelPoint,releaseAfterResize);await settled();
              assert.ok(!await evaluate('!!document.querySelector(".agent-message-tile.expanded")'));
              assert.ok(await evaluate('[...document.querySelectorAll(".header-controls > button")].every(button=>!button.disabled)&&!document.querySelector(".agent-message.placement-card details").inert'),'Actions restore after actual disclosure completion');
              const reInits=await evaluate('window.__placementReInits');await frames();
              assert.equal(await evaluate('window.__placementReInits'),reInits,'Busy markup must not trigger a late transport reInit');
            }
            assert.ok(await evaluate('window.__busyWidthFrames.length>0&&window.__busyWidthFrames.every(frame=>frame.actionsBusy&&frame.rowBlocked&&frame.menuBlocked&&!frame.menuOpen)'),'All observed width-animation frames must retain the action lock');
            await evaluate('void(window.__review.messages=window.__review.messages.filter(message=>message.card?.type==="placement"))');await wait('document.querySelectorAll(".agent-message-tile").length===1');await settled();
            await click('More card actions');await wait('document.querySelector(".menu-items:popover-open [aria-label=Refresh]")');
            const menuBounds=await evaluate('(()=>{const r=document.querySelector(".menu-items:popover-open").getBoundingClientRect();return{width:r.width,inside:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight};})()');
            assert.ok(menuBounds.inside&&menuBounds.width>=200,'Overflow must escape the horizontal scroll clip');
            await click('Refresh');await wait(popup+'.querySelector(".placement-relation")');
            const count=await evaluate('window.__review.messages.length');
            assert.equal(await evaluate('window.__review.writes'),1);
            await popupClick('Close preview');await wait('!document.querySelector(".placement-review")');
            assert.equal(await evaluate('window.__review.messages.length'),count);
            assert.equal(await evaluate('window.__review.messages[0].status'),'open');
            const closePoint=await evaluate('(()=>{const r='+button('Close card')+'.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2};})()');
            for(const type of ['mousePressed','mouseReleased'])await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type,...closePoint,button:'left',buttons:type==='mousePressed'?1:0,clickCount:1});
            await wait('!document.querySelector(".agent-message")');
            await evaluate('window.__review.auto=true;window.__review.shown=false');await frames();
            await evaluate('window.__review.shown=true');await wait('window.__review.automatic>0');await settled();
            assert.equal(await evaluate('document.querySelector(".agent-message,.placement-operation")'),null);
            assert.equal(await evaluate('document.body.innerText.includes("remains dismissed")'),false);
            await headerReview();await wait(popup+'.querySelector(".placement-relation")');await popupClick('Close preview');
            await wait('!document.querySelector(".placement-review")&&document.querySelector(".agent-message")');
            assert.equal(await evaluate('window.__review.messages.length'),count+1,'Explicit Close republishes dismissed advice');
            await headerReview();await wait(popup+'.querySelector(".placement-relation")');
            await evaluate('window.__review.target="other-target"');
            await popupClick('Accept');await wait('!document.querySelector(".placement-review")&&!document.querySelector(".agent-message")');
            assert.equal(await evaluate('window.__review.applied.at(-1).workstream.id'),'target','Accept uses the captured pair');
            assert.equal(await evaluate('window.__review.status'),'open');
            await evaluate('window.__review.auto=false;window.__review.phase="empty"');
            await headerReview();await wait(popup+'.innerText.includes("No new placement justified")');
            assert.equal(await evaluate(button('Accept',popup)+'.disabled'),true);
            await popupClick('Minimize');await wait('!document.querySelector(".placement-review")&&document.querySelector(".agent-message")');
            assert.equal(await evaluate('document.querySelector(".card-preview").innerText.includes("No new placement recommended")'),true);
            assert.equal(await evaluate('document.querySelector(".placement-operation")'),null);
            await click('Close card');await wait('!document.querySelector(".agent-message")');
            await headerReview();await wait(popup+'.innerText.includes("No new placement justified")');
            await popupClick('Close preview');await wait('!document.querySelector(".placement-review")&&document.querySelector(".agent-message")');
            await headerReview();await wait(popup+'.innerText.includes("No new placement justified")');
            await evaluate('window.__review.failPublish=true');await popupClick('Minimize');
            await wait(popup+'.querySelector("[role=alert]")?.textContent.includes("Permission denied")');
            assert.equal(await evaluate(popup+'.open'),true);
            await evaluate('window.__review.failPublish=false');await popupClick('Minimize');await wait('!document.querySelector(".placement-review")');
            await evaluate('window.__review.phase="ready"');await headerReview();await wait(popup+'.querySelector(".placement-relation")');
            await evaluate('window.__review.targetVersion++');await popupClick('Accept');
            await wait(popup+'.querySelector("[role=alert]")?.textContent.includes("workstream changed")');
            await evaluate('[...document.querySelectorAll(".placement-review button")].find(b=>b.textContent==="Refresh preview").click()');
            await wait(popup+'.querySelector("[aria-label=Accept]").disabled===false');await popupClick('Minimize');
            await wait('!document.querySelector(".placement-review")');
            const unchanged=await evaluate('window.__review.writes');
            await evaluate('window.__review.phase="pending"');await headerReview();
            await wait(popup+'.innerText.includes("waiting for indexing")');
            assert.equal(await evaluate(button('Accept',popup)+'.disabled'),true);
            assert.equal(await evaluate(button('Minimize',popup)+'.disabled'),true);
            await key('Escape');await wait('!document.querySelector(".placement-review")');
            await evaluate('window.__review.phase="error"');await headerReview();
            await wait(popup+'.querySelector("[role=alert]")?.textContent.includes("unavailable")');
            assert.equal(await evaluate(popup+'.open'),true);
            assert.equal(await evaluate('window.__review.writes'),unchanged);
            await key('Escape');await wait('!document.querySelector(".placement-review")');
            await evaluate('window.__review.phase="ready"');
            await evaluate('window.__review.addStandard()');await settled();
            assert.equal(await evaluate('document.querySelector("article[data-agent-message-id=standard] .compact-text").innerText.includes("Useful authored preview")'),true);
            assert.equal(await evaluate('document.body.innerText.includes("Acknowledge")'),false);
            assert.equal(await toolbar(),true);
            await evaluate('window.__review.width=300');await settled();
            const foot=await evaluate('(()=>{const c=document.querySelector("article[data-agent-message-id=standard]"),f=c.querySelector("footer"),r=c.getBoundingClientRect(),b=f.getBoundingClientRect(),p=c.querySelector(".card-preview").getBoundingClientRect();return{width:r.width,layoutWidth:c.offsetWidth,onlyTime:!f.querySelector(".message-from")&&f.innerText.trim()===f.querySelector("time").innerText.trim(),contained:b.left>=r.left&&b.right<=r.right&&b.bottom<=r.bottom&&c.scrollWidth<=c.clientWidth,noOverlap:p.bottom<=b.top};})()');
            assert.equal(foot.layoutWidth,240);assert.ok(foot.width>=240*.94-1&&foot.width<=240+1,'Actual fixed-layout card paint stays within the approved visual scale range');
            assert.ok(foot.onlyTime&&foot.contained&&foot.noOverlap,JSON.stringify(foot));
            await evaluate('document.querySelector("article[data-agent-message-id=standard] .message-title").click()');await settled();
            assert.ok(await evaluate('(()=>{const c=document.querySelector("article[data-agent-message-id=standard]"),f=c.querySelector("footer"),r=c.getBoundingClientRect(),b=f.getBoundingClientRect();return !!f.querySelector(".message-from")&&b.height>20&&b.left>=r.left&&b.right<=r.right&&b.bottom<=r.bottom&&c.scrollWidth<=c.clientWidth;})()'));
            await evaluate('document.querySelector("article[data-agent-message-id=standard] .message-title").click()');await settled();
            assert.equal(await evaluate('[...document.querySelectorAll(".agent-message-tile")].every(e=>Math.abs(e.getBoundingClientRect().height-document.querySelector(".agent-message-tile").getBoundingClientRect().height)<1)'),true);
            await evaluate('window.__review.width=900');await settled();
            await evaluate('document.querySelector("article[data-agent-message-id=standard] .message-title").click()');await settled();
            const samples=()=>evaluate('new Promise(resolve=>{const c=document.querySelector("article[data-agent-message-id=standard]"),a=[],start=performance.now();const tick=()=>{a.push({t:performance.now()-start,h:c.getBoundingClientRect().height});if(performance.now()-start<550)requestAnimationFrame(tick);else resolve(a);};tick();c.querySelector(".message-title").click();})');
            for(const sample of [await samples(),await samples()]){
              const start=sample[0].h,end=sample.at(-1).h,max=Math.max(...sample.map(s=>s.h));
              const step=Math.max(...sample.slice(1).map((s,i)=>Math.abs(s.h-sample[i].h)*Math.min(1,(1000/60)/Math.max(1,s.t-sample[i].t))));
              assert.ok(sample.length>=8&&max<=Math.max(start,end)+8&&step<=Math.abs(end-start)*.3+8,JSON.stringify({start,end,max,step}));
            }
            await click('More card actions');await wait('document.querySelector(".menu-items:popover-open [aria-label=Snooze]")');
            await click('Snooze');await wait('document.querySelector("dialog[open]:not(.placement-review)")');
            await evaluate('[...document.querySelectorAll("dialog button")].find(b=>b.getAttribute("aria-label")==="10 minutes").click()');
            await wait('!document.querySelector("dialog[open]")');
            await evaluate('window.__review.view="workstream"');await wait('document.querySelector("article[data-agent-message-id=standard]")');
            assert.equal(await evaluate('[...document.querySelectorAll(".agent-message")].some(e=>e.dataset.agentMessageId.startsWith("placement-"))'),false);
            assert.equal(await evaluate('window.__review.messages.some(m=>m.card?.type==="placement"&&m.status==="open")'),true);
            const beforeRecovery=await evaluate('window.__review.automatic');
            await evaluate('Object.assign(window.__review,{view:"topic",id:"pending-source",phase:"pending",auto:true,clock:true});void 0');
            await wait('window.__review.automatic === '+(beforeRecovery+1));
            await evaluate('window.__review.advance(60000)');
            await wait('document.querySelector(".placement-operation")?.innerText.includes("Automatic checks stopped")');
            assert.equal(await evaluate('window.__review.automatic'),beforeRecovery+6);
            await evaluate('window.__review.advance(120000)');
            assert.equal(await evaluate('window.__review.automatic'),beforeRecovery+6);
            assert.equal(await evaluate('document.querySelector(".placement-review,.agent-message")'),null);
            await evaluate('window.__review.phase="ready";window.__review.hold=true');
            await headerReview();await wait('window.__review.releases.length===1');
            await evaluate('window.__review.environment="second";window.__review.id="other-source"');
            await wait('!document.querySelector(".placement-review")');
            await evaluate('window.__review.releases.shift()()');
            await wait('document.querySelector(".agent-message")');
            assert.equal(await evaluate('document.querySelector(".placement-review")'),null);
            assert.equal(await evaluate('window.__review.maxInFlight'),1);
            await evaluate('window.__review.draft=true;window.__review.id="draft"');await frames();
            assert.equal(await evaluate('document.querySelector(".head-meta")'),null);
            assert.equal(await evaluate('document.getElementById("tab-related")!==null'),true);
            assert.equal(await evaluate('window.__review.saves.length'),0);
            assert.equal(await evaluate('window.__review.body'),'# Stored **Markdown**');
            }
            console.log('PLACEMENT_SCENARIO_COMPLETE:'+scenario);
          }catch(error){console.error(error);exitCode=1;}
          finally{
            if(window.webContents.debugger.isAttached())window.webContents.debugger.detach();
            const closed=once(window,'closed'),destroyed=once(window.webContents,'destroyed');
            window.close();await Promise.all([closed,destroyed]);
            console.log('PLACEMENT_TEARDOWN_COMPLETE');app.exit(exitCode);
          }
        });
      `);
      const env = { ...process.env, ELECTRON_RUN_AS_NODE: '' };
      const { stdout } = await promisify(execFile)(executable, [script], { env, timeout: 50000 });
      console.info(stdout.trim());
      expect(stdout).toContain('PLACEMENT_SCENARIO_COMPLETE:'+scenario);
      expect(stdout).toContain('PLACEMENT_TEARDOWN_COMPLETE');
    } finally { await vite.close(); await rm(directory, { recursive: true, force: true }); }
  }, 60000,
);
