# Exercise the production install hooks using the production archives, in
# a fresh build-only directory. No uninstaller, registry, app or shortcuts.
Unicode true
RequestExecutionLevel user
SilentInstall silent
Name "LearnHarness DSH package verification"
OutFile "${LH_TEST_DIR}\verify.exe"
InstallDir "$EXEDIR\fixture"
!include "LogicLib.nsh"
!addplugindir "${LH_PLUGINS}"
!include "${LH_STDUTILS}"
!define APP_64_UNPACKED_SIZE 0
!include "${LH_HEADER}"
LangString decompressionFailed 1033 "Classroom verification failed."
LangString decompressionFailed 2052 "课堂组件校验失败。"
LangString decompressionFailed 1028 "課堂元件驗證失敗。"

Section
  InitPluginsDir
  SetDetailsPrint none
  IfFileExists "$INSTDIR\*.*" premature
  !insertmacro customFiles_x64
  IfFileExists "$INSTDIR\resources\server\.lh-ready" premature
  !insertmacro customInstall
  Goto done
  premature:
    SetErrorLevel 4
    Abort
  done:
SectionEnd
