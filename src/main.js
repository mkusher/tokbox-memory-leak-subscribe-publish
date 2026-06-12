import OT from '@opentok/client';

const $ = (id) => document.getElementById(id);

const logEl = $('log');
function log(msg) {
  logEl.textContent += `[${new Date().toISOString().slice(11, 23)}] ${msg}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

let session = null;
let basePublisher = null;
let stopRequested = false;
let running = false;
const streams = new Map(); // streamId -> Stream

const counters = { resubs: 0, pubs: 0 };

// --- creds persistence ---------------------------------------------------

for (const key of ['apiKey', 'sessionId', 'token']) {
  const saved = localStorage.getItem(`ot-${key}`);
  if (saved) $(key).value = saved;
}

// --- helpers --------------------------------------------------------------

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function updateStats() {
  const mem = performance.memory
    ? `${(performance.memory.usedJSHeapSize / 1048576).toFixed(1)} MB used / ${(performance.memory.totalJSHeapSize / 1048576).toFixed(1)} MB total`
    : 'n/a (use Chrome)';
  $('stats').textContent =
    `heap: ${mem} | streams in session: ${streams.size} | ` +
    `resub cycles done: ${counters.resubs} | publish cycles done: ${counters.pubs}`;
}
setInterval(updateStats, 1000);

function setStatus(text) {
  $('status').textContent = text;
}

function pickStream() {
  return streams.values().next().value ?? null;
}

function holdMs() {
  return Math.max(0, Number($('hold-ms').value) || 0);
}

function setRunning(value) {
  running = value;
  stopRequested = false;
  $('run-resubs').disabled = value;
  $('run-pubs').disabled = value;
  $('publish-base').disabled = value;
  $('stop').disabled = !value;
}

// --- connection -----------------------------------------------------------

$('connect').onclick = async () => {
  const apiKey = $('apiKey').value.trim();
  const sessionId = $('sessionId').value.trim();
  const token = $('token').value.trim();
  if (!apiKey || !sessionId || !token) {
    log('Fill in API key, session ID and token first.');
    return;
  }
  localStorage.setItem('ot-apiKey', apiKey);
  localStorage.setItem('ot-sessionId', sessionId);
  localStorage.setItem('ot-token', token);

  $('connect').disabled = true;
  setStatus('connecting…');

  session = OT.initSession(apiKey, sessionId);

  session.on('streamCreated', (e) => {
    streams.set(e.stream.streamId, e.stream);
    log(`remote streamCreated ${e.stream.streamId}`);
  });
  session.on('streamDestroyed', (e) => {
    streams.delete(e.stream.streamId);
    log(`streamDestroyed ${e.stream.streamId}`);
  });
  session.on('sessionDisconnected', (e) => {
    log(`sessionDisconnected (${e.reason})`);
    streams.clear();
    basePublisher = null;
    setStatus('disconnected');
    $('connect').disabled = false;
    $('disconnect').disabled = true;
    $('controls').disabled = true;
  });

  try {
    await new Promise((resolve, reject) =>
      session.connect(token, (err) => (err ? reject(err) : resolve())),
    );
  } catch (err) {
    log(`connect failed: ${err.name}: ${err.message}`);
    setStatus('error');
    $('connect').disabled = false;
    return;
  }

  log(`connected to session ${sessionId}`);
  setStatus('connected');
  $('disconnect').disabled = false;
  $('controls').disabled = false;
};

$('disconnect').onclick = () => {
  stopRequested = true;
  session?.disconnect();
};

// --- base publisher (gives the session a stream to subscribe to) ----------

$('publish-base').onclick = async () => {
  if (basePublisher) {
    log('Base stream already published.');
    return;
  }
  $('publish-base').disabled = true;
  try {
    basePublisher = await initPublisher($('base-publisher'), 'base');
    await publish(basePublisher);
    streams.set(basePublisher.stream.streamId, basePublisher.stream);
    log(`base stream published ${basePublisher.stream.streamId}`);
  } catch (err) {
    log(`base publish failed: ${err.name}: ${err.message}`);
    basePublisher?.destroy();
    basePublisher = null;
    $('publish-base').disabled = false;
  }
};

function initPublisher(container, name) {
  return new Promise((resolve, reject) => {
    const publisher = OT.initPublisher(
      container,
      { insertMode: 'append', width: 160, height: 120, resolution: '320x240', name },
      (err) => (err ? reject(err) : resolve(publisher)),
    );
  });
}

function publish(publisher) {
  return new Promise((resolve, reject) =>
    session.publish(publisher, (err) => (err ? reject(err) : resolve())),
  );
}

function subscribe(stream, container) {
  return new Promise((resolve, reject) => {
    const subscriber = session.subscribe(
      stream,
      container,
      { insertMode: 'append', width: 160, height: 120 },
      (err) => (err ? reject(err) : resolve(subscriber)),
    );
  });
}

// --- churn loops ----------------------------------------------------------

$('run-resubs').onclick = async () => {
  const count = Number($('resub-count').value) || 0;
  const stream = pickStream();
  if (!stream) {
    log('No stream to subscribe to — publish the base stream or join from another tab.');
    return;
  }
  setRunning(true);
  log(`starting ${count} resubscribe cycles against stream ${stream.streamId}`);
  for (let i = 1; i <= count && !stopRequested; i++) {
    try {
      const subscriber = await subscribe(stream, $('subscribers'));
      await delay(holdMs());
      session.unsubscribe(subscriber);
      counters.resubs++;
      if (i % 10 === 0 || i === count) {
        log(`resubscribe cycle ${i}/${count} done`);
        updateStats();
      }
    } catch (err) {
      log(`resubscribe cycle ${i} failed: ${err.name}: ${err.message}`);
      break;
    }
  }
  if (stopRequested) log('resubscribe run stopped');
  setRunning(false);
};

$('run-pubs').onclick = async () => {
  const count = Number($('pub-count').value) || 0;
  setRunning(true);
  log(`starting ${count} publish cycles`);
  for (let i = 1; i <= count && !stopRequested; i++) {
    let publisher = null;
    try {
      publisher = await initPublisher($('publishers'), `cycle-${i}`);
      await publish(publisher);
      await delay(holdMs());
      session.unpublish(publisher);
      publisher.destroy();
      counters.pubs++;
      if (i % 10 === 0 || i === count) {
        log(`publish cycle ${i}/${count} done`);
        updateStats();
      }
    } catch (err) {
      log(`publish cycle ${i} failed: ${err.name}: ${err.message}`);
      publisher?.destroy();
      break;
    }
  }
  if (stopRequested) log('publish run stopped');
  setRunning(false);
};

$('stop').onclick = () => {
  stopRequested = true;
  $('stop').disabled = true;
};

log(`OpenTok client version: ${OT.version}`);
updateStats();
