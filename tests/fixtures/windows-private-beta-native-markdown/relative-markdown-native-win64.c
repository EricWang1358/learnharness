/*
 * Opt-in Windows x64 SDK fixture source, not linked into the app.
 * No main, command-line input, IPC, user profile discovery or pathname open.
 * Review/build on a separately authorized x64 MSVC/Windows SDK runner:
 *   cl /nologo /std:c17 /W4 /WX /c /DLH_BUILD_WIN64_MARKDOWN_FIXTURE relative-markdown-native-win64.c
 * The private fixture host links Advapi32.lib and Bcrypt.lib. The host must
 * only pass its own true, live, guarded local NTFS course object; this source
 * does not establish the product Known Folder, its root chain or course/DSH
 * ownership. Do not supply the capability from JS, renderer or IPC.
 */
#if !defined(_WIN64) || !defined(_M_X64) || !defined(LH_BUILD_WIN64_MARKDOWN_FIXTURE)
#error This source is an explicitly opted-in Windows x64 SDK fixture.
#endif
#define LH_MD_LINKAGE
#define lh_publish_markdown LhFixturePublishMarkdown
#define lh_read_retained_markdown LhFixtureReadRetainedMarkdown
#define lh_stop_markdown LhFixtureStopMarkdown
#include "../../../native/windows-private-beta-note/markdown-win64.inc"
#undef lh_stop_markdown
#undef lh_read_retained_markdown
#undef lh_publish_markdown
#undef LH_MD_LINKAGE
