import type { Store, DocumentEnvelope } from './store.js';
import { EMBEDDING_MODEL, EMBEDDING_TEXT_LIMIT, matchConfidence, type MatchConfidence } from './embeddingContract.js';
import { HYBRID_CANDIDATE_LIMIT, hybridRanks, lexicalCandidates, lexicalConfidence, refreshDocumentSearch, type LexicalEvidence } from './documentSearch.js';
import { similarity, vector } from './topicEmbeddings.js';
import { validateSpec } from './kinds/registry.js';
import { stringArray } from './kinds/topic/topic.js';
import { topicPlacementInputSchema, topicPlacementApplySchema, type TopicPlacement, type TopicPlacementSuggestion } from './topicPlacementContract.js';

function forbiddenParents(store: Store, id: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const row of store.db.prepare(`SELECT r.id, p.value AS parent FROM resources r,
    json_each(r.spec, '$.parents') p WHERE r.kind = 'Topic' AND r.deleted_at IS NULL`).iterate()) {
    const parent = String(row.parent);
    const siblings = children.get(parent);
    if (siblings) siblings.push(String(row.id));
    else children.set(parent, [String(row.id)]);
  }
  const forbidden = new Set<string>();
  const pending = [id];
  while (pending.length) {
    const current = pending.pop()!;
    if (forbidden.has(current)) continue;
    forbidden.add(current);
    pending.push(...children.get(current) ?? []);
  }
  return forbidden;
}

const reference = (document: DocumentEnvelope) => ({
  id: document.metadata.id, title: String(document.spec.title ?? ''),
  resourceVersion: document.metadata.resourceVersion,
});

function hasBacklogMembership(store: Store, topic: DocumentEnvelope): boolean {
  return stringArray(topic.spec.workstreams).some(id =>
    store.getDocument({ id, kind: 'Workstream' })?.spec.status === 'backlog');
}

// Template vocabulary can verify an occurrence without establishing placement relevance.
const placementBoilerplate = new Set(('a an and are as at be been being bug bugs by can criteria description do does '
  + 'expected actual behavior behaviour for from in is it its issue issues new not of on or report reports reproduce '
  + 'reproduction result results search should steps summary task that the this title to topic using was were with acceptance').split(' '));
function placementContentWords(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(term => /\p{L}/u.test(term) ? !placementBoilerplate.has(term) : term.length >= 3);
}
const hasPlacementContent = (text: string) => placementContentWords(text).length > 0;

function authoredPlacementText(title: string, body: string): { text: string; captured: boolean } {
  // Report builders indent every section. Only the user's complaint is authored evidence;
  // suggestions, tool output and nested reports in the remaining sections are not.
  const report = /^# (?:Search|Chat message|Desktop session|Feature settings|Backend settings) bug report\r?$/m.exec(body);
  let captured = false;
  if (report) {
    title = title.replace(/^(?:Search|Chat|Session|Feature settings|Backend settings) bug:\s*/, '');
    body = /^\s*## What was the bug\?\r?\n([\s\S]*?)(?=\r?\n#{1,2} |(?![\s\S]))/
      .exec(body.slice(report.index + report[0].length))?.[1] ?? '';
    body = body.replace(/^ {4}/gm, '');
    captured = true;
  }
  let fence = '';
  const prose = body.split('\n').filter(line => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && (!fence || marker[0] === fence[0] && marker.length >= fence.length)) {
      fence = fence ? '' : marker;
      captured = true;
      return false;
    }
    if (fence || /^(?: {4}|\t|\s*>)/.test(line)) { captured = true; return false; }
    return true;
  }).join('\n');
  return { text: `${title}\n${prose}`, captured };
}

