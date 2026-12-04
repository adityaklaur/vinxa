import type {
  Meeting,
  MeetingDetail,
  MeetingNotes,
  ServerEvent,
  TranscriptSegment,
} from "./types";

/**
 * Demo mode: local fixtures shaped EXACTLY like the real API and gateway
 * responses, so the whole product flow runs end to end in the browser
 * with no backend. The UI labels this data as demo data.
 *
 * The demo conversation follows the blueprint's jury script: two people,
 * pricing decision, one action item. Segment ids (seg_01 …) are the same
 * ids the notes evidence cites.
 */

export interface ScriptLine {
  startMs: number;
  endMs: number;
  speaker: number;
  text: string;
}

export const DEMO_SCRIPT: ScriptLine[] = [
  { startMs: 2000, endMs: 5200, speaker: 0, text: "Let's finalize the pricing for the launch." },
  { startMs: 6000, endMs: 9800, speaker: 1, text: "We decided to keep pricing at ₹999." },
  { startMs: 10600, endMs: 14200, speaker: 0, text: "Who will update the pricing sheet?" },
  { startMs: 15000, endMs: 18600, speaker: 1, text: "I will update it tomorrow, by Monday." },
  { startMs: 19400, endMs: 22800, speaker: 0, text: "And the onboarding email — is that ready?" },
  { startMs: 23600, endMs: 27200, speaker: 1, text: "The draft is ready. I'll send it after the call." },
  { startMs: 28000, endMs: 31400, speaker: 0, text: "Good. Let's ship the update on Friday." },
];

export function demoSegmentId(index: number): string {
  return `seg_${String(index + 1).padStart(2, "0")}`;
}

export function scriptToSegments(script: ScriptLine[]): TranscriptSegment[] {
  return script.map((line, i) => ({
    id: demoSegmentId(i),
    startMs: line.startMs,
    endMs: line.endMs,
    speaker: line.speaker,
    text: line.text,
  }));
}

export const DEMO_NOTES: MeetingNotes = {
  summary: [
    {
      text: "The team reviewed launch pricing and agreed to keep it at ₹999.",
      evidence: ["seg_02"],
    },
    {
      text: "The pricing sheet update and the onboarding email were discussed.",
      evidence: ["seg_03", "seg_05"],
    },
  ],
  decisions: [
    { text: "Keep the current pricing tier at ₹999.", evidence: ["seg_02"] },
    { text: "Ship the update on Friday.", evidence: ["seg_07"] },
  ],
  actionItems: [
    {
      task: "Update the pricing sheet",
      owner: "Speaker 2",
      dueDate: "Monday",
      evidence: ["seg_04"],
    },
    {
      task: "Send the onboarding email after the call",
      owner: "Speaker 2",
      dueDate: null,
      evidence: ["seg_06"],
    },
  ],
  openQuestions: [],
};

function pastMeeting(
  id: string,
  title: string,
  startedAt: string,
  durationMs: number,
  sourceMode: Meeting["sourceMode"],
  script: ScriptLine[],
  notes: MeetingNotes,
): MeetingDetail {
  return {
    id,
    title,
    sourceMode,
    status: "ready",
    startedAt,
    endedAt: new Date(new Date(startedAt).getTime() + durationMs).toISOString(),
    transcriptVersion: 1,
    incomplete: false,
    durationMs,
    segments: scriptToSegments(script),
    notes,
    notesStatus: "ready",
  };
}

