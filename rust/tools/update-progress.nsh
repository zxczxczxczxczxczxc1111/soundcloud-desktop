!ifndef BUILD_UNINSTALLER
!include "LogicLib.nsh"
Var VolnaProgressProcess

!macro VolnaBeginProgress
  StrCpy $VolnaProgressProcess 0
  Push $R9
  ${If} ${Silent}
  ${AndIf} ${isUpdated}
  ${AndIf} ${isForceRun}
    Call VolnaStartProgressWindow
  ${EndIf}
  Pop $R9
!macroend

Function VolnaStartProgressWindow
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  StrCpy $5 0
  IfErrors 0 +2
  StrCpy $5 1
  InitPluginsDir
  ${If} $PLUGINSDIR == ""
    Goto volna_progress_start_end
  ${EndIf}
  StrCpy $0 "$PLUGINSDIR\update-progress.exe"
  IfFileExists "$0" volna_progress_start_end
  ClearErrors
  SetOverwrite try
  !insertmacro VolnaEmbedProgress
  SetOverwrite lastused
  IfErrors volna_progress_start_end

  System::Call 'kernel32::GetCurrentProcessId() i.r1'
  IntFmt $1 "%u" $1
  StrCpy $1 "update-progress.exe $1 ${VOLNA_UPDATE_PROGRESS_VERSION}"
  ; Stub NSIS 32-разрядный. STARTUPINFOW занимает 68 байт, PROCESS_INFORMATION 16.
  System::Call 'kernel32::GlobalAlloc(i 0x40, p 68) p.r2'
  System::Call 'kernel32::GlobalAlloc(i 0x40, p 16) p.r3'
  ${If} $2 != 0
  ${AndIf} $3 != 0
    System::Call '*$2(i 68)'
    System::Call 'kernel32::CreateProcessW(w r0, w r1, p 0, p 0, i 0, i 0, p 0, w "$PLUGINSDIR", p r2, p r3) i.r4'
    ${If} $4 != 0
      System::Call '*$3(p .r0, p .r1)'
      StrCpy $VolnaProgressProcess $0
      System::Call 'kernel32::CloseHandle(p r1)'
    ${EndIf}
  ${EndIf}
  System::Call 'kernel32::GlobalFree(p r3)'
  System::Call 'kernel32::GlobalFree(p r2)'

volna_progress_start_end:
  ${If} $5 = 0
    ClearErrors
  ${Else}
    SetErrors
  ${EndIf}
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

!macro VolnaProgressStage stage
  ${If} $VolnaProgressProcess <> 0
    Push $0
    System::Call 'kernel32::CreateFileW(w "$PLUGINSDIR\sc-${stage}.flag", i 0x40000000, i 7, p 0, i 1, i 0x80, p 0) p.r0'
    ${If} $0 != -1
      System::Call 'kernel32::CloseHandle(p r0)'
    ${EndIf}
    Pop $0
  ${EndIf}
!macroend

!macro VolnaFinishProgress stage
  ${If} $VolnaProgressProcess <> 0
    !insertmacro VolnaProgressStage ${stage}
    ; Ждём именно наш процесс, пока NSIS ещё может очистить свой временный каталог.
    Push $0
    System::Call 'kernel32::WaitForSingleObject(p $VolnaProgressProcess, i 1500) i.r0'
    ${If} $0 = 258 ; WAIT_TIMEOUT
      System::Call 'kernel32::TerminateProcess(p $VolnaProgressProcess, i 1)'
      System::Call 'kernel32::WaitForSingleObject(p $VolnaProgressProcess, i 250)'
    ${EndIf}
    Pop $0
    System::Call 'kernel32::CloseHandle(p $VolnaProgressProcess)'
    StrCpy $VolnaProgressProcess 0
  ${EndIf}
!macroend
!endif
