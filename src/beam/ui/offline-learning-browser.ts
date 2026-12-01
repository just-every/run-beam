import { offlineCopy } from './offline-learning-copy'

export const offlineBrowserScript = String.raw`
(() => {
  const copy = ${JSON.stringify(offlineCopy)};
  const download = document.querySelector('[data-offline-download]');
  const shell = document.querySelector('[data-offline-shell]');
  const panel = download || shell;
  const parameters = new URLSearchParams(location.search);
  const locale = (download ? document.documentElement.lang : parameters.get('language')) === 'es-US' ? 'es-US' : 'en-US';
  const text = copy[locale === 'es-US' ? 'es' : 'en'];
  const status = panel.querySelector('[data-offline-status]');
  if (!isSecureContext || !navigator.serviceWorker || !window.indexedDB || !crypto.subtle) {
    status.textContent = text.unavailable;
    return;
  }
  const id = download ? panel.dataset.offlineDownload : location.pathname.split('/').pop();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const transaction = async (mode, apply) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('beam-offline-learning', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('copies');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('copies', mode);
        const store = tx.objectStore('copies');
        const read = store.get(id);
        read.onsuccess = () => apply(store, read.result, tx);
        tx.oncomplete = () => resolve(read.result);
        tx.onabort = () => reject(tx.error || new Error('offline_storage_changed'));
      });
    } finally { db.close(); }
  };
  const read = () => transaction('readonly', () => {});
  const derive = async (passphrase, salt) => {
    const material = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' },
      material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  };
  const cipherOptions = iv => ({ name: 'AES-GCM', iv, additionalData: encoder.encode('beam-offline-v1:' + id) });
  const store = async (data, key, salt, previous) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(cipherOptions(iv), key, encoder.encode(JSON.stringify(data)));
    const record = { salt, iv, cipher, version: crypto.randomUUID() };
    await transaction('readwrite', (records, current, tx) => {
      if (current?.version !== previous?.version) tx.abort();
      else {
        if (current?.recheck) record.recheck = true;
        records.put(record, id);
      }
    });
    return record;
  };
  const post = (action, body, timeout = 30000) => fetch('/api/beam/' + action, {
    method: 'POST', cache: 'no-store', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const element = (tag, value, className) => {
    const node = document.createElement(tag);
    if (value) node.textContent = value;
    if (className) node.className = className;
    return node;
  };
  const button = (value, action) => {
    const node = element('button', value, 'button');
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  };
  const link = (value, href) => {
    const node = element('a', value);
    node.href = href;
    return node;
  };
  const install = async () => {
    const registration = await navigator.serviceWorker.register('/app/offline/worker.js');
    const worker = registration.installing || registration.waiting || registration.active;
    if (!worker) throw new Error('offline_worker_missing');
    await new Promise((resolve, reject) => {
      const check = () => {
        if (worker.state === 'activated') done(resolve);
        if (worker.state === 'redundant') done(reject);
      };
      const done = callback => {
        clearTimeout(timeout);
        worker.removeEventListener('statechange', check);
        callback();
      };
      const timeout = setTimeout(() => done(reject), 20000);
      worker.addEventListener('statechange', check);
      check();
    });
  };
  if (download) {
    const form = panel.querySelector('form');
    const open = panel.querySelector('a');
    read().then(record => { open.parentElement.hidden = !record; form.hidden = !!record; })
      .catch(() => { status.textContent = text.unavailable; });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const submit = form.querySelector('button');
      submit.disabled = true;
      const input = form.querySelector('input');
      const passphrase = input.value;
      input.value = '';
      status.textContent = text.preparing;
      try {
        const response = await post('offline.download', { assignment: id });
        const manifest = await response.json();
        if (!response.ok) {
          status.textContent = manifest.error === 'offline_nothing_to_download' ? text.nothing : text.downloadFailed;
          return;
        }
        const offset = manifest.serverTime - Date.now();
        await install();
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const key = await derive(passphrase, salt);
        await store({ manifest, offset, lessons: [], answers: null, pending: null, result: null }, key, salt);
        status.textContent = text.ready;
        form.hidden = true;
        open.parentElement.hidden = false;
        open.focus();
      } catch { status.textContent = text.downloadFailed; }
      finally { submit.disabled = false; }
    });
    return;
  }

  document.documentElement.lang = locale;
  document.title = text.heading + ' · Beam';
  panel.querySelector('h1').textContent = text.heading;
  const form = panel.querySelector('[data-offline-unlock]');
  const pass = form.querySelector('input');
  form.querySelector('label').firstChild.textContent = text.passphrase;
  form.querySelector('button').textContent = text.unlock;
  const content = panel.querySelector('[data-offline-content]');
  const controls = panel.querySelector('[data-offline-controls]');
  let saved, key, data, busy = false;
  const beforeExpiry = () => data && Date.now() + data.offset < data.manifest.expiresAt;
  const lock = message => {
    key = data = null;
    content.replaceChildren();
    form.hidden = !saved;
    pass.value = '';
    status.textContent = message;
  };
  const setRecheck = async (record, required) => {
    record.recheck = required;
    await transaction('readwrite', (records, current) => {
      // Only change the original download, even if another tab has saved new work.
      if (current && current.salt.every((byte, index) => byte === record.salt[index])) {
        records.put({ ...current, recheck: required }, id);
      }
    }).catch(() => {}); // A local storage error must never override Beam's current decision.
  };
  const refusal = async response => {
    const code = (await response.json().catch(() => ({}))).error;
    if (response.status === 401 || ['not_found', 'member_erased', 'not_a_member', 'view_as_read_only',
      'view_as_learner_pages_only', 'human_session_required', 'workplace_recovery_required'].includes(code)) return { message: text.changed };
    const message = {
      offline_revision_changed: text.moved, offline_progress_reset: text.reset,
      offline_download_expired: text.expired, offline_download_invalid: text.refused,
      access_ended: text.accessEnded, access_not_open: text.accessNotOpen,
      assignment_closed: text.refused, prerequisite_incomplete: text.refused,
    }[code];
    return { message, code, recheck: !!message };
  };
  const checkAccess = async (manifest, record) => {
    const offline = record.recheck ? text.recheck : null;
    if (!navigator.onLine) return offline;
    let response;
    try { response = await post('offline.check', { ticket: manifest.ticket }, 6000); }
    catch { return offline; }
    if (response.status >= 500 || response.status === 429) return offline;
    if (response.ok) {
      if ((await response.json().catch(() => null))?.available !== true) return offline;
      if (record.recheck) await setRecheck(record, false);
      return null;
    }
    const problem = await refusal(response);
    if (problem.recheck && !record.recheck) await setRecheck(record, true);
    return problem.message || text.refused;
  };
  const run = async work => {
    if (busy) return;
    busy = true;
    panel.setAttribute('aria-busy', 'true');
    try { await work(); }
    catch { status.textContent = text.failed; }
    finally { busy = false; panel.removeAttribute('aria-busy'); }
  };
  const update = async patch => {
    const next = { ...data, ...patch };
    const record = await store(next, key, saved.salt, saved);
    saved = record;
    // The page may have been locked while the write was in flight.
    if (data) data = next;
  };
  const remove = () => run(async () => {
    if (!confirm(text.confirmRemove)) return;
    await transaction('readwrite', (records, current, tx) => {
      if (current?.version !== saved?.version) tx.abort();
      else records.delete(id);
    });
    saved = null;
    lock(text.none);
    footer();
  });
  function footer() {
    controls.replaceChildren(link(text.learning, '/app/learning'));
    if (saved) controls.append(' · ', button(text.remove, remove));
  }
  const sync = () => run(async () => {
    if (!beforeExpiry()) return lock(text.expired);
    if (!navigator.onLine) { status.textContent = text.queued; return; }
    const problem = await checkAccess(data.manifest, saved);
    if (!data) return;
    if (problem) return lock(problem);
    if (!beforeExpiry()) return lock(text.expired);
    if (!data.pending) {
      await update({ pending: { ticket: data.manifest.ticket, lessons: data.lessons, answers: data.answers } });
      render(text.syncing);
    }
    if (!data) return;
    status.textContent = text.syncing;
    let response;
    try { response = await post('offline.sync', data.pending); }
    catch { status.textContent = text.interrupted; return; }
    if (!data) return;
    if (!response.ok) {
      const { message, code, recheck } = await refusal(response);
      if (message) {
        lock(message);
        if (recheck && !saved.recheck) await setRecheck(saved, true);
        return;
      }
      status.textContent = code === 'offline_quiz_changed' ? text.quizChanged : response.status >= 500 ? text.interrupted : text.refused;
      return;
    }
    const result = await response.json();
    if (data) {
      await update({ result, pending: null });
      render();
    }
  });
  function render(message) {
    if (!data) return;
    if (!beforeExpiry()) return lock(text.expired);
    const { manifest, lessons, answers, pending, result } = data;
    const done = lesson => lesson.completed || lessons.includes(lesson.id);
    const draft = !pending && !result;
    const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(manifest.expiresAt);
    form.hidden = true;
    content.replaceChildren(
      element('h2', manifest.title),
      element('p', text.revision.replace('{number}', manifest.revision) + ' · ' + text.expires.replace('{date}', date), 'muted'),
      link(text.course, '/app/learn/' + id),
    );
    for (const lesson of manifest.lessons) {
      const card = element('section', '', 'card lesson-card');
      card.append(element('h3', lesson.title));
      for (const part of lesson.text) {
        const prose = element('div', '', 'lesson-body');
        for (const paragraph of part.split(/\n\s*\n/)) prose.append(element('p', paragraph));
        card.append(prose);
      }
      if (done(lesson)) card.append(element('p', text.lessonDone, 'muted'));
      else if (draft) card.append(button(text.markDone, () => run(async () => {
        if (!beforeExpiry()) return lock(text.expired);
        await update({ lessons: [...lessons, lesson.id] });
        render(text.queued);
        (content.querySelector('button') || status).focus();
      })));
      content.append(card);
    }
    if (manifest.onlineLessons.length) {
      const list = element('ul');
      for (const title of manifest.onlineLessons) list.append(element('li', title));
      content.append(element('h3', text.onlineLessons), list);
    }
    if (manifest.quiz) {
      const card = element('section', '', 'card');
      card.append(element('h3', text.quiz));
      if (answers && !result) card.append(element('p', text.queuedQuiz));
      if (!answers && draft) {
        if (!manifest.lessons.every(done)) card.append(element('p', text.quizWait));
        else card.append(element('p', text.passMark.replace('{percent}', manifest.quiz.passPercent)), quizForm(manifest.quiz));
      }
      content.append(card);
    } else if (manifest.quizOnline) content.append(element('p', manifest.timedQuiz ? text.timedQuiz : text.onlineQuiz));
    if (manifest.otherOnline) content.append(element('p', text.otherOnline));
    if (!result && (lessons.length || answers)) content.append(button(text.sync, sync));
    if (result?.attempt) content.append(element('p', text.score.replace('{score}', result.attempt.score).replace('{max}', result.attempt.maxScore)));
    if (result?.completion) content.append(element('p', text.completed));
    else if (result) content.append(element('p', text.more));
    status.textContent = message || (result ? text.saved : lessons.length || answers ? text.queued : '');
  }
  function quizForm(quiz) {
    const quizForm = element('form');
    for (const question of quiz.questions) {
      const group = element('fieldset');
      group.append(element('legend', question.prompt));
      for (const [index, choice] of question.choices.entries()) {
        const label = element('label', '', 'check');
        const input = element('input');
        input.type = question.multiple ? 'checkbox' : 'radio';
        input.name = question.id;
        input.value = String(index);
        label.append(input, ' ' + choice);
        group.append(label);
      }
      quizForm.append(group);
    }
    const submit = element('button', text.queueQuiz, 'button');
    submit.type = 'submit';
    quizForm.append(submit);
    quizForm.addEventListener('submit', event => {
      event.preventDefault();
      const fields = new FormData(quizForm);
      run(async () => {
        if (!beforeExpiry()) return lock(text.expired);
        const answers = Object.fromEntries(quiz.questions.map(question => [question.id, fields.getAll(question.id)]));
        await update({ answers });
        render(text.queued);
        status.focus();
      });
    });
    return quizForm;
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    run(async () => {
      const passphrase = pass.value;
      pass.value = '';
      saved = await read();
      if (!saved) { lock(text.none); footer(); return; }
      let decrypted, candidate;
      try {
        candidate = await derive(passphrase, saved.salt);
        decrypted = JSON.parse(decoder.decode(await crypto.subtle.decrypt(cipherOptions(saved.iv), candidate, saved.cipher)));
      } catch { status.textContent = text.unlockFailed; return; }
      const problem = await checkAccess(decrypted.manifest, saved);
      if (problem) return lock(problem);
      key = candidate;
      data = decrypted;
      render();
      if (data) content.querySelector('h2').setAttribute('tabindex', '-1');
      content.querySelector('h2')?.focus();
    });
  });
  read().then(record => { saved = record; lock(record ? '' : text.none); footer(); })
    .catch(() => { status.textContent = text.unavailable; });
  const check = async () => {
    const current = data;
    if (current && !beforeExpiry()) return lock(text.expired);
    if (!current) return;
    const problem = await checkAccess(current.manifest, saved);
    if (problem && data?.manifest === current.manifest) lock(problem);
  };
  addEventListener('online', () => { check().catch(() => lock(text.changed)); });
  addEventListener('focus', () => { check().catch(() => lock(text.changed)); });
  addEventListener('pagehide', () => lock(''));
  addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  setInterval(() => { if (data && !beforeExpiry()) lock(text.expired); }, 1000);
})();
`
