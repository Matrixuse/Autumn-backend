# Autumn Feature Wiring

This map describes the active frontend execution paths found in the repository. It replaces no prior document; the previously referenced wiring and ACAQE audit documents were not present in the workspace.

## Application and playback owner

`frontend/src/main.jsx` mounts `App`; `frontend/src/App.jsx` mounts `BrowserRouter`, then `PlayerProvider`, `AuthProvider`, `ConnectProvider`, and `AppRoutes`. The player provider is above route rendering.

`frontend/src/lib/audioEngine.js` creates one module-level `HTMLAudioElement` and owns its queue, current index, source, seek position, playback, persistence, and Media Session handlers. `frontend/src/context/PlayerContext.jsx` exposes the player actions and React state mirror. `frontend/src/hooks/useUpNextQueue.js` reads the same provider queue.

`KeepListening.jsx` highlights its active queue row by index. `MobilePlayerPage.jsx` uses that same index for its playing overlay, so duplicate song IDs do not mark multiple queue occurrences as active.

## Playback intents

| User action | Active path | Queue/recommendation effect |
|---|---|---|
| Fresh individual song | Section/card/search handler → `playTrack(song, context)` → `resolveQueueSelection` | If the occurrence is absent, starts a seed queue and calls the backend UP NEXT endpoint |
| Existing UP NEXT occurrence | `KeepListening.jsx` or `MobilePlayerPage.jsx` row → `playTrack(queueEntry)` | Resolves by occurrence ID (or object identity), sets current index, plays that index; no recommendation request |
| Album/playlist/Liked Music selection | Page passes `mode: 'collection'`, full collection, and selected index | Reorders selected occurrence first, preserves every remaining occurrence and does not invoke intelligent generation |
| Play all/direct collection | `SectionPlayAllButton` or page action passes `mode: 'direct'` and collection | Uses complete supplied collection, no intelligent request |
| Play Next/Add to Queue | Context menu → provider queue mutation | Explicit manual queue mutation; no recommendation request |
| Reorder | `SortableQueueList` → `reorderQueue(fromIndex, toIndex)` | Reorders provider/engine queue and preserves current occurrence identity |
| Next/Previous/Pause/Resume/Seek | Player controls → provider/audio engine | Operates on existing audio element and queue; no recommendation request |
| Continue Anywhere restore | `ConnectContext` → provider transfer methods | Invalidates pending generation and applies transferred state; no new generation |

## Centralized recommendation route

`PlayerContext.buildQueueForSelection` calls `requestUpNextQueue` in `frontend/src/api/recommendations.js`. The API client uses `frontend/src/api/axiosInstance.js` for the established base URL and account authentication. It sends `seedSong`, an allowlisted `source`, `targetCount: 50`, and bounded supported `events`, `history`, and `likedSongs` values.

The API client verifies the response envelope, mode, source, seed identity/position, and verified same-language metadata. It preserves backend ordering and rejects duplicate, incomplete-metadata, unknown-language, or cross-language recommendation entries. It never supplements an invalid or short response from another recommendation source. Incomplete queues remain incomplete.

The local backend controller in `jiosaavn-api-backend/src/modules/recommendations/controllers/recommendation.controller.ts` authenticates the request and invokes the service. The local service implementation returns `acaqe-v2`; deployment status is not inferred from that source.

## Async protection and telemetry

`PlayerContext` assigns local generation IDs, aborts superseded requests, checks account and current seed identity before accepting responses, and compares an internal queue mutation counter before applying results. If the queue changes during generation, it retains the active entries and only appends unseen recommendation IDs when the seed occurrence remains present.

`AutumnQueueEngine` logs generation diagnostics only in development builds because those records include track IDs and language counts.

Listening events are created in `PlayerContext`, persisted through `/recommendations/events`, and also passed with bounded history/liked-song context on the next fresh generation. The event schema is defined by the backend recommendation event model. Track progress is based on audio time updates; `listeningProgress.js` prevents seek jumps from clearing the telemetry guard until playback advances beyond the seek target.

## Queue restoration and known gaps

The audio engine persists queue and position under its existing browser-storage keys and validates schema version through `frontend/src/utils/playerQueueState.js`. Route changes do not initialize the queue from page section data. The provider uses occurrence IDs and internal counters, but no public queue session ID/content revision is currently exposed.

The engine's existing autoplay advances within its current queue. No backend continuation request callback is wired. Live authenticated API behavior, active browser queue navigation, pause-position runtime tests, Android handoff, and cross-device tests have not been performed; see `ACAQE_2_0_WEB_IMPLEMENTATION_REPORT.md` for statuses.