import { it } from 'vitest';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)(
  'lazily suggests one styled placement, guards stale requests, and retains manual retry and explicit CAS apply',
  async () => {
    const executable: unknown = createRequire(import.meta.url)('electron');
    if (typeof executable !== 'string') throw new Error('Electron executable is unavailable.');
    const directory = join(process.cwd(), `.placement-browser-${randomUUID()}`);
    await mkdir(directory);
    const fixture = `
      import { mount } from 'svelte';
      import Harness from '/placement-harness.svelte';
      import '/src/renderer/style.css';
      import '@vscode/codicons/dist/codicon.css';
      mount(Harness, {target: document.getElementById('app')});
    `;
    const harness = `<script>
      import Placement from '/src/renderer/documents/TopicPlacement.svelte';
      import TopicView from '/src/renderer/documents/TopicView.svelte';
      const state = $state({
        phase: 'ready', applied: [], refreshes: 0, calls: 0, autoLoad: true, saved: true, legacy: false,
        parentLevel: 'high', workstreamLevel: 'low', parentRelationship: 'proposed', workstreamRelationship: 'proposed', workstreamTitle: 'WM 2.2',
        id: 'topic', version: 3, environment: 'first', editable: true,
        pause: true, releases: [], failSuggest: false, failApply: false, opened: [], responseVersion: null,
        fullView: false, draft: false, search: true, saves: [], parents: [], children: [], reports: [], status: 'open', shared: []
      });
      window.__placementTest = state;
      window.workingMemory = {
        async suggestTopicPlacement(id) {
          state.calls++;
          const value = { state: ['ready', 'fallback', 'empty'].includes(state.phase) ? 'ready' : state.phase,
            sourceVersion: state.responseVersion ?? state.version, limited: false,
            suggestions: state.phase === 'ready' || state.phase === 'fallback' ? [{
              parent: state.phase === 'fallback' ? null : {id: 'parent', title: 'Recommended parent', resourceVersion: 5},
              workstream: {id: 'ws', title: state.workstreamTitle, resourceVersion: 7},
              similarity: 0.1, confidence: {level: 'medium', reason: 'Authored neighborhood support: 2 of 2 similar organized topics. Not a probability.'},
              parentConfidence: state.legacy || state.phase === 'fallback' || state.parentRelationship === 'current' ? null : {level: state.parentLevel, reason: 'Parent supporting passage and document evidence; not a probability.'},
              workstreamConfidence: state.legacy || state.workstreamRelationship === 'current' ? null : {level: state.workstreamLevel, reason: 'Weak workstream content evidence; independent of parent membership.'},
              parentRelationship: state.legacy || state.phase === 'fallback' ? null : state.parentRelationship,
              workstreamRelationship: state.legacy ? null : state.workstreamRelationship,
              excerpt: 'Matched authored content', evidence: 'parent-membership'
            }, {
              parent: {id: 'second', title: 'Lower-ranked parent', resourceVersion: 8},
              workstream: {id: 'second-ws', title: 'Lower-ranked workstream', resourceVersion: 9},
              similarity: 0.7, confidence: {level: 'medium', reason: 'Less similar'},
              parentConfidence: {level: 'medium', reason: 'Moderate parent evidence'},
              workstreamConfidence: {level: 'low', reason: 'Weak workstream evidence'},
              excerpt: 'Second excerpt', evidence: 'parent-membership'
            }] : [] };
          if (state.pause) {
            state.pause = false;
            await new Promise(resolve => state.releases.push(resolve));
          }
          if (state.failSuggest) throw new Error('Placement service unavailable');
          return value;
        },
        async applyTopicPlacement(input) {
          state.applied.push(input);
          if (state.failApply) throw new Error('Conflict: parent changed. Suggest placement again.');
        },
        async createSearchBugReport(input) {
          state.reports.push(input);
          return { id: 'report', title: 'Placement bug report', body: 'Supporting evidence: ' + input.search.supportingEvidence };
        },
        async getPublicFeedbackSettings() { return { enabled: true, state: 'connected', destination: 'https://feedback.example/api' }; },
        async prepareFeedback() { return { destination: 'feedback.example', context: { desktop: { version: 'fixture', build: 'fixture' }, backend: { version: 'fixture' } } }; },
        async sendFeedback(_id, requestId) { return { status: 'queued', requestId, destination: 'feedback.example', uploadedAt: new Date().toISOString() }; }
      };
    </script>
    {#if state.fullView}
      <TopicView topic={{
        kind: 'topic', id: state.id, title: 'Saved topic', body: '# Stored source', resourceVersion: state.version,
        editable: state.editable, topicType: 'topic', typeMeta: null, topicTypes: [], status: state.status,
        parents: state.parents, children: state.children, workstreams: [], focusedWorkstreams: [], agentMessages: [], createdAt: 0, updatedAt: 0
      }} saveState={state.saved ? 'saved' : 'pending'} draft={state.draft}
        placementAutoLoad={state.search && state.autoLoad} placementEnvironment={state.environment}
        onSaveTopic={patch => state.saves.push(patch)}
        onOpenTopic={id => state.opened.push(id)} onOpenWorkstream={id => state.opened.push(id)}
        onSetAgentMessageStatus={() => { throw new Error('Unexpected status mutation'); }}
        onTopicAdded={async () => { state.refreshes++; }} />
    {:else}
    <h1>Saved topic renders immediately</h1>
    <Placement id={state.id} title="New topic" resourceVersion={state.version} editable={state.editable}
      autoLoad={state.autoLoad} environment={state.environment} saved={state.saved}
      onOpenTopic={id => state.opened.push(id)} onOpenWorkstream={id => state.opened.push(id)}
      onApplied={async () => { state.refreshes++; }} />
    {/if}
    `;
    const vite = await createServer({
      configFile: false, root: process.cwd(), logLevel: 'error',
      cacheDir: join(directory, 'vite-cache'), optimizeDeps: { include: [
        'svelte', 'zod', 'markdown-it', 'turndown', 'chrono-node',
        '@codemirror/commands', '@codemirror/lang-markdown', '@codemirror/language',
        '@codemirror/state', '@codemirror/view', '@lezer/highlight', '@lezer/markdown',
      ] },
      plugins: [
        svelte(),
        { name: 'placement-fixture', configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (req.url !== '/placement-test') { next(); return; }
            res.setHeader('Content-Type', 'text/html');
            res.end('<div id="app"></div><script type="module" src="/placement-fixture.js"></script>');
          });
        }, resolveId(id) {
          if (id === '/placement-fixture.js') return '\0placement-fixture';
          if (id === '/placement-harness.svelte') return id;
        },
        load(id) {
          if (id === '\0placement-fixture') return fixture;
          if (id === '/placement-harness.svelte') return harness;
        } },
      ],
      server: { host: '127.0.0.1', port: 0 }, appType: 'custom',
    });
    try {
      await vite.listen();
      const address = vite.httpServer!.address();
      if (!address || typeof address === 'string') throw new Error('Browser fixture address unavailable.');
      const main = join(directory, 'main.cjs');
      await writeFile(main, `
        const { app, BrowserWindow } = require('electron');
        const assert = require('node:assert/strict');
        app.setPath('userData', ${JSON.stringify(join(directory, 'profile'))});
        app.whenReady().then(async () => {
          const window = new BrowserWindow({show: false, width: 1100, height: 800, webPreferences: {contextIsolation: false}});
          window.webContents.on('console-message', event => console.error(event.message));
          const evaluate = async text => {
            try { return await window.webContents.executeJavaScript(text); }
            catch (error) { throw new Error('Renderer evaluation failed: ' + text, { cause: error }); }
          };
          const wait = async text => {
            for (let i = 0; i < 400; i++) {
              if (await evaluate(text)) return;
              await new Promise(resolve => setTimeout(resolve, 25));
            }
            throw new Error('Timed out: ' + text + '\\n' + await evaluate('document.body.innerText')
              + '\\n' + await evaluate('JSON.stringify(performance.getEntriesByType("resource").filter(e=>e.responseStatus>=400).map(e=>({name:e.name,status:e.responseStatus})))'));
          };
          const button = label => '[...document.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") || b.textContent.trim()) === ' + JSON.stringify(label) + ')';
          try {
            await window.loadURL('http://127.0.0.1:${address.port}/placement-test');
            await wait('window.__placementTest?.calls === 1 && document.querySelector(".topic-placement")');
            assert.equal(await evaluate('document.querySelector("h1").textContent'), 'Saved topic renders immediately');
            assert.equal(await evaluate('document.querySelectorAll("article").length'), 0);
            assert.equal(await evaluate('window.__placementTest.applied.length'), 0);
            await evaluate('window.__placementTest.releases.shift()()');
            await wait('document.querySelector("article")');
            assert.equal(await evaluate('document.querySelectorAll("article").length'), 1);
            assert.equal(await evaluate('document.querySelectorAll("input[type=radio]").length'), 0);
            assert.equal(await evaluate('document.body.innerText.includes("Lower-ranked")'), false);
            assert.equal(await evaluate('!!document.querySelector(".topic-link .codicon-symbol-key")'), true);
            assert.equal(await evaluate('!!document.querySelector(".ws-chip .codicon-briefcase")'), true);
            assert.equal(await evaluate('document.querySelector("article details")'), null);
            assert.deepEqual(await evaluate('[...document.querySelectorAll(".relation-label")].map(label=>label.textContent.trim())'), ['Parent', 'Workstream']);
            assert.deepEqual(await evaluate('[...document.querySelectorAll(".placement-confidence")].map(b=>b.textContent.trim())'), ['High', 'Low']);
            assert.deepEqual(await evaluate('[...document.querySelectorAll(".placement-confidence")].map(b=>b.title)'), [
              'Parent supporting passage and document evidence; not a probability.', 'Weak workstream content evidence; independent of parent membership.'
            ]);
            assert.deepEqual(await evaluate('[...document.querySelectorAll(".placement-confidence")].map(b=>b.getAttribute("aria-label"))'), [
              'Parent confidence: High. Parent supporting passage and document evidence; not a probability.',
              'Workstream confidence: Low. Weak workstream content evidence; independent of parent membership.'
            ]);
            const alignedConfidence = '(() => { const badges=[...document.querySelectorAll(".placement-confidence")]; return badges.length===2 && Math.abs(badges[0].getBoundingClientRect().left-badges[1].getBoundingClientRect().left)<=1 && Math.abs(badges[0].querySelector(".confidence-level").getBoundingClientRect().left-badges[1].querySelector(".confidence-level").getBoundingClientRect().left)<=1; })()';
            assert.equal(await evaluate(alignedConfidence), true);
            const confidenceArrows = '[...document.querySelectorAll(".placement-confidence")].map(b => { const icon=b.querySelector(".codicon"); if(!icon)return null; const r=icon.getBoundingClientRect(); return { codepoint:getComputedStyle(icon,"::before").content.codePointAt(1), visible:icon.checkVisibility() && r.width>0 && r.height>0 && document.fonts.check("16px codicon"), hidden:icon.getAttribute("aria-hidden") }; })';
            const highLowArrows = [
              {codepoint:0xeaa1,visible:true,hidden:'true'}, {codepoint:0xea9a,visible:true,hidden:'true'}
            ];
            assert.deepEqual(await evaluate(confidenceArrows), highLowArrows);
            const assertAlignedArrows = async () => {
              const bounds = await evaluate('[...document.querySelectorAll(".placement-confidence .codicon")].map(icon=>{const {left,right}=icon.getBoundingClientRect();return {left,right,center:(left+right)/2};})');
              assert.equal(bounds.length, 2);
              for (const edge of ['left', 'right', 'center']) assert.ok(Math.abs(bounds[0][edge]-bounds[1][edge])<=1, edge + ': ' + JSON.stringify(bounds));
            };
            await assertAlignedArrows();
            const assertAlignedResources = async () => {
              const bounds = await evaluate('[[".topic-link .codicon",".ws-chip .codicon"],[".topic-title",".ws-chip-title"]].map(selectors=>selectors.map(s=>document.querySelector(".topic-placement "+s).getBoundingClientRect().left))');
              for (const [index, pair] of bounds.entries()) assert.ok(Math.abs(pair[0]-pair[1])<=1, (index===0 ? 'Resource icons: ' : 'Resource titles: ') + JSON.stringify(bounds));
            };
            await assertAlignedResources();
            const confidenceWeights = '[...document.querySelectorAll(".confidence-level")].map(b=>Number(getComputedStyle(b).fontWeight))';
            const [highWeight, lowWeight] = await evaluate(confidenceWeights);
            assert.ok(highWeight>lowWeight);
            const visibleConfidence = '[...document.querySelectorAll(".placement-confidence")].every(b => { const r=b.getBoundingClientRect(), row=b.closest(".placement-relation").getBoundingClientRect(); return b.checkVisibility() && r.width>0 && row.width>0 && row.height>0 && r.left>=row.left && r.right<=row.right; })';
            const assertCurrentRelationships = async () => {
              for (const width of [1100, 600]) {
                window.setBounds({width});
                await wait(width === 600 ? 'window.innerWidth < 720' : 'window.innerWidth >= 720');
                await evaluate('window.__placementTest.workstreamRelationship = "current"; ' + button('Refresh') + '.click()');
                await wait('document.querySelectorAll(".placement-confidence")[1]?.textContent.trim() === "Current"');
                assert.deepEqual(await evaluate('[...document.querySelectorAll(".placement-confidence")].map(b=>b.textContent.trim())'), ['High', 'Current']);
                assert.deepEqual(await evaluate(confidenceArrows), [highLowArrows[0], null]);
                assert.deepEqual(await evaluate(confidenceWeights), [highWeight, lowWeight]);
                assert.equal(await evaluate('document.querySelectorAll(".placement-confidence")[1].getAttribute("aria-label")'), 'Workstream relationship: Current. This workstream relationship is already authored. It is not an uncertain recommendation.');
                assert.equal(await evaluate(alignedConfidence), true);
                assert.equal(await evaluate(visibleConfidence), true);
                await assertAlignedResources();
                await evaluate('window.__placementTest.workstreamRelationship = "proposed"; window.__placementTest.parentRelationship = "current"; window.__placementTest.workstreamLevel = "medium"; ' + button('Refresh') + '.click()');
                await wait('document.querySelector(".placement-confidence")?.textContent.trim() === "Current"');
                assert.deepEqual(await evaluate('[...document.querySelectorAll(".placement-confidence")].map(b=>b.textContent.trim())'), ['Current', 'Medium']);
                assert.deepEqual(await evaluate(confidenceArrows), [null, null]);
                assert.deepEqual(await evaluate(confidenceWeights), [lowWeight, lowWeight]);
                assert.equal(await evaluate('document.querySelector(".placement-confidence").getAttribute("aria-label").startsWith("Parent relationship: Current.")'), true);
                assert.equal(await evaluate(alignedConfidence), true);
                assert.equal(await evaluate(visibleConfidence), true);
                await assertAlignedResources();
                await evaluate('window.__placementTest.parentRelationship = "proposed"; window.__placementTest.workstreamLevel = "low"; ' + button('Refresh') + '.click()');
                await wait('document.querySelector(".placement-confidence")?.textContent.trim() === "High"');
              }
              window.setBounds({width: 1100});
              await wait('window.innerWidth >= 720');
            };
            assert.equal(await evaluate(visibleConfidence), true);
            assert.equal(await evaluate('document.body.innerText.includes("Matched authored content")'), false);
            const iconOnlyActions = '(() => { const icons={"Refresh":"refresh","Apply":"check","Bug Report":"bug","Suggest parent / workstream":"type-hierarchy","Close placement suggestions":"close"}; return [...document.querySelectorAll(".placement-action-button,.popup-action-button")].every(button => { const icon=button.querySelector(".codicon"); return button.textContent.trim()==="" && button.title!=="" && icon?.classList.contains("codicon-"+icons[button.getAttribute("aria-label")]) && icon.getAttribute("aria-hidden")==="true" && button.getBoundingClientRect().width===30 && button.getBoundingClientRect().height===30 && getComputedStyle(icon,"::before").content!=="none"; }); })()';
            assert.deepEqual(await evaluate('[...document.querySelectorAll(".popup-actions button")].map(b=>b.getAttribute("aria-label"))'), ['Refresh', 'Apply', 'Bug Report']);
            assert.equal(await evaluate(iconOnlyActions), true);
            assert.equal(await evaluate('document.querySelector(".popup-actions").getBoundingClientRect().left > document.querySelector(".popup-heading h2").getBoundingClientRect().left'), true);
            await evaluate('document.querySelector(".topic-link").click(); document.querySelector(".ws-chip").click()');
            assert.deepEqual(await evaluate('[...window.__placementTest.opened]'), ['parent', 'ws']);
            await new Promise(resolve => setTimeout(resolve, 100));
            assert.equal(await evaluate('window.__placementTest.calls'), 1);
            assert.equal(await evaluate('window.__placementTest.applied.length'), 0);
            // Feature-off suppresses automatic requests but not explicit retry.
            await evaluate('window.__placementTest.autoLoad = false');
            await wait('!document.querySelector("article")');
            assert.equal(await evaluate('window.__placementTest.calls'), 1);
            await evaluate('window.__placementTest.phase = "disabled"');
            await evaluate(button('Refresh') + '.click()');
            await wait('document.querySelector(".topic-placement").innerText.includes("Search and Embeddings must be enabled")');
            await evaluate('window.__placementTest.phase = "pending"; ' + button('Refresh') + '.click()');
            await wait('document.querySelector(".topic-placement").innerText.includes("waiting")');
            assert.equal(await evaluate('document.querySelectorAll("article").length'), 0);
            await evaluate('window.__placementTest.phase = "empty"; ' + button('Refresh') + '.click()');
            await wait('document.body.innerText.includes("No new placement justified by authored evidence")');
            assert.equal(await evaluate('document.body.innerText.includes("No parent recommended")'), true);
            assert.equal(await evaluate('document.querySelector(".topic-placement .topic-link")'), null);
            assert.equal(await evaluate('document.querySelector(".topic-placement .placement-confidence")'), null);
            assert.equal(await evaluate(button('Apply') + '.disabled'), true);
            await evaluate('window.__placementTest.failSuggest = true; ' + button('Refresh') + '.click()');
            await wait('document.querySelector("[role=alert]")?.innerText.includes("service unavailable")');
            await evaluate('window.__placementTest.failSuggest = false; window.__placementTest.phase = "ready"; ' + button('Refresh') + '.click()');
            await wait('document.querySelector("article")?.innerText.includes("Recommended parent")');
            await evaluate('window.__placementTest.responseVersion = 2; ' + button('Refresh') + '.click()');
            await wait('document.querySelector("[role=alert]")?.innerText.includes("topic changed")');
            assert.equal(await evaluate('document.querySelectorAll("article").length'), 0);
            await evaluate('window.__placementTest.responseVersion = null; ' + button('Refresh') + '.click()');
            await wait('document.querySelector("article")');
            await evaluate('window.__placementTest.editable = false');
            await wait(button('Apply') + '.disabled === true');
            await evaluate('window.__placementTest.editable = true');
            await wait(button('Apply') + '.disabled === false');
            await evaluate('window.__placementTest.failApply = true; ' + button('Apply') + '.click()');
            await wait('document.querySelector("[role=alert]")?.innerText.includes("parent changed")');
            assert.deepEqual(await evaluate('JSON.parse(JSON.stringify(window.__placementTest.applied[0]))'), {
              id: 'topic', expectedResourceVersion: 3,
              parent: {id: 'parent', resourceVersion: 5}, workstream: {id: 'ws', resourceVersion: 7}
            });
            await evaluate(button('Bug Report') + '.click()');
            await wait('document.querySelector("dialog[open]")');
            assert.ok(await evaluate('document.querySelector("dialog .supporting-evidence").innerText.includes("Matched authored content")'));
            assert.ok(await evaluate('document.querySelector("dialog .supporting-evidence").innerText.includes("Recommended parent")'));
            assert.equal(await evaluate('document.querySelector("dialog .report-details").open'), false);
            assert.equal(await evaluate('document.querySelectorAll("dialog > p").length'), 0);
            assert.equal(await evaluate('document.querySelector("dialog .warning").innerText.includes("no local-network fallback")'), true);
            await evaluate('(()=>{const t=document.querySelector("dialog textarea");t.value="Wrong parent recommendation";t.dispatchEvent(new Event("input",{bubbles:true}));})()');
            await evaluate(button('Send bug report') + '.click()');
            await wait('window.__placementTest.reports.length === 1 && document.querySelector("dialog [role=status]")');
            assert.ok(await evaluate('window.__placementTest.reports[0].search.supportingEvidence.includes("Matched authored content")'));
            assert.ok(await evaluate('window.__placementTest.reports[0].search.supportingEvidence.includes("Authored neighborhood support: 2 of 2")'));
            assert.ok(await evaluate('window.__placementTest.reports[0].search.supportingEvidence.includes("Parent similarity: 0.10")'));
            assert.ok(await evaluate('window.__placementTest.reports[0].search.supportingEvidence.includes("Evidence: parent belongs to this workstream.")'));
            await evaluate('document.querySelector("dialog").dispatchEvent(new Event("cancel", {cancelable: true}))');
            await wait('!document.querySelector("dialog")');
            await evaluate('window.__placementTest.failApply = false; ' + button('Apply') + '.click()');
            await wait('window.__placementTest.refreshes === 1');
            assert.equal(await evaluate('document.querySelectorAll("article").length'), 0);
            const callsAfterApply = await evaluate('window.__placementTest.calls');
            await new Promise(resolve => setTimeout(resolve, 100));
            assert.equal(await evaluate('window.__placementTest.calls'), callsAfterApply);
            // Workstream-only fallback remains an explicit usable placement.
            await evaluate('window.__placementTest.phase = "fallback"; ' + button('Refresh') + '.click()');
            await wait('document.querySelector("article")?.innerText.includes("No parent recommended")');
            assert.deepEqual(await evaluate('[...document.querySelectorAll(".placement-confidence")].map(b=>b.textContent.trim())'), ['Low']);
            assert.equal(await evaluate('document.querySelector(".topic-placement .topic-link")'), null);
            assert.equal(await evaluate('document.querySelector(".placement-confidence").title'), 'Weak workstream content evidence; independent of parent membership.');
            assert.equal(await evaluate('[...document.querySelectorAll(".placement-confidence")].some(b=>b.getAttribute("aria-label").startsWith("Parent confidence:"))'), false);
            await evaluate(button('Apply') + '.click()');
            await wait('window.__placementTest.refreshes === 2');
            assert.equal(await evaluate('window.__placementTest.applied.at(-1).parent'), null);
            await evaluate('window.__placementTest.legacy = true; window.__placementTest.phase = "ready"; ' + button('Refresh') + '.click()');
            await wait('document.querySelector(".placement-confidence")?.textContent.trim() === "Unavailable"');
            assert.deepEqual(await evaluate('[...document.querySelectorAll(".placement-confidence")].map(b=>b.textContent.trim())'), ['Unavailable', 'Unavailable']);
            assert.equal(await evaluate('document.querySelector(".placement-confidence").title.includes("Update the backend and refresh placement")'), true);
            assert.deepEqual(await evaluate(confidenceArrows), [null, null]);
            assert.deepEqual(await evaluate(confidenceWeights), [lowWeight, lowWeight]);
            await evaluate('window.__placementTest.legacy = false; window.__placementTest.parentLevel = "medium"; window.__placementTest.workstreamTitle = "A much longer workstream title ".repeat(12); ' + button('Refresh') + '.click()');
            await wait('document.querySelector(".placement-confidence")?.textContent.trim() === "Medium"');
            assert.deepEqual(await evaluate('[...document.querySelectorAll(".placement-confidence")].map(b=>b.textContent.trim())'), ['Medium', 'Low']);
            assert.equal(await evaluate('document.querySelector(".placement-confidence").getAttribute("aria-label").startsWith("Parent confidence: Medium.")'), true);
            assert.equal(await evaluate(alignedConfidence), true);
            await assertAlignedResources();
            assert.deepEqual(await evaluate(confidenceArrows), [null, {codepoint:0xea9a,visible:true,hidden:'true'}]);
            const [mediumWeight] = await evaluate(confidenceWeights);
            assert.equal(mediumWeight, lowWeight);
            assert.ok(highWeight>mediumWeight);
            await evaluate('window.__placementTest.parentLevel = "high"');
            // A saved-source revision, environment or topic change invalidates pending responses.
            for (const change of ['version++', 'environment = "second"', 'id = "other-topic"']) {
              await evaluate('window.__placementTest.phase = "ready"; window.__placementTest.pause = true; ' + button('Refresh') + '.click()');
              await wait('window.__placementTest.releases.length === 1');
              await evaluate('window.__placementTest.' + change);
              await wait('!document.querySelector("article") && !document.querySelector(".topic-placement").innerText.includes("Suggesting")');
              await evaluate('window.__placementTest.releases.shift()()');
              await new Promise(resolve => setTimeout(resolve, 75));
              assert.equal(await evaluate('document.querySelectorAll("article").length'), 0);
            }
            // Switching auto-load off during a request rejects its late result.
            await evaluate('window.__placementTest.pause = true; window.__placementTest.autoLoad = true');
            await wait('window.__placementTest.releases.length === 1');
            await evaluate('window.__placementTest.autoLoad = false');
            await wait('!document.querySelector(".topic-placement").innerText.includes("Suggesting")');
            await evaluate('window.__placementTest.releases.shift()()');
            await new Promise(resolve => setTimeout(resolve, 75));
            assert.equal(await evaluate('document.querySelectorAll("article").length'), 0);
            await evaluate(button('Refresh') + '.click()');
            await wait('document.querySelector("article")');
            // Unsaved edits never auto-fetch or enable Apply.
            const beforeUnsaved = await evaluate('window.__placementTest.calls');
            await evaluate('window.__placementTest.saved = false; window.__placementTest.autoLoad = true');
            await wait(button('Refresh') + '.disabled === true');
            assert.equal(await evaluate('window.__placementTest.calls'), beforeUnsaved);
            await evaluate('window.__placementTest.saved = true');
            await wait('window.__placementTest.calls === ' + (beforeUnsaved + 1) + ' && document.querySelector("article")');
            assert.equal(await evaluate('window.__placementTest.applied.length'), 3);
            // Validate the real saved-topic integration, including readiness gating and draft exclusion.
            const beforeTopicView = await evaluate('window.__placementTest.calls');
            await evaluate('window.__placementTest.pause = true; window.__placementTest.editable = false; window.__placementTest.fullView = true');
            await wait('window.__placementTest.calls === ' + (beforeTopicView + 1) + ' && window.__placementTest.releases.length === 1');
            assert.equal(await evaluate('document.querySelector("h1.title").textContent'), 'Saved topic');
            assert.equal(await evaluate('document.querySelector(".feedback-button")'), null);
            assert.equal(await evaluate('Array.from(document.querySelectorAll("button")).some(button => button.getAttribute("aria-label") === "Send Feedback")'), false);
            await evaluate(button('Bug Report') + '.focus()');
            assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'), 'Bug Report');
            assert.equal(await evaluate('getComputedStyle(' + button('Apply') + ').opacity'), '0.48');
            assert.equal(await evaluate('document.body.innerText.includes("Stored source")'), true);
            assert.equal(await evaluate('window.__placementTest.saves.length'), 0);
            await evaluate('window.__placementTest.releases.shift()()');
            await wait('document.querySelector("article")');
            assert.equal(await evaluate(button('Apply') + '.disabled'), true);
            assert.equal(await evaluate('document.querySelector(".topic-placement").parentElement.classList.contains("header-grid")'), true);
            assert.equal(await evaluate('document.querySelector(".family")'), null);
            assert.equal(await evaluate('Math.abs(document.querySelector(".attrs").getBoundingClientRect().width - document.querySelector(".topic-placement").getBoundingClientRect().width) <= 1'), true);
            assert.equal(await evaluate(alignedConfidence), true);
            await assertAlignedArrows();
            await assertAlignedResources();
            assert.equal(await evaluate('(()=>{const section=document.querySelector(".topic-placement");return Math.abs(document.querySelector(".popup-actions").getBoundingClientRect().right - (section.getBoundingClientRect().right - parseFloat(getComputedStyle(section).paddingRight))) <= 1;})()'), true);
            window.setBounds({width: 600});
            await wait('window.innerWidth < 720');
            assert.equal(await evaluate('document.querySelector(".topic-placement").getBoundingClientRect().top >= document.querySelector(".attrs").getBoundingClientRect().bottom'), true);
            assert.equal(await evaluate(visibleConfidence), true);
            assert.equal(await evaluate(alignedConfidence), true);
            assert.deepEqual(await evaluate(confidenceArrows), highLowArrows);
            await assertAlignedArrows();
            await assertAlignedResources();
            window.setBounds({width: 1100});
            await wait('window.innerWidth >= 720');
            await assertCurrentRelationships();
            await evaluate(button('Bug Report') + '.click()');
            await wait('document.querySelector("dialog:modal .supporting-evidence")');
            assert.equal(await evaluate('document.querySelector("dialog:modal .warning").innerText.includes("no local-network fallback")'), true);
            await evaluate('(()=>{const t=document.querySelector("dialog textarea");t.value="Inline placement evidence";t.dispatchEvent(new Event("input",{bubbles:true}));})()');
            await evaluate(button('Send bug report') + '.click()');
            await wait('window.__placementTest.reports.length === 2 && document.querySelector("dialog [role=status]")');
            assert.equal(await evaluate('window.__placementTest.reports[1].search.supportingEvidence.includes("Matched authored content")'), true);
            await evaluate(button('Done') + '.click()');
            await wait('!document.querySelector("dialog")');
            const beforeSearchOff = await evaluate('window.__placementTest.calls');
            await evaluate('window.__placementTest.search = false; window.__placementTest.version++');
            await wait('!document.querySelector("article")');
            assert.equal(await evaluate('window.__placementTest.calls'), beforeSearchOff);
            await evaluate(button('Refresh') + '.click()');
            await wait('window.__placementTest.calls === ' + (beforeSearchOff + 1) + ' && document.querySelector("article")');
            const beforeFamily = await evaluate('window.__placementTest.calls');
            await evaluate('window.__placementTest.autoLoad=false; window.__placementTest.parents=[{id:"existing",title:"Existing parent",agentMessageCount:0}]');
            await wait('document.querySelector(".family") && !document.querySelector(".topic-placement")');
            assert.equal(await evaluate(iconOnlyActions), true);
            assert.equal(await evaluate('window.__placementTest.calls'), beforeFamily);
            assert.equal(await evaluate('Math.abs(document.querySelector(".attrs").getBoundingClientRect().width - 2 * document.querySelector(".family").getBoundingClientRect().width) <= 2'), true);
            await evaluate('window.__placementTest.pause=true; ' + button('Suggest parent / workstream') + '.click()');
            await wait('document.querySelector(".placement-dialog:modal .topic-placement") && window.__placementTest.releases.length === 1');
            assert.equal(await evaluate('document.querySelector(".family").innerText.includes("Existing parent")'), true);
            await evaluate('window.__placementTest.releases.shift()()');
            await wait('document.querySelector(".placement-dialog article")');
            assert.equal(await evaluate('document.querySelectorAll(".placement-dialog.popup-dialog > .popup-frame > .popup-heading > .popup-actions").length'),1);
            assert.deepEqual(await evaluate('[...document.querySelectorAll(".placement-dialog .popup-actions button")].map(b=>b.getAttribute("aria-label"))'),['Refresh','Apply','Bug Report','Close placement suggestions']);
            assert.equal(await evaluate('getComputedStyle(document.querySelector(".placement-dialog .popup-actions button:last-child")).color'),'rgb(189, 31, 102)');
            assert.equal(await evaluate(iconOnlyActions), true);
            assert.equal(await evaluate('document.querySelectorAll(".topic-placement").length'), 1);
            assert.equal(await evaluate('window.__placementTest.calls'), beforeFamily + 1);
            assert.equal(await evaluate(button('Apply') + '.disabled'), true);
            await assertAlignedResources();
            window.setBounds({width: 600});
            await wait('window.innerWidth < 720');
            assert.equal(await evaluate('getComputedStyle(document.querySelector(".placement-dialog")).backgroundColor === getComputedStyle(document.querySelector(".placement-dialog .topic-placement")).backgroundColor'), true);
            assert.equal(await evaluate('document.querySelector(".placement-dialog").getBoundingClientRect().width <= window.innerWidth'), true);
            assert.equal(await evaluate(visibleConfidence), true);
            assert.equal(await evaluate(alignedConfidence), true);
            assert.deepEqual(await evaluate(confidenceArrows), highLowArrows);
            await assertAlignedArrows();
            await assertAlignedResources();
            window.setBounds({width: 1100});
            await wait('window.innerWidth >= 720');
            await evaluate(button('Bug Report') + '.click()');
            await wait('document.querySelector("dialog:not(.placement-dialog):modal .supporting-evidence")');
            assert.equal(await evaluate('document.querySelector("dialog:not(.placement-dialog) .warning").innerText.includes("no local-network fallback")'), true);
            await evaluate('(()=>{const t=document.querySelector("dialog:not(.placement-dialog) textarea");t.value="Popup placement evidence";t.dispatchEvent(new Event("input",{bubbles:true}));})()');
            await evaluate(button('Send bug report') + '.click()');
            await wait('window.__placementTest.reports.length === 3 && document.querySelector("dialog:not(.placement-dialog) [role=status]")');
            assert.equal(await evaluate('window.__placementTest.reports[2].search.supportingEvidence.includes("Recommended parent")'), true);
            await evaluate(button('Done') + '.click()');
            await wait('!document.querySelector("dialog:not(.placement-dialog)")');
            assert.equal(await evaluate('window.__placementTest.calls'), beforeFamily + 1);
            await evaluate("document.querySelector('[aria-label=\\"Close placement suggestions\\"]').click()");
            await wait('!document.querySelector(".placement-dialog")');
            await evaluate('window.__placementTest.pause=true; ' + button('Suggest parent / workstream') + '.click()');
            await wait('window.__placementTest.releases.length === 1 && document.querySelector(".placement-dialog:modal")');
            await evaluate("document.querySelector('[aria-label=\\"Close placement suggestions\\"]').click()");
            await wait('!document.querySelector(".placement-dialog")');
            await evaluate('window.__placementTest.releases.shift()()');
            await new Promise(resolve => setTimeout(resolve, 75));
            assert.equal(await evaluate('document.querySelector(".topic-placement")'), null);
            assert.equal(await evaluate('window.__placementTest.applied.length'), 3);
            await evaluate('window.__placementTest.editable=true; ' + button('Suggest parent / workstream') + '.click()');
            await wait('document.querySelector(".placement-dialog article")');
            assert.equal(await evaluate('document.querySelectorAll(".topic-placement").length'), 1);
            assert.equal(await evaluate('window.__placementTest.calls'), beforeFamily + 3);
            await evaluate('window.__placementTest.failApply=true; ' + button('Apply') + '.click()');
            await wait('document.querySelector(".placement-dialog [role=alert]")?.textContent.includes("parent changed")');
            assert.equal(await evaluate('window.__placementTest.applied.at(-1).expectedResourceVersion === window.__placementTest.version'), true);
            await evaluate('window.__placementTest.failApply=false; ' + button('Apply') + '.click()');
            await wait('!document.querySelector(".placement-dialog") && window.__placementTest.refreshes === 3');
            assert.equal(await evaluate('window.__placementTest.applied.length'), 5);
            assert.equal(await evaluate('document.querySelector(".family").innerText.includes("Existing parent")'), true);
            assert.equal(await evaluate('document.querySelector("select[aria-label=Status]").value'), 'open');
            assert.equal(await evaluate('document.body.innerText.includes("Stored source")'), true);
            await evaluate(button('Suggest parent / workstream') + '.click()');
            await wait('document.querySelector(".placement-dialog article")');
            await assertCurrentRelationships();
            await evaluate('window.__placementTest.parents=[]');
            await wait('!document.querySelector(".placement-dialog") && document.querySelector(".topic-placement")');
            await evaluate('window.__placementTest.parents=[{id:"existing",title:"Existing parent",agentMessageCount:0}]');
            await wait('document.querySelector(".family") && !document.querySelector(".topic-placement")');
            assert.equal(await evaluate('document.querySelector(".placement-dialog")'), null);
            await evaluate('window.__placementTest.parents=[]; window.__placementTest.children=[{id:"child",title:"Existing child",agentMessageCount:0}]');
            await wait('document.querySelector(".family")?.innerText.includes("Existing child")');
            await evaluate('window.__placementTest.pause=true; ' + button('Suggest parent / workstream') + '.click()');
            await wait('window.__placementTest.releases.length === 1 && document.querySelector(".placement-dialog:modal")');
            await evaluate('window.__placementTest.status="closed"; window.__placementTest.version++');
            await wait('!document.querySelector(".placement-dialog") && document.querySelector("select[aria-label=Status]").value === "closed"');
            await evaluate('window.__placementTest.releases.shift()()');
            await new Promise(resolve => setTimeout(resolve, 75));
            assert.equal(await evaluate('document.querySelector(".topic-placement")'), null);
            assert.equal(await evaluate('window.__placementTest.applied.length'), 5);
            await evaluate('window.__placementTest.draft = true');
            await wait('!document.querySelector(".topic-placement")');
            assert.equal(await evaluate('window.__placementTest.saves.length'), 0);
            window.destroy(); app.exit(0);
          } catch (error) { console.error(error); window.destroy(); app.exit(1); }
        });
      `);
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      await promisify(execFile)(executable, [main], { env, timeout: 45000 });
    } finally { await vite.close(); await rm(directory, { recursive: true, force: true }); }
  }, 60000,
);
