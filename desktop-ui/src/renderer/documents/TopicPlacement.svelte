<script lang="ts">
  import { untrack } from 'svelte';
  import type { TopicPlacement } from '../../../../control-plane/src/topicPlacementContract';
  import type { SearchBugReportInput } from '../../shared/contracts';
  import ReportBugDialog from '../ReportBugDialog.svelte';
  import PopupFrame from '../PopupFrame.svelte';
  import PlacementContent from './PlacementContent.svelte';
  import type { PlacementCardState } from './cardConfiguration';
  import { toAgentMessageVM, type AgentMessageVM } from '../../../../shared/viewModels/agentMessageVms';
  import { placementBugContext } from './topicPlacementActions';
  import { useSessionBugReportOperation } from '../sessionBugReportOperation';

  let { id, title, resourceVersion, editable, autoLoad = false, environment = '', saved = true,
    onOpenTopic, onOpenWorkstream, onBeforeApply, onApplied, operation = $bindable<PlacementCardState | null>(null),
    initialResult, storedMessage, storedMessageIds, onUpdated }: {
    id: string; title: string; resourceVersion: number; editable: boolean;
    autoLoad?: boolean; environment?: string; saved?: boolean;
    onOpenTopic?: (id: string) => void; onOpenWorkstream?: (id: string) => void;
    onApplied?: () => Promise<void>; onBeforeApply?: (id: string) => void;
    operation?: PlacementCardState | null; initialResult?: TopicPlacement;
    storedMessage?: AgentMessageVM; storedMessageIds?: readonly string[]; onUpdated?: () => Promise<void>;
  } = $props();
  let result = $state<TopicPlacement | null>(null);
  let message = $state<AgentMessageVM | null | undefined>(undefined);
  let loading = $state(false);
  let applying = $state(false);
  let error = $state('');
  let notice = $state('');
  let checksStopped = $state(false);
  let visible = $state(typeof document === 'undefined' || !document.hidden);
  let reporting = $state<SearchBugReportInput['search'] | null>(null);
  let reviewing = $state(false);
  let dialog = $state<HTMLDialogElement>();
  let preview = $state<TopicPlacement | null>(null);
  let previewLoading = $state(false);
  let previewError = $state('');
  let reviewSource = $state<{ id: string; environment: string; version: number } | null>(null);
  let choiceSource = $state<{ id: string; environment: string } | null>(null);
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  const retryDelays = [2000, 4000, 8000, 16000, 30000];
  const requestContext = $derived(JSON.stringify([id, resourceVersion, environment, saved, visible, autoLoad]));
  const storedRevision = $derived(storedMessage ? `${storedMessage.id}:${storedMessage.resourceVersion}:${storedMessage.status}` : '');
  const collectionIds = $derived(storedMessageIds ?? (storedMessage ? [storedMessage.id] : []));
  const collectionRevision = $derived(JSON.stringify([id, environment, collectionIds]));
  const captured = $derived(result ?? initialResult ?? null);
  const active = $derived(message === undefined ? storedMessage : message);
  const acceptDisabledReason = $derived(disabledReason(captured)
    || (!active || active.status === 'resolved' ? 'This card is closed. Review placement from the Topic header.' : ''));
  const reviewAcceptReason = $derived(disabledReason(preview));
  const canPublish = $derived(preview?.state === 'ready' && preview.sourceVersion === resourceVersion
    && saved && !previewLoading && !applying && reviewSource?.id === id && reviewSource.environment === environment);
  const reviewState = $derived<PlacementCardState>({
    result: preview, message, loading: previewLoading, applying, error: previewError, notice: '',
    checksStopped: true, autoLoad: false, editable, saved, acceptDisabledReason: reviewAcceptReason,
    refresh, apply: () => choose('accept', preview, true), report,
  });
  let requestSettled = Promise.resolve();
  let generation = 0;
  let removalGeneration = 0;
  let previousMessageIds: readonly string[] = [];
  let collectionSource = { id, environment };
  let previousStoredRevision = '';
  let choiceRemovals: Set<string> | undefined;

  function disabledReason(value: TopicPlacement | null): string {
    if (loading || previewLoading || applying) return 'Wait for the current placement operation.';
    if (!saved) return 'Finish saving the Topic first.';
    if (!value || value.state !== 'ready') return 'Refresh placement to obtain a ready recommendation.';
    if (value.sourceVersion !== resourceVersion) return 'The Topic changed. Refresh the preview before accepting.';
    if (!editable) return 'This Topic is read-only.';
    if (!value.suggestions.length) return 'There is no new placement recommendation to accept.';
    return '';
  }
  function clearRecovery(): void { clearTimeout(recoveryTimer); recoveryTimer = undefined; }
  async function queued<T>(run: () => Promise<T>, current: () => boolean): Promise<T | undefined> {
    const previous = requestSettled;
    let settle = () => {};
    requestSettled = new Promise<void>(resolve => { settle = resolve; });
    try { await previous; return current() ? await run() : undefined; }
    finally { settle(); }
  }
  useSessionBugReportOperation(() => {
    const value = reviewing ? preview : captured;
    return value || loading || error || previewLoading || previewError ? {
      kind: 'placement', search: $state.snapshot(placementBugContext(
        { id, title, resourceVersion: reviewing ? reviewSource?.version ?? resourceVersion : resourceVersion },
        value, value?.suggestions[0] ?? null, reviewing ? previewError : error, loading || previewLoading)),
    } : null;
  });
  $effect(() => {
    void requestContext;
    const current = ++generation;
    return untrack(() => {
      result = initialResult ?? null; message = undefined; error = ''; notice = ''; loading = false; checksStopped = false;
      if (applying && choiceSource && (choiceSource.id !== id || choiceSource.environment !== environment)) applying = false;
      if (reviewSource && (reviewSource.id !== id || reviewSource.environment !== environment)) {
        reviewing = false; preview = null; previewLoading = false; applying = false;
      } else if (reviewing && !applying) {
        if (previewLoading || !visible) previewError = 'The preview context changed. Refresh it before choosing an action.';
        if (reviewSource?.version !== resourceVersion || !saved) previewError = 'The Topic changed. Finish saving and refresh the preview.';
        previewLoading = false;
      }
      const timer = autoLoad && saved && visible && !reviewing && !applying ? setTimeout(() => {
        if (current === generation) void suggest();
      }, 0) : undefined;
      return () => { generation++; clearTimeout(timer); clearRecovery(); };
    });
  });
  $effect(() => {
    void storedRevision;
    void collectionRevision;
    untrack(() => {
      const incoming = storedMessage;
      const nextIds = new Set(collectionIds);
      const sameCollection = collectionSource.id === id && collectionSource.environment === environment;
      const selectedChanged = !sameCollection || storedRevision !== previousStoredRevision;
      const removedIds = sameCollection
        ? previousMessageIds.filter(messageId => !nextIds.has(messageId)) : [];
      previousMessageIds = [...nextIds];
      collectionSource = { id, environment };
      previousStoredRevision = storedRevision;
      if (removedIds.length) {
        for (const messageId of removedIds) choiceRemovals?.add(messageId);
        removalGeneration++; clearRecovery();
        if (message && removedIds.includes(message.id)) {
          result = null; message = incoming ? undefined : null;
        }
        loading = false;
        error = ''; notice = ''; checksStopped = true;
      }
      if (selectedChanged && incoming?.card?.type === 'placement' && incoming.topics.includes(id)
        && (incoming.resourceVersion ?? 0) > (message?.resourceVersion ?? 0)) {
        result = incoming.card.result;
        message = incoming;
      }
    });
  });
  $effect(() => {
    operation = { result: captured, message: active, loading: loading || previewLoading, applying, error, notice,
      checksStopped, autoLoad, editable, saved, acceptDisabledReason, refresh, apply, report };
  });
  $effect(() => {
    if (reviewing && dialog && !dialog.open) dialog.showModal();
  });

  async function suggest(attempt = 0): Promise<void> {
    if (loading || applying || reviewing || !saved || !visible) return;
    clearRecovery();
    const current = ++generation, topicId = id, version = resourceVersion, sourceEnvironment = environment;
    const removal = removalGeneration, storedVersion = storedMessage?.resourceVersion ?? 0;
    const automatic = autoLoad;
    const isCurrent = () => current === generation && removal === removalGeneration && id === topicId && resourceVersion === version
      && environment === sourceEnvironment && autoLoad === automatic && saved && visible && !reviewing;
    loading = true; error = ''; notice = '';
    if (attempt === 0) { result = null; checksStopped = false; }
    try {
      if (!window.workingMemory.refreshPlacementCard) throw new Error('Update the desktop and selected backend to support placement cards.');
      const response = await queued(() => window.workingMemory.refreshPlacementCard(topicId, version), isCurrent);
      if (!response || !isCurrent()) return;
      if (response.result.sourceVersion !== version) throw new Error('The Topic changed. Refresh placement again.');
      const updated = response.message ? toAgentMessageVM(response.message) : null;
      if (storedMessage?.card?.type === 'placement'
        && (storedMessage.resourceVersion ?? 0) > (updated ? updated.resourceVersion ?? 0 : storedVersion)) {
        result = storedMessage.card.result; message = storedMessage; return;
      }
      const changed = updated?.id !== active?.id || updated?.resourceVersion !== active?.resourceVersion;
      result = response.result; message = updated;
      if (changed) await onUpdated?.();
      if (!isCurrent()) return;
      if (result.state === 'pending' && automatic) {
        const delay = retryDelays[attempt];
        if (delay === undefined) checksStopped = true;
        else recoveryTimer = setTimeout(() => { if (isCurrent()) void suggest(attempt + 1); }, delay);
      }
    } catch (cause) {
      if (isCurrent()) { error = cause instanceof Error ? cause.message : String(cause); checksStopped = true; }
    } finally { if (isCurrent()) loading = false; }
  }
  export async function refresh(): Promise<void> {
    if (!saved || !visible || applying || previewLoading) return;
    clearRecovery();
    const current = ++generation;
    const source = { id, version: resourceVersion, environment };
    reviewSource = source; reviewing = true; preview = null; previewError = ''; previewLoading = true; loading = false;
    const isCurrent = () => current === generation && reviewing && id === source.id
      && environment === source.environment && resourceVersion === source.version && saved;
    try {
      const value = await queued(() => window.workingMemory.suggestTopicPlacement(source.id), isCurrent);
      if (!value || !isCurrent()) return;
      if (value.sourceVersion !== source.version) throw new Error('The Topic changed. Refresh the preview.');
      preview = value;
    } catch (cause) {
      if (isCurrent()) previewError = cause instanceof Error ? cause.message : String(cause);
    } finally { if (isCurrent()) previewLoading = false; }
  }
  async function choose(decision: 'publish' | 'accept', value: TopicPlacement | null, fromPreview: boolean): Promise<void> {
    if (applying) return;
    const reason = decision === 'accept' ? disabledReason(value)
      : !saved || value?.state !== 'ready' || value.sourceVersion !== resourceVersion ? 'The preview is not current. Refresh it before publishing.' : '';
    if (reason || !value) {
      if (fromPreview) previewError = reason || 'Refresh the preview first.';
      else error = reason || 'Refresh placement first.';
      return;
    }
    const topicId = id, sourceEnvironment = environment;
    const removedIds = new Set<string>();
    choiceRemovals = removedIds;
    const sameSource = () => id === topicId && environment === sourceEnvironment;
    choiceSource = { id: topicId, environment: sourceEnvironment };
    applying = true; error = ''; previewError = ''; clearRecovery(); ++generation;
    try {
      if (decision === 'accept') onBeforeApply?.(topicId);
      const response = await queued(() => window.workingMemory.refreshPlacementCard(topicId, value.sourceVersion, { decision, preview: $state.snapshot(value) }), sameSource);
      if (!response || !sameSource()) return;
      if (response.decision !== decision) throw new Error('Update the backend to support explicit placement review choices.');
      if (decision === 'publish' && response.message?.status !== 'open') throw new Error('The backend did not publish a visible placement card.');
      if (!response.message || !removedIds.has(response.message.id)) {
        message = response.message ? toAgentMessageVM(response.message) : null;
        result = decision === 'accept' ? null : response.result;
      }
      reviewing = false; preview = null; previewLoading = false;
      if (decision === 'accept') await onApplied?.();
      else await onUpdated?.();
    } catch (cause) {
      if (sameSource()) {
        const text = cause instanceof Error ? cause.message : String(cause);
        if (fromPreview && reviewing) previewError = text; else error = text;
      }
    } finally {
      if (choiceRemovals === removedIds) choiceRemovals = undefined;
      if (sameSource()) applying = false;
    }
  }
  async function apply(): Promise<void> { await choose('accept', captured, false); }
  function cancelReview(): void { reviewing = false; previewLoading = false; preview = null; ++generation; }
  function report(): void {
    const value = reviewing ? preview : captured;
    reporting = $state.snapshot(placementBugContext({ id, title, resourceVersion }, value, value?.suggestions[0] ?? null,
      reviewing ? previewError : error, loading || previewLoading));
  }
