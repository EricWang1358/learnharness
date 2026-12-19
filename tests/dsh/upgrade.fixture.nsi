# Only synthetic files in this disposable test directory are used.
# No registry, installed applications, running processes or shortcuts.
Unicode true
RequestExecutionLevel user
SilentInstall silent
Name "DSH upgrade test"
OutFile "${TEST_ROOT}\probe.exe"
!include "LogicLib.nsh"
!addincludedir "${NSIS_INCLUDE}"
!addplugindir "${NSIS_PLUGINS}"
!include "StdUtils.nsh"
!define APP_EXECUTABLE_FILENAME "LearnHarness DSH.exe"
!define UNINSTALL_FILENAME "Uninstall LearnHarness DSH.exe"
LangString uninstallFailed 1033 "Expected test failure"
!include "${UPGRADE_MACROS}"

Section
  InitPluginsDir
  StrCpy $INSTDIR "$EXEDIR\app"
  StrCpy $R0 "$INSTDIR"
  StrCpy $R1 '"$INSTDIR\${UNINSTALL_FILENAME}" /currentuser'
  IfFileExists "$EXEDIR\relocated" 0 +2
    StrCpy $R0 "$EXEDIR\another-install"
  IfFileExists "$EXEDIR\other-product" 0 +2
    StrCpy $R1 '"$INSTDIR\Uninstall Another Product.exe" /currentuser'
  !insertmacro LH_StageServer
  StrCmp $lhPreviousServer "" fallback
  IfFileExists "$lhPreviousServer\.lh-ready" 0 invalid
  IfFileExists "$INSTDIR\resources\server\.lh-ready" invalid
  StrCpy $R0 0
  IfFileExists "$EXEDIR\locked" 0 +2
    StrCpy $R0 5
  IfFileExists "$EXEDIR\restore-blocked" 0 ready
    # Simulate another writer claiming the old name during the uninstall.
    CreateDirectory "$INSTDIR\resources\server"
    FileOpen $0 "$INSTDIR\resources\server\occupied" w
    FileWrite $0 "new owner"
    FileClose $0
    StrCpy $R0 5
  ready:
  IfFileExists "$EXEDIR\success" 0 +2
    Rename "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "$PLUGINSDIR\dummy"
  ClearErrors
  IfFileExists "$EXEDIR\launch-error" 0 +2
    SetErrors
  !insertmacro customUnInstallCheck
  IfFileExists "$PLUGINSDIR\lh-previous\.lh-ready" 0 invalid
  SetOutPath "$PLUGINSDIR\lh-text"
  File "${RESTORE_SCRIPT}"
  SetOutPath "$EXEDIR"
  nsExec::ExecToStack '"${TEST_NODE}" --no-addons --no-global-search-paths "$PLUGINSDIR\lh-text\dsh-restore.cjs" "$EXEDIR\verified" verify 1'
  Pop $R0
  Pop $R1
  StrCmp $R0 "0" done invalid
  fallback:
    SetErrorLevel 10
    Quit
  invalid:
    SetErrorLevel 11
    Quit
  done:
SectionEnd
