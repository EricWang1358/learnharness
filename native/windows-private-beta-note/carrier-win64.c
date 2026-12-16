/* Do not compile into a general build. No default target or runtime registration. */
#if !defined(_WIN64) || !defined(_M_X64) || !defined(LH_BUILD_WIN64_PRODUCT_NOTE_CARRIER)
#error The Windows x64 product note carrier requires explicit native-owner opt-in.
#else
#include "carrier.h"
#include "note-gate.h"
#include "note-identity.h"
#include "markdown-win64.inc"
#include "course-win64.inc"
#include "profile-win64.inc"

_Static_assert((int)LH_NOTE_BYTE_LIMIT == (int)LH_BYTES, "native and adapter buffer budgets must match");
_Static_assert((int)LH_NOTE_SHA256_CHARS == 2 * (int)LH_HASH, "native and adapter digest size must match");

struct LhNoteCarrier {
    DWORD thread;
    LhNoteGate gate;
    LhNoteNativeAdmission admission;
    LhNoteNativeRequest request;
    LhpFrame *profile;
    LhrFrame *course;
    LhHeldMarkdown *original;
    LhNoteStatus fault;
};

static BOOL lhn_thread(const LhNoteCarrier *c) {
    return c && c->thread == GetCurrentThreadId();
}

/* Only the in-process host's confirmed native owner/lease participates. An
 * abort observed during any callback cannot be undisposed by that callback. */
static BOOL lhn_live(LhNoteCarrier *c, ULONGLONG epoch) {
    return c && epoch == c->admission.epoch && lh_gate_live(&c->gate) && c->fault == LH_NOTE_REFUSED &&
        (!c->request.is_current || c->request.is_current(c->request.context, epoch) == 1) &&
        lh_gate_live(&c->gate);
}

static BOOL lhn_instance(PVOID context, ULONGLONG epoch) {
    LhNoteCarrier *c = context;
    return lhn_live(c, epoch) &&
        c->admission.instance_is_current(c->admission.context, epoch) == 1 && lhn_live(c, epoch);
}

static BOOL lhn_same_bound_product(PVOID context, ULONGLONG epoch,
                                   const FILE_ID_INFO *root, const FILE_ID_INFO *marker) {
    LhNoteCarrier *c = context;
    if (!lhn_live(c, epoch) || !root || !marker || !lh_valid_id(root) || !lh_valid_id(marker)) return FALSE;
    LhNoteIdentity a, b;
    lh_note_identity(root->VolumeSerialNumber, root->FileId.Identifier, &a);
    lh_note_identity(marker->VolumeSerialNumber, marker->FileId.Identifier, &b);
    return c->admission.same_bound_product(c->admission.context, epoch, &a, &b) == 1 && lhn_live(c, epoch);
}

static BOOL lhn_course_held(PVOID context, ULONGLONG epoch) {
    LhNoteCarrier *c = context;
    return lhn_live(c, epoch) && c->course && lhr_course_lease(c->course, epoch) && lhn_live(c, epoch);
}

static LhHeldCourse lhn_course_lease(LhNoteCarrier *c) {
    const LhHeldCourse lease = { c->course->opened[LHR_COURSE], c->course->identity[LHR_COURSE],
        c->admission.epoch, c, lhn_course_held };
    return lease;
}

static BOOL lhn_copy_ascii(const char *s, size_t n, WCHAR *destination, size_t capacity) {
    if (!s || n == 0 || n >= capacity) return FALSE;
    for (size_t k = 0; k < n; ++k) {
        if ((unsigned char)s[k] == 0 || (unsigned char)s[k] > 127) return FALSE;
        destination[k] = (WCHAR)(unsigned char)s[k];
    }
    destination[n] = 0;
    return TRUE;
}

static void lhn_check_fault(LhNoteCarrier *c) {
    if (c->fault != LH_NOTE_REFUSED) return;
    if ((c->profile && c->profile->sdk.quarantined) || (c->course && c->course->sdk.quarantined) ||
        (c->original && c->original->quarantined))
        c->fault = LH_NOTE_QUARANTINED;
    else if ((c->profile && c->profile->sdk.cleanup_unconfirmed) ||
             (c->course && c->course->sdk.cleanup_unconfirmed) ||
             (c->original && c->original->cleanup_unconfirmed))
        c->fault = LH_NOTE_CLOSE_UNCONFIRMED;
}

