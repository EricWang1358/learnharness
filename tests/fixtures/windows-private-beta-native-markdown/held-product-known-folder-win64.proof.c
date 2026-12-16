/*
 * Windows x64 SDK proof only, never a product module, launcher, or CLI.
 * A future separately authorized isolated runner may compile this TU alone:
 *   cl /nologo /std:c17 /W4 /WX /c /DLH_BUILD_WIN64_MARKDOWN_FIXTURE /DLH_BUILD_WIN64_MARKDOWN_TEST_HOST /DLH_BUILD_WIN64_OWNED_COURSE_PROOF /DLH_BUILD_WIN64_HELD_PRODUCT_PROOF held-product-known-folder-win64.proof.c
 * Host links Shell32.lib, Ole32.lib, Uuid.lib, Advapi32.lib and Bcrypt.lib.
 * No bootstrap: the disposable current Windows account must already have its
 * separately created/verified product root, fixed marker and scratch chain.
 * This TU does not acquire an instance lock, create product directories or
 * write the marker. Only the downstream fixture creates one synthetic course.
 */
#if !defined(_WIN64) || !defined(_M_X64) || !defined(LH_BUILD_WIN64_HELD_PRODUCT_PROOF)
#error This is an explicitly opted-in Windows x64 fixture translation unit.
#endif
#include "owned-course-root-win64.proof.c"
#include "../../../native/windows-private-beta-note/profile-win64.inc"

typedef LhpNativeProductOwner LhpTrustedFixtureOwner;
static const WCHAR lhp_course[] = L"chat_productcarrier_94d2f708";
_Static_assert(ARRAYSIZE(lhp_course) - 1 <= LHR_COURSE_MAX, "bounded fixture course id");

/* No raw path, file data, IDs or handles returned. Serialize on one native
 * thread under the owner lock. On quarantine or uncertain close retain that
 * owner/epoch context until isolated process teardown; no retry or cleanup
 * by path. No protection against adversarial same-SID/admin changes, no
 * claim to preempt an in-flight synchronous Windows call. */
LhpOutcome LhProofTestHeldProductKnownFolder(const LhpTrustedFixtureOwner *trusted) {
    if (!trusted || !trusted->native_context || !trusted->epoch ||
        !trusted->owns_isolated_instance || !trusted->is_bound_product) return LhpProductDenied;
    LhpFrame *f = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof *f);
    if (!f) return LhpProductDenied;
    f->owner = *trusted;
    LhpOutcome result = LhpProductDenied;
    if (lhp_acquire(f) != LhpProductHeld) goto done;
    const LhpNode *product = &f->node[f->planned - 2U];
    const LhrTrustedProduct lease = { product->handle, product->id, f->owner.epoch, f, lhp_root_live, lhp_marker_live };

    const LhrOutcome lower = LhProofTestFreshOwnedCourse(&lease, lhp_course, (USHORT)(ARRAYSIZE(lhp_course) - 1));
    if (lower == LhrNativeQuarantined) result = LhpNativeQuarantined;
    else if (lower == LhrCloseUnconfirmed) result = LhpCloseUnconfirmed;
    else result = lower == LhrFixtureVerified && lhp_root_live(f, lease.product, &lease.product_id, lease.epoch) &&
        lhp_marker_live(f, lease.product, lease.epoch) ? LhpFixtureVerified : LhpCourseDenied;

done:
    return lhp_release(f, result);
}
