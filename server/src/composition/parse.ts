export interface CompositionUnit {
  lengthM: number;
  parentType: string;
  subType: string;
  tractionType: string;
  tractionPosition: number | null;
  materialNumber: string;
  materialSubTypeName: string;
}

export interface CompositionSegment {
  origin: string;
  destination: string;
  source: string;
  units: CompositionUnit[];
}

export interface ParsedComposition {
  segments: CompositionSegment[];
  /** Units of the first segment, used for rendering. */
  units: CompositionUnit[];
  source: string;
  totalLengthM: number;
}

type Json = Record<string, unknown>;

const asArray = (value: unknown): Json[] => {
  if (Array.isArray(value)) return value as Json[];
  if (value && typeof value === 'object') return [value as Json];
  return [];
};

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const number = (value: unknown): number | null => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const record = (value: unknown): Json => (value && typeof value === 'object' ? (value as Json) : {});

/** Parse the documented iRail composition response. Missing lengths use the conservative default. */
export function parseComposition(payload: unknown, defaultUnitLengthM = 26): ParsedComposition | null {
  const composition = record(record(payload).composition);
  const segmentsNode = record(composition.segments);
  const rawSegments = asArray(segmentsNode.segment);
  if (rawSegments.length === 0) return null;

  const segments: CompositionSegment[] = rawSegments.map((segment) => {
    const unitsNode = record(record(segment.composition).units);
    const units: CompositionUnit[] = asArray(unitsNode.unit).map((unit) => {
      const materialType = record(unit.materialType);
      return {
        lengthM: number(unit.lengthInMeter) ?? defaultUnitLengthM,
        parentType: text(materialType.parent_type),
        subType: text(materialType.sub_type),
        tractionType: text(unit.tractionType),
        tractionPosition: number(unit.tractionPosition),
        materialNumber: text(unit.materialNumber),
        materialSubTypeName: text(unit.materialSubTypeName),
      };
    });
    return {
      origin: text(record(segment.origin).name),
      destination: text(record(segment.destination).name),
      source: text(record(segment.composition).source),
      units,
    };
  });

  const first = segments[0];
  if (!first || first.units.length === 0) return null;
  return {
    segments,
    units: first.units,
    source: first.source,
    totalLengthM: first.units.reduce((sum, unit) => sum + unit.lengthM, 0),
  };
}

/**
 * iRail ids are the category plus the train number, without spaces.
 * `IC 3033` (the iRail short name used as label) → `IC3033`; vehicle ids
 * (`BE.NMBS.IC3033`) are already in that form.
 */
export function irailTrainId(label: string): string | null {
  const cleaned = label.trim().toUpperCase().replace(/^BE\.NMBS\./, '').replace(/\s+/g, '');
  if (!cleaned) return null;
  if (!/^[A-Z]{1,4}\d{1,6}$/.test(cleaned)) return null;
  return cleaned;
}
