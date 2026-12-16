# The generated include supplies LH_SERVER_ARCHIVE, file counts and hashes.
# Keep electron-builder's normal uninstaller and updater. Only the small shell
# goes through the temporary directory's per-file Explorer copy operation.
!ifndef BUILD_UNINSTALLER
  !include "FileFunc.nsh"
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

  # electron-builder's x64 post-decompression hook runs before it registers
  # the application or installs shortcuts. No separate download or shell.
  !macro customFiles_x64
    Push $R0
    Push $R1
    Push $R2
    SetCompress off
    File "/oname=$PLUGINSDIR\lh-server.7z" "${LH_SERVER_ARCHIVE}"
    !ifdef COMPRESS
      SetCompress "${COMPRESS}"
    !endif
    ClearErrors
    SetOutPath "$INSTDIR\resources\server"
    IfErrors lh_server_error
    Nsis7z::Extract "$PLUGINSDIR\lh-server.7z"
    IfErrors lh_server_error
    SetOutPath "$INSTDIR"
    # With an empty filter FileFunc counts entries without opening 52,000 files.
    ${GetSize} "$INSTDIR\resources\server" "" $R0 $R1 $R2
    IfErrors lh_server_error
    ${If} $R1 < ${LH_SERVER_COUNT}
      Goto lh_server_error
    ${EndIf}
    !insertmacro LH_CheckServerFile "standalone\server.js" "${LH_STANDALONE_HASH}"
    !insertmacro LH_CheckServerFile "standalone\.next\BUILD_ID" "${LH_WEB_HASH}"
    !insertmacro LH_CheckServerFile "dsh\node.exe" "${LH_NODE_HASH}"
    !insertmacro LH_CheckServerFile "dsh\worker.ts" "${LH_WORKER_HASH}"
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
!endif
