// ZARly push sender: delivers the reminders the iPhone Home Screen app has scheduled.
//
// Each iPhone saves its own list in Firestore at users/{uid}/push/{device}:
//   sub: its web push address (JSON), j: [{at (ms), tag, title, body}] for the next 60 days.
// Every run (a GitHub Action every 10 minutes) sends whatever is due, drops anything more than
// 6 hours late, and writes the rest back. Addresses the phone has given up (404/410) are removed.
//
// Secrets (environment): FIREBASE_SA (service account JSON), VAPID_PUBLIC, VAPID_PRIVATE, VAPID_SUBJECT (mailto:...).
// The Action's logs are public, so this only ever logs counts: no names, amounts or user ids.
import crypto from 'node:crypto';

const LATE = 6 * 3600e3, MAX_PER_RUN = 4;

export function jwt(sa, now) {
  const b = o => Buffer.from(JSON.stringify(o)).toString('base64url'), iat = Math.floor(now / 1000);
  const head = b({alg: 'RS256', typ: 'JWT'}), body = b({iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore', aud: sa.token_uri || 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600});
  const sig = crypto.createSign('RSA-SHA256').update(head + '.' + body).sign(sa.private_key).toString('base64url');
  return head + '.' + body + '.' + sig;
}

// What to send now and what to keep, for one phone's list
export function plan(q, now) {
  const due = q.filter(x => x.at <= now), keep = q.filter(x => x.at > now);
  const fresh = due.filter(x => now - x.at <= LATE), byTag = new Map();
  for (const x of fresh) byTag.set(x.tag || x.at, x); // if several of one kind are due, only the latest
  return {send: [...byTag.values()].sort((a, b) => a.at - b.at).slice(-MAX_PER_RUN), keep, changed: due.length > 0};
}

export async function run({sa, vapid, webpush, fetch = globalThis.fetch, now = Date.now(), log = console.log}) {
  const tr = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', {method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + jwt(sa, now)});
  if (!tr.ok) throw new Error('Google sign-in failed: HTTP ' + tr.status);
  const tok = (await tr.json()).access_token, H = {Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json'};
  const base = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;

  const qr = await fetch(base + ':runQuery', {method: 'POST', headers: H, body: JSON.stringify({structuredQuery: {from: [{collectionId: 'push', allDescendants: true}]}})});
  if (!qr.ok) throw new Error('Reading reminders failed: HTTP ' + qr.status);
  const docs = (await qr.json()).filter(x => x.document).map(x => x.document);

  const st = {phones: docs.length, sent: 0, failed: 0, gone: 0, dupes: 0, conflicts: 0};
  const url = (name, extra = '') => `https://firestore.googleapis.com/v1/${name}?currentDocument.updateTime=${encodeURIComponent(docs.find(d => d.name === name)?.updateTime || '')}${extra}`;
  const remove = async name => { const r = await fetch(url(name), {method: 'DELETE', headers: H}); if (!r.ok) st.conflicts++; };

  // One phone can have two documents (say, signed in to sync after first using ZARly without it): keep the newest
  const byEndpoint = new Map(), live = [];
  for (const d of docs) {
    let sub, q; try { sub = JSON.parse(d.fields?.sub?.stringValue || ''); q = JSON.parse(d.fields?.j?.stringValue || '[]'); } catch { await remove(d.name); st.gone++; continue; }
    const t = d.fields?.t?.timestampValue || d.updateTime || '', prev = byEndpoint.get(sub.endpoint);
    if (prev && prev.t >= t) { await remove(d.name); st.dupes++; continue; }
    if (prev) { await remove(prev.d.name); st.dupes++; live.splice(live.indexOf(prev), 1); }
    const e = {d, sub, q, t}; byEndpoint.set(sub.endpoint, e); live.push(e);
  }

  for (const {d, sub, q} of live) {
    const p = plan(Array.isArray(q) ? q : [], now); if (!p.changed) continue;
    let gone = false; const retry = [];
    for (const x of p.send) {
      try {
        await webpush.sendNotification(sub, JSON.stringify({title: x.title, body: x.body, tag: x.tag}),
          {vapidDetails: {subject: vapid.subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey}, TTL: Math.round(LATE / 1000), urgency: 'normal'});
        st.sent++;
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) { gone = true; break; }
        st.failed++; retry.push(x); // try again next run, until it's more than 6 hours late
      }
    }
    if (gone) { await remove(d.name); st.gone++; continue; }
    const rest = [...retry, ...p.keep];
    const r = await fetch(url(d.name, '&updateMask.fieldPaths=j'), {method: 'PATCH', headers: H, body: JSON.stringify({fields: {j: {stringValue: JSON.stringify(rest)}}})});
    if (!r.ok) st.conflicts++; // the phone saved a new list meanwhile; it only has future reminders, so nothing is sent twice
  }
  log(`phones ${st.phones} · sent ${st.sent} · failed ${st.failed} · removed ${st.gone} · duplicates ${st.dupes} · skipped ${st.conflicts}`);
  return st;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const need = ['FIREBASE_SA', 'VAPID_PUBLIC', 'VAPID_PRIVATE', 'VAPID_SUBJECT'].filter(k => !process.env[k]);
  if (need.length) { console.log('Not set up yet. Missing secrets: ' + need.join(', ')); process.exit(0); }
  const webpush = (await import('web-push')).default;
  run({sa: JSON.parse(process.env.FIREBASE_SA), webpush,
    vapid: {publicKey: process.env.VAPID_PUBLIC, privateKey: process.env.VAPID_PRIVATE, subject: process.env.VAPID_SUBJECT}})
    .catch(e => { console.log(e.message); process.exit(1); });
}
