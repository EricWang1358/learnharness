# Run the real page and progress callbacks without extracting files or
# touching an installed app. Report the failed check as the exit code.
Unicode true
RequestExecutionLevel user
Name "DSH progress check"
OutFile "${TEST_ROOT}\progress.exe"
AutoCloseWindow true
ShowInstDetails nevershow
!include "MUI2.nsh"
!define LH_TEST_DIR 1
!define APP_64_UNPACKED_SIZE 0
!define LH_SERVER_KIB 0
!define LH_TEXT_BATCHES 8
!define LH_WEB_HASH "test"
!include "${SERVER_MACROS}"
!insertmacro customPageAfterChangeDir
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "TradChinese"

!macro CheckProgress expected code
  SetErrorLevel ${code}
  SendMessage $lhBar 1032 0 0 $0 ; PBM_GETPOS
  StrCmp $0 ${expected} +2
    Quit
  System::Call 'user32::GetWindowTextW(p $lhStatus, w .r0, i ${NSIS_MAX_STRLEN})'
  StrCpy $1 "$(lhOverall) ${expected}% "
  StrLen $2 $1
  StrCpy $0 $0 $2
  StrCmp $0 $1 +2
    Quit
!macroend

Section
  HideWindow
  SetDetailsPrint none
  # A marquee can return the expected PBM_GETPOS while painting an
  # unrelated moving segment. The page must start in determinate mode.
  SetErrorLevel 9
  System::Call 'user32::GetWindowLongW(p $lhBar, i -16) i.r0'
  IntOp $0 $0 & 8
  StrCmp $0 0 +2
    Quit
  !insertmacro CheckProgress 0 10
  StrCpy $lhStage "$(lhExtract)"
  Push 784334848
  Push 0
  Call LH_ExtractProgress
  !insertmacro CheckProgress 10 11
  # 621 of 748 MiB. Multiplication requires more than 32 bits.
  Push 784334848
  Push 651165696
  Call LH_ExtractProgress
  !insertmacro CheckProgress 51 12
  Push 784334848
  Push 1048576
  Call LH_ExtractProgress
  !insertmacro CheckProgress 51 13
  Push 784334848
  Push 784334848
  Call LH_ExtractProgress
  !insertmacro CheckProgress 60 14
  StrCpy $lhStage "$(lhRestore)"
  StrCpy $lhBatch 0
  Call LH_RestoreProgress
  !insertmacro CheckProgress 60 15
  StrCpy $lhBatch 7
  Call LH_RestoreProgress
  !insertmacro CheckProgress 90 16
  StrCpy $lhStage "$(lhVerify)"
  StrCpy $lhCounter ""
  StrCpy $lhPercent ${LH_VERIFY_START}
  Call LH_Update
  !insertmacro CheckProgress 95 17
  StrCpy $INSTDIR "$EXEDIR\fixture"
  CreateDirectory "$INSTDIR\resources\server"
  !insertmacro customInstall
  !insertmacro CheckProgress 100 18
  SetErrorLevel 0
SectionEnd
