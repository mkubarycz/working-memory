<script lang="ts">
  import { onMount } from 'svelte';
  import type { PublicFeedbackSettings } from '../../shared/contracts';
  let settings = $state<PublicFeedbackSettings | null>(null);
  let busy = $state(false);
  let error = $state('');
  onMount(() => {
    void update('status');
  });
  async function update(action: 'status' | 'connect' | 'disconnect'): Promise<void> {
    busy = true;
    error = '';
    try {
      settings = action === 'connect' ? await window.workingMemory.connectPublicFeedback()
        : action === 'disconnect' ? await window.workingMemory.clearPublicFeedbackSettings()
        : await window.workingMemory.getPublicFeedbackSettings();
    } catch (reason) { error = reason instanceof Error ? reason.message : String(reason); }
    finally { busy = false; }
  }
</script>

<section aria-label="Feedback settings">
  <h2>Feedback</h2>
  <p>Reports are encrypted for the Feedback receiver before leaving this computer.
    Uploading queues a report; it does not confirm import into Working Memory.</p>
  {#if settings?.state === 'pending'}
    <p role="status">Legacy connection pending. Sending migrates a retained connection automatically.
      The Feedback service must support automatic connections.</p>
  {:else if settings?.state === 'connected'}
    <p role="status">Connected. This computer can upload encrypted reports within the service limits.</p>
  {:else if settings?.state === 'revoked'}
    <p role="status">These credentials were revoked and will not be replaced automatically.
      You can explicitly create a new connection.</p>
  {:else if settings?.state === 'expired'}
    <p role="status">The saved connection is expired or no longer known to the service.
      Create a new connection to obtain fresh credentials.</p>
  {:else}
    <p>Your first Feedback send connects this computer automatically.
      No pairing code, owner approval or Azure credentials to paste.</p>
  {/if}
  {#if settings}<p>Service: {settings.destination}</p>{/if}
  <p>Device credentials are protected in the desktop credential vault. Disconnect revokes this device.
    There is no local-network delivery fallback.</p>
  <p>Revocation applies to retained credentials, not a permanent computer ban.
    Public connections share bounded service quotas; encryption does not prevent spam.</p>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  <div>
    <button onclick={() => void update('connect')} disabled={busy || !settings || settings.state === 'connected'}>{settings?.state === 'pending' ? 'Retry connection' : 'Create new connection'}</button>
    <button onclick={() => void update('status')} disabled={busy}>Check connection</button>
    <button onclick={() => void update('disconnect')} disabled={busy || settings?.state === 'disconnected'}>Disconnect and revoke</button>
  </div>
</section>

<style>
  section { max-width: 720px; }
  p { line-height: 1.5; overflow-wrap: anywhere; }
  button { margin: 12px 8px 0 0; }
  .error { color: #91251f; }
</style>