export function suggestTopicPlacement(store: Store, raw: unknown, enabled: boolean): TopicPlacement {
  const input = topicPlacementInputSchema.parse(raw);
  const topic = store.getDocument({ id: input.id, kind: 'Topic' });
  if (!topic) throw new Error('That topic is no longer available.');
  const result: TopicPlacement = {
    state: enabled ? 'pending' : 'disabled', sourceVersion: topic.metadata.resourceVersion,
    limited: String(topic.spec.body ?? '').length > EMBEDDING_TEXT_LIMIT, suggestions: [],
  };
  if (!enabled) return result;
  const indexed = store.db.prepare(`SELECT centroid, limited FROM topic_embedding_index
    WHERE topic_id = ? AND model_id = ? AND source_version = ?`)
    .get(input.id, EMBEDDING_MODEL, topic.metadata.resourceVersion);
  if (!indexed) return result;
  // Do not present an incomplete index as an authoritative empty placement result.
  if (store.db.prepare(`SELECT 1 FROM resources r LEFT JOIN topic_embedding_index i ON i.topic_id = r.id
    WHERE r.kind IN ('Topic', 'Workstream') AND r.deleted_at IS NULL
    AND (i.topic_id IS NULL OR i.model_id != ? OR i.source_version != r.resource_version) LIMIT 1`).get(EMBEDDING_MODEL)) return result;
  refreshDocumentSearch(store.db);
  const source = vector(indexed.centroid);
  const forbidden = forbiddenParents(store, input.id);
  const currentParents = new Set(stringArray(topic.spec.parents));
  const currentWorkstreams = new Set(stringArray(topic.spec.workstreams));
  const authored = new Map<string, ReturnType<typeof authoredPlacementText>>();
  const authoredContent = (id: string) => {
    let content = authored.get(id);
    if (!content) {
      const row = store.db.prepare(`SELECT s.title,
        CASE WHEN r.kind = 'Topic' AND json_type(r.spec, '$.body') IS NOT 'text'
          THEN '' ELSE substr(s.body, 1, ?) END AS body
        FROM resources r JOIN document_search s ON s.rowid = r.rowid WHERE r.id = ?`).get(EMBEDDING_TEXT_LIMIT, id);
      if (!row) throw new Error('Authored placement evidence is unavailable. Suggest placement again after indexing.');
      content = authoredPlacementText(String(row.title), String(row.body));
      authored.set(id, content);
    }
    return content;
  };
  const sourceContent = authoredContent(input.id);
  const sourceHasContent = hasPlacementContent(sourceContent.text);
  type Candidate = Omit<TopicPlacementSuggestion, 'confidence' | 'parentConfidence' | 'workstreamConfidence'
    | 'parentRelationship' | 'workstreamRelationship'> & { limited: boolean };
  const suggestions: Candidate[] = [];
  const neighbors = new Map<string, { title: string; similarity: number; parents: string[]; workstreams: string[]; limited: boolean; excerpt: string }>();
  const workstreamEvidence = new Map<string, { title: string; similarity: number; limited: boolean; excerpt: string }>();
  const allowBacklog = hasBacklogMembership(store, topic);
  const liveWorkstreams = new Map(store.listDocuments({ kind: 'Workstream' })
    .filter(document => document.spec.status !== 'closed' && (allowBacklog || document.spec.status !== 'backlog'))
    .map(document => [document.metadata.id, document]));
  for (const row of store.db.prepare(`SELECT r.id, r.kind, r.resource_version, i.centroid, i.limited,
    s.title, substr(s.body, 1, 600) AS excerpt,
    json_extract(r.spec, '$.status') AS status,
    COALESCE(json_extract(r.spec, '$.workstreams'), '[]') AS workstreams,
    COALESCE(json_extract(r.spec, '$.parents'), '[]') AS parents
    FROM topic_embedding_index i JOIN resources r ON r.id = i.topic_id
    JOIN document_search s ON s.rowid = r.rowid
    WHERE r.kind IN ('Topic', 'Workstream') AND r.deleted_at IS NULL
    AND i.model_id = ? AND i.source_version = r.resource_version`).iterate(EMBEDDING_MODEL)) {
    const id = String(row.id);
    if (row.kind === 'Topic' && forbidden.has(id)) continue;
    const score = similarity(source, vector(row.centroid));
    const excerpt = String(row.excerpt);
    const limited = !!indexed.limited || !!row.limited;
    if (row.kind === 'Workstream') workstreamEvidence.set(id, { title: String(row.title), similarity: score, limited, excerpt });
    if (row.kind === 'Topic') {
      const workstreams = stringArray(JSON.parse(String(row.workstreams)));
      neighbors.set(id, { title: String(row.title), similarity: score,
        parents: stringArray(JSON.parse(String(row.parents))), workstreams, limited, excerpt });
      if (row.status === 'closed') continue;
      for (const workstreamId of workstreams) {
        const workstream = liveWorkstreams.get(workstreamId);
        if (!workstream) continue;
        if (currentParents.has(id) && currentWorkstreams.has(workstreamId)) continue;
        suggestions.push({ parent: { id, title: String(row.title), resourceVersion: Number(row.resource_version) },
          workstream: reference(workstream), similarity: score, limited, excerpt, evidence: 'parent-membership' });
      }
    } else if (liveWorkstreams.has(id) && !currentWorkstreams.has(id)) {
      suggestions.push({ parent: null, workstream: reference(liveWorkstreams.get(id)!),
        similarity: score, limited, excerpt, evidence: 'workstream-semantic' });
    }
  }
  const evidenceId = (suggestion: Pick<Candidate, 'parent' | 'workstream'>) =>
    suggestion.parent?.id ?? suggestion.workstream.id;
  const workstreamLexical = lexicalCandidates(store.db, new Set(suggestions
    .filter(suggestion => !currentWorkstreams.has(suggestion.workstream.id))
    .map(suggestion => suggestion.workstream.id)), { sourceId: input.id });
  const workstreamRanks = hybridRanks(new Map([...workstreamEvidence]
    .filter(([id]) => liveWorkstreams.has(id) && !currentWorkstreams.has(id))
    .map(([id, document]) => [id, document.similarity])), workstreamLexical);
  const pairKey = (parent: string, workstream: string) => JSON.stringify([parent, workstream]);
  const pairs = new Set(suggestions.filter(s => s.parent).map(s => pairKey(s.parent!.id, s.workstream.id)));
  // Only usable authored examples consume structural retrieval slots; closed examples are not destinations.
  const neighborPairs = new Map([...neighbors].map(([id, neighbor]) => [id,
    new Set(neighbor.parents.flatMap(parent => neighbor.workstreams
      .map(workstream => pairKey(parent, workstream)).filter(key => pairs.has(key)))),
  ] as const).filter(([, destinations]) => destinations.size));
  const neighborLexical = lexicalCandidates(store.db, new Set(neighborPairs.keys()), { sourceId: input.id });
  const neighborRanks = hybridRanks(new Map([...neighbors].filter(([id]) => neighborPairs.has(id))
    .map(([id, neighbor]) => [id, neighbor.similarity])), neighborLexical);
  const contentEvidence = (id: string, document: { title: string; similarity: number; limited: boolean; excerpt: string }, literal?: LexicalEvidence) => {
    const content = authoredContent(id);
    const captured = sourceContent.captured || content.captured;
    if (literal) {
      const verify = store.db.prepare('SELECT wm_literal_evidence(?, ?, 1) AS evidence');
      const inSource = JSON.parse(String(verify.get(sourceContent.text, JSON.stringify(literal.terms))?.evidence || 'null')) as LexicalEvidence | null;
      literal = inSource
        ? (JSON.parse(String(verify.get(content.text, JSON.stringify(inSource.terms))?.evidence || 'null')) as LexicalEvidence | null) ?? undefined
        : undefined;
    }
    let excerpt = content.text.slice(0, 600), passageScore = -1;
    if (!captured) {
      for (const passage of store.db.prepare('SELECT excerpt, vector FROM topic_embedding_passages WHERE topic_id = ?').iterate(id)) {
        const score = similarity(source, vector(passage.vector));
        if (score > passageScore) { passageScore = score; excerpt = String(passage.excerpt); }
      }
    }
    const semantic = matchConfidence(passageScore, document.similarity, false, document.limited);
    const meaningfulTerms = literal?.terms.filter(hasPlacementContent);
    const sharedWords = new Set(meaningfulTerms?.flatMap(placementContentWords));
    const exactReference = meaningfulTerms?.some(term => !/\s/u.test(term) && /\p{N}/u.test(term));
    const corroboratedLiteral = exactReference || sharedWords.size >= 2;
    if (literal && corroboratedLiteral) excerpt = literal.excerpt;
    const usable = sourceHasContent && hasPlacementContent(content.text)
      && (corroboratedLiteral || !captured && document.similarity >= 0.35);
    const confidence: MatchConfidence = !sourceHasContent || !hasPlacementContent(content.text)
      ? { level: 'low', reason: 'Only generic placement/template content is available; it does not establish relevant placement evidence.' }
      : meaningfulTerms && corroboratedLiteral ? lexicalConfidence({ terms: meaningfulTerms, excerpt })
      : captured ? { level: 'low', reason: 'Captured diagnostics and quotations are not authored placement evidence. No corroborated authored match is available.' }
      : literal ? { level: semantic.level,
        reason: `${lexicalConfidence(literal).reason} `
          + (meaningfulTerms?.length
            ? 'Lexical placement evidence requires corroboration: one ordinary shared word cannot establish High confidence. '
            : 'Only generic placement/template terms matched; they do not raise confidence. ')
          + semantic.reason }
      : semantic;
    return { excerpt, confidence, usable };
  };
  const support = new Map<string, { weight: number; examples: Array<{ id: string; title: string }>; strong: number; limited: boolean }>();
  let totalWeight = 0, organized = 0;
  for (const [id] of [...neighborRanks].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, HYBRID_CANDIDATE_LIMIT)) {
    const neighbor = neighbors.get(id)!;
    const destinations = neighborPairs.get(id)!;
    const verified = contentEvidence(id, neighbor, neighborLexical.get(id));
    if (!verified.usable || verified.confidence.level !== 'high') continue;
    const strong = neighbor.similarity >= 0.65;
    // Each authored example has one vote budget, divided across its eligible pairs.
    const weight = neighborLexical.has(id) ? 1 : neighbor.similarity;
    totalWeight += weight;
    organized++;
    for (const key of destinations) {
      const evidence = support.get(key) ?? { weight: 0, examples: [], strong: 0, limited: false };
      evidence.weight += weight / destinations.size;
      evidence.examples.push({ id, title: neighbor.title });
      evidence.strong += Number(strong);
      evidence.limited ||= neighbor.limited;
      support.set(key, evidence);
    }
  }
  // Similarity retrieves related topics, not a direction. A NEW parent needs a
  // relevant example with an actual authored child -> parent/workstream edge.
  const admissible = suggestions.filter(suggestion => suggestion.parent
    ? currentParents.has(suggestion.parent.id) || support.has(pairKey(suggestion.parent.id, suggestion.workstream.id))
    : workstreamRanks.has(suggestion.workstream.id)
      && contentEvidence(suggestion.workstream.id, { ...suggestion, title: suggestion.workstream.title },
        workstreamLexical.get(suggestion.workstream.id)).usable);
  const eligible = new Map(admissible.map(suggestion => [evidenceId(suggestion), suggestion.similarity]));
  const lexical = admissible.some(suggestion => suggestion.parent)
    ? lexicalCandidates(store.db, new Set(eligible.keys()), { sourceId: input.id })
    : new Map([...workstreamLexical].filter(([id]) => eligible.has(id)));
  const ranks = hybridRanks(eligible, lexical);
  const maxDirectRank = Math.max(0, ...ranks.values());
  const structural = (suggestion: typeof suggestions[number]) =>
    suggestion.parent ? support.get(pairKey(suggestion.parent.id, suggestion.workstream.id)) : undefined;
  const placementRank = (suggestion: typeof suggestions[number]) => {
    const direct = (ranks.get(evidenceId(suggestion)) ?? 0) / (maxDirectRank || 1);
    const weight = structural(suggestion)?.weight ?? 0;
    // Agreement discounts conflicting or ambiguous votes; these are ranking units, not probabilities.
    return direct + (totalWeight ? weight * weight / totalWeight : 0);
  };
  const ranked = admissible.filter(suggestion => ranks.has(evidenceId(suggestion)) || structural(suggestion)
    || suggestion.parent && currentParents.has(suggestion.parent.id));
  ranked.sort((a, b) => placementRank(b) - placementRank(a)
    || Number(b.parent !== null) - Number(a.parent !== null)
    || (a.parent?.id ?? '').localeCompare(b.parent?.id ?? '') || a.workstream.id.localeCompare(b.workstream.id));
  const workstreamConfidences = new Map<string, MatchConfidence>();
  const confidenceOrder = { low: 0, medium: 1, high: 2 };
  const lowerLevel = (a: MatchConfidence['level'], b: MatchConfidence['level']) => confidenceOrder[a] < confidenceOrder[b] ? a : b;
  const selected = ranked.slice(0, input.limit).map(candidate => {
    const { limited, ...suggestion } = candidate;
    const literal = lexical.get(evidenceId(suggestion));
    const { excerpt, confidence: directConfidence } = contentEvidence(evidenceId(suggestion),
      { ...candidate, title: suggestion.parent?.title ?? suggestion.workstream.title }, literal);
    const evidence = structural(candidate);
    const neighborhood: MatchConfidence | undefined = evidence ? {
      level: evidence.strong >= 2 && evidence.weight === totalWeight && !evidence.limited ? 'medium' as const : 'low' as const,
      reason: `Authored neighborhood support: ${evidence.examples.length} of ${organized} similar organized topics support this parent/workstream pair. `
        + `Weighted support: ${evidence.weight.toFixed(2)} of ${totalWeight.toFixed(2)} organized vote weight. `
        + `Votes are similarity-weighted (verified lexical matches have unit weight), split across eligible authored pairs, and discounted by disagreement. `
        + `Examples: ${evidence.examples.slice(0, 3).map(example => `${JSON.stringify(example.title)} (${example.id})`).join(', ')}. `
        + `This is structural evidence, not a probability or routing instruction. Similarity and excerpt describe the proposed parent, not these examples. `
        + `Direct evidence: ${directConfidence.reason}`,
    } : undefined;
    const parentRelationship: TopicPlacementSuggestion['parentRelationship'] =
      suggestion.parent ? currentParents.has(suggestion.parent.id) ? 'current' : 'proposed' : null;
    const workstreamRelationship: TopicPlacementSuggestion['workstreamRelationship'] =
      currentWorkstreams.has(suggestion.workstream.id) ? 'current' : 'proposed';
    const parentConfidence = parentRelationship === 'proposed' ? {
      level: neighborhood ? lowerLevel(neighborhood.level, directConfidence.level) : directConfidence.level,
      reason: (neighborhood
        ? `Parent content evidence: ${directConfidence.level}; authored parent/workstream recommendation evidence: ${neighborhood.level}. The lower level is shown. ${neighborhood.reason}`
        : `Parent content evidence: ${directConfidence.reason}`)
        + ' This is not a probability or confirmation of a parent relationship.' } : null;
    const workstreamId = suggestion.workstream.id;
    let workstreamConfidence: MatchConfidence | null = null;
    if (workstreamRelationship === 'proposed') {
      let direct = workstreamConfidences.get(workstreamId);
      if (!direct) {
        const document = workstreamEvidence.get(workstreamId);
        if (!document) throw new Error('Workstream placement evidence is unavailable. Suggest placement again.');
        direct = contentEvidence(workstreamId, document, workstreamLexical.get(workstreamId)).confidence;
        workstreamConfidences.set(workstreamId, direct);
      }
      workstreamConfidence = { ...direct,
        reason: `Workstream content evidence: ${direct.reason}` };
      if (suggestion.parent) {
        const conditional = parentConfidence ? lowerLevel(parentConfidence.level, 'medium') : 'medium';
        const relationshipReason = parentConfidence
          ? `The proposed parent belongs to this workstream. This evidence is conditional on Parent relevance (${parentConfidence.level}), not independent confirmation.`
          : 'The current authored parent belongs to this workstream.';
        if (confidenceOrder[conditional] > confidenceOrder[workstreamConfidence.level]) workstreamConfidence.level = conditional;
        workstreamConfidence.reason += ` ${relationshipReason} Parent membership alone is capped at Medium.`;
        if (neighborhood) {
          if (confidenceOrder[neighborhood.level] > confidenceOrder[workstreamConfidence.level]) workstreamConfidence.level = neighborhood.level;
          workstreamConfidence.reason += ` ${neighborhood.reason}`;
        }
      }
      workstreamConfidence.reason += ' This is not a probability or confirmation of placement.';
    }
    const proposed = [parentConfidence, workstreamConfidence].filter((value): value is MatchConfidence => value !== null);
    const confidence: MatchConfidence = {
      level: proposed.reduce<MatchConfidence['level']>((level, value) => lowerLevel(level, value.level), 'high'),
      reason: 'Joint confidence uses the lower evidence level of the proposed relationships only. '
        + (parentConfidence ? `Parent: ${parentConfidence.level}. ${parentConfidence.reason} ` : suggestion.parent ? 'Parent is Current (already authored). ' : '')
        + (workstreamConfidence ? `Workstream: ${workstreamConfidence.level}. ${workstreamConfidence.reason}`
          : 'Workstream is Current (already assigned), not an uncertain recommendation.'),
    };
    return { ...suggestion, excerpt, confidence, parentConfidence, workstreamConfidence, parentRelationship, workstreamRelationship };
  });
  return { ...result, state: 'ready', suggestions: selected };
}

