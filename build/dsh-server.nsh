# The generated include supplies LH_SERVER_ARCHIVE, file counts and hashes.
# Keep electron-builder's normal uninstaller and updater. Only the small shell
# goes through the temporary directory's per-file Explorer copy operation.
!ifndef BUILD_UNINSTALLER
  !include "LogicLib.nsh"
  !ifndef LH_TEST_DIR
    !include "${BUILD_RESOURCES_DIR}\dsh-upgrade.nsh"
  !endif
  !define /math LH_INSTALL_KIB ${APP_64_UNPACKED_SIZE} + ${LH_SERVER_KIB}
  !undef APP_64_UNPACKED_SIZE
  !define APP_64_UNPACKED_SIZE ${LH_INSTALL_KIB}
  !ifdef ESTIMATED_SIZE
    !undef ESTIMATED_SIZE
  !endif
  !define ESTIMATED_SIZE ${LH_INSTALL_KIB}

  !macro LH_CheckServerFile file digest
    ${StdUtils.HashFile} $R0 "SHA2-256" "$INSTDIR\resources\server\${file}"
    StrCmp $R0 "${digest}" +2
      Goto lh_server_error
  !macroend


  # Use the install page's own language. The NSIS instruction counter is
  # unrelated to bytes extracted, and resets after the 7z plugin returns.
  LangString lhOverall 1033 "Overall"
  LangString lhOverall 2052 "总进度"
  LangString lhOverall 1028 "總進度"
  LangString lhPrepare 1033 "1/4  Preparing the app"
  LangString lhPrepare 2052 "1/4  正在准备应用，升级时会先移除旧版文件"
  LangString lhPrepare 1028 "1/4  正在準備應用程式，升級時會先移除舊版檔案"
  LangString lhExtract 1033 "2/4  Extracting classroom components"
  LangString lhExtract 2052 "2/4  正在解压课堂组件"
  LangString lhExtract 1028 "2/4  正在解壓縮課堂元件"
  LangString lhRestore 1033 "3/4  Installing classroom files"
  LangString lhRestore 2052 "3/4  正在部署课堂文件"
  LangString lhRestore 1028 "3/4  正在部署課堂檔案"
  LangString lhVerify 1033 "4/4  Checking files and creating shortcuts"
  LangString lhVerify 2052 "4/4  正在校验文件并创建快捷方式"
  LangString lhVerify 1028 "4/4  正在驗證檔案並建立捷徑"
  LangString lhFinish 1033 "Installation complete"
  LangString lhFinish 2052 "安装完成"
  LangString lhFinish 1028 "安裝完成"
  LangString lhWait 1033 "Keep this window open. Wait for installation to finish before starting LearnHarness."
  LangString lhWait 2052 "请保持此窗口打开，等安装完成后再启动 LearnHarness。"
  LangString lhWait 1028 "請保持此視窗開啟，等安裝完成後再啟動 LearnHarness。"
  LangString lhElapsed 1033 "Elapsed"
  LangString lhElapsed 2052 "已用时"
  LangString lhElapsed 1028 "已用時"

  Var lhStart
  Var lhStatus
  Var lhBar
  Var lhHint
  Var lhStage
  Var lhCounter
  Var lhPercent
  Var lhBytes
  Var lhTotal
  Var lhBatch
  Var lhLast
  Var lhShown

  # Milestones for the entire installation. Only customInstall can reach 100.
  !define LH_EXTRACT_START 10
  !define LH_RESTORE_START 60
  !define LH_VERIFY_START 95
  !define /math LH_EXTRACT_WEIGHT ${LH_RESTORE_START} - ${LH_EXTRACT_START}
  !define /math LH_RESTORE_WEIGHT ${LH_VERIFY_START} - ${LH_RESTORE_START}

  !macro customPageAfterChangeDir
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW LH_Begin
  !macroend

  Function LH_Begin
    System::Call 'kernel32::GetTickCount() i.s'
    Pop $lhStart
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6
    Push $7
    Push $8
    Push $9
    FindWindow $0 "#32770" "" $HWNDPARENT
    GetDlgItem $lhStatus $0 1006
    GetDlgItem $1 $0 1004
    # Anchor both controls to the native progress rectangle (including DPI).
    System::Alloc 16
    Pop $2
    System::Call 'user32::GetWindowRect(p r1, p r2)'
    System::Call 'user32::MapWindowPoints(p 0, p r0, p r2, i 2)'
    System::Call '*$2(i .r3, i .r4, i .r5, i .r6)'
    System::Free $2
    IntOp $5 $5 - $3
    IntOp $6 $6 - $4
    System::Call 'user32::CreateWindowExW(i 0, w "msctls_progress32", w "", i 0x50000000, i r3, i r4, i r5, i r6, p r0, p 0, p 0, p 0) p.r7'
    StrCpy $lhBar $7
    ShowWindow $1 0
    ${If} $lhBar != 0
      SendMessage $lhBar 1030 0 100 ; PBM_SETRANGE32
    ${EndIf}
    IntOp $4 $4 + $6
    IntOp $4 $4 + $6
    IntOp $6 $6 * 3
    System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "", i 0x50000080, i r3, i r4, i r5, i r6, p r0, p 0, p 0, p 0) p.r8'
    StrCpy $lhHint $8
    SendMessage $lhStatus 0x31 0 0 $9
    SendMessage $lhHint 0x30 $9 1
    SendMessage $lhHint 0x0C 0 "STR:$(lhWait)"
    StrCpy $lhStage "$(lhPrepare)"
    StrCpy $lhPercent 0
    StrCpy $lhShown -1
    StrCpy $lhCounter ""
    StrCpy $lhLast -1
    Call LH_Update
    Pop $9
    Pop $8
    Pop $7
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  Function LH_Update
    StrCmp $lhStatus "" lh_done
    # A late callback must not rewind the bar or the accompanying status.
    IntCmp $lhPercent $lhShown 0 lh_done
    Push $0
    Push $1
    Push $2
    System::Call 'kernel32::GetTickCount() i.r0'
    IntOp $0 $0 - $lhStart
    IntOp $0 $0 / 1000
    IntOp $1 $0 / 60
    IntOp $2 $0 % 60
    IntFmt $2 "%02u" $2
    StrCpy $0 "$(lhOverall) $lhPercent%    $lhStage$lhCounter"
    ${If} $1 != 0
    ${OrIf} $2 != "00"
      StrCpy $0 "$0    $(lhElapsed) $1:$2"
    ${EndIf}
    SendMessage $lhStatus 0x0C 0 "STR:$0"
    ${If} $lhBar != 0
    ${AndIf} $lhPercent != $lhShown
      SendMessage $lhBar 1026 $lhPercent 0 ; PBM_SETPOS
      StrCpy $lhShown $lhPercent
    ${EndIf}
    Pop $2
    Pop $1
    Pop $0
    lh_done:
  FunctionEnd

  Function LH_ExtractProgress
    # Always consume both callback arguments, even during silent installs.
    Pop $lhBytes
    Pop $lhTotal
    StrCmp $lhStatus "" done
    IntCmp $lhTotal 0 done done
    IntCmp $lhBytes $lhTotal 0 0 done
    Push $0
    IntOp $0 $lhBytes >> 20
    ${If} $0 <= $lhLast
      Pop $0
      Goto done
    ${EndIf}
    StrCpy $lhLast $0
    Pop $0
    # Multiply before rounding to MiB. A 32-bit product overflows even at 41 MiB.
    System::Int64Op $lhBytes * ${LH_EXTRACT_WEIGHT}
    Pop $lhPercent
    System::Int64Op $lhPercent / $lhTotal
    Pop $lhPercent
    IntOp $lhPercent $lhPercent + ${LH_EXTRACT_START}
    IntOp $lhTotal $lhTotal >> 20
    StrCpy $lhCounter "  ($lhLast / $lhTotal MiB)"
    Call LH_Update
    done:
  FunctionEnd

  Function LH_RestoreProgress
    # lhBatch counts completed batches, not the batch about to be written.
    IntOp $lhPercent $lhBatch * ${LH_RESTORE_WEIGHT}
    IntOp $lhPercent $lhPercent / ${LH_TEXT_BATCHES}
    IntOp $lhPercent $lhPercent + ${LH_RESTORE_START}
    StrCpy $lhCounter "    $lhBatch / ${LH_TEXT_BATCHES}"
    Call LH_Update
  FunctionEnd

  # All executable inputs are supplied by this installer. Use the bundled,
  # hash-checked Node runtime to restore text in batches without a shell.
  !macro LH_RunRestore action argument
    nsExec::ExecToStack /TIMEOUT=120000 '"$INSTDIR\resources\server\dsh\node.exe" --no-addons --no-global-search-paths "$PLUGINSDIR\lh-text\dsh-restore.cjs" "$INSTDIR\resources\server" ${action} ${argument}'
    Pop $R0
    Pop $R1
    StrCmp $R0 "0" +2
      Goto lh_server_error
  !macroend

  !macro customFiles_x64
    Push $R0
    Push $R1
    Push $R2
    SetCompress off
    File "/oname=$PLUGINSDIR\lh-server.7z" "${LH_SERVER_ARCHIVE}"
    SetOutPath "$PLUGINSDIR\lh-text"
    File "${LH_TEXT_DIR}\*.br"
    File "${LH_TEXT_DIR}\index.json"
    File "${BUILD_RESOURCES_DIR}\dsh-restore.cjs"
    !ifdef COMPRESS
      SetCompress "${COMPRESS}"
    !endif
    ${StdUtils.HashFile} $R0 "SHA2-256" "$PLUGINSDIR\lh-text\dsh-restore.cjs"
    StrCmp $R0 "${LH_RESTORE_HASH}" +2
      Goto lh_server_error
    ClearErrors
    SetOutPath "$INSTDIR\resources\server"
    IfErrors lh_server_error
    IfFileExists "$INSTDIR\resources\server\.lh-ready" lh_server_error
    StrCpy $lhStage "$(lhExtract)"
    StrCpy $lhPercent ${LH_EXTRACT_START}
    Call LH_Update
    GetFunctionAddress $R2 LH_ExtractProgress
    ClearErrors
    Nsis7z::ExtractWithCallback "$PLUGINSDIR\lh-server.7z" $R2
    IfErrors lh_server_error
    StrCpy $lhPercent ${LH_RESTORE_START}
    StrCpy $lhCounter ""
    Call LH_Update
    SetOutPath "$PLUGINSDIR\lh-text"
    !insertmacro LH_CheckServerFile "dsh\node.exe" "${LH_NODE_HASH}"
    !insertmacro LH_CheckServerFile "dsh\worker.ts" "${LH_WORKER_HASH}"
    !insertmacro LH_CheckServerFile "standalone\server.js" "${LH_STANDALONE_HASH}"
    !insertmacro LH_CheckServerFile "standalone\.next\BUILD_ID" "${LH_WEB_HASH}"
    # No host Node configuration or user preloads during installation.
    System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_OPTIONS", p 0)'
    System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_PATH", p 0)'
    StrCpy $lhStage "$(lhRestore)"
    StrCpy $lhBatch 0
    lh_more:
      Call LH_RestoreProgress
      !insertmacro LH_RunRestore "$lhBatch" "${LH_TEXT_INDEX}"
      IntOp $lhBatch $lhBatch + 1
      IntCmp $lhBatch ${LH_TEXT_BATCHES} 0 lh_more
    StrCpy $lhStage "$(lhVerify)"
    StrCpy $lhCounter ""
    StrCpy $lhPercent ${LH_VERIFY_START}
    Call LH_Update
    !insertmacro LH_RunRestore "verify" "${LH_SERVER_COUNT}"
    SetOutPath "$INSTDIR"
    Goto lh_server_done
    lh_server_error:
      SetOutPath "$INSTDIR"
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(decompressionFailed)" /SD IDOK
      SetErrorLevel 2
      Abort
    lh_server_done:
      Pop $R2
      Pop $R1
      Pop $R0
  !macroend

  # The previous desktop shortcut can be clicked while files are still
  # arriving. Only the verified build can pass the launcher's readiness gate.
  !macro customInstall
    Push $R0
    ClearErrors
    FileOpen $R0 "$INSTDIR\resources\server\.lh-ready" w
    IfErrors lh_marker_error
    FileWrite $R0 "${LH_WEB_HASH}"
    FileClose $R0
    IfErrors lh_marker_error
    StrCpy $lhStage "$(lhFinish)"
    StrCpy $lhPercent 100
    Call LH_Update
    Pop $R0
    Goto lh_marker_done
    lh_marker_error:
      SetErrorLevel 2
      Abort "$(decompressionFailed)"
    lh_marker_done:
  !macroend
!endif
