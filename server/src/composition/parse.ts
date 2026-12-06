import { endCabKinds, type UnitKind } from '@belgiantrain/shared';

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

/**
 * Typical unit lengths over buffers, by material family (first match wins). iRail often sends
 * `lengthInMeter: "0"`, which used to make every real train 0 m long and never drawn as cars.
 */
const TYPE_LENGTHS_M: Array<[RegExp, number]> = [
  [/^HL[ED]/, 19], // locomotives (HLE18/19/13/27/21, HLD77)
  [/^M6/, 26.8],
  [/^M7/, 26.5],
  [/^(I1[01]|I6|M4)/, 26.4],
  [/^AM08/, 27.1], // Desiro ML, 81.4 m per 3-car set
  [/^AM96/, 26.5],
  [/^AM8[06]/, 25.6], // Break / Sprinter
  [/^AM[67]/, 23.4], // classic 2- and 4-car sets
  [/^AR41/, 25.6],
];

function unitLength(raw: number | null, parentType: string, fallback: number): number {
  if (raw !== null && raw > 0) return raw;
  return TYPE_LENGTHS_M.find(([pattern]) => pattern.test(parentType))?.[1] ?? fallback;
}

const isLoco = (unit: CompositionUnit): boolean => /^HL[EDR]/.test(unit.parentType);
const isMultipleUnit = (unit: CompositionUnit): boolean => /^(AM|AR|MR)/.test(unit.parentType);

const isControlCar = (unit: CompositionUnit): boolean => !isMultipleUnit(unit) && /X/.test(unit.subType);

/**
 * Body shape per unit. Locomotives are `loco`.
 *
 * Multiple-unit sets (AM/AR/MR) have a cab at each set end. iRail lists a set's cars by letter in
 * either direction (`a,b,c` or `c,b,a`), so a set is a run whose letters step by one in a single
 * direction: `c,b,a,a,b,c` is two sets, `a,b,b,a` two 2-car sets.
 *
 * Hauled stock has cabs only on control cars (`X` in the sub type: M6 BXCT, M7 BMX/BDXH). Their nose
 * points at the neighbour that ends a rake (train end, locomotive, another control car or other
 * stock), so two rakes coupled cab-to-cab get noses facing each other. Without types, the train
 * ends get cabs.
 */
export function unitKinds(units: CompositionUnit[]): UnitKind[] {
  if (units.every((unit) => !unit.parentType)) return endCabKinds(units.length);
  const letter = (unit: CompositionUnit): number => unit.subType.toLowerCase().charCodeAt(0);
  const kinds: UnitKind[] = units.map((unit) => (isLoco(unit) ? 'loco' : 'coach'));

  // Multiple units: split each run of one material into sets, then mark the set ends.
  let start = 0;
  let step = 0;
  const closeSet = (end: number): void => {
    if (!isMultipleUnit(units[start]!)) return;
    kinds[start] = 'cabFront';
    if (end > start) kinds[end] = 'cabRear';
  };
  for (let i = 1; i <= units.length; i += 1) {
    const prev = units[i - 1]!;
    const unit = units[i];
    const delta = unit ? letter(unit) - letter(prev) : 0;
    const continues =
      unit !== undefined &&
      isMultipleUnit(unit) &&
      unit.parentType === prev.parentType &&
      // No letters: keep the run as one set.
      (!unit.subType || !prev.subType || (Math.abs(delta) === 1 && (step === 0 || delta === step)));
    if (continues) {
      step = delta;
      continue;
    }
    closeSet(i - 1);
    start = i;
    step = 0;
  }

  // Control cars of hauled stock.
  const endsRake = (j: number): boolean => {
    const unit = units[j];
    return !unit || isLoco(unit) || isControlCar(unit) || isMultipleUnit(unit);
  };
  units.forEach((unit, i) => {
    if (!isControlCar(unit)) return;
    if (endsRake(i - 1) || units[i - 1]!.parentType !== unit.parentType) kinds[i] = 'cabFront';
    else if (endsRake(i + 1) || units[i + 1]!.parentType !== unit.parentType) kinds[i] = 'cabRear';
    else kinds[i] = i < units.length / 2 ? 'cabFront' : 'cabRear';
  });
  return kinds;
}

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
        lengthM: unitLength(number(unit.lengthInMeter), text(materialType.parent_type), defaultUnitLengthM),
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
