import { expect, it } from 'vitest';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)(
  'expands alert cards in place while preserving deadlines, statuses, approval decisions and Snooze',
  async () => {
    const executable: unknown = createRequire(import.meta.url)('electron');
    if (typeof executable !== 'string') throw new Error('Electron executable is unavailable.');
    const directory = await mkdtemp(join(tmpdir(), 'working-memory-reminders-browser-'));
    const fixture = `
      <script>
        import RecentMessages from '/src/renderer/RecentMessages.svelte';
        import AgentMessageCallouts from '/src/renderer/documents/AgentMessageCallouts.svelte';
        import '/src/renderer/style.css';
        const initialMessage = {
          id: 'reminder-1', agentId: 'agent-1', agentName: 'Reminder Agent',
          title: 'Review X, Y, Z: the full alert title remains readable when expanded instead of being clipped to a compact preview',
          description: '**Authored reminder**\\n\\nRead the entire alert in this card, without a second box below the carousel. [Topic](working-memory://open/topic/fixture-topic) and [documentation](https://example.com/docs) stay usable.\\n\\n![Fixture attachment](wm-attachment:11111111-1111-1111-1111-111111111111)',
          recommendedAction: 'Review X, Y, Z.\\n\\n**Check the details**, then decide whether to acknowledge or resolve this alert.',
          category: 'reminder', severity: 'info', status: 'open', attention: false,
          dueAt: Math.floor(Date.now() / 1000) + 2, createdAt: 1, updatedAt: 1, topics: ['selected'], relations: [],
        };
        let message = $state(initialMessage);
        const ordinary = { ...initialMessage, id: 'ordinary-1', category: 'completion',
          dueAt: undefined, agentName: 'Other Agent', title: 'Ordinary history', createdAt: 2 };
        const extraMessages = ['completion', 'approval', 'error', 'request'].map(category => ({
          ...initialMessage, id: 'message-' + category, title: 'Message ' + category,
          category, description: 'Details for ' + category, dueAt: undefined,
          attention: category === 'error', severity: category === 'error' ? 'error' : 'info',
          createdAt: Math.floor(Date.now() / 1000) - 180,
        }));
        let moreMessages = $state(extraMessages);
        let otherScope = $state(false);
        const conversation = { key: 'conversation-1', journalId: 'conversation-1',
          status: 'succeeded', startedAt: Date.now(), userText: 'Conversation history',
          assistantText: 'Still visible', scope: {kind: 'Topic', id: 'selected'},
          entityRefs: [], attachments: [], tools: [] };
        const testState = window.__reminderTest = { calls: [], statusCalls: [], links: [], fail: false };
        testState.setDeadline = dueAt => { message = { ...message, dueAt }; };
        testState.clearDecision = () => { moreMessages = moreMessages.map(value => ({ ...value, decision: undefined })); };
        testState.removeMessage = id => { moreMessages = moreMessages.filter(value => value.id !== id); };
        testState.restoreMessages = () => { moreMessages = extraMessages; };
        testState.showOtherScope = () => { otherScope = true; };
        testState.setLongText = enabled => { message = { ...message,
          title: enabled ? initialMessage.title.repeat(4) : initialMessage.title,
          description: enabled ? initialMessage.description + '\\n\\n' +
            Array.from({length: 12}, (_, index) => 'Long paragraph ' + index + ': ' +
              'Full text must wrap naturally and remain selectable in a narrow document. '.repeat(5)).join('\\n\\n') +
            '\\n\\nEnd of the complete alert.' : initialMessage.description,
        }; };
        testState.setLongParagraph = () => { message = { ...message,
          description: 'One long paragraph must expand naturally without a blank overshoot or a sudden height jump. '.repeat(45),
        }; };
        const noop = () => {};
        async function snooze(id, dueAt) {
          testState.calls.push({ id, dueAt });
          if (testState.hold) await new Promise(resolve => { testState.release = resolve; });
          if (testState.fail) throw new Error('Snooze failed');
          message = { ...message, dueAt, status: 'open', attention: false };
        }
        function setStatus(id, status) {
          testState.statusCalls.push({id, status});
          if (id === message.id) message = { ...message, status, attention: false };
          else moreMessages = moreMessages.map(value => value.id === id ? { ...value, status, attention: false } : value);
        }
        async function recordDecision(id, outcome, decidedBy) {
          moreMessages = moreMessages.map(value => value.id === id
            ? { ...value, decision: {outcome, decided_by: decidedBy} } : value);
        }
      </script>
      <svelte:document onclick={event => {
        const link = event.target.closest('a');
        if (link) { event.preventDefault(); testState.links.push(link.href); }
      }} />
      <div class="document-reminders">
        <AgentMessageCallouts agentMessages={[message, ...moreMessages]} onSetAgentMessageStatus={setStatus}
          onRecordDecision={recordDecision} onSnooze={snooze} attachmentBaseUrl={window.location.origin + '/selected-environment'} />
      </div>
      {#if otherScope}
        <AgentMessageCallouts agentMessages={[message]} onSetAgentMessageStatus={setStatus} />
      {/if}
      <RecentMessages runs={[conversation]} agentMessages={[message, ...moreMessages, ordinary]} humanName="Human" expanded
        context={{kind: 'topic', routeKind: 'topic', identifier: 'selected', title: 'Selected'}}
        onReload={noop}
        unreadResponses={[]} onViewed={noop} onFocus={noop} onRetry={noop} runBlocked={() => false}
        onInspect={noop} onOpen={noop} attachmentUrl={() => ''} assistantFallback={() => ''}
        onResolve={noop} onSetAgentMessageStatus={setStatus} onSnooze={snooze} />
      <style>
        :global(body) { overflow: auto; }
        .document-reminders { max-width: 900px; margin: 12px auto; padding: 0 8px; }
      </style>
    `;
    const server = await createServer({
      configFile: false, root: fileURLToPath(new URL('..', import.meta.url)),
      cacheDir: join(directory, 'vite-cache'), optimizeDeps: { include: ['svelte', 'markdown-it', 'chrono-node'] },
      plugins: [{
        name: 'reminders-browser-fixture',
        resolveId: id => ['/reminders-fixture.svelte', '/reminders-fixture.js'].includes(id) ? `\0${id.slice(1)}` : undefined,
        load: id => id === '\0reminders-fixture.svelte' ? fixture
          : id === '\0reminders-fixture.js' ? 'import {mount} from "svelte"; import Fixture from "/reminders-fixture.svelte"; mount(Fixture, {target: document.querySelector("main")});'
          : undefined,
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (req.url === '/selected-environment/attachments/11111111-1111-1111-1111-111111111111') {
              res.setHeader('content-type', 'image/svg+xml');
              res.end('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="32"><rect width="160" height="32" fill="#eee9ec"/><text x="8" y="21" font-size="12">Fixture attachment</text></svg>');
              return;
            }
            if (req.url !== '/reminders-test.html') { next(); return; }
            res.setHeader('content-type', 'text/html');
            res.end('<!doctype html><html><body><main></main><script type="module" src="/reminders-fixture.js"></script></body></html>');
          });
        },
      }, svelte()],
      server: { host: '127.0.0.1', port: 0 }, appType: 'custom',
    });
    try {
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === 'string') throw new Error('Reminder fixture did not bind a TCP port.');
      const script = join(directory, 'reminders-test.cjs');
      await writeFile(script, `
        const { app, BrowserWindow } = require('electron');
        const assert = require('node:assert/strict');
        app.setPath('userData', ${JSON.stringify(join(directory, 'profile'))});
        app.whenReady().then(async () => {
          const window = new BrowserWindow({ show: false, width: 1000, height: 800, useContentSize: true,
            webPreferences: {offscreen: true, backgroundThrottling: false} });
          window.webContents.on('console-message', event => { if (event.level === 'error') console.error(event.message); });
          const evaluate = async code => {
            try { return await window.webContents.executeJavaScript(code); }
            catch (error) { throw new Error('Renderer evaluation failed: ' + code, {cause: error}); }
          };
          const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
          async function wait(code) {
            const until = Date.now() + 7000;
            while (Date.now() < until) {
              if (await evaluate(code)) return;
              await delay(20);
            }
            throw new Error('Timed out: ' + code + '\\n' + await evaluate('document.body.innerText'));
          }
          const card = 'document.querySelector(\\'.agent-message-slider article[data-agent-message-id="reminder-1"]\\')';
          const tile = 'document.querySelector(\\'.agent-message-slider article[data-agent-message-id="reminder-1"]\\')';
          const click = label => evaluate('Array.from(' + card + '.querySelectorAll("button")).find(button => button.textContent.trim() === ' + JSON.stringify(label) + ').click()');
          const clickPreview = label => evaluate(tile + '.querySelector(' + JSON.stringify('[aria-label="' + label + '"]') + ').click()');
          const dialog = 'document.querySelector("dialog[open]")';
          const clickDialog = label => evaluate('Array.from(' + dialog + '.querySelectorAll("button")).find(button => (button.getAttribute("aria-label") || button.textContent.trim()) === ' + JSON.stringify(label) + ').click()');
          const enterCustom = value => evaluate('(() => { const input = ' + dialog + '.querySelector("input"); input.value = ' + JSON.stringify(value) + '; input.dispatchEvent(new Event("input", {bubbles:true})); })()');
          const escape = async () => {
            await key('Escape');
            await delay(50);
          };
          const key = async keyCode => {
            const keys = {Return: ['Enter', 'Enter', 13, '\\r'], Space: [' ', 'Space', 32, ' '], Escape: ['Escape', 'Escape', 27, '']};
            const [key, code, windowsVirtualKeyCode, text] = keys[keyCode];
            for (const type of ['keyDown', 'keyUp']) {
              await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {type, key, code, windowsVirtualKeyCode,
                ...(type === 'keyDown' ? {text} : {})});
            }
            await delay(30);
          };
          const settled = async () => {
            await wait('document.getAnimations().every(animation => animation.playState === "finished")');
            await delay(50);
          };
          const geometryOf = target => evaluate('(() => { const r = ' + target + '.getBoundingClientRect(); return {width:r.width, height:r.height, left:r.left, right:r.right, top:r.top, bottom:r.bottom}; })()');
          const assertHeaderActions = async target => {
            const geometry = await evaluate('(() => { const card = ' + target + '; const header = card.querySelector("header"); const controls = header.querySelector(".header-controls"); const title = header.querySelector(".message-title"); const rect = element => { const r = element.getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}; }; return {card:rect(card),header:rect(header),controls:rect(controls),title:rect(title),titleClipped:!card.classList.contains("compact") && title.scrollHeight > title.clientHeight,buttons:[...controls.querySelectorAll("button")].map(rect),outsideStatus:[...card.querySelectorAll("[aria-label=Acknowledge], [aria-label=Resolve], [aria-label=Reopen]")].some(button => !header.contains(button)),minimizeCount:card.querySelectorAll("[aria-label=\\'Minimize alert\\']").length,outsideMinimize:[...card.querySelectorAll("[aria-label=\\'Minimize alert\\']")].some(button => !header.contains(button))}; })()');
            assert.equal(geometry.outsideStatus, false, 'Lifecycle actions belong in the header');
            assert.equal(geometry.outsideMinimize, false, 'There must be no footer minimize');
            assert.ok(geometry.minimizeCount <= 1);
            assert.ok(Math.abs(geometry.controls.right - geometry.card.right + 11) < 2,
              'Header controls align with the upper-right content edge: ' + JSON.stringify(geometry));
            assert.ok(Math.abs(geometry.controls.top - geometry.card.top - 11) < 2);
            assert.ok(geometry.title.width >= Math.min(140, geometry.header.width) && geometry.title.height > 0,
              'The title must remain readable instead of being squeezed beside the toolbar: ' + JSON.stringify(geometry));
            assert.equal(geometry.titleClipped, false);
            assert.ok(geometry.title.left >= geometry.header.left && geometry.title.right <= geometry.header.right + 1);
            assert.ok(geometry.title.top >= geometry.controls.bottom - 1 || geometry.title.right <= geometry.controls.left,
              'Title and header controls must not overlap');
            for (const [index, button] of geometry.buttons.entries()) {
              assert.ok(button.width >= 30 && button.left >= geometry.header.left && button.right <= geometry.header.right + 1);
              assert.ok(Math.abs(button.top - geometry.controls.top) < 1 && button.bottom <= geometry.header.bottom + 1,
                'Lifecycle and expand/minimize buttons share one aligned header row: ' + JSON.stringify(geometry));
              if (index) assert.ok(geometry.buttons[index - 1].right <= button.left);
            }
          };
          const assertPrimary = async (target, label) => {
            assert.deepEqual(await evaluate('Array.from(' + target + '.querySelectorAll(".primary-action")).map(button => button.getAttribute("aria-label"))'), label ? [label] : []);
            if (label) {
              const style = await evaluate('(() => { const button = ' + target + '.querySelector(".primary-action"); const style = getComputedStyle(button); return {background: style.backgroundColor, border: style.borderColor, color: style.color, icon: getComputedStyle(button.querySelector(".codicon")).color}; })()');
              assert.deepEqual(style, {background: 'rgba(0, 0, 0, 0)', border: 'rgb(189, 31, 102)', color: 'rgb(189, 31, 102)', icon: 'rgb(189, 31, 102)'});
            }
          };
          await window.loadURL('http://127.0.0.1:${address.port}/reminders-test.html');
          window.webContents.debugger.attach('1.3');
          await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
            features: [{name: 'prefers-reduced-motion', value: 'no-preference'}],
          });
          await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled: true});
          await wait(tile);
          assert.deepEqual(await evaluate('({width:innerWidth,height:innerHeight})'), {width:1000,height:800});
          assert.equal(await evaluate('document.querySelectorAll(' + JSON.stringify('article[data-agent-message-id="reminder-1"]') + ').length'), 1);
          assert.equal(await evaluate('document.querySelector(".agent-message-stage")'), null);
          assert.equal(await evaluate('document.querySelectorAll(".agent-message-tile").length'), 5);
          const slider = await evaluate('(() => { const s = document.querySelector(".agent-message-slider"); return {width: s.clientWidth, scrollWidth: s.scrollWidth, tileWidth: s.querySelector(".agent-message-tile").getBoundingClientRect().width}; })()');
          assert.ok(Math.abs(slider.tileWidth - 240) < 1);
          assert.ok(slider.scrollWidth > slider.width);
          assert.equal(await evaluate('getComputedStyle(' + tile + ').borderLeftColor'), 'rgb(163, 163, 163)');
          assert.deepEqual(await evaluate('Array.from(' + tile + '.querySelectorAll(".message-actions button")).map(button => button.getAttribute("aria-label"))'),
            ['Acknowledge', 'Resolve', 'Snooze']);
          assert.equal(await evaluate(tile + '.querySelector(".show-full-alert").getAttribute("aria-expanded")'), 'false');
          await assertHeaderActions(tile);
          const compactGeometry = await geometryOf(tile);
          await evaluate('window.__originalReminderArticle = ' + tile);
          assert.equal(await evaluate('Array.from(document.querySelectorAll(".agent-message-slider .message-actions button")).every(button => button.textContent.trim() === "" && button.title === button.getAttribute("aria-label") && button.querySelector(".codicon[aria-hidden=true]") && button.getBoundingClientRect().width >= 30)'), true);
          assert.equal(await evaluate(tile + '.querySelector("[aria-label=Acknowledge] .codicon-verified") !== null'), true);
          assert.equal(await evaluate(tile + '.querySelector("[aria-label=Resolve] .codicon-archive") !== null'), true);
          await assertPrimary(tile, 'Acknowledge');
          await evaluate('document.fonts.ready');
          assert.equal(await evaluate('getComputedStyle(' + tile + '.querySelector(".codicon"), "::before").content.length > 2'), true);
          assert.equal(await evaluate('document.fonts.check("16px codicon")'), true);
          await clickPreview('Acknowledge');
          await wait(tile + '.querySelector("[aria-label=Reopen]")');
          assert.equal(await evaluate(tile + '.querySelector(".show-full-alert").getAttribute("aria-expanded")'), 'false');
          await assertPrimary(tile, 'Resolve');
          await clickPreview('Resolve');
          await wait('!' + tile + '.querySelector("[aria-label=Resolve]")');
          assert.equal(await evaluate(tile + '.querySelector(".show-full-alert").getAttribute("aria-expanded")'), 'false');
          await clickPreview('Reopen');
          await wait(tile + '.querySelector("[aria-label=Acknowledge]")');
          await assertPrimary(tile, 'Acknowledge');
          assert.equal(await evaluate('document.querySelector(".agent-message-stage")'), null);
          const approvalTile = 'document.querySelector(\\'.agent-message-slider article[data-agent-message-id="message-approval"]\\')';
          assert.equal(await evaluate(approvalTile + '.querySelector("[aria-label=\\'Record rejected\\']").disabled'), true);
          await evaluate('const recorder = ' + approvalTile + '.querySelector("input"); recorder.value = "Human"; recorder.dispatchEvent(new Event("input", {bubbles:true}));');
          await evaluate(approvalTile + '.querySelector("[aria-label=\\'Record rejected\\']").click()');
          await wait(approvalTile + '.querySelector(".approval-decision")?.textContent.includes("rejected")');
          await evaluate('window.__reminderTest.clearDecision()');
          assert.ok(await evaluate('(() => { const s = document.querySelector(".agent-message-slider"); s.scrollLeft = 100; return s.scrollLeft > 0; })()'));
          const statusCalls = await evaluate('window.__reminderTest.statusCalls.length');
          await evaluate(tile + '.querySelector(".show-full-alert").focus()');
          assert.equal(await evaluate('document.activeElement === ' + tile + '.querySelector(".show-full-alert")'), true);
          await key('Return');
          await wait(tile + '.querySelector("[aria-label=\\'Minimize alert\\']")');
          await wait('document.getAnimations().some(animation => animation.playState === "running")');
          await settled();
          const expandedGeometry = await geometryOf(card);
          await wait('(() => { const r = ' + card + '.getBoundingClientRect(); const s = document.querySelector(".agent-message-slider").getBoundingClientRect(); return r.left >= s.left - 1 && r.right <= s.right + 1; })()');
          assert.ok(expandedGeometry.width > 800 && expandedGeometry.width > compactGeometry.width * 3);
          assert.ok(expandedGeometry.height > compactGeometry.height + 100);
          await assertHeaderActions(card);
          assert.equal(await evaluate(card + ' === window.__originalReminderArticle'), true);
          assert.equal(await evaluate('document.querySelectorAll(' + JSON.stringify('article[data-agent-message-id="reminder-1"]') + ').length'), 1);
          assert.equal(await evaluate('document.querySelector(".agent-message-stage")'), null);
          assert.equal(await evaluate(card + '.querySelector(".markdown-body strong").textContent'), 'Authored reminder');
          assert.equal(await evaluate(card + '.textContent.includes("Check the details")'), true);
          assert.equal(await evaluate(card + '.querySelector(".message-title").scrollHeight <= ' + card + '.querySelector(".message-title").clientHeight'), true);
          assert.equal(await evaluate(card + '.querySelector(".show-full-alert .codicon-collapse-all") !== null'), true);
          assert.equal(await evaluate('document.activeElement === ' + card + '.querySelector(".show-full-alert")'), true);
          assert.equal(await evaluate('(() => { const button = ' + card + '.querySelector(".show-full-alert"); const content = document.getElementById(button.getAttribute("aria-controls")); return button.getAttribute("aria-expanded") === "true" && ' + card + '.contains(content) && content.textContent.includes("Authored reminder"); })()'), true);
          assert.equal(await evaluate('Array.from(document.querySelectorAll(".agent-message-tile:not(.expanded)")).every(tile => Math.abs(tile.getBoundingClientRect().width - 240) < 1 && tile.getBoundingClientRect().height < ' + expandedGeometry.height + ')'), true);
          assert.equal(await evaluate(card + '.querySelector("img").src'), 'http://127.0.0.1:${address.port}/selected-environment/attachments/11111111-1111-1111-1111-111111111111');
          await evaluate(card + '.querySelector("a[href^=\\'working-memory:\\']").click()');
          await evaluate(card + '.querySelector("a[href^=\\'https:\\']").click()');
          await evaluate(card + '.querySelector(".markdown-body strong").click()');
          assert.deepEqual(await evaluate('window.__reminderTest.links'), ['working-memory://open/topic/fixture-topic', 'https://example.com/docs']);
          await evaluate('(() => { const range = document.createRange(); range.selectNodeContents(' + card + '.querySelector(".markdown-body")); getSelection().removeAllRanges(); getSelection().addRange(range); })()');
          assert.equal(await evaluate('getSelection().toString().includes("Authored reminder")'), true);
          assert.equal(await evaluate(tile + '.classList.contains("selected")'), true);
          assert.equal(await evaluate('window.__reminderTest.statusCalls.length'), statusCalls);
          await evaluate('getSelection().removeAllRanges(); ' + card + '.querySelector(".show-full-alert").focus()');
          await key('Space');
          await wait(tile + '.querySelector(".show-full-alert").getAttribute("aria-expanded") === "false"');
          await settled();
          assert.ok(Math.abs((await geometryOf(tile)).width - 240) < 1);
          assert.equal(await evaluate(tile + '.querySelector(".markdown-body")'), null);
          assert.equal(await evaluate('document.activeElement === ' + card + '.querySelector(".show-full-alert")'), true);
          await evaluate('window.__reminderTest.setLongParagraph()');
          const sampleToggle = () => evaluate('new Promise(resolve => { const card = ' + tile + '; const samples = []; const started = performance.now(); const sample = () => { const r = card.getBoundingClientRect(); samples.push({time:performance.now()-started,width:r.width,height:r.height}); if(performance.now()-started < 550) requestAnimationFrame(sample); else resolve(samples); }; sample(); card.querySelector(".show-full-alert").click(); })');
          const opening = await sampleToggle();
          const closing = await sampleToggle();
          const animationMetrics = [opening, closing].map(samples => ({
            start:samples[0].height, end:samples.at(-1).height, max:Math.max(...samples.map(sample => sample.height)),
            // Normalize dropped rAF intervals on loaded CI to a nominal 60 Hz frame.
            maxStep:Math.max(...samples.slice(1).map((sample,index) => Math.abs(sample.height-samples[index].height)
              * Math.min(1, (1000 / 60) / Math.max(1, sample.time-samples[index].time)))),
            samples:samples.length,
          }));
          console.log('alert animation metrics: ' + JSON.stringify(animationMetrics));
          for (const metrics of animationMetrics) {
            assert.ok(metrics.samples >= 8, 'Sample the visible transition across frames');
            assert.ok(metrics.max <= Math.max(metrics.start, metrics.end) + 8,
              'No blank height overshoot: ' + JSON.stringify(metrics));
            assert.ok(metrics.maxStep <= Math.abs(metrics.end - metrics.start) * .3 + 8,
              'No single-frame height snap: ' + JSON.stringify(metrics));
          }
          await evaluate('window.__reminderTest.setLongText(false)');
          await evaluate(tile + '.querySelector(".message-title").focus()');
          await key('Return');
          await wait(tile + '.querySelector(".markdown-body")');
          await settled();

          const completionTile = 'document.querySelector(\\'.agent-message-slider article[data-agent-message-id="message-completion"]\\')';
          await evaluate(completionTile + '.querySelector(".show-full-alert").click()');
          await wait(completionTile + '.textContent.includes("Details for completion")');
          await settled();
          await wait('(() => { const r = ' + completionTile + '.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; })()');
          assert.equal(await evaluate(tile + '.querySelector(".markdown-body")'), null);
          assert.equal(await evaluate('document.querySelectorAll(".agent-message-tile.expanded").length'), 1);
          const completionGeometry = await geometryOf(completionTile);
          assert.ok(completionGeometry.left >= 0 && completionGeometry.right <= 1000);
          assert.equal(await evaluate(completionTile + '.querySelector(".message-time").textContent'), 'Received 3 minutes ago');
          assert.equal(await evaluate(completionTile + '.querySelector("[aria-label=Snooze]")'), null);
          for (const [action, label] of [['Acknowledge', 'Acknowledged'], ['Resolve', 'Resolved'], ['Reopen', 'Received 3 minutes ago']]) {
            await evaluate(completionTile + '.querySelector("[aria-label=' + action + ']").click()');
            await wait(completionTile + '.querySelector(".message-time").textContent === ' + JSON.stringify(label));
            assert.equal(await evaluate(completionTile + '.querySelector(".message-time").textContent'), label);
            assert.equal(await evaluate(completionTile + '.querySelector(".show-full-alert").getAttribute("aria-expanded")'), 'true');
          }
          await evaluate(approvalTile + '.querySelector(".show-full-alert").click()');
          await wait(approvalTile + '.querySelector(".show-full-alert").getAttribute("aria-expanded") === "true"');
          assert.equal(await evaluate(approvalTile + '.querySelector(".approval-notice").textContent.includes("not authorization")'), true);
          await evaluate(approvalTile + '.querySelector("input").focus()');
          await evaluate(approvalTile + '.querySelector("[aria-label=\\'Record approved\\']").click()');
          await wait(approvalTile + '.querySelector(".approval-decision")?.textContent.includes("approved")');
          assert.equal(await evaluate(approvalTile + '.querySelector(".show-full-alert").getAttribute("aria-expanded")'), 'true');
          const errorTile = 'document.querySelector(\\'.agent-message-slider article[data-agent-message-id="message-error"]\\')';
          await evaluate(errorTile + '.querySelector(".show-full-alert").click()');
          await wait(errorTile + '.textContent.includes("Details for error")');
          assert.equal(await evaluate('getComputedStyle(' + errorTile + ').borderLeftColor'), 'rgb(196, 43, 28)');
          const requestTile = 'document.querySelector(\\'.agent-message-slider article[data-agent-message-id="message-request"]\\')';
          await evaluate(requestTile + '.querySelector(".message-title").click()');
          await wait(requestTile + '.textContent.includes("Details for request")');
          await evaluate('window.__reminderTest.removeMessage("message-request")');
          await wait('!' + requestTile + ' && !document.querySelector(".agent-message-tile.expanded")');
          await evaluate('window.__reminderTest.restoreMessages()');
          await wait(requestTile);
          assert.equal(await evaluate(requestTile + '.querySelector(".show-full-alert").getAttribute("aria-expanded")'), 'false');
          await evaluate(tile + '.querySelector(".show-full-alert").click()');
          await wait(card + '.querySelector(".markdown-body")');
          await settled();
          window.setContentSize(360, 780);
          await wait('innerWidth === 360 && innerHeight === 780');
          await settled();
          assert.ok((await geometryOf(card)).width <= 344);
          assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
          await wait('(() => { const r = ' + card + '.getBoundingClientRect(); const s = document.querySelector(".agent-message-slider").getBoundingClientRect(); return r.left >= s.left - 1 && r.right <= s.right + 1; })()');
          await evaluate('scrollTo(0,0)');
          await assertHeaderActions(card);
          for (const [action, expected] of [['Acknowledge', 'acknowledged'], ['Resolve', 'resolved'], ['Reopen', 'open']]) {
            await evaluate(card + '.querySelector("header [aria-label=' + action + ']").click()');
            await wait('window.__reminderTest.statusCalls.at(-1)?.status === ' + JSON.stringify(expected));
            assert.equal(await evaluate(card + '.querySelector(".show-full-alert").getAttribute("aria-expanded")'), 'true');
          }
          await assertHeaderActions(card);
          await evaluate('window.__reminderTest.setLongText(true)');
          await settled();
          assert.ok((await geometryOf(card)).height > 780);
          assert.equal(await evaluate(card + '.querySelector(".message-title").scrollHeight <= ' + card + '.querySelector(".message-title").clientHeight'), true);
          assert.equal(await evaluate(card + '.scrollWidth <= ' + card + '.clientWidth'), true);
          assert.equal(await evaluate('(() => { const article = ' + card + '; const last = article.querySelector(".markdown-body").lastElementChild; return last.textContent === "End of the complete alert." && last.getBoundingClientRect().bottom < article.getBoundingClientRect().bottom; })()'), true);
          await evaluate(card + '.querySelector(".show-full-alert").scrollIntoView({block:"center"})');
          const minimizeGeometry = await geometryOf(card + '.querySelector(".show-full-alert")');
          assert.ok(minimizeGeometry.top >= 0 && minimizeGeometry.bottom <= 780);
          await evaluate(card + '.querySelector(".show-full-alert").focus()');
          await key('Space');
          await settled();
          assert.equal(await evaluate(tile + '.querySelector(".markdown-body")'), null);
          assert.equal(await evaluate('document.activeElement === ' + tile + '.querySelector(".show-full-alert")'), true);
          await assertHeaderActions(tile);
          await evaluate('window.__reminderTest.setLongText(false)');
          window.setContentSize(1000, 800);
          await wait('innerWidth === 1000 && innerHeight === 800');
          await evaluate(tile + '.querySelector(".message-title").click()');
          await settled();
          await evaluate('scrollTo(0,0)');
          assert.equal(await evaluate('Array.from(' + card + '.querySelectorAll(".message-actions button")).every(button => button.textContent.trim() === button.getAttribute("aria-label") && button.querySelector(".codicon[aria-hidden=true]"))'), true);
          assert.equal(await evaluate(card + '.querySelector("[aria-label=Acknowledge] .codicon-verified") !== null'), true);
          assert.equal(await evaluate(card + '.querySelector("[aria-label=Resolve] .codicon-archive") !== null'), true);
          await assertPrimary(card, 'Acknowledge');
          assert.equal(await evaluate('document.querySelector(".document-reminders").contains(' + card + ')'), true);
          assert.equal(await evaluate('document.querySelector(".scope-preview").querySelector(' + JSON.stringify('[data-agent-message-id="reminder-1"]') + ')'), null);
          assert.equal(await evaluate('document.querySelector(".scope-preview").textContent.includes("Ordinary history")'), false);
          assert.equal(await evaluate('document.querySelector(".scope-preview").textContent.includes("Conversation history")'), true);
          assert.equal(await evaluate('document.querySelector(".scope-preview [data-agent-message-id]")'), null);
          assert.equal(await evaluate('document.querySelector(".reminder-list")'), null);
          const geometry = await evaluate('(() => { const c = ' + card + '; const deadline = c.querySelector(".message-time").getBoundingClientRect(); const requester = c.querySelector(".message-meta .message-from").getBoundingClientRect(); return {right: c.getBoundingClientRect().right, deadlineRight: deadline.right, deadlineTop: deadline.top, requesterRight: requester.right, requesterBottom: requester.bottom}; })()');
          assert.ok(Math.abs(geometry.right - geometry.deadlineRight - 11) < 2);
          assert.ok(Math.abs(geometry.deadlineRight - geometry.requesterRight) < 2);
          assert.ok(geometry.requesterBottom < geometry.deadlineTop);
          assert.equal(await evaluate('getComputedStyle(' + card + '.querySelector(".message-from")).fontWeight'), '400');
          assert.equal(await evaluate('getComputedStyle(' + card + '.querySelector(".message-from")).color'),
            await evaluate('(() => { const e = document.createElement("span"); e.style.color = "var(--vscode-descriptionForeground, #777)"; document.body.append(e); const color = getComputedStyle(e).color; e.remove(); return color; })()'));
          await wait(card + '.classList.contains("overdue") && ' + card + '.querySelector(".message-time").textContent.includes("ago")');
          await wait(tile + '.classList.contains("overdue")');
          assert.equal(await evaluate('getComputedStyle(' + tile + ').borderLeftColor'), 'rgb(196, 43, 28)');
          assert.equal(await evaluate(card + '.querySelector("header").textContent.includes("info")'), false);
          await evaluate('window.__reminderTest.setDeadline(Math.floor(Date.now() / 1000) - 180)');
          await wait(card + '.querySelector(".message-time").textContent === "Due 3 minutes ago"');
          await click('Acknowledge');
          await wait('!' + card + '.classList.contains("overdue") && !document.querySelector(".reminder-list")');
          await assertPrimary(card, 'Resolve');
          await assertPrimary(tile, 'Resolve');
          await evaluate(card + '.querySelector("[aria-label=Snooze]").focus()');
          await click('Snooze');
          await wait(dialog);
          assert.equal(await evaluate(dialog + '.matches(":modal")'), true);
          assert.deepEqual(await evaluate('Array.from(' + dialog + '.querySelectorAll(".presets button")).map(button => button.getAttribute("aria-label"))'),
            ['10 minutes', '1 hour', 'Tomorrow', 'Next week']);
          assert.equal(await evaluate('document.querySelector(".snooze-controls")'), null);
          await escape();
          await wait('!' + dialog);
          assert.equal(await evaluate('window.__reminderTest.calls.length'), 0);
          assert.equal(await evaluate('document.activeElement === ' + card + '.querySelector("[aria-label=Snooze]")'), true);
          await click('Snooze');
          await wait(dialog);
          await evaluate('window.__reminderTest.fail = true');
          await clickDialog('1 hour');
          await wait(dialog + '.querySelector("[role=alert]")?.textContent === "Snooze failed"');
          await evaluate('window.__reminderTest.fail = false; window.__reminderTest.hold = true');
          await clickDialog('1 hour');
          await wait(dialog + '.querySelector("button").disabled');
          await escape();
          assert.equal(await evaluate(dialog + ' !== null'), true, 'Snooze dialog must stay open while saving');
          assert.equal(await evaluate('window.__reminderTest.calls.length'), 2);
          await evaluate('window.__reminderTest.hold = false; window.__reminderTest.release()');
          await wait('!' + dialog + ' && !' + card + '.classList.contains("overdue")');
          const preset = await evaluate('window.__reminderTest.calls.at(-1)');
          assert.equal(preset.id, 'reminder-1');
          assert.ok(Math.abs(preset.dueAt - Math.floor(Date.now() / 1000) - 3600) < 3);
          await evaluate('window.__reminderTest.setDeadline(Math.floor(Date.now() / 1000) + 8 * 60 + 10)');
          await wait(card + '.querySelector(".message-time").textContent === "Due in 8 minutes"');
          await click('Snooze');
          await wait(dialog);
          await clickDialog('Custom');
          await wait(dialog + '.querySelector("input") === document.activeElement');
          assert.equal(await evaluate('Array.from(' + dialog + '.querySelectorAll("button")).some(button => button.textContent.trim() === "Custom")'), false);
          await enterCustom('not a date');
          await wait(dialog + '.querySelector("input").getAttribute("aria-invalid") === "true"');
          assert.equal(await evaluate(dialog + '.querySelector("button[type=submit]").disabled'), true);
          await enterCustom('yesterday');
          await wait(dialog + '.querySelector("#custom-snooze-preview").textContent.includes("future")');
          await enterCustom('tomorrow or Friday');
          await wait(dialog + '.querySelector("#custom-snooze-preview").textContent.includes("one date")');
          for (const invalid of ['tomorrow at 25:00', 'every day at 9am']) {
            await enterCustom(invalid);
            await wait(dialog + '.querySelector("#custom-snooze-preview").textContent.includes("entire time expression")');
            assert.equal(await evaluate(dialog + '.querySelector("input").getAttribute("aria-invalid")'), 'true');
            assert.equal(await evaluate(dialog + '.querySelector("button[type=submit]").disabled'), true);
            assert.equal(await evaluate(dialog + '.querySelector("time")'), null);
            await evaluate(dialog + '.querySelector("form").requestSubmit()');
            assert.equal(await evaluate('window.__reminderTest.calls.length'), 2);
          }
          assert.equal(await evaluate('window.__reminderTest.calls.length'), 2);
          await enterCustom('in 45 minutes');
          await wait(dialog + '.querySelector("time")');
          const customDeadline = await evaluate('Date.parse(' + dialog + '.querySelector("time").dateTime) / 1000');
          assert.ok(Math.abs(customDeadline - Math.floor(Date.now() / 1000) - 2700) < 3);
          await evaluate(dialog + '.querySelector("form").requestSubmit()');
          await wait('window.__reminderTest.calls.length === 3 && !' + dialog);
          assert.equal(await evaluate('window.__reminderTest.calls.at(-1).dueAt'), customDeadline);
          await click('Resolve');
          await wait('!' + card + '.classList.contains("overdue") && !document.querySelector(".reminder-list")');
          await assertPrimary(card, null);
          await assertPrimary(tile, null);
          assert.equal(await evaluate('Array.from(' + card + '.querySelectorAll("button")).some(button => button.textContent.trim() === "Snooze")'), false);
          assert.equal(await evaluate(tile + '.querySelector("[aria-label=Snooze]")'), null);
          await clickPreview('Reopen');
          await wait(tile + '.querySelector("[aria-label=Snooze]")');
          await assertPrimary(card, 'Acknowledge');
          await assertPrimary(tile, 'Acknowledge');
          await evaluate(card + '.querySelector(".show-full-alert").click()');
          await wait(card + '.querySelector(".show-full-alert").getAttribute("aria-expanded") === "false"');
          await settled();
          await clickPreview('Snooze');
          await wait(dialog);
          assert.equal(await evaluate('(() => { const r = ' + dialog + '.getBoundingClientRect(); return r.width > 240 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; })()'), true);
          await evaluate('window.__reminderTest.fail = true');
          await clickDialog('10 minutes');
          await wait(dialog + '.querySelector("[role=alert]")?.textContent === "Snooze failed"');
          await evaluate('window.__reminderTest.fail = false');
          await clickDialog('10 minutes');
          await wait('!' + dialog);
          assert.ok(Math.abs(await evaluate('window.__reminderTest.calls.at(-1).dueAt') - Math.floor(Date.now() / 1000) - 600) < 3);
          for (const label of ['Tomorrow', 'Next week']) {
            await clickPreview('Snooze');
            await wait(dialog);
            const expected = await evaluate('(() => { const date = new Date(); date.setDate(date.getDate() + (' + JSON.stringify(label) + ' === "Tomorrow" ? 1 : (8 - date.getDay()) % 7 || 7)); date.setHours(9,0,0,0); return date.getTime() / 1000; })()');
            await clickDialog(label);
            await wait('!' + dialog);
            assert.equal(await evaluate('window.__reminderTest.calls.at(-1).dueAt'), expected);
          }
          await clickPreview('Snooze');
          await wait(dialog);
          const beforeCancel = await evaluate('window.__reminderTest.calls.length');
          await clickDialog('Cancel');
          await wait('!' + dialog);
          assert.equal(await evaluate('window.__reminderTest.calls.length'), beforeCancel);
          assert.equal(await evaluate(tile + '.scrollWidth <= ' + tile + '.clientWidth'), true);
          await clickPreview('Resolve');
          await wait(tile + '.querySelector("[aria-label=Reopen]") && !' + tile + '.querySelector("[aria-label=Snooze]")');
          await assertPrimary(tile, null);
          await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
            features: [{name: 'prefers-reduced-motion', value: 'reduce'}],
          });
          await wait('matchMedia("(prefers-reduced-motion: reduce)").matches');
          await evaluate(tile + '.querySelector(".show-full-alert").click()');
          await wait(tile + '.querySelector(".markdown-body")');
          assert.ok((await geometryOf(card)).width > 800);
          assert.equal(await evaluate('document.getAnimations().some(animation => animation.playState === "running")'), false);
          assert.equal(await evaluate('getComputedStyle(document.querySelector(".agent-message-slider")).scrollBehavior'), 'auto');
          await evaluate(tile + '.querySelector(".message-title").focus()');
          await key('Space');
          await wait('!' + tile + '.querySelector(".markdown-body")');
          assert.ok(Math.abs((await geometryOf(tile)).width - 240) < 1);
          assert.equal(await evaluate('document.getAnimations().some(animation => animation.playState === "running")'), false);
          await evaluate('window.__reminderTest.showOtherScope()');
          await wait('document.querySelectorAll(".agent-message-slider").length === 2');
          assert.equal(await evaluate('(() => { const ids = [...document.querySelectorAll("[id]")].map(element => element.id); return new Set(ids).size === ids.length; })()'), true);
          assert.equal(await evaluate('Array.from(document.querySelectorAll(".message-title, .show-full-alert")).every(button => { const controlled = document.getElementById(button.getAttribute("aria-controls")); return controlled && button.closest("article").contains(controlled); })'), true);
          assert.equal(await evaluate('document.querySelector("button button")'), null);
          window.webContents.debugger.detach();
          console.log('alerts-browser: in-place expansion, animation, keyboard, narrow layout, deadlines, lifecycle, approvals and Snooze passed');
          window.destroy();
          app.exit(0);
        }).catch(error => { console.error(error); app.exit(1); });
      `);
      const { stdout } = await promisify(execFile)(executable, [script], {
        timeout: 25_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
      }).catch((error: Error & { stdout?: string; stderr?: string }) => {
        throw new Error([error.message, error.stdout, error.stderr].filter(Boolean).join('\n'), { cause: error });
      });
      expect(stdout).toContain('alerts-browser: in-place expansion, animation, keyboard, narrow layout, deadlines, lifecycle, approvals and Snooze passed');
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000,
);
