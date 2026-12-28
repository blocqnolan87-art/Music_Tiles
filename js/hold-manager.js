/**
 * HoldManager — Machine à états dédiée aux notes longues (maintien).
 *
 * Principes garantis :
 *  - La tête arrive à `note.time`, la fin à `note.endTime` (toujours liés à l'horloge musicale).
 *  - Pendant le maintien, le joueur n'a aucune position recalculée arbitrairement :
 *    la progression suit exactement `(now - note.time) / note.duration`.
 *  - Une pause, un buffering ou une perte de visibilité conserve `note.holdState = 'suspended'`
 *    avec le temps restant exact et une fenêtre de grâce à la reprise pour que la note ne reste
 *    jamais bloquée et ne disparaisse jamais prématurément.
 */

export const HOLD_STATES = Object.freeze({
  PENDING: 'pending',
  ACTIVE: 'active',
  SUSPENDED: 'suspended',
  COMPLETED: 'completed',
  FAILED: 'failed',
});

export const RELEASE_TOLERANCES = Object.freeze({
  strict: 0.14,
  normal: 0.22,
  lenient: 0.32,
});

/**
 * Initialise les champs de maintien d'une note longue.
 * @param {object} note
 */
export function initHoldNote(note) {
  const duration = Math.max(0, Number(note.duration) || (Number(note.endTime) - Number(note.time)) || 0);
  note.duration = duration;
  note.endTime = note.time + duration;
  note.isHold = duration >= 0.22;
  note.holdState = HOLD_STATES.PENDING;
  note.holdProgress = 0; // 0 -> 1
  note.holdPointerId = null;
  note.holdInputKey = null;
  note.holdSuspendedAt = null;
  note.holdResumeGraceUntil = null;
  return note;
}

/**
 * Démarre le maintien d'une note longue quand le joueur appuie dans la fenêtre de tête.
 * @param {object} note
 * @param {number} musicalTime
 * @param {{ pointerId?: number|null, inputKey?: string|null }} [source]
 */
export function startHold(note, musicalTime, source = {}) {
  if (!note.isHold) return false;
  if (note.holdState !== HOLD_STATES.PENDING && note.holdState !== HOLD_STATES.SUSPENDED) {
    return false;
  }
  note.holdState = HOLD_STATES.ACTIVE;
  note.holdPointerId = source.pointerId ?? null;
  note.holdInputKey = source.inputKey ?? null;
  note.holdResumeGraceUntil = null;
  note.holdSuspendedAt = null;
  note.holdProgress = computeHoldProgress(note, musicalTime);
  return true;
}

/**
 * Calcule la progression exacte [0, 1] à partir de l'horloge musicale.
 */
export function computeHoldProgress(note, musicalTime) {
  if (!note.isHold || note.duration <= 0) return 0;
  const elapsed = musicalTime - note.time;
  return Math.max(0, Math.min(1, elapsed / note.duration));
}

/**
 * Met en veille tous les maintiens actifs lors d'une pause, d'un buffering ou d'un onglet masqué.
 * Aucun maintien n'est détruit ni compté comme raté.
 */
export function suspendActiveHolds(notes, musicalTime) {
  const suspended = [];
  for (const note of notes) {
    if (note.isHold && note.holdState === HOLD_STATES.ACTIVE) {
      note.holdState = HOLD_STATES.SUSPENDED;
      note.holdSuspendedAt = musicalTime;
      note.holdProgress = computeHoldProgress(note, musicalTime);
      note.holdPointerId = null;
      note.holdInputKey = null;
      suspended.push(note);
    }
  }
  return suspended;
}

/**
 * À la reprise, accorde une courte grâce (reprise du doigt ou de la touche)
 * et reprend automatiquement si la même voie est toujours enfoncée.
 */
