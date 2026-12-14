Unicode true
RequestExecutionLevel user
CRCCheck force
SetCompressor /SOLID lzma

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "payload.nsh"

!define PRODUCT "SoundCloud Desktop Rust"
!define OWNER ".rust-install"
Name "${PRODUCT}"
OutFile "SoundCloudDesktopRustSetup.exe"
Icon "app.ico"
UninstallIcon "app.ico"
InstallDir "$LOCALAPPDATA\Programs\${PRODUCT}"
ShowInstDetails show
ShowUninstDetails show

!define MUI_ICON "app.ico"
!define MUI_UNICON "app.ico"
!define MUI_WELCOMEPAGE_TEXT "Установщик создаст отдельную папку SoundCloud Desktop Rust и ярлык в меню «Пуск». Текущая установка SoundCloud Desktop и её данные останутся на месте."
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Russian"

Var Remaining
Var SelfHash
Var ShortcutHash

!macro RequireDirectory Location Failure MissingOK
    System::Call 'kernel32::GetFileAttributesW(w "${Location}") i.r0 ?e'
    Pop $1
    ${If} $0 == -1
        ${If} ${MissingOK} == 0
            Goto ${Failure}
        ${ElseIf} $1 != 2
        ${AndIf} $1 != 3
            Goto ${Failure}
        ${EndIf}
    ${Else}
        IntOp $0 $0 & 0x410
        ${If} $0 != 0x10
            Goto ${Failure}
        ${EndIf}
    ${EndIf}
!macroend

Function .onInit
    SetShellVarContext current
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCT}"
FunctionEnd

Section "Install"
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCT}"
    !insertmacro RequireDirectory "$LOCALAPPDATA" failed 0
    !insertmacro RequireDirectory "$LOCALAPPDATA\Programs" failed 1
    !insertmacro RequireDirectory "$SMPROGRAMS" failed 0
    IfFileExists "$SMPROGRAMS\${PRODUCT}.lnk" occupied

    ClearErrors
    CreateDirectory "$LOCALAPPDATA\Programs"
    IfErrors failed
    ; A successful creation claims only the new directory, even if two installers race.
    System::Call 'kernel32::CreateDirectoryW(w "$INSTDIR", p 0) i.r0 ?e'
    Pop $1
    ${If} $0 == 0
        ${If} $1 == 80
        ${OrIf} $1 == 183
            Goto occupied
        ${EndIf}
        Goto failed
    ${EndIf}

    SetOverwrite off
    SetOutPath "$INSTDIR"
    IfErrors failed
    File "package\SHA256SUMS"
    IfErrors failed
    WriteUninstaller "$INSTDIR\Uninstall.exe"
    IfErrors failed
    Push "$INSTDIR\Uninstall.exe"
    Call HashFile
    Pop $SelfHash
    StrCmp $SelfHash "" failed

    ClearErrors
    FileOpen $2 "$INSTDIR\${OWNER}" w
    IfErrors failed
    FileWrite $2 "$SelfHash$\r$\n"
    IfErrors file_failed
    FileClose $2
    IfErrors failed

    !insertmacro CopyPayload

    SetOutPath "$INSTDIR"
    IfErrors failed
    CreateShortcut "$INSTDIR\StartMenu.lnk" "$INSTDIR\SoundCloudDesktop.exe" "" "$INSTDIR\SoundCloudDesktop.exe" 0
    IfErrors failed
    Push "$INSTDIR\StartMenu.lnk"
    Call HashFile
    Pop $ShortcutHash
    StrCmp $ShortcutHash "" failed
    ClearErrors
    FileOpen $2 "$INSTDIR\${OWNER}" a
    IfErrors failed
    FileSeek $2 0 END
    IfErrors file_failed
    FileWrite $2 "$ShortcutHash$\r$\n"
    IfErrors file_failed
    FileClose $2
    IfErrors failed
    ; Move without replacing any pre-existing shortcut of the same name.
    System::Call 'kernel32::MoveFileExW(w "$INSTDIR\StartMenu.lnk", w "$SMPROGRAMS\${PRODUCT}.lnk", i 2) i.r0'
    IntCmp $0 0 failed
    Goto finished

occupied:
    MessageBox MB_OK|MB_ICONEXCLAMATION "Папка установки или ярлык SoundCloud Desktop Rust уже существует. Замена отключена." /SD IDOK
    SetErrorLevel 1
    Abort
file_failed:
    FileClose $2
failed:
    MessageBox MB_OK|MB_ICONSTOP "Не удалось завершить установку. Если в новой папке появился Uninstall.exe, его можно использовать для удаления установленных файлов." /SD IDOK
    SetErrorLevel 1
    Abort
finished:
SectionEnd

Function un.onInit
    SetShellVarContext current
    StrCmp $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCT}" +3
    SetErrorLevel 1
    Abort
FunctionEnd

