<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { WORKING_MEMORY_RUNNER_PARAMETER, runnerConnectionSchema, type Runner, type RunnerDraft, type RunnerExecution, type RunnerConnection, type FlowSnapshot, type OAuthConnection, type WorkingMemoryConnection } from '../../../shared/flows';
  import HostScriptEditor from './HostScriptEditor.svelte';
  import PopupFrame from './PopupFrame.svelte';
  import { addRunnerConnectionParameters, renameRunnerConnectionParameter, runnerParameterNames } from './runnerParameters';
  let { taskId, onTaskRead, chatBusy = false, initialDraft = null, onDraftChanged }: {
    taskId: string; onTaskRead: (runner: Runner) => void; chatBusy?: boolean;
    initialDraft?: RunnerDraft | null; onDraftChanged?: (id: string, draft: RunnerDraft | null) => void;
    attachmentBaseUrl?: string; onOpenLink?: (href: string) => void;
  } = $props();
  let runner = $state<Runner | null>(null), selectedVersion = $state(1);
  let name = $state(''), description = $state(''), source = $state(''), timeoutMs = $state(30000);
  let sample = $state('{\n  "item": {},\n  "settings": {}\n}');
  let bindings = $state<RunnerConnection[]>([]);
  let connections = $state<Array<OAuthConnection | WorkingMemoryConnection>>([]);
  let tab = $state('code'), error = $state(''), logs = $state(''), busy = $state(false), dirty = $state(false);
  let result = $state<RunnerExecution | null>(null), mounted = true;
  let bugDescription = $state(''), notice = $state('');
  let reportOpen = $state(false), reportDialog = $state<HTMLDialogElement>();
  let activity = $state<NonNullable<FlowSnapshot['runnerActivity']>[number] | null>(null);
  let activityError = $state(''), refreshingActivity = false;
  let sampleInitialised = false;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let restored = false;
  const restoredDraft = untrack(() => initialDraft);
  const version = $derived(runner?.versions.find(version => version.version === selectedVersion));
  $effect(() => {
    if (reportOpen && reportDialog && !reportDialog.open) {
      reportDialog.showModal();
      reportDialog.querySelector('textarea')?.focus();
    }
  });
  function closeReport() {
    reportDialog?.close();
    reportOpen = false;
  }
  async function reportBug() {
    let reported = false;
    await perform(async () => {
      await window.workingMemory.flowOperation({ action: 'runner-report', id: taskId, version: selectedVersion, description: bugDescription });
      bugDescription = ''; notice = 'Bug report created in Inbox with version, image and available build/test logs.';
      reported = true;
    });
    if (reported) closeReport();
  }
  function display(value: Runner, number = value.versions.at(-1)!.version) {
    runner = value; selectedVersion = number;
    const definition = value.versions.find(version => version.version === number)!.definition;
    name = definition.name; description = definition.description; source = definition.source; timeoutMs = definition.timeoutMs;
    bindings = definition.connections ?? [];
    dirty = false; onTaskRead(value);
  }
  async function load() {
    const snapshot = await window.workingMemory.flowOperation({ action: 'snapshot' });
    const current = snapshot.runners.find(runner => runner.id === taskId);
    if (!current) throw new Error('Runner not found.');
    if (mounted) {
      activity = snapshot.runnerActivity?.find(entry => entry.id === taskId) ?? null;
      display(current);
      if (!restored) {
        restored = true;
        if (restoredDraft) {
          ({ name, description, source, timeoutMs } = restoredDraft.definition);
          bindings = restoredDraft.definition.connections ?? [];
          runner = { ...current, revision: restoredDraft.baseRevision }; dirty = true;
        }
      }
      if (!sampleInitialised) {
        const stage = snapshot.flows.flatMap(flow => flow.definition.stages).find(stage => stage.runnerId === taskId);
        const queued = snapshot.items.find(item => item.stageId === stage?.id && ['queued', 'quarantined'].includes(item.state));
        sample = JSON.stringify({ item: queued?.payload ?? {}, settings: stage?.settings ?? {} }, null, 2);
        sampleInitialised = true;
      }
    }
  }
  async function save() {
    clearTimeout(saveTimer);
    if (!runner) throw new Error('Runner not loaded.');
    if (!dirty) return;
    for (const binding of bindings) {
      const connection = connections.find(connection => connection.id === binding.connectionId);
      if (connection && 'type' in connection && connection.type === 'working-memory'
        && binding.parameter !== WORKING_MEMORY_RUNNER_PARAMETER) {
        if (bindings.some(other => other !== binding && other.parameter === WORKING_MEMORY_RUNNER_PARAMETER)) {
          throw new Error(`The ${WORKING_MEMORY_RUNNER_PARAMETER} parameter is already used by another connection.`);
        }
        if (!runnerParameterNames(source).includes(binding.parameter)) {
          throw new Error(`Update this legacy runner's function signature to use ${WORKING_MEMORY_RUNNER_PARAMETER} before saving.`);
        }
        source = renameRunnerConnectionParameter(source, binding.parameter, WORKING_MEMORY_RUNNER_PARAMETER);
        bindings = bindings.map(other => other === binding ? { ...binding, parameter: WORKING_MEMORY_RUNNER_PARAMETER } : other);
      }
    }
    const snapshot = await window.workingMemory.flowOperation({ action: 'runner-save', id: taskId, revision: runner.revision,
      definition: $state.snapshot({ ...version?.definition, name, description, source, timeoutMs, connections: bindings }) });
    onDraftChanged?.(taskId, null);
    if (mounted) display(snapshot.runners.find(runner => runner.id === taskId)!);
  }
  function edit() {
    dirty = true;
    if (!runner) return;
    onDraftChanged?.(taskId, { definition: { ...version?.definition, name, description, source, timeoutMs, connections: bindings }, baseRevision: runner.revision });
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { if (!busy && !chatBusy) void perform(save); }, 1000);
  }
  async function perform(action: () => Promise<void>) {
    busy = true; error = '';
    try { await action(); } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
    finally { busy = false; }
  }
  async function build() {
    await save();
    const staged = await window.workingMemory.stageRunner(taskId, selectedVersion);
    logs = staged.logs;
    const number = selectedVersion; await load(); if (runner) display(runner, number);
  }
  async function publish() {
    await save();
    const number = selectedVersion;
    logs = '';
    try {
      const snapshot = await window.workingMemory.buildAndPublishRunner(taskId, number);
      if (mounted) display(snapshot.runners.find(runner => runner.id === taskId)!, number);
    } catch (cause) {
      try { if (mounted) { await load(); if (runner) display(runner, number); } }
      catch (reloadError) {
        throw new Error(`${cause instanceof Error ? cause.message : String(cause)}; could not reload runner: ${reloadError instanceof Error ? reloadError.message : String(reloadError)}`);
      }
      throw cause;
    }
  }
  async function test() {
    const input = JSON.parse(sample);
    await build();
    result = await window.workingMemory.testRunner(taskId, selectedVersion, input);
    const number = selectedVersion; await load(); if (runner) display(runner, number);
  }
  async function refreshActivity() {
    if (busy || refreshingActivity) return;
    refreshingActivity = true;
    try {
      const snapshot = await window.workingMemory.flowOperation({ action: 'snapshot' });
      if (mounted) { activity = snapshot.runnerActivity?.find(entry => entry.id === taskId) ?? null; activityError = ''; }
    } catch (cause) {
      if (mounted) { activity = null; activityError = cause instanceof Error ? cause.message : String(cause); }
    } finally { refreshingActivity = false; }
  }
  export async function prepareChat() { await save(); return { taskId, version: selectedVersion }; }
  export async function refreshFromChat() { await load(); }
  function bindConnection(id: string, selected: boolean) {
    try {
      if (selected) {
        const connection = connections.find(connection => connection.id === id);
        const available = runnerParameterNames(source).find(name => runnerConnectionSchema.shape.parameter.safeParse(name).success
          && !bindings.some(binding => binding.parameter === name));
        let parameter: string;
        if (connection && 'type' in connection && connection.type === 'working-memory') {
          parameter = WORKING_MEMORY_RUNNER_PARAMETER;
          if (bindings.some(binding => binding.parameter === parameter)) {
            throw new Error(`The ${parameter} parameter is already used by another connection.`);
          }
          if (available) source = renameRunnerConnectionParameter(source, available, parameter);
        } else {
          parameter = available ?? (connection?.name ?? 'account').replace(/[^A-Za-z0-9_$]/g, '_').replace(/^[0-9]/, '_$&').toLowerCase();
          if (!runnerConnectionSchema.shape.parameter.safeParse(parameter).success) parameter = `account_${parameter}`;
          while (bindings.some(binding => binding.parameter === parameter)) parameter += '_';
        }
        const binding = runnerConnectionSchema.parse({ connectionId: id, parameter });
        source = addRunnerConnectionParameters(source, [binding.parameter]);
        bindings = [...bindings, binding];
      } else bindings = bindings.filter(binding => binding.connectionId !== id);
      edit();
    } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
  }
  onMount(() => {
    void perform(async () => { connections = await window.workingMemory.listRunnerConnections(); await load(); if (dirty) await save(); });
    const timer = setInterval(() => { void refreshActivity(); }, 3000);
    return () => { mounted = false; clearTimeout(saveTimer); clearInterval(timer); reportDialog?.close(); };
  });
