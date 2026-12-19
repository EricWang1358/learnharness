# The installed uninstaller is from the PREVIOUS release. In update mode it
# renames every file into its scratch tree for rollback. Keep that mechanism
# for the shell, but park the ~32,000 classroom files with one directory move.
# A failed rename (including another volume or a busy directory) changes nothing.
Var lhPreviousServer

LangString lhRestoreFailed 1033 "Could not restore the previous classroom files. They are preserved in $lhPreviousServer"
LangString lhRestoreFailed 2052 "未能还原旧版课堂文件，文件仍保留在 $lhPreviousServer"
LangString lhRestoreFailed 1028 "未能還原舊版課堂檔案，檔案仍保留在 $lhPreviousServer"

# Test both DIRECTORY and REPARSE_POINT. Missing entries return -1.
!macro LH_Expect path type fallback
  System::Call 'kernel32::GetFileAttributesW(w "${path}") i.r0'
  IntOp $0 $0 & 0x410
  StrCmp $0 ${type} 0 ${fallback}
!macroend

# The caller supplies the two current-user registry values in $R0 and $R1.
!macro LH_StageServer
  StrCpy $lhPreviousServer ""
  StrCmp $R0 "$INSTDIR" 0 lh_skip_stage
  StrCmp $R1 '"$INSTDIR\${UNINSTALL_FILENAME}" /currentuser' 0 lh_skip_stage
  StrCpy $0 $INSTDIR 2
  StrCpy $1 $PLUGINSDIR 2
  StrCmp $0 $1 0 lh_skip_stage
  StrCpy $0 $INSTDIR 1 1
  StrCmp $0 ":" 0 lh_skip_stage
  !insertmacro LH_Expect "$INSTDIR" 16 lh_skip_stage
  !insertmacro LH_Expect "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 lh_skip_stage
  !insertmacro LH_Expect "$INSTDIR\${UNINSTALL_FILENAME}" 0 lh_skip_stage
  !insertmacro LH_Expect "$INSTDIR\resources" 16 lh_skip_stage
  !insertmacro LH_Expect "$INSTDIR\resources\server" 16 lh_skip_stage
  !insertmacro LH_Expect "$INSTDIR\resources\server\dsh" 16 lh_skip_stage
  !insertmacro LH_Expect "$INSTDIR\resources\server\dsh\node.exe" 0 lh_skip_stage
  !insertmacro LH_Expect "$INSTDIR\resources\server\dsh\worker.ts" 0 lh_skip_stage
  !insertmacro LH_Expect "$INSTDIR\resources\server\standalone" 16 lh_skip_stage
  !insertmacro LH_Expect "$INSTDIR\resources\server\standalone\server.js" 0 lh_skip_stage
  !insertmacro LH_Expect "$INSTDIR\resources\server\standalone\.next" 16 lh_skip_stage
  !insertmacro LH_Expect "$INSTDIR\resources\server\standalone\.next\BUILD_ID" 0 lh_skip_stage
  !insertmacro LH_Expect "$INSTDIR\resources\server\.lh-ready" 0 lh_skip_stage
  IfFileExists "$INSTDIR\resources\server\data\*.*" lh_skip_stage
  IfFileExists "$INSTDIR\resources\server\standalone\data\*.*" lh_skip_stage
  IfFileExists "$INSTDIR\resources\server\dsh\data\*.*" lh_skip_stage
  ClearErrors
  FileOpen $0 "$INSTDIR\resources\server\.lh-ready" r
  IfErrors lh_skip_stage
  FileRead $0 $1
  FileClose $0
  IfErrors lh_skip_stage
  StrLen $0 $1
  StrCmp $0 64 0 lh_skip_stage
  ${StdUtils.HashFile} $0 "SHA2-256" "$INSTDIR\resources\server\standalone\.next\BUILD_ID"
  StrCmp $0 $1 0 lh_skip_stage

  # Outside the plug-in directory until uninstall succeeds. NSIS must not
  # erase the only copy on abort, even if the rollback target is occupied.
  System::Call 'kernel32::MoveFileW(w "$INSTDIR\resources\server", w "$PLUGINSDIR.lh-previous") i.r0'
  StrCmp $0 0 lh_skip_stage
  StrCpy $lhPreviousServer "$PLUGINSDIR.lh-previous"
  lh_skip_stage:
  ClearErrors
!macroend

!macro LH_RestoreServer
  StrCmp $lhPreviousServer "" lh_restored
  !insertmacro LH_Expect "$INSTDIR" 16 lh_restore_blocked
  CreateDirectory "$INSTDIR\resources"
  !insertmacro LH_Expect "$INSTDIR\resources" 16 lh_restore_blocked
  System::Call 'kernel32::MoveFileW(w "$lhPreviousServer", w "$INSTDIR\resources\server") i.r0'
  StrCmp $0 0 lh_restore_blocked
  StrCpy $lhPreviousServer ""
  Goto lh_restored
  lh_restore_blocked:
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(lhRestoreFailed)" /SD IDOK
    SetErrorLevel 2
    Quit
  lh_restored:
!macroend

# Retain electron-builder's normal process checks. Defining its documented
# customCheckAppRunning hook also makes the template skip these declarations.
!include "getProcessInfo.nsh"
Var pid
!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  ${If} ${isUpdated}
  ${AndIf} $installMode == "CurrentUser"
  ${AndIfNot} ${isDeleteAppData}
    Push $R0
    Push $R1
    Push $0
    Push $1
    ReadRegStr $R0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ReadRegStr $R1 HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
    !insertmacro LH_StageServer
    Pop $1
    Pop $0
    Pop $R1
    Pop $R0
  ${EndIf}
!macroend

# installUtil.nsh passes the launch error flag and the uninstaller's exit
# code in $R0. Keep the stock outcomes when nothing has been staged.
!macro customUnInstallCheck
  IfErrors lh_uninstall_launch_error
  StrCmp $R0 0 0 lh_uninstall_failed
  StrCmp $lhPreviousServer "" lh_uninstall_done
  IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" lh_uninstall_launch_error
  # Only now can NSIS clean the retired files with its other temporary files.
  System::Call 'kernel32::MoveFileW(w "$lhPreviousServer", w "$PLUGINSDIR\lh-previous") i.r0'
  StrCmp $0 0 0 +2
    DetailPrint "Previous classroom files retained in $lhPreviousServer"
  StrCpy $lhPreviousServer ""
  Goto lh_uninstall_done
  lh_uninstall_launch_error:
    DetailPrint "Uninstall was not successful. Not able to launch uninstaller!"
    StrCmp $lhPreviousServer "" lh_uninstall_done
    StrCpy $R0 2
  lh_uninstall_failed:
    !insertmacro LH_RestoreServer
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed) $R0" /SD IDOK
    SetErrorLevel 2
    Quit
  lh_uninstall_done:
!macroend