Section "Uninstall"
    SetOutPath "$TEMP"
    !insertmacro RequireDirectory "$LOCALAPPDATA" un.invalid_tree 0
    !insertmacro RequireDirectory "$LOCALAPPDATA\Programs" un.invalid_tree 0
    !insertmacro RequireDirectory "$INSTDIR" un.invalid_tree 0
    !insertmacro RequireDirectory "$SMPROGRAMS" un.invalid_tree 1
    !insertmacro CheckPayloadDirectories

    Push "$INSTDIR\SHA256SUMS"
    Call un.HashFile
    Pop $0
    StrCmp $0 "${MANIFEST_HASH}" 0 un.invalid_tree
    Push "$INSTDIR\${OWNER}"
    Call un.HashFile
    Pop $0
    StrCmp $0 "" un.invalid_tree

    ClearErrors
    StrCpy $Remaining 0
    StrCpy $ShortcutHash ""
    FileOpen $2 "$INSTDIR\${OWNER}" r
    IfErrors un.invalid_tree
    FileRead $2 $SelfHash
    FileRead $2 $ShortcutHash
    FileClose $2
    StrCpy $SelfHash $SelfHash 64
    StrCpy $ShortcutHash $ShortcutHash 64
    StrCmp $SelfHash "" un.invalid_tree

    !insertmacro RemovePayload
    ${If} $ShortcutHash != ""
        Push "$INSTDIR\StartMenu.lnk"
        Push $ShortcutHash
        Call un.RemoveOwned
        Push "$SMPROGRAMS\${PRODUCT}.lnk"
        Push $ShortcutHash
        Call un.RemoveOwned
    ${EndIf}
    ${If} $Remaining != 0
        DetailPrint "Изменённые или занятые файлы оставлены на месте."
        SetErrorLevel 1
        Goto un.finished
    ${EndIf}

    Push "$INSTDIR\Uninstall.exe"
    Push $SelfHash
    Call un.RemoveOwned
    ${If} $Remaining != 0
        SetErrorLevel 1
        Goto un.finished
    ${EndIf}
    Delete "$INSTDIR\SHA256SUMS"
    Delete "$INSTDIR\${OWNER}"
    RMDir "$INSTDIR"
    Goto un.finished

un.invalid_tree:
    MessageBox MB_OK|MB_ICONSTOP "Не удалось подтвердить папки и файлы этой установки. Удаление остановлено." /SD IDOK
    SetErrorLevel 1
    Abort
un.finished:
SectionEnd

Function un.RemoveOwned
    Exch $R0
    Exch 1
    Exch $R1
    Push $R2
    ; Missing files are already gone. Compare bytes before removing an existing file.
    IfFileExists "$R1" 0 finished
    Push $R1
    Call un.HashFile
    Pop $R2
    StrCmp $R2 $R0 0 preserve
    ClearErrors
    Delete "$R1"
    IfErrors preserve finished
preserve:
    StrCpy $Remaining 1
finished:
    Pop $R2
    Pop $R1
    Pop $R0
FunctionEnd

!macro HashFunction Prefix
Function ${Prefix}HashFile
    ; Return the SHA-256 of a regular file, or an empty string on any error.
    Exch $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6
    Push $7
    Push $8
    Push $9
    StrCpy $1 -1
    StrCpy $2 0
    StrCpy $3 0
    StrCpy $4 0
    StrCpy $9 ""
    System::Call 'kernel32::GetFileAttributesW(w r0) i.r5'
    IntOp $5 $5 & 0x410
    StrCmp $5 0 0 cleanup
    System::Call 'kernel32::CreateFileW(w r0, i 0x80000000, i 1, p 0, i 3, i 0x08200000, p 0) p.r1'
    StrCmp $1 -1 cleanup
    System::Call 'bcrypt::BCryptOpenAlgorithmProvider(*p.r2, w "SHA256", p 0, i 0) i.r5'
    StrCmp $5 0 0 cleanup
    System::Call 'bcrypt::BCryptCreateHash(p r2, *p.r3, p 0, i 0, p 0, i 0, i 0) i.r5'
    StrCmp $5 0 0 cleanup
    System::Alloc 65536
    Pop $4
    StrCmp $4 0 cleanup

read:
    System::Call 'kernel32::ReadFile(p r1, p r4, i 65536, *i.r6, p 0) i.r5'
    StrCmp $5 0 cleanup
    StrCmp $6 0 finish
    System::Call 'bcrypt::BCryptHashData(p r3, p r4, i r6, i 0) i.r5'
    StrCmp $5 0 read cleanup

finish:
    System::Call 'bcrypt::BCryptFinishHash(p r3, p r4, i 32, i 0) i.r5'
    StrCmp $5 0 0 cleanup
    StrCpy $6 0
hex:
    IntOp $7 $4 + $6
    System::Call '*$7(&i1.r8)'
    IntOp $8 $8 & 255
    IntFmt $8 "%02x" $8
    StrCpy $9 "$9$8"
    IntOp $6 $6 + 1
    IntCmp $6 32 cleanup hex cleanup

cleanup:
    ${If} $4 != 0
        System::Free $4
    ${EndIf}
    ${If} $3 != 0
        System::Call 'bcrypt::BCryptDestroyHash(p r3)'
    ${EndIf}
    ${If} $2 != 0
        System::Call 'bcrypt::BCryptCloseAlgorithmProvider(p r2, i 0)'
    ${EndIf}
    ${If} $1 != -1
        System::Call 'kernel32::CloseHandle(p r1)'
    ${EndIf}
    StrCpy $0 $9
    Pop $9
    Pop $8
    Pop $7
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Exch $0
FunctionEnd
!macroend

!insertmacro HashFunction ""
!insertmacro HashFunction "un."
