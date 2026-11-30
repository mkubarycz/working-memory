import { WORKING_MEMORY_RUNNER_PARAMETER } from './flowPolicy.js';

export const legacyGmailSource = `module.exports = async function ({ item, settings, connection }) {
  if (!connection?.accessToken) throw new Error('Connect a Gmail account in Connections first.');
  const get = async path => {
    const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/' + path, {
      headers: { Authorization: 'Bearer ' + connection.accessToken }
    });
    if (!response.ok) throw new Error('Gmail request failed: HTTP ' + response.status +
      (response.headers.get('retry-after') ? '; retry after ' + response.headers.get('retry-after') + ' seconds' : ''));
    return response.json();
  };
  const limit = Math.max(1, Math.min(100, Number(settings.batchSize) || 10));
  const profile = await get('profile');
  const list = await get('messages?q=' + encodeURIComponent(settings.query) + '&maxResults=' + limit +
    (item?.pageToken ? '&pageToken=' + encodeURIComponent(item.pageToken) : ''));
  const items = [];
  for (const message of list.messages || []) {
    const mail = await get('messages/' + encodeURIComponent(message.id) + '?format=full');
    const headers = mail.payload?.headers || [];
    const header = name => headers.filter(h => h.name.toLowerCase() === name.toLowerCase()).map(h => h.value).join(', ');
    const parts = [];
    const bodyData = async part => {
      if (part.body?.data) return part.body.data;
      if (part.body?.attachmentId) return (await get('messages/' + encodeURIComponent(mail.id) +
        '/attachments/' + encodeURIComponent(part.body.attachmentId))).data;
      return '';
    };
    const walk = async (part, mime) => {
      if (part.mimeType === mime) {
        const data = await bodyData(part);
        if (data) parts.push(Buffer.from(data, 'base64url').toString('utf8'));
      }
      for (const child of part.parts || []) await walk(child, mime);
    };
    await walk(mail.payload || {}, 'text/plain');
    if (!parts.length) {
      await walk(mail.payload || {}, 'text/html');
    }
    items.push({ sourceId: profile.emailAddress + ':' + mail.id, title: header('Subject') || '(No subject)',
      body: headers.map(h => h.name + ': ' + h.value).join('\\n') + '\\n\\n' + parts.join('\\n\\n'),
      headers, labels: mail.labelIds || [] });
  }
  return { items, nextCursor: list.nextPageToken || null };
};`;
export const legacyGmailListSource = `module.exports = async function ({ item, settings, gmail }) {
  if (!gmail?.accessToken) throw new Error('Select a Gmail connection in this runner configuration.');
  const limit = Math.max(1, Math.min(100, Number(settings.batchSize) || 10));
  const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
  url.searchParams.set('q', settings.query || 'in:inbox newer_than:7d');
  url.searchParams.set('maxResults', String(limit));
  if (item?.pageToken) url.searchParams.set('pageToken', item.pageToken);
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + gmail.accessToken } });
  if (!response.ok) throw new Error('Gmail list failed: HTTP ' + response.status);
  const list = await response.json();
  return { items: (list.messages || []).map(message => ({
    sourceId: gmail.id + ':' + message.id, messageId: message.id
  })), nextCursor: list.nextPageToken || null };
};`;
export const gmailSource = `module.exports = async function ({ item, settings, gmail }) {
  if (!gmail?.accessToken) throw new Error('Select a Gmail connection in this runner configuration.');
  const get = async url => {
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + gmail.accessToken } });
    if (!response.ok) throw new Error('Gmail listing failed: HTTP ' + response.status);
    return response.json();
  };
  const limit = Math.max(1, Math.min(100, Number(settings.batchSize) || 10));
  const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
  url.searchParams.set('q', settings.query || 'in:inbox newer_than:7d');
  url.searchParams.set('maxResults', String(limit));
  if (item?.pageToken) url.searchParams.set('pageToken', item.pageToken);
  const list = await get(url), items = [];
  for (const message of list.messages || []) {
    const metadataUrl = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages/' + encodeURIComponent(message.id));
    metadataUrl.searchParams.set('format', 'metadata');
    metadataUrl.searchParams.set('metadataHeaders', 'Subject');
    metadataUrl.searchParams.set('fields', 'id,threadId,payload/headers');
    const mail = await get(metadataUrl);
    if (mail.id !== message.id) throw new Error('Gmail metadata message ID does not match the listed ID.');
    const title = (mail.payload?.headers || []).find(header => header.name.toLowerCase() === 'subject')?.value || '(No subject)';
    items.push({ sourceId: gmail.id + ':' + mail.id, messageId: mail.id, threadId: mail.threadId, title });
  }
  return { items, nextCursor: list.nextPageToken || null };
};`;
export const gmailReadSource = `module.exports = async function ({ item, gmail }) {
  if (!gmail?.accessToken) throw new Error('Select a Gmail connection in this runner configuration.');
  if (!item.messageId) throw new Error('A Gmail messageId is required.');
  const get = async path => {
    const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/' + path,
      { headers: { Authorization: 'Bearer ' + gmail.accessToken } });
    if (!response.ok) throw new Error('Gmail message read failed: HTTP ' + response.status);
    return response.json();
  };
  const mail = await get('messages/' + encodeURIComponent(item.messageId) + '?format=full');
  const headers = mail.payload?.headers || [];
  const header = name => headers.filter(h => h.name.toLowerCase() === name.toLowerCase()).map(h => h.value).join(', ');
  const parts = [];
  const walk = async (part, mime) => {
    if (part.mimeType === mime) {
      const data = part.body?.data || (part.body?.attachmentId
        ? (await get('messages/' + encodeURIComponent(mail.id) + '/attachments/' + encodeURIComponent(part.body.attachmentId))).data : '');
      if (data) parts.push(Buffer.from(data, 'base64url').toString('utf8'));
    }
    for (const child of part.parts || []) await walk(child, mime);
  };
  await walk(mail.payload || {}, 'text/plain');
  if (!parts.length) await walk(mail.payload || {}, 'text/html');
  return { items: [{ ...item, title: header('Subject') || '(No subject)',
    body: headers.map(h => h.name + ': ' + h.value).join('\\n') + '\\n\\n' + parts.join('\\n\\n'),
    headers, labels: mail.labelIds || [] }] };
};`;
export const gmailIndexedSource = `module.exports = async function ({ item, settings, gmail }) {
  if (!gmail?.accessToken) throw new Error('Select a Gmail connection in this runner configuration.');
  const now = Date.now();
  const scan = item.indexScan || {
    id: require('node:crypto').randomUUID(), windowStart: now - (settings.lookbackDays ?? 14) * 86400000,
    windowEnd: now, query: settings.query || 'in:inbox', batchSize: settings.batchSize ?? 10,
    pageSize: settings.pageSize ?? 25, pageToken: null
  };
  const get = async (url, deletedAllowed = false, pageTokenExpected = false) => {
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + gmail.accessToken } });
    if (response.status === 404 && deletedAllowed) {
      console.warn('Skipped a message deleted during the indexing pass.');
      return null;
    }
    if (!response.ok) {
      if (response.status === 400 && pageTokenExpected && response.headers.get('content-type')?.includes('application/json')) {
        const failure = await response.json();
        if (/page.?token/i.test(failure.error?.message || '')) return { restartIndex: true };
      }
      throw new Error('Gmail indexing failed: HTTP ' + response.status);
    }
    return response.json();
  };
  const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
  url.searchParams.set('q', '(' + scan.query + ') after:' + (Math.floor(scan.windowStart / 1000) - 1) +
    ' before:' + (Math.ceil(scan.windowEnd / 1000) + 1));
  url.searchParams.set('maxResults', String(scan.pageSize));
  if (scan.pageToken) url.searchParams.set('pageToken', scan.pageToken);
  const page = await get(url, false, !!scan.pageToken);
  if (page.restartIndex) {
    if ((scan.restartCount || 0) >= 3) throw new Error('Gmail page tokens changed repeatedly. Retry the quarantined scan later.');
    console.warn('Gmail page token expired; restarting the captured scan window without changing accepted-message receipts.');
    return { items: [], indexPage: { scanId: scan.id, entries: [], nextPageToken: null, restart: true } };
  }
  const messages = page.messages || [], entries = [];
  for (let offset = 0; offset < messages.length; offset += 4) {
    const group = await Promise.all(messages.slice(offset, offset + 4).map(async message => {
      const metadataUrl = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages/' + encodeURIComponent(message.id));
      metadataUrl.searchParams.set('format', 'metadata');
      metadataUrl.searchParams.set('metadataHeaders', 'Subject');
      metadataUrl.searchParams.set('fields', 'id,threadId,internalDate,payload/headers');
      const mail = await get(metadataUrl, true);
      if (!mail) return null;
      const receivedAt = Number(mail.internalDate);
      if (!Number.isSafeInteger(receivedAt) || receivedAt < 0) throw new Error('Gmail metadata is missing a valid internalDate.');
      if (receivedAt < scan.windowStart || receivedAt > scan.windowEnd) return null;
      const title = (mail.payload?.headers || []).find(header => header.name.toLowerCase() === 'subject')?.value || '(No subject)';
      const sourceId = gmail.id + ':' + mail.id;
      return { sourceId, sortAt: receivedAt, payload: {
        sourceId, messageId: mail.id, threadId: mail.threadId, title, internalDate: receivedAt
      } };
    }));
    entries.push(...group.filter(Boolean));
  }
  console.log('Indexed ' + entries.length + ' message headers; ' + (page.nextPageToken ? 'more pages remain.' : 'scan complete.'));
  return { items: [], indexPage: { scanId: scan.id, entries, nextPageToken: page.nextPageToken || null } };
};`;
export const passThroughSource = `module.exports = async function ({ item }) {
  return { items: [item] };
};`;
export const documentCreationSource = `module.exports = async function ({ item, ${WORKING_MEMORY_RUNNER_PARAMETER} }) {
  if (!${WORKING_MEMORY_RUNNER_PARAMETER}?.create) throw new Error('Bind the Working Memory connection to this runner.');
  if (typeof item.sourceId !== 'string' || !item.sourceId.trim()) throw new Error('A durable sourceId is required.');
  const title = String(item.title || '(No subject)').replace(/\\s+/g, ' ').trim().slice(0, 120) || '(No subject)';
  const topic = await ${WORKING_MEMORY_RUNNER_PARAMETER}.create({
    kind: 'Topic', sourceId: item.sourceId,
    spec: { title, body: String(item.body || ''), topicType: ${WORKING_MEMORY_RUNNER_PARAMETER}.topicTypeId,
      workstreams: [${WORKING_MEMORY_RUNNER_PARAMETER}.inboxId] }
  });
  return { items: [{ ...item, topicId: topic.metadata.id }] };
};`;
export const junkSource = `module.exports = async function ({ item }) {
  return { items: item.labels?.some(label => label === 'SPAM' || label === 'TRASH') ? [] : [item] };
};`;
