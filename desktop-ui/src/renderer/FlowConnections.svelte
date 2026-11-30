<script lang="ts">
  import { onMount } from 'svelte';
  import type { OAuthConnection, WorkingMemoryConnection, ExecutionQueueEntry } from '../../../shared/flows';
  import QueueSettings from './QueueSettings.svelte';
  let { connectionId, onTitle, onOpenRunner }: {
    connectionId: string; onTitle: (title: string) => void; onOpenRunner?: (id: string, name: string) => void;
  } = $props();
  let connection = $state<OAuthConnection | WorkingMemoryConnection | null>(null), revision = $state(0);
  let concurrency = $state(1), minIntervalMs = $state(0), clientSecret = $state('');
  let entries = $state<ExecutionQueueEntry[]>([]), dirty = $state(false), tab = $state('settings');
  let error = $state(''), notice = $state(''), busy = $state(false), mounted = true;
  let loading: Promise<void> | null = null;
  const isGmail = $derived(connection && !('type' in connection) ? connection.authorizationUrl.startsWith('https://accounts.google.com/') : false);
  let gmailRunner = $state<{ id: string; name: string } | null>(null);
  async function connect() {
    if (!connection) throw new Error('Connection not loaded.');
    if ('type' in connection) throw new Error('Working Memory uses owner-approved client access, not OAuth sign-in.');
    if (dirty) await save();
    const secret = clientSecret; clientSecret = '';
    await window.workingMemory.connectFlowAccount({ id: connection.id, name: connection.name, clientId: connection.clientId,
      clientSecret: secret, authorizationUrl: connection.authorizationUrl, tokenUrl: connection.tokenUrl, scopes: connection.scopes });
    await load(); notice = isGmail && gmailRunner ? 'Account connected. The Gmail starter runners are ready to build and test.'
      : 'Account connected. Select it in a Runner configuration.';
  }
  function load(resetDraft = false): Promise<void> {
    if (loading) return loading;
    loading = (async () => {
      const settings = await window.workingMemory.readConnectionSettings(connectionId);
      const snapshot = await window.workingMemory.flowOperation({ action: 'snapshot' });
      if (!mounted) return;
      entries = snapshot.queues.filter(entry => entry.key === `connection:${connectionId}`);
      const listing = snapshot.flows.flatMap(flow => flow.definition.stages).find(stage => /list\s+(gmail\s+)?messages/i.test(stage.name));
      const runner = snapshot.runners.find(runner => runner.id === listing?.runnerId);
      gmailRunner = runner ? { id: runner.id, name: runner.name } : null;
      if (!dirty || resetDraft) {
        connection = settings;
        revision = settings.revision; concurrency = settings.concurrency; minIntervalMs = settings.minIntervalMs;
        dirty = false;
        onTitle(connection.name);
      }
    })().finally(() => { loading = null; });
    return loading;
  }
  async function perform(action: () => Promise<void>) {
    busy = true; error = ''; notice = '';
    try {
      // Drain polls before mutating so their replies cannot cross the write boundary.
      await loading;
      if (!mounted) return;
      await action();
    } catch (cause) { if (mounted) error = cause instanceof Error ? cause.message : String(cause); }
    finally { busy = false; }
  }
  async function save() {
    if (!connection) throw new Error('Connection not loaded.');
    if ('type' in connection) await window.workingMemory.saveWorkingMemoryConnection({
      id: connection.id, name: connection.name, revision, concurrency, minIntervalMs });
    else await window.workingMemory.saveFlowConnection({ id: connection.id, name: connection.name, clientId: connection.clientId,
        authorizationUrl: connection.authorizationUrl, tokenUrl: connection.tokenUrl, scopes: connection.scopes,
        revision, concurrency, minIntervalMs });
    await load(true); if (mounted) notice = 'Connection settings saved.';
  }
  onMount(() => {
    void perform(load);
    const timer = setInterval(() => {
      if (!busy) void load().catch(cause => { if (mounted) error = cause instanceof Error ? cause.message : String(cause); });
    }, 3000);
    return () => { mounted = false; clearInterval(timer); };
  });
