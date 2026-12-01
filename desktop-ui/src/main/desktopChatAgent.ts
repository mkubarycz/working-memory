import type {
  CanonicalToolDef,
  CommandJournal,
  CommandJournalAppendInput,
  CommandJournalCreateInput,
  CommandJournalEntityRef,
  CommandJournalEvent,
  CommandJournalFinalizeInput,
  CommandJournalScopeRef,
  CommandJournalStatus,
  ToolCallOutcome,
} from '../../../shared/controlPlaneClient';
import type { ModelEndpointMode } from './config';
import { abortable } from '../../../shared/abort';
import type { ChatContext } from '../shared/contracts';
import {
  appendToolResults,
  createModelConversation,
  desktopToolDescriptors,
  isDestructiveTool,
  isReadOnlyTool,
  modelTurnRequest,
  parseModelTurn,
  type ModelImageInput,
  type ModelConversation,
  type ModelToolCall,
  type ParsedModelTurn,
} from './modelTools';

export interface ToolProgress {
  name: string;
  status: 'completed' | 'failed' | 'cancelled';
  summary: string;
}

export interface NavigationHint {
  kind: 'workstream' | 'topic';
  identifier: string;
}

export interface PendingConfirmation {
  id: string;
  tool: string;
  arguments: Record<string, unknown>;
  batchCount?: number;
  batchActions?: ConfirmationBatchAction[];
}

export interface ConfirmationBatchAction {
  tool: string;
  count: number;
  summary: string;
  arguments: Record<string, unknown>;
}

export interface DesktopAgentResult {
  journalId: string;
  resourceVersion?: number;
  persistenceError?: string;
  message: string;
  status: CommandJournalStatus;
  progress: ToolProgress[];
  mutated: boolean;
  navigation?: NavigationHint;
  pendingConfirmation?: PendingConfirmation;
}

export interface ModelHttpRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  timeoutMs: number;
}

export interface DesktopChatDependencies {
  listTools: () => Promise<CanonicalToolDef[]>;
  callTool: (name: string, args: Record<string, unknown>) => Promise<ToolCallOutcome>;
  journal: {
    read: (id: string) => Promise<CommandJournal | null>;
    create: (input: CommandJournalCreateInput) => Promise<CommandJournal>;
    append: (input: CommandJournalAppendInput) => Promise<CommandJournal>;
    finalize: (input: CommandJournalFinalizeInput) => Promise<CommandJournal>;
  };
}

export interface DesktopChatAgentOptions extends DesktopChatDependencies {
  callModel: (request: ModelHttpRequest) => Promise<unknown>;
  resolveDependencies?: () => DesktopChatDependencies;
  maxIterations?: number;
  totalTimeoutMs?: number;
  requestTimeoutMs?: number;
  now?: () => number;
  createId?: () => string;
}

export interface StartChatInput {
  mode: ModelEndpointMode;
  url: string;
  model: string;
  message: string;
  headers: Record<string, string>;
  provider?: 'openai-compatible' | 'copilot';
  modelTurn?: (conversation: ModelConversation, timeoutMs: number, signal: AbortSignal) => Promise<ParsedModelTurn>;
  images?: ModelImageInput[];
  context?: ChatContext;
  appTools?: {
    tools: CanonicalToolDef[];
    callTool: DesktopChatDependencies['callTool'];
    systemInstructions: string;
    requiresConfirmation?: (toolName: string) => boolean;
    separateConfirmation?: (toolName: string) => boolean;
    deduplicate?: (toolName: string) => boolean;
    onCancel?: () => void;
  };
}

interface Session {
  run: ActiveRun;
  conversation: ModelConversation;
  url: string;
  headers: Record<string, string>;
  modelTurn?: StartChatInput['modelTurn'];
  startedAt: number;
  iterations: number;
  progress: ToolProgress[];
  mutated: boolean;
  journal: CommandJournal;
  modelMs: number;
  toolsMs: number;
  usage: NonNullable<CommandJournal['completion']>['usage'];
  cancelled: boolean;
  executed: Map<string, { callId: string; output: unknown; status: 'success' | 'failure' }>;
  lastExecutionByTool: Map<string, { callId: string; key: string; status: 'success' | 'failure' }>;
  journalCallIds: Map<ModelToolCall, string>;
  usedCallIds: Set<string>;
  navigation?: NavigationHint;
  appToolsRequiringConfirmation: Set<string>;
  separateConfirmations: Set<string>;
  nonDeduplicatedTools: Set<string>;
  readOnlyTools: Set<string>;
  approvedCalls: Set<ModelToolCall>;
  suspended?: {
    turn: ParsedModelTurn;
    calls: ModelToolCall[];
    results: Array<{ call: ModelToolCall; output: unknown }>;
    index: number;
  };
  finalization?: Promise<DesktopAgentResult>;
}

interface ActiveRun {
  controller: AbortController;
  generation: number;
  cancelled: boolean;
  dependencies: DesktopChatDependencies;
  external: Set<Promise<unknown>>;
  journalTail: Promise<void>;
  session?: Session;
  interruption?: Promise<DesktopAgentResult | undefined>;
}

interface PendingTerminal {
  journal: DesktopChatDependencies['journal'];
  input: CommandJournalFinalizeInput;
  result: DesktopAgentResult;
  generation: number;
}

const SYSTEM_PROMPT = [
  'You are the Working Memory desktop assistant.',
  'Use the provided wm-document-* and ws-* tools to read and maintain Working Memory. Prefer exact reads before updates.',
  'A Working Memory document can be a Topic or another readable resource; do not assume "document" or a case number requires a separate case-document kind or an external system.',
  'For lookup-and-update requests, read the selected document, extract each requested title or identifier from its body, discover matching Working Memory resources, read candidates to verify their identity, then update the original topic while preserving unrelated Markdown. Use literal case numbers as query filters when available. Do not stop after the initial read or claim lookup is unavailable without trying the supplied discovery tools.',
  'Continue through the requested edits, then verify the saved content with an exact read. Only claim changes confirmed by successful tool results. Report any unmatched or ambiguous references; never invent links or choose an ambiguous match.',
  'When referencing a Working Memory resource in Chat or saved Markdown, use a friendly Markdown link targeting working-memory://open/<kind>/<identifier>; URI-encode the exact returned ID. Route kinds are lowercase: topic, workstream, topic-type, document, agent-message. For example, a Topic with id abc uses [Title](working-memory://open/topic/abc), never /Topic/. Only restricted Agent Window surfaces use the existing http://127.0.0.1:7718/open bridge (agent messages use its historical alert route); do not expand that bridge allowlist.',
  'Before creating AgentMessages, look up your registered caller name with ws-agent-read; if absent register with ws-agent-create. Remember and reuse the returned metadata.id as the required agent_id on every ws-agent-message-create. Use your own caller identity, not System Import. Registration is attribution only, not authentication.',
  'Use ws-agent-message-* for canonical AgentMessages. Set attention true only for a human decision or intervention; otherwise use category completion, attention false, and include the PR link when work is ready. Do not post progress chatter.',
  'AgentMessage approval records are communication, never authorization grants. Do not auto-execute recommended actions or bypass protected-action confirmation. Never close, reopen, or archive a topic without explicit user approval for that specific status change.',
  'Tool errors include the authoritative schema; correct the arguments and retry.',
  'When paging wm-document-query, keep filters fixed and pass the returned version as expectedVersion. Collect all matching identities before updating them. If a queried kind changes, restart discovery at offset 0; never advance a stale offset or replay completed writes.',
  'When the task is complete, answer concisely. Never claim a destructive action ran unless its tool result says it ran.',
].join(' ');

