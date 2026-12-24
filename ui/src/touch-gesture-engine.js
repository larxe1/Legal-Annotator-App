// Pure, DOM-free touch gesture state machine for scroll-safe finger highlighting.

export const FINGER_MODES = Object.freeze({
  HOLD: 'hold',
  HORIZONTAL: 'horizontal',
  OFF: 'off',
});

export const DEFAULT_FINGER_POLICY = FINGER_MODES.HOLD;
export const HOLD_DELAY_MS = 240;
export const HOLD_MAX_JITTER_PX = 10;
export const SCROLL_CANCEL_DELTA_PX = 2;
export const SCROLL_COOLDOWN_MS = 280;
export const STYLUS_SUPPRESS_MS = 600000;
export const HORIZ_MIN_DIST_PX = 12;
export const HORIZ_RATIO = 2.2;
export const FINGER_COMMIT_MIN_MOVE_PX = 10;

const NATIVE_SCROLL_HIJACK_DELTA_PX = 8;

function isValidPolicy(value) {
  return (
    value === FINGER_MODES.HOLD ||
    value === FINGER_MODES.HORIZONTAL ||
    value === FINGER_MODES.OFF
  );
}

function getScrollDelta(gesture, scrollTop, scrollLeft) {
  const top = scrollTop ?? gesture.scrollTop0;
  const left = scrollLeft ?? gesture.scrollLeft0;
  return Math.max(
    Math.abs(top - gesture.scrollTop0),
    Math.abs(left - gesture.scrollLeft0)
  );
}

export function normalizeFingerPolicy(storedFingerVal, storedPolicyVal) {
  if (storedFingerVal === '0') return FINGER_MODES.OFF;
  if (isValidPolicy(storedPolicyVal)) return storedPolicyVal;
  return DEFAULT_FINGER_POLICY;
}

export function createFingerGestureState({
  pointerId,
  x,
  y,
  t0,
  scrollTop = 0,
  scrollLeft = 0,
  policy = DEFAULT_FINGER_POLICY,
  lastScrollTs = 0,
  lastStylusTs = 0,
  now = t0,
  canScrollX = false,
} = {}) {
  const resolvedPolicy = isValidPolicy(policy) ? policy : DEFAULT_FINGER_POLICY;
  const base = {
    state: 'pending',
    reason: null,
    pointerId,
    x0: x,
    y0: y,
    curX: x,
    curY: y,
    t0,
    scrollTop0: scrollTop,
    scrollLeft0: scrollLeft,
    maxMove: 0,
    lockX: null,
    lockY: null,
    postLockMaxMove: 0,
    policy: resolvedPolicy,
    canScrollX: Boolean(canScrollX),
  };

  if (resolvedPolicy === FINGER_MODES.OFF) {
    return { ...base, state: 'scroll', reason: 'policy-off' };
  }
  if (lastStylusTs > 0 && now - lastStylusTs < STYLUS_SUPPRESS_MS) {
    return { ...base, state: 'scroll', reason: 'stylus-active' };
  }
  if (lastScrollTs > 0 && now - lastScrollTs < SCROLL_COOLDOWN_MS) {
    return { ...base, state: 'scroll', reason: 'scroll-cooldown' };
  }
  return base;
}

export function evaluateFingerHoldTimer(
  gesture,
  { now, scrollTop, scrollLeft, touchCount = 1 } = {}
) {
  if (!gesture || gesture.state !== 'pending') return gesture;
  if (touchCount > 1) {
    return { ...gesture, state: 'scroll', reason: 'multi-touch' };
  }
  if (getScrollDelta(gesture, scrollTop, scrollLeft) > SCROLL_CANCEL_DELTA_PX) {
    return { ...gesture, state: 'scroll', reason: 'scrolled' };
  }
  if (gesture.maxMove >= HOLD_MAX_JITTER_PX) {
    return { ...gesture, state: 'scroll', reason: 'moved-before-hold' };
  }
  if (now - gesture.t0 >= HOLD_DELAY_MS) {
    return {
      ...gesture,
      state: 'highlight',
      reason: 'hold-lock',
      lockX: gesture.curX,
      lockY: gesture.curY,
      postLockMaxMove: 0,
    };
  }
  return gesture;
}

