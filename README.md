# TokBox memory leak repro — subscribe/publish churn

Minimal Vite + `@opentok/client` app to reproduce memory growth when repeatedly
subscribing/unsubscribing and publishing/unpublishing in a single session.

## Run

```sh
npm install
npm run dev
```

Open the printed URL in Chrome (the heap readout uses `performance.memory`,
which is Chrome-only).

## Usage

1. Enter your TokBox/Vonage **API key**, **session ID**, and **token**
   (generate them in the Vonage Video API dashboard or via the playground).
   They are saved to `localStorage` for the next run.
2. **Connect**.
3. Click **Publish base stream** — this gives the session a stream the
   resubscribe loop can target (or join the same session from another tab and
   publish there instead).
4. Set a cycle count and run either loop:
   - **Run resubscribes** — N × (`session.subscribe` → hold → `session.unsubscribe`)
     against the first available stream.
   - **Run publishes** — N × (`OT.initPublisher` → `session.publish` → hold →
     `session.unpublish` → `publisher.destroy()`).
   - **Hold per cycle (ms)** controls how long each subscriber/publisher stays
     alive before teardown.
5. Watch the `heap:` line and the cycle counters. **Stop** aborts a running loop
   after the current cycle.

## The leak (verified in `@opentok/client@2.34.2`)

The SDK leaks one connected `MediaStreamAudioSourceNode` + `AnalyserNode` pair
per subscribe/unsubscribe and per publish/unpublish cycle. Verified by reading
the installed `node_modules/@opentok/client/dist/js/opentok.js` (2.34.2); line
numbers below refer to that file.

All audio-level sampling runs on a **module-level singleton `AudioContext`**
(line 16285) that is lazily created and never closed. Every
`WebAudioAudioLevelSampler` (line 16333) creates an `AnalyserNode` and a
`MediaStreamAudioSourceNode` on that shared context and connects them
(`_initAudioAnalyser`, line 16341). While connected to a live `MediaStream`,
Chrome treats these nodes as "pending activities" — they are not GC-able even
with no JS references. Orphaned pairs accumulate on the singleton context until
the audio rendering thread degrades (the "robotic voice" symptom) and heap
grows without bound.

Two teardown paths drop samplers without destroying them:

1. **Video element wrapper — hits both publishers and subscribers.**
   `NativeVideoElementWrapper.bindToStream` creates a sampler whenever the
   stream has audio tracks (`_createAudioLevelSampler`, line 39252), but
   `_removeAudioLevelSampler` (line 39266) — called from `unbindStream`
   (line 39534) during widget teardown — just `delete`s the
   `_audioContext`/`_audioLevelSampler` references **without calling
   `sampler.destroy()`**, leaving the source→analyser pair connected forever.
   `refreshTracks` (line 39593) goes through the same non-destroying removal,
   so each track refresh (e.g. `cycleVideo`) leaks another pair.

2. **Subscriber audio-level behaviour.** The subscriber creates its own
   sampler via `audioLevelSamplerFactory` (line 89155), which returns a
   WebAudio sampler on all mainstream browsers (`hasRemoteStreamsWithWebAudio`,
   line 55460, includes Chrome/Firefox/Safari/Edge). The wrapping behaviour's
   `destroy()` (line 89105) — the only place `audioLevelSampler.destroy()` is
   called — is invoked **only** when a *new* sampler replaces it on
   renegotiation (line 51580). The subscriber's `_destroy` (line 51821) tears
   down the quality watcher, chrome, widget view, and network checker but never
   touches `_audioLevelBehaviour`; its `SUBSCRIBER_DESTROYED` listener
   (line 89078) only stops the sampling loop, not the sampler.

Additionally, even `WebAudioAudioLevelSampler.destroy()` (line 16356) is
incomplete — it disconnects the source from the analyser but keeps both node
references and never disconnects the analyser — though calling it would at
least make the nodes collectable.

Expected repro signature with this app: run a few hundred resubscribe or
publish cycles, force GC, and diff heap snapshots — you should see
`MediaStreamAudioSourceNode` and `AnalyserNode` counts grow by ~1 per cycle,
retained via the singleton `AudioContext`.

## Measuring the leak

- The in-page heap line is a coarse signal; for real measurements use Chrome
  DevTools → **Memory**: take a heap snapshot before a run, run a few hundred
  cycles, force GC (trash-can icon), snapshot again, and diff (look for retained
  `Subscriber`/`Publisher`/`MediaStream`/`RTCPeerConnection` objects).
- `chrome://webrtc-internals` shows whether peer connections are actually
  closed after each cycle.
- Launch Chrome with `--enable-precise-memory-info` to make
  `performance.memory` update precisely instead of in coarse buckets.
