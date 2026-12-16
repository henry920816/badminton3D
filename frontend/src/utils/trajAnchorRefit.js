/**
 * Pure helpers for the 3D physics refit (AnchorRefitPanel / Scene3D).
 *
 * Workflow: pick the frame range of one flight (between two hits; the hit
 * frames may be included) -> every 2D-reconstructed point in it is used
 * automatically -> optionally exclude bad points -> apply. Only frames inside
 * the range are rewritten; frames without 2D points are filled by the fit.
 * The start / end position can be pinned so the result passes through it.
 */

// Mirrors MIN_RANGE_FRAMES in backend/app/trajectory3d_refit.py.
export const MIN_RANGE_FRAMES = 4;

/** Sorted range, or null while either end is missing. */
export function normalizeRefitRange(startFrame, endFrame) {
  if (!Number.isInteger(startFrame) || !Number.isInteger(endFrame)) return null;
  return {
    startFrame: Math.min(startFrame, endFrame),
    endFrame: Math.max(startFrame, endFrame)
  };
}

export function isFrameInRange(range, frame) {
  return Boolean(range) && frame >= range.startFrame && frame <= range.endFrame;
}

/** Add or remove a frame from a sorted, de-duplicated frame list. */
export function toggleFrame(frames, frame) {
  const target = Number(frame);
  if (!Number.isInteger(target)) return frames || [];
  const list = frames || [];
  const next = list.includes(target) ? list.filter(item => item !== target) : [...list, target];
  return [...new Set(next)].sort((a, b) => a - b);
}

/** Drop frames that fall outside the range (e.g. after the range changed). */
export function framesInRange(frames, range) {
  if (!range) return [];
  return (frames || []).filter(frame => isFrameInRange(range, frame));
}

/** Why the range cannot be solved yet, or null when it can. */
export function refitSetupProblem(range) {
  if (!range) return '先設定範圍的起點與終點';
  if (range.endFrame - range.startFrame + 1 < MIN_RANGE_FRAMES) return `範圍至少要 ${MIN_RANGE_FRAMES} 幀`;
  return null;
}

export const PIN_SOURCES = ['pairwise', 'traj'];

const pinValue = value => PIN_SOURCES.includes(value) ? value : null;

export function buildRefitPayload({
  range,
  excludedFrames,
  pinStart,
  pinEnd,
  interiorPins = {},
  source,
  mode
}) {
  return {
    start_frame: range.startFrame,
    end_frame: range.endFrame,
    excluded_frames: framesInRange(excludedFrames, range),
    pin_start: pinValue(pinStart),
    pin_end: pinValue(pinEnd),
    ...(Object.keys(interiorPins).length ? {
      interior_pins: Object.entries(interiorPins)
        .map(([frame, source]) => ({frame: Number(frame), source: pinValue(source)}))
        .filter(pin => pin.source && pin.frame > range.startFrame && pin.frame < range.endFrame)
    } : {}),
    source: source === 'corrected' ? 'corrected' : 'original',
    mode
  };
}

/**
 * Keep a pin only while its end of the range stays on the same frame: a pin
 * is a statement about one specific frame.
 */
export function keepPinsForRange(previous, next) {
  const before = normalizeRefitRange(previous.startFrame, previous.endFrame);
  const after = normalizeRefitRange(next.startFrame, next.endFrame);
  return {
    pinStart: before && after && before.startFrame === after.startFrame ? previous.pinStart ?? null : null,
    pinEnd: before && after && before.endFrame === after.endFrame ? previous.pinEnd ?? null : null
  };
}

const isFinitePoint = point => point && [point.x, point.y, point.z].every(value => typeof value === 'number' && Number.isFinite(value));

/** The refit preview is one fitted flight: a single line through every frame. */
export function buildRefitPolyline(points) {
  const line = (points || []).filter(isFinitePoint).sort((a, b) => a.frame - b.frame);
  return line.length >= 2 ? [line] : [];
}