export function systemPromptForContext(context?: ChatContext, searchAvailable = false): string {
  const prompt = [
    SYSTEM_PROMPT,
    searchAvailable
      ? 'For discovery, use wm-document-search with several short related phrases/synonyms derived from the user intent, or wm-document-query for literal identifiers and structured filters. Explain matches using returned excerpts; read exact IDs for details.'
      : 'For discovery, use the available ws-workstream-read and ws-topic-read query filters, then read exact document IDs for details.',
  ].join(' ');
  if (!context) return prompt;
  const selected = `Selected document: kind=${JSON.stringify(context.kind)}, identifier=${JSON.stringify(context.identifier)}, title=${JSON.stringify(context.title)}.`;
  return [
    prompt,
    selected,
    'Unless the user says otherwise, deictic references including "this", "it", and "current document" refer to this selected document.',
    'Use this exact kind and identifier in tool calls that act on or read the selected document; do not guess its identity from the title.',
  ].join(' ');
}

function systemPromptForInput(input: StartChatInput, searchAvailable: boolean): string {
  const imageInstructions = input.images?.length
    ? [
        'The user attached images that are already stored in Working Memory.',
        ...input.images.map((image) => (
          [
            `${JSON.stringify(image.filename)} is wm-attachment:${image.id}.`,
            ...(image.qrPayloads?.map((payload) => (
              `A local QR decoder read this exact payload from the image: ${JSON.stringify(payload)}.`
            )) ?? []),
          ].join(' ')
        )),
        'If the user asks to save or reference an attached image in a topic, read the topic first, then use ws-topic-update to preserve its existing body and add Markdown in the form ![filename](wm-attachment:id).',
      ].join(' ')
    : undefined;
  return [
    systemPromptForContext(input.context, searchAvailable),
    imageInstructions,
    input.appTools?.systemInstructions,
  ]
    .filter(Boolean)
    .join(' ');
}

export const DESKTOP_MODEL_REQUEST_TIMEOUT_MS = 60_000;
export const DESKTOP_DEFAULT_MAX_MODEL_TURNS = 24;
export const DESKTOP_DEFAULT_TOTAL_TOOL_RUN_TIMEOUT_MS = 270_000;

export async function chatToolsWithFeatures(
  client: { listTools: () => Promise<CanonicalToolDef[]> },
  readFeatures: (signal: AbortSignal) => Promise<{ search: boolean }>,
  onFeatureError: (error: unknown) => void,
): Promise<CanonicalToolDef[]> {
  const signal = AbortSignal.timeout(2000);
  const availability = abortable(Promise.resolve().then(() => readFeatures(signal)), signal)
    .catch(error => { onFeatureError(error); return { search: false }; });
  const [tools, features] = await Promise.all([client.listTools(), availability]);
  return features.search ? tools : tools.filter(tool => !['wm-document-search', 'wm-document-query', 'wm-semantic-search', 'wm-semantic-status'].includes(tool.name));
}

export class DesktopChatAgent {
  private readonly pending = new Map<string, Session>();
  private readonly active = new Set<ActiveRun>();
  private readonly pendingTerminal = new Map<string, PendingTerminal>();
  private generation = 0;
  private readonly maxIterations: number;
  private readonly totalTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly now: () => number;
  private readonly createId: () => string;

  constructor(private readonly options: DesktopChatAgentOptions) {
    this.maxIterations = options.maxIterations ?? DESKTOP_DEFAULT_MAX_MODEL_TURNS;
    this.totalTimeoutMs = options.totalTimeoutMs ?? DESKTOP_DEFAULT_TOTAL_TOOL_RUN_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DESKTOP_MODEL_REQUEST_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? (() => crypto.randomUUID());
  }

  diagnostics(journalId?: string) {
    const run = journalId ? [...this.active].find(candidate => candidate.session?.journal.id === journalId) : undefined;
    const session = run?.session;
    return {
      activeRunsOnThisDesktop: this.active.size,
      localRun: !journalId ? 'unidentified' : run ? 'tracked' : 'not tracked on this desktop',
      ownershipNote: 'Absence from this desktop does not prove a run on another device has stopped.',
      limits: { maxIterations: this.maxIterations, totalTimeoutMs: this.totalTimeoutMs, requestTimeoutMs: this.requestTimeoutMs },
      ...(run && session ? {
        cancelled: run.cancelled, aborted: run.controller.signal.aborted,
        outstandingOperations: run.external.size, iterations: session.iterations,
        awaitingConfirmation: Boolean(session.suspended), finalizing: Boolean(session.finalization),
        elapsedMs: Math.max(0, this.now() - session.startedAt), progress: session.progress,
      } : {}),
    };
  }

  async reset(): Promise<void> {
    this.generation += 1;
    this.pendingTerminal.clear();
    const active = [...this.active];
    active.forEach((run) => { run.cancelled = true; });
    const pending = new Map(this.pending);
    this.pending.clear();
    await Promise.allSettled(active.map((run) => {
      const confirmation = [...pending.entries()].find(([, session]) => session.run === run);
      return this.interrupt(run, confirmation?.[0]);
    }));
    active.forEach((run) => { this.active.delete(run); });
  }

  async retryTerminalPersistence(id: string): Promise<DesktopAgentResult | undefined> {
    const pending = this.pendingTerminal.get(id);
    if (!pending || pending.generation !== this.generation) return undefined;
    if ([...this.active].some(run => run.session?.journal.id === id)) {
      throw new Error('This run is still active on this desktop. Wait for it to stop before saving its final status.');
    }
    return this.saveTerminal(pending, true);
  }

