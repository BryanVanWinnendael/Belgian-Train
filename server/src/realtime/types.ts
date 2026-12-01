export type ScheduleRelationship = 'SCHEDULED' | 'ADDED' | 'UNSCHEDULED' | 'CANCELED' | 'REPLACEMENT';
export type StopRelationship = 'SCHEDULED' | 'SKIPPED' | 'NO_DATA';

export interface TimeEventInput {
  /** Epoch seconds from GTFS-RT, or a delay in seconds from schedule. */
  time?: number;
  delay?: number;
}

export interface StopUpdateInput {
  stopSequence?: number;
  stopId?: string;
  scheduleRelationship?: StopRelationship;
  arrival?: TimeEventInput;
  departure?: TimeEventInput;
}

export interface TripUpdateInput {
  tripId: string;
  startDate?: string;
  scheduleRelationship?: ScheduleRelationship;
  stopUpdates: StopUpdateInput[];
}

/** A decoded realtime feed, independent of protobuf/JSON transport. */
export interface RtFeedData {
  fetchedAtMs: number;
  trips: Map<string, TripUpdateInput>;
  unmatched: number;
  added: number;
}
