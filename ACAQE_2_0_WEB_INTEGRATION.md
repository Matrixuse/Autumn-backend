# ACAQE 2.0 Web Integration

## Scope and evidence

The React application is under `frontend/`. The repository does not contain the referenced `AUTUMN_FEATURE_WIRING_AUDIT_REPORT.md`, `ACAQE_2_0_ARCHITECTURE.md`, or `ACAQE_2_0_IMPLEMENTATION_REPORT.md`; a current wiring map was added at the repository root. `frontend/README.md` is the Vite template README, so the active code and local backend contract were inspected directly.

The recommendation service implementation is present in `jiosaavn-api-backend/` and returns `acaqe-v2`. Its deployment and live response were not verified in this work.

## Active playback architecture

- `frontend/src/App.jsx` mounts `PlayerProvider` above `AppRoutes`, so route changes do not remount the global provider.
- `frontend/src/context/PlayerContext.jsx` owns playback actions and the React queue mirror. `frontend/src/lib/audioEngine.js` owns the shared `HTMLAudioElement`, active queue/index, playback position, Media Session handlers, and queue persistence. There is one shared audio element, not one per player surface.
- `frontend/src/hooks/useUpNextQueue.js` exposes the provider queue. `KeepListening.jsx` and `MobilePlayerPage.jsx` render it through `SortableQueueList.jsx`; row actions pass the actual queue object to `playTrack`.
- `audioEngine.js` persists the active queue and position in browser storage. `playerQueueState.js` validates the queue schema before restoration. The root provider remains mounted across router navigation.
- The candidate-building functions in `frontend/src/utils/recommendationQueue.js` remain in the codebase and have unit tests, but repository search found no production call to `buildUpNextQueue`; `PlayerContext` uses the backend API client instead.

## Playback intent and queue mutations

`PlayerContext.playTrack(track, context)` distinguishes collection/direct playback from intelligent individual selections:

- `mode: 'collection'` and `mode: 'direct'` create a complete queue from the supplied collection, place the selected occurrence first, and do not call the recommendation endpoint. Album, playlist, and Liked Music flows supply the collection and selected index.
- An individual selection already in the active queue is resolved by `queueOccurrenceId` when available (otherwise by object identity). It updates the index and calls `enginePlayIndex` without requesting recommendations or changing queue membership/order.
- A new eligible individual selection starts a seed-only queue and calls `enginePlayIndex(0)` before awaiting recommendations. On a valid response, the same audio engine receives the expanded queue; the provider does not call `playIndex` again for the seed.
- Pause/resume, seek, next/previous, shuffle/repeat, drag reorder, and manual additions use existing engine/provider actions. They do not invoke `requestUpNextQueue`.
- Manual queue edits and reorder increment the internal `queueMutationRevisionRef`. If it changes while generation is pending, the response is appended to the current queue only if the selected seed occurrence still exists; existing song IDs are not duplicated. A superseding generation or account change aborts the old request.

Occurrence IDs are assigned to generated seeds/recommendations and collection entries. The app does not expose a formal queue session ID or public content revision; it uses generation IDs, occurrence IDs, and internal mutation counters.

## Verified backend contract

The local Hono controller at `jiosaavn-api-backend/src/modules/recommendations/controllers/recommendation.controller.ts` implements authenticated `POST /api/recommendations/up-next`. The frontend calls the relative `/recommendations/up-next` path through `frontend/src/api/axiosInstance.js`, which supplies the configured base URL, session token, and credential behavior. No second frontend API base URL or secret was added.

The controller accepts `seedSong`, `source`, `targetCount`, `collection`, `selectedIndex`, `events`, `history`, and `likedSongs`. The intelligent frontend flow sends only the applicable seed/source/target and bounded event/history/liked-song context. Its source values are restricted to `UP_NEXT_SOURCES` in `frontend/src/api/recommendations.js`. Existing collection playback remains local and does not send a recommendation request.

The implemented backend returns `{ success: true, data }`; intelligent `data` contains `mode`, `requestId`, `seedSongId`, `source`, `version`, `generatedAt`, ordered `songs`, and diagnostics including `seedLanguage`. The local service reports `version: 'acaqe-v2'` and returns the seed at index zero. These facts come from workspace source and controller tests, not a live deployment.

## Response validation

The API client validates success, intelligent mode, matching seed identity, matching source, a nonempty song list, and the seed at position zero. It takes language from verified backend diagnostics first, then the returned seed metadata, then the selected seed metadata. Contradictory verified seed metadata rejects the response. Recommendations require unique IDs, title/artist metadata, and a verified language equal to the seed language; backend order is retained. The client does not infer a language from title or artist and does not fill gaps from another endpoint or local history.

`complete` is true only when the backend returned exactly the target count and every entry survived uniqueness and language validation. Missing stream URLs may be resolved through the existing authenticated song-detail endpoint; unresolved entries are omitted, so the resulting queue remains incomplete. The frontend does not manufacture replacement songs or truncate explicit collections/manual queues to 50.

## Listening context and events

The existing player records backend-supported event types in `PlayerContext` and persists them through `POST /recommendations/events`. The fresh queue request now also sends the current bounded recommendation events, listening history, and liked songs through the same authenticated client. The backend event model is the authority for supported event names. `meaningful_progress` is generated from actual audio time updates; `frontend/src/utils/listeningProgress.js` keeps the seek guard active until audio advances more than 0.5 seconds past the seek target. This has unit coverage, but no live personalized response comparison was run.

## Lifecycle, persistence, and handoff

Generation uses an `AbortController`, a monotonically increasing request token, current account identity, current seed ID, and the internal queue mutation revision. Current-queue selection does not generate. The provider and audio engine are mounted above routes and storage restoration requires the current queue schema. Continue Anywhere flows call the provider's transfer preparation methods, which invalidate pending recommendation requests and restore the transferred queue/index/position without requesting a new queue. Cross-platform handoff was not exercised.

`AutumnQueueEngine` diagnostics include track identifiers and language counts and are now emitted only in Vite development builds.

The engine advances within its active queue when existing autoplay is enabled. No backend continuation callback is registered in the current provider/audio-engine configuration; once the queue is exhausted, no ACAQE continuation batch is requested. This task did not add autoplay behavior.

## Files changed

- `frontend/src/api/recommendations.js`: bounded backend context request and response language validation.
- `frontend/src/api/recommendations.test.js`: request, completeness, language, ordering, and metadata tests.
- `frontend/src/context/PlayerContext.jsx`: passes existing account-scoped listening context to the backend.
- `frontend/src/utils/recommendationQueue.test.js`: duplicate occurrence selection coverage.
- `frontend/src/utils/listeningProgress.js` and `frontend/src/utils/listeningProgress.test.js`: avoid recording seek jumps as listening progress.
- `frontend/src/pages/MobilePlayerPage.jsx`: active UP NEXT indicator follows the occurrence index when duplicate song IDs exist.
- `AUTUMN_FEATURE_WIRING.md`: active production wiring map; added because no prior wiring document exists.
- `ACAQE_2_0_WEB_IMPLEMENTATION_REPORT.md`: evidence and remaining verification gaps.

No player UI, Android code, unrelated recommendation sections, backend source, authentication configuration, or deployment settings were changed.