  private async saveTerminal(pending: PendingTerminal, readFirst = false): Promise<DesktopAgentResult> {
    const { journal, input, result } = pending;
    try {
      if (!readFirst) {
        try {
          const saved = await journal.finalize(input);
          this.pendingTerminal.delete(input.id);
          return { ...result, resourceVersion: saved.resourceVersion, persistenceError: undefined };
        } catch (error) {
          console.error('[chat] Terminal journal save failed; reconciling before retry:', error);
        }
      }
      const current = await journal.read(input.id);
      if (!current) throw new Error('The command journal no longer exists.');
      if (isTerminalJournal(current)) {
        if (!current.completion) throw new Error('The terminal journal has no completion evidence.');
        this.pendingTerminal.delete(input.id);
        return {
          ...result, resourceVersion: current.resourceVersion, status: current.status,
          message: current.completion.finalAssistantText, mutated: result.mutated || current.completion.mutated,
          persistenceError: undefined,
        };
      }
      if (current.resourceVersion !== input.expectedResourceVersion) {
        throw new Error('The journal changed after the last acknowledged write. Review its evidence before marking it interrupted.');
      }
      if (current.status === 'awaiting_confirmation') {
        const confirmation = current.events.at(-1);
        if (confirmation?.type !== 'confirmation_requested') {
          throw new Error('The journal has no canonical pending confirmation. Inspect its evidence before recovering it.');
        }
        const cancelled = await journal.append({
          id: input.id, expectedResourceVersion: current.resourceVersion,
          events: [{
            id: `${input.id}:event:${current.events.length + 1}`,
            sequence: current.events.length + 1, timestamp: this.now(),
            type: 'confirmation_resolved', confirmationId: confirmation.confirmationId,
            ...(confirmation.callId ? { callId: confirmation.callId } : {}), resolution: 'cancelled',
          }],
        });
        // A lost append response must retain the old CAS guard.
        input.expectedResourceVersion = cancelled.resourceVersion;
      }
      const saved = await journal.finalize(input);
      this.pendingTerminal.delete(input.id);
      return { ...result, resourceVersion: saved.resourceVersion, persistenceError: undefined };
    } catch (error) {
      const persistenceError = `The request stopped, but its final status could not be saved: ${error instanceof Error ? error.message : String(error)}. `
        + 'Retry saving status without rerunning the request. After restarting the desktop, review the journal and use Mark interrupted.';
      console.error('[chat]', persistenceError);
      this.pendingTerminal.set(input.id, pending);
      return { ...result, persistenceError };
    }
  }

  async start(input: StartChatInput): Promise<DesktopAgentResult> {
    const run: ActiveRun = {
      generation: this.generation,
      cancelled: false,
      controller: new AbortController(),
      dependencies: this.options.resolveDependencies?.() ?? this.options,
      external: new Set(),
      journalTail: Promise.resolve(),
    };
    this.active.add(run);
    if (input.appTools?.onCancel) run.controller.signal.addEventListener('abort', input.appTools.onCancel, { once: true });
    try {
    const tools = [
      ...desktopToolDescriptors(await this.external(run, run.dependencies.listTools())),
      ...(input.appTools?.tools ?? []),
    ];
    if (input.appTools) {
      const controlPlaneCall = run.dependencies.callTool;
      const appNames = new Set(input.appTools.tools.map((tool) => tool.name));
      run.dependencies = {
        ...run.dependencies,
        callTool: (name, args) => appNames.has(name)
          ? input.appTools!.callTool(name, args)
          : controlPlaneCall(name, args),
      };
    }
    this.assertCurrent(run);
    const startedAt = this.now();
    const secretValues = secretHeaderValues(input.headers);
    let journal: CommandJournal;
    try {
      journal = await this.external(run, run.dependencies.journal.create({
        startedAt,
        provider: { endpoint: sanitizedEndpoint(input.url), mode: input.provider === 'copilot' ? 'copilot' : input.mode, model: input.model.slice(0, 256) },
        request: {
          userText: sanitizeJournalText(input.message, secretValues).slice(0, 32_768),
          ...(input.images?.length ? {
            attachments: input.images.map((image) => ({
              id: image.id,
              filename: sanitizeJournalText(image.filename, secretValues).slice(0, 1_024),
              mimeType: image.mimeType,
            })),
          } : {}),
        },
        primaryScope: scopeForContext(input.context, secretValues),
        ...(input.context ? { entityRefs: [{ ...scopeForContext(input.context, secretValues), relation: 'referenced' }] } : {}),
      }));
    } catch (error) {
      throw journalFailure('create', error);
    }
    const session: Session = {
      run,
      conversation: createModelConversation({
        mode: input.mode,
        model: input.model,
        systemPrompt: systemPromptForInput(input, tools.some(tool => tool.name === 'wm-document-search')),
        userMessage: input.message,
        userImages: input.images,
        tools,
      }),
      url: input.url,
      headers: input.headers,
      modelTurn: input.modelTurn,
      startedAt,
      iterations: 0,
      progress: [],
      mutated: false,
      journal,
      modelMs: 0,
      toolsMs: 0,
      usage: undefined,
      cancelled: false,
      executed: new Map(),
      lastExecutionByTool: new Map(),
      journalCallIds: new Map(),
      usedCallIds: new Set(),
      appToolsRequiringConfirmation: new Set(
        input.appTools?.tools
          .filter((tool) => input.appTools?.requiresConfirmation?.(tool.name))
          .map((tool) => tool.name) ?? [],
      ),
      separateConfirmations: new Set(input.appTools?.tools.filter(tool => input.appTools?.separateConfirmation?.(tool.name)).map(tool => tool.name)),
      nonDeduplicatedTools: new Set(input.appTools?.tools.filter(tool => input.appTools?.deduplicate?.(tool.name) === false).map(tool => tool.name)),
      readOnlyTools: new Set(tools.filter(isReadOnlyTool).map(tool => tool.name)),
      approvedCalls: new Set(),
    };
    run.session = session;
    this.assertCurrent(run);
    return await this.continue(session);
    } catch (error) {
      if (isEnvironmentChanged(error)) {
        const interrupted = await this.interrupt(run);
        if (interrupted) return interrupted;
      }
      if (run.session) {
        const failed = await this.failUnexpected(run.session, error);
        if (failed) return failed;
      }
      throw error;
    } finally {
      if (!run.session?.suspended) this.active.delete(run);
    }
  }

