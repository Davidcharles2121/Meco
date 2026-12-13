'use strict';
const $ = s => document.querySelector(s), log = $('#log');
const SP = { 'primary-care': 'Primary Care', dermatology: 'Dermatology', cardiology: 'Cardiology', gastroenterology: 'Gastroenterology', neurology: 'Neurology', orthopedics: 'Orthopedics', ent: 'ENT', psychiatry: 'Psychiatry', 'ob-gyn': 'OB-GYN', ophthalmology: 'Eye care', allergy: 'Allergy', 'urgent-care': 'Urgent care', urology: 'Urology', pulmonology: 'Pulmonology', endocrinology: 'Endocrinology' };
const esc = t => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let DOCS = [], rankOrder = [], spec = '', busy = false, pick = null, lastMsg = '', lastChat = '', shown = [];
const userMsgs = [];

const slotLabel = s => { const [d, ...t] = s.split(' '); return new Date(d + 'T12:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) + ' · ' + t.join(' '); };
$('#spf').innerHTML = '<option value="">All specialties</option>' + Object.entries(SP).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');

async function api(path, body) {
  const r = await fetch(path, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let j = {}; try { j = await r.json(); } catch (e) { /* non-JSON error */ }
  if (!r.ok) throw Object.assign(new Error(j.error?.message || 'Request failed'), { status: r.status, code: j.error?.code });
  return j;
}

function renderDocs() {
  const loc = $('#loc').value.trim(); $('#where').textContent = loc || 'you';
  const list = DOCS.filter(d => !spec || d.specialty === spec).sort((a, b) => { const ia = rankOrder.indexOf(a.id), ib = rankOrder.indexOf(b.id); return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib); });
  $('#shown').textContent = spec ? `Showing ${SP[spec]} doctors. Sample listings, pick a time to book.` : 'Sample listings. Pick a time to book.';
  $('#map').href = 'https://www.google.com/maps/search/' + encodeURIComponent((spec ? SP[spec] + ' doctor' : 'doctor') + ' near ' + (loc || 'me'));
  $('#dl').innerHTML = list.map((d, i) => `<article class="dr"><div class="av" style="background:hsl(${(d.id.charCodeAt(2) * 47) % 360} 80% 78%)" aria-hidden="true">${esc(d.name.split(' ').map(w => w[0]).slice(0, 2).join(''))}</div>
  <div><h3>Dr. ${esc(d.name)}</h3><p class="sp">${esc(d.title)}</p><p><span class="st">★ ${d.rating}</span> (${d.reviews} reviews)</p><p>${esc(d.practice)} · ${esc(d.address)}</p>${d.why ? `<p class="why"><b>Why this doctor:</b> ${esc(d.why)}</p>` : ''}</div>
  <div class="sl"><small>Next available</small>${d.slots.slice(0, 4).map(s => `<button data-d="${d.id}" data-s="${esc(s)}">${esc(slotLabel(s))}</button>`).join('') || '<p>No open times</p>'}</div></article>`).join('');
}
async function loadDocs() { try { DOCS = (await api('/api/doctors')).doctors; renderDocs(); } catch (e) { $('#dl').textContent = 'Could not load doctors.'; } }
$('#spf').onchange = e => { spec = e.target.value; renderDocs(); };
$('#loc').onchange = renderDocs;

function bub(c, t) { const d = document.createElement('div'); d.className = 'm ' + c; d.textContent = t; log.append(d); log.scrollTop = log.scrollHeight; return d; }

function traceHTML(r) {
  const m = r.meta;
  return `<p class="meta">Stopped: <b>${esc(m.stop_reason)}</b> · revisions ${m.rounds} · LLM calls ${m.llm_calls} · ${m.ms} ms${m.degraded ? '<span class="deg">safe fallback used</span>' : ''}</p>
  <details class="trace"><summary>Agent trace (${r.trace.length} steps)</summary><ol>${r.trace.map(e => `<li>+${e.t}ms <span class="tg ${esc(e.type)}">${esc(e.type)}</span> <b>${esc(e.agent)}</b> ${esc(e.summary)}</li>`).join('')}</ol></details>`;
}

function card(r, two, src) {
  const a = r.assessment, u = a.urgency, d = document.createElement('div'); d.className = 'card' + (two ? ' two' : '');
  d.innerHTML = `${two ? '<p><b>Second opinion: less common possibilities</b></p>' : ''}<span class="lv ${esc(u)}">${esc(u.replace('-', ' '))}</span>
  ${u === 'emergency' ? '<div class="alarm">Call 911 or go to the nearest emergency room now.</div>' : ''}
  <p style="margin-top:8px">${esc(a.reply)}</p>
  <h4>This could be (tap a word to learn more)</h4><div class="cd">${a.conditions.map((c, i) => `<button type="button" class="cp" aria-expanded="false" data-i="${i}">${esc(c.name)}</button>`).join('')}</div><div class="info" hidden></div>
  ${a.tips.length ? `<h4>In the meantime</h4><ul>${a.tips.map(t => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
  ${a.red_flags.length ? `<h4>Get emergency care right away if</h4><ul>${a.red_flags.map(t => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
  ${a.question ? `<p style="margin-top:12px"><b>${esc(a.question)}</b></p>` : ''}
  <div class="acts"><a class="btn y" href="#doctors" style="text-decoration:none">See ${esc(SP[a.specialty] || 'doctors')}</a>${two ? '' : '<button class="btn sec" type="button">Not sure? Get a second opinion</button>'}</div>${traceHTML(r)}`;
  const info = d.querySelector('.info');
  d.querySelectorAll('.cp').forEach(p => p.onclick = () => {
    const open = p.getAttribute('aria-expanded') === 'true';
    d.querySelectorAll('.cp').forEach(x => x.setAttribute('aria-expanded', 'false'));
    if (open) { info.hidden = true; return; }
    p.setAttribute('aria-expanded', 'true'); const c = a.conditions[+p.dataset.i];
    info.innerHTML = `<b>${esc(c.name)}</b><br>${esc(c.gloss)}<br><button type="button" class="btn sm more">What should I ask my doctor?</button><div class="ex"></div>`; info.hidden = false;
    const mb = info.querySelector('.more'), ex = info.querySelector('.ex');
    mb.onclick = async () => { mb.disabled = true; ex.textContent = 'Asking the Explainer agent…'; try { ex.textContent = (await api('/api/explain', { condition: c.name, context: lastMsg.slice(0, 300) })).explanation; } catch (e) { ex.textContent = e.message; } };
  });
  const b = d.querySelector('.sec'); if (b) b.onclick = () => { b.disabled = true; send(src, 'second_opinion'); };
  log.append(d); log.scrollTop = log.scrollHeight;
}

const bold = t => t.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
function fmt(t) {
  let out = '', list = false;
  for (const l of esc(t).split('\n')) {
    const m = l.match(/^\s*[-•*]\s+(.*)/);
    if (m) { if (!list) { out += '<ul>'; list = true; } out += '<li>' + bold(m[1]) + '</li>'; }
    else { if (list) { out += '</ul>'; list = false; } if (l.trim()) out += '<p>' + bold(l) + '</p>'; }
  }
  return out + (list ? '</ul>' : '');
}
function chatBubble(c, src) {
  const d = document.createElement('div'); d.className = 'm ai rich'; d.innerHTML = fmt(c.reply); log.append(d);
  const row = document.createElement('div'); row.className = 'sug';
  if (c.offer_assessment) { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn y sm'; b.textContent = 'Check possible causes'; b.onclick = () => { row.remove(); send(src, 'assess', true); }; row.append(b); }
  (c.suggestions || []).filter(x => x !== 'Check possible causes').forEach(x => { const b = document.createElement('button'); b.type = 'button'; b.textContent = x; b.onclick = () => { row.remove(); send(x); }; row.append(b); });
  if (row.children.length) log.append(row);
  log.scrollTop = log.scrollHeight;
}

async function send(text, mode = 'assess', force = false) {
  if (busy) return; busy = true;
  if (mode === 'assess' && !force) { bub('me', text); lastMsg = text; shown = []; }
  const w = bub('ai', mode === 'second_opinion' ? 'Looking at rarer possibilities…' : 'Thinking…');
  try {
    const r = await api('/api/chat', { message: text, history: userMsgs.slice(-5), lastReply: lastChat, location: $('#loc').value.trim(), mode, exclude: shown, forceAssessment: force });
    w.remove();
    if (mode === 'assess' && !force) userMsgs.push(text);
    if (r.chat) { chatBubble(r.chat, text); lastChat = r.chat.reply; }
    else if (r.notice) { bub('ai', r.notice.message); lastChat = r.notice.message; }
    else {
      card(r, mode === 'second_opinion', text); lastChat = r.assessment.reply; shown = shown.concat(r.assessment.conditions.map(c => c.name));
      if (SP[r.assessment.specialty]) { spec = r.assessment.specialty; $('#spf').value = spec; }
      if (r.doctors.length) { DOCS.forEach(d => { delete d.why; }); rankOrder = r.doctors.map(d => d.id); const byId = new Map(DOCS.map(d => [d.id, d])); r.doctors.forEach(d => byId.set(d.id, { ...byId.get(d.id), ...d })); DOCS = [...byId.values()]; }
      renderDocs();
    }
  } catch (e) { w.textContent = e.status === 429 ? 'Too many requests. Please wait a minute and try again.' : (e.message || 'Something went wrong.'); w.classList.add('err'); }
  busy = false;
}
$('#cf').onsubmit = e => { e.preventDefault(); const t = $('#q').value.trim(); if (t) { $('#q').value = ''; send(t); } };
function start(t) { $('#hq').value = ''; $('#assess').scrollIntoView(); send(t); }
$('#sf').onsubmit = e => { e.preventDefault(); start($('#hq').value.trim()); };
document.querySelectorAll('.try button').forEach(b => b.onclick = () => start(b.dataset.q));

// Booking (real tool call: POST /api/book, with conflict handling)
$('#dl').onclick = e => {
  const b = e.target.closest('.sl button'); if (!b) return; const d = DOCS.find(x => x.id === b.dataset.d); pick = { id: d.id, slot: b.dataset.s };
  $('#mt').textContent = 'Book with Dr. ' + d.name; $('#ms').textContent = slotLabel(pick.slot) + ' · ' + d.practice; $('#ms').className = '';
  $('#mn').hidden = false; $('#mb').hidden = false; $('#mx').textContent = 'Cancel'; $('#md').hidden = false; $('#mn').focus();
};
$('#mx').onclick = () => { $('#md').hidden = true; };
$('#mb').onclick = async () => {
  const name = $('#mn').value.trim(); if (!name) { $('#mn').focus(); return; }
  try {
    const r = await api('/api/book', { doctorId: pick.id, slot: pick.slot, name });
    $('#mt').textContent = 'You’re booked, ' + name; $('#ms').textContent = `Confirmation ${r.confirmation}. Demo only: no real appointment is made.`;
    $('#mn').hidden = true; $('#mb').hidden = true; $('#mx').textContent = 'Close'; loadDocs();
  } catch (e) { $('#ms').textContent = e.message; $('#ms').className = 'err'; if (e.status === 409) { $('#mb').hidden = true; $('#mn').hidden = true; $('#mx').textContent = 'Close'; loadDocs(); } }
};
document.addEventListener('keydown', e => { if (e.key === 'Escape') $('#md').hidden = true; });
loadDocs();