static void lhn_note_fault(LhNoteCarrier *c, LhMarkdownOutcome status) {
    if (status == LhQuarantinedNativeCompletion) c->fault = LH_NOTE_QUARANTINED;
    else if (status == LhCleanupUnconfirmed) c->fault = LH_NOTE_CLOSE_UNCONFIRMED;
}

static LhNoteStatus lhn_enter(LhNoteCarrier *c, LhGateOp operation, const LhNoteNativeRequest *request) {
    if (!lhn_thread(c) || !request || !request->context || !request->is_current) return LH_NOTE_REFUSED;
    if (c->fault != LH_NOTE_REFUSED) return c->fault;
    const LhGateEntry entry = lh_gate_enter(&c->gate, operation);
    if (entry != LhGateEntered) return entry == LhGateBusy ? LH_NOTE_BUSY : LH_NOTE_REFUSED;
    c->request = *request;
    return LH_NOTE_OK;
}

static LhNoteStatus lhn_finish(LhNoteCarrier *c, BOOL success) {
    success = success && lhn_live(c, c->admission.epoch);
    lhn_check_fault(c);
    ZeroMemory(&c->request, sizeof c->request);
    const int accepted = lh_gate_finish(&c->gate, success && c->fault == LH_NOTE_REFUSED);
    return accepted ? LH_NOTE_OK : c->fault;
}

static void lhn_metadata(const FILE_ID_INFO *file, ULONG size, const BYTE sha[LH_HASH], LhNoteMetadata *out) {
    lh_note_identity(file->VolumeSerialNumber, file->FileId.Identifier, &out->identity);
    out->size = size;
    lh_note_hex(sha, LH_HASH, out->sha256);
}

LhNoteStatus lh_note_open(const LhNoteNativeAdmission *admitted, LhNoteCarrier **owner) {
    if (!owner || *owner || !admitted || !admitted->context || !admitted->epoch ||
        !admitted->instance_is_current || !admitted->same_bound_product) return LH_NOTE_REFUSED;
    LhNoteCarrier *c = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof *c);
    if (!c) return LH_NOTE_REFUSED;
    c->thread = GetCurrentThreadId();
    c->admission = *admitted;
    c->profile = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof *c->profile);
    *owner = c; /* Own failures too until stop confirmation, never publish it as ready. */
    (void)lh_gate_enter(&c->gate, LhGateCheck);
    BOOL good = FALSE;
    if (c->profile) {
        const LhpNativeProductOwner owner_proof = { c, c->admission.epoch, lhn_instance, lhn_same_bound_product };
        c->profile->owner = owner_proof;
        good = lhp_acquire(c->profile) == LhpProductHeld;
    }
    const LhNoteStatus result = lhn_finish(c, good);
    if (result != LH_NOTE_REFUSED) return result;
    const LhNoteStatus stopped = lh_note_stop(owner);
    return stopped == LH_NOTE_OK ? LH_NOTE_REFUSED : stopped;
}

LhNoteStatus lh_note_create_course(LhNoteCarrier *c, const LhNoteNativeRequest *request,
                                  const char *id, size_t length) {
    const LhNoteStatus allowed = lhn_enter(c, LhGateCreate, request);
    if (allowed != LH_NOTE_OK) return allowed;
    WCHAR name[LHR_COURSE_MAX + 1];
    if (!lhn_live(c, c->admission.epoch) || !lhn_copy_ascii(id, length, name, ARRAYSIZE(name)) ||
        !lhr_canonical_id(name, (USHORT)length)) return lhn_finish(c, FALSE);
    c->course = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof *c->course);
    if (!c->course) return lhn_finish(c, FALSE);

    LhpFrame *p = c->profile;
    const LhpNode *root = &p->node[p->planned - 2U];
    const LhrTrustedProduct lease = { root->handle, root->id, c->admission.epoch, p, lhp_root_live, lhp_marker_live };
    return lhn_finish(c, lhr_acquire(c->course, &lease, name, (USHORT)length) == LhrCourseHeld);
}

LhNoteStatus lh_note_check(LhNoteCarrier *c, const LhNoteNativeRequest *request) {
    const LhNoteStatus allowed = lhn_enter(c, LhGateCheck, request);
    if (allowed != LH_NOTE_OK) return allowed;

    BOOL good = FALSE;
    if (c->gate.phase == LhGateProfile) {
        LhpFrame *p = c->profile;
        const LhpNode *root = &p->node[p->planned - 2U];
        good = lhp_root_live(p, root->handle, &root->id, c->admission.epoch) &&
            lhp_marker_live(p, root->handle, c->admission.epoch);
    } else if (c->gate.phase == LhGateCourse) {
        good = lhn_course_held(c, c->admission.epoch);
    } else if (c->gate.phase == LhGateOriginal && c->original && c->original->retained) {
        const LhHeldCourse course = lhn_course_lease(c);
        good = lh_final_still_bound(c->original, &course);
    }
    return lhn_finish(c, good);
}