</script>
<section class="runner-editor" aria-label="Runner editor">
  <header class="platform-page-head">
    <span class="codicon codicon-server-process" aria-hidden="true"></span>
    <input class="platform-page-title" aria-label="Runner name" disabled={busy || chatBusy} bind:value={name} oninput={event => { name = event.currentTarget.value; edit(); }} />
    <span class="badge">Container only</span>
    <div class="actions" role="group" aria-label="Runner actions">
      <button class="icon-button" title="Build" aria-label="Build" disabled={busy || chatBusy || !runner}
        onclick={() => perform(build)}><span class="codicon codicon-tools" aria-hidden="true"></span></button>
      <button class="icon-button" title="Build &amp; Test" aria-label="Build &amp; Test" disabled={busy || chatBusy || !runner}
        onclick={() => perform(test)}><span class="codicon codicon-beaker" aria-hidden="true"></span></button>
      <button class="icon-button" title="Publish" aria-label="Publish"
        disabled={busy || chatBusy || !runner || (!dirty && runner.publishedVersion === selectedVersion)}
        onclick={() => perform(publish)}><span class="codicon codicon-cloud-upload" aria-hidden="true"></span></button>
    </div>
    <button class="icon-button report-bug-button" title="Report bug" aria-label="Report bug"
      disabled={busy || !runner} onclick={() => reportOpen = true}>
      <span class="codicon codicon-bug" aria-hidden="true"></span>
    </button>
  </header>
  <div class="runner-tiles" aria-label="Runner overview">
    {#each [
      { label: 'Currently Executing', icon: 'pulse', value: activity?.currentlyExecuting, style: 'activity-tile', note: 'Active flow items' },
      { label: 'Completed', icon: 'check', value: activity?.completed, style: 'completed-tile', note: 'Successfully processed flow items' },
      { label: 'Errors', icon: 'error', value: activity?.errors, style: 'error-tile', note: 'Quarantined flow items' },
    ] as tile}
      <section class="runner-tile {tile.style}">
        <span class="tile-label"><span class="codicon codicon-{tile.icon}" aria-hidden="true"></span>{tile.label}</span>
        <strong class="tile-value">{tile.value ?? '—'}</strong>
        <small>{activity ? tile.note : 'Execution data unavailable'}</small>
      </section>
    {/each}
  </div>
  <small>Flow items across all versions, by their latest execution; sample tests are excluded.</small>
  <p class="publication-status">
    Image: {version?.image ? `v${selectedVersion} built` : 'Not built'} · Production: {runner?.publishedVersion ? `v${runner.publishedVersion}` : 'Not published'} ·
    Test: {version?.tested === undefined ? 'Not run' : version.tested ? 'Passed' : 'Failed'}
  </p>
  <small>Testing is optional. Publish builds only if needed and otherwise uses this version's exact built image.
    Running items keep their recorded image.</small>
  {#if version?.image}<code class="image">{version.image}</code>{/if}
  <nav aria-label="Runner sections">
    {#each ['code', 'testing', 'runs'] as section}
      <button class:active={tab === section} onclick={() => tab = section}>{section === 'code' ? 'Code and settings' : section === 'runs' ? 'Build logs' : section[0].toUpperCase() + section.slice(1)}</button>
    {/each}
  </nav>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if activityError}<p class="error" role="alert">Execution summary: {activityError}</p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  <div class="content">
    {#if tab === 'code'}
      <small><code>{`{ item, settings, context${bindings.map(binding => ', ' + binding.parameter).join('')} }`}</code>
        → <code>{version?.definition.ingestMode === 'indexed' ? '{ items: [], indexPage: {...} }' : '{ items: [...] }'}</code>.
        {#if version?.definition.ingestMode === 'indexed'}
          Each execution indexes one metadata page. The flow emits its oldest unseen batch only after the scan is complete.
        {:else}Empty output discards; thrown errors quarantine.{/if}</small>
      <HostScriptEditor disabled={busy || chatBusy} value={source} label="Runner code" onInput={value => { source = value; edit(); }} />
      <label class="runner-version">Version
        <select aria-label="Runner version" value={selectedVersion} disabled={dirty || busy || chatBusy}
          onchange={event => runner && display(runner, Number(event.currentTarget.value))}>
          {#each [...(runner?.versions ?? [])].reverse() as entry}
            <option value={entry.version}>v{entry.version}{runner?.publishedVersion === entry.version ? ' · Published' : ''}{entry.image ? ' · Built' : ''}</option>
          {/each}
        </select>
      </label>
      <section class="runner-settings" aria-label="Runner parameters">
        <h3>Parameters</h3>
        <div class="parameter-fields">
        <label>Time limit (ms)<input aria-label="Runner time limit (ms)" disabled={busy || chatBusy} type="number" min="1000" max="300000" bind:value={timeoutMs} oninput={edit} /></label>
        <fieldset><legend>Connection parameters</legend>
          {#each connections as connection (connection.id)}
            {@const binding = bindings.find(binding => binding.connectionId === connection.id)}
            <div class="binding"><label><input type="checkbox" checked={!!binding} disabled={busy || chatBusy}
              onchange={event => bindConnection(connection.id, event.currentTarget.checked)} />{connection.name}</label>
              {#if binding && 'type' in connection && connection.type === 'working-memory'}
                <code>{binding.parameter}</code>
              {:else if binding}<input aria-label={`${connection.name} parameter`} value={binding.parameter} disabled={busy || chatBusy}
                onblur={event => {
                  try {
                    const parameter = runnerConnectionSchema.shape.parameter.parse(event.currentTarget.value);
                    if (bindings.some(other => other !== binding && other.parameter === parameter)) throw new Error('Parameter names must be unique.');
                    source = renameRunnerConnectionParameter(source, binding.parameter, parameter); binding.parameter = parameter; edit();
                  } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
                }} />{/if}
            </div>
          {:else}<small>Add an account in the Connections tab.</small>{/each}
        </fieldset>
        </div>
      </section>
      <label>Description<textarea aria-label="Runner description" disabled={busy || chatBusy} maxlength="4000"
        bind:value={description} oninput={edit}></textarea></label>
    {:else if tab === 'testing'}
      <HostScriptEditor value={sample} label="Runner sample input" language="json" onInput={value => sample = value} />
      {#if result}<pre>{JSON.stringify(result, null, 2)}</pre>{/if}
    {:else if tab === 'runs'}
      {#if version?.buildError}<p class="error">{version.buildError}</p>{/if}
      <pre>{logs || version?.buildLogs || 'Build an image to see output here. Execution history is available on each flow stage.'}</pre>
      <pre>{version?.testError ?? ''}{'\n'}{version?.testLogs ?? ''}</pre>
    {/if}
  </div>
  {#if reportOpen}
    <dialog class="popup-dialog" bind:this={reportDialog} aria-labelledby="runner-bug-title"
      oncancel={event => { event.preventDefault(); if (!busy) closeReport(); }}
      onclick={event => {
        if (busy || event.target !== reportDialog) return;
        const bounds = reportDialog.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) closeReport();
      }}>
      <PopupFrame title="Report runner bug" titleId="runner-bug-title" onClose={closeReport} closeLabel="Close bug report" {busy}>
        <div class="runner-bug-form">
          {#if error}<p class="error" role="alert">{error}</p>{/if}
          <label>What is broken?<textarea aria-label="Runner bug description" disabled={busy} bind:value={bugDescription}></textarea></label>
          <button disabled={busy || !bugDescription.trim()} onclick={reportBug}>File bug in Inbox</button>
        </div>
      </PopupFrame>
    </dialog>
  {/if}
</section>
<style>
  .runner-editor { padding: 0; min-height: 100%; box-sizing: border-box; }
  header, nav, .actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 10px; }
  .actions { margin-bottom: 0; }
  .report-bug-button { margin-left: auto; flex: 0 0 30px; width: 30px; height: 30px; }
  .actions .icon-button { margin-left: 0; flex: 0 0 30px; width: 30px; height: 30px; }
  .runner-tiles { display: grid; grid-template-columns: repeat(auto-fit,minmax(180px,1fr)); gap: 10px; margin-bottom: 8px; }
  .runner-tile { display: flex; flex-direction: column; gap: 5px; min-width: 0; min-height: 96px; padding: 12px 14px; border-left: 3px solid; box-sizing: border-box; }
  .activity-tile { border-left-color: #467e9e; background: #e8f0f5; }
  .completed-tile { border-left-color: #6b8c5c; background: #ecf1e7; }
  .error-tile { border-left-color: #b46262; background: #f5eaea; }
  .tile-label { display: flex; gap: 6px; align-items: center; font-size: 11px; font-weight: 600; }
  .tile-value { font-size: 24px; line-height: 1.2; }
  .publication-status { margin: 8px 0; }
  nav { border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 8px; }
  nav button { background: transparent; color: var(--vscode-descriptionForeground); } nav .active { color: var(--vscode-foreground); background: var(--vscode-list-activeSelectionBackground); }
  .content { display: grid; gap: 8px; } label { display: grid; gap: 3px; font-size: 11px; } textarea { min-height: 50px; }
  .runner-bug-form { display: grid; gap: 10px; }
  .runner-bug-form textarea { min-height: 120px; }
  .runner-version { max-width: 260px; }
  .runner-settings { display: grid; gap: 8px; }
  .runner-settings h3 { margin: 0; font-size: 12px; }
  .parameter-fields { display: grid; grid-template-columns: 140px minmax(0, 1fr); gap: 12px; }
  fieldset { border: 1px solid var(--vscode-panel-border); padding: 6px 8px; min-width: 0; }
  legend { font-size: 11px; color: var(--vscode-descriptionForeground); }
  .binding { display: flex; gap: 8px; align-items: center; } .binding label { display: flex; align-items: center; flex: 1; }
  .binding input[type="checkbox"] { width: auto; } .binding > input { width: 130px; min-width: 60px; }
  p, small, .badge { color: var(--vscode-descriptionForeground); line-height: 1.6; }
  .error { color: var(--vscode-errorForeground); } pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  .image { display: block; overflow-wrap: anywhere; font-size: 11px; margin: 8px 0; }
</style>
