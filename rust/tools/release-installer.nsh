!include "WordFunc.nsh"

!define VOLNA_WEBVIEW_KEY "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

!macro preInit
  !ifndef BUILD_UNINSTALLER
    !ifdef VOLNA_TEST_ONLY
      SetErrorLevel 1
      Quit
    !endif
    ; Шаблон иначе передаёт этот параметр старой версии, которая умеет удалять профиль.
    ${If} ${isDeleteAppData}
      SetErrorLevel 1
      Quit
    ${EndIf}
    ; RegGetValueW запрашивает 32-битное представление и только REG_SZ. RegView самого NSIS сохраняется.
    IntOp $2 ${NSIS_MAX_STRLEN} * 2
    System::Call 'advapi32::RegGetValueW(p 0x80000002, w "${VOLNA_WEBVIEW_KEY}", w "pv", i 0x00020002, p 0, w .r0, *i r2) i.r1'
    ${If} $1 != 0
      StrCpy $0 "0.0.0.0"
    ${EndIf}
    ${VersionCompare} $0 "0.0.0.0" $1
    ${If} $1 != 1
      IntOp $2 ${NSIS_MAX_STRLEN} * 2
      System::Call 'advapi32::RegGetValueW(p 0x80000001, w "${VOLNA_WEBVIEW_KEY}", w "pv", i 0x00020002, p 0, w .r0, *i r2) i.r1'
      ${If} $1 != 0
        StrCpy $0 "0.0.0.0"
      ${EndIf}
      ${VersionCompare} $0 "0.0.0.0" $1
    ${EndIf}
    ${If} $1 != 1
      MessageBox MB_OK|MB_ICONSTOP "Для SoundCloud нужен Microsoft Edge WebView2 Runtime. Текущая версия сохранена." /SD IDOK
      SetErrorLevel 1
      Quit
    ${EndIf}
  !endif
!macroend

!ifndef BUILD_UNINSTALLER
  !macro customInit
    !insertmacro VolnaBeginProgress
  !macroend

  !macro customFiles_x64
    !insertmacro VolnaProgressStage finishing
  !macroend

  !macro VolnaCheckUninstallResult
    ; Сохраняем обработку результата из installUtil.nsh, включая продолжение при ошибке запуска.
    IfErrors 0 +3
    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
    Return

    ${If} $R0 != 0
      !insertmacro VolnaFinishProgress failed
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
      DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
      SetErrorLevel 2
      Quit
    ${EndIf}
  !macroend

  !macro customUnInstallCheck
    !insertmacro VolnaCheckUninstallResult
  !macroend

  !macro customUnInstallCheckCurrentUser
    !insertmacro VolnaCheckUninstallResult
  !macroend

  Function .onInstFailed
    !insertmacro VolnaFinishProgress failed
  FunctionEnd
!endif

!macro customCheckAppRunning
  !ifdef VOLNA_TEST_ONLY
    ; Извлечённый деинсталлятор тестовой сборки также не должен изменять систему.
    SetErrorLevel 1
    Quit
  !endif
    StrCpy $R9 0
    ${Do}
      ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R8
      ${If} $R8 == 603
        ${ExitDo}
      ${EndIf}
      ${If} $R9 == 27
        !ifndef BUILD_UNINSTALLER
          !insertmacro VolnaFinishProgress failed
        !endif
        MessageBox MB_OK|MB_ICONSTOP "Закрой SoundCloud и повтори установку." /SD IDOK
        SetErrorLevel 1
        Quit
      ${EndIf}
      Sleep 1000
      IntOp $R9 $R9 + 1
    ${Loop}
    !ifndef BUILD_UNINSTALLER
      !insertmacro VolnaProgressStage installing
    !endif
!macroend

!macro customUnInit
  ClearErrors
  ${GetParameters} $R0
  ${GetOptions} $R0 "--delete-app-data" $R1
  ${IfNot} ${Errors}
    SetErrorLevel 1
    Quit
  ${EndIf}
!macroend

!define VOLNA_PROTOCOL "Software\Classes\soundcloud-desktop"
!define VOLNA_OPEN_COMMAND '"$INSTDIR\${PRODUCT_FILENAME}.exe" -- "%1"'

!macro customInstall
  ; Проверяем фактический путь из открытого дескриптора и только создаём новый файл метки.
  System::Call 'kernel32::CreateFileW(w "$INSTDIR", i 0x80, i 3, p 0, i 3, i 0x02200000, p 0) p.r3'
  ${If} $3 != -1
    System::Call 'kernel32::GetFinalPathNameByHandleW(p r3, w .r0, i ${NSIS_MAX_STRLEN}, i 0) i.r1'
    ${If} $1 > 0
    ${AndIf} $1 < ${NSIS_MAX_STRLEN}
    ${AndIf} $0 == "\\?\$INSTDIR"
      System::Call 'kernel32::CreateFileW(w "$INSTDIR\rust-install-location.txt", i 0x40000000, i 0, p 0, i 1, i 0x00200080, p 0) p.r2'
      ${If} $2 != -1
        ClearErrors
        FileWriteUTF16LE /BOM $2 "$INSTDIR$\r$\n"
        FileClose $2
        ${IfNot} ${Errors}
          System::Call 'kernel32::CloseHandle(p r3)'
          Goto volna_location_ready
        ${EndIf}
      ${EndIf}
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r3)'
  ${EndIf}
  !insertmacro VolnaFinishProgress failed
  MessageBox MB_OK|MB_ICONSTOP "Не удалось подтвердить путь установки SoundCloud." /SD IDOK
  SetErrorLevel 1
  Quit
volna_location_ready:
  WriteRegStr HKCU "${VOLNA_PROTOCOL}" "" "URL:SoundCloud"
  WriteRegStr HKCU "${VOLNA_PROTOCOL}" "URL Protocol" ""
  WriteRegStr HKCU "${VOLNA_PROTOCOL}\DefaultIcon" "" '"$INSTDIR\${PRODUCT_FILENAME}.exe",0'
  WriteRegStr HKCU "${VOLNA_PROTOCOL}\shell\open\command" "" '${VOLNA_OPEN_COMMAND}'
  !insertmacro VolnaFinishProgress done
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    ReadRegStr $0 HKCU "${VOLNA_PROTOCOL}\shell\open\command" ""
    ${If} $0 == '${VOLNA_OPEN_COMMAND}'
      DeleteRegKey HKCU "${VOLNA_PROTOCOL}"
    ${EndIf}
  ${EndIf}
!macroend
