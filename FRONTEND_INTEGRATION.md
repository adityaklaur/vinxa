# Frontend integration guide (for the Next.js teammate)

Everything audio and network related is already built. The UI only needs to call `start` / `stop` / `highlight` and render a snapshot.

## 1. Wire it in

Put the Next app in `apps/web` (the root `package.json` uses npm workspaces), then:

```bash
npm i @vinxa/audio-kit @vinxa/contracts -w apps/web      # workspace links
cp packages/audio-kit/public/pcm-worklet.js apps/web/public/worklets/pcm-worklet.js
```

```js
// apps/web/next.config.js
module.exports = { transpilePackages: ["@vinxa/audio-kit", "@vinxa/contracts"] };
```

`apps/web/.env.local`:
```
NEXT_PUBLIC_API_URL=http://localhost:8080
```

Run the API with `npm run dev:api`. No keys are needed: it uses mock speech-to-text, so you'll see a scripted conversation appear while you record.

## 2. Screen 2: live meeting

```tsx
"use client";
import { VinxaApi, formatOffset } from "@vinxa/audio-kit";
import { useVinxaRecording } from "@vinxa/audio-kit/react";

const api = new VinxaApi({ apiUrl: process.env.NEXT_PUBLIC_API_URL! });

export default function Recorder() {
  const { snapshot: s, start, stop, highlight } = useVinxaRecording(api);
  return (
    <>
      {/* start() MUST run directly inside the click handler (browser permission rule) */}
      <button onClick={() => start({ title: "Pricing sync", source: "tab+mic", consentConfirmed: true })}>Record</button>
      <button onClick={stop} disabled={s.phase !== "recording"}>Stop</button>
      <button onClick={() => highlight()}>Highlight</button>
      <p>{s.phase} · {formatOffset(s.elapsedMs)} · level {Math.round(s.level * 100)}% · {s.connection}</p>
      {s.error && <p role="alert">{s.error.message}</p>}
      {s.lines.map((l) => (
        <div key={l.id} style={{ opacity: l.final ? 1 : 0.5 }}>
          {formatOffset(l.startMs)} <b>{l.speaker}</b> {l.text}
        </div>
      ))}
      {s.phase === "ready" && <a href={`/meeting/${s.meetingId}`}>Open notes</a>}
    </>
  );
}
```

### `snapshot` fields

| field | use for |
|---|---|
| `phase` | `idle → starting → recording → stopping → processing → ready` (or `notes_failed` / `error`). Show "Finalizing transcript…" during `stopping` and "Generating notes…" during `processing`. |
| `lines` | Finalized lines plus at most one interim line (`final:false`, render it greyed out as a live draft) |
| `level` | 0..1, for the audio meter |
| `elapsedMs` | Recording timer |
| `connection` | `live` / `degraded` (frames dropped) / `closed`, for the ConnectionBanner |
| `error` | `{code, message}`. Codes: `permission_denied`, `no_tab_audio`, `cancelled`, `unsupported`, `no_microphone`, `tab_sharing_stopped`, `stt_error`, `socket_closed`, `start_failed` |
| `sttProvider` | `"mock"` or `"deepgram:nova-3"`. Show a small "MOCK" badge in mock mode so nobody mistakes it for live recognition. |
| `meetingId` | Use it to navigate to the notes page |

For source mode `tab` / `tab+mic`, tell the user: pick a **Chrome tab** (not a window) and tick **"Also share tab audio"**.

## 3. Screen 3: notes (`/meeting/[id]`)

```ts
const d = await api.getMeeting(id);  // { meeting, segments, notes, highlights, speakerNames }
```
- If `d.notes == null` or `d.meeting.status === "processing"`, poll every 1.5 s. This handles a page refresh.
- `notes.status === "failed"`: show the transcript and a **Retry** button that calls `api.retryNotes(id)`.
- `notes.status === "empty"`: show "No speech detected".
- Every item has `evidence: ["seg_0003"]`. `notes.evidenceIndex["seg_0003"]` gives `{startMs, speaker, excerpt}`, so render a clickable `[00:12]` that scrolls to that transcript line.
- Empty `decisions` / `actionItems` should show "None recorded." An action item with a null `owner` or `dueDate` should show "Unassigned" / no due date.
- Copy notes: `await api.markdown(id)`, then `navigator.clipboard.writeText(md)`.
- Share: `const s = await api.share(id)`, then show `location.origin + s.url` (it's `/s/<token>`).
- Rename speakers (P1): `api.renameSpeakers(id, {"Speaker 1": "Asha"})`. Display `speakerNames[line.speaker] ?? line.speaker`.
- Highlights: `d.highlights[].offsetMs`. Jump to the first segment with `startMs >= offsetMs - 2000`.

## 4. Screen 4: public share (`/s/[token]`)

```ts
const n = await api.publicNotes(token);   // throws status 404 for invalid / expired / revoked links
```
It returns `{title, startedAt, endedAt, durationMs, summary, decisions, actionItems, openQuestions, evidenceIndex}` and nothing else. No recording button. Add `<meta name="robots" content="noindex">`. Render all text as text, never with `dangerouslySetInnerHTML`.

`apps/api/public/share.html` is a working reference implementation.

## 5. Stretch endpoints (already live)

- `api.ask("what did we decide on pricing?")` returns `{answer, found, citations:[{meetingId, segmentId, title, startMs, speaker, excerpt}]}`. Needs an LLM key.
- `api.exportActions(id)` sends action items to the configured webhook (returns 501 if none is set).
- Meeting history: `api.listMeetings()`.
- Language: `start({..., language: "hi"})` or `"multi"`. Needs a real Deepgram key.

## 6. Types

All types come from `@vinxa/contracts`: `Meeting`, `MeetingDetail`, `Notes`, `PublicNotes`, `Segment`, `ServerMessage`, and so on.