</script>

<svelte:document onvisibilitychange={() => { visible = !document.hidden; }} />
{#if loading || error || result?.state === 'pending'}
  <div class="placement-operation" aria-label="Placement status">
    <PlacementContent result={result?.state === 'pending' ? result : null} state={operation} {onOpenTopic} {onOpenWorkstream} />
  </div>
{/if}

{#snippet reviewActions()}
  <button class="popup-action-button" aria-label="Accept" title={reviewAcceptReason || 'Accept this captured placement'}
    disabled={!!reviewAcceptReason} onclick={() => choose('accept', preview, true)}><span class="codicon codicon-check" aria-hidden="true"></span></button>
  <button class="popup-action-button" aria-label="Minimize" title="Publish a compact card" disabled={!canPublish}
    onclick={() => choose('publish', preview, true)}><span class="codicon codicon-chrome-minimize" aria-hidden="true"></span></button>
  <button class="popup-action-button" aria-label="Close preview" title="Keep a visible compact card and close preview" disabled={!canPublish}
    onclick={() => choose('publish', preview, true)}><span class="codicon codicon-close" aria-hidden="true"></span></button>
{/snippet}
{#if reviewing}
  <dialog class="popup-dialog placement-review" bind:this={dialog} aria-label="Review placement"
    oncancel={event => { event.preventDefault(); if (applying) return; if (canPublish && !previewError) void choose('publish', preview, true); else cancelReview(); }}>
    <PopupFrame title="Placement review" label="Placement review" actions={reviewActions}>
      <PlacementContent result={preview} state={reviewState} {onOpenTopic} {onOpenWorkstream} />
      {#if reviewAcceptReason}<p role="note">{reviewAcceptReason}</p>{/if}
      {#if !applying}
        <button onclick={() => refresh()} disabled={!saved || previewLoading}>Refresh preview</button>
        {#if previewLoading || previewError || preview?.state !== 'ready'}<button onclick={cancelReview}>Cancel review</button>{/if}
      {/if}
    </PopupFrame>
  </dialog>
{/if}
{#if reporting}
  <ReportBugDialog onClose={() => { reporting = null; }} supportingEvidence={reporting.supportingEvidence}
    evidenceDescription="The report includes the displayed recommendation, captured versions, readiness and errors."
    capture={description => window.workingMemory.createSearchBugReport({ description, search: $state.snapshot(reporting!) })} />
{/if}
<style>
  .placement-review { width: min(760px, 92vw); max-height: 85vh; }
</style>