LhNoteStatus lh_note_publish(LhNoteCarrier *c, const LhNoteNativeRequest *request,
                             const char *note, size_t length, const uint8_t *bytes, size_t size,
                             LhNoteMetadata *out) {
    if (!out) return LH_NOTE_REFUSED;
    ZeroMemory(out, sizeof *out);
    const LhNoteStatus allowed = lhn_enter(c, LhGatePublish, request);
    if (allowed != LH_NOTE_OK) return allowed;
    WCHAR leaf[LH_NAME + 1];
    if (!lhn_live(c, c->admission.epoch) || !lhn_copy_ascii(note, length, leaf, ARRAYSIZE(leaf)) ||
        !bytes || !size || size > LH_NOTE_BYTE_LIMIT) return lhn_finish(c, FALSE);

    const LhHeldCourse course = lhn_course_lease(c);
    const LhMarkdownOutcome status = lh_publish_markdown(&course, leaf, (USHORT)length, bytes, (ULONG)size, &c->original);
    lhn_note_fault(c, status);
    const LhNoteStatus result = lhn_finish(c, status == LhRetainedOriginal && c->original != NULL);
    if (result == LH_NOTE_OK) lhn_metadata(&c->original->source, c->original->size, c->original->hash, out);
    return result;
}

LhNoteStatus lh_note_read(LhNoteCarrier *c, const LhNoteNativeRequest *request, LhNoteReadback *out) {
    if (!out) return LH_NOTE_REFUSED;
    ZeroMemory(out, sizeof *out);
    const LhNoteStatus allowed = lhn_enter(c, LhGateRead, request);
    if (allowed != LH_NOTE_OK) return allowed;
    if (!lhn_live(c, c->admission.epoch) || !c->original) return lhn_finish(c, FALSE);

    const LhHeldCourse course = lhn_course_lease(c);
    LhReadback verified;
    const LhMarkdownOutcome status = lh_read_retained_markdown(c->original, &course, &verified);
    lhn_note_fault(c, status);
    const LhNoteStatus result = lhn_finish(c, status == LhVerifiedReadback);
    if (result == LH_NOTE_OK) {
        lhn_metadata(&verified.file, verified.size, verified.sha256, &out->note);
        memcpy(out->bytes, verified.bytes, verified.size);
    }
    SecureZeroMemory(&verified, sizeof verified);
    return result;
}

LhNoteStatus lh_note_stop(LhNoteCarrier **owner) {
    if (!owner || !*owner) return LH_NOTE_OK;
    LhNoteCarrier *c = *owner;
    if (!lhn_thread(c)) return LH_NOTE_REFUSED;
    if (lh_gate_enter(&c->gate, LhGateStop) != LhGateEntered) return LH_NOTE_BUSY;
    lhn_check_fault(c);
    if (c->fault == LH_NOTE_REFUSED && c->original)
        lhn_note_fault(c, lh_stop_markdown(&c->original));
    if (c->fault == LH_NOTE_REFUSED && c->course) {
        LhrFrame *course = c->course;
        c->course = NULL;
        const LhrOutcome closed = lhr_release(course, LhrCourseHeld);
        if (closed == LhrNativeQuarantined) c->fault = LH_NOTE_QUARANTINED;
        else if (closed != LhrCourseHeld) c->fault = LH_NOTE_CLOSE_UNCONFIRMED;
    }
    if (c->fault == LH_NOTE_REFUSED && c->profile) {
        LhpFrame *profile = c->profile;
        c->profile = NULL;
        const LhpOutcome closed = lhp_release(profile, LhpProductHeld);
        if (closed == LhpNativeQuarantined) c->fault = LH_NOTE_QUARANTINED;
        else if (closed != LhpProductHeld) c->fault = LH_NOTE_CLOSE_UNCONFIRMED;
    }
    (void)lh_gate_finish(&c->gate, c->fault == LH_NOTE_REFUSED);
    if (c->fault != LH_NOTE_REFUSED) return c->fault;
    if (!HeapFree(GetProcessHeap(), 0, c)) {
        c->fault = LH_NOTE_CLOSE_UNCONFIRMED;
        return c->fault;
    }
    *owner = NULL;
    return LH_NOTE_OK;
}

#endif