export function evaluateFingerMove(
  gesture,
  { x, y, now, scrollTop, scrollLeft, touchCount = 1, cancelable = true } = {}
) {
  if (!gesture || gesture.state === 'scroll') return gesture;

  const dx = x - gesture.x0;
  const dy = y - gesture.y0;
  const dist = Math.hypot(dx, dy);
  const maxMove = Math.max(gesture.maxMove, dist);
  const sDelta = getScrollDelta(gesture, scrollTop, scrollLeft);

  if (touchCount > 1) {
    return { ...gesture, curX: x, curY: y, maxMove, state: 'scroll', reason: 'multi-touch' };
  }

  if (gesture.state === 'pending') {
    if (cancelable === false) {
      return { ...gesture, curX: x, curY: y, maxMove, state: 'scroll', reason: 'non-cancelable' };
    }
    if (sDelta > SCROLL_CANCEL_DELTA_PX) {
      return { ...gesture, curX: x, curY: y, maxMove, state: 'scroll', reason: 'scrolled' };
    }
    if (gesture.policy === FINGER_MODES.OFF) {
      return { ...gesture, curX: x, curY: y, maxMove, state: 'scroll', reason: 'policy-off' };
    }

    if (gesture.policy === FINGER_MODES.HOLD) {
      if (dist >= HOLD_MAX_JITTER_PX) {
        return {
          ...gesture,
          curX: x,
          curY: y,
          maxMove,
          state: 'scroll',
          reason: 'drag-before-hold',
        };
      }
      if (maxMove < HOLD_MAX_JITTER_PX && now - gesture.t0 >= HOLD_DELAY_MS) {
        return {
          ...gesture,
          curX: x,
          curY: y,
          maxMove,
          state: 'highlight',
          reason: 'hold-lock',
          lockX: x,
          lockY: y,
          postLockMaxMove: 0,
        };
      }
      return { ...gesture, curX: x, curY: y, maxMove };
    }

    // HORIZONTAL policy: hold still locks highlight, or a clear horizontal drag
    // (when container cannot scroll horizontally) locks immediately.
    if (maxMove < HOLD_MAX_JITTER_PX && now - gesture.t0 >= HOLD_DELAY_MS) {
      return {
        ...gesture,
        curX: x,
        curY: y,
        maxMove,
        state: 'highlight',
        reason: 'hold-lock',
        lockX: x,
        lockY: y,
        postLockMaxMove: 0,
      };
    }

    const absX = Math.abs(dx);
    const absY = Math.abs(dy);
    if (
      dist >= HORIZ_MIN_DIST_PX &&
      !gesture.canScrollX &&
      absX >= absY * HORIZ_RATIO &&
      absY < HOLD_MAX_JITTER_PX
    ) {
      return {
        ...gesture,
        curX: x,
        curY: y,
        maxMove,
        state: 'highlight',
        reason: 'horizontal-drag',
        lockX: gesture.x0,
        lockY: gesture.y0,
        postLockMaxMove: dist,
      };
    }

    if (dist >= HORIZ_MIN_DIST_PX || absY >= HOLD_MAX_JITTER_PX) {
      const reason = gesture.canScrollX ? 'can-scroll-x' : 'not-horizontal';
      return { ...gesture, curX: x, curY: y, maxMove, state: 'scroll', reason };
    }

    return { ...gesture, curX: x, curY: y, maxMove };
  }

  // state === 'highlight'
  if (cancelable === false && sDelta > NATIVE_SCROLL_HIJACK_DELTA_PX) {
    return {
      ...gesture,
      curX: x,
      curY: y,
      maxMove,
      state: 'scroll',
      reason: 'native-scroll-hijack',
    };
  }

  const anchorX = gesture.lockX ?? gesture.x0;
  const anchorY = gesture.lockY ?? gesture.y0;
  const postDist = Math.hypot(x - anchorX, y - anchorY);
  return {
    ...gesture,
    curX: x,
    curY: y,
    maxMove,
    postLockMaxMove: Math.max(gesture.postLockMaxMove, postDist),
  };
}

export function evaluateFingerScroll(gesture, { scrollTop, scrollLeft } = {}) {
  if (!gesture || gesture.state !== 'pending') return gesture;
  if (getScrollDelta(gesture, scrollTop, scrollLeft) > SCROLL_CANCEL_DELTA_PX) {
    return { ...gesture, state: 'scroll', reason: 'scrolled' };
  }
  return gesture;
}

export function shouldPreventTouchMove(gesture) {
  return Boolean(gesture && gesture.state === 'highlight');
}

export function shouldCommitFingerHighlight(gesture) {
  return Boolean(
    gesture &&
      gesture.state === 'highlight' &&
      gesture.postLockMaxMove >= FINGER_COMMIT_MIN_MOVE_PX
  );
}

export function shouldSuppressTextUpAfterScroll(
  lastScrollTs,
  now,
  cooldownMs = SCROLL_COOLDOWN_MS
) {
  return Boolean(lastScrollTs > 0 && now - lastScrollTs < cooldownMs);
}