</script>
<section class="connection-editor" aria-label="Connection editor">
  {#if connection}
    <header class="platform-page-head">
      <span class="codicon codicon-plug" aria-hidden="true"></span>
      <input class="platform-page-title" aria-label="Connection name" bind:value={connection.name} disabled={busy} oninput={() => dirty = true} />
      <small>{'type' in connection ? connection.connected ? 'Configured' : 'Not connected' : connection.connected ? 'Connected' : connection.clientId ? 'Ready to sign in' : 'OAuth setup required'}</small>
      <button class="icon-button" title="Save Connection" aria-label="Save Connection" disabled={busy || !dirty}
        onclick={() => perform(save)}><span class="codicon codicon-save" aria-hidden="true"></span></button>
    </header>
    <nav aria-label="Connection sections">
      <button class:active={tab === 'settings'} onclick={() => tab = 'settings'}>Settings</button>
      <button aria-label="Connection queue" class:active={tab === 'queue'} onclick={() => tab = 'queue'}>Queue <small>({entries.length})</small></button>
    </nav>
    {#if tab === 'settings'}
      {#if 'type' in connection}
        <p class="hint">Working Memory connection. Exposes Content Create, Read and Update only.
          Delete, Settings and Tools are not granted. No MCP client or owner credential is supplied to runners.</p>
        <p class="hint">Dedicated client: <code>{connection.clientId || 'Approval incomplete'}</code>.
          Expiry, revocation and permissions are checked on every call. Review the client in Settings &gt; Access.</p>
        <button disabled={busy} onclick={() => perform(async () => {
          if (dirty) await save();
          await window.workingMemory.provisionWorkingMemoryConnection(true); await load();
          notice = 'Client access explicitly renewed. No runner was published or enabled.';
        })}>Approve 90-day renewal</button>
        <QueueSettings bind:concurrency bind:minIntervalMs disabled={busy} onChange={() => dirty = true} />
      {:else}
      <div class="actions">
        {#if isGmail}
          <button disabled={busy} onclick={() => perform(async () => {
            if (dirty) await save();
            const imported = await window.workingMemory.importGoogleFlowClient(connectionId);
            if (imported) { dirty = false; await load(); notice = 'Desktop OAuth client imported securely. Click Connect Gmail to sign in.'; }
          })}><span class="codicon codicon-folder-opened" aria-hidden="true"></span> Import Google client JSON</button>
        {/if}
        <button disabled={busy || !connection.clientId.trim()} onclick={() => perform(connect)}>
          <span class="codicon codicon-sign-in" aria-hidden="true"></span> {busy ? 'Working…' : isGmail ? 'Connect Gmail' : 'Sign in'}
        </button>
        <button disabled={busy || !connection.connected} onclick={() => perform(async () => {
          if (dirty) await save();
          await window.workingMemory.disconnectFlowAccount(connectionId); await load(); notice = 'Account disconnected.';
        })}>Disconnect</button>
      </div>
      {#if !connection.clientId}
        <p class="hint" role="status">{isGmail ? 'Import the Desktop OAuth client JSON you downloaded from Google, then connect your Gmail account.' : 'Configure an OAuth application below before signing in.'}</p>
      {:else if isGmail && connection.connected && gmailRunner}
        <p class="hint">Open the Gmail List Messages runner, choose Testing, then Build and test in container. Ingestion remains manual while the timer is 0.</p>
        {#if gmailRunner && onOpenRunner}
          <button onclick={() => gmailRunner && onOpenRunner?.(gmailRunner.id, gmailRunner.name)}>
            <span class="codicon codicon-beaker" aria-hidden="true"></span> Debug List Messages
          </button>
        {/if}
      {:else if connection.connected}
        <p class="hint">Account connected. Select it in a Runner configuration.</p>
      {/if}
      <QueueSettings bind:concurrency bind:minIntervalMs disabled={busy} onChange={() => dirty = true} />
      <p class="hint">These limits apply to all runner executions using this connection, across every flow and test.</p>
      <details open={!isGmail}><summary>OAuth application settings</summary><div class="fields">
        <label>OAuth client ID<input bind:value={connection.clientId} disabled={busy} autocomplete="off" oninput={() => dirty = true} /></label>
        <label>Client secret<input type="password" bind:value={clientSecret} disabled={busy} autocomplete="new-password" placeholder="Only needed when signing in" /></label>
        <label class="wide">Scopes<input bind:value={connection.scopes} disabled={busy} oninput={() => dirty = true} /></label>
      </div>
      <details><summary>Provider endpoints</summary><div class="fields">
        <label>Authorization URL<input bind:value={connection.authorizationUrl} disabled={busy} oninput={() => dirty = true} /></label>
        <label>Token URL<input bind:value={connection.tokenUrl} disabled={busy} oninput={() => dirty = true} /></label>
      </div></details>
      </details>
      <details><summary>Gmail setup</summary><p class="hint">Use a Google Desktop app OAuth client with the Gmail API enabled.
        Add your account as a test user if required. The starter requests modify access for future cleanup; current ingest runners only read. Tokens are encrypted and injected only into configured runner parameters.</p></details>
      {/if}
    {:else}
      <table><thead><tr><th>State</th><th>Execution</th><th>Queued</th></tr></thead><tbody>
        {#each entries as entry (`${entry.key}:${entry.jobId}`)}
          <tr><td>{entry.state}</td><td><code>{entry.jobId}</code></td><td>{new Date(entry.createdAt).toLocaleTimeString()}</td></tr>
        {:else}<tr><td colspan="3">No queued or running executions.</td></tr>{/each}
      </tbody></table>
    {/if}
  {/if}
  {#if error}<p role="alert" class="error">{error}</p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}
</section>
<style>
  .connection-editor { padding: 0; min-height: 100%; box-sizing: border-box; }
  header, nav, .actions { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
  header small { white-space: nowrap; }
  nav { border-bottom: 1px solid var(--vscode-panel-border); gap: 3px; padding-bottom: 6px; }
  nav button { background: transparent; color: var(--vscode-foreground); padding: 4px 9px; }
  nav button.active { background: var(--desktop-accent-soft); }
  .fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin: 12px 0; }
  label { display: grid; gap: 3px; font-size: 11px; } label input { min-width: 0; }
  .wide { grid-column: 1 / -1; } .hint, small { color: var(--vscode-descriptionForeground); font-size: 11px; line-height: 1.5; }
  details { margin: 12px 0; } .error { color: var(--vscode-errorForeground); }
  table { width: 100%; text-align: left; border-collapse: collapse; font-size: 11px; }
  th, td { padding: 6px; border-bottom: 1px solid var(--vscode-panel-border); }
  code { overflow-wrap: anywhere; } @media(max-width:700px) { .fields { grid-template-columns: 1fr; } }
</style>
