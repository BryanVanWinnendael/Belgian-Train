import type {
  CompositionSummary,
  FeedMode,
  TrainSegment,
  TrainState,
  TrainView,
} from './types.js';

/**
 * Compact WebSocket wire format.
 *
 * Every repeated string lives in a growable dictionary; trains are numeric arrays that
 * reference dictionary slots. The dictionary is sent once on connect and only the new
 * entries are sent with later diffs, so a 1,000-train snapshot stays far below the
 * 100 KB gzip budget.
 */
export interface DictionaryDelta {
  start: number;
  strings: string[];
  compositionStart: number;
  compositions: CompositionSummary[];
}

/** fromStop, toStop, depMs, arrMs, approximate (0/1), lengthM. */
export type CompactSegment = [number, number, number, number, number, number];

/**
 * tripId, label, category, headsign, state, delaySec, cancelled, s0, s1, depMs, arrMs,
 * atStop, nextStop, speed, serviceDate, composition, lon, lat, bearing, segment, routeVersion.
 */
export type CompactTrain = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number | null,
  number | null,
  number | null,
  CompactSegment | null,
  number,
];

export const TRAIN_FIELDS = 21;

export interface CompactSnapshot {
  type: 'snapshot';
  serverNowMs: number;
  mode: FeedMode;
  dict: DictionaryDelta;
  trains: CompactTrain[];
}

export interface CompactDiff {
  type: 'diff';
  serverNowMs: number;
  upsert: CompactTrain[];
  remove: string[];
  dict?: DictionaryDelta;
  /**
   * Head positions for trains that moved since the previous tick, encoded as
   * [trainIdDictionaryIndex, lon, lat, bearing]. Kept out of `upsert` so a pure
   * clock advance is not a state change, but the map still gets fresh dots.
   */
  positions?: CompactPosition[];
}

/** train dictionary index, lon, lat, bearing. */
export type CompactPosition = [number, number, number, number];

export type CompactServerMessage = CompactSnapshot | CompactDiff;

const STATE_CODES: Record<TrainState, number> = { AT_STATION: 0, MOVING: 1, CANCELLED: 2 };
const STATE_NAMES: TrainState[] = ['AT_STATION', 'MOVING', 'CANCELLED'];

/** Builds the dictionary once per process and encodes views against it. */
export class TrainDictionaryBuilder {
  private readonly strings: string[] = [];
  private readonly stringIndex = new Map<string, number>();
  private readonly compositions: CompositionSummary[] = [];
  private readonly compositionIndex = new Map<string, number>();
  private sentStrings = 0;
  private sentCompositions = 0;

  string(value: string | null | undefined): number {
    if (value === null || value === undefined || value === '') return -1;
    const existing = this.stringIndex.get(value);
    if (existing !== undefined) return existing;
    const index = this.strings.length;
    this.strings.push(value);
    this.stringIndex.set(value, index);
    return index;
  }

  composition(value: CompositionSummary | null | undefined): number {
    if (!value) return -1;
    const key = JSON.stringify(value);
    const existing = this.compositionIndex.get(key);
    if (existing !== undefined) return existing;
    const index = this.compositions.length;
    this.compositions.push(value);
    this.compositionIndex.set(key, index);
    return index;
  }

  /** Dictionary slot for a train id that is already known. */
  index(value: string): number {
    return this.string(value);
  }

  encode(train: TrainView): CompactTrain {
    const segment: CompactSegment | null = train.segment
      ? [
          this.string(train.segment.fromStopId),
          this.string(train.segment.toStopId),
          train.segment.depMs,
          train.segment.arrMs,
          train.segment.approximate ? 1 : 0,
          Math.round(train.segment.lengthM),
        ]
      : null;
    return [
      this.string(train.tripId),
      this.string(train.label),
      this.string(train.category),
      this.string(train.headsign),
      STATE_CODES[train.state] ?? 1,
      train.delaySec,
      train.cancelled ? 1 : 0,
      // Doubles at full precision gzip badly; 1 m / ~1 m / 1° is plenty for estimates.
      Math.round(train.s0Meters),
      Math.round(train.s1Meters),
      train.depMs,
      train.arrMs,
      this.string(train.atStopId),
      this.string(train.nextStopId),
      train.speedKmh,
      this.string(train.serviceDate),
      this.composition(train.composition),
      train.lon === undefined ? null : Math.round(train.lon * 1e5) / 1e5,
      train.lat === undefined ? null : Math.round(train.lat * 1e5) / 1e5,
      train.bearing === undefined ? null : Math.round(train.bearing),
      segment,
      train.routeVersion ?? 0,
    ];
  }