export function resumeSuspendedHolds(notes, musicalTime, heldLanes = new Set(), graceSeconds = 0.45) {
  for (const note of notes) {
    if (!note.isHold || note.holdState !== HOLD_STATES.SUSPENDED) continue;
    // Si la fin est déjà passée pendant la pause (ex. seek en avant), on clôt proprement.
    if (musicalTime >= note.endTime) {
      note.holdProgress = 1;
      note.holdState = HOLD_STATES.COMPLETED;
      continue;
    }
    if (heldLanes.has(note.lane)) {
      note.holdState = HOLD_STATES.ACTIVE;
      note.holdSuspendedAt = null;
      note.holdResumeGraceUntil = null;
    } else {
      note.holdResumeGraceUntil = musicalTime + Math.max(0.2, graceSeconds);
    }
    note.holdProgress = computeHoldProgress(note, musicalTime);
  }
}

/**
 * Met à jour l'état de toutes les notes longues pour le frame courant.
 * @returns {{ completed: object[], failed: object[] }}
 */
export function updateHolds(notes, musicalTime, releaseTolerance = RELEASE_TOLERANCES.normal) {
  const completed = [];
  const failed = [];
  const tol = Math.max(0.08, Number(releaseTolerance) || RELEASE_TOLERANCES.normal);

  for (const note of notes) {
    if (!note.isHold) continue;

    if (note.holdState === HOLD_STATES.ACTIVE) {
      note.holdProgress = computeHoldProgress(note, musicalTime);
      // Succès automatique dès qu'on atteint le bout ou le léger dépassement autorisé :
      // évite la frustration d'un doigt gardé 50 ms trop longtemps sur iPhone.
      if (musicalTime >= note.endTime + tol) {
        note.holdProgress = 1;
        note.holdState = HOLD_STATES.COMPLETED;
        completed.push({ note, grade: 'HOLD_OK', autoCompleted: true });
      }
    } else if (note.holdState === HOLD_STATES.SUSPENDED) {
      note.holdProgress = computeHoldProgress(note, musicalTime);
      if (musicalTime >= note.endTime + tol) {
        note.holdState = HOLD_STATES.FAILED;
        failed.push({ note, reason: 'Maintien non repris après la pause' });
      } else if (note.holdResumeGraceUntil !== null && musicalTime > note.holdResumeGraceUntil) {
        // Fin de la grâce après pause : si non repris, raté proprement (jamais bloqué à l'infini)
        note.holdState = HOLD_STATES.FAILED;
        failed.push({ note, reason: 'Maintien interrompu après la pause' });
      }
    }
  }

  return { completed, failed };
}

/**
 * Gère le relâchement sur une voie donnée.
 * @returns {null | { note: object, success: boolean, grade?: string, reason?: string, error: number }}
 */
export function releaseHold(note, musicalTime, releaseTolerance = RELEASE_TOLERANCES.normal) {
  if (!note || !note.isHold || note.holdState !== HOLD_STATES.ACTIVE) return null;
  const tol = Math.max(0.08, Number(releaseTolerance) || RELEASE_TOLERANCES.normal);
  const error = musicalTime - note.endTime;
  const absErr = Math.abs(error);
  note.holdPointerId = null;
  note.holdInputKey = null;

  // Tolérance plus large si le joueur relâche tout près de la fin
  if (absErr <= tol || error > 0 && error <= tol * 1.15) {
    note.holdProgress = 1;
    note.holdState = HOLD_STATES.COMPLETED;
    const grade = absErr <= tol * 0.48 ? 'PERFECT' : 'SUPER';
    return { note, success: true, grade, error };
  }

  // Tout relâchement avant la fin valide la note avec un crédit proportionnel
  // à la durée tenue. Le joueur ne perd donc ni vie ni combo pour un maintien écourté.
  const progress = computeHoldProgress(note, musicalTime);
  if (error < 0) {
    note.holdProgress = progress;
    note.holdState = HOLD_STATES.COMPLETED;
    const grade = progress >= 0.85 ? 'GOOD' : progress >= 0.5 ? 'GOOD' : 'GOOD';
    return { note, success: true, grade, error, progress, partial: true };
  }

  note.holdProgress = 1;
  note.holdState = HOLD_STATES.COMPLETED;
  return { note, success: true, grade: 'GOOD', error, progress: 1, partial: true };
}