  async resolveConfirmation(id: string, confirmed: boolean): Promise<DesktopAgentResult> {
    const session = this.pending.get(id);
    if (!session?.suspended) throw new Error('This pending tool action no longer exists.');
    this.assertCurrent(session.run);
    try {
    const state = session.suspended;
    const call = state.calls[state.index];
    await this.append(session, [{
      ...this.eventBase(session, 'confirmation-resolution'),
      type: 'confirmation_resolved',
      confirmationId: id,
      callId: this.journalCallId(session, call),
      resolution: confirmed ? 'approved' : 'rejected',
    }]);
    this.pending.delete(id);
    session.suspended = undefined;
    if (confirmed) {
      confirmationBatch(state.calls, state.index, session.appToolsRequiringConfirmation, session.separateConfirmations)
        .slice(1)
        .forEach((approvedCall) => session.approvedCalls.add(approvedCall));
      state.results.push({ call, output: await this.execute(session, call) });
    } else {
      const output = { ok: false, error: 'User cancelled this destructive action. Do not retry it unless the user asks again.' };
      state.results.push({ call, output });
      session.progress.push({ name: call.name, status: 'cancelled', summary: 'Cancelled' });
      session.cancelled = true;
      await this.append(session, [{
        ...this.eventBase(session, 'tool-result'),
        type: 'tool_result',
        callId: this.journalCallId(session, call),
        status: 'cancelled',
        error: sanitizeForJournal(output, secretHeaderValues(session.headers)),
        durationMs: 0,
      }]);
    }
    const paused = await this.executeCalls(session, state.turn, state.calls, state.results, state.index + 1);
    if (paused) return paused;
    appendToolResults(session.conversation, state.turn, state.results);
    return await this.continue(session);
    } catch (error) {
      if (isEnvironmentChanged(error)) {
        const interrupted = await this.interrupt(session.run);
        if (interrupted) return interrupted;
      }
      const failed = await this.failUnexpected(session, error);
      if (failed) return failed;
      throw error;
    } finally {
      if (!session.suspended) this.active.delete(session.run);
    }
  }

  private async continue(session: Session): Promise<DesktopAgentResult> {
    while (session.iterations < this.maxIterations) {
      if (this.now() - session.startedAt >= this.totalTimeoutMs) {
        return this.finish(session, 'Stopped after reaching the total tool-run time limit.', 'interrupted', 'total_timeout');
      }
      session.iterations += 1;
      let turn: ParsedModelTurn;
      const modelStartedAt = this.now();
      try {
        const timeoutMs = Math.max(1, Math.min(this.requestTimeoutMs, this.totalTimeoutMs - (this.now() - session.startedAt)));
        turn = session.modelTurn
          ? await this.external(session.run, session.modelTurn(session.conversation, timeoutMs, session.run.controller.signal))
          : parseModelTurn(session.conversation.mode, await this.external(session.run, this.options.callModel({
              url: session.url,
              headers: session.headers,
              body: modelTurnRequest(session.conversation),
              timeoutMs,
            })));
        this.assertCurrent(session.run);
      } catch (error) {
        if (isEnvironmentChanged(error)) throw error;
        const rawMessage = `Model request failed: ${error instanceof Error ? error.message : String(error)}`;
        const persistedMessage = sanitizeJournalText(rawMessage, secretHeaderValues(session.headers));
        await this.append(session, [{
          ...this.eventBase(session, 'run-error'),
          type: 'run_error',
          stage: 'model_request',
          message: persistedMessage.slice(0, 32_768),
          retryable: true,
        }]);
        return this.finish(session, rawMessage, 'failed', 'model_error');
      }
      const modelDurationMs = Math.max(0, this.now() - modelStartedAt);
      session.modelMs += modelDurationMs;
      const secretValues = secretHeaderValues(session.headers);
      addUsage(session, turn.usage);
      const modelTurnId = this.nextEventId(session, 'model-turn');
      const events: CommandJournalEvent[] = [{
        id: modelTurnId,
        sequence: session.journal.events.length + 1,
        timestamp: this.now(),
        type: 'model_turn',
        role: 'assistant',
        iteration: session.iterations,
        assistantText: sanitizeJournalText(turn.text, secretValues).slice(0, 32_768),
        ...(turn.contentParts?.length ? { contentParts: turn.contentParts.map((part) => ({ ...part, text: sanitizeJournalText(part.text, secretValues) })) } : {}),
        ...(turn.id ? { providerResponseId: turn.id.slice(0, 256) } : {}),
        ...(turn.finishReason ? { finishReason: turn.finishReason.slice(0, 256) } : {}),
        ...(turn.usage ? { usage: turn.usage } : {}),
        durationMs: modelDurationMs,
      }];
      for (const call of turn.calls) {
        const callId = this.journalCallId(session, call);
        const key = executionKey(call);
        const previousExecution = session.executed.get(key);
        const duplicate = previousExecution?.status === 'success' && !session.nonDeduplicatedTools.has(call.name) ? previousExecution : undefined;
        const previous = session.lastExecutionByTool.get(call.name);
        events.push({
          id: `${session.journal.id}:event:${session.journal.events.length + events.length + 1}`,
          sequence: session.journal.events.length + events.length + 1,
          timestamp: this.now(),
          type: 'tool_call',
          modelTurnId,
          callId,
          toolName: call.name.slice(0, 256),
          ...(call.argumentError
            ? { argumentParseError: call.argumentError.slice(0, 32_768) }
            : { arguments: sanitizeForJournal(cleanArguments(call.arguments), secretValues) }),
          ...(duplicate ? { dedupedOfCallId: duplicate.callId } : {}),
          ...(!duplicate && previous?.status === 'failure'
            ? { retryOfCallId: previous.callId }
            : {}),
        });
      }
      await this.append(session, events, sanitizeEntityRefs(entityRefsForCalls(turn.calls, 'referenced'), secretValues));
      this.assertCurrent(session.run);
      if (turn.calls.length === 0) {
        return this.finish(
          session,
          turn.text || 'The model returned an empty response.',
          session.cancelled ? 'cancelled' : 'succeeded',
          turn.finishReason ?? (session.cancelled ? 'user_rejected' : 'completed'),
        );
      }
      const results: Array<{ call: ModelToolCall; output: unknown }> = [];
      const paused = await this.executeCalls(session, turn, turn.calls, results, 0);
      if (paused) return paused;
      appendToolResults(session.conversation, turn, results);
    }
    return this.finish(session, `Stopped after ${this.maxIterations} model turns without a final response.`, 'interrupted', 'iteration_limit');
  }

