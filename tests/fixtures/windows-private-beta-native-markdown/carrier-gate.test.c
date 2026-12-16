/* Portable tests of the exact shared carrier gate and ID codec, not NTFS. */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../../../native/windows-private-beta-note/note-gate.h"
#include "../../../native/windows-private-beta-note/note-identity.h"

static void expect_state(LhNoteGate *gate, LhGatePhase phase, LhGateOp active) {
    assert(gate->phase == phase);
    assert(gate->active == active);
}

static void admittance_matrix(void) {
    /* Profiles may only create, fresh courses only publish, publications only
     * read. Check is repeatable and stop is allowed in every phase. */
    const unsigned allowed[] = {
        (1U << LhGateCheck) | (1U << LhGateCreate) | (1U << LhGateStop),
        (1U << LhGateCheck) | (1U << LhGatePublish) | (1U << LhGateStop),
        (1U << LhGateCheck) | (1U << LhGateRead) | (1U << LhGateStop),
        1U << LhGateStop,
    };
    for (unsigned p = LhGateProfile; p <= LhGateRevoked; ++p) {
        for (unsigned op = LhGateIdle; op <= LhGateStop; ++op) {
            LhNoteGate gate = { (LhGatePhase)p, LhGateIdle };
            const int permitted = (allowed[p] & (1U << op)) != 0;
            assert(lh_gate_enter(&gate, (LhGateOp)op) == (permitted ? LhGateEntered : LhGateDenied));
            if (!permitted) expect_state(&gate, (LhGatePhase)p, LhGateIdle);
            else if (op != LhGateStop) {
                assert(lh_gate_live(&gate));
                expect_state(&gate, (LhGatePhase)p, (LhGateOp)op);
            } else {
                assert(!lh_gate_live(&gate));
                expect_state(&gate, LhGateRevoked, LhGateStop);
            }
        }
    }
}

static void spend_once_and_keep_original(void) {
    LhNoteGate gate = { 0 };
    assert(lh_gate_enter(&gate, LhGateCheck) == LhGateEntered);
    assert(lh_gate_finish(&gate, 1));
    expect_state(&gate, LhGateProfile, LhGateIdle);
    assert(lh_gate_enter(&gate, LhGateCreate) == LhGateEntered);
    assert(lh_gate_finish(&gate, 1));
    expect_state(&gate, LhGateCourse, LhGateIdle);
    assert(lh_gate_enter(&gate, LhGateCreate) == LhGateDenied);
    assert(lh_gate_enter(&gate, LhGatePublish) == LhGateEntered);
    assert(lh_gate_enter(&gate, LhGatePublish) == LhGateBusy);
    assert(lh_gate_enter(&gate, LhGateRead) == LhGateBusy);
    assert(lh_gate_finish(&gate, 1));
    expect_state(&gate, LhGateOriginal, LhGateIdle);
    assert(lh_gate_enter(&gate, LhGatePublish) == LhGateDenied);
    for (unsigned i = 0; i < 2; ++i) {
        assert(lh_gate_enter(&gate, LhGateRead) == LhGateEntered);
        assert(lh_gate_finish(&gate, 1));
        expect_state(&gate, LhGateOriginal, LhGateIdle);
    }
    assert(lh_gate_enter(&gate, LhGateStop) == LhGateEntered);
    assert(lh_gate_finish(&gate, 1));
    expect_state(&gate, LhGateRevoked, LhGateIdle);
    assert(lh_gate_enter(&gate, LhGateRead) == LhGateDenied);
}

static void abandon_after_loss(void) {
    const LhGateOp op[] = { LhGateCheck, LhGateCreate, LhGatePublish, LhGateRead };
    const LhGatePhase phase[] = { LhGateProfile, LhGateProfile, LhGateCourse, LhGateOriginal };
    for (size_t i = 0; i < sizeof op / sizeof op[0]; ++i) {
        LhNoteGate gate = { phase[i], LhGateIdle };
        assert(!lh_gate_finish(&gate, 1)); /* no unstarted operation may advance */
        expect_state(&gate, phase[i], LhGateIdle);
        assert(lh_gate_enter(&gate, op[i]) == LhGateEntered);
        assert(!lh_gate_finish(&gate, 0));
        expect_state(&gate, LhGateRevoked, LhGateIdle);
        assert(lh_gate_enter(&gate, op[i]) == LhGateDenied);

        gate.phase = phase[i];
        assert(lh_gate_enter(&gate, op[i]) == LhGateEntered);
        assert(lh_gate_enter(&gate, LhGateStop) == LhGateBusy);
        assert(!lh_gate_live(&gate));
        /* A late success from the admitted operation is not a success. */
        assert(!lh_gate_finish(&gate, 1));
        expect_state(&gate, LhGateRevoked, LhGateIdle);
        assert(lh_gate_enter(&gate, op[i]) == LhGateDenied);
        assert(lh_gate_enter(&gate, LhGateStop) == LhGateEntered);
        assert(!lh_gate_finish(&gate, 0)); /* uncertain release cannot be an OK */
    }
}

static void exact_public_metadata_encoding(void) {
    LhNoteIdentity id;
    const uint8_t raw[16] = {
        0, 0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0xff, 0x80, 0xfe, 0x7e, 0x7f, 0, 0x51
    };
    lh_note_identity(UINT64_C(0x01020304050607ff), raw, &id);
    assert(strcmp(id.volume, "01020304050607ff") == 0);
    assert(strcmp(id.file_id, "000123456789abcdefff80fe7e7f0051") == 0);
    lh_note_identity(UINT64_C(0x000000000000000a), raw, &id);
    assert(strcmp(id.volume, "000000000000000a") == 0);
    const uint8_t sample[32] = { [0] = 0x07, [16] = 0xba, [31] = 0xc9 };
    char sha[LH_NOTE_SHA256_CHARS + 1];
    lh_note_hex(sample, sizeof sample, sha);
    assert(strcmp(sha, "07000000000000000000000000000000ba0000000000000000000000000000c9") == 0);
}

int main(void) {
    admittance_matrix();
    spend_once_and_keep_original();
    abandon_after_loss();
    exact_public_metadata_encoding();
    puts("PASS: 24 admission matrix cells, single publish, four loss/reentrant stop pairs, exact ID/digest encoding; portable code only.");
    return 0;
}
