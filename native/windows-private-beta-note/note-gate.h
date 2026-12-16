#ifndef LH_WINDOWS_PRIVATE_BETA_NOTE_GATE_H
#define LH_WINDOWS_PRIVATE_BETA_NOTE_GATE_H

/* Internal state only; this grants no ownership over a Windows object. */
typedef enum { LhGateProfile, LhGateCourse, LhGateOriginal, LhGateRevoked } LhGatePhase;
typedef enum { LhGateIdle, LhGateCheck, LhGateCreate, LhGatePublish, LhGateRead, LhGateStop } LhGateOp;
typedef struct { LhGatePhase phase; LhGateOp active; } LhNoteGate;
typedef enum { LhGateDenied, LhGateEntered, LhGateBusy } LhGateEntry;

static inline LhGateEntry lh_gate_enter(LhNoteGate *gate, LhGateOp operation) {
    if (gate->active != LhGateIdle) {
        if (operation == LhGateStop) gate->phase = LhGateRevoked;
        return LhGateBusy;
    }
    switch (operation) {
    case LhGateCheck: if (gate->phase == LhGateRevoked) return LhGateDenied; break;
    case LhGateCreate: if (gate->phase != LhGateProfile) return LhGateDenied; break;
    case LhGatePublish: if (gate->phase != LhGateCourse) return LhGateDenied; break;
    case LhGateRead: if (gate->phase != LhGateOriginal) return LhGateDenied; break;
    case LhGateStop: gate->phase = LhGateRevoked; break;
    default: return LhGateDenied;
    }
    gate->active = operation;
    return LhGateEntered;
}

static inline int lh_gate_live(const LhNoteGate *gate) {
    return gate->phase != LhGateRevoked && gate->active != LhGateIdle &&
        gate->active != LhGateStop;
}

static inline int lh_gate_finish(LhNoteGate *gate, int success) {
    const LhGateOp operation = gate->active;
    if (operation == LhGateIdle) return 0;
    const int live = lh_gate_live(gate);
    gate->active = LhGateIdle;
    if (!success || !live) gate->phase = LhGateRevoked;
    else if (operation == LhGateCreate) gate->phase = LhGateCourse;
    else if (operation == LhGatePublish) gate->phase = LhGateOriginal;
    return success && (live || operation == LhGateStop);
}

#endif