export const PAST_MEETINGS: MeetingDetail[] = [
  pastMeeting(
    "m_past_pricing",
    "Pricing follow-up",
    new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    8 * 60 * 1000,
    "tab+mic",
    [
      { startMs: 1000, endMs: 4200, speaker: 0, text: "The ₹999 price went live this morning." },
      { startMs: 5000, endMs: 8800, speaker: 1, text: "Support tickets are down since the change." },
      { startMs: 9600, endMs: 13000, speaker: 0, text: "Let's keep it and review again next week." },
    ],
    {
      summary: [
        { text: "The ₹999 price is live and support tickets are down.", evidence: ["seg_01", "seg_02"] },
      ],
      decisions: [{ text: "Keep the ₹999 price and review again next week.", evidence: ["seg_03"] }],
      actionItems: [],
      openQuestions: [],
    },
  ),
  pastMeeting(
    "m_past_onboarding",
    "Onboarding sync",
    new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
    12 * 60 * 1000,
    "mic",
    [
      { startMs: 1000, endMs: 4600, speaker: 0, text: "The new onboarding email goes out tomorrow." },
      { startMs: 5400, endMs: 9200, speaker: 1, text: "I will check the links before we send it." },
      { startMs: 10000, endMs: 13400, speaker: 0, text: "Let's also update the welcome guide." },
    ],
    {
      summary: [
        { text: "The onboarding email is scheduled for tomorrow.", evidence: ["seg_01"] },
      ],
      decisions: [],
      actionItems: [
        { task: "Check the links in the onboarding email", owner: "Speaker 2", dueDate: null, evidence: ["seg_02"] },
        { task: "Update the welcome guide", owner: null, dueDate: null, evidence: ["seg_03"] },
      ],
      openQuestions: [],
    },
  ),
];

export const DEMO_SHARE_TOKEN = "demo-share-token";

/**
 * Simulated gateway session. Emits ServerEvents shaped exactly like the
 * real gateway: a `ready` event, then word-by-word `interim` transcript
 * events, a `final` event per line, and `stopped` on stop. Frames sent
 * to it are ignored — there is no microphone in demo mode.
 */
export class MockSession {
  private timers: ReturnType<typeof setTimeout>[] = [];
  private lineIndex = 0;
  private finalizedUpTo = -1;
  private stopped = false;
  private levelTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly script: ScriptLine[],
    private readonly onEvent: (event: ServerEvent) => void,
    private readonly onLevel: (level: number) => void,
  ) {}

  start(): void {
    this.onEvent({ type: "ready" });
    this.scheduleLine(0);
    const tickLevel = () => {
      if (this.stopped) return;
      const level =
        0.25 + 0.25 * Math.abs(Math.sin(Date.now() / 300)) + Math.random() * 0.12;
      this.onLevel(Math.min(1, level));
      this.levelTimer = setTimeout(tickLevel, 150);
    };
    tickLevel();
  }

  private scheduleLine(index: number): void {
    if (index >= this.script.length || this.stopped) return;
    const line = this.script[index];
    const words = line.text.split(" ");
    words.forEach((_, wordIndex) => {
      this.timers.push(
        setTimeout(() => {
          if (this.stopped) return;
          this.onEvent({
            type: "transcript",
            kind: "interim",
            segmentId: demoSegmentId(index),
            startMs: line.startMs,
            endMs: line.endMs,
            speaker: line.speaker,
            text: words.slice(0, wordIndex + 1).join(" "),
          });
        }, wordIndex * 220),
      );
    });
    this.timers.push(
      setTimeout(() => {
        if (this.stopped) return;
        this.finalizedUpTo = index;
        this.onEvent({
          type: "transcript",
          kind: "final",
          segmentId: demoSegmentId(index),
          startMs: line.startMs,
          endMs: line.endMs,
          speaker: line.speaker,
          text: line.text,
        });
        this.lineIndex = index + 1;
        this.scheduleLine(index + 1);
      }, words.length * 220 + 500),
    );
  }

  /** Finalize the current line (no missing last sentence), then stop. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.timers.forEach((t) => clearTimeout(t));
    this.timers = [];
    if (this.levelTimer) clearTimeout(this.levelTimer);
    const current = this.script[this.lineIndex];
    if (current && this.finalizedUpTo < this.lineIndex) {
      this.onEvent({
        type: "transcript",
        kind: "final",
        segmentId: demoSegmentId(this.lineIndex),
        startMs: current.startMs,
        endMs: current.endMs,
        speaker: current.speaker,
        text: current.text,
      });
    }
    setTimeout(() => {
      this.onEvent({ type: "stopped", transcriptComplete: true });
    }, 600);
  }

  destroy(): void {
    this.stopped = true;
    this.timers.forEach((t) => clearTimeout(t));
    this.timers = [];
    if (this.levelTimer) clearTimeout(this.levelTimer);
  }
}