export function prepareTopicPlacement(store: Store, raw: unknown) {
  const input = topicPlacementApplySchema.parse(raw);
  const topic = store.getDocument({ id: input.id, kind: 'Topic' });
  if (!topic) throw new Error('That topic is no longer available.');
  if (topic.metadata.resourceVersion !== input.expectedResourceVersion) throw new Error('Conflict: the topic changed. Suggest placement again.');
  const workstream = store.getDocument({ id: input.workstream.id, kind: 'Workstream' });
  if (!workstream || workstream.spec.status === 'closed') throw new Error('That workstream is no longer open.');
  if (workstream.metadata.resourceVersion !== input.workstream.resourceVersion) throw new Error('Conflict: the workstream changed. Suggest placement again.');
  if (workstream.spec.status === 'backlog' && !hasBacklogMembership(store, topic)) {
    throw new Error('Backlog placement requires a current Backlog workstream membership. Suggest placement again.');
  }
  const parents = stringArray(topic.spec.parents);
  if (input.parent) {
    const parent = store.getDocument({ id: input.parent.id, kind: 'Topic' });
    if (!parent || parent.spec.status === 'closed') throw new Error('That parent topic is no longer open.');
    if (parent.metadata.resourceVersion !== input.parent.resourceVersion) throw new Error('Conflict: the parent changed. Suggest placement again.');
    if (forbiddenParents(store, input.id).has(input.parent.id)) throw new Error('A topic cannot be its own parent or a descendant’s child.');
    if (!stringArray(parent.spec.workstreams).includes(workstream.metadata.id)) throw new Error('The parent no longer belongs to that workstream.');
    if (!parents.includes(input.parent.id)) parents.push(input.parent.id);
  }
  const workstreams = stringArray(topic.spec.workstreams);
  if (!workstreams.includes(workstream.metadata.id)) workstreams.push(workstream.metadata.id);
  const spec = validateSpec('Topic', { ...topic.spec, parents, workstreams });
  return { input, topic, spec };
}

export function applyTopicPlacement(store: Store, raw: unknown): DocumentEnvelope {
  const { input, topic, spec } = prepareTopicPlacement(store, raw);
  if (JSON.stringify(spec) === JSON.stringify(topic.spec)) return topic;
  return store.updateDocument({ id: input.id, expectedResourceVersion: input.expectedResourceVersion, spec });
}