  /** Full dictionary for a new connection. Call after encoding its snapshot trains. */
  full(): DictionaryDelta {
    return {
      start: 0,
      strings: this.strings,
      compositionStart: 0,
      compositions: this.compositions,
    };
  }

  /** Only entries added since the previous broadcast, or null when nothing is new. */
  delta(): DictionaryDelta | null {
    const strings = this.strings.slice(this.sentStrings);
    const compositions = this.compositions.slice(this.sentCompositions);
    if (strings.length === 0 && compositions.length === 0) return null;
    const delta: DictionaryDelta = {
      start: this.sentStrings,
      strings,
      compositionStart: this.sentCompositions,
      compositions,
    };
    this.sentStrings = this.strings.length;
    this.sentCompositions = this.compositions.length;
    return delta;
  }

  get size(): number {
    return this.strings.length + this.compositions.length;
  }
}

/** Decodes compact trains, keeping the dictionary that arrived with the snapshot/diffs. */
export class TrainDecoder {
  private strings: string[] = [];
  private compositions: CompositionSummary[] = [];

  applyDictionary(delta: DictionaryDelta | undefined): void {
    if (!delta) return;
    if (delta.start < 0 || delta.start > this.strings.length) {
      // A new connection starts with start=0; anything else means we lost the stream.
      this.strings = [];
      this.compositions = [];
    }
    this.strings.length = delta.start;
    this.strings.push(...delta.strings);
    this.compositions.length = delta.compositionStart;
    this.compositions.push(...delta.compositions);
  }

  private text(index: number): string {
    return index >= 0 ? (this.strings[index] ?? '') : '';
  }

  private segment(compact: CompactSegment | null): TrainSegment | null {
    if (!compact) return null;
    return {
      fromStopId: this.text(compact[0]),
      toStopId: this.text(compact[1]),
      depMs: compact[2],
      arrMs: compact[3],
      geomId: '',
      approximate: compact[4] === 1,
      lengthM: compact[5],
    };
  }

  decode(compact: CompactTrain): TrainView {
    const compositionIndex = compact[15];
    const view: TrainView = {
      id: this.text(compact[0]),
      tripId: this.text(compact[0]),
      label: this.text(compact[1]),
      category: this.text(compact[2]),
      headsign: this.text(compact[3]),
      state: STATE_NAMES[compact[4]] ?? 'MOVING',
      delaySec: compact[5],
      cancelled: compact[6] === 1,
      s0Meters: compact[7],
      s1Meters: compact[8],
      depMs: compact[9],
      arrMs: compact[10],
      atStopId: compact[11] >= 0 ? this.text(compact[11]) : null,
      nextStopId: compact[12] >= 0 ? this.text(compact[12]) : null,
      speedKmh: compact[13],
      serviceDate: this.text(compact[14]),
      composition: compositionIndex >= 0 ? (this.compositions[compositionIndex] ?? null) : null,
      updatedMs: 0,
      segment: this.segment(compact[19]),
      routeVersion: compact[20] ?? 0,
    };
    if (compact[16] !== null && compact[17] !== null) {
      view.lon = compact[16];
      view.lat = compact[17];
      view.bearing = compact[18] ?? 0;
    }
    return view;
  }

  /** Decodes one `positions` entry from a diff. */
  decodePosition(compact: CompactPosition): { id: string; lon: number; lat: number; bearing: number } {
    return { id: this.text(compact[0]), lon: compact[1], lat: compact[2], bearing: compact[3] };
  }
}

/** Round-trip helper used by the server tests and the browser client. */
export function decodeSnapshot(
  message: CompactSnapshot,
  decoder = new TrainDecoder(),
): { mode: FeedMode; nowMs: number; trains: TrainView[] } {
  decoder.applyDictionary(message.dict);
  return {
    mode: message.mode,
    nowMs: message.serverNowMs,
    trains: message.trains.map((train) => decoder.decode(train)),
  };
}

export function decodeDiff(
  message: CompactDiff,
  decoder = new TrainDecoder(),
): {
  nowMs: number;
  upsert: TrainView[];
  remove: string[];
  positions: Array<{ id: string; lon: number; lat: number; bearing: number }>;
} {
  decoder.applyDictionary(message.dict);
  return {
    nowMs: message.serverNowMs,
    upsert: message.upsert.map((train) => decoder.decode(train)),
    remove: message.remove,
    positions: (message.positions ?? []).map((position) => decoder.decodePosition(position)),
  };
}