  private async executeCalls(
    session: Session,
    turn: ParsedModelTurn,
    calls: ModelToolCall[],
    results: Array<{ call: ModelToolCall; output: unknown }>,
    startIndex: number,
  ): Promise<DesktopAgentResult | undefined> {
    for (let index = startIndex; index < calls.length; index += 1) {
      this.assertCurrent(session.run);
      const call = calls[index];
      const requiresConfirmation = callRequiresConfirmation(call, session.appToolsRequiringConfirmation);
      if (requiresConfirmation && !session.approvedCalls.delete(call)) {
        const batch = confirmationBatch(calls, index, session.appToolsRequiringConfirmation, session.separateConfirmations);
        const batchActions = summarizeBatchActions(batch);
        const id = this.createId();
        session.suspended = { turn, calls, results, index };
        await this.append(session, [{
          ...this.eventBase(session, 'confirmation-request'),
          type: 'confirmation_requested',
          confirmationId: id,
          callId: this.journalCallId(session, call),
          prompt: batch.length > 1
            ? `Confirm ${batch.length} mutating actions`
            : `Confirm ${call.name}`,
          payload: sanitizeForJournal(
            batch.length > 1
              ? { count: batch.length, actions: batchActions }
              : call.arguments,
            secretHeaderValues(session.headers),
          ),
        }]);
        this.pending.set(id, session);
        return {
          journalId: session.journal.id,
          resourceVersion: session.journal.resourceVersion,
          message: batch.length > 1
            ? `Confirmation required before running ${batch.length} mutating actions.`
            : `Confirmation required before running ${call.name}.`,
          status: 'awaiting_confirmation',
          progress: session.progress,
          mutated: session.mutated,
          navigation: session.navigation,
          pendingConfirmation: {
            id,
            tool: call.name,
            arguments: batch.length > 1
              ? {}
              : sanitizeArguments(call.arguments),
            ...(batch.length > 1
              ? {
                  batchCount: batch.length,
                  batchActions: batchActions.map((action) => ({
                    ...action,
                    arguments: sanitizeArguments(action.arguments),
                  })),
                }
              : {}),
          },
        };
      }
      results.push({ call, output: await this.execute(session, call) });
    }
    return undefined;
  }

