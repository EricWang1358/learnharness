/*
 * Windows x64 SDK fixture only, never a product or CLI entry point.
 * Build this translation unit alone (the locked SDK/test host is included):
 *   cl /nologo /std:c17 /W4 /WX /c /DLH_BUILD_WIN64_MARKDOWN_FIXTURE /DLH_BUILD_WIN64_MARKDOWN_TEST_HOST /DLH_BUILD_WIN64_OWNED_COURSE_PROOF owned-course-root-win64.proof.c
 * Only an independently authorized, disposable native runner may call the
 * function below, with an already protected and held synthetic product root.
 * This file does not bootstrap it, query Known Folders, consult an environment,
 * or operate on pre-existing course data. The caller owns its fixture cleanup.
 */
#if !defined(_WIN64) || !defined(_M_X64) || !defined(LH_BUILD_WIN64_OWNED_COURSE_PROOF)
#error This is an explicitly opted-in Windows x64 fixture translation unit.
#endif
#include "relative-markdown-native-win64.test.c"

#include "../../../native/windows-private-beta-note/course-win64.inc"

/* Caller must serialize mutation, retain the outer proof and root handle, and
 * terminate the isolated runner without retry or cleanup-by-path if a pending
 * operation or a native close is unconfirmed. No borrowed handles are closed.
 * A failed result does not attest absence of a newly created fixture directory.
 */
LhrOutcome LhProofTestFreshOwnedCourse(const LhrTrustedProduct *already_owned_product,
                                        const WCHAR *canonical_course_id, USHORT n) {
    if (!already_owned_product || !lhr_canonical_id(canonical_course_id, n)) return LhrRootDenied;
    LhrFrame *f = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof *f);
    if (!f) return LhrRootDenied;
    LhrOutcome result = LhrRootDenied;
    result = lhr_acquire(f, already_owned_product, canonical_course_id, n);
    if (result != LhrCourseHeld) goto done;
    const LhHeldCourse course = { f->opened[LHR_COURSE], f->identity[LHR_COURSE], f->root.epoch,
                                  f, lhr_course_lease };
    const LhtOutcome tested = LhTestRunHeldWindowsMarkdown(&course);
    result = tested == LhtNativeQuarantine ? LhrNativeQuarantined :
        tested == LhtStopUnconfirmed ? LhrCloseUnconfirmed :
        tested == LhtVerifiedNativeFixture && lhr_live_chain(f) ?
            LhrFixtureVerified : LhrNestedFixtureUnconfirmed;

done:
    return lhr_release(f, result);
}