  private async execute(session: Session, call: ModelToolCall): Promise<unknown> {
    this.assertCurrent(session.run);
    const key = executionKey(call);
    const previous = session.executed.get(key);
    if (previous?.status === 'success' && !session.nonDeduplicatedTools.has(call.name)) {
      session.progress.push({ name: call.name, status: 'completed', summary: 'Skipped duplicate call' });
      const output = { ok: true, deduped: true, result: previous.output };
      await this.persistToolResult(session, call, output, 'success', 0);
      return output;
    }
    const toolStartedAt = this.now();
    let outcome: ToolCallOutcome;
    if (call.argumentError) {
      outcome = { ok: false, error: call.argumentError };
    } else if (!session.conversation.tools.some((tool) => tool.name === call.name)) {
      outcome = { ok: false, error: `Unknown or unavailable desktop tool "${call.name}".` };
    } else {
      try {
        this.assertCurrent(session.run);
        outcome = await this.external(
          session.run,
          session.run.dependencies.callTool(call.name, cleanArguments(call.arguments)),
        );
        if (outcome.ok && !session.readOnlyTools.has(call.name)) session.mutated = true;
        this.assertCurrent(session.run);
      } catch (error) {
        if (isEnvironmentChanged(error)) throw error;
        outcome = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
    const durationMs = Math.max(0, this.now() - toolStartedAt);
    session.toolsMs += durationMs;
    if (!outcome.ok) {
      const schema = session.conversation.tools.find((tool) => tool.name === call.name)?.inputSchema;
      const output = {
        ok: false,
        error: outcome.error ?? 'Tool failed.',
        correction: 'Correct the arguments using this schema and retry within the remaining turn limit.',
        schema,
      };
      session.progress.push({ name: call.name, status: 'failed', summary: concise(outcome.error ?? 'Failed') });
      const callId = this.journalCallId(session, call);
      session.executed.set(key, { callId, output, status: 'failure' });
      session.lastExecutionByTool.set(call.name, { callId, key, status: 'failure' });
      await this.persistToolResult(session, call, output, 'failure', durationMs);
      return output;
    }
    const mutating = !session.readOnlyTools.has(call.name);
    if (mutating) {
      for (const cachedKey of session.executed.keys()) {
        if (session.readOnlyTools.has(cachedKey.split(':', 1)[0])) session.executed.delete(cachedKey);
      }
    }
    session.mutated ||= mutating;
    session.navigation = navigationHint(call.name, call.arguments, outcome.result) ?? session.navigation;
    session.progress.push({ name: call.name, status: 'completed', summary: mutating ? 'Updated Working Memory' : 'Read Working Memory' });
    const output = { ok: true, result: trimResult(outcome.result) };
    const callId = this.journalCallId(session, call);
    session.executed.set(key, { callId, output, status: 'success' });
    session.lastExecutionByTool.set(call.name, { callId, key, status: 'success' });
    await this.persistToolResult(session, call, output, 'success', durationMs, entityRefsForTool(call, outcome.result, mutating ? 'mutated' : 'referenced'));
    return output;
  }

  private async persistToolResult(
    session: Session,
    call: ModelToolCall,
    output: unknown,
    status: 'success' | 'failure',
    durationMs: number,
    entityRefs?: CommandJournalEntityRef[],
  ): Promise<void> {
    const secretValues = secretHeaderValues(session.headers);
    await this.append(session, [{
      ...this.eventBase(session, 'tool-result'),
      type: 'tool_result',
      callId: this.journalCallId(session, call),
      status,
      ...(status === 'success'
        ? { result: sanitizeForJournal(output, secretValues) }
        : { error: sanitizeForJournal(output, secretValues) }),
      durationMs,
    }], entityRefs ? sanitizeEntityRefs(entityRefs, secretValues) : undefined);
  }

  private journalCallId(session: Session, call: ModelToolCall): string {
    const existing = session.journalCallIds.get(call);
    if (existing) return existing;
    const base = call.id.slice(0, 220) || `call-${session.usedCallIds.size + 1}`;
    let candidate = base;
    let suffix = 2;
    while (session.usedCallIds.has(candidate)) candidate = `${base}:${suffix++}`;
    session.usedCallIds.add(candidate);
    session.journalCallIds.set(call, candidate);
    return candidate;
  }

  private eventBase(session: Session, label: string): Pick<CommandJournalEvent, 'id' | 'sequence' | 'timestamp'> {
    return {
      id: this.nextEventId(session, label),
      sequence: session.journal.events.length + 1,
      timestamp: this.now(),
    };
  }

  private nextEventId(session: Session, _label: string): string {
    return `${session.journal.id}:event:${session.journal.events.length + 1}`;
  }

  private async append(
    session: Session,
    events: CommandJournalEvent[],
    entityRefs?: CommandJournalEntityRef[],
    allowCancelled = false,
  ): Promise<void> {
    await this.withJournal(session, allowCancelled, async () => {
      session.journal = await session.run.dependencies.journal.append({
        id: session.journal.id,
        expectedResourceVersion: session.journal.resourceVersion,
        events,
        ...(entityRefs?.length ? { entityRefs } : {}),
      });
    }, 'append');
  }

  private async finish(
    session: Session,
    message: string,
    status: CommandJournalFinalizeInput['status'],
    stopReason: string,
    allowCancelled = false,
  ): Promise<DesktopAgentResult> {
    if (session.finalization) return session.finalization;
    session.finalization = (async () => {
      let result: DesktopAgentResult | undefined;
      await this.withJournal(session, allowCancelled, async () => {
        const input: CommandJournalFinalizeInput = {
        id: session.journal.id,
        expectedResourceVersion: session.journal.resourceVersion,
        status,
        completedAt: this.now(),
        completion: {
          finalAssistantText: sanitizeJournalText(message, secretHeaderValues(session.headers)).slice(0, 32_768),
          stopReason: stopReason.slice(0, 256),
          ...(session.usage ? { usage: session.usage } : {}),
          timing: {
            totalMs: Math.max(0, this.now() - session.startedAt),
            modelMs: session.modelMs,
            toolsMs: session.toolsMs,
          },
          mutated: session.mutated,
          ...(session.navigation ? { navigationTarget: navigationScopeRef(session.navigation) } : {}),
        },
        };
        result = await this.saveTerminal({
          journal: session.run.dependencies.journal,
          input,
          generation: session.run.generation,
          result: {
            journalId: session.journal.id, resourceVersion: session.journal.resourceVersion,
            message, status, progress: session.progress,
            mutated: session.mutated, navigation: session.navigation,
          },
        });
      }, 'finalize');
      if (!result) throw new Error('Terminal journal save did not return a result.');
      return result;
    })();
    return session.finalization;
  }

  private async failUnexpected(session: Session, error: unknown): Promise<DesktopAgentResult | undefined> {
    const detail = error instanceof Error ? error.message : String(error);
    const message = `Unable to complete that request: ${detail}`;
    for (const [id, pending] of this.pending) {
      if (pending === session) this.pending.delete(id);
    }
    session.suspended = undefined;
    try {
      const pending = session.journal.events.at(-1);
      if (pending?.type === 'confirmation_requested') {
        await this.append(session, [{
          ...this.eventBase(session, 'confirmation-resolution'),
          type: 'confirmation_resolved', confirmationId: pending.confirmationId,
          ...(pending.callId ? { callId: pending.callId } : {}), resolution: 'cancelled',
        }]);
      }
      await this.append(session, [{
        ...this.eventBase(session, 'run-error'),
        type: 'run_error',
        stage: 'agent_run',
        message: sanitizeJournalText(detail, secretHeaderValues(session.headers)).slice(0, 32_768),
        code: 'unexpected_error',
        retryable: true,
      }]);
    } catch (appendError) {
      console.error('[chat] Unable to append run failure:', sanitizeJournalText(
        appendError instanceof Error ? appendError.message : String(appendError), secretHeaderValues(session.headers),
      ));
    }
    session.finalization = undefined;
    return this.finish(session, message, 'failed', 'unexpected_error');
  }

  private async interrupt(run: ActiveRun, confirmationId?: string): Promise<DesktopAgentResult | undefined> {
    if (run.interruption) return run.interruption;
    run.cancelled = true;
    run.controller.abort();
    run.interruption = (async () => {
      await Promise.allSettled([...run.external]);
      await run.journalTail.catch(() => {});
      const session = run.session;
      if (!session) return undefined;
      if (session.finalization) {
        const finalized = await session.finalization.catch(() => undefined);
        if (finalized) return finalized;
        if (isTerminalJournal(session.journal)) {
          return {
            journalId: session.journal.id,
            message: 'Cancelled because the Working Memory environment changed.',
            status: session.journal.status,
            progress: session.progress,
            mutated: session.mutated,
            navigation: session.navigation,
          };
        }
        session.finalization = undefined;
      }
      const call = confirmationId
        ? session.suspended?.calls[session.suspended.index]
        : undefined;
      session.suspended = undefined;
      session.cancelled = true;
      try {
        if (confirmationId && call) {
          await this.append(session, [{
            ...this.eventBase(session, 'confirmation-resolution'),
            type: 'confirmation_resolved',
            confirmationId,
            callId: this.journalCallId(session, call),
            resolution: 'rejected',
          }], undefined, true);
        } else {
          await this.append(session, [{
            ...this.eventBase(session, 'run-error'),
            type: 'run_error',
            stage: 'environment_switch',
            message: 'Run interrupted because the Working Memory environment changed.',
            code: 'environment_changed',
            retryable: true,
          }], undefined, true);
        }
      } catch (error) {
        console.error('[chat] Unable to record interruption:', sanitizeJournalText(
          error instanceof Error ? error.message : String(error), secretHeaderValues(session.headers),
        ));
      }
      try {
        return await this.finish(
          session,
          'Cancelled because the Working Memory environment changed.',
          confirmationId ? 'cancelled' : 'interrupted',
          'environment_changed',
          true,
        );
      } catch (error) {
        const persistenceError = `Unable to save the interrupted run: ${sanitizeJournalText(
          error instanceof Error ? error.message : String(error), secretHeaderValues(session.headers),
        )}`;
        console.error('[chat]', persistenceError);
        return {
          journalId: session.journal.id,
          persistenceError,
          message: 'Cancelled because the Working Memory environment changed.',
          status: confirmationId ? 'cancelled' : 'interrupted',
          progress: session.progress,
          mutated: session.mutated,
          navigation: session.navigation,
        };
      }
    })();
    return run.interruption;
  }

  private async external<T>(run: ActiveRun, operation: Promise<T>): Promise<T> {
    run.external.add(operation);
    try {
      return await operation;
    } finally {
      run.external.delete(operation);
    }
  }

  private assertCurrent(run: ActiveRun): void {
    if (run.cancelled || run.generation !== this.generation) throw new EnvironmentChangedError();
  }

  private async withJournal(
    session: Session,
    allowCancelled: boolean,
    operation: () => Promise<void>,
    stage: 'append' | 'finalize',
  ): Promise<void> {
    const previous = session.run.journalTail;
    let release = () => {};
    session.run.journalTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      if (!allowCancelled) this.assertCurrent(session.run);
      await this.external(session.run, operation());
      if (!allowCancelled) this.assertCurrent(session.run);
    } catch (error) {
      if (isEnvironmentChanged(error)) throw error;
      throw journalFailure(stage, error);
    } finally {
      release();
    }
  }
}

class EnvironmentChangedError extends Error {
  constructor() {
    super('Working Memory environment changed.');
    this.name = 'EnvironmentChangedError';
  }
}

function isEnvironmentChanged(error: unknown): error is EnvironmentChangedError {
  return error instanceof EnvironmentChangedError;
}

function isTerminalJournal(journal: CommandJournal): boolean {
  return journal.status === 'succeeded'
    || journal.status === 'failed'
    || journal.status === 'cancelled'
    || journal.status === 'interrupted';
}

function executionKey(call: ModelToolCall): string {
  return `${call.name}:${stableStringify(cleanArguments(call.arguments))}`;
}

function confirmationBatch(
  calls: ModelToolCall[],
  startIndex: number,
  appToolsRequiringConfirmation: Set<string>,
  separateConfirmations: Set<string>,
): ModelToolCall[] {
  const first = calls[startIndex];
  if (!first || !callRequiresConfirmation(first, appToolsRequiringConfirmation)) {
    return first ? [first] : [];
  }
  if (separateConfirmations.has(first.name)) return [first];
  return calls.slice(startIndex).filter((call) =>
    callRequiresConfirmation(call, appToolsRequiringConfirmation) && !separateConfirmations.has(call.name));
}

function callRequiresConfirmation(
  call: ModelToolCall,
  appToolsRequiringConfirmation: Set<string>,
): boolean {
  return !call.argumentError && (
    isDestructiveTool(call.name, call.arguments)
    || appToolsRequiringConfirmation.has(call.name)
  );
}

function summarizeBatchActions(calls: ModelToolCall[]): ConfirmationBatchAction[] {
  const grouped = new Map<string, ModelToolCall[]>();
  for (const call of calls) {
    const group = grouped.get(call.name) ?? [];
    group.push(call);
    grouped.set(call.name, group);
  }
  return [...grouped.entries()].map(([tool, groupedCalls]) => ({
    tool,
    count: groupedCalls.length,
    summary: actionSummary(tool, groupedCalls.length),
    arguments: argumentPattern(groupedCalls),
  }));
}

function actionSummary(tool: string, count: number): string {
  const originalName = tool.split('__').at(-1) ?? tool;
  const parts = originalName.split('-').filter(Boolean);
  const action = parts.pop() ?? 'run';
  const entity = parts.pop() ?? 'item';
  const pluralEntity = count === 1
    ? entity
    : entity.endsWith('s') ? entity : `${entity}s`;
  return `${action[0]?.toUpperCase() ?? ''}${action.slice(1)} ${count} ${pluralEntity}`;
}

function argumentPattern(calls: ModelToolCall[]): Record<string, unknown> {
  const args = calls.map((call) => cleanArguments(call.arguments));
  const keys = [...new Set(args.flatMap((value) => Object.keys(value)))].sort();
  return Object.fromEntries(keys.map((key) => {
    const values = args.map((value) => value[key]);
    const first = stableStringify(values[0]);
    return [
      key,
      values.every((value) => stableStringify(value) === first)
        ? values[0]
        : `<varies across ${calls.length} calls>`,
    ];
  }));
}

function journalFailure(stage: string, error: unknown): Error {
  return new Error(`Command journal ${stage} failed: ${error instanceof Error ? error.message : String(error)}`);
}

function sanitizedEndpoint(raw: string): string {
  const endpoint = new URL(raw);
  endpoint.username = '';
  endpoint.password = '';
  endpoint.search = '';
  endpoint.hash = '';
  return endpoint.toString();
}

function scopeForContext(context?: ChatContext, secrets: string[] = []): CommandJournalScopeRef {
  return context
    ? { kind: context.kind.slice(0, 256), id: context.identifier.slice(0, 256), title: sanitizeJournalText(context.title, secrets).slice(0, 32_768) }
    : { kind: 'DesktopChat', id: 'desktop-chat' };
}

function navigationScopeRef(navigation: NavigationHint): CommandJournalScopeRef {
  const identifier = navigation.identifier.slice(0, 256);
  return {
    kind: navigation.kind === 'workstream' ? 'Workstream' : 'Topic',
    id: identifier,

  };
}

function secretHeaderValues(headers: Record<string, string>): string[] {
  const sensitive = /api[-_]?key|authorization|cookie|credential|password|secret|token/i;
  return Object.entries(headers).flatMap(([key, value]) => sensitive.test(key) && value ? [value] : []);
}

function sanitizeJournalText(value: string, secrets: string[]): string {
  let sanitized = value;
  for (const secret of secrets.filter((candidate) => candidate.length >= 4)) {
    sanitized = sanitized.split(secret).join('[redacted]');
  }
  return sanitized
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|gh[pousr])_[A-Za-z0-9_-]{8,}/gi, '[redacted]')
    .replace(/([?&](?:api[-_]?key|authorization|credential|password|secret|token)=)[^&#\s]+/gi, '$1[redacted]');
}

export function sanitizeForJournal(value: unknown, secrets: string[] = []): unknown {
  return sanitizeForJournalWithMetadata(value, secrets).value;
}

export function sanitizeForJournalWithMetadata(value: unknown, secrets: string[] = []): { value: unknown; truncated: boolean } {
  const sensitive = /api[-_]?key|authorization|cookie|credential|password|secret|token/i;
  const sensitiveAssignment = /["']?(?:api[-_]?key|authorization|cookie|credential|password|secret|(?:access[-_]?)?token)["']?\s*[:=]/i;
  const seen = new WeakSet<object>();
  let truncated = false;
  const visit = (candidate: unknown, depth = 0): unknown => {
    if (depth > 32) { truncated = true; return '[depth limit]'; }
    if (candidate === null || typeof candidate === 'boolean') return candidate;
    if (typeof candidate === 'number') return Number.isFinite(candidate) ? candidate : String(candidate);
    if (typeof candidate === 'string') {
      let sanitized: string;
      if (/^\s*[{[]/.test(candidate)) {
        if (candidate.length > 60_000) {
          truncated = true;
          return '[oversized structured text omitted]';
        }
        let parsed: unknown;
        try { parsed = JSON.parse(candidate); } catch { /* Treat malformed structured text as untrusted prose. */ }
        sanitized = parsed !== undefined
          ? JSON.stringify(visit(parsed, depth + 1))
          : candidate.split('\n').map(line => sensitiveAssignment.test(line) ? '[redacted sensitive text]' : sanitizeJournalText(line, secrets)).join('\n');
      } else {
        sanitized = candidate.split('\n').map(line => sensitiveAssignment.test(line) ? '[redacted sensitive text]' : sanitizeJournalText(line, secrets)).join('\n');
      }
      if (sanitized.length > 32_768) truncated = true;
      return sanitized.slice(0, 32_768);
    }
    if (typeof candidate !== 'object') return String(candidate);
    if (seen.has(candidate)) { truncated = true; return '[circular]'; }
    seen.add(candidate);
    if (Array.isArray(candidate)) {
      if (candidate.length > 1_000) truncated = true;
      return candidate.slice(0, 1_000).map(child => visit(child, depth + 1));
    }
    let sensitiveIndex = 0;
    const entries = Object.entries(candidate as Record<string, unknown>);
    if (entries.length > 1_000 || entries.some(([key]) => key.length > 256)) truncated = true;
    return Object.fromEntries(entries.slice(0, 1_000).map(([key, child]) => [
      sensitive.test(key) ? `sensitiveField${++sensitiveIndex}` : key.slice(0, 256),
      sensitive.test(key) ? '[redacted]' : visit(child, depth + 1),
    ]));
  };
  const sanitized = visit(value);
  const serialized = JSON.stringify(sanitized);
  if (serialized.length > 60_000) return { value: { truncated: true, preview: serialized.slice(0, 50_000) }, truncated: true };
  return { value: sanitized, truncated };
}

function sanitizeEntityRefs(refs: CommandJournalEntityRef[], secrets: string[]): CommandJournalEntityRef[] {
  return refs.map((ref) => ({
    ...ref,
    ...(ref.title ? { title: sanitizeJournalText(ref.title, secrets).slice(0, 32_768) } : {}),
  }));
}

function addUsage(session: Session, usage: ParsedModelTurn['usage']): void {
  if (!usage) return;
  session.usage = {
    inputTokens: (session.usage?.inputTokens ?? 0) + (usage.inputTokens ?? 0),
    outputTokens: (session.usage?.outputTokens ?? 0) + (usage.outputTokens ?? 0),
    totalTokens: (session.usage?.totalTokens ?? 0) + (usage.totalTokens ?? 0),
  };
}

const ENTITY_KINDS: Record<string, string> = {
  workstream: 'Workstream', topic: 'Topic', topictype: 'TopicType', 'agent-message': 'AgentMessage', alert: 'AgentMessage',
  config: 'Config', nanite: 'Nanite', nanitetemplate: 'NaniteTemplate', nanitejournal: 'NaniteJournal',
};

function entityRefsForCalls(calls: ModelToolCall[], relation: CommandJournalEntityRef['relation']): CommandJournalEntityRef[] {
  return calls.flatMap((call) => entityRefsForTool(call, call.arguments, relation));
}

function entityRefsForTool(call: ModelToolCall, value: unknown, relation: CommandJournalEntityRef['relation']): CommandJournalEntityRef[] {
  if (call.name.startsWith('desktop-host-task-') || call.name.startsWith('desktop-runner-')) {
    if (!value || typeof value !== 'object' || !('taskId' in value) || typeof value.taskId !== 'string') return [];
    return [{ kind: 'HostTask', id: value.taskId, relation,
      ...('title' in value && typeof value.title === 'string' ? { title: value.title } : {}) }];
  }
  const family = call.name.match(/^ws-(agent-message|[a-z]+)-/)?.[1];
  const kind = family ? ENTITY_KINDS[family] : undefined;
  if (!kind) return [];
  const refs = new Map<string, CommandJournalEntityRef>();
  const visit = (candidate: unknown): void => {
    if (Array.isArray(candidate)) return candidate.forEach(visit);
    if (!candidate || typeof candidate !== 'object') return;
    const record = candidate as Record<string, unknown>;
    const id = typeof record.id === 'string' && record.id ? record.id : typeof record.id === 'string' ? record.id : undefined;
    if (id) {
      const ref: CommandJournalEntityRef = {
        kind,
        id: id.slice(0, 256),
        relation,
        ...(typeof record.id === 'string' && record.id ? { id: record.id.slice(0, 256) } : {}),
        ...(typeof record.title === 'string' && record.title ? { title: record.title.slice(0, 32_768) } : {}),
      };
      refs.set(`${ref.kind}:${ref.id}:${ref.relation}`, ref);
    }
    Object.values(record).forEach(visit);
  };
  visit(value);
  return [...refs.values()];
}

function cleanArguments(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined && value !== null && value !== ''));
}

export function sanitizeArguments(args: Record<string, unknown>): Record<string, unknown> {
  const sensitive = /api[-_]?key|authorization|password|secret|token/i;
  return Object.fromEntries(Object.entries(args).map(([key, value]) => {
    if (sensitive.test(key)) return [key, '[redacted]'];
    if (Array.isArray(value)) return [key, value.map((item) => item && typeof item === 'object' ? sanitizeArguments(item as Record<string, unknown>) : item)];
    if (value && typeof value === 'object') return [key, sanitizeArguments(value as Record<string, unknown>)];
    return [key, typeof value === 'string' && value.length > 300 ? `${value.slice(0, 300)}...` : value];
  }));
}

function concise(message: string): string {
  return message.replace(/\s+/g, ' ').slice(0, 160);
}

function trimResult(result: unknown): unknown {
  const serialized = JSON.stringify(result);
  return serialized && serialized.length > 8_000
    ? { truncated: true, preview: serialized.slice(0, 8_000) }
    : result;
}

function navigationHint(name: string, args: Record<string, unknown>, result: unknown): NavigationHint | undefined {
  const match = name.match(/^ws-(workstream|topic)-(create|read)$/);
  if (!match) return undefined;
  const kind = match[1] as NavigationHint['kind'];
  const resultRecord = result && typeof result === 'object' ? result as Record<string, unknown> : undefined;
  const collection = resultRecord?.[kind === 'workstream' ? 'workstreams' : 'topics'];
  const candidates = [result, ...(Array.isArray(result) ? result : []), ...(Array.isArray(collection) ? collection : [])];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const record = candidate as Record<string, unknown>;
    const identifier = record.id;
    if (typeof identifier === 'string' && identifier) return { kind, identifier };
  }
  const identifier = args.id;
  return typeof identifier === 'string' && identifier ? { kind, identifier } : undefined;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableStringify(child)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